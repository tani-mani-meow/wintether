import assert from "node:assert/strict";
import test from "node:test";
import { Driver } from "../host/wintether-driver.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class FakeClient {
  constructor(behavior = {}) {
    this.behavior = behavior;
    this.tools = behavior.tools ?? [{ name: "find", inputSchema: { type: "object" } }];
    this.closed = false;
    this.closeCalls = 0;
    this.calls = [];
    this.onclose = null;
    this.listEntered = deferred();
  }
  async listTools() {
    this.listEntered.resolve();
    if (this.behavior.listGate) await this.behavior.listGate;
    return { tools: this.tools };
  }
  async callTool(request) {
    this.calls.push(request);
    return { content: [], structuredContent: { status: "ok" } };
  }
  async close() {
    this.closed = true;
    this.closeCalls++;
  }
  emitClose() {
    this.closed = true;
    this.onclose?.();
  }
}

// Launcher contract: resolves with a connected client-like object
// ({ onclose, listTools(), callTool(), close() }). When a behavior sets
// honorAbort, the launcher closes its partial client and rejects on abort,
// like the real stdio launcher does; otherwise it resolves late and the
// driver itself must refuse and close the returned client.
function fakeEngine(behaviors = []) {
  const state = { starts: 0, clients: [] };
  const launcher = async ({ signal } = {}) => {
    state.starts++;
    const behavior = behaviors[state.starts - 1] ?? {};
    const client = new FakeClient(behavior);
    state.clients.push(client);
    if (behavior.fail) throw new Error("fake engine failed to start");
    if (behavior.gate) {
      if (behavior.honorAbort) {
        await new Promise((resolve, reject) => {
          const onAbort = async () => {
            await client.close();
            reject(new Error("Engine start aborted."));
          };
          if (signal?.aborted) { void onAbort(); return; }
          signal?.addEventListener("abort", onAbort, { once: true });
          behavior.gate.then(resolve, reject);
        });
      } else {
        await behavior.gate;
      }
    }
    return client;
  };
  return { launcher, state };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("constructing a Driver starts no engine (tool discovery stays lazy)", { timeout: 15_000 }, async t => {
  const { launcher, state } = fakeEngine();
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  assert.equal(state.starts, 0);
  assert.equal(driver.generation, 0);
  await tick();
  assert.equal(state.starts, 0);
});

test("concurrent ready() callers share one in-flight start and reuse it", { timeout: 15_000 }, async t => {
  const gate = deferred();
  const { launcher, state } = fakeEngine([{ gate: gate.promise }]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const first = driver.ready();
  const second = driver.ready();
  await tick();
  assert.equal(state.starts, 1);
  gate.resolve();
  const [schemas1, schemas2] = await Promise.all([first, second]);
  assert.equal(schemas1, schemas2);
  assert.ok(schemas1.has("find"));
  assert.equal(await driver.ready(), schemas1);
  assert.equal(state.starts, 1);
});

test("a failed startup is not cached: the next ready() retries", { timeout: 15_000 }, async t => {
  const { launcher, state } = fakeEngine([{ fail: true }, {}]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const first = driver.ready();
  const second = driver.ready();
  await assert.rejects(first, /failed to start/);
  await assert.rejects(second, /failed to start/);
  assert.equal(state.starts, 1);
  const schemas = await driver.ready();
  assert.ok(schemas.has("find"));
  assert.equal(state.starts, 2);
});

test("close during initialization aborts the start and leaves no orphan", { timeout: 15_000 }, async t => {
  const gate = deferred();
  const { launcher, state } = fakeEngine([{ gate: gate.promise, honorAbort: true }]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const pending = driver.ready();
  await tick();
  assert.equal(state.starts, 1);
  const closing = driver.close();
  await assert.rejects(pending, /abort|ended/i);
  await closing;
  assert.equal(state.clients[0].closed, true);
  await assert.rejects(driver.ready(), /has ended/);
  assert.equal(state.starts, 1);
});

test("a start that resolves after close() is refused and its client closed", { timeout: 15_000 }, async t => {
  const gate = deferred();
  const { launcher, state } = fakeEngine([{ gate: gate.promise }]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const pending = driver.ready();
  await tick();
  assert.equal(state.starts, 1);
  const closing = driver.close();
  gate.resolve();
  await assert.rejects(pending, /has ended/);
  await closing;
  assert.equal(state.clients[0].closed, true);
  assert.equal(state.starts, 1);
});

test("a stale generation result is ignored after the engine is replaced", { timeout: 15_000 }, async t => {
  const listGate = deferred();
  const { launcher, state } = fakeEngine([
    { tools: [{ name: "old_tool", inputSchema: { type: "object" } }], listGate: listGate.promise },
    { tools: [{ name: "find", inputSchema: { type: "object" } }] },
  ]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const pending = driver.ready();
  while (!state.clients[0]) await tick();
  await state.clients[0].listEntered.promise;
  state.clients[0].emitClose();
  assert.equal(driver.generation, 1);
  listGate.resolve();
  await assert.rejects(pending, /stale/i);
  assert.equal(state.clients[0].closed, true);
  const schemas = await driver.ready();
  assert.equal(state.starts, 2);
  assert.ok(schemas.has("find"));
  assert.equal(schemas.has("old_tool"), false);
});

test("engine death discards the old client; the next call uses the new generation", { timeout: 15_000 }, async t => {
  const { launcher, state } = fakeEngine([{}, {}]);
  const driver = new Driver({ launcher });
  t.after(() => driver.close());
  const first = await driver.ready();
  assert.ok(first.has("find"));
  state.clients[0].emitClose();
  assert.equal(driver.generation, 1);
  const second = await driver.ready();
  assert.notEqual(second, first);
  assert.equal(state.starts, 2);
  await driver.call("find", {});
  assert.equal(state.clients[0].calls.length, 0);
  assert.equal(state.clients[1].calls.length, 1);
});
