import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-phase6-"));
process.env.WINTETHER_HOME = home;
const {
  FLOW_FORMAT_VERSION, migrateFlow, getFlow, listFlows, saveFlow,
  validateFlowSteps, dryRunFlowSteps, runFlow,
  reorderSteps, duplicateStep, removeStep, updateStep,
} = await import("../host/flows.js");
const { dispatchFlow } = await import("../host/wintether-flows.js");
const { exportLibrary, importLibrary, scrubFlowForExport } = await import("../host/library-transfer.js");
const { listRecords, storeRecord } = await import("../host/browser-library.js");
const { DesktopRecorder, ROUTINE_FORMAT_VERSION, handleDesktopRoutine } = await import("../host/desktop-routines.js");
const { PersonalRecording } = await import("../host/personal-recording.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

test("v1 flow migrates explicitly and round-trips through save as v2", () => {
  const dir = join(home, "sites", "legacy6.example.com", "flows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "old-six.json"), JSON.stringify({
    id: "old-six", name: "Old Six", site: "legacy6.example.com", description: "legacy",
    steps: [{ do: "open", url: "https://legacy6.example.com/" }, { do: "wait", text: "Hi" }],
    created: 7, updated: 9, runs: 3,
  }));
  assert.equal(getFlow("Old Six", "legacy6.example.com").version, 1);
  const migrated = migrateFlow(getFlow("Old Six", "legacy6.example.com"));
  assert.equal(migrated.version, FLOW_FORMAT_VERSION);
  assert.equal(migrated.created, 7);
  const saved = saveFlow({ site: migrated.site, name: migrated.name, description: migrated.description,
    inputs: migrated.inputs ?? [], steps: migrated.steps });
  assert.equal(saved.version, FLOW_FORMAT_VERSION);
  assert.equal(saved.created, 7);
  assert.deepEqual(getFlow("Old Six", "legacy6.example.com").steps, migrated.steps);
  assert.throws(() => migrateFlow({ version: FLOW_FORMAT_VERSION + 1 }), /newer than/);
});

test("Export scrubs secret-looking values but keeps named secret references value-free", () => {
  const scrubbed = scrubFlowForExport({
    steps: [
      { do: "type", name: "Card", value: "1234 5678 9012 3456" },
      { do: "type", name: "Password", secret: "vault-password" },
      { do: "type", name: "City", value: "Berlin" },
    ],
    inputs: [],
  });
  assert.equal(JSON.stringify(scrubbed).includes("1234 5678 9012 3456"), false);
  assert.match(scrubbed.steps[0].value, /^\{\{input-/);
  assert.deepEqual(scrubbed.steps[1], { do: "type", name: "Password", secret: "vault-password" });
  assert.equal(scrubbed.steps[2].value, "Berlin");
  assert.equal(scrubbed.version, FLOW_FORMAT_VERSION);
});

test("Import skips each invalid record per-item and imports desktop routines inertly", async () => {
  const summary = await importLibrary({
    format: 1,
    flows: [
      { name: "Good Six", site: "example.com", steps: [{ do: "open", url: "https://example.com/" }] },
      { name: "Bad Retry", site: "example.com", steps: [{ do: "open", url: "https://example.com/", retries: 9 }] },
    ],
    scripts: [{ name: "Bad Scheme", origin: "file:///etc/passwd", kind: "javascript", code: "1" }],
    watches: [{ name: "Bad Watch", url: "https://example.com/", text: "Hi", interval_minutes: 0 }],
    desktopRoutines: [
      { name: "Good Routine", app: "Notepad", steps: [{ action: "click", locator: { label: "OK" } }] },
      { name: "Bad Routine", app: "Notepad", steps: [{ action: "explode" }] },
    ],
  }, { storeRecord });
  assert.equal(summary.flows, 1);
  assert.equal(summary.desktopRoutines, 1);
  assert.deepEqual(summary.skipped.map(s => s.kind).sort(),
    ["desktop-routine", "flow", "script", "watch"]);
  assert.ok(summary.skipped.every(s => s.reason));
  const routines = await listRecords("desktop-routines");
  assert.equal(routines.find(r => r.name === "Good Routine").version, 1);
  assert.ok(!routines.some(r => r.name === "Bad Routine"));
});

test("Desktop routines are versioned on save and included in library export", async () => {
  const saved = await handleDesktopRoutine("desktop_routine_save",
    { name: "Six Routine", app: "Notepad", steps: [{ action: "key", key: "Enter" }] });
  assert.equal(saved.version, ROUTINE_FORMAT_VERSION);
  const bundle = await exportLibrary(listRecords);
  const exported = bundle.desktopRoutines.find(r => r.name === "Six Routine");
  assert.ok(exported);
  assert.equal(exported.id, undefined);
  assert.equal(exported.version, ROUTINE_FORMAT_VERSION);
});

test("Step validation bounds retries and requires a checkpoint name", () => {
  assert.throws(() => validateFlowSteps([{ do: "open", url: "https://example.com/", retries: 4 }]), /retries/);
  assert.throws(() => validateFlowSteps([{ do: "open", url: "https://example.com/", retry_delay_ms: 6000 }]), /retry_delay_ms/);
  assert.throws(() => validateFlowSteps([{ do: "checkpoint" }]), /checkpoint/i);
  assert.throws(() => validateFlowSteps([{ do: "ask_user", message: "?", retries: 1 }]), /cannot be retried/);
  assert.throws(() => validateFlowSteps([{ do: "bogus" }]), /not a known step kind/);
  validateFlowSteps([{ do: "checkpoint", name: "after-login" },
    { do: "open", url: "https://example.com/", retries: 3, retry_delay_ms: 500 }]);
});

test("Dry-run reports every step without throwing", () => {
  const report = dryRunFlowSteps([
    { do: "open", url: "https://example.com/" },
    { do: "type" },
    { do: "bogus" },
  ]);
  assert.equal(report.valid, false);
  assert.deepEqual(report.steps.map(s => s.ok), [true, false, false]);
  assert.equal(report.errors.length, 2);
  assert.match(report.errors[1].error, /not a known step kind/);
  assert.equal(dryRunFlowSteps([{ do: "wait", ms: 10 }]).valid, true);
  assert.equal(dryRunFlowSteps([]).valid, false);
});

test("validate_flow returns per-step failures and missing inputs for a bad saved file", async () => {
  const dir = join(home, "sites", "bad6.example.com", "flows");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bad.json"), JSON.stringify({
    id: "bad", name: "Bad Six", site: "bad6.example.com", inputs: [{ name: "missing" }],
    steps: [{ do: "open", url: "https://bad6.example.com/{{missing}}" }, { do: "type" }, { do: "bogus" }],
    created: 1, updated: 2, runs: 0,
  }));
  const result = await dispatchFlow("validate_flow",
    { site: "bad6.example.com", name: "Bad Six", inputs: {} }, null, null, null, null);
  assert.equal(result.valid, false);
  assert.deepEqual(result.missing, ["missing"]);
  assert.equal(result.steps, 3);
  assert.deepEqual(result.stepResults.map(s => s.ok), [true, false, false]);

  saveFlow({ site: "bad6.example.com", name: "Good Six", steps: [{ do: "checkpoint", name: "start" }] });
  const good = await dispatchFlow("validate_flow",
    { site: "bad6.example.com", name: "Good Six", inputs: {} }, null, null, null, null);
  assert.equal(good.valid, true);
  assert.equal(good.stepResults[0].ok, true);
});

test("runFlow retries a failing step a bounded number of times and reports the failed step", async () => {
  let calls = 0;
  const flaky = { async callTab() { calls++; if (calls === 1) throw new Error("boom"); return { note: "opened" }; } };
  const flow = { name: "Flaky", inputs: [], steps: [{ do: "open", url: "https://example.com/", retries: 1, retry_delay_ms: 0 }] };
  const recovered = await runFlow(flaky, "tab", flow, {}, { budgetMs: 5000 });
  assert.equal(calls, 2);
  assert.equal(recovered.next, null);
  assert.match(recovered.done[0], /opened/);

  let failingCalls = 0;
  const always = { async callTab() { failingCalls++; throw new Error("nope"); } };
  const exhausted = await runFlow(always, "tab", { ...flow, steps: [{ ...flow.steps[0], retries: 2 }] }, {}, { budgetMs: 5000 });
  assert.equal(failingCalls, 3);
  assert.deepEqual([exhausted.why, exhausted.failedStep, exhausted.attempts], ["failed", 1, 3]);
});

test("Checkpoint steps run without contacting the page; ask_user is never retried", async () => {
  const hub = { async callTab(_h, method) {
    if (method === "waitUser") return { resumed: false, note: "waiting" };
    return { note: `did ${method}` };
  } };
  const flow = { name: "Marks", inputs: [], steps: [
    { do: "checkpoint", name: "start" },
    { do: "wait", ms: 1 },
  ] };
  const done = await runFlow(hub, "tab", flow, {}, { budgetMs: 5000 });
  assert.match(done.done[0], /Checkpoint start/);
  assert.equal(done.next, null);

  const asked = await runFlow(hub, "tab", { name: "Ask", inputs: [], steps: [
    { do: "ask_user", message: "Fill it in", retries: 3 },
  ] }, {}, { from: 0, budgetMs: 5000 });
  assert.equal(asked.why, "user");
  assert.equal(asked.attempts, 1);
});

test("Editor step primitives reorder, duplicate, delete and patch without mutating", () => {
  const steps = [{ do: "open", url: "https://example.com/" }, { do: "click", name: "A" }, { do: "click", name: "B" }];
  assert.deepEqual(reorderSteps(steps, 2, 0).map(s => s.name ?? s.do), ["B", "open", "A"]);
  const duplicated = duplicateStep(steps, 1);
  assert.equal(duplicated.length, 4);
  assert.notEqual(duplicated[1], duplicated[2]);
  assert.deepEqual(removeStep(steps, 0).map(s => s.name), ["A", "B"]);
  assert.equal(updateStep(steps, 1, { name: "Z" })[1].name, "Z");
  assert.equal(steps[1].name, "A");
  assert.throws(() => reorderSteps(steps, 0, 3), /out of range/);
  assert.throws(() => updateStep(steps, 9, {}), /out of range/);
});

test("Recording stop latches in both recorders", async () => {
  const events = [];
  const personal = new PersonalRecording("https://example.com", "https://example.com/one",
    items => events.push(...items));
  personal.observe("https://example.com/one", [{ ref: "r1", role: "button", name: "Go" }]);
  personal.capture("click", "r1", "https://example.com/one");
  const afterClick = personal.status().events;
  personal.stop();
  personal.capture("click", "r1", "https://example.com/one");
  assert.equal(personal.status().events, afterClick);
  assert.equal(personal.status().stopped, true);

  const desktop = new DesktopRecorder("Notepad");
  desktop.observe([{ element_token: "t1", label: "OK", role: "button" }]);
  desktop.capture("click", "t1", {});
  const stoppedResult = await desktop.command("desktop_record_stop", {});
  assert.equal(stoppedResult.stopped, true);
  desktop.capture("click", "t1", {});
  await desktop.command("desktop_record_resume", {});
  desktop.capture("click", "t1", {});
  assert.equal(desktop.status().events, 1);
  assert.equal(desktop.status().stopped, true);
});

test("Saved v2 flows list with format version", () => {
  saveFlow({ site: "example.com", name: "Phase Six Listed", steps: [{ do: "wait", ms: 1 }] });
  assert.ok(listFlows("example.com").some(f => f.name === "Phase Six Listed" && f.version === FLOW_FORMAT_VERSION));
});
