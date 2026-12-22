import assert from "node:assert/strict";
import test from "node:test";
import { restoreClipboardIfUnchanged, shouldRestoreClipboard } from "../host/clipboard-restore.js";

test("shouldRestoreClipboard only when clipboard still holds the written text", () => {
  assert.equal(shouldRestoreClipboard("before", "written", "written"), true);
  assert.equal(shouldRestoreClipboard("before", "written", "something else"), false);
  assert.equal(shouldRestoreClipboard(null, "written", "written"), false);
  assert.equal(shouldRestoreClipboard(undefined, "written", "written"), false);
  assert.equal(shouldRestoreClipboard(42, "written", "written"), false);
  assert.equal(shouldRestoreClipboard("written", "written", "written"), false);
  assert.equal(shouldRestoreClipboard("before", "written", null), false);
  assert.equal(shouldRestoreClipboard("before", "written", undefined), false);
  assert.equal(shouldRestoreClipboard("", "written", "written"), true);
});

test("restoreClipboardIfUnchanged restores the prior text when unchanged", async () => {
  const writes = [];
  const restored = await restoreClipboardIfUnchanged({
    read: async () => "written",
    write: async text => writes.push(text),
    prior: "before",
    written: "written",
    delayMs: 0,
  });
  assert.equal(restored, true);
  assert.deepEqual(writes, ["before"]);
});

test("restoreClipboardIfUnchanged skips when the user copied something else", async () => {
  const writes = [];
  const restored = await restoreClipboardIfUnchanged({
    read: async () => "user copied this",
    write: async text => writes.push(text),
    prior: "before",
    written: "written",
    delayMs: 0,
  });
  assert.equal(restored, false);
  assert.deepEqual(writes, []);
});

test("restoreClipboardIfUnchanged skips when the prior text is unavailable", async () => {
  for (const prior of [null, undefined, 42]) {
    const writes = [];
    const restored = await restoreClipboardIfUnchanged({
      read: async () => "written",
      write: async text => writes.push(text),
      prior,
      written: "written",
      delayMs: 0,
    });
    assert.equal(restored, false, String(prior));
    assert.deepEqual(writes, []);
  }
});

test("a newer copy of the same text is not ours to replace (sequence check)", () => {
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: 7, currentSequence: 7 }), true);
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: 7, currentSequence: 8 }), false);
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: 7 }), false);
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: 7, currentSequence: "7" }), false);
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: "7", currentSequence: 7 }), false);
  assert.equal(shouldRestoreClipboard("before", "written", "written", { writtenSequence: 7, currentSequence: 9 }), false);
});

test("sequence ownership is enforced through restoreClipboardIfUnchanged", async () => {
  const writes = [];
  // read() reporting {text, sequence}: unchanged write -> restore.
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => ({ text: "written", sequence: 7 }),
    write: async text => writes.push(text),
    prior: "before", written: "written", writtenSequence: 7,
  }), true);
  assert.deepEqual(writes, ["before"]);
  // Same text, newer sequence (user re-copied it): preserve intervening change.
  writes.length = 0;
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => ({ text: "written", sequence_number: 8 }),
    write: async text => writes.push(text),
    prior: "before", written: "written", writtenSequence: 7,
  }), false);
  assert.deepEqual(writes, []);
  // A separate sequence() probe is honoured when read() returns plain text.
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => "written",
    sequence: async () => 7,
    write: async text => writes.push(text),
    prior: "before", written: "written", writtenSequence: 7,
  }), true);
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => "written",
    sequence: async () => 11,
    write: async text => writes.push(text),
    prior: "before", written: "written", writtenSequence: 7,
  }), false);
  assert.deepEqual(writes, ["before"]);
});

test("two sessions: only the session that still owns the clipboard restores", async () => {
  // Shared fake clipboard with a Windows-like sequence counter.
  const clip = { text: "user original", sequence: 1 };
  const writeAs = (text) => { clip.text = text; clip.sequence++; return clip.sequence; };
  const read = async () => ({ text: clip.text, sequence: clip.sequence });
  const write = async text => { writeAs(text); };
  const seqA = writeAs("from A");
  const seqB = writeAs("from B");
  // A's restore runs first but B's write intervened: A must not restore.
  assert.equal(await restoreClipboardIfUnchanged({
    read, write, prior: "user original", written: "from A", writtenSequence: seqA,
  }), false);
  // B still owns the clipboard: its prior value comes back.
  assert.equal(await restoreClipboardIfUnchanged({
    read, write, prior: "from A", written: "from B", writtenSequence: seqB,
  }), true);
  assert.equal(clip.text, "from A");
});

test("cancellation before, during delay, and mid-restore prevents the write", async () => {
  const calls = [];
  const pre = new AbortController();
  pre.abort();
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => { calls.push("read"); return "written"; },
    write: async () => calls.push("write"),
    prior: "before", written: "written", signal: pre.signal,
  }), false);
  assert.deepEqual(calls, []);

  const mid = new AbortController();
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => { mid.abort(); return "written"; },
    write: async () => calls.push("write"),
    prior: "before", written: "written", signal: mid.signal,
  }), false);
  assert.deepEqual(calls, []);

  const delayed = new AbortController();
  const pending = restoreClipboardIfUnchanged({
    read: async () => { calls.push("read"); return "written"; },
    write: async () => calls.push("write"),
    prior: "before", written: "written", signal: delayed.signal, delayMs: 5000,
  });
  delayed.abort();
  assert.equal(await pending, false);
  assert.deepEqual(calls, []);
});

test("a locked clipboard never restores and never throws", async () => {
  const locked = () => { const error = new Error("clipboard locked"); error.code = "CLIPBOARD_ACCESS_DENIED"; throw error; };
  assert.equal(await restoreClipboardIfUnchanged({
    read: locked, write: async () => { throw new Error("must not be called"); },
    prior: "before", written: "written",
  }), false);
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => "written", write: locked,
    prior: "before", written: "written",
  }), false);
  // Sequence probe failing while a sequence was captured: ownership cannot
  // be proven, so the intervening value is preserved.
  const writes = [];
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => "written",
    sequence: locked,
    write: async text => writes.push(text),
    prior: "before", written: "written", writtenSequence: 3,
  }), false);
  assert.deepEqual(writes, []);
});

test("restoreClipboardIfUnchanged swallows read/write errors silently", async () => {
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => { throw new Error("read failed"); },
    write: async () => { throw new Error("must not be called"); },
    prior: "before",
    written: "written",
    delayMs: 0,
  }), false);
  assert.equal(await restoreClipboardIfUnchanged({
    read: async () => "written",
    write: async () => { throw new Error("write failed"); },
    prior: "before",
    written: "written",
    delayMs: 0,
  }), false);
  assert.equal(await restoreClipboardIfUnchanged({
    read: null,
    write: async () => {},
    prior: "before",
    written: "written",
    delayMs: 0,
  }), false);
});
