import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DOCUMENTED_REPLACEMENTS, EXPECTED_BROWSER_IDS, EXPECTED_RELEASE_IDS,
  HOST_TRAY_BROWSER_IDS, evidenceCoversMode, releaseBlockers,
} from "../scripts/check-features.mjs";
import { LOCAL_TEST } from "../host/setup.js";

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const home = mkdtempSync(join(tmpdir(), "wintether-diagnostics-"));
process.env.WINTETHER_HOME = home;
const {
  EXPECTED_NODE_PIN, diagnosticsReport, doctorComponents, doctorReport,
  nodePinMatches, normalizeNodePin, resolveNodePin,
} = await import("../host/diagnostics.js");

const REQUIRED_TOOLS = ["browser_page_data", "browser_evaluate", "browser_pdf", "browser_new_tab",
  "browser_close_tab", "browser_key", "browser_console", "browser_network", "browser_response",
  "browser_emulate", "browser_emulate_reset", "browser_install_userscript", "browser_remove_userscript"];
const fakeDriver = join(root, "package.json");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test.after(() => rmSync(home, { recursive: true, force: true }));

test("Packaged verification reports the same release blockers as the source checker", async () => {
  const { verifyAllReport } = await import("../host/diagnostics.js");
  const report = await verifyAllReport({ tools: new Set() });
  const inventory = report.components.find(entry => entry.name === "release-inventory");
  const blockers = releaseBlockers();
  assert.deepEqual(inventory.detail, { total: 150, open: blockers.length, blockers });
  assert.equal(inventory.status, blockers.length ? "error" : "ok");
});

function validEvidence(overrides = {}) {
  return {
    test: "test/diagnostics.test.mjs: example",
    environment: "windows-x64, chrome, msedge, opera",
    verifiedAt: "2026-12-15",
    build: pkg.version,
    artifact: "dist/example-artifact.json",
    ...overrides,
  };
}

function validInventory() {
  return {
    browser: EXPECTED_BROWSER_IDS.map(id => ({
      id, operation: "example operation", managed: "verified", personal: "verified",
      managedEvidence: validEvidence({
        test: "scripts/check-windows.mjs: example",
        environment: "windows-x64, chrome, msedge, opera",
      }),
      personalEvidence: validEvidence({
        test: "scripts/check-personal.mjs: example",
        environment: "windows-x64, chrome, opera",
      }),
    })),
    release: EXPECTED_RELEASE_IDS.map(id => ({
      id, operation: "example requirement", status: "verified", evidence: validEvidence(),
    })),
  };
}

test("Pinned ID sets are sorted, unique and match the shipped inventory IDs", () => {
  assert.equal(EXPECTED_BROWSER_IDS.length, 66);
  assert.equal(EXPECTED_RELEASE_IDS.length, 18);
  assert.equal(new Set(EXPECTED_BROWSER_IDS).size, 66);
  assert.equal(new Set(EXPECTED_RELEASE_IDS).size, 18);
  assert.deepEqual([...EXPECTED_BROWSER_IDS], [...EXPECTED_BROWSER_IDS].sort());
  assert.deepEqual([...EXPECTED_RELEASE_IDS], [...EXPECTED_RELEASE_IDS].sort());
  const shipped = JSON.parse(readFileSync(join(root, "capabilities.json"), "utf8"));
  assert.deepEqual([...EXPECTED_BROWSER_IDS].sort(), shipped.browser.map(row => row.id).sort());
  assert.deepEqual([...EXPECTED_RELEASE_IDS].sort(), shipped.release.map(row => row.id).sort());
});

test("Complete valid in-memory fixture has no release blockers", () => {
  assert.deepEqual(releaseBlockers(validInventory()), []);
  const legacy = validInventory();
  for (const row of legacy.browser) {
    delete row.managedEvidence;
    delete row.personalEvidence;
    row.evidence = validEvidence({
      test: "scripts/check-windows.mjs + scripts/check-personal.mjs",
      environment: "windows-x64, chrome, msedge, opera",
    });
  }
  assert.deepEqual(releaseBlockers(legacy), [], "legacy shared evidence covering both modes closes both modes");
});

test("Pinned DOCUMENTED_REPLACEMENTS and HOST_TRAY_BROWSER_IDS match the release policy", () => {
  assert.deepEqual([...DOCUMENTED_REPLACEMENTS], [
    "managed/request_bypass",
    "managed/load_tools",
    "personal/load_tools",
    "managed/call_tool",
    "personal/call_tool",
  ]);
  assert.deepEqual([...HOST_TRAY_BROWSER_IDS], [
    "get_requests",
    "resolve_request",
    "wait_for_user",
    "load_tools",
    "call_tool",
  ]);
  const inventory = validInventory();
  for (const [id, modes] of [
    ["request_bypass", ["managed"]],
    ["load_tools", ["managed", "personal"]],
    ["call_tool", ["managed", "personal"]],
  ]) {
    const row = inventory.browser.find(entry => entry.id === id);
    for (const mode of modes) {
      row[mode] = "replaced";
      delete row[`${mode}Evidence`];
    }
    row.evidence = validEvidence({ environment: "windows-x64" });
  }
  assert.deepEqual(releaseBlockers(inventory), []);
});

test("Swapped-mode evidence does not satisfy the opposite mode", () => {
  const managedOnly = validInventory();
  const click = managedOnly.browser.find(entry => entry.id === "click");
  delete click.managedEvidence;
  delete click.personalEvidence;
  click.evidence = validEvidence({
    test: "scripts/check-windows.mjs + scripts/check-managed-resilience.mjs",
    environment: "windows-x64 headless Chrome/Opera/Edge temporary+dedicated",
  });
  assert.equal(evidenceCoversMode(click.evidence, "managed"), true);
  assert.equal(evidenceCoversMode(click.evidence, "personal"), false);
  assert.deepEqual(releaseBlockers(managedOnly), ["personal/click (evidence does not cover personal)"]);

  const personalOnlyDom = validInventory();
  const hover = personalOnlyDom.browser.find(entry => entry.id === "hover");
  delete hover.managedEvidence;
  delete hover.personalEvidence;
  hover.evidence = validEvidence({
    test: "scripts/check-personal.mjs, hover",
    environment: "Windows x64, signed-in Chrome and Opera, approved localhost fixture",
  });
  assert.equal(evidenceCoversMode(hover.evidence, "personal"), true);
  assert.equal(evidenceCoversMode(hover.evidence, "managed"), false);
  assert.deepEqual(releaseBlockers(personalOnlyDom), ["managed/hover (evidence does not cover managed)"]);

  const personalOnlyHost = validInventory();
  const getRequests = personalOnlyHost.browser.find(entry => entry.id === "get_requests");
  delete getRequests.managedEvidence;
  delete getRequests.personalEvidence;
  getRequests.evidence = validEvidence({
    test: "scripts/check-personal.mjs, change-requests",
    environment: "Windows x64, signed-in Chrome, Edge and Opera, approved localhost fixture",
  });
  assert.equal(evidenceCoversMode(getRequests.evidence, "managed"), false);
  assert.deepEqual(releaseBlockers(personalOnlyHost), ["managed/get_requests (evidence does not cover managed)"]);
});

test("Unexpected replaced rows are rejected in both browser and release sections", () => {
  const inventory = validInventory();
  inventory.browser.find(entry => entry.id === "click").managed = "replaced";
  inventory.browser.find(entry => entry.id === "request_bypass").personal = "replaced";
  inventory.release.find(entry => entry.id === "desktop.accessibility").status = "replaced";
  assert.deepEqual(releaseBlockers(inventory), [
    "managed/click (unexpected replaced)",
    "personal/request_bypass (unexpected replaced)",
    "desktop.accessibility (unexpected replaced)",
  ]);
});

test("Missing per-browser or host-tray environment coverage is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.find(entry => entry.id === "click").managedEvidence.environment = "windows-x64, chrome, opera";
  inventory.browser.find(entry => entry.id === "hover").personalEvidence.environment = "windows-x64, chrome";
  inventory.browser.find(entry => entry.id === "wait_for_user").personalEvidence.environment = "windows-x64, chrome";
  inventory.browser.find(entry => entry.id === "get_requests").managedEvidence.environment = "linux-x64";
  assert.deepEqual(releaseBlockers(inventory), [
    "managed/click (invalid evidence: missing browser coverage (msedge))",
    "managed/get_requests (invalid evidence: missing windows-x64 environment)",
    "personal/hover (invalid evidence: missing browser coverage (opera))",
    "personal/wait_for_user (invalid evidence: missing browser coverage (opera))",
  ]);
});

test("Browser evidence for one mode does not close a check for the other mode", () => {
  const inventory = validInventory();
  const row = inventory.browser.find(entry => entry.id === "click");
  delete row.personalEvidence;
  assert.deepEqual(releaseBlockers(inventory), ["personal/click (missing evidence)"]);
});

test("Deleted ID is a blocker and does not throw", () => {
  const inventory = validInventory();
  inventory.browser = inventory.browser.filter(row => row.id !== "click");
  assert.deepEqual(releaseBlockers(inventory), ["browser/click (missing id)"]);
});

test("Substituted ID reports both the missing and unexpected IDs", () => {
  const inventory = validInventory();
  inventory.release.find(row => row.id === "desktop.accessibility").id = "desktop.unknown";
  assert.deepEqual(releaseBlockers(inventory), [
    "release/desktop.accessibility (missing id)",
    "release/desktop.unknown (unexpected id)",
  ]);
});

test("Extra ID is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.push({
    id: "extra_op", operation: "example operation", managed: "verified", personal: "verified",
    managedEvidence: validEvidence(), personalEvidence: validEvidence(),
  });
  assert.deepEqual(releaseBlockers(inventory), ["browser/extra_op (unexpected id)"]);
});

test("Duplicate ID is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.push({ ...inventory.browser.find(row => row.id === "click") });
  assert.deepEqual(releaseBlockers(inventory), ["browser/click (duplicate id)"]);
});

test("Invalid verifiedAt date is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.find(row => row.id === "click").managedEvidence.verifiedAt = "2026-13-40";
  assert.deepEqual(releaseBlockers(inventory), ["managed/click (invalid evidence: invalid verifiedAt)"]);
});

test("Mismatched build is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.find(row => row.id === "click").personalEvidence.build = "0.0.0";
  assert.deepEqual(releaseBlockers(inventory), ["personal/click (invalid evidence: build mismatch)"]);
});

test("Missing environment is a blocker", () => {
  const inventory = validInventory();
  inventory.release.find(row => row.id === "runtime.recovery").evidence.environment = "";
  assert.deepEqual(releaseBlockers(inventory), ["runtime.recovery (invalid evidence: missing environment)"]);
});

test("Failed-assertion outcome is a blocker", () => {
  const inventory = validInventory();
  inventory.browser.find(row => row.id === "click").managedEvidence.outcome = "failed";
  assert.deepEqual(releaseBlockers(inventory), ["managed/click (invalid evidence: failed outcome)"]);
});

test("Mandatory skip outcome is a blocker", () => {
  const inventory = validInventory();
  inventory.release.find(row => row.id === "runtime.recovery").evidence.result = "skipped";
  assert.deepEqual(releaseBlockers(inventory), ["runtime.recovery (invalid evidence: failed outcome)"]);
});

test("Optional digest and manifestSha256 validate sha256 hex without requiring repo dist paths on disk", () => {
  const validHex = "a".repeat(64);
  const valid = validInventory();
  const click = valid.browser.find(row => row.id === "click");
  click.managedEvidence.artifact = "dist/nonexistent-installed-bundle/release-manifest.sig.json";
  click.managedEvidence.digest = validHex;
  click.personalEvidence.manifestSha256 = validHex;
  assert.deepEqual(releaseBlockers(valid), []);

  const invalid = validInventory();
  invalid.browser.find(row => row.id === "click").managedEvidence.digest = "ABCD";
  invalid.release.find(row => row.id === "distribution.install").evidence.manifestSha256 = "z".repeat(64);
  assert.deepEqual(releaseBlockers(invalid), [
    "managed/click (invalid evidence: invalid digest)",
    "distribution.install (invalid evidence: invalid manifestSha256)",
  ]);
});

test("Node pin resolves from .node-version first, then package.json engines", () => {
  assert.equal(normalizeNodePin("26.3.0"), "v26.3.0");
  assert.equal(normalizeNodePin("v26.3.0"), "v26.3.0");
  assert.equal(normalizeNodePin("^26.3.0"), "v26.3.0");
  assert.equal(normalizeNodePin(undefined), null);
  assert.equal(normalizeNodePin("not-a-version"), null);
  assert.equal(resolveNodePin({ nodeVersion: "26.3.0", enginesNode: "^24.0.0" }), "v26.3.0",
    ".node-version wins over engines");
  assert.equal(resolveNodePin({ enginesNode: "^26.3.0" }), "v26.3.0");
  assert.equal(resolveNodePin({}), null);
  assert.equal(nodePinMatches("v26.3.0", "v26.3.0"), true);
  assert.equal(nodePinMatches("v24.0.0", "v26.3.0"), false);
  assert.equal(nodePinMatches("v26.3.0", null), false);
  const filePin = normalizeNodePin(readFileSync(join(root, ".node-version"), "utf8"));
  assert.equal(EXPECTED_NODE_PIN, filePin ?? normalizeNodePin(pkg.engines?.node));
});

test("doctor components report the pin source and fake engine state without a live engine", async () => {
  const components = await doctorComponents({ driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS) });
  const names = components.map(c => c.name);
  assert.deepEqual(names.filter(name => ["node", "platform", "home", "settings", "engine", "tray", "browsers"].includes(name)),
    ["node", "platform", "home", "settings", "engine", "tray", "browsers"]);
  const node = components.find(c => c.name === "node");
  assert.equal(node.status, nodePinMatches(process.version, EXPECTED_NODE_PIN) ? "ok" : "warn");
  assert.match(node.detail, new RegExp(EXPECTED_NODE_PIN.replace(".", "\\.")));
  assert.equal(components.find(c => c.name === "engine").status, "ok");

  const stale = await doctorComponents({ driverPathValue: fakeDriver, tools: new Set() });
  const engine = stale.find(c => c.name === "engine");
  assert.equal(engine.status, "warn");
  assert.match(engine.detail, /predates required tools/);

  const missing = await doctorComponents({ driverPathValue: join(home, "no-engine.exe"), tools: new Set(REQUIRED_TOOLS) });
  assert.equal(missing.find(c => c.name === "engine").status, "error");
});

test("doctorReport JSON shape carries ids, summary counts and version", async () => {
  const report = await doctorReport({
    driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
    permissions: { structuredContent: { ok: true } }, personal: false, browser: undefined,
  });
  assert.equal(typeof report.reportId, "string");
  assert.ok(!Number.isNaN(Date.parse(report.generatedAt)));
  assert.equal(report.version, pkg.version);
  assert.equal(report.driverTools, REQUIRED_TOOLS.length);
  assert.deepEqual(report.permissions, { ok: true });
  assert.equal(report.summary.errors, report.components.filter(c => c.status === "error").length);
  assert.equal(report.summary.warnings, report.components.filter(c => c.status === "warn").length);
  assert.ok(report.components.every(c => typeof c.name === "string" && typeof c.status === "string" && "detail" in c));
});

test("diagnosticsReport redacts settings detail and firstRun paths/snippets", async () => {
  const userHome = mkdtempSync(join(tmpdir(), "wintether-diag-redact-"));
  try {
    mkdirSync(join(userHome, ".cursor"), { recursive: true });
    writeFileSync(join(userHome, ".cursor", "mcp.json"), "{ not valid json");
    writeFileSync(join(home, "settings.json"), JSON.stringify({
      approvalMode: "approve",
      appPolicies: { "secret-app": "blocked" },
      personalBrowser: true,
    }));
    const report = await diagnosticsReport({
      driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
      permissions: { structuredContent: { ok: true } },
      home: userHome,
    });
    const settings = report.components.find(c => c.name === "settings");
    assert.deepEqual(Object.keys(settings.detail), ["approvalMode"]);
    assert.equal(settings.detail.approvalMode, "approve");
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("secret-app"), false);
    assert.equal(serialized.includes(userHome), false, "local home path is redacted");
    assert.equal(serialized.includes("mcp.json"), false, "client config file path is redacted");
    assert.equal("where" in (report.firstRun.clients[0] ?? {}), false);
    assert.equal("snippet" in (report.firstRun.clients[0] ?? {}), false);
    assert.equal("why" in (report.firstRun.clients[0] ?? {}), false);
    assert.equal("snippet" in report.firstRun.nextAction, false);
    assert.equal(report.firstRun.healthy, false);
    assert.equal(report.firstRun.engineAvailable, true);
    assert.equal(report.firstRun.restartNeeded, false);
    assert.equal(report.firstRun.nextAction.kind, "register-client");
    assert.equal(report.firstRun.nextAction.client, "cursor");
    assert.deepEqual(report.firstRun.localTest, LOCAL_TEST);
    assert.equal(report.environment.node, process.version);
    assert.equal(typeof report.storage.homeBytesSampled, "number");
    assert.equal(typeof report.storage.sessionFiles, "number");
  } finally {
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("doctorReport and diagnosticsReport wire firstRun, stable launcher resolution, engineAvailable, connected and needsPersonal", async () => {
  const userHome = mkdtempSync(join(tmpdir(), "wintether-diag-firstrun-"));
  const localAppData = mkdtempSync(join(tmpdir(), "wintether-diag-localappdata-"));
  const prevLocalAppData = process.env.LOCALAPPDATA;
  try {
    const installRoot = join(localAppData, "Wintether");
    mkdirSync(installRoot, { recursive: true });
    const stableNode = join(installRoot, "wintether-node.exe");
    const stableCli = join(installRoot, "launcher.mjs");
    writeFileSync(stableNode, "");
    writeFileSync(stableCli, "");
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    writeFileSync(join(userHome, ".codex", "config.toml"),
      `[mcp_servers.wintether]\ncommand = ${JSON.stringify(stableNode)}\nargs = [${JSON.stringify(stableCli)}]\n`);

    process.env.LOCALAPPDATA = localAppData;
    const healthy = await doctorReport({
      driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
      permissions: { structuredContent: { ok: true } },
      connected: true, needsPersonal: false, home: userHome,
    });
    assert.equal(healthy.firstRun.healthy, true);
    assert.equal(healthy.firstRun.codexStatus, "ok");
    assert.equal(healthy.firstRun.engineAvailable, true);
    assert.equal(healthy.firstRun.nextAction.kind, "ready");
    assert.deepEqual(healthy.firstRun.localTest, LOCAL_TEST);

    const needsPersonal = await diagnosticsReport({
      driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
      permissions: { structuredContent: { ok: true } },
      connected: true, needsPersonal: true, home: userHome,
    });
    assert.equal(needsPersonal.firstRun.healthy, true);
    assert.equal(needsPersonal.firstRun.codexStatus, "ok");
    assert.equal(needsPersonal.firstRun.nextAction.kind, "personal-access");
    assert.deepEqual(needsPersonal.firstRun.localTest, LOCAL_TEST);

    const disconnected = await diagnosticsReport({
      driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
      permissions: { structuredContent: { ok: true } },
      connected: false, home: userHome,
    });
    assert.equal(disconnected.firstRun.healthy, false);
    assert.equal(disconnected.firstRun.nextAction.kind, "reconnect-client");

    const staleEngine = await doctorReport({
      driverPathValue: fakeDriver, tools: new Set(),
      permissions: { structuredContent: { ok: true } },
      connected: true, home: userHome,
    });
    assert.equal(staleEngine.firstRun.engineAvailable, false);
    assert.equal(staleEngine.firstRun.healthy, false);
    assert.equal(staleEngine.firstRun.nextAction.kind, "engine-unavailable");

    // Fallback launcher when stable launcher files are absent in LOCALAPPDATA.
    rmSync(stableNode, { force: true });
    const fallback = await doctorReport({
      driverPathValue: fakeDriver, tools: new Set(REQUIRED_TOOLS),
      permissions: { structuredContent: { ok: true } },
      home: userHome,
    });
    assert.equal(fallback.firstRun.codexStatus, "missing");
    assert.equal(fallback.firstRun.nextAction.kind, "register-client");
    assert.equal(fallback.firstRun.nextAction.client, "codex");
  } finally {
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    rmSync(userHome, { recursive: true, force: true });
    rmSync(localAppData, { recursive: true, force: true });
  }
});
