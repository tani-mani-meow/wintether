
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { HOME } from "./config.js";
import { checkAddress } from "./browser-policy.js";
import { SECRETISH, eventsOf, listSites, readNotes, readSession, sessionsOf, siteMap, writeNotes } from "./sites.js";
import { listFlows, saveFlow, slug } from "./flows.js";
import { exportLibrary, importLibrary, previewLibraryImport } from "./library-transfer.js";
import { writeJsonAtomic } from "./atomic-write.js";

const labels = z.string().min(1).max(80);
const recordId = z.string().uuid();
// Sites are stored under safe(host), which encodes the port colon as "_" on
// Windows (a literal colon is not a valid directory name), so listSites can
// return the underscore form; accept both the literal host:port and encoded forms.
const site = z.string().min(1).max(253).regex(/^[a-z0-9][a-z0-9.\-_:]*$/i);
const schemas = {
  browser_script_save: z.object({ name: labels, origin: z.string().url(), kind: z.enum(["javascript", "css"]), code: z.string().min(1).max(32768) }),
  browser_scripts: z.object({}).strict(),
  browser_script_get: z.object({ id: recordId }).strict(),
  browser_script_preview: z.object({ id: recordId }).strict(),
  browser_script_update: z.object({ id: recordId, expected_revision: z.string().min(1).max(128),
    name: labels.optional(), origin: z.string().url().optional(),
    kind: z.enum(["javascript", "css"]).optional(), code: z.string().min(1).max(32768).optional() }).strict(),
  browser_script_duplicate: z.object({ id: recordId }).strict(),
  browser_script_remove: z.object({ id: recordId }),
  browser_script_enable: z.object({ id: recordId, expected_revision: z.string().max(128).optional() }),
  browser_script_run: z.object({ id: recordId }),
  browser_watch_save: z.object({
    name: labels, url: z.string().url(), text: z.string().min(1).max(160), interval_minutes: z.number().int().min(1).max(1440),
    condition: z.enum(["appears", "disappears"]).default("appears"),
  }),
  browser_watch_remove: z.object({ id: recordId }),
  browser_watches: z.object({}).strict(),
  browser_watch_run: z.object({ id: recordId }).strict(),
  browser_sites: z.object({}).strict(),
  browser_site_notes: z.object({ site, text: z.string().max(16000).optional(), append: z.boolean().default(false) }),
  browser_site_sessions: z.object({ site }),
  browser_site_map: z.object({ site, page: z.string().max(1024).optional() }).strict(),
  browser_site_session: z.object({ site, id: recordId }),
  browser_recording_save_flow: z.object({ site, id: recordId, name: labels }),
  library_export: z.object({}).strict(),
  library_import_preview: z.object({ bundle: z.record(z.string(), z.unknown()) }).strict(),
  library_import: z.object({ bundle: z.record(z.string(), z.unknown()),
    expected_preview_hash: z.string().max(128).optional() }).strict(),
};
export const libraryTools = Object.keys(schemas);
export const librarySchemas = Object.fromEntries(Object.entries(schemas).map(([name, schema]) => [name, z.toJSONSchema(schema, { io: "input" })]));

const dir = group => join(HOME, "library", group);
export async function listRecords(group) {
  if (!existsSync(dir(group))) return [];
  const files = await readdir(dir(group));
  const records = await Promise.all(files.filter(file => file.endsWith(".json")).map(async file => {
    try { return JSON.parse(await readFile(join(dir(group), file), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      console.error(`Wintether: skipping unreadable ${group} record ${file}: ${error.message}`);
      return null;
    }
  }));
  return records.filter(Boolean);
}
export async function storeRecord(group, record) {
  recordId.parse(record.id);
  await mkdir(dir(group), { recursive: true });
  const path = join(dir(group), record.id + ".json");
  writeJsonAtomic(path, record);
  return record;
}
const omitCode = ({ code, ...metadata }) => metadata;
// A script's revision is a hash of its stored record. Preview returns it and
// update/enable require it, so an edit made after preview (tray, agent or a
// second tab) fails as stale instead of silently overwriting the change.
const scriptRevision = record => createHash("sha256").update(JSON.stringify(record)).digest("hex");
const SECRET_NAME = /pass|secret|token|otp|pin|cvv|cvc|card|auth|credential|private[-_ ]?key|api[-_ ]?key/i;
function scrubRecordingUrl(value) {
  try {
    const url = new URL(value);
    url.username = url.password = url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_NAME.test(key) || SECRETISH.test(url.searchParams.get(key) ?? "")) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return value; }
}
async function readScript(id) {
  return JSON.parse(await readFile(join(dir("scripts"), id + ".json"), "utf8"));
}
function assertRevision(record, expected) {
  if (expected !== undefined && expected !== scriptRevision(record)) {
    throw new Error("This item changed since it was previewed. Preview it again before saving or enabling.");
  }
}

export async function listWatches() {
  const definitions = await listRecords("watches");
  const progress = new Map((await listRecords("watch-progress")).map(record => [record.id, record]));
  return definitions.map(record => ({ ...record, ...progress.get(record.id) }));
}
// Single merged watch record (definition + progress) with the same tolerance
// as listRecords: a missing/corrupt definition is absent, a missing/corrupt
// progress record leaves the definition alone.
export async function readWatch(id) {
  const readOne = async group => {
    try { return JSON.parse(await readFile(join(dir(group), id + ".json"), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      console.error(`Wintether: skipping unreadable ${group} record ${id}.json: ${error.message}`);
      return null;
    }
  };
  const definition = await readOne("watches");
  if (!definition) return null;
  return { ...definition, ...await readOne("watch-progress") };
}

export async function browserLibrary(name, input, runScript, checkWatch) {
  const args = schemas[name].parse(input);
  switch (name) {
    case "browser_script_save": {
      const url = new URL(checkAddress(args.origin));
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("Choose a web origin.");
      const record = await storeRecord("scripts", { ...args, origin: url.origin, id: randomUUID() });
      return { ...omitCode(record), revision: scriptRevision(record) };
    }
    case "browser_scripts": return (await listRecords("scripts")).map(omitCode);
    case "browser_script_get": return readScript(args.id);
    case "browser_script_preview": {
      // Same shape as the import preview: origin, kind and byte count for
      // review before activation -- never the code itself.
      const script = await readScript(args.id);
      return { id: script.id, name: script.name, origin: script.origin, kind: script.kind,
        enabled: script.enabled !== false, actions: [script.kind], inputs: [],
        codeBytes: Buffer.byteLength(script.code ?? ""),
        revision: scriptRevision(script) };
    }
    case "browser_script_update": {
      const script = await readScript(args.id);
      assertRevision(script, args.expected_revision);
      const next = { ...script };
      if (args.name !== undefined) next.name = args.name;
      if (args.kind !== undefined) next.kind = args.kind;
      if (args.code !== undefined) next.code = args.code;
      if (args.origin !== undefined) {
        const url = new URL(checkAddress(args.origin));
        if (!["http:", "https:"].includes(url.protocol)) throw new Error("Choose a web origin.");
        next.origin = url.origin;
      }
      const record = await storeRecord("scripts", next);
      return { ...omitCode(record), revision: scriptRevision(record) };
    }
    case "browser_script_duplicate": {
      const script = await readScript(args.id);
      const copy = { ...script, id: randomUUID(),
        name: `${script.name} copy`.slice(0, 80), enabled: false };
      const record = await storeRecord("scripts", copy);
      return { ...omitCode(record), revision: scriptRevision(record) };
    }
    case "browser_script_remove":
      await rm(join(dir("scripts"), args.id + ".json")); return "Deleted";
    case "browser_script_enable": {
      // Explicit activation after review of an imported (disabled) script.
      // Re-validate the origin exactly as save does before flipping it on.
      const script = await readScript(args.id);
      assertRevision(script, args.expected_revision);
      const url = new URL(checkAddress(script.origin));
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("Choose a web origin.");
      const record = await storeRecord("scripts", { ...script, origin: url.origin, enabled: true });
      return { ...omitCode(record), revision: scriptRevision(record) };
    }
    case "browser_script_run": {
      const script = JSON.parse(await readFile(join(dir("scripts"), args.id + ".json"), "utf8"));
      if (script.enabled === false) throw new Error("This gallery item is disabled.");
      return runScript(script);
    }
    case "browser_watch_save": {
      const url = checkAddress(args.url);
      if (url === "about:blank") throw new Error("Choose a web URL.");
      return storeRecord("watches", { ...args, url, id: randomUUID(), nextRun: Date.now() });
    }
    case "browser_watch_remove":
      await rm(join(dir("watches"), args.id + ".json"));
      await rm(join(dir("watch-progress"), args.id + ".json"), { force: true });
      return "Deleted";
    case "browser_watches": return listWatches();
    case "browser_watch_run": {
      if (!(await readWatch(args.id))) throw new Error("No watcher matches that ID.");
      const { pollWatches } = await import("./browser-watcher.js");
      const alerts = await pollWatches({ only: args.id, checkWatch });
      const progress = await readWatch(args.id);
      return { alerts, progress };
    }
    case "library_export": return exportLibrary(listRecords);
    case "library_import_preview": return previewLibraryImport(args.bundle, { existingScripts: await listRecords("scripts") });
    case "library_import": return importLibrary(args.bundle,
      { storeRecord, listRecords, expectedPreviewHash: args.expected_preview_hash });
    case "browser_sites": return listSites();
    case "browser_site_notes":
      if (args.text !== undefined) writeNotes(args.site, args.text, args.append);
      return readNotes(args.site);
    case "browser_site_sessions": return sessionsOf(args.site);
    case "browser_site_map": {
      const map = siteMap(args.site, { page: args.page });
      return typeof map === "string" ? map.slice(0, 12_000) : map;
    }
    case "browser_site_session": return readSession(args.site, args.id, { limit: 40 });
    case "browser_recording_save_flow": {
      const events = eventsOf(args.site, args.id);
      if (!events.length) throw new Error("Choose an existing recording.");
      const source = new URL(checkAddress(events[0].url));
      const encodedHost = source.host.replace(/:/g, "_");
      if (source.host !== args.site && encodedHost !== args.site) {
        throw new Error("This recording belongs to a different site.");
      }
      const flowSlug = slug(args.name);
      if (listFlows(args.site).some(flow => flow.id === flowSlug)) throw new Error("A workflow with this name already exists.");
      const steps = [{ do: "open", url: scrubRecordingUrl(source.href) }];
      const inputs = [];
      for (const event of events.slice(1)) {
        if (new URL(checkAddress(event.url)).origin !== source.origin) break;
        if (event.kind === "navigate") {
          steps.push({ do: "open", url: scrubRecordingUrl(event.url) });
          if (steps.length >= 100) break;
          continue;
        }
        if (event.kind === "key") {
          if (typeof event.target?.key === "string" && !SECRETISH.test(event.target.key)) {
            steps.push({ do: "press", key: event.target.key });
          }
          if (steps.length >= 100) break;
          continue;
        }
        if (!event.target?.name || !["click", "input", "select", "check"].includes(event.kind)) continue;
        const name = event.target.name;
        if (event.kind === "click") {
          if (["input", "textarea", "select", "textbox"].includes(event.target.role)) continue;
          steps.push({ do: "click", name });
        } else if (event.kind === "select") {
          const value = typeof event.target.value === "string" && !SECRETISH.test(event.target.value)
            ? event.target.value : "";
          steps.push({ do: "select", name, value });
        } else if (event.kind === "check") {
          steps.push({ do: "check", name, ...(typeof event.target.checked === "boolean" ? { checked: event.target.checked } : {}) });
        } else if (["input", "textarea", "textbox"].includes(event.target.role)) {
          // Personal recordings never store typed values; a legacy literal
          // that looks secret must become a named input, never a stored step.
          const literal = typeof event.value === "string" && !SECRETISH.test(event.value) ? event.value : undefined;
          const input = `input-${inputs.length + 1}`;
          if (literal === undefined) inputs.push({ name: input, description: name });
          steps.push({ do: "type", name, value: literal ?? `{{${input}}}` });
        }
        if (steps.length >= 100) break;
      }
      const flow = saveFlow({ site: args.site, name: args.name, description: "Review the recorded targets before replay.",
        inputs, steps });
      return { name: flow.name, site: flow.site, steps: flow.steps.length, inputs: flow.inputs };
    }
  }
}
