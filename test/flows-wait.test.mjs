import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-flows-wait-"));
process.env.WINTETHER_HOME = home;
const { saveFlow } = await import("../host/flows.js");
const { dispatchFlow, waitForText } = await import("../host/wintether-flows.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

const pageWith = (text, extra = {}) => ({
  outline: text ? `heading ${JSON.stringify(text)}` : "heading \"Other\"",
  refs: [],
  snapshot: { id: "s1", complete: true },
  page: { title: "Fixture", url: "https://example.com/" },
  target_id: "t1",
  tab_id: "tab1",
  ...extra,
});

// Fake browser provider: a snapshot function plus an optional change
// subscription, with a listener registry so cleanup can be asserted by size.
function fakeProvider({ withEvents = true, initialText = null } = {}) {
  const listeners = new Set();
  const provider = {
    listeners,
    order: [],
    snapshotCalls: 0,
    page: pageWith(initialText),
    onSnapshot: null,
    emit(event) { for (const handler of [...listeners]) handler(event); },
    setText(text, extra = {}) {
      provider.page = { ...provider.page, ...pageWith(text, extra), target_id: provider.page.target_id, tab_id: provider.page.tab_id, ...extra };
    },
  };
  provider.snapshot = async () => {
    provider.snapshotCalls++;
    provider.order.push("snapshot");
    const current = provider.page;
    provider.onSnapshot?.(provider.snapshotCalls);
    return structuredClone(current);
  };
  if (withEvents) {
    provider.subscribe = handler => {
      provider.order.push("subscribe");
      listeners.add(handler);
      return () => listeners.delete(handler);
    };
  }
  return provider;
}

test("already-present condition resolves on the initial check, listeners disposed", async () => {
  const provider = fakeProvider({ initialText: "Ready" });
  const result = await waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 1000, pollIntervalMs: 20,
  });
  assert.equal(result.timings.checks, 1);
  assert.equal(provider.snapshotCalls, 1);
  assert.equal(provider.listeners.size, 0);
});

test("condition appearing later is observed through change events, not polling", async () => {
  const provider = fakeProvider();
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  provider.setText("Ready");
  provider.emit({ type: "change" });
  const result = await waiting;
  assert.equal(result.timings.mode, "event");
  assert.ok(result.timings.events >= 1);
  assert.equal(provider.listeners.size, 0);
});

test("event arriving during the initial check is not lost (subscribe before check)", async () => {
  const provider = fakeProvider();
  // The page changes (and fires) while the first snapshot is in flight, so
  // that snapshot still returns the stale absent page.
  provider.onSnapshot = calls => {
    if (calls === 1) {
      provider.setText("Ready");
      provider.emit({ type: "change" });
    }
  };
  const started = performance.now();
  const result = await waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  assert.ok(provider.order.indexOf("subscribe") < provider.order.indexOf("snapshot"));
  assert.ok(performance.now() - started < 2000, "resolved from the queued event, not the long poll");
  assert.equal(result.page.outline.includes("Ready"), true);
  assert.equal(provider.listeners.size, 0);
});

test("in-scope event payload with fresh data may satisfy the wait without a new snapshot", async () => {
  const provider = fakeProvider();
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  provider.emit({ type: "change", page: pageWith("Ready") });
  await waiting;
  assert.equal(provider.snapshotCalls, 1, "same-scope payload reused, no extra snapshot");
  assert.equal(provider.listeners.size, 0);
});

test("navigation invalidates earlier data: a payload from the new scope is never reused", async () => {
  const provider = fakeProvider({ initialText: null });
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  const snapshotsBefore = provider.snapshotCalls;
  // Navigation fires carrying a page from a different tab that has the text.
  // Reusing it would wrongly complete the wait; a fresh snapshot in the new
  // scope (still absent) must be taken instead.
  provider.page = pageWith(null, { target_id: "t2", tab_id: "tab2", page: { title: "New", url: "https://example.com/two" } });
  provider.emit({
    type: "navigation",
    page: pageWith("Ready", { target_id: "t2", tab_id: "tab2", page: { title: "New", url: "https://example.com/two" } }),
  });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(provider.snapshotCalls > snapshotsBefore, "fresh snapshot taken after navigation");
  provider.setText("Ready", { target_id: "t2", tab_id: "tab2" });
  provider.emit({ type: "change" });
  await waiting;
  assert.equal(provider.listeners.size, 0);
});

test("gone waits until the text disappears from a complete snapshot", async () => {
  const provider = fakeProvider({ initialText: "Loading" });
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Loading", gone: true, timeoutMs: 5000, pollIntervalMs: 20,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  provider.setText(null);
  provider.emit({ type: "change" });
  await waiting;
  assert.equal(provider.listeners.size, 0);
});

test("bounded polling elsewhere: provider without events still resolves appears-later", async () => {
  const provider = fakeProvider({ withEvents: false });
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: undefined,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 20,
  });
  setTimeout(() => provider.setText("Ready"), 50);
  const result = await waiting;
  assert.equal(result.timings.mode, "poll");
  assert.ok(result.timings.polls >= 1);
});

test("timeout rejects with the wait-expired error and disposes listeners", async () => {
  const provider = fakeProvider();
  await assert.rejects(waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Never", timeoutMs: 150, pollIntervalMs: 20,
  }), /Browser wait expired/);
  assert.equal(provider.listeners.size, 0);
});

test("cancellation mid-wait rejects promptly and disposes listeners", async () => {
  const provider = fakeProvider();
  const controller = new AbortController();
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe, signal: controller.signal,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(provider.listeners.size, 1);
  controller.abort(new Error("cancelled by test"));
  await assert.rejects(waiting, /cancelled by test/);
  assert.equal(provider.listeners.size, 0);
});

test("disconnect event rejects the wait and disposes listeners", async () => {
  const provider = fakeProvider();
  const waiting = waitForText({
    snapshot: provider.snapshot, subscribe: provider.subscribe,
    text: "Ready", timeoutMs: 5000, pollIntervalMs: 5000,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  provider.emit({ type: "disconnect" });
  await assert.rejects(waiting, /disconnect/i);
  assert.equal(provider.listeners.size, 0);
});

test("100 repeated waits return the listener count to baseline", async () => {
  const provider = fakeProvider({ initialText: "Ready" });
  const baseline = provider.listeners.size;
  for (let i = 0; i < 100; i++) {
    await waitForText({
      snapshot: provider.snapshot, subscribe: provider.subscribe,
      text: "Ready", timeoutMs: 1000, pollIntervalMs: 20,
    });
    assert.equal(provider.listeners.size, baseline, `listeners leaked after wait ${i + 1}`);
  }
  assert.equal(provider.snapshotCalls, 100);
});

test("dispatchFlow wait step uses the event-aware wait and cleans up", async () => {
  saveFlow({ site: "wait.example.com", name: "Wait For Ready",
    steps: [{ do: "wait", text: "Ready", timeout_seconds: 5 }] });
  const provider = fakeProvider();
  // Wire the event surface onto the snapshot function, the duck-typed
  // shape dispatchFlow looks for, so this exercises the event path
  // (not the polling fallback) end to end.
  provider.snapshot.subscribe = provider.subscribe;
  setTimeout(() => { provider.setText("Ready"); provider.emit({ type: "change" }); }, 40);
  const signal = new AbortController().signal;
  const result = await dispatchFlow("run_flow",
    { site: "wait.example.com", name: "Wait For Ready", inputs: {} }, {},
    signal, provider.snapshot, async () => {});
  assert.equal(result.next, null, JSON.stringify(result));
  assert.ok(provider.order.indexOf("subscribe") < provider.order.indexOf("snapshot"),
    "dispatchFlow subscribes before the initial snapshot check");
  assert.equal(provider.listeners.size, 0);
});
