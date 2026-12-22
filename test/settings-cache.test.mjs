import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-settings-cache-"));
process.env.WINTETHER_HOME = home;
process.env.USERPROFILE = home;
process.env.HOME = home;
const { browserPreferences, checkAddress, sitePolicy } = await import("../host/browser-policy.js");

const settingsFile = join(home, "settings.json");
const writeSettings = (value) => writeFileSync(settingsFile, typeof value === "string" ? value : JSON.stringify(value));

const v1 = {
  allowBrowserScripts: true,
  blockedSites: ["one.example"],
  sitePolicies: { "https://three.example": { action: "read-only" } },
};
const v2 = {
  allowBrowserScripts: true,
  allowBackgroundWatches: true,
  blockedSites: ["one.example", "two.example"],
  sitePolicies: { "https://three.example": { action: "every-action" } },
  note: "aaaa",
};
// Same byte length as v2, different policy action ("risky").
const v3Text = JSON.stringify({ ...v2, sitePolicies: { "https://three.example": { action: "risky" } }, note: "" });
const v2Text = JSON.stringify(v2);
const v3 = v3Text.slice(0, v3Text.length - 2) + "x".repeat(v2Text.length - v3Text.length) + '"}';
assert.equal(v3.length, v2Text.length);
assert.equal(JSON.parse(v3).sitePolicies["https://three.example"].action, "risky");

test.after(() => rmSync(home, { recursive: true, force: true }));

test("settings memo: edits apply, errors are never served stale, fresh bypass re-reads", () => {
  // Initial read populates the memo.
  writeSettings(v1);
  let prefs = browserPreferences();
  assert.equal(prefs.allowBrowserScripts, true);
  assert.deepEqual(prefs.blockedSites, ["one.example"]);
  assert.equal(sitePolicy("https://three.example/").action, "read-only");
  assert.throws(() => checkAddress("https://one.example/"), /blocked/);

  // Mutating the returned objects must not poison the memo.
  prefs.sitePolicies["https://evil.example"] = { action: "full" };
  prefs.blockedSites.push("evil.example");
  prefs = browserPreferences();
  assert.equal(prefs.sitePolicies["https://evil.example"], undefined);
  assert.deepEqual(prefs.blockedSites, ["one.example"]);

  // A tray rewrite mid-process is picked up on the default path (the stat
  // key changes), so ordinary edits apply to the next decision.
  writeSettings(v2);
  prefs = browserPreferences();
  assert.equal(prefs.allowBackgroundWatches, true);
  assert.deepEqual(prefs.blockedSites, ["one.example", "two.example"]);
  assert.equal(sitePolicy("https://three.example/").action, "every-action");

  // Same-size rewrite with the mtime restored: the fresh bypass must see the
  // new content (post-approval rechecks rely on this). On Windows a write's
  // mtime cannot be reproduced bit-exactly via utimes, so the default path
  // may also re-read here; the guaranteed contract pinned is fresh=true.
  const before = statSync(settingsFile);
  writeSettings(v3);
  utimesSync(settingsFile, before.atimeMs / 1000, before.mtimeMs / 1000);
  assert.equal(readFileSync(settingsFile, "utf8"), v3);
  assert.equal(browserPreferences(true).sitePolicies["https://three.example"].action, "risky");
  assert.equal(sitePolicy("https://three.example/", true).action, "risky");

  // Corrupt settings throw on both paths instead of serving the last good
  // parse from the memo.
  writeSettings("{not json");
  assert.throws(() => browserPreferences());
  assert.throws(() => browserPreferences(true));
  assert.throws(() => sitePolicy("https://three.example/", true));

  // Missing settings fall back to defaults (ENOENT), and recreating the file
  // is seen afterwards (the memo was invalidated, not stuck on ENOENT).
  rmSync(settingsFile);
  prefs = browserPreferences();
  assert.equal(prefs.allowBrowserScripts, false);
  assert.deepEqual(prefs.blockedSites, []);
  assert.deepEqual(prefs.sitePolicies, {});
  writeSettings(v1);
  assert.equal(browserPreferences().allowBrowserScripts, true);
  assert.equal(sitePolicy("https://three.example/").action, "read-only");
});
