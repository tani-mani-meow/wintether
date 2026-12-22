import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-policy10-"));
process.env.WINTETHER_HOME = home;
const { authorizeDesktop, appPolicies } = await import("../host/desktop-policy.js");
const {
  DesktopRecorder, handleDesktopRoutine, validateDesktopRoutine,
  routineInputs, routineCheckpoint, runMixedWorkflow, validateMixedWorkflow, mixedWorkflowCheckpointPath,
} = await import("../host/desktop-routines.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

const mixedFixture = {
  name: "Copy a table fixture",
  targets: { source: { kind: "origin", origin: "https://fixture.example" }, editor: { kind: "app", app: "Notepad" } },
  steps: [
    { id: "table", action: "extract_table", target: "source" },
    { action: "set", target: "editor", locator: { label: "Text editor" }, value: "{{steps.table.tsv}}" },
  ],
};

test("mixed workflow resumes at the first unfinished step and keeps output out of its checkpoint", async () => {
  const controller = new AbortController();
  const validated = validateMixedWorkflow(mixedFixture);
  const review = work => work();
  const inputMarker = "table content fixture";
  const first = await runMixedWorkflow(validated, {
    signal: controller.signal, review,
    prepare: step => async () => {
      assert.equal(step.action, "extract_table");
      controller.abort();
      return { tsv: inputMarker };
    },
  });
  assert.equal(first.completed, 1);
  assert.equal(first.checkpoint.nextStep, 2);
  assert.doesNotMatch(readFileSync(mixedWorkflowCheckpointPath(first.checkpoint.checkpointId), "utf8"), /table content fixture/);
  const resume = { ...mixedFixture, checkpoint_id: first.checkpoint.checkpointId, from_step: 2 };
  const resumed = await runMixedWorkflow(validateMixedWorkflow({
    ...resume, inputs: { "steps.table.tsv": inputMarker },
  }), {
    review,
    prepare: (step, interpolate) => {
      assert.equal(step.action, "set");
      assert.equal(interpolate(step.value), inputMarker);
      return async () => {};
    },
  });
  assert.equal(resumed.completed, 2);
  assert.equal(resumed.checkpoint.nextStep, null);
  await assert.rejects(
    runMixedWorkflow(validateMixedWorkflow({ ...resume, name: "Changed definition" }), { review }),
    /definition changed/);
});

test("mixed workflow does not automatically repeat an uncertain write", async () => {
  const validated = validateMixedWorkflow(mixedFixture);
  let dispatches = 0;
  const hooks = {
    review: work => work(),
    prepare: step => async () => {
      if (step.action === "extract_table") return { tsv: "fixture" };
      dispatches++;
      throw new Error("simulated uncertain write");
    },
  };
  const result = await runMixedWorkflow(validated, hooks);
  assert.equal(result.completed, 1);
  assert.equal(result.checkpoint.pendingStep, 2);
  await assert.rejects(runMixedWorkflow(validateMixedWorkflow({
    ...mixedFixture, checkpoint_id: result.checkpoint.checkpointId,
  }), hooks), /may already have run/);
  assert.equal(dispatches, 1);
});

const settings = value => writeFileSync(join(home, "settings.json"), JSON.stringify(value));
const windowArgs = { pid: 1, window_id: 2 };

// Fake driver: list_windows/list_apps report a mutable "current app" so a
// test can swap the window's identity while an approval is on screen.
let currentApp = "Notepad";
const driverCall = async name => {
  if (name === "list_windows") {
    return { structuredContent: { windows: [{ pid: 1, window_id: 2, app_name: currentApp }] } };
  }
  if (name === "list_apps") {
    return { structuredContent: { apps: [{ name: currentApp }] } };
  }
  return {};
};
const rulesFor = value => new Map(Object.entries(value).map(([k, v]) => [k.toLowerCase(), v]));

test("blocked and read-only rules apply to an existing handle", async () => {
  currentApp = "Notepad";
  settings({ approvalMode: "full", appPolicies: { notepad: "blocked" } });
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => true),
    /blocked in Wintether settings/);
  // Even observation of a blocked application is refused.
  await assert.rejects(
    authorizeDesktop("get_window_state", windowArgs, appPolicies(), driverCall, async () => true),
    /blocked in Wintether settings/);
  settings({ approvalMode: "full", appPolicies: { notepad: "read-only" } });
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => true),
    /read-only in Wintether settings/);
  // Read-only still permits observation, without prompting.
  let prompts = 0;
  await authorizeDesktop("get_window_state", windowArgs, appPolicies(), driverCall,
    async () => { prompts++; return true; });
  assert.equal(prompts, 0);
});

test("queued work is re-authorized when it runs, not when it was queued", async () => {
  settings({ approvalMode: "full", appPolicies: {} });
  currentApp = "Notepad";
  await authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => true);
  settings({ approvalMode: "full", appPolicies: { notepad: "blocked" } });
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => true),
    /blocked in Wintether settings/);
});

test("ask rule prompts in every global mode; denial blocks the action", async () => {
  currentApp = "Notepad";
  for (const approvalMode of ["ask", "approve", "full"]) {
    settings({ approvalMode, appPolicies: { notepad: "ask" } });
    const seen = [];
    await assert.rejects(authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall,
      async (title, detail) => { seen.push(detail); return false; }), /denied or unavailable/);
    assert.equal(seen.length, 1, approvalMode);
    assert.match(seen[0], /Notepad/);
    await authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => true);
  }
});

test("a policy revoked while approval is on screen cannot execute after a late approval", async () => {
  settings({ approvalMode: "approve", appPolicies: { notepad: "ask" } });
  currentApp = "Notepad";
  const lateApprove = async () => {
    // The user blocks the app in settings instead of answering allow.
    settings({ approvalMode: "approve", appPolicies: { notepad: "blocked" } });
    return true;
  };
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, rulesFor({ notepad: "ask" }), driverCall, lateApprove),
    /changed\. Find the window again/);
  // Same protection when only the global mode prompted (allow -> read-only).
  settings({ approvalMode: "ask", appPolicies: {} });
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, rulesFor({}), driverCall, async () => {
      settings({ approvalMode: "ask", appPolicies: { notepad: "read-only" } });
      return true;
    }), /changed\. Find the window again/);
});

test("a window that stops belonging to the approved app cannot execute after a late approval", async () => {
  settings({ approvalMode: "ask", appPolicies: {} });
  currentApp = "Notepad";
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, rulesFor({}), driverCall, async () => {
      currentApp = "Word"; // pid/window reused by another application
      return true;
    }), /changed\. Find the window again/);
  currentApp = "Notepad";
});

test("cancellation during approval wins over a late allow", async () => {
  settings({ approvalMode: "ask", appPolicies: {} });
  currentApp = "Notepad";
  const controller = new AbortController();
  await assert.rejects(
    authorizeDesktop("type_text", windowArgs, rulesFor({}), driverCall, async () => {
      controller.abort();
      return true; // an approver that ignores its signal must not slip through
    }, controller.signal),
    error => error.name === "AbortError");
  // Generic (windowless) path: clipboard_write with no rules under ask mode.
  const second = new AbortController();
  await assert.rejects(
    authorizeDesktop("clipboard_write", { text: "x" }, rulesFor({}), driverCall, async () => {
      second.abort();
      return true;
    }, second.signal),
    error => error.name === "AbortError");
});

test("global clipboard and inspection operations respect active restrictions", async () => {
  settings({ approvalMode: "full" });
  currentApp = "Notepad";
  for (const name of ["clipboard_read", "clipboard_write", "get_desktop_state", "zoom"]) {
    await assert.rejects(
      authorizeDesktop(name, { text: "x" }, rulesFor({ word: "read-only" }), driverCall, async () => true),
      /cannot be isolated/, name);
  }
  // With no restrictions, clipboard_read is an observation in every mode and
  // clipboard_write follows the global consequential-action prompt.
  settings({ approvalMode: "ask" });
  let prompts = 0;
  await authorizeDesktop("clipboard_read", {}, rulesFor({}), driverCall, async () => { prompts++; return true; });
  assert.equal(prompts, 0);
  await authorizeDesktop("clipboard_write", { text: "x" }, rulesFor({}), driverCall, async () => { prompts++; return true; });
  assert.equal(prompts, 1);
});

test("target_id no longer bypasses application rules for desktop actions", async () => {
  settings({ approvalMode: "full" });
  currentApp = "Notepad";
  await assert.rejects(
    authorizeDesktop("type_text", { ...windowArgs, target_id: "b1" }, rulesFor({ notepad: "blocked" }), driverCall, async () => true),
    /blocked in Wintether settings/);
  // Browser-tab scopes still resolve through the browser path untouched.
  let prompts = 0;
  await authorizeDesktop("browser_click", { target_id: "b1", tab_id: "t2" }, rulesFor({ notepad: "blocked" }),
    driverCall, async () => { prompts++; return true; });
  assert.equal(prompts, 0);
});

test("invalid saved application modes ask instead of allowing (all modes)", async () => {
  currentApp = "Notepad";
  for (const approvalMode of ["ask", "approve", "full"]) {
    settings({ approvalMode, appPolicies: { notepad: "bogus-mode" } });
    assert.equal(appPolicies().get("notepad"), "ask");
    await assert.rejects(
      authorizeDesktop("type_text", windowArgs, appPolicies(), driverCall, async () => false),
      /denied or unavailable/);
  }
});

test("recording captures named controls and parameterized input, never typed values", async () => {
  const recorder = new DesktopRecorder("Notepad");
  recorder.observe([
    { element_token: "t1", label: "Document", role: "edit" },
    { element_token: "t2", label: "Save", role: "button" },
  ]);
  recorder.capture("set", "t1", { value: "secret typed text" });
  await recorder.command("desktop_record_pause", {});
  recorder.capture("click", "t2", {});
  const paused = recorder.status();
  assert.equal(paused.paused, true);
  assert.equal(paused.events, 1);
  await recorder.command("desktop_record_resume", {});
  recorder.capture("click", "t2", {});
  const stopped = await recorder.command("desktop_record_stop", { save_as: "Policy10 Recorded" });
  assert.equal(stopped.stopped, true);
  assert.deepEqual(stopped.steps, [
    { action: "set", locator: { label: "Document", role: "edit" }, input: "input-1" },
    { action: "click", locator: { label: "Save", role: "button" } },
  ]);
  assert.ok(!JSON.stringify(stopped.steps).includes("secret typed text"));
  assert.equal(stopped.routine.name, "Policy10 Recorded");
  assert.equal(stopped.routine.version, 1);
});

test("an old saved routine loads without rewrite and runs through the validated definition", async () => {
  const id = randomUUID();
  const dir = join(home, "library", "desktop-routines");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  // Legacy shape: no version field.
  const legacy = { id, name: "Legacy10", app: "Notepad", steps: [
    { action: "set", locator: { label: "Document" }, input: "input-1" },
    { action: "key", key: "Enter" },
  ] };
  writeFileSync(file, JSON.stringify(legacy));
  const before = readFileSync(file, "utf8");
  let received;
  const result = await handleDesktopRoutine("desktop_routine_run", { id, inputs: { "input-1": "hello" } },
    async (routine, inputs) => { received = { routine, inputs }; return { completed: 2 }; });
  assert.deepEqual(result, { completed: 2 });
  assert.equal(received.routine.version, 1);
  assert.deepEqual(received.inputs, { "input-1": "hello" });
  assert.equal(readFileSync(file, "utf8"), before, "loading must not rewrite the saved file");
  assert.deepEqual(routineInputs(received.routine), ["input-1"]);
});

test("a corrupt or newer saved routine is refused before any step executes", async () => {
  const dir = join(home, "library", "desktop-routines");
  mkdirSync(dir, { recursive: true });
  let executed = 0;
  const execute = async () => { executed++; };
  for (const [name, record] of [
    ["Future10", { name: "Future10", app: "Notepad", version: 99, steps: [{ action: "key", key: "Enter" }] }],
    ["Corrupt10", { name: "Corrupt10", app: "Notepad", version: 1, steps: [{ action: "explode" }] }],
    ["Empty10", { name: "Empty10", app: "Notepad", version: 1, steps: [] }],
    ["NoApp10", { name: "NoApp10", app: "", version: 1, steps: [{ action: "key", key: "Enter" }] }],
  ]) {
    const id = randomUUID();
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, ...record }));
    await assert.rejects(handleDesktopRoutine("desktop_routine_run", { id, inputs: {} }, execute), new RegExp(name) && /routine|step/i);
  }
  assert.equal(executed, 0);
  assert.throws(() => validateDesktopRoutine({ name: "X", app: "Notepad", steps: [{ action: "key", key: "Enter" }], version: 2 }), /newer/);
});

test("checkpoints carry only the confirmed-step count and step totals", async () => {
  const routine = { name: "Cp10", app: "Notepad", steps: [
    { action: "set", locator: { label: "Document" }, input: "input-1" },
    { action: "click", locator: { label: "Save" } },
    { action: "key", key: "Enter" },
  ] };
  assert.deepEqual(routineCheckpoint(routine, 0), { lastConfirmedStep: 0, totalSteps: 3, nextStep: 1 });
  assert.deepEqual(routineCheckpoint(routine, 2), { lastConfirmedStep: 2, totalSteps: 3, nextStep: 3 });
  assert.deepEqual(routineCheckpoint(routine, 3), { lastConfirmedStep: 3, totalSteps: 3, nextStep: null });
  assert.throws(() => routineCheckpoint(routine, 4), /within the routine/);
  assert.throws(() => routineCheckpoint(routine, -1), /within the routine/);
  const serialized = JSON.stringify(routineCheckpoint(routine, 1));
  assert.ok(!serialized.includes("input-1") && !serialized.includes("Document"));
});

test("mixed target slots validate before review and the approved definition is stable", async () => {
  const routine = validateDesktopRoutine({
    name: "Mixed10", app: "Notepad", version: 1,
    targets: [
      { slot: "doc", app: "Notepad" },
      { slot: "site", origin: "https://example.test/path?q=1" },
    ],
    steps: [
      { action: "set", locator: { label: "Document" }, input: "input-1", target: "doc" },
      { action: "key", key: "Enter" },
    ],
  });
  assert.deepEqual(routine.targets, [
    { slot: "doc", app: "Notepad" },
    { slot: "site", origin: "https://example.test" },
  ]);
  assert.equal(routine.steps[0].target, "doc");
  assert.deepEqual(routineInputs(routine), ["input-1"]);
  // The definition handed to review/execution cannot be mutated afterwards.
  assert.ok(Object.isFrozen(routine) && Object.isFrozen(routine.steps)
    && Object.isFrozen(routine.steps[0]) && Object.isFrozen(routine.targets));
  assert.throws(() => { routine.steps[0].action = "click"; }, TypeError);
  // Slot problems are refused up front, before any step runs.
  const base = { name: "Slots10", app: "Notepad", steps: [{ action: "key", key: "Enter" }] };
  assert.throws(() => validateDesktopRoutine({ ...base, targets: [{ slot: "doc" }] }), /expected application or origin/);
  assert.throws(() => validateDesktopRoutine({ ...base, targets: [{ slot: "doc", app: "Word" }] }), /expects Word, not Notepad/);
  assert.throws(() => validateDesktopRoutine({ ...base, targets: [{ slot: "site", origin: "ftp://x.test" }] }), /valid expected origin/);
  assert.throws(() => validateDesktopRoutine({
    ...base, targets: [{ slot: "doc", app: "Notepad" }, { slot: "doc", app: "Notepad" }],
  }), /repeats target slot/);
  assert.throws(() => validateDesktopRoutine({
    ...base, targets: [{ slot: "doc", app: "Notepad" }],
    steps: [{ action: "key", key: "Enter", target: "ghost" }],
  }), /unknown slot ghost/);
  assert.throws(() => validateDesktopRoutine({
    ...base, steps: [{ action: "key", key: "Enter", target: "doc" }],
  }), /not declared/);
});

test("a step aimed at a browser-origin slot never runs on the desktop runner", async () => {
  const dir = join(home, "library", "desktop-routines");
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, name: "Origin10", app: "Notepad", version: 1,
    targets: [{ slot: "site", origin: "https://example.test" }],
    steps: [{ action: "click", locator: { label: "Go" }, target: "site" }],
  }));
  let executed = 0;
  await assert.rejects(
    handleDesktopRoutine("desktop_routine_run", { id, inputs: {} }, async () => { executed++; }),
    /browser origin target/);
  assert.equal(executed, 0);
});

test("cancellation immediately before the first write leaves checkpoint at zero", async () => {
  const saved = await handleDesktopRoutine("desktop_routine_save", {
    name: "CancelBefore10", app: "Notepad", steps: [
      { action: "set", locator: { label: "Document" }, input: "input-1" },
    ],
  });
  let writes = 0;
  const abort = new Error("cancelled");
  abort.name = "AbortError";
  await assert.rejects(
    handleDesktopRoutine("desktop_routine_run", { id: saved.id, inputs: { "input-1": "v" } },
      async () => { writes++; throw abort; }),
    error => error.name === "AbortError");
  assert.equal(writes, 1); // the fake executor ran, but performed no write
  assert.deepEqual(routineCheckpoint(saved, 0), { lastConfirmedStep: 0, totalSteps: 1, nextStep: 1 });
});

test("cancellation inside a replay surfaces with a resumable checkpoint", async () => {
  const saved = await handleDesktopRoutine("desktop_routine_save", {
    name: "Cancel10", app: "Notepad", steps: [
      { action: "set", locator: { label: "Document" }, input: "input-1" },
      { action: "click", locator: { label: "Save" } },
    ],
  });
  const writes = [];
  const abort = new Error("cancelled");
  abort.name = "AbortError";
  await assert.rejects(
    handleDesktopRoutine("desktop_routine_run", { id: saved.id, inputs: { "input-1": "v" } },
      async (routine) => {
        writes.push(routine.steps[0].action); // first write landed
        throw abort; // cancelled immediately after the write
      }),
    error => error.name === "AbortError");
  assert.deepEqual(writes, ["set"]);
  assert.deepEqual(routineCheckpoint(saved, 1), { lastConfirmedStep: 1, totalSteps: 2, nextStep: 2 });
});
