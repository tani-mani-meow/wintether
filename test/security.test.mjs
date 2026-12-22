import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-security-"));
process.env.WINTETHER_HOME = home;
const { decideAction, approvalMode } = await import("../host/approval.js");
const { browserPreferences, sitePolicy } = await import("../host/browser-policy.js");
const { authorizeDesktop } = await import("../host/desktop-policy.js");
const { preferences } = await import("../host/control.js");
const { writeJsonAtomic } = await import("../host/atomic-write.js");
const config = await import("../host/config.js");

test.after(() => rmSync(home, { recursive: true, force: true }));
const settings = value => writeFileSync(join(home, "settings.json"),
  typeof value === "string" ? value : JSON.stringify(value));

test("Sensitive reads are never waved through by the read set", () => {
  rmSync(join(home, "settings.json"), { force: true });
  for (const mode of ["ask", "approve"]) {
    assert.equal(decideAction({ mode, action: "browser_cookies", sensitive: true }).decision, "ask", mode);
    assert.equal(decideAction({ mode, action: "browser_response", sensitive: true }).decision, "ask", mode);
    assert.equal(decideAction({ mode, action: "browser_storage", sensitive: true }).decision, "ask", mode);
  }
  assert.equal(decideAction({ mode: "ask", action: "browser_cookies" }).decision, "allow");
});

test("Invalid approval policy data fails closed to ask", () => {
  settings("{not json");
  assert.equal(approvalMode(), "ask");
  settings("null");
  assert.equal(approvalMode(), "ask");
  settings({ approvalMode: 42 });
  assert.equal(approvalMode(), "ask");
  settings({});
  assert.equal(approvalMode(), "approve", "absent mode keeps the documented default");
});

test("Risky site rules ask about risky or unlabelled actions only", () => {
  const risky = { mode: "risky", kind: "site rule" };
  assert.equal(decideAction({ mode: "approve", action: "click", label: "Save", scoped: risky }).decision, "allow");
  assert.equal(decideAction({ mode: "approve", action: "click", scoped: risky }).decision, "ask");
  assert.equal(decideAction({ mode: "approve", action: "click", label: "Delete", scoped: risky }).decision, "ask");
  assert.equal(decideAction({ mode: "full", action: "browser_tables", scoped: risky }).decision, "allow");
});

test("Hand-edited site policies cannot widen access", () => {
  settings({ sitePolicies: { "https://example.com": { action: "allow-everything", recordText: "yes" } } });
  const policy = sitePolicy("https://example.com/path");
  assert.equal(policy.action, "every-action");
  assert.equal(policy.recordText, false);
  settings({ sitePolicies: { "https://example.com": { action: "risky" } } });
  assert.equal(sitePolicy("https://example.com/").action, "risky");
});

test("Blocked-site entries must be plain hostnames", () => {
  settings({ blockedSites: ["bad host!", "EXAMPLE.com", "", "-leading-dash"] });
  assert.deepEqual(browserPreferences().blockedSites, ["example.com"]);
});

test("Corrupt settings fail closed for personal-browser enablement", () => {
  settings("{corrupt");
  assert.deepEqual(preferences(), { personalBrowser: false });
  settings({ personalBrowser: true });
  assert.deepEqual(preferences(), { personalBrowser: true });
});

test("Invalid application policy values ask instead of allowing", async () => {
  settings({ appPolicies: { notepad: "bogus-mode" } });
  const call = async name => name === "list_windows"
    ? { structuredContent: { windows: [{ pid: 1, window_id: 2, app_name: "Notepad" }] } }
    : {};
  await assert.rejects(
    authorizeDesktop("type_text", { pid: 1, window_id: 2 }, new Map([["notepad", "ask"]]), call, async () => false),
    /denied or unavailable/);
});

test("Wintether's own window cannot be automated", async () => {
  settings({});
  const call = async name => name === "list_windows"
    ? { structuredContent: { windows: [{ pid: 1, window_id: 2, app_name: "Wintether" }] } }
    : {};
  await assert.rejects(
    authorizeDesktop("type_text", { pid: 1, window_id: 2 }, new Map(), call, async () => true),
    /own control window cannot be automated/);
});

test("Atomic JSON writes leave no temp files and stay parseable", () => {
  const file = join(home, "atomic.json");
  writeJsonAtomic(file, { a: 1 });
  writeJsonAtomic(file, { a: 2 });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 2 });
  assert.equal(readdirSync(home).some(name => name.endsWith(".tmp")), false);
});

test("No arbitrary settings writer is exported from the host config", () => {
  assert.equal(config.setSetting, undefined);
});

test("Personal recording captures select/check/key but never typed values", async () => {
  const { PersonalRecording } = await import("../host/personal-recording.js");
  const events = [];
  const recording = new PersonalRecording("https://example.com", "https://example.com/form?token=secret",
    batch => events.push(...batch));
  recording.observe("https://example.com/form", [
    { ref: "s:1", role: "combobox", name: "Country" },
    { ref: "s:2", role: "checkbox", name: "Agree" },
    { ref: "s:3", role: "password", name: "Password" },
  ]);
  recording.capture("select", "s:1", "https://example.com/form", { value: "Canada" });
  recording.capture("check", "s:2", "https://example.com/form", { checked: true });
  recording.capture("key", "s:1", "https://example.com/form", { key: "Enter" });
  recording.capture("type", "s:3", "https://example.com/form", { text: "hunter2" });
  const kinds = events.map(event => event.kind);
  assert.ok(kinds.includes("select") && kinds.includes("check") && kinds.includes("key"));
  assert.equal(events.find(event => event.kind === "select").target.value, "Canada");
  assert.equal(events.find(event => event.kind === "check").target.checked, true);
  assert.equal(events.find(event => event.kind === "key").target.key, "Enter");
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes("hunter2") && !serialized.includes("token=secret"));
});
