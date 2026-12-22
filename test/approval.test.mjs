
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-approval-"));
process.env.WINTETHER_HOME = home;
const { approvalMode, decideAction, withWorkflowApproval } = await import("../host/approval.js");
const settings = value => writeFileSync(join(home, "settings.json"), JSON.stringify(value));
const decide = (overrides = {}) => decideAction({ action: "type", ...overrides });

test.after(() => rmSync(home, { recursive: true, force: true }));

test("Approve for me is the default and only saved values count", () => {
  assert.equal(approvalMode(), "approve");
  settings({ approvalMode: "full" });
  assert.equal(approvalMode(), "full");
  settings({ approvalMode: "everything" });
  assert.equal(approvalMode(), "ask", "present-but-invalid policy data fails closed");
  settings({ approvalMode: "ask" });
  assert.equal(approvalMode(), "ask");
});

test("Ask for approval asks before every mutating action but not observations", () => {
  for (const action of ["type", "click", "navigate", "key", "download", "browser_evaluate"]) {
    assert.equal(decideAction({ mode: "ask", action }).decision, "ask", action);
  }
  for (const action of ["browser_tables", "get_window_state", "browser_text"]) {
    assert.equal(decideAction({ mode: "ask", action }).decision, "allow", action);
  }
});

test("Approve for me allows routine interaction and asks about consequences", () => {
  assert.equal(decideAction({ mode: "approve", action: "type" }).decision, "allow");
  assert.equal(decideAction({ mode: "approve", action: "navigate" }).decision, "allow");
  assert.equal(decideAction({ mode: "approve", action: "click", label: "Save draft" }).decision, "allow");
  assert.equal(decideAction({ mode: "approve", action: "click", label: "Send message" }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "click", label: "Delete item" }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "click", submits: true }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "click", unclassified: true }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "download" }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "upload" }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "browser_evaluate" }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "browser_secret_fill", sensitive: true }).decision, "ask");
});

test("Full access skips Wintether prompts for consequential actions and transfers", () => {
  for (const action of ["click", "download", "upload", "browser_evaluate"]) {
    assert.equal(decideAction({ mode: "full", action, label: "Delete", sensitive: action === "browser_evaluate" }).decision, "allow", action);
  }
});

test("Narrower site and application rules win in every mode", () => {
  const readOnly = { mode: "read-only", kind: "site rule" };
  assert.deepEqual(decideAction({ mode: "full", action: "click", scoped: readOnly }).decision, "deny");
  assert.match(decideAction({ mode: "full", action: "click", scoped: readOnly }).reason, /site rule/);
  assert.equal(decideAction({ mode: "full", action: "browser_tables", scoped: readOnly }).decision, "allow");
  assert.equal(decideAction({ mode: "full", action: "click", scoped: { mode: "blocked", kind: "application rule" } }).decision, "deny");
  assert.equal(decideAction({ mode: "full", action: "browser_tables", scoped: { mode: "blocked", kind: "site rule" } }).decision, "deny");
  assert.equal(decideAction({ mode: "full", action: "click", scoped: { mode: "every-action", kind: "site rule" } }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "click", scoped: { mode: "ask", kind: "application rule" } }).decision, "ask");
});

test("An approved workflow does not re-ask per step, but scoped denials still apply", async () => {
  await withWorkflowApproval(async () => {
    assert.equal(decideAction({ mode: "ask", action: "click", label: "Send" }).decision, "allow");
    assert.equal(decideAction({ mode: "ask", action: "click", scoped: { mode: "read-only", kind: "site rule" } }).decision, "deny");
  });
  assert.equal(decide({ mode: "ask" }).decision, "ask");
});
