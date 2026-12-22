import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-queue-retry-"));
process.env.WINTETHER_HOME = home;
const {
  ResourceQueue, normalizeResources, resourcesForRequest,
  preSendFocusDecision, restoreFocusDecision,
  isRefusalBeforeDelivery: toolsRefusal, registerWintether,
} = await import("../host/wintether-tools.js");
const { runFlow, classifyFlowFailure } = await import("../host/flows.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(predicate, ms = 900) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

// ---------- 2A: resource queue (unit) ----------

test("2A queue: independent reads overlap, same-resource reads overlap", async () => {
  const q = new ResourceQueue();
  const gate = deferred();
  let started = 0;
  const read = key => q.run([{ key, mode: "shared" }], async () => { started++; await gate.promise; return key; });
  const a = read("tab:a"), b = read("tab:a"), c = read("tab:b");
  assert.equal(await until(() => started === 3), true, "all reads started while first still gated");
  gate.resolve();
  assert.deepEqual(await Promise.all([a, b, c]), ["tab:a", "tab:a", "tab:b"]);
});

test("2A queue: two writes to one tab execute in arrival order", async () => {
  const q = new ResourceQueue();
  const gate = deferred();
  const events = [];
  const first = q.run([{ key: "tab:1", mode: "exclusive" }], async () => {
    events.push("1:start"); await gate.promise; events.push("1:end"); return 1;
  });
  assert.equal(await until(() => events.includes("1:start")), true);
  const second = q.run([{ key: "tab:1", mode: "exclusive" }], async () => {
    events.push("2:start"); events.push("2:end"); return 2;
  });
  await sleep(40);
  assert.deepEqual(events, ["1:start"], "second write must not start early");
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(events, ["1:start", "1:end", "2:start", "2:end"]);
});

test("2A queue: FIFO fairness - a read queued behind a writer waits for it", async () => {
  const q = new ResourceQueue();
  const gate = deferred();
  const events = [];
  const reader1 = q.run("tab:1", async () => { events.push("r1"); await gate.promise; });
  assert.equal(await until(() => events.includes("r1")), true);
  const writer = q.run([{ key: "tab:1", mode: "exclusive" }], async () => { events.push("w"); });
  const reader2 = q.run([{ key: "tab:1", mode: "shared" }], async () => { events.push("r2"); });
  await sleep(30);
  gate.resolve();
  await Promise.all([reader1, writer, reader2]);
  assert.deepEqual(events, ["r1", "w", "r2"]);
});

test("2A queue: multi-resource tasks in opposite orders do not deadlock", async () => {
  const q = new ResourceQueue();
  const gate = deferred();
  const events = [];
  const t1 = q.run([{ key: "b", mode: "exclusive" }, { key: "a", mode: "exclusive" }], async () => {
    events.push("t1"); await gate.promise;
  });
  const t2 = q.run([{ key: "a", mode: "exclusive" }, { key: "c", mode: "exclusive" }], async () => { events.push("t2"); });
  assert.equal(await until(() => events.includes("t1")), true);
  await sleep(30);
  assert.equal(events.includes("t2"), false);
  gate.resolve();
  await Promise.all([t1, t2]);
  assert.deepEqual(events, ["t1", "t2"]);
  assert.deepEqual(normalizeResources([{ key: "b", mode: "shared" }, { key: "a", mode: "shared" }, { key: "b", mode: "exclusive" }]),
    [{ key: "a", mode: "shared" }, { key: "b", mode: "exclusive" }]);
});

test("2A queue: aborting a queued task rejects it without running, running task unaffected", async () => {
  const q = new ResourceQueue();
  const gate = deferred();
  let ranQueued = false;
  const running = q.run([{ key: "tab:1", mode: "exclusive" }], async () => { await gate.promise; return "ran"; });
  assert.equal(await until(() => q.size === 1), true);
  const controller = new AbortController();
  const queued = q.run([{ key: "tab:1", mode: "exclusive" }], { signal: controller.signal }, async () => { ranQueued = true; });
  await sleep(20);
  controller.abort();
  await assert.rejects(queued, error => error.name === "AbortError");
  assert.equal(ranQueued, false);
  gate.resolve();
  assert.equal(await running, "ran");
});

test("2A queue: session end cancels queued (not running) work for that session only", async () => {
  const q = new ResourceQueue();
  const gateA = deferred(), gateB = deferred();
  let ranQueuedA = false;
  const runA = q.run([{ key: "tab:a", mode: "exclusive" }], { tags: ["s1"] }, async () => { await gateA.promise; return "A"; });
  const runB = q.run([{ key: "tab:b", mode: "exclusive" }], { tags: ["s2"] }, async () => { await gateB.promise; return "B"; });
  assert.equal(await until(() => q.size === 2), true);
  const queuedA = q.run([{ key: "tab:a", mode: "exclusive" }], { tags: ["s1"] }, async () => { ranQueuedA = true; return "QA"; });
  await sleep(20);
  q.cancelQueuedTags(["s1"]);
  await assert.rejects(queuedA, error => /session ended|cancel/i.test(error.message));
  assert.equal(ranQueuedA, false);
  gateA.resolve(); gateB.resolve();
  assert.deepEqual(await Promise.all([runA, runB]), ["A", "B"], "running work is not cancelled");
});

test("2A queue: releasing input mid-sequence lets another foreground sequence run, reacquire waits for it", async () => {
  const q = new ResourceQueue();
  const promptGate = deferred();
  const events = [];
  let reacquiredAfterSecond = false;
  const first = q.run(
    [{ key: "input:foreground", mode: "exclusive" }, { key: "window:1", mode: "exclusive" }],
    async (_signal, hold) => {
      events.push("first:start");
      await hold.release(["input:foreground"]);
      await promptGate.promise;
      await hold.reacquire(["input:foreground"]);
      reacquiredAfterSecond = events.includes("second:end");
      events.push("first:end");
    });
  assert.equal(await until(() => events.includes("first:start")), true);
  const second = q.run(
    [{ key: "input:foreground", mode: "exclusive" }, { key: "window:2", mode: "exclusive" }],
    async () => { events.push("second:start"); events.push("second:end"); });
  assert.equal(await until(() => events.includes("second:end")), true, "second sequence used released input");
  promptGate.resolve();
  await Promise.all([first, second]);
  assert.equal(reacquiredAfterSecond, true, "reacquire waited for the running sequence (FIFO)");
  assert.deepEqual(events, ["first:start", "second:start", "second:end", "first:end"]);
});

// ---------- 2A: resource mapping ----------

test("2A mapping: each request maps to the resources it reads or changes", () => {
  const targets = new Map([
    ["w1", { kind: "window", scope: { pid: 1, window_id: 10 } }],
    ["w2", { kind: "window", scope: { pid: 2, window_id: 20 } }],
    ["b1", { kind: "tab", scope: { target_id: "t1", tab_id: "tab1" } }],
    ["m1", { kind: "tab", managed: "browser9", page: "p3" }],
  ]);
  const browsers = new Map([["browser9", {}]]);
  const lookup = handle => browsers.has(handle) ? { kind: "session", managed: handle } : targets.get(handle);
  const keys = (tool, args) => resourcesForRequest(tool, args, lookup).map(r => `${r.key}:${r.mode}`);

  assert.deepEqual(keys("observe", { target: "w1" }), ["window:1:10:shared"]);
  assert.deepEqual(keys("observe", { target: "b1" }), ["tab:t1:tab1:shared"]);
  assert.deepEqual(keys("observe", { target: "m1" }), ["managed-page:browser9:p3:shared"]);
  assert.deepEqual(keys("act", { target: "w1", action: "click", args: { delivery_mode: "background" } }), ["window:1:10:exclusive"]);
  assert.deepEqual(keys("act", { target: "w1", action: "click", args: {} }), ["input:foreground:exclusive", "window:1:10:exclusive"]);
  assert.deepEqual(keys("act", { target: "m1", action: "click", args: {} }), ["managed-page:browser9:p3:exclusive"]);
  assert.deepEqual(keys("act", { target: "b1", action: "dialog", args: { action: "inspect" } }), ["tab:t1:tab1:shared"]);
  assert.deepEqual(keys("wait", { target: "b1", text: "x" }), [], "waits hold no target/input ownership");
  assert.deepEqual(keys("call", { name: "clipboard_write", args: { text: "x" } }), ["clipboard:exclusive"]);
  assert.deepEqual(keys("call", { name: "clipboard_read", args: {} }), ["clipboard:shared"]);
  assert.deepEqual(keys("call", { target: "b1", name: "browser_handoff", args: {} }), ["input:foreground:exclusive", "tab:t1:tab1:exclusive"]);
  assert.deepEqual(keys("call", { target: "b1", name: "browser_wait_download", args: {} }), []);
  assert.deepEqual(keys("call", { target: "b1", name: "browser_tables", args: {} }), ["tab:t1:tab1:shared"]);
  assert.deepEqual(keys("find", { kind: "tabs", window: "browser9" }), ["managed-session:browser9:shared"]);
  assert.deepEqual(keys("find", { kind: "tabs", window: "w1" }), ["window:1:10:shared"]);
  assert.deepEqual(keys("run", { target: "w1", steps: [{ action: "click" }, { action: "scroll", target: "w2" }] }),
    ["input:foreground:exclusive", "window:1:10:exclusive", "window:2:20:exclusive"]);
});

// ---------- 2C: focus policy helpers (pure) ----------

test("2C pre-send decision: verified send, reacquire on move, stop precedence", () => {
  const expected = { pid: 1, window_id: 10 };
  assert.equal(preSendFocusDecision({ expected, current: { pid: 1, window_id: 10 } }).decision, "send");
  assert.equal(preSendFocusDecision({ expected, current: { pid: 2, window_id: 10 } }).decision, "reacquire");
  assert.equal(preSendFocusDecision({ expected, current: null }).decision, "reacquire");
  assert.equal(preSendFocusDecision({
    expected: { pid: 1, window_id: 10, target_id: "t1", tab_id: "a" },
    current: { pid: 1, window_id: 10, target_id: "t1", tab_id: "b" },
  }).decision, "reacquire");
  for (const control of [{ paused: true }, { stopped: true }, { revoked: true }, { handoff: true }]) {
    assert.equal(preSendFocusDecision({ expected, current: expected, control }).decision, "stop");
    assert.equal(preSendFocusDecision({ expected, current: { pid: 9, window_id: 9 }, control }).decision, "stop",
      "deliberate handoff/pause/stop/revoke beats reacquire");
  }
});

test("2C restore decision: drain first, restore only a still-valid saved window, stop wins", () => {
  const saved = { pid: 1, window_id: 10 };
  const current = { pid: 2, window_id: 20 };
  assert.deepEqual(restoreFocusDecision({ savedWindow: saved, current, savedValid: true }),
    { decision: "restore", reason: "restore-prior-valid-window", window: saved });
  assert.equal(restoreFocusDecision({ savedWindow: saved, current, savedValid: true, pendingInput: true }).decision, "drain");
  assert.equal(restoreFocusDecision({ savedWindow: saved, current, savedValid: false }).decision, "skip-restore");
  assert.equal(restoreFocusDecision({ savedWindow: saved, current: saved, savedValid: true }).decision, "skip-restore");
  assert.equal(restoreFocusDecision({ savedWindow: null, current, savedValid: true }).decision, "skip-restore");
  assert.equal(restoreFocusDecision({ savedWindow: saved, current, savedValid: true, pendingInput: true, control: { handoff: true } }).decision, "stop");
  assert.equal(restoreFocusDecision({ savedWindow: saved, current, savedValid: true, control: { stopped: true } }).decision, "stop");
});

// ---------- 2D: failure classification + flows ----------

test("2D classification: stale refusal vs uncertain timeout vs generic", () => {
  assert.equal(classifyFlowFailure(new Error('{"code":"browser_ref_stale","message":"Browser ref is stale"}'), { do: "click" }), "refused-before-delivery");
  assert.equal(classifyFlowFailure(new Error("element_token is stale"), { do: "click" }), "refused-before-delivery");
  assert.equal(classifyFlowFailure(new Error("timed out waiting for navigation"), { do: "click" }), "uncertain");
  assert.equal(classifyFlowFailure(new Error("boom"), { do: "click" }), "uncertain");
  assert.equal(classifyFlowFailure(new Error("boom"), { do: "type", submit: true }), "uncertain");
  assert.equal(classifyFlowFailure(new Error("boom"), { do: "open" }), "generic");
  assert.equal(toolsRefusal({ data: { status: "refused" } }), true);
  assert.equal(toolsRefusal({ result: { content: [{ type: "text", text: '{"code":"browser_ref_stale"}' }] }, data: {} }), true);
  assert.equal(toolsRefusal({ result: { isError: true, content: [{ type: "text", text: "timed out after dispatch" }] }, data: {} }), false);
  assert.equal(toolsRefusal(new Error("tab_not_found for target")), true);
});

function fakeHub(behavior) {
  const calls = [];
  return {
    calls,
    async callTab(_handle, method, params) {
      calls.push({ method, params });
      return behavior(method, params, calls);
    },
  };
}
const findOk = (counter) => () => ({ ref: `r${++counter.n}` });

test("2D flows: stale ref rejected before delivery -> re-observe (locate) + retry once, checkpoint advances", async () => {
  const counter = { n: 0, clicks: 0 };
  const hub = fakeHub((method) => {
    if (method === "find") return { ref: `r${++counter.n}` };
    if (method === "click") {
      counter.clicks++;
      if (counter.clicks === 1) throw new Error('{"code":"browser_ref_stale","message":"Browser ref is stale"}');
      return { note: "clicked" };
    }
    throw new Error(`unexpected ${method}`);
  });
  const flow = { name: "Stale", inputs: [], steps: [
    { do: "click", name: "Go", retries: 1, retry_delay_ms: 0 },
    { do: "checkpoint", name: "after-go" },
  ] };
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 5000 });
  assert.equal(result.next, null, JSON.stringify(result));
  assert.equal(counter.clicks, 2, "one refused attempt + one retry");
  assert.equal(hub.calls.filter(c => c.method === "find").length, 2, "located fresh before each attempt");
  assert.ok(result.done.some(line => /Checkpoint after-go/.test(line)));
});

test("2D flows: confirmed effect advances checkpoint with no duplicate submit", async () => {
  let clicks = 0;
  const hub = fakeHub((method) => {
    if (method === "find") return { ref: "r1" };
    if (method === "click") { clicks++; return { note: "clicked" }; }
    throw new Error(`unexpected ${method}`);
  });
  const flow = { name: "Confirmed", inputs: [], steps: [
    { do: "click", name: "Go", retries: 3, retry_delay_ms: 0 },
    { do: "checkpoint", name: "done-click" },
  ] };
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 5000 });
  assert.equal(result.next, null);
  assert.equal(clicks, 1);
  assert.ok(result.done.some(line => /Checkpoint done-click/.test(line)));
});

test("2D flows: submit succeeds just before timeout -> exactly one submission, stops uncertain with review", async () => {
  let submissions = 0;
  const hub = fakeHub((method) => {
    if (method === "find") return { ref: "r1" };
    if (method === "type") { submissions++; throw new Error("timed out waiting for navigation after submit"); }
    throw new Error(`unexpected ${method}`);
  });
  const flow = { name: "SubmitTiming", inputs: [], steps: [
    { do: "type", name: "Field", value: "x", submit: true, retries: 2, retry_delay_ms: 0 },
    { do: "checkpoint", name: "after-submit" },
  ] };
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 5000 });
  assert.equal(submissions, 1, "exactly one submission counted");
  assert.equal(result.why, "uncertain", JSON.stringify(result));
  assert.equal(result.next, 0, "checkpoint not advanced past the uncertain step");
  assert.equal(result.attempts, 1);
  assert.equal(result.review.step, 1);
  assert.equal(result.review.skipFrom, 1);
  assert.ok(!result.done.some(line => /Checkpoint/.test(line)));
});

test("2D flows: generic failure on a non-idempotent write stops uncertain instead of blind retry", async () => {
  let clicks = 0;
  const hub = fakeHub((method) => {
    if (method === "find") return { ref: "r1" };
    if (method === "click") { clicks++; throw new Error("boom"); }
    throw new Error(`unexpected ${method}`);
  });
  const flow = { name: "GenericClick", inputs: [], steps: [{ do: "click", name: "Go", retries: 2, retry_delay_ms: 0 }] };
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 5000 });
  assert.equal(clicks, 1);
  assert.equal(result.why, "uncertain");
  assert.ok(result.review);
});

test("2D flows: cancellation is preserved through the retry delay", async () => {
  let calls = 0;
  const hub = { async callTab() { calls++; throw new Error("boom"); } };
  const flow = { name: "CancelDelay", inputs: [], steps: [{ do: "open", url: "https://example.com/", retries: 3, retry_delay_ms: 5000 }] };
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const started = Date.now();
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 30000, signal: controller.signal });
  assert.equal(result.why, "cancelled", JSON.stringify(result));
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 2000, "did not sleep through the abort");
});

test("2D flows: cancellation during locate polling stops promptly", async () => {
  const hub = { async callTab() { throw new Error("No element named Go."); } };
  const flow = { name: "CancelLocate", inputs: [], steps: [{ do: "click", name: "Go", retries: 2, retry_delay_ms: 0 }] };
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const started = Date.now();
  const result = await runFlow(hub, "tab", flow, {}, { budgetMs: 30000, signal: controller.signal });
  assert.equal(result.why, "cancelled", JSON.stringify(result));
  assert.ok(Date.now() - started < 2000);
});

// ---------- register() level fakes (2A/2C/2D wiring) ----------

const okResult = data => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const WINDOWS = [
  { pid: 1, window_id: 10, app_name: "AppOne", title: "One" },
  { pid: 2, window_id: 20, app_name: "AppTwo", title: "Two" },
];

function harness(callBehavior, { personal = false } = {}) {
  const handlers = new Map();
  const calls = [];
  const driver = {
    generation: "g1",
    personal,
    async ready() {
      const tools = new Map(["list_windows", "list_apps", "get_window_state", "get_browser_state", "click",
        "bring_to_front", "browser_prepare", "browser_page_data", "browser_type", "browser_pdf", "browser_close_tab", "end_session"]
        .map(name => [name, { inputSchema: {} }]));
      tools.set("clipboard_read", { inputSchema: { properties: { include_text: { type: "boolean" } } } });
      tools.set("clipboard_write", { inputSchema: { properties: {
        text: { type: "string" }, expected_sequence: { type: "integer" },
      } } });
      tools.set("browser_page_data", { inputSchema: { properties: { kind: { enum: ["origin", "tables"] } } } });
      return tools;
    },
    async call(name, args = {}, signal) {
      calls.push({ name, args });
      const handled = await callBehavior(name, args, calls);
      if (handled !== undefined) return handled;
      if (name === "list_windows") return okResult({ windows: WINDOWS });
      if (name === "get_window_state") return okResult({
        snapshot_id: "s1", app_name: "AppOne", elements: [{ element_token: "tok", label: "Save", role: "button" }],
        tree_markdown: "tree", elements_complete: true,
      });
      return okResult({});
    },
  };
  const server = {
    registerTool(name, _definition, handler) { handlers.set(name, handler); },
    server: { getClientVersion: () => ({ name: "queue-test" }) },
  };
  const control = {
    registerTabs() {}, registerRevoke() {}, assertRunning() {}, assertDesktopInputAllowed() {},
    begin() { return () => {}; }, cue() {}, share() {},
    async approve() { return true; },
  };
  const close = registerWintether(server, driver, control);
  const signal = () => new AbortController().signal;
  const tool = (name, args) => handlers.get(name)(args, { signal: signal() });
  const body = result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  return { handlers, calls, close, tool, body, driver };
}

async function findWindows(h) {
  const parsed = JSON.parse(h.body(await h.tool("find", { kind: "windows" })));
  return parsed.windows.map(w => w.target);
}

test("clipboard restoration opts into text privately and restores the previous text", async t => {
  let text = "previous";
  let sequence = 1;
  const h = harness(async (name, args) => {
    if (name === "clipboard_read") {
      return okResult({ sequence, ...(args.include_text ? { text } : {}) });
    }
    if (name === "clipboard_write") {
      assert.equal(args.expected_sequence, sequence);
      text = args.text;
      return okResult({ sequence: ++sequence });
    }
  });
  t.after(() => h.close());

  const result = await h.tool("call", { name: "clipboard_write", args: { text: "temporary" } });
  assert.equal(result.isError, undefined, h.body(result));
  assert.doesNotMatch(h.body(result), /previous/);
  assert.equal(h.calls.find(call => call.name === "clipboard_read")?.args.include_text, true);
  assert.equal(await until(() => text === "previous", 4_000), true);
});

test("clipboard restoration cannot overwrite a user copy made after its readback", async t => {
  let current = "original";
  let sequence = 1;
  let refusedRestore = false;
  const h = harness((name, args) => {
    if (name === "clipboard_read") return okResult({ text: current, sequence, types: ["CF_UNICODETEXT"] });
    if (name === "clipboard_write") {
      if (args.text === "original") {
        // The user copies between the host's readback and the driver's
        // atomic write. The expected sequence must reject the restore.
        current = "user copy";
        sequence++;
      }
      if (args.expected_sequence !== sequence) {
        refusedRestore = true;
        return { ...okResult({ status: "refused" }), isError: true };
      }
      current = args.text;
      return okResult({ sequence: ++sequence });
    }
  });
  t.after(() => h.close());

  const result = await h.tool("call", { name: "clipboard_write", args: { text: "temporary" } });
  assert.equal(result.isError, undefined, h.body(result));
  assert.equal(await until(() => refusedRestore, 4_000), true);
  assert.equal(current, "user copy");
});

test("2A register: two independent window reads overlap", async (t) => {
  const gate = deferred();
  let active = 0, maxActive = 0;
  const h = harness(async (name) => {
    if (name === "get_window_state") {
      active++; maxActive = Math.max(maxActive, active);
      await gate.promise;
      active--;
      return okResult({ snapshot_id: "s", elements: [], tree_markdown: "t", elements_complete: true });
    }
    return undefined;
  });
  t.after(async () => { gate.resolve(); await h.close(); });
  const [w1, w2] = await findWindows(h);
  const p1 = h.tool("observe", { target: w1 });
  const p2 = h.tool("observe", { target: w2 });
  assert.equal(await until(() => active === 2, 700), true, "both reads reached the driver concurrently");
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.isError, undefined, h.body(r1));
  assert.equal(r2.isError, undefined, h.body(r2));
  assert.equal(maxActive, 2);
});

test("2A register: two writes to one window execute in order", async (t) => {
  const gate = deferred();
  const events = [];
  const h = harness(async (name, args) => {
    if (name === "click") {
      events.push(`${args.element_token}:start`);
      if (args.element_token === "tokA") await gate.promise;
      events.push(`${args.element_token}:end`);
      return okResult({});
    }
    return undefined;
  });
  t.after(async () => { gate.resolve(); await h.close(); });
  const [w1] = await findWindows(h);
  const first = h.tool("act", { target: w1, action: "click", ref: "tokA", args: { label: "Save" } });
  assert.equal(await until(() => events.includes("tokA:start")), true);
  const second = h.tool("act", { target: w1, action: "click", ref: "tokB", args: { label: "Save" } });
  await sleep(60);
  assert.deepEqual(events, ["tokA:start"]);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["tokA:start", "tokA:end", "tokB:start", "tokB:end"]);
});

test("2A register: ending the session cancels queued work for it, running work completes", async (t) => {
  const gate = deferred();
  const clicks = [];
  const h = harness(async (name, args) => {
    if (name === "click") {
      clicks.push(args.element_token);
      if (args.element_token === "tokA") await gate.promise;
      return okResult({});
    }
    return undefined;
  });
  t.after(async () => { gate.resolve(); await h.close(); });
  const [w1] = await findWindows(h);
  const first = h.tool("act", { target: w1, action: "click", ref: "tokA", args: { label: "Save" } });
  assert.equal(await until(() => clicks.length === 1), true);
  const second = h.tool("act", { target: w1, action: "click", ref: "tokB", args: { label: "Save" } });
  await sleep(30);
  const ending = h.tool("call", { name: "end_session", args: {} });
  const secondResult = await second;
  assert.equal(secondResult.isError, true, h.body(secondResult));
  assert.match(h.body(secondResult), /session ended|cancel/i);
  gate.resolve();
  assert.equal((await first).isError, undefined);
  assert.equal((await ending).isError, undefined, h.body(await ending.catch?.(() => ending) ?? ending));
  assert.deepEqual(clicks, ["tokA"], "queued write never reached the driver");
});

test("2D register: stale element_token refusal -> observe once, retry once on unique match", async (t) => {
  let clicks = 0, states = 0;
  const clickArgs = [];
  const h = harness(async (name, args) => {
    if (name === "get_window_state") {
      states++;
      return okResult({ snapshot_id: "s2", app_name: "AppOne", elements: [{ element_token: "tokFresh", label: "Save", role: "button" }], tree_markdown: "t", elements_complete: true });
    }
    if (name === "click") {
      clicks++; clickArgs.push(args);
      if (clicks === 1) return { isError: true, structuredContent: { status: "refused", refusal: { code: "stale_element", message: "element_token is stale" } }, content: [{ type: "text", text: "refused: stale element_token" }] };
      return okResult({});
    }
    return undefined;
  });
  t.after(() => h.close());
  const [w1] = await findWindows(h);
  const result = await h.tool("act", { target: w1, action: "click", ref: "tokOld", args: { label: "Save" } });
  assert.equal(result.isError, undefined, h.body(result));
  assert.equal(clicks, 2);
  assert.equal(states, 1, "observed exactly once between refusal and retry");
  assert.equal(clickArgs[1].element_token, "tokFresh");
});

test("2D register: uncertain click outcome is not retried and is reported uncertain", async (t) => {
  let clicks = 0, states = 0;
  const h = harness(async (name) => {
    if (name === "get_window_state") { states++; return undefined; }
    if (name === "click") {
      clicks++;
      return { isError: true, structuredContent: {}, content: [{ type: "text", text: "timed out after dispatch" }] };
    }
    return undefined;
  });
  t.after(() => h.close());
  const [w1] = await findWindows(h);
  const result = await h.tool("act", { target: w1, action: "click", ref: "tokA", args: { label: "Save" } });
  assert.equal(result.isError, true);
  assert.match(h.body(result), /uncertain/i);
  assert.equal(clicks, 1, "no duplicate click after an uncertain outcome");
  assert.equal(states, 0, "no observe/retry cycle for an uncertain outcome");
});

test("desktop routine resolves a recreated, reordered control and refuses ambiguity before any input", async t => {
  const clickRefs = [];
  const button = (label, element_token) => ({ label, element_token, role: "button" });
  let elements = [button("Save", "original"), button("Cancel", "cancel")];
  const h = harness(name => {
    if (name === "get_window_state") return okResult({ app_name: "AppOne", elements });
  });
  t.after(() => h.close());
  const [target] = await findWindows(h);
  const stored = await h.tool("call", { name: "desktop_routine_save", args: {
    name: "Resolve Save", app: "AppOne", steps: [{ action: "click", locator: { label: "Save", role: "button" } }],
  } });
  assert.equal(stored.isError, undefined, h.body(stored));
  const { id } = JSON.parse(h.body(stored));
  const replay = () => h.tool("call", { name: "desktop_routine_run", target, args: { id } });
  const captureClicks = () => h.calls.filter(call => call.name === "click").map(call => call.args.element_token);
  const first = await replay();
  assert.equal(first.isError, undefined, h.body(first));
  clickRefs.push("original");
  elements = [button("Cancel", "cancel-new"), button("Save", "replacement")];
  const second = await replay();
  assert.equal(second.isError, undefined, h.body(second));
  clickRefs.push("replacement");
  elements.push(button("Save", "duplicate"));
  const ambiguous = await replay();
  assert.equal(ambiguous.isError, true, h.body(ambiguous));
  assert.match(h.body(ambiguous), /one exact matching element/i);
  assert.deepEqual(captureClicks(), clickRefs);
});

test("2C register: explicit foreground send reacquires focus per window and restores the prior valid window", async (t) => {
  const brings = [];
  let foregroundPid = 2;
  const h = harness(async (name, args) => {
    if (name === "list_windows") {
      return okResult({ windows: WINDOWS.map(window => ({ ...window, is_foreground: window.pid === foregroundPid })) });
    }
    if (name === "bring_to_front") {
      foregroundPid = args.pid;
      brings.push({ pid: args.pid, window_id: args.window_id });
      return okResult({});
    }
    return undefined;
  });
  t.after(() => h.close());
  const [w1, w2] = await findWindows(h);
  const click = target => h.tool("act", { target, action: "click", ref: "tok", args: { label: "Save", delivery_mode: "foreground" } });
  assert.equal((await click(w1)).isError, undefined);
  assert.deepEqual(brings, [{ pid: 1, window_id: 10 }, { pid: 2, window_id: 20 }], "first send restores the actual prior window");
  assert.equal((await click(w2)).isError, undefined);
  assert.equal(brings.length, 2, "already foreground: no refocus");
  foregroundPid = 1;
  assert.equal((await click(w2)).isError, undefined);
  assert.deepEqual(brings.slice(2), [{ pid: 2, window_id: 20 }, { pid: 1, window_id: 10 }],
    "reacquired after the user independently changed focus");
});

// ---------- cross-lane (5A): personal consent returns the unique tab ----------

function personalHarness(tabs, extraCall) {
  return harness(async (name, args) => {
    const handled = await extraCall?.(name, args);
    if (handled !== undefined) return handled;
    if (name === "list_windows") return okResult({ windows: [{ pid: 111, window_id: 222, app_name: "Chrome", title: "Browser" }] });
    if (name === "browser_prepare") return okResult({ message: "Ready" });
    if (name === "browser_page_data") return okResult({ origin: "https://example.com" });
    if (name === "get_browser_state") {
      if (args.target_id) return okResult({
        target_id: args.target_id, tab_id: args.tab_id,
        page: { title: "Example", url: "https://example.com/a" },
        snapshot: { id: "s1", complete: true }, refs: [], outline: "Example page",
      });
      return okResult({ target_id: "t1", tabs });
    }
    return undefined;
  }, { personal: true });
}

test("personal table reads send the approved origin without a separate probe", async t => {
  const h = personalHarness([
    { tab_id: "tab1", title: "Example", url: "https://example.com/a", active: true },
  ], (name, args) => {
    if (name === "browser_page_data" && args.kind === "tables") {
      assert.equal(args.origin, "https://example.com");
      return okResult({ origin: args.origin, data: { tables: [{ rows: [["fixture"]] }] } });
    }
  });
  t.after(() => h.close());
  const [window] = await findWindows(h);
  const grant = await h.tool("call", { name: "browser_session", target: window, args: { mode: "personal", origin: "https://example.com" } });
  const { target } = JSON.parse(h.body(grant));
  const result = await h.tool("call", { name: "browser_tables", target, args: {} });
  assert.equal(result.isError, undefined, h.body(result));
  assert.deepEqual(JSON.parse(h.body(result)), { tables: [{ rows: [["fixture"]] }] });
  assert.deepEqual(h.calls.filter(call => call.name === "browser_page_data").map(call => call.args.kind), ["tables"]);
});

test("personal handoff accepts a fresh binding for the active tab and refuses duplicate matches", async t => {
  const tab = { tab_id: "old-tab", title: "Example", url: "https://example.com/a", active: true };
  const h = personalHarness([tab], (name, args) => {
    if (name === "get_browser_state" && args.target_id) {
      return okResult({ page: { title: tab.title, url: tab.url }, refs: [] });
    }
    if (name === "get_browser_state" && matches) {
      return okResult({ target_id: "fresh-binding", tabs: matches });
    }
  });
  t.after(() => h.close());
  let matches;
  const [window] = await findWindows(h);
  const grant = await h.tool("call", { name: "browser_session", target: window, args: { mode: "personal", origin: "https://example.com" } });
  const { target } = JSON.parse(h.body(grant));
  const fresh = { ...tab, tab_id: "new-tab" };
  matches = [fresh, { ...fresh, tab_id: "duplicate", active: false }];
  const ambiguous = await h.tool("call", { name: "browser_handoff", target, args: {} });
  assert.equal(ambiguous.isError, true);
  assert.equal(h.calls.some(call => call.name === "bring_to_front"), false);
  matches = [fresh];
  const result = await h.tool("call", { name: "browser_handoff", target, args: {} });
  assert.equal(result.isError, undefined, h.body(result));
  assert.match(h.body(result), /handed off/i);
  assert.equal(h.calls.filter(call => call.name === "bring_to_front").length, 1);
  rmSync(join(home, "pause"), { force: true });
});

test("closing a personal tab checks scope before dispatch and invalidates its handle", async t => {
  let closed = false;
  let originChecks = 0;
  const h = personalHarness([
    { tab_id: "tab1", title: "Example", url: "https://example.com/a", active: true },
  ], (name, args) => {
    if (name === "browser_page_data") {
      assert.equal(closed, false, "a closed tab cannot prove its origin");
      assert.equal(args.tab_id, "tab1");
      assert.equal(args.origin, "https://example.com");
      originChecks++;
    }
    if (name === "browser_close_tab") {
      assert.equal(originChecks > 0, true, "scope must be checked before close");
      closed = true;
      return okResult({ status: "ok" });
    }
  });
  t.after(() => h.close());
  const [window] = await findWindows(h);
  const grant = await h.tool("call", { name: "browser_session", target: window, args: { mode: "personal", origin: "https://example.com" } });
  const { target } = JSON.parse(h.body(grant));
  const result = await h.tool("call", { name: "browser_close_tab", target, args: {} });
  assert.equal(result.isError, undefined, h.body(result));
  assert.equal(h.body(result), "Tab closed");
  assert.equal((await h.tool("observe", { target })).isError, true);
});

test("5A personal session: unique approved tab is returned directly after consent", async (t) => {
  const h = personalHarness([{ tab_id: "tab1", title: "Example", url: "https://example.com/a", active: true }]);
  t.after(() => h.close());
  const [windowTarget] = await findWindows(h);
  const result = await h.tool("call", { name: "browser_session", target: windowTarget, args: { mode: "personal", origin: "https://example.com" } });
  assert.equal(result.isError, undefined, h.body(result));
  const parsed = JSON.parse(h.body(result));
  assert.equal(typeof parsed.target, "string");
  assert.equal(parsed.tab.url, "https://example.com/a");
  const observed = await h.tool("observe", { target: parsed.target });
  assert.equal(observed.isError, undefined, h.body(observed));
});

test("5A personal session: several matching tabs -> selection request, no guessed target", async (t) => {
  const h = personalHarness([
    { tab_id: "tab1", title: "One", url: "https://example.com/a", active: true },
    { tab_id: "tab2", title: "Two", url: "https://example.com/b", active: false },
    { tab_id: "tab3", title: "Other", url: "https://other.example/c", active: false },
  ]);
  t.after(() => h.close());
  const [windowTarget] = await findWindows(h);
  const result = await h.tool("call", { name: "browser_session", target: windowTarget, args: { mode: "personal", origin: "https://example.com" } });
  assert.equal(result.isError, undefined, h.body(result));
  const parsed = JSON.parse(h.body(result));
  assert.equal(parsed.target, undefined, "must not guess between matching tabs");
  assert.equal(parsed.selectionRequired, true);
  assert.equal(parsed.tabs.length, 2);
  assert.notEqual(parsed.tabs[0].target, parsed.tabs[1].target);
});

test("5A personal session: no matching tab keeps the existing ready message", async (t) => {
  const h = personalHarness([{ tab_id: "tab9", title: "Other", url: "https://other.example/c", active: true }]);
  t.after(() => h.close());
  const [windowTarget] = await findWindows(h);
  const result = await h.tool("call", { name: "browser_session", target: windowTarget, args: { mode: "personal", origin: "https://example.com" } });
  assert.equal(result.isError, undefined, h.body(result));
  assert.equal(h.body(result), "Ready");
});
