// Section 6 (WINTETHER-1.0-IMPLEMENTATION.md): 6A personal recording secret
// hygiene and 6B gallery preview/import/edit lifecycle. Unit/fake evidence
// only -- no headed browsers. Live both-browser replay is left to the
// personal lane (see the steps at the bottom of this file's header in the
// delivery report).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "wintether-recording-gallery-"));
process.env.WINTETHER_HOME = home;
const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

const { PersonalRecording } = await import("../host/personal-recording.js");
const { browserLibrary, libraryTools, listRecords, storeRecord } =
  await import("../host/browser-library.js");
const { previewLibraryImport, importLibrary } = await import("../host/library-transfer.js");
const { getFlow, listFlows, runFlow } = await import("../host/flows.js");
const { eventsOf, readSession } = await import("../host/sites.js");
const { diagnosticsReport } = await import("../host/diagnostics.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

// Synthetic markers: each is >=24 alphanumerics so SECRETISH also sees them,
// and each is unique so a hit anywhere is attributable to exactly one source.
const PASSWORD_MARKER = `fixture-password-${globalThis.crypto.randomUUID()}`;
const PAUSED_MARKER = "PAUSEDSECRET8a2b4c6d0e1f3975a8b3c5d7e";
const NAMED_MARKER = "NAMEDINPUT9d5c3b7a1e8f20496b3d7e5a2b";
const SELECT_MARKER = "SELECTSECRET3c7e9a1b5d20486f0a3c7e9b1d";
const URL_MARKER = "URLSECRET4e6a8c0d2b5f7913a9c2e4068a1f";
const ALL_MARKERS = [PASSWORD_MARKER, PAUSED_MARKER, NAMED_MARKER, SELECT_MARKER, URL_MARKER];

function assertMarkersAbsent(surfaces) {
  for (const [where, text] of Object.entries(surfaces)) {
    for (const marker of [...ALL_MARKERS, "token=" + URL_MARKER, "#" , "PauserOnlyButton".slice(0, 9)]) {
      // "#" checked separately below; skip it here (URLs legitimately have no
      // fragment in recordings but other surfaces may contain "#").
      if (marker === "#") continue;
      assert.equal(text.includes(marker), false, `${where} leaked ${marker}`);
    }
  }
}

test("6A: password, paused and named-input markers never reach storage, exports, progress or diagnostics", async () => {
  const origin = "https://example.test";
  const site = "example.test";
  // Default writer = real ingest() into this temp HOME, so the saved
  // recording files are the ones searched below.
  const recording = new PersonalRecording(origin,
    `${origin}/form?token=${URL_MARKER}&ok=1#frag${URL_MARKER}`);
  const id = recording.status().id;
  recording.observe(`${origin}/form?token=${URL_MARKER}`, [
    { ref: "r1", role: "password", name: "Password" },
    { ref: "r2", role: "textbox", name: "City" },
    { ref: "r3", role: "button", name: "Go" },
    { ref: "r4", role: "button", name: "PauserOnlyButton" },
    { ref: "r5", role: "select", name: "Country" },
  ]);
  // Password field: typed value and a key-action carrying the marker.
  recording.capture("type", "r1", `${origin}/form`, { text: PASSWORD_MARKER, value: PASSWORD_MARKER });
  recording.capture("key", "r1", `${origin}/form`, { key: PASSWORD_MARKER });
  // Normal named input: value is never stored, only the field is recorded.
  recording.capture("type", "r2", `${origin}/form`, { text: NAMED_MARKER, value: NAMED_MARKER });
  // Secret-looking select value is dropped.
  recording.capture("select", "r5", `${origin}/form`, { value: SELECT_MARKER });
  recording.capture("click", "r3", `${origin}/form`);
  // Paused: every action (including a uniquely-named button) is omitted.
  recording.setPaused(true);
  recording.capture("type", "r2", `${origin}/form`, { text: PAUSED_MARKER, value: PAUSED_MARKER });
  recording.capture("click", "r4", `${origin}/form`);
  recording.capture("key", "r2", `${origin}/form`, { key: PAUSED_MARKER });
  recording.setPaused(false);
  // Sensitive query/fragment on navigation is stripped.
  recording.capture("navigate", null, `${origin}/done?session=${URL_MARKER}&ok=1#${URL_MARKER}`);
  const statusBeforeStop = recording.status();
  recording.stop();

  const conversion = await browserLibrary("browser_recording_save_flow",
    { site, id, name: "Recorded Six" });
  const flow = getFlow("Recorded Six", site);

  // Named input is suppliable at replay: the step holds a {{hole}} and the
  // flow declares it; a fake hub receives the user-supplied value at runtime.
  const cityStep = flow.steps.find(step => step.do === "type" && step.name === "City");
  assert.ok(cityStep, JSON.stringify(flow.steps));
  const hole = cityStep.value.match(/^\{\{([\w-]+)\}\}$/)?.[1];
  assert.ok(hole, `City step should be a named input hole, got ${cityStep.value}`);
  assert.ok(flow.inputs.some(input => input.name === hole && input.description === "City"),
    JSON.stringify(flow.inputs));
  const passwordStep = flow.steps.find(step => step.do === "type" && step.name === "Password");
  assert.ok(passwordStep && /^\{\{[\w-]+\}\}$/.test(passwordStep.value), JSON.stringify(flow.steps));

  const typedAtRuntime = [];
  const hub = {
    async callTab(_handle, method, params) {
      if (method === "find") return { ref: "r1" };
      if (method === "type") typedAtRuntime.push(params.text);
      return { note: method };
    },
    allTabs: () => [],
  };
  const replayInputs = { [hole]: NAMED_MARKER };
  for (const step of flow.steps) {
    const m = String(step.value ?? "").match(/^\{\{([\w-]+)\}\}$/);
    if (m && replayInputs[m[1]] === undefined) replayInputs[m[1]] = "supplied-at-replay";
  }
  const replay = await runFlow(hub, "tab1", flow, replayInputs, { budgetMs: 10000 });
  assert.equal(replay.next, null, JSON.stringify(replay));
  assert.ok(typedAtRuntime.includes(NAMED_MARKER), "named input supplied at replay reaches the page");

  // Paused actions omitted from the converted workflow.
  assert.equal(flow.steps.some(step => step.name === "PauserOnlyButton"), false);
  assert.equal(JSON.stringify(flow).includes("PauserOnlyButton"), false);

  // --- Search every surface for every literal marker. ---
  const sessionDir = join(home, "sites", site, "sessions");
  const savedRecordingText = readdirSync(sessionDir)
    .map(file => readFileSync(join(sessionDir, file), "utf8")).join("\n");
  const flowText = readFileSync(join(home, "sites", site, "flows", "recorded-six.json"), "utf8");
  const exportBundle = await browserLibrary("library_export", {});
  const diagnostics = await diagnosticsReport({
    driverPathValue: join(root, "package.json"), tools: new Set(),
  });
  const surfaces = {
    "status (progress/activity)": JSON.stringify([statusBeforeStop, recording.status(), conversion]),
    "saved recording files": savedRecordingText,
    "eventsOf": JSON.stringify(eventsOf(site, id)),
    "readSession output": readSession(site, id),
    "converted flow file": flowText,
    "converted flow object": JSON.stringify(flow),
    "library export": JSON.stringify(exportBundle),
    "diagnosticsReport": JSON.stringify(diagnostics),
  };
  assertMarkersAbsent(surfaces);
  // Sensitive URL data: no query or fragment survives in recorded URLs.
  for (const event of eventsOf(site, id)) {
    assert.equal(event.url.includes("?"), false, event.url);
    assert.equal(event.url.includes("#"), false, event.url);
    assert.equal(event.url.includes(URL_MARKER), false, event.url);
  }
  assert.equal(eventsOf(site, id)[0].url, `${origin}/form`);
});

test("6A: origin change via capture ends the recording; observe rejects it", () => {
  const origin = "https://example.test";
  const events = [];
  const recording = new PersonalRecording(origin, `${origin}/one`, items => events.push(...items));
  recording.observe(`${origin}/one`, [{ ref: "r1", role: "button", name: "Go" }]);
  assert.throws(
    () => recording.capture("click", "r1", "https://other.test/evil"),
    /different origin/);
  assert.equal(recording.status().stopped, true);
  const count = recording.status().events;
  recording.capture("click", "r1", `${origin}/one`);
  assert.equal(recording.status().events, count, "stopped recording captures nothing further");
  assert.equal(JSON.stringify(events).includes("other.test"), false);

  const nav = new PersonalRecording(origin, `${origin}/one`, () => {});
  assert.throws(() => nav.capture("navigate", null, "https://other.test/two"), /different origin/);
  assert.equal(nav.status().stopped, true);

  const watched = new PersonalRecording(origin, `${origin}/one`, () => {});
  assert.throws(() => watched.observe("https://other.test/", []), /different origin/);
});

async function librarySnapshot() {
  const byId = (a, b) => String(a.id ?? a.name).localeCompare(String(b.id ?? b.name));
  return JSON.stringify({
    scripts: (await listRecords("scripts")).sort(byId),
    watches: (await listRecords("watches")).sort(byId),
    desktopRoutines: (await listRecords("desktop-routines")).sort(byId),
    flows: listFlows().sort(byId),
  });
}

test("6B: one preview path shows origin/actions/inputs, import lands disabled, stale bundle rejected, explicit activation only", async () => {
  const codeMarker = "GALLERYCODE5b7d9e1a3c597f0b2d4e6a8c";
  const bundle = {
    format: 1,
    flows: [{ name: "Gallery Flow", site: "gallery.example.com",
      inputs: [{ name: "city", description: "City" }],
      steps: [
        { do: "open", url: `https://gallery.example.com/?token=${URL_MARKER}` },
        { do: "type", name: "City", value: "{{city}}" },
      ] }],
    scripts: [
      { name: "Gallery Script", origin: "https://gallery.example.com",
        kind: "javascript", code: `window.__gallery6 = "${codeMarker}";` },
      { name: "Lone Valid", origin: "https://gallery.example.com",
        kind: "javascript", code: "window.__lone = 1;" },
    ],
    watches: [{ name: "Gallery Watch", url: "https://gallery.example.com/status",
      text: "Ready", interval_minutes: 60 }],
  };
  const before = await librarySnapshot();

  // Single preview/validation path: host function and browser tool agree.
  const direct = previewLibraryImport(bundle);
  const viaTool = await browserLibrary("library_import_preview", { bundle });
  assert.deepEqual(viaTool, direct);
  assert.equal(direct.valid, true, JSON.stringify(direct.items));
  const flowItem = direct.items.find(item => item.kind === "flow");
  assert.equal(flowItem.site, "gallery.example.com");
  assert.deepEqual(flowItem.actions, ["open", "type"]);
  assert.deepEqual(flowItem.inputs, ["city"]);
  const scriptItem = direct.items.find(item => item.kind === "script" && item.name === "Gallery Script");
  assert.equal(scriptItem.origin, "https://gallery.example.com");
  assert.deepEqual(scriptItem.actions, ["javascript"]);
  assert.equal(scriptItem.enabledAfterImport, false);
  const watchItem = direct.items.find(item => item.kind === "watch");
  assert.equal(watchItem.origin, "https://gallery.example.com");
  assert.equal(watchItem.enabledAfterImport, false);
  // Preview shows no values: no script code, no URL secret.
  const previewText = JSON.stringify(direct);
  assert.equal(previewText.includes(codeMarker), false);
  assert.equal(previewText.includes(URL_MARKER), false);

  // Cancel: previewing alone leaves the library byte-identical.
  assert.equal(await librarySnapshot(), before);

  // Stale bundle: content changed after preview is refused wholesale.
  const tampered = structuredClone(bundle);
  tampered.scripts[0].code += "// tampered after preview";
  await assert.rejects(
    browserLibrary("library_import", { bundle: tampered, expected_preview_hash: direct.previewHash }),
    /changed since.*previewed/i);
  assert.equal(await librarySnapshot(), before);

  // The reviewed bundle imports; every script/watch lands disabled.
  const summary = await browserLibrary("library_import",
    { bundle, expected_preview_hash: direct.previewHash });
  assert.deepEqual(
    { flows: summary.flows, scripts: summary.scripts, watches: summary.watches, skipped: summary.skipped.length },
    { flows: 1, scripts: 2, watches: 1, skipped: 0 });
  const scripts = await listRecords("scripts");
  const imported = scripts.find(record => record.name === "Gallery Script");
  assert.ok(imported && imported.enabled === false, JSON.stringify(scripts));
  assert.equal((await listRecords("watches")).find(record => record.name === "Gallery Watch").enabled, false);

  // Imported scripts cannot run before activation.
  let runs = 0;
  const runScript = async script => { runs++; return `ran ${script.code}`; };
  await assert.rejects(browserLibrary("browser_script_run", { id: imported.id }, runScript), /disabled/);
  assert.equal(runs, 0);

  // Script preview: origin/actions/inputs and a revision, never code.
  const scriptPreview = await browserLibrary("browser_script_preview", { id: imported.id });
  assert.equal(scriptPreview.origin, "https://gallery.example.com");
  assert.deepEqual(scriptPreview.actions, ["javascript"]);
  assert.deepEqual(scriptPreview.inputs, []);
  assert.equal(scriptPreview.enabled, false);
  assert.equal(scriptPreview.code, undefined);
  assert.match(scriptPreview.revision, /^[0-9a-f]{64}$/);

  // Activation with a stale revision is refused; with the previewed one works.
  await assert.rejects(
    browserLibrary("browser_script_enable", { id: imported.id, expected_revision: "0".repeat(64) }),
    /changed since.*previewed/i);
  assert.equal((await listRecords("scripts")).find(r => r.id === imported.id).enabled, false);
  const enabled = await browserLibrary("browser_script_enable",
    { id: imported.id, expected_revision: scriptPreview.revision });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.code, undefined);
  assert.notEqual(enabled.revision, scriptPreview.revision);
  assert.match(await browserLibrary("browser_script_run", { id: imported.id }, runScript), /ran /);
  assert.equal(runs, 1);

  // Export always disables scripts, even a currently-enabled one.
  const exported = await browserLibrary("library_export", {});
  assert.equal(exported.scripts.find(s => s.name === "Gallery Script").enabled, false);
  assert.equal(JSON.stringify(exported).includes(URL_MARKER), false,
    "export scrubs the secret URL parameter from flows");
});

test("6B: edit, duplicate and delete, with stale edits rejected without corruption", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  await storeRecord("scripts", { id, name: "Editable", origin: "https://gallery.example.com",
    kind: "javascript", code: "window.__v1 = 1;", enabled: false });
  let runs = 0;
  const runScript = async () => { runs++; return "ran"; };

  const preview = await browserLibrary("browser_script_preview", { id });
  const edited = await browserLibrary("browser_script_update",
    { id, expected_revision: preview.revision, code: "window.__v2 = 2;", name: "Edited" });
  assert.equal(edited.name, "Edited");
  assert.equal(edited.code, undefined);
  assert.notEqual(edited.revision, preview.revision);
  assert.equal((await browserLibrary("browser_script_get", { id })).code, "window.__v2 = 2;");
  assert.equal((await browserLibrary("browser_script_get", { id })).enabled, false,
    "edit preserves the disabled state");

  // Duplicate lands disabled and cannot run.
  const copy = await browserLibrary("browser_script_duplicate", { id });
  assert.notEqual(copy.id, id);
  assert.match(copy.name, /Edited copy/);
  assert.equal(copy.enabled, false);
  await assert.rejects(browserLibrary("browser_script_run", { id: copy.id }, runScript), /disabled/);
  assert.equal(runs, 0);
  assert.equal((await browserLibrary("browser_script_get", { id: copy.id })).code,
    "window.__v2 = 2;");

  // Stale edit: record changed after preview, patch based on the old
  // revision is rejected and the newer content survives untouched.
  const stalePreview = await browserLibrary("browser_script_preview", { id });
  const current = await browserLibrary("browser_script_get", { id });
  await storeRecord("scripts", { ...current, code: "window.__v3 = 3;" });
  await assert.rejects(browserLibrary("browser_script_update",
    { id, expected_revision: stalePreview.revision, code: "window.__stale = 0;" }),
    /changed since.*previewed/i);
  assert.equal((await browserLibrary("browser_script_get", { id })).code, "window.__v3 = 3;");

  // Delete removes only the copy.
  assert.equal(await browserLibrary("browser_script_remove", { id: copy.id }), "Deleted");
  await assert.rejects(browserLibrary("browser_script_get", { id: copy.id }));
  assert.equal((await browserLibrary("browser_script_get", { id })).code, "window.__v3 = 3;");
});

test("6B: malformed, unsafe-path and duplicate items are rejected without corrupting existing items; one valid local import succeeds", async () => {
  const sentinelId = "55555555-5555-4555-8555-555555555555";
  await storeRecord("scripts", { id: sentinelId, name: "Sentinel", origin: "https://gallery.example.com",
    kind: "javascript", code: "window.__sentinel = 1;", enabled: true });
  const before = await librarySnapshot();

  const bundle = {
    format: 1,
    flows: [
      { name: "Broken Flow", site: "gallery.example.com", steps: [{ do: "type" }] },
    ],
    scripts: [
      { name: "Bad Origin", origin: "file:///etc/passwd", kind: "javascript", code: "1" },
      { name: "Traversal", origin: "https://gallery.example.com", kind: "javascript",
        code: "window.__trav = 1;", id: "../../evil" },
      { name: "Lone Valid2", origin: "https://gallery.example.com", kind: "javascript", code: "window.__lone2 = 1;" },
      { name: "Lone Valid2", origin: "https://gallery.example.com", kind: "javascript", code: "window.__lone2dup = 1;" },
    ],
    watches: [{ name: "Bad Watch", url: "not a url", text: "Hi", interval_minutes: 60 }],
  };
  const preview = previewLibraryImport(bundle);
  assert.equal(preview.valid, false);
  assert.equal(preview.items.find(item => item.name === "Lone Valid2" && item.duplicate).valid, true);
  const summary = await importLibrary(bundle, { storeRecord });
  assert.equal(summary.scripts, 2, "Traversal-named + Lone Valid2 land; Bad Origin and the duplicate skip");
  assert.ok(summary.skipped.length >= 4, JSON.stringify(summary.skipped));
  assert.ok(summary.skipped.some(item => /Duplicate/.test(item.reason)), JSON.stringify(summary.skipped));

  // Unsafe paths: traversal ids are refused by the UUID schema / storeRecord,
  // and an imported traversal id is replaced by a generated UUID inside the
  // library directory -- nothing is written outside it.
  await assert.rejects(browserLibrary("browser_script_get", { id: "../../evil" }));
  await assert.rejects(browserLibrary("browser_script_remove", { id: "../../evil" }));
  await assert.rejects(storeRecord("scripts", { id: "../evil", name: "X",
    origin: "https://gallery.example.com", kind: "javascript", code: "1" }));
  assert.equal(existsSync(join(home, "evil.json")), false);
  assert.equal(existsSync(join(home, "library", "evil.json")), false);
  const trav = (await listRecords("scripts")).find(record => record.name === "Traversal");
  assert.match(trav.id, /^[0-9a-f-]{36}$/);
  assert.ok(existsSync(join(home, "library", "scripts", trav.id + ".json")));
  assert.equal(trav.enabled, false);

  // Existing items intact after every rejection above.
  const sentinel = (await listRecords("scripts")).find(record => record.id === sentinelId);
  assert.equal(sentinel.code, "window.__sentinel = 1;");
  assert.equal(sentinel.enabled, true);

  // Duplicate flow against an existing flow is skipped, original untouched.
  const existing = listFlows("gallery.example.com").find(flow => flow.name === "Gallery Flow");
  assert.ok(existing);
  const dupSummary = await importLibrary({ format: 1, flows: [
    { name: "Gallery Flow", site: "gallery.example.com",
      steps: [{ do: "open", url: "https://gallery.example.com/other" }] },
  ] }, { storeRecord });
  assert.equal(dupSummary.flows, 0);
  assert.equal(dupSummary.skipped.length, 1);
  assert.deepEqual(getFlow("Gallery Flow", "gallery.example.com").steps, existing.steps);
  assert.notEqual(before, await librarySnapshot()); // valid items landed; sentinel still fine
  assert.equal((await listRecords("scripts")).find(r => r.id === sentinelId).code,
    "window.__sentinel = 1;");

  // One valid local import: a bundle read back from a local file.
  const localBundle = { format: 1, scripts: [
    { name: "Local File Import", origin: "https://gallery.example.com",
      kind: "css", code: "body { color: red; }" },
  ] };
  const localPath = join(home, "local-bundle.json");
  writeFileSync(localPath, JSON.stringify(localBundle));
  const fromDisk = JSON.parse(readFileSync(localPath, "utf8"));
  const localPreview = await browserLibrary("library_import_preview", { bundle: fromDisk });
  assert.equal(localPreview.valid, true);
  const localSummary = await browserLibrary("library_import",
    { bundle: fromDisk, expected_preview_hash: localPreview.previewHash });
  assert.equal(localSummary.scripts, 1);
  const localScript = (await listRecords("scripts")).find(record => record.name === "Local File Import");
  assert.equal(localScript.enabled, false);
  assert.equal(localScript.kind, "css");
});

test("6B: atomic writes survive a simulated interrupted save and reload intact", async () => {
  const id = "66666666-6666-4666-8666-666666666666";
  await storeRecord("scripts", { id, name: "Atomic", origin: "https://gallery.example.com",
    kind: "javascript", code: "window.__atomic = 1;", enabled: false });
  const scriptsDir = join(home, "library", "scripts");
  const recordPath = join(scriptsDir, id + ".json");
  // Interrupted save: a torn sibling temp file, exactly what writeJsonAtomic
  // stages before its rename. The live record must be untouched.
  const torn = `${recordPath}.${process.pid}.01234567-0123-4123-8123-012345678901.tmp`;
  writeFileSync(torn, '{"id":"6666', "utf8");
  const reloaded = (await listRecords("scripts")).find(record => record.id === id);
  assert.equal(reloaded.code, "window.__atomic = 1;");
  assert.deepEqual(JSON.parse(readFileSync(recordPath, "utf8")), reloaded);
  rmSync(torn, { force: true });
  // A subsequent successful save replaces atomically and leaves no temp file.
  await storeRecord("scripts", { ...reloaded, code: "window.__atomic = 2;" });
  assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).code, "window.__atomic = 2;");
  assert.equal(readdirSync(scriptsDir).some(file => file.endsWith(".tmp")), false);
  assert.equal((await listRecords("scripts")).find(record => record.id === id).code,
    "window.__atomic = 2;");
});

test("6B: gallery tools are registered for preview, update, duplicate and import preview", () => {
  for (const name of ["browser_script_preview", "browser_script_update",
    "browser_script_duplicate", "library_import_preview",
    "browser_script_enable", "library_import"]) {
    assert.ok(libraryTools.includes(name), name);
  }
});

test("6B: disk duplicate scripts flagged in preview and skipped in import; CLI bridges library-preview/library-import work", async () => {
  const existingId = "77777777-7777-4777-8777-777777777777";
  await storeRecord("scripts", {
    id: existingId,
    name: "Disk Dup",
    origin: "https://diskdup.example.com",
    kind: "javascript",
    code: "window.__orig = 1;",
    enabled: true,
  });

  const bundle = {
    format: 1,
    scripts: [
      { name: "Disk Dup", origin: "https://diskdup.example.com", kind: "javascript", code: "window.__new = 2;" },
      { name: "Fresh Bridge Script", origin: "https://diskdup.example.com", kind: "css", code: "body { margin: 0; }" },
    ],
  };

  const preview = previewLibraryImport(bundle);
  assert.equal(preview.items.find(i => i.name === "Disk Dup").duplicate, true);
  assert.equal(preview.items.find(i => i.name === "Fresh Bridge Script").duplicate, false);

  const cli = join(root, "host", "wintether.js");
  const cliPreview = spawnSync(process.execPath, [cli, "library-preview"], {
    input: JSON.stringify({ bundle }),
    encoding: "utf8",
    env: { ...process.env, WINTETHER_HOME: home },
  });
  assert.equal(cliPreview.status, 0, cliPreview.stderr);
  const parsedPreview = JSON.parse(cliPreview.stdout);
  assert.equal(parsedPreview.previewHash, preview.previewHash);
  assert.equal(parsedPreview.items.find(i => i.name === "Disk Dup").duplicate, true);

  const cliImport = spawnSync(process.execPath, [cli, "library-import"], {
    input: JSON.stringify({ bundle, expected_preview_hash: parsedPreview.previewHash }),
    encoding: "utf8",
    env: { ...process.env, WINTETHER_HOME: home },
  });
  assert.equal(cliImport.status, 0, cliImport.stderr);
  const summary = JSON.parse(cliImport.stdout);
  assert.equal(summary.scripts, 1);
  assert.equal(summary.skipped.length, 1);
  assert.match(summary.skipped[0].reason, /Duplicate/);

  const scripts = await listRecords("scripts");
  assert.equal(scripts.find(s => s.id === existingId).code, "window.__orig = 1;");
  assert.equal(scripts.find(s => s.name === "Fresh Bridge Script").enabled, false);
});

// Live steps still pending (personal lane, both signed-in browsers):
//  1. Start a personal recording on an approved origin in Chrome and in Edge.
//  2. Type the three synthetic markers (password field / during pause /
//     normal named input), pause+resume, navigate within the origin, then
//     navigate to a second origin and confirm recording stops.
//  3. Stop, save as flow, replay with the named input supplied at replay.
//  4. Search ~/.wintether/sites/<host>/sessions and the exported bundle for
//     each literal marker (expect: absent everywhere).
//  5. In the tray library: import a .user.js (lands Off), preview it
//     (origin + code), toggle it on only after preview, run it; edit it in
//     the tray and confirm a stale host-side enable is refused.
//  6. Restart the host and confirm the saved task and library reload.
