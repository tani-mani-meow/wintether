// Library export/import for user-created content (flows, scripts, watches).
// Export scrubs secret-looking step values into named inputs. Import is
// deliberately inert: scripts and watches land disabled, flows are saved
// but never run, and every record is re-validated on the target machine.
// Per-item failures are reported in `skipped` instead of aborting the batch.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HOME } from "./config.js";
import { FLOW_FORMAT_VERSION, listFlows, saveFlow, slug, validateFlowSteps } from "./flows.js";
import { checkAddress } from "./browser-policy.js";
import { SECRETISH, safe } from "./sites.js";

const TEXT_STEP_FIELDS = ["value", "text", "url", "message"];
const SECRET_NAME = /pass|secret|token|otp|pin|cvv|cvc|card|auth|credential|private[-_ ]?key|api[-_ ]?key/i;
const HOLE = /\{\{\s*([\w-]+)\s*\}\}/g;

function scrubUrlForExport(value) {
  try {
    const url = new URL(value);
    url.username = url.password = url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_NAME.test(key) || SECRETISH.test(url.searchParams.get(key) ?? "")) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return value; }
}

export function scrubFlowForExport(flow) {
  const inputs = [...(flow.inputs ?? [])];
  let counter = inputs.length;
  const hole = (copy, field) => {
    counter++;
    const name = `input-${counter}`;
    inputs.push({ name, description: `${copy.do} value` });
    copy[field] = `{{${name}}}`;
  };
  const steps = (flow.steps ?? []).map(step => {
    const copy = { ...step };
    for (const field of TEXT_STEP_FIELDS) {
      const value = copy[field];
      if (typeof value !== "string" || value.includes("{{") || copy.secret) continue;
      if (field === "url") {
        const cleaned = scrubUrlForExport(value);
        if (!SECRETISH.test(cleaned)) { copy[field] = cleaned; continue; }
        hole(copy, field);
      } else if (SECRETISH.test(value) || SECRET_NAME.test(copy.name ?? "")) hole(copy, field);
    }
    return copy;
  });
  return { ...flow, version: FLOW_FORMAT_VERSION, steps, inputs };
}

export async function exportLibrary(listRecords) {
  const [scripts, watches, desktopRoutines] = await Promise.all([
    listRecords("scripts"), listRecords("watches"), listRecords("desktop-routines")]);
  return {
    format: 1,
    exportedAt: Date.now(),
    flows: listFlows().map(scrubFlowForExport),
    scripts: scripts.map(({ code, ...rest }) => ({ ...rest, code, enabled: false })),
    watches: watches.map(({ id, nextRun, ...rest }) => ({ ...rest, enabled: false })),
    desktopRoutines: (desktopRoutines ?? []).map(({ id, ...rest }) => rest),
  };
}

const flowShape = z.object({
  name: z.string().min(1).max(80), site: z.string().min(1).max(253),
  description: z.string().max(500).optional(), inputs: z.array(z.object({ name: z.string() }).passthrough()).optional(),
  steps: z.array(z.object({ do: z.string() }).passthrough()).min(1).max(200),
}).passthrough();
const scriptShape = z.object({
  name: z.string().min(1).max(80), origin: z.string().url(),
  kind: z.enum(["javascript", "css"]), code: z.string().min(1).max(32768),
}).passthrough();
const watchShape = z.object({
  name: z.string().min(1).max(80), url: z.string().url(), text: z.string().min(1).max(160),
  interval_minutes: z.number().int().min(1).max(1440), condition: z.enum(["appears", "disappears"]).optional(),
}).passthrough();
// Mirrors the desktop-routines step union; duplicated here to avoid an
// import cycle (desktop-routines -> browser-library -> this module).
const locatorShape = z.object({ label: z.string().min(1).max(200), role: z.string().max(80).optional() }).passthrough();
const routineShape = z.object({
  name: z.string().min(1).max(80), app: z.string().min(1).max(120), version: z.number().int().min(1).max(2).optional(),
  steps: z.array(z.discriminatedUnion("action", [
    z.object({ action: z.literal("click"), locator: locatorShape }).passthrough(),
    z.object({ action: z.literal("set"), locator: locatorShape, input: z.string().min(1).max(80) }).passthrough(),
    z.object({ action: z.literal("type"), locator: locatorShape, input: z.string().min(1).max(80) }).passthrough(),
    z.object({ action: z.literal("key"), key: z.string().min(1).max(40) }).passthrough(),
  ])).min(1).max(30),
}).passthrough();

function assertBundle(bundle) {
  if (!bundle || typeof bundle !== "object" || bundle.format !== 1) {
    throw new Error("Unsupported library bundle format.");
  }
  if (JSON.stringify(bundle).length > 2_000_000) throw new Error("Library bundle is too large.");
}
export function bundlePreviewHash(bundle) {
  return createHash("sha256").update(JSON.stringify(bundle)).digest("hex");
}
function flowHost(site) {
  return safe(String(site).replace(/^https?:\/\//, "").split("/")[0]);
}
function normalizedFlow(raw) {
  const flow = flowShape.parse(raw);
  validateFlowSteps(flow.steps);
  return { ...flow, host: flowHost(flow.site) };
}
function normalizedScript(raw) {
  const script = scriptShape.parse(raw);
  const url = new URL(checkAddress(script.origin));
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Script origin must be http(s).");
  return { name: script.name, origin: url.origin, kind: script.kind, code: script.code };
}
function normalizedWatch(raw) {
  const watch = watchShape.parse(raw);
  const url = checkAddress(watch.url);
  if (url === "about:blank") throw new Error("Watch URL must be a web URL.");
  return { name: watch.name, url, text: watch.text, interval_minutes: watch.interval_minutes,
    condition: watch.condition ?? "appears" };
}
function normalizedRoutine(raw) {
  const routine = routineShape.parse(raw);
  return { name: routine.name, app: routine.app, version: routine.version ?? 1, steps: routine.steps };
}
function stepInputNames(steps) {
  const names = new Set();
  for (const step of steps ?? []) for (const field of ["url", "selector", "name", "value", "text", "message", "key", "frame"]) {
    if (typeof step?.[field] === "string") for (const match of step[field].matchAll(HOLE)) names.add(match[1]);
  }
  return [...names];
}
function readScriptsFromDiskSync() {
  const scriptsDir = join(HOME, "library", "scripts");
  if (!existsSync(scriptsDir)) return [];
  const out = [];
  for (const file of readdirSync(scriptsDir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(scriptsDir, file), "utf8"));
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {}
  }
  return out;
}
// One preview/validation path shared with import: validating here writes
// nothing, so cancelling after a preview leaves the library untouched. The
// summary names origins, actions and inputs only -- never step values, watch
// URLs past their origin, or script code -- so it is safe to show before
// activation. Passing previewHash back as expectedPreviewHash to import makes
// a bundle edited after preview fail instead of importing unreviewed content.
export function previewLibraryImport(bundle, { existingScripts } = {}) {
  assertBundle(bundle);
  const items = [];
  const existingFlows = new Set(listFlows().map(flow => `${flow.site}\0${flow.id}`));
  const seenFlows = new Set();
  for (const raw of bundle.flows ?? []) {
    try {
      const flow = normalizedFlow(raw);
      const key = `${flow.host}\0${slug(flow.name)}`;
      const conflict = existingFlows.has(key) || seenFlows.has(key);
      seenFlows.add(key);
      const declared = (flow.inputs ?? []).map(input => input.name).filter(name => typeof name === "string");
      items.push({ kind: "flow", name: flow.name, valid: true, conflict, site: flow.host,
        actions: flow.steps.map(step => step.do), inputs: [...new Set([...declared, ...stepInputNames(flow.steps)])] });
    } catch (error) {
      items.push({ kind: "flow", name: raw?.name ?? "?", valid: false, reason: error.message, actions: [], inputs: [] });
    }
  }
  const existingScriptKeys = new Set(
    (existingScripts ?? readScriptsFromDiskSync())
      .filter(s => s && typeof s.origin === "string" && typeof s.name === "string")
      .map(s => `${s.origin}\0${s.name}`)
  );
  const seenScripts = new Set();
  for (const raw of bundle.scripts ?? []) {
    try {
      const script = normalizedScript(raw);
      const key = `${script.origin}\0${script.name}`;
      const duplicate = existingScriptKeys.has(key) || seenScripts.has(key);
      seenScripts.add(key);
      items.push({ kind: "script", name: script.name, valid: true, duplicate, origin: script.origin,
        actions: [script.kind], inputs: [], enabledAfterImport: false, codeBytes: Buffer.byteLength(script.code) });
    } catch (error) {
      items.push({ kind: "script", name: raw?.name ?? "?", valid: false, reason: error.message, actions: [], inputs: [] });
    }
  }
  for (const raw of bundle.watches ?? []) {
    try {
      const watch = normalizedWatch(raw);
      items.push({ kind: "watch", name: watch.name, valid: true, origin: new URL(watch.url).origin,
        actions: ["poll"], inputs: [], enabledAfterImport: false, intervalMinutes: watch.interval_minutes });
    } catch (error) {
      items.push({ kind: "watch", name: raw?.name ?? "?", valid: false, reason: error.message, actions: [], inputs: [] });
    }
  }
  for (const raw of bundle.desktopRoutines ?? []) {
    try {
      const routine = normalizedRoutine(raw);
      items.push({ kind: "desktop-routine", name: routine.name, valid: true, app: routine.app,
        actions: routine.steps.map(step => step.action),
        inputs: [...new Set(routine.steps.map(step => step.input).filter(Boolean))] });
    } catch (error) {
      items.push({ kind: "desktop-routine", name: raw?.name ?? "?", valid: false, reason: error.message, actions: [], inputs: [] });
    }
  }
  return { format: 1, items, previewHash: bundlePreviewHash(bundle),
    valid: items.every(item => item.valid), conflicts: items.filter(item => item.conflict).length };
}

export async function importLibrary(bundle, { storeRecord, listRecords, existingScripts, expectedPreviewHash } = {}) {
  assertBundle(bundle);
  if (expectedPreviewHash !== undefined && expectedPreviewHash !== bundlePreviewHash(bundle)) {
    throw new Error("Library changed since it was previewed. Preview the import again before importing.");
  }
  const summary = { flows: 0, scripts: 0, watches: 0, desktopRoutines: 0, skipped: [] };
  for (const raw of bundle.flows ?? []) {
    try {
      const flow = normalizedFlow(raw);
      saveFlow({ site: flow.site, name: flow.name, description: flow.description ?? "",
        inputs: flow.inputs ?? [], steps: flow.steps }, { exclusive: true });
      summary.flows++;
    } catch (error) { summary.skipped.push({ kind: "flow", name: raw?.name ?? "?", reason: error.message }); }
  }
  const existingScriptsList = existingScripts ?? (listRecords ? await listRecords("scripts") : readScriptsFromDiskSync());
  const existingScriptKeys = new Set(
    existingScriptsList
      .filter(s => s && typeof s.origin === "string" && typeof s.name === "string")
      .map(s => `${s.origin}\0${s.name}`)
  );
  const seenScripts = new Set();
  for (const raw of bundle.scripts ?? []) {
    try {
      const script = normalizedScript(raw);
      const key = `${script.origin}\0${script.name}`;
      if (existingScriptKeys.has(key)) throw new Error("Duplicate script already in library.");
      if (seenScripts.has(key)) throw new Error("Duplicate script in this bundle.");
      seenScripts.add(key);
      await storeRecord("scripts", { name: script.name, origin: script.origin, kind: script.kind,
        code: script.code, enabled: false, id: randomUUID() });
      summary.scripts++;
    } catch (error) { summary.skipped.push({ kind: "script", name: raw?.name ?? "?", reason: error.message }); }
  }
  for (const raw of bundle.watches ?? []) {
    try {
      const watch = normalizedWatch(raw);
      await storeRecord("watches", { name: watch.name, url: watch.url, text: watch.text,
        interval_minutes: watch.interval_minutes, condition: watch.condition,
        enabled: false, id: randomUUID(), nextRun: Date.now() });
      summary.watches++;
    } catch (error) { summary.skipped.push({ kind: "watch", name: raw?.name ?? "?", reason: error.message }); }
  }
  for (const raw of bundle.desktopRoutines ?? []) {
    try {
      const routine = normalizedRoutine(raw);
      await storeRecord("desktop-routines", { name: routine.name, app: routine.app,
        version: routine.version, steps: routine.steps, id: randomUUID() });
      summary.desktopRoutines++;
    } catch (error) { summary.skipped.push({ kind: "desktop-routine", name: raw?.name ?? "?", reason: error.message }); }
  }
  return summary;
}
