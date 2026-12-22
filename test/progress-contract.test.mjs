import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-progress-"));
process.env.WINTETHER_HOME = home;
const { createProgressTracker, formatProgress, normalizeProgress,
  sanitizeProgressLabel } = await import("../host/control.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

test("The documented example payload normalizes unchanged", () => {
  assert.deepEqual(normalizeProgress(
    { operationId: "sample-7", phase: "running", label: "Saving files", completed: 7, total: 12 }),
    { operationId: "sample-7", phase: "running", label: "Saving files", completed: 7, total: 12 });
});

test("Old payloads without progress fields are still accepted as no-ops", () => {
  for (const value of [undefined, null, {}, [], "running", 7]) {
    assert.equal(normalizeProgress(value), null, JSON.stringify(value));
  }
  const tracker = createProgressTracker();
  assert.equal(tracker.apply(undefined), false);
  assert.equal(tracker.apply({ tool: "click" }), false);
  assert.deepEqual(tracker.snapshot(), []);
});

test("Total is omitted when unknown and unknown fields are dropped", () => {
  const op = normalizeProgress({ operationId: "op-1", phase: "queued", label: "Opening",
    pageContent: "secret typed text", allow: true });
  assert.deepEqual(op, { operationId: "op-1", phase: "queued", label: "Opening" });
  assert.equal("total" in op, false);
});

test("Invalid phases, ids and counts never enter the tracker", () => {
  const invalid = [
    { operationId: "x", phase: "exploded" },
    { operationId: "", phase: "running" },
    { operationId: "x".repeat(129), phase: "running" },
    { operationId: "bad\nid", phase: "running" },
    { operationId: 7, phase: "running" },
    { operationId: "x", phase: "running", completed: -1 },
    { operationId: "x", phase: "running", completed: 1.5 },
    { operationId: "x", phase: "running", total: "12" },
    { operationId: "x", phase: "running", completed: 13, total: 12 },
    { operationId: "x" },
  ];
  const tracker = createProgressTracker();
  for (const value of invalid) {
    assert.equal(normalizeProgress(value), null, JSON.stringify(value));
    assert.equal(tracker.apply(value), false);
  }
  assert.deepEqual(tracker.snapshot(), []);
});

test("Labels are sanitized: controls and newlines stripped, length capped", () => {
  assert.equal(sanitizeProgressLabel("Saving\nfiles\r\nnow"), "Saving files now");
  assert.equal(sanitizeProgressLabel("a\u0000b\u001fc\u007fd"), "a b c d");
  assert.equal(sanitizeProgressLabel("  spaced   out  "), "spaced out");
  assert.equal(sanitizeProgressLabel(42), "");
  assert.equal(sanitizeProgressLabel(null), "");
  const long = sanitizeProgressLabel("x".repeat(200));
  assert.equal(long.length, 80);
});

test("A sanitized-empty label is omitted, not emitted", () => {
  assert.deepEqual(normalizeProgress({ operationId: "op", phase: "running", label: "\n\u0001" }),
    { operationId: "op", phase: "running" });
});

test("Duplicate updates report no change so the host can coalesce", () => {
  const tracker = createProgressTracker();
  const update = { operationId: "op-1", phase: "running", label: "Saving files", completed: 7, total: 12 };
  assert.equal(tracker.apply(update), true);
  assert.equal(tracker.apply(update), false);
  assert.equal(tracker.apply({ ...update, completed: 8 }), true);
  assert.deepEqual(tracker.snapshot(), [{ ...update, completed: 8 }]);
});

test("Late progress for a finished job is ignored", () => {
  const tracker = createProgressTracker();
  assert.equal(tracker.apply({ operationId: "job", phase: "running", label: "Saving", completed: 3, total: 5 }), true);
  assert.equal(tracker.apply({ operationId: "job", phase: "completed", label: "Saving", completed: 5, total: 5 }), true);
  assert.equal(tracker.isFinished("job"), true);
  assert.equal(tracker.apply({ operationId: "job", phase: "running", label: "Saving", completed: 4, total: 5 }), false);
  const snap = tracker.snapshot();
  assert.equal(snap.some(op => op.operationId === "job" && op.phase === "running"), false);
});

test("Terminal failed and cancelled ops are retained once for the tray, then ignored", () => {
  const tracker = createProgressTracker();
  tracker.apply({ operationId: "a", phase: "failed", label: "Saving files", completed: 7, total: 12 });
  tracker.apply({ operationId: "b", phase: "cancelled", label: "Copying", completed: 1 });
  const phases = Object.fromEntries(tracker.snapshot().map(op => [op.operationId, op.phase]));
  assert.deepEqual(phases, { a: "failed", b: "cancelled" });
  // Re-applying the same terminal update is a duplicate, not a reopen.
  assert.equal(tracker.apply({ operationId: "a", phase: "running", completed: 8, total: 12 }), false);
});

test("Disconnect clears live and finished operations", () => {
  const tracker = createProgressTracker();
  tracker.apply({ operationId: "live", phase: "running", completed: 1 });
  tracker.apply({ operationId: "done", phase: "completed", completed: 2 });
  tracker.clear();
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.isFinished("done"), false);
  assert.equal(tracker.apply({ operationId: "done", phase: "running", completed: 1 }), true);
});

test("Live session publishes sanitized operations, coalesces duplicates, clears on disconnect", async (t) => {
  if (process.platform !== "win32") { t.skip("named pipes are Windows-only"); return; }
  const { createHash } = await import("node:crypto");
  const { createServer } = await import("node:net");
  const pipeName = "\\\\.\\pipe\\Wintether-" + createHash("sha256")
    .update(home.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
  const lines = [];
  const waiters = [];
  let traySocket;
  const server = createServer(socket => {
    traySocket = socket;
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        const waiter = waiters.find(w => w.predicate(message));
        if (waiter) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(message); }
        else lines.push(message);
      }
    });
  });
  await new Promise(resolve => server.listen(pipeName, resolve));
  const next = (predicate, ms = 8000) => {
    const found = lines.findIndex(predicate);
    if (found >= 0) return Promise.resolve(lines.splice(found, 1)[0]);
    return new Promise((resolve, reject) => {
      waiters.push({ predicate, resolve });
      setTimeout(() => reject(new Error("timed out waiting for tray message")), ms);
    });
  };
  const { controlSession } = await import("../host/control.js");
  const control = controlSession({ close: async () => {} }, () => {});
  const opIn = phase => m => m.type === "state" && Array.isArray(m.operations) &&
    m.operations.some(op => op.operationId === "job-1" && op.phase === phase);
  try {
    const first = await next(m => m.type === "state");
    assert.deepEqual(first.operations, [], "old tray shape plus empty operations");
    // Sanitized label, unknown/private fields dropped, count is confirmed-only input.
    assert.equal(control.progress({ operationId: "job-1", phase: "queued",
      label: "Saving\nfiles", completed: 0, total: 2, pageContent: "typed secret" }), true);
    const queued = await next(opIn("queued"));
    const queuedOp = queued.operations.find(op => op.operationId === "job-1");
    assert.equal(queuedOp.label, "Saving files");
    assert.equal(JSON.stringify(queued).includes("typed secret"), false);
    // Duplicate update is coalesced away at the host boundary.
    assert.equal(control.progress({ operationId: "job-1", phase: "queued",
      label: "Saving files", completed: 0, total: 2 }), false);
    assert.equal(control.progress({ operationId: "job-1", phase: "running",
      label: "Saving files", completed: 1, total: 2 }), true);
    assert.equal(control.progress({ operationId: "job-1", phase: "completed",
      label: "Saving files", completed: 2, total: 2 }), true);
    await next(opIn("completed"));
    // Late progress for the finished job is ignored.
    assert.equal(control.progress({ operationId: "job-1", phase: "running",
      label: "Saving files", completed: 1, total: 2 }), false);
    assert.deepEqual(control.operations().filter(op => op.operationId === "job-1" && op.phase === "running"), []);
    // Disconnect clears stale operations; the reconnected state is empty.
    traySocket.destroy();
    const cleared = await next(m => m.type === "state" && Array.isArray(m.operations) &&
      !m.operations.some(op => op.operationId === "job-1"), 10000);
    assert.deepEqual(control.operations(), []);
    assert.ok(cleared);
  } finally {
    control.close();
    traySocket?.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test("formatProgress puts the safe label and verified count on one line", () => {
  assert.equal(formatProgress({ label: "Saving files", completed: 7, total: 12 }),
    "Saving files · 7 of 12");
  assert.equal(formatProgress({ label: "Saving files", completed: 7 }),
    "Saving files · 7 completed");
  assert.equal(formatProgress({ label: "Saving files" }), "Saving files");
  assert.equal(formatProgress({ completed: 7, total: 12 }), "7 of 12");
  assert.equal(formatProgress({}), "");
  assert.equal(formatProgress(null), "");
});
