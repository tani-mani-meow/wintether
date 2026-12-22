import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME } from "./config.js";
import { approvalMode } from "./approval.js";
import { browserPreferences } from "./browser-policy.js";
import { firstRunState, LOCAL_TEST } from "./setup.js";
import { verifyBundleManifest } from "../scripts/bundle-manifest.mjs";
import { readInventory, releaseBlockers } from "../scripts/check-features.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { version } = pkg;

// Single source for the Node pin: .node-version wins; package.json engines is
// the fallback for bundle layouts that do not ship .node-version.
export function normalizeNodePin(value) {
  const match = String(value ?? "").match(/(\d+\.\d+\.\d+)/);
  return match ? `v${match[1]}` : null;
}

export function resolveNodePin({ enginesNode, nodeVersion } = {}) {
  return normalizeNodePin(nodeVersion) ?? normalizeNodePin(enginesNode);
}

export function nodePinMatches(current, pin) {
  return Boolean(pin) && current === pin;
}

function readNodeVersionFile() {
  try { return readFileSync(join(root, ".node-version"), "utf8"); } catch { return null; }
}

export const EXPECTED_NODE_PIN = resolveNodePin({ enginesNode: pkg.engines?.node, nodeVersion: readNodeVersionFile() });

const REQUIRED_TOOLS = ["browser_page_data", "browser_evaluate", "browser_pdf", "browser_new_tab",
  "browser_close_tab", "browser_key", "browser_console", "browser_network", "browser_response",
  "browser_emulate", "browser_emulate_reset", "browser_install_userscript", "browser_remove_userscript"];

const BROWSER_CANDIDATES = {
  chrome: [
    [process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"],
    [process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"],
    [process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"],
  ],
  edge: [
    [process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe"],
    [process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe"],
    [process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe"],
  ],
  opera: [
    [process.env.LOCALAPPDATA, "Programs", "Opera", "opera.exe"],
    [process.env.ProgramFiles, "Opera", "opera.exe"],
    [process.env["ProgramFiles(x86)"], "Opera", "opera.exe"],
  ],
};

function component(name, status, detail) {
  return { name, status, detail };
}

function settingsStatus() {
  const file = join(HOME, "settings.json");
  if (!existsSync(file)) return component("settings", "warn", "no settings file; defaults apply (Approve for me)");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const prefs = browserPreferences();
    return component("settings", "ok", {
      approvalMode: approvalMode(),
      appPolicies: parsed?.appPolicies && typeof parsed.appPolicies === "object" ? Object.keys(parsed.appPolicies).length : 0,
      sitePolicies: Object.keys(prefs.sitePolicies).length,
      blockedSites: prefs.blockedSites.length,
      personalBrowser: parsed?.personalBrowser === true,
    });
  } catch {
    return component("settings", "warn", "settings file unreadable; failing closed to Ask for approval");
  }
}

function homeStatus() {
  try {
    accessSync(HOME, constants.W_OK);
    return component("home", "ok", { exists: true, writable: true });
  } catch {
    if (!existsSync(HOME)) {
      try {
        accessSync(dirname(HOME), constants.W_OK);
        return component("home", "warn", { exists: false, writable: true, note: "created on first run" });
      } catch {}
    }
    return component("home", "error", { exists: existsSync(HOME), writable: false });
  }
}

function dirSizeCapped(dir, budget = { files: 2000, bytes: 0 }) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return budget.bytes; }
  for (const entry of entries) {
    if (budget.files-- <= 0) break;
    const path = join(dir, entry.name);
    try {
      if (entry.isDirectory()) dirSizeCapped(path, budget);
      else if (entry.isFile()) budget.bytes += statSync(path).size;
    } catch {}
  }
  return budget.bytes;
}

function browserPresence() {
  const found = {};
  for (const [browser, locations] of Object.entries(BROWSER_CANDIDATES)) {
    found[browser] = locations.filter(([base]) => base).map(parts => join(...parts)).find(path => existsSync(path)) ?? null;
  }
  return found;
}

export async function doctorComponents({ driverPathValue, tools }) {
  const components = [
    component("node", nodePinMatches(process.version, EXPECTED_NODE_PIN) ? "ok" : "warn",
      EXPECTED_NODE_PIN
        ? `${process.version}${nodePinMatches(process.version, EXPECTED_NODE_PIN) ? "" : ` (bundle pins ${EXPECTED_NODE_PIN})`}`
        : `${process.version} (no Node pin found in .node-version or package.json engines)`),
    component("platform", process.platform === "win32" && process.arch === "x64" ? "ok" : "error",
      `${process.platform}-${process.arch}`),
    homeStatus(),
    settingsStatus(),
  ];
  if (!driverPathValue || !existsSync(driverPathValue)) {
    components.push(component("engine", "error", "native engine executable not found"));
  } else {
    const missing = REQUIRED_TOOLS.filter(name => tools && !tools.has(name));
    components.push(missing.length
      ? component("engine", "warn", `engine predates required tools: ${missing.join(", ")}`)
      : component("engine", "ok", `${tools?.size ?? "?"} tools`));
  }
  const tray = join(root, "runtime", "Wintether.exe");
  components.push(existsSync(tray)
    ? component("tray", "ok", "control center present")
    : component("tray", "warn", "no bundled tray (dev layout)"));
  const browsers = browserPresence();
  components.push(component("browsers", Object.values(browsers).every(Boolean) ? "ok" : "warn",
    Object.fromEntries(Object.entries(browsers).map(([name, path]) => [name, path ? "found" : "missing"]))));
  return components;
}

async function bundleStatus() {
  const manifest = join(root, "release-manifest.json");
  if (!existsSync(manifest)) return component("bundle", "warn", "not running from a packaged bundle layout");
  try {
    await verifyBundleManifest(root, version);
    return component("bundle", "ok", `manifest verified for ${version}`);
  } catch (error) {
    return component("bundle", "error", `manifest verification failed: ${error.message}`);
  }
}

function inventoryStatus() {
  try {
    const inventory = readInventory();
    const blockers = releaseBlockers(inventory);
    const total = inventory.browser.length * 2 + inventory.release.length;
    return component("release-inventory", blockers.length ? "error" : "ok", {
      total, open: blockers.length, blockers,
    });
  } catch (error) {
    return component("release-inventory", "error", error.message);
  }
}

function summarize(components) {
  return {
    errors: components.filter(c => c.status === "error").length,
    warnings: components.filter(c => c.status === "warn").length,
  };
}

function resolveLauncher() {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const installRoot = join(localAppData, "Wintether");
    const stableNode = join(installRoot, "wintether-node.exe");
    const stableCli = join(installRoot, "launcher.mjs");
    if (existsSync(stableNode) && existsSync(stableCli)) {
      return { node: stableNode, cli: stableCli };
    }
  }
  return { node: process.execPath, cli: join(root, "host", "wintether.js") };
}

function isEngineAvailable(driverPathValue, tools) {
  if (!driverPathValue || !existsSync(driverPathValue)) return false;
  if (tools && REQUIRED_TOOLS.some(name => !tools.has(name))) return false;
  return true;
}

function redactFirstRun(firstRun) {
  const redactClient = (row) => (row ? { id: row.id, name: row.name, status: row.status } : null);
  return {
    healthy: Boolean(firstRun?.healthy),
    clients: Array.isArray(firstRun?.clients) ? firstRun.clients.map(redactClient) : [],
    codex: redactClient(firstRun?.codex),
    codexStatus: firstRun?.codexStatus ?? null,
    engineAvailable: Boolean(firstRun?.engineAvailable),
    restartNeeded: Boolean(firstRun?.restartNeeded),
    nextAction: {
      kind: firstRun?.nextAction?.kind ?? "unknown",
      ...(firstRun?.nextAction?.client ? { client: firstRun.nextAction.client } : {}),
    },
    localTest: firstRun?.localTest ?? LOCAL_TEST,
  };
}

export async function doctorReport({ driverPathValue, tools, permissions, personal, browser, connected, needsPersonal = false, home } = {}) {
  const components = await doctorComponents({ driverPathValue, tools });
  const { node, cli } = resolveLauncher();
  const engineAvailable = isEngineAvailable(driverPathValue, tools);
  const firstRun = firstRunState({
    ...(home !== undefined ? { home } : {}),
    node,
    cli,
    components,
    connected,
    needsPersonal,
    engineAvailable,
  });
  return {
    reportId: randomUUID(), generatedAt: new Date().toISOString(), version,
    driver: driverPathValue, driverTools: tools?.size, personal,
    permissions: permissions?.structuredContent ?? permissions?.content, browser,
    components, summary: summarize(components),
    firstRun,
  };
}

export async function diagnosticsReport({ driverPathValue, tools, permissions, connected, needsPersonal = false, home } = {}) {
  const report = await doctorReport({
    driverPathValue, tools, permissions, personal: undefined, browser: undefined,
    connected, needsPersonal, home,
  });
  const sessionsDir = join(HOME, "sessions");
  return {
    reportId: report.reportId, generatedAt: report.generatedAt, version,
    environment: { platform: process.platform, arch: process.arch, node: process.version, homeDir: homedir() ? "configured" : "unset" },
    components: report.components.map(({ name, status, detail }) =>
      ({ name, status, detail: name === "settings" ? { approvalMode: detail?.approvalMode ?? "unknown" } : detail })),
    summary: report.summary,
    firstRun: redactFirstRun(report.firstRun),
    storage: {
      homeBytesSampled: dirSizeCapped(HOME),
      sessionFiles: existsSync(sessionsDir) ? readdirSync(sessionsDir).length : 0,
    },
    permissions: permissions?.structuredContent ?? null,
  };
}

export async function verifyAllReport({ driverPathValue, tools, permissions, personal }) {
  const components = [
    ...(await doctorComponents({ driverPathValue, tools })),
    await bundleStatus(),
    inventoryStatus(),
  ];
  return {
    reportId: randomUUID(), generatedAt: new Date().toISOString(), version,
    driver: driverPathValue, driverTools: tools?.size, personal,
    permissions: permissions?.structuredContent ?? permissions?.content,
    components, summary: summarize(components),
  };
}
