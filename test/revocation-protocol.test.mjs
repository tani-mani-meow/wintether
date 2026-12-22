import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-revocation-"));
process.env.WINTETHER_HOME = home;
const { createGrantTracker, dispatchRevoke, revokeMatchesScope,
  revokeRequest } = await import("../host/control.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

const valid = { type: "revoke", id: "req-1", target: "b12", origin: "https://example.com" };

test("A valid revoke message dispatches the normalized request to the callback", async () => {
  const seen = [];
  const result = await dispatchRevoke(valid, async revoke => seen.push(revoke));
  assert.deepEqual(seen, [valid]);
  assert.deepEqual(result, valid);
});

test("Extra fields are stripped, so a revoke can never smuggle an approval", async () => {
  const seen = [];
  await dispatchRevoke({ ...valid, allow: true, readOnly: true, scope: { pid: 1 } },
    async revoke => seen.push(revoke));
  assert.deepEqual(seen, [valid]);
  assert.equal("allow" in seen[0], false);
});

test("Origin is optional and empty origin is dropped", () => {
  assert.deepEqual(revokeRequest({ type: "revoke", id: "r", target: "w3" }),
    { type: "revoke", id: "r", target: "w3" });
  assert.deepEqual(revokeRequest({ type: "revoke", id: "r", target: "w3", origin: "" }),
    { type: "revoke", id: "r", target: "w3" });
});

test("Malformed and wrong-type messages never reach the callback", async () => {
  let calls = 0;
  const onRevoke = async () => { calls++; };
  const malformed = [
    null, undefined, "revoke", 42, true, [], {},
    { type: "revoke" },
    { type: "revoke", id: "r" },
    { type: "revoke", target: "b1" },
    { type: "revoke", id: "", target: "b1" },
    { type: "revoke", id: "r", target: "" },
    { type: "revoke", id: 7, target: "b1" },
    { type: "revoke", id: "r", target: 7 },
    { type: "revoke", id: "r", target: null },
    { type: "revoke", id: "r", target: ["b1"] },
    { type: "revoke", id: "r", target: { id: "b1" } },
    { type: "revoke", id: "r", target: "b1", origin: 42 },
    { type: "revoke", id: "r", target: "b1", origin: null },
    { type: "tab-command", id: "r", target: "b1" },
    { type: "REVOKE", id: "r", target: "b1" },
  ];
  for (const message of malformed) {
    assert.equal(revokeRequest(message), null, JSON.stringify(message));
    assert.equal(await dispatchRevoke(message, onRevoke), null, JSON.stringify(message));
  }
  assert.equal(calls, 0);
});

test("Oversized ids, targets and origins are rejected", () => {
  assert.equal(revokeRequest({ ...valid, id: "x".repeat(129) }), null);
  assert.equal(revokeRequest({ ...valid, target: "x".repeat(513) }), null);
  assert.equal(revokeRequest({ ...valid, origin: "x".repeat(513) }), null);
  assert.notEqual(revokeRequest({ ...valid, id: "x".repeat(128), target: "x".repeat(512) }), null);
});

test("No callback registered is a safe no-op that still returns the request", async () => {
  assert.deepEqual(await dispatchRevoke(valid, undefined), valid);
  assert.deepEqual(await dispatchRevoke(valid, null), valid);
  assert.deepEqual(await dispatchRevoke(valid, "not-a-function"), valid);
});

test("Callback failures propagate so the host can report them, not widen access", async () => {
  await assert.rejects(
    dispatchRevoke(valid, async () => { throw new Error("unknown target"); }),
    /unknown target/);
});

test("revokeMatchesScope scopes invalidation to the revoked target", () => {
  const revoke = { type: "revoke", id: "r", target: "b1", origin: "https://a.example" };
  assert.equal(revokeMatchesScope(revoke, { target: "b1", origin: "https://a.example" }), true);
  assert.equal(revokeMatchesScope(revoke, { target: "b1" }), true);
  assert.equal(revokeMatchesScope(revoke, "b1"), true);
  // Unrelated approved origin on another target stays untouched.
  assert.equal(revokeMatchesScope(revoke, { target: "b2", origin: "https://b.example" }), false);
  // Same handle id but a different origin is a different grant.
  assert.equal(revokeMatchesScope(revoke, { target: "b1", origin: "https://b.example" }), false);
  // Legacy unscoped waits fail closed: any revoke cancels them.
  assert.equal(revokeMatchesScope(revoke, undefined), true);
  assert.equal(revokeMatchesScope(revoke, null), true);
  assert.equal(revokeMatchesScope(revoke, {}), true);
  // A target-only revoke still invalidates an origin-scoped wait on that target.
  assert.equal(revokeMatchesScope({ type: "revoke", id: "r", target: "b1" },
    { target: "b1", origin: "https://a.example" }), true);
  assert.equal(revokeMatchesScope(null, { target: "b1" }), false);
  assert.equal(revokeMatchesScope(revoke, { target: 7 }), true);
});

test("Grant tracker aborts only the revoked grant's signal", () => {
  const grants = createGrantTracker();
  const a = grants.signalFor({ target: "b1", origin: "https://a.example" });
  const b = grants.signalFor({ target: "b2", origin: "https://b.example" });
  assert.equal(a.aborted, false);
  assert.equal(grants.isRevoked({ target: "b1", origin: "https://a.example" }), false);
  assert.equal(grants.invalidate({ type: "revoke", id: "r", target: "b1", origin: "https://a.example" }), true);
  assert.equal(a.aborted, true);
  assert.equal(b.aborted, false);
  assert.equal(grants.isRevoked({ target: "b1", origin: "https://a.example" }), true);
  assert.equal(grants.isRevoked({ target: "b2", origin: "https://b.example" }), false);
  // A signal minted after the revoke is born aborted: no dispatch after revoke.
  assert.equal(grants.signalFor({ target: "b1", origin: "https://a.example" }).aborted, true);
  assert.equal(grants.invalidate(null), false);
});

// Live-session path: a real controlSession against a fake tray pipe.
// A mock socket proves only the tray half for the real Revoke button,
// but this exercises host approval cancellation + ack ordering in-session.
test("Revoke while approvals are pending cancels only the revoked grant", async (t) => {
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
  const next = (predicate, ms = 5000) => {
    const found = lines.findIndex(predicate);
    if (found >= 0) return Promise.resolve(lines.splice(found, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiters.push(waiter);
      setTimeout(() => reject(new Error("timed out waiting for tray message")), ms);
    });
  };
  const { controlSession } = await import("../host/control.js");
  const control = controlSession({ close: async () => {} }, () => {});
  const revoked = [];
  control.registerRevoke(async revoke => { revoked.push(revoke); });
  try {
    await next(m => m.type === "state");
    await new Promise(resolve => setTimeout(resolve, 50));
    const pendingA = control.approve("Allow A?", "a", undefined, false,
      { target: "b1", origin: "https://a.example" });
    const approvalA = await next(m => m.type === "approval");
    const pendingB = control.approve("Allow B?", "b", undefined, false,
      { target: "b2", origin: "https://b.example" });
    const approvalB = await next(m => m.type === "approval");
    // Malformed revoke never widens and never cancels the pending waits.
    traySocket.write(JSON.stringify({ type: "revoke", id: 9, target: "b1", allow: true }) + "\n");
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(revoked.length, 0);
    assert.equal(lines.some(m => m.type === "revoke-result"), false);
    // Revoke A: pending A is cancelled, handler runs before the ack.
    traySocket.write(JSON.stringify(
      { type: "revoke", id: "r1", target: "b1", origin: "https://a.example" }) + "\n");
    assert.equal(await pendingA, false, "pending approval for revoked grant is cancelled");
    const ack = await next(m => m.type === "revoke-result");
    assert.deepEqual({ id: ack.id, ok: ack.ok }, { id: "r1", ok: true });
    assert.deepEqual(revoked, [{ type: "revoke", id: "r1", target: "b1", origin: "https://a.example" }]);
    // No dispatch after revoke for that grant.
    assert.throws(() => control.assertNotRevoked({ target: "b1", origin: "https://a.example" }),
      /revoked/);
    assert.equal(control.grantSignal({ target: "b1", origin: "https://a.example" }).aborted, true);
    assert.equal(await control.approve("Allow A again?", "a",
      control.grantSignal({ target: "b1", origin: "https://a.example" }), false,
      { target: "b1", origin: "https://a.example" }), false);
    // The unrelated approved origin still works: B can be allowed normally.
    traySocket.write(JSON.stringify({ id: approvalB.id, allow: true }) + "\n");
    assert.equal(await pendingB, true, "unrelated origin approval still resolves allow");
    assert.ok(approvalA.id && approvalA.id !== approvalB.id);
  } finally {
    control.close();
    traySocket?.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
