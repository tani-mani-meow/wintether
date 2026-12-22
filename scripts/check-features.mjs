import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const inventoryPath = new URL("../capabilities.json", import.meta.url);
const reportPath = new URL("../FEATURES.md", import.meta.url);

// Pinned independently of the mutable inventory so a substituted or dropped
// row cannot quietly redefine what "complete" means.
export const EXPECTED_BROWSER_IDS = Object.freeze([
  "answer_dialog", "apply_css", "call_tool", "clear_preview", "click", "click_at",
  "close_tab", "console_messages", "cookies", "delete_flow", "delete_script",
  "delete_style", "delete_watcher", "download_file", "drag", "emulate", "end_session",
  "extract_table", "fill_form", "get_requests", "get_script", "get_style", "hover",
  "install_userscript", "list_downloads", "list_flows", "list_media", "list_scripts",
  "list_styles", "list_tabs", "list_watchers", "load_tools", "navigate",
  "network_request", "network_requests", "open_tab", "press_key", "read_text",
  "request_bypass", "resolve_request", "run_flow", "run_js", "run_script",
  "run_watcher", "save_flow", "save_media", "save_pdf", "save_script", "save_style",
  "save_watcher", "screenshot", "scroll", "select_option", "site_list", "site_map",
  "site_notes", "site_sessions", "snapshot", "start_session", "storage", "type",
  "upload_file", "video_frame", "wait_for", "wait_for_download", "wait_for_user",
]);
export const EXPECTED_RELEASE_IDS = Object.freeze([
  "browser.gallery", "browser.native_scope", "browser.personal_chrome",
  "browser.personal_opera", "browser.personal_recording", "desktop.accessibility",
  "desktop.background", "desktop.clipboard", "desktop.permissions", "desktop.recording",
  "desktop.workflows", "distribution.branding", "distribution.install",
  "runtime.performance", "runtime.recovery", "settings.control_center",
  "settings.external", "settings.sound",
]);

export const EXPECTED_BUILD = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export const DOCUMENTED_REPLACEMENTS = Object.freeze([
  "managed/request_bypass",
  "managed/load_tools",
  "personal/load_tools",
  "managed/call_tool",
  "personal/call_tool",
]);

export const HOST_TRAY_BROWSER_IDS = Object.freeze([
  "get_requests",
  "resolve_request",
  "wait_for_user",
  "load_tools",
  "call_tool",
]);

const documentedReplacementSet = new Set(DOCUMENTED_REPLACEMENTS);
const hostTrayBrowserIdSet = new Set(HOST_TRAY_BROWSER_IDS);
const states = new Set(["verified", "implemented", "partial", "blocked", "missing", "replaced"]);
const sha256Hex = /^[0-9a-f]{64}$/;

function isRealCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

// Returns a short problem description, or null for a usable evidence record.
// Legacy records carry no outcome/result/status field; absent fields are fine,
// but a present outcome that reports failure, error or a skip is not a pass.
function evidenceProblem(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return "malformed";
  const { test, environment, verifiedAt, build, artifact } = evidence;
  for (const [field, value] of [["test", test], ["environment", environment], ["build", build], ["artifact", artifact]]) {
    if (typeof value !== "string" || !value.trim()) return `missing ${field}`;
  }
  if (!isRealCalendarDate(verifiedAt)) return "invalid verifiedAt";
  if (build !== EXPECTED_BUILD) return "build mismatch";
  for (const field of ["outcome", "result", "status"]) {
    if (evidence[field] === undefined || evidence[field] === null) continue;
    if (/fail|error|skip/.test(String(evidence[field]).trim().toLowerCase())) return "failed outcome";
  }
  for (const field of ["digest", "manifestSha256"]) {
    if (evidence[field] === undefined) continue;
    if (typeof evidence[field] !== "string" || !sha256Hex.test(evidence[field])) return `invalid ${field}`;
  }
  return null;
}

function hasBrowser(evidence, browser) {
  const list = Array.isArray(evidence?.browsers)
    ? evidence.browsers.map(b => String(b).trim().toLowerCase())
    : [];
  const env = String(evidence?.environment ?? "");
  if (browser === "chrome") return list.includes("chrome") || /\bchrome\b/i.test(env);
  if (browser === "msedge") return list.includes("msedge") || list.includes("edge") || /\b(?:ms)?edge\b/i.test(env);
  if (browser === "opera") return list.includes("opera") || /\bopera\b/i.test(env);
  return false;
}

function modeSignals(evidence) {
  const text = `${String(evidence?.test ?? "")}\n${String(evidence?.environment ?? "")}`;
  return {
    hasPersonalSignal: /\b(?:check-personal|verify-personal|signed-in|personal)\b/i.test(text),
    hasManagedSignal: /\b(?:managed|check-windows|check-managed|test:browsers|test:windows|headless|temporary\+dedicated)\b/i.test(text),
  };
}

export function evidenceCoversMode(evidence, mode) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  if (Array.isArray(evidence.modes)) return evidence.modes.includes(mode);
  const env = String(evidence.environment ?? "");
  const { hasPersonalSignal, hasManagedSignal } = modeSignals(evidence);
  if (mode === "personal") {
    return hasPersonalSignal && hasBrowser(evidence, "chrome") && hasBrowser(evidence, "opera");
  }
  if (mode === "managed") {
    if (hasPersonalSignal && !hasManagedSignal) return false;
    return hasManagedSignal || /\bwindows[- ]x64\b/i.test(env);
  }
  return false;
}

function coverageProblem(id, status, mode, evidence) {
  const env = String(evidence?.environment ?? "");
  if (status === "replaced") {
    return /\bwindows[- ]x64\b/i.test(env) ? null : "missing windows-x64 environment";
  }
  const { hasPersonalSignal, hasManagedSignal } = modeSignals(evidence);
  if (mode === "managed" && hasPersonalSignal && !hasManagedSignal) return "does not cover managed";
  if (mode === "personal" && hasManagedSignal && !hasPersonalSignal) return "does not cover personal";
  if (mode === "managed" && hostTrayBrowserIdSet.has(id)) {
    return /\bwindows[- ]x64\b/i.test(env) ? null : "missing windows-x64 environment";
  }
  const required = mode === "managed" ? ["chrome", "msedge", "opera"] : ["chrome", "opera"];
  const missing = required.filter(browser => !hasBrowser(evidence, browser));
  return missing.length ? `missing browser coverage (${missing.join(", ")})` : null;
}

function validateEvidence(entry, field) {
  if (entry[field] === undefined) return;
  if (evidenceProblem(entry[field])) {
    throw new Error(`Invalid ${field} record for ${entry.id}.`);
  }
}

function idSetBlockers(rows, expected, section) {
  const expectedSet = new Set(expected);
  const counts = new Map();
  for (const row of rows) {
    if (typeof row?.id !== "string") continue;
    counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  }
  const blockers = [];
  for (const id of expected) {
    const count = counts.get(id) ?? 0;
    if (count === 0) blockers.push(`${section}/${id} (missing id)`);
    else if (count > 1) blockers.push(`${section}/${id} (duplicate id)`);
  }
  for (const id of [...counts.keys()].sort()) {
    if (!expectedSet.has(id)) blockers.push(`${section}/${id} (unexpected id)`);
  }
  return blockers;
}

export function readInventory() {
  const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
  if (inventory.format !== 1 || !Array.isArray(inventory.browser) || inventory.browser.length !== 66 ||
    !Array.isArray(inventory.release) || inventory.release.length !== 18) {
    throw new Error("The capability inventory is incomplete.");
  }
  const seen = new Set();
  for (const entry of [...inventory.browser, ...inventory.release]) {
    if (!/^[a-z][a-z0-9_.]+$/.test(entry.id) || seen.has(entry.id) || !entry.operation ||
      /[|\r\n]/.test(entry.operation)) throw new Error("Invalid capability inventory entry.");
    seen.add(entry.id);
  }
  const pinned = [
    ...idSetBlockers(inventory.browser, EXPECTED_BROWSER_IDS, "browser"),
    ...idSetBlockers(inventory.release, EXPECTED_RELEASE_IDS, "release"),
  ];
  if (pinned.length) {
    throw new Error(`The capability inventory does not match the pinned ID sets: ${pinned.join(", ")}.`);
  }
  for (const { id, managed, personal } of inventory.browser) {
    if (!states.has(managed) || !states.has(personal)) throw new Error(`Invalid status for ${id}.`);
  }
  for (const entry of inventory.browser) {
    for (const field of ["evidence", "managedEvidence", "personalEvidence"]) validateEvidence(entry, field);
  }
  for (const { id, status } of inventory.release) {
    if (!states.has(status)) throw new Error(`Invalid status for ${id}.`);
  }
  for (const entry of inventory.release) validateEvidence(entry, "evidence");
  return inventory;
}

function render({ browser, release }) {
  return [
    "# Wintether feature inventory", "",
    "Generated from `capabilities.json`. The browser inventory maps 66 capability registrations. `implemented` describes available code. Verification is tracked separately.",
    "", "## Browser operations", "",
    "| Capability | Wintether equivalent | Managed | Personal |", "| --- | --- | --- | --- |",
    ...browser.map(({ id, operation, managed, personal }) => `| \`${id}\` | ${operation} | ${managed} | ${personal} |`),
    "", "## Release requirements", "",
    "| Requirement | Coverage | Status |", "| --- | --- | --- |",
    ...release.map(({ id, operation, status }) => `| \`${id}\` | ${operation} | ${status} |`), "",
  ].join("\n");
}

// Shared by the source checker (`--release`) and packaged diagnostics
// (inventoryStatus via verifyAllReport). Never throws for an in-memory
// inventory: structural problems are returned as blockers.
export function releaseBlockers(inventory = readInventory()) {
  const browser = Array.isArray(inventory?.browser) ? inventory.browser : [];
  const release = Array.isArray(inventory?.release) ? inventory.release : [];
  const blockers = [
    ...idSetBlockers(browser, EXPECTED_BROWSER_IDS, "browser"),
    ...idSetBlockers(release, EXPECTED_RELEASE_IDS, "release"),
  ];
  const checkEvidence = (prefix, evidence, extraProblem = null) => {
    if (!evidence) blockers.push(`${prefix} (missing evidence)`);
    else {
      const problem = evidenceProblem(evidence) ?? extraProblem?.(evidence);
      if (problem) blockers.push(`${prefix} (invalid evidence: ${problem})`);
    }
  };
  for (const row of browser) {
    if (!row || typeof row !== "object") continue;
    for (const mode of ["managed", "personal"]) {
      const status = row[mode];
      const key = `${mode}/${row.id}`;
      if (status === "replaced") {
        if (!documentedReplacementSet.has(key)) {
          blockers.push(`${key} (unexpected replaced)`);
          continue;
        }
      } else if (status !== "verified") {
        blockers.push(`${key} (${status})`);
        continue;
      }
      const modeEvidence = row[`${mode}Evidence`];
      if (modeEvidence === undefined && row.evidence !== undefined && status === "verified" && !evidenceCoversMode(row.evidence, mode)) {
        blockers.push(`${key} (evidence does not cover ${mode})`);
        continue;
      }
      checkEvidence(key, modeEvidence ?? row.evidence, ev => coverageProblem(row.id, status, mode, ev));
    }
  }
  for (const entry of release) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.status === "replaced") blockers.push(`${entry.id} (unexpected replaced)`);
    else if (entry.status !== "verified") blockers.push(`${entry.id} (${entry.status})`);
    else checkEvidence(entry.id, entry.evidence);
  }
  return blockers;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const expected = render(readInventory());
  if (process.argv.includes("--write")) writeFileSync(reportPath, expected);
  else if (readFileSync(reportPath, "utf8").replace(/\r\n/g, "\n") !== expected) {
    throw new Error("Run npm run features to update the generated feature report.");
  }
  if (process.argv.includes("--release")) {
    const blockers = releaseBlockers();
    if (blockers.length) {
      console.error(`${blockers.length} coverage checks are open.\n${blockers.join("\n")}`);
      process.exitCode = 1;
    }
  }
}
