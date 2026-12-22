#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configureStableCodex, firstRunState, setupAgents, snippets } from "./setup.js";
import { migrateAgentRegistrations } from "./wintether-migrate.js";
import { controlSession, preferences } from "./control.js";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const cli = fileURLToPath(import.meta.url);
const [command = "mcp", ...options] = process.argv.slice(2);

async function main() {
  if (command === "first-run") {
    if (options.length > 1 || (options.length === 1 && options[0] !== "--json")) {
      throw new Error("Supported first-run option: --json.");
    }
    const installRoot = join(process.env.LOCALAPPDATA ?? homedir(), "Wintether");
    const stableNode = join(installRoot, "wintether-node.exe");
    const stableLauncher = join(installRoot, "launcher.mjs");
    const useStable = existsSync(stableNode) && existsSync(stableLauncher);
    const node = useStable ? stableNode : process.execPath;
    const cliPath = useStable ? stableLauncher : cli;
    const { driverPath } = await import("./wintether-driver.js");
    let engineAvailable = false;
    try {
      const driver = driverPath();
      engineAvailable = Boolean(driver && existsSync(driver));
    } catch { engineAvailable = false; }
    const state = firstRunState({ node, cli: cliPath, engineAvailable });
    console.log(JSON.stringify({ ...state, node, cli: cliPath, engineAvailable }, null, 2));
    return;
  }
  if (command === "library-preview" || command === "library-import") {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 2_500_000) throw new Error("Library bundle is too large.");
    }
    const parsed = JSON.parse(input);
    const { browserLibrary } = await import("./browser-library.js");
    if (command === "library-preview") {
      const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "bundle" in parsed
        ? parsed : { bundle: parsed };
      console.log(JSON.stringify(await browserLibrary("library_import_preview", payload), null, 2));
    } else {
      const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "bundle" in parsed
        ? {
            bundle: parsed.bundle,
            ...(parsed.expected_preview_hash !== undefined
              ? { expected_preview_hash: parsed.expected_preview_hash }
              : parsed.expectedPreviewHash !== undefined
                ? { expected_preview_hash: parsed.expectedPreviewHash }
                : {}),
          }
        : { bundle: parsed };
      console.log(JSON.stringify(await browserLibrary("library_import", payload), null, 2));
    }
    return;
  }
  if (command === "workflow-update") {
    const { dispatchFlow } = await import("./wintether-flows.js");
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 500_000) throw new Error("The workflow is too large to edit.");
    }
    await dispatchFlow("update_flow", JSON.parse(input));
    console.log("Workflow saved.");
    return;
  }
  if (command === "verify" && options.length === 1 && options[0] === "--personal") {
    const { verifyPersonal } = await import("../scripts/verify-personal.mjs");
    const results = await verifyPersonal();
    console.log(JSON.stringify(results, null, 2));
    if (results.some(result => result.status !== "VERIFIED")) process.exitCode = 1;
    return;
  }
  if (command === "secret") {
    const { secretCommand } = await import("./browser-secrets.js");
    console.log(JSON.stringify(await secretCommand(options), null, 2));
    return;
  }
  if (command === "watches") {
    const { pollWatches } = await import("./browser-watcher.js");
    const [only] = options;
    if (only && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(only)) throw new Error("Pass a saved watcher ID.");
    console.log(JSON.stringify(await pollWatches({ only })));
    return;
  }
  if (command === "--version") {
    console.log(version);
    return;
  }
  if (command === "--help" || command === "help") {
    console.log("wintether [mcp [--allow-personal] | setup [--print] | first-run --json | doctor [--json] [--browser] | diagnostics [--json] | verify --all | verify --personal | status | settings | secret | library-preview | library-import | update <bundle> | uninstall | --version]");
    return;
  }
  if (command === "uninstall") {
    if (options[0] !== "--prepare") throw new Error("Run wintether.cmd uninstall to remove the installation.");
    const expected = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Wintether", version);
    const actual = resolve(dirname(cli), "..");
    if (!expected || !existsSync(expected) || lstatSync(expected).isSymbolicLink() ||
      realpathSync(expected).toLowerCase() !== actual.toLowerCase()) {
      throw new Error("Run uninstall from the installed Wintether version.");
    }
    const clients = setupAgents({ cli, write: false, only: "codex" }).filter(row => row.status === "ok");
    const backups = migrateAgentRegistrations(clients, { names: ["wintether"] });
    console.log(JSON.stringify({ backups, userSettings: join(homedir(), ".wintether") }, null, 2));
    return;
  }
  if (command === "update") {
    if (options.length !== 1) throw new Error("Pass the directory of the new local Windows bundle.");
    const bundle = resolve(options[0]);
    const candidate = JSON.parse(readFileSync(join(bundle, "package.json"), "utf8"));
    const versionNumber = value => /^\d+\.\d+\.\d+$/.test(value) ? value.split(".").map(Number) : [];
    const current = versionNumber(version), next = versionNumber(candidate.version);
    const majorChange = next.findIndex((part, index) => part !== current[index]);
    if (candidate.name !== "wintether" || majorChange < 0 || next[majorChange] < current[majorChange]) {
      throw new Error("Choose a newer Wintether bundle.");
    }
    const child = spawn(join(bundle, "runtime", "node.exe"), [join(bundle, "scripts", "install-wintether.mjs"), "--preserve-clients"],
      { cwd: dirname(cli), stdio: "inherit", windowsHide: true });
    process.exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", code => resolve(code ?? 1));
    });
    return;
  }
  if (command === "settings" || command === "tray") {
    const app = fileURLToPath(new URL("../runtime/Wintether.exe", import.meta.url));
    const child = spawn(app, command === "settings" ? ["--settings"] : [], { detached: true, stdio: "ignore", windowsHide: true });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    return;
  }
  if (command === "setup") {
    const root = join(process.env.LOCALAPPDATA ?? homedir(), "Wintether");
    const stableNode = join(root, "wintether-node.exe");
    const stableLauncher = join(root, "launcher.mjs");
    if (options.length === 1 && options[0] === "--print") {
      console.log(snippets(stableNode, stableLauncher, "wintether").codex);
      return;
    }
    if (options.length) throw new Error("Supported setup option: --print.");
    if (!existsSync(stableNode) || !existsSync(stableLauncher)) {
      throw new Error("Install the Windows bundle before setting up the Codex launcher.");
    }
    const active = readFileSync(join(root, "active-version"), "utf8").trim();
    if (!/^\d+\.\d+\.\d+$/.test(active)) throw new Error("Invalid installed version.");
    const installedSkill = join(root, active, "skills", "wintether");
    if (!existsSync(join(installedSkill, "SKILL.md"))) throw new Error("The installed Wintether skill is missing.");
    const result = configureStableCodex(root, installedSkill);
    console.log(JSON.stringify(result, null, 2));
    if ([...result.clients, ...result.skills].some(row => row.status === "manual")) process.exitCode = 1;
    return;
  }
  if (command === "doctor" || command === "status" || command === "diagnostics" || command === "verify") {
    const personal = options.includes("--allow-personal") || (process.env.WINTETHER_ALLOW_PERSONAL
      ? process.env.WINTETHER_ALLOW_PERSONAL === "1" : preferences().personalBrowser);
    const { Driver, driverPath } = await import("./wintether-driver.js");
    const driver = new Driver({ personal });
    try {
      const tools = await driver.ready();
      const permissions = await driver.call("check_permissions", {});
      let browser;
      if (options.includes("--browser")) {
        const session = "wintether-doctor";
        try {
          const prepared = await driver.call("browser_prepare", { session, allow_launch: true, profile: { mode: "isolated_new" } });
          if (prepared.isError || !prepared.structuredContent?.prepared_pid) {
            throw new Error("Could not start an isolated Chromium session.");
          }
          const windows = await driver.call("list_windows", { pid: prepared.structuredContent.prepared_pid });
          const window = windows.structuredContent?.windows?.[0];
          if (!window) throw new Error("The isolated browser has no accessible window.");
          const state = await driver.call("get_browser_state", { pid: window.pid, window_id: window.window_id, session });
          if (state.isError || !state.structuredContent?.tabs?.length) throw new Error("Could not bind the isolated browser tab.");
          browser = { app: window.app_name, tabs: state.structuredContent.tabs.length };
        } finally {
          await driver.call("end_session", { session });
        }
      }
      const { doctorReport, diagnosticsReport, verifyAllReport } = await import("./diagnostics.js");
      const shared = { driverPathValue: driverPath(), tools, permissions, personal, browser };
      const report = command === "diagnostics" ? await diagnosticsReport(shared)
        : command === "verify" ? await verifyAllReport(shared)
        : await doctorReport(shared);
      console.log(JSON.stringify(report, null, 2));
      if (permissions.isError || report.summary.errors) process.exitCode = 1;
    } finally {
      await driver.close();
    }
    return;
  }
  if (command !== "mcp" && command !== "--allow-personal") throw new Error(`Unknown command: ${command}`);
  const personal = options.includes("--allow-personal") || (process.env.WINTETHER_ALLOW_PERSONAL
    ? process.env.WINTETHER_ALLOW_PERSONAL === "1" : preferences().personalBrowser);
  const { Driver } = await import("./wintether-driver.js");
  const driver = new Driver({ personal });
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const server = new McpServer({ name: "wintether", version }, {
    instructions: "Prefer Wintether for Windows GUI and browser tasks. Use find, observe, then run for known actions. Use current refs and capture only when visual detail matters. Discover additional arguments with tools.",
  });
  process.env.WINTETHER_HOME ??= join(homedir(), ".wintether");
  const { registerWintether } = await import("./wintether-tools.js");
  const control = controlSession(driver, () => {
    process.stdin.pause();
    return server.close();
  });
  const closeBrowsers = registerWintether(server, driver, control);
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const transport = new StdioServerTransport();
  server.server.onclose = () => {
    control.close();
    void Promise.allSettled([driver.close(), closeBrowsers()]);
  };
  await server.connect(transport);
  process.stdin.once("end", () => { void server.close(); });
}

try {
  await main();
} catch (error) {
  console.error(`Wintether: ${error.message}`);
  process.exitCode = 1;
}
