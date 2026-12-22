
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config.js";

const SETTINGS_FILE = join(HOME, "settings.json");
// Stat-keyed memo of the last successful settings parse, consulted only on
// the default path. Route handlers call browserPreferences() per request;
// this avoids a sync read+parse each time while a stat mismatch (tray edits
// are atomic renames, so the key changes) falls through to a fresh read.
// Errors are never cached and never served stale: ENOENT invalidates the
// memo and yields defaults, corrupt content throws exactly as before.
// Post-approval TOCTOU rechecks pass fresh=true to bypass the memo.
let settingsMemo = null;

function readSettings(fresh) {
  if (!fresh) {
    try {
      const st = statSync(SETTINGS_FILE);
      if (settingsMemo && settingsMemo.mtimeMs === st.mtimeMs &&
        settingsMemo.ctimeMs === st.ctimeMs && settingsMemo.size === st.size) {
        return settingsMemo.value;
      }
    } catch { /* fall through to the fresh read below for exact error semantics */ }
  }
  let value;
  try {
    value = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    settingsMemo = null;
    return {};
  }
  if (!fresh) {
    try {
      const st = statSync(SETTINGS_FILE);
      settingsMemo = { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, value };
    } catch { settingsMemo = null; }
  }
  return value;
}

export function browserPreferences(fresh = false) {
  const value = readSettings(fresh);
  return {
    allowBrowserScripts: value.allowBrowserScripts === true,
    allowBackgroundWatches: value.allowBackgroundWatches === true,
    blockedSites: Array.isArray(value.blockedSites)
      ? value.blockedSites.map(host => String(host).trim().toLowerCase())
        .filter(host => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host))
      : [],
    // Shallow copy so a caller mutating the result cannot poison the memo.
    sitePolicies: value.sitePolicies && typeof value.sitePolicies === "object" ? { ...value.sitePolicies } : {},
  };
}

const siteActions = new Set(["every-action", "read-only", "risky"]);

export function sitePolicy(address, fresh = false) {
  const url = new URL(checkAddress(address, { fresh }));
  if (url.origin === "null") return {};
  const raw = browserPreferences(fresh).sitePolicies[url.origin];
  if (!raw || typeof raw !== "object") return {};
  // Hand-edited or corrupt policy values must not widen access: an
  // unrecognized action asks before every action instead of falling
  // through to the global mode.
  const action = raw.action === undefined ? undefined
    : siteActions.has(raw.action) ? raw.action : "every-action";
  return { ...(action === undefined ? {} : { action }),
    recordText: raw.recordText === true, autoRecord: raw.autoRecord === true };
}

export function checkAddress(address, { socket = false, fresh = false } = {}) {
  if (address === "about:blank") return address;
  const url = new URL(address);
  const allowed = socket ? ["ws:", "wss:"] : ["http:", "https:"];
  if (!allowed.includes(url.protocol) || url.username || url.password) {
    throw new Error("Use a web URL without embedded credentials.");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (browserPreferences(fresh).blockedSites.some(rule => host === rule || host.endsWith("." + rule))) {
    throw new Error("This site is blocked in Wintether settings.");
  }
  return url.href;
}
