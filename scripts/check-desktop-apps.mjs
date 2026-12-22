// Phase 5 representative-app desktop evidence.
//
// For each representative Windows app category (File Explorer, Notepad,
// Settings, Calculator, an Electron app, an Office app) this probes
// availability by executable path only, then — when available and safely
// isolable — launches a disposable instance through the host `launch_app`
// capability (mirroring test/wintether.test.mjs patterns: temp
// WINTETHER_HOME, settings approvalMode "full", auto-approving tray pipe),
// observes the new window through the host, optionally performs one
// harmless interaction (Notepad set / Calculator click), and cleans up
// ONLY the window/process this run created.
//
// Safety rules (violations are reported, never worked around):
//  - Never kill or close a window that existed before this run's launch.
//  - A pid is taskkilled only when it was not present before launch AND
//    its process name matches the app's own executable. Shared hosts
//    (explorer.exe shell, ApplicationFrameHost for UWP) are never killed;
//    for those, only our new window_id gets WM_CLOSE.
//  - Single-instance apps that are already running (Settings, Notepad,
//    Calculator, Word/Excel, Discord/Spotify) are SKIPped instead of
//    navigating or closing the user's window. VS Code is exempt because
//    it is launched with a throwaway --user-data-dir.
//  - Apps not found on disk are UNAVAILABLE with the checked paths as
//    evidence; they never count as pass.
//
// Usage:
//   node scripts/check-desktop-apps.mjs [--only <substring>] [--probe-only]
//   $env:WINTETHER_DRIVER = "<bundle>\runtime\wintether-engine.exe"  # recommended: test the bundle engine, not a stale sibling build
// Exit code: 1 if any attempted app FAILs, else 0 (SKIP/UNAVAILABLE do not fail).
// Every host call is time-boxed in this script; a hung call aborts that app.
//
// Section 4 (WINTETHER-1.0) additions:
//  - Records the actual display topology (monitors, coordinates, system
//    DPI/scale) and the foreground window before/after each interaction.
//    Only the scale actually present is evidence; other scales stay pending.
//  - 4A: controls are resolved by unique match on a fresh tree; ambiguity
//    fails with a clear-selection message BEFORE any input is sent.
//  - 4E: the Notepad fixture records named controls with parameterized
//    input, pauses/resumes, saves the routine, restarts the run-owned
//    Notepad instance, and replays the routine on the fresh window.
//  - 4B: focus before/after each run-owned interaction is recorded so
//    foreground fallback and restoration can be judged from the output.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createPipeServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { driverPath } from "../host/wintether-driver.js";

const execAsync = promisify(execFile);
const cli = fileURLToPath(new URL("../host/wintether.js", import.meta.url));
const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]?.toLowerCase() : null;
const probeOnly = args.includes("--probe-only");
const displayInputOnly = args.includes("--display-input-only");

const LOCAL = process.env.LOCALAPPDATA ?? "";
const APPDATA = process.env.APPDATA ?? "";
const PF = process.env.ProgramFiles ?? "C:\\Program Files";
const PF86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
const WINDIR = process.env.WINDIR ?? "C:\\Windows";
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

function candidate(name, paths, launch, extra = {}) {
  return { name, paths, launch, safeKillNames: [], skipIfRunning: true, interaction: "observe", ...extra };
}

const CATEGORIES = [
  {
    id: "explorer", label: "File Explorer",
    makeCtx: root => ({ folder: join(root, "work", `explorer-${uniq}`), folderName: `explorer-${uniq}` }),
    candidates: ctx => [candidate("Explorer", [`${WINDIR}\\explorer.exe`],
      () => ({ path: `${WINDIR}\\explorer.exe`, additional_arguments: [ctx.folder] }),
      { skipIfRunning: false, killOwnPidAfterClose: true, matchTitle: new RegExp(ctx.folderName, "i"), appPattern: /explorer/i })],
  },
  {
    id: "notepad", label: "Notepad",
    makeCtx: root => {
      const fileName = `notepad-${uniq}.txt`;
      return { file: join(root, "work", fileName), fileName };
    },
    candidates: ctx => [candidate("Notepad",
      [`${WINDIR}\\System32\\notepad.exe`, `${WINDIR}\\notepad.exe`],
      () => ({ path: `${WINDIR}\\System32\\notepad.exe`, additional_arguments: [ctx.file] }),
      { safeKillNames: ["notepad"], matchTitle: new RegExp(ctx.fileName.replace(".", "\\."), "i"),
        appPattern: /notepad/i, interaction: "notepad-set" })],
  },
  {
    id: "settings", label: "Settings",
    makeCtx: () => ({}),
    candidates: () => [candidate("Settings",
      [`${WINDIR}\\ImmersiveControlPanel\\SystemSettings.exe`],
      () => ({ name: "Settings" }),
      { matchTitle: /settings/i, appPattern: /settings|systemsettings/i })],
  },
  {
    id: "calculator", label: "Calculator",
    makeCtx: () => ({}),
    candidates: () => [candidate("Calculator", [`${WINDIR}\\System32\\calc.exe`],
      () => ({ path: `${WINDIR}\\System32\\calc.exe` }),
      { matchTitle: /calculator/i, appPattern: /calculator/i, interaction: "calculator-click" })],
  },
  {
    id: "electron", label: "Electron app",
    makeCtx: root => ({
      folder: join(root, "work", `vscode-${uniq}`), folderName: `vscode-${uniq}`,
      profile: join(root, "work", `vscode-profile-${uniq}`),
    }),
    candidates: ctx => [
      candidate("VS Code",
        [`${LOCAL}\\Programs\\Microsoft VS Code\\Code.exe`, `${PF}\\Microsoft VS Code\\Code.exe`, `${PF86}\\Microsoft VS Code\\Code.exe`],
        () => ({ path: `${LOCAL}\\Programs\\Microsoft VS Code\\Code.exe`,
          additional_arguments: ["--user-data-dir", ctx.profile, "--new-window", ctx.folder] }),
        { skipIfRunning: false, safeKillNames: ["code"], matchTitle: new RegExp(ctx.folderName, "i"),
          appPattern: /visual studio code|^code$/i }),
      candidate("Discord", [`${LOCAL}\\Discord\\Discord.exe`],
        () => ({ path: `${LOCAL}\\Discord\\Discord.exe` }),
        { safeKillNames: ["discord"], matchTitle: /discord/i, appPattern: /discord/i }),
      candidate("Spotify",
        [`${APPDATA}\\Spotify\\Spotify.exe`, `${LOCAL}\\Microsoft\\WindowsApps\\Spotify.exe`],
        () => ({ path: `${LOCAL}\\Microsoft\\WindowsApps\\Spotify.exe` }),
        { safeKillNames: ["spotify"], matchTitle: /spotify/i, appPattern: /spotify/i }),
    ],
  },
  {
    id: "office", label: "Office app",
    makeCtx: () => ({}),
    candidates: () => [
      candidate("Word",
        [`${PF}\\Microsoft Office\\root\\Office16\\WINWORD.EXE`, `${PF86}\\Microsoft Office\\root\\Office16\\WINWORD.EXE`],
        () => ({ path: `${PF}\\Microsoft Office\\root\\Office16\\WINWORD.EXE`, additional_arguments: ["/n"] }),
        { safeKillNames: ["winword"], matchTitle: /word|document/i, appPattern: /word|winword/i }),
      candidate("Excel",
        [`${PF}\\Microsoft Office\\root\\Office16\\EXCEL.EXE`, `${PF86}\\Microsoft Office\\root\\Office16\\EXCEL.EXE`],
        () => ({ path: `${PF}\\Microsoft Office\\root\\Office16\\EXCEL.EXE` }),
        { safeKillNames: ["excel"], matchTitle: /excel|book/i, appPattern: /excel/i }),
    ],
  },
];

const results = [];
const notes = [];
const note = text => { notes.push(text); console.log(`  note: ${text}`); };

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

const home = await mkdtemp(join(tmpdir(), "wintether-desktop-"));
await mkdir(join(home, "work"), { recursive: true });
await writeFile(join(home, "settings.json"), JSON.stringify({ approvalMode: "full" }));
console.log(`WINTETHER_HOME (temp): ${home}`);
console.log(`engine (driverPath): ${driverPath() ?? "(none found — set WINTETHER_DRIVER)"}`);

// The isolated approval pipe makes the harness respond deterministically.
const pipeHash = createHash("sha256").update(home.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
const approvals = [];
let allowApproval = true;
const pipe = createPipeServer(socket => {
  const lines = createInterface({ input: socket });
  lines.on("error", () => {});
  lines.on("line", line => {
    try {
      const message = JSON.parse(line);
      if (message.type !== "approval") return;
      approvals.push({ title: message.title, allow: allowApproval });
      socket.write(JSON.stringify({ id: message.id, allow: allowApproval }) + "\n");
    } catch { /* ignore malformed pipe traffic */ }
  });
});
pipe.listen("\\\\.\\pipe\\Wintether-" + pipeHash);
await withTimeout(new Promise(resolve => pipe.on("listening", resolve)), 5000, "approval pipe listen")
  .catch(error => note(`approval pipe unavailable: ${error.message}`));

const client = new Client({ name: "wintether-desktop-check", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath, args: [cli], stderr: "inherit",
  env: { ...process.env, WINTETHER_HOME: home, WINTETHER_ALLOW_PERSONAL: "0" },
});

async function callHost(name, callArgs, ms = 20000) {
  const result = await withTimeout(
    client.callTool({ name, arguments: callArgs }, undefined, { timeout: ms + 5000 }), ms, `${name} ${JSON.stringify(callArgs).slice(0, 120)}`);
  const body = (result.content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");
  return { isError: !!result.isError, body };
}

async function findWindows(ms = 15000) {
  const { isError, body } = await callHost("find", { kind: "windows", limit: 100 }, ms);
  if (isError) throw new Error(`find windows failed: ${body.slice(0, 300)}`);
  return JSON.parse(body).windows ?? [];
}

const keyOf = w => `${w.pid}:${w.window_id}`;

async function pollForWindow(beforeKeys, candidateDef, launchedWindows, deadlineMs = 15000) {
  const until = Date.now() + deadlineMs;
  let lastSeen = [];
  while (Date.now() < until) {
    let windows = [];
    try { windows = await findWindows(10000); } catch { windows = []; }
    lastSeen = windows;
    const launchedKeys = new Set((launchedWindows ?? []).map(w => `${w.pid}:${w.window_id}`));
    const fresh = windows.filter(w => !beforeKeys.has(keyOf(w)));
    const strong = fresh.find(w => launchedKeys.has(keyOf(w)))
      ?? (candidateDef.matchTitle ? fresh.find(w => candidateDef.matchTitle.test(w.title ?? "")) : undefined);
    if (strong) return { window: strong, seen: lastSeen };
    const medium = fresh.find(w => candidateDef.appPattern?.test(w.app ?? ""));
    if (medium) return { window: medium, seen: lastSeen };
    await delay(500);
  }
  return { window: null, seen: lastSeen };
}

async function processName(pid) {
  try {
    const { stdout } = await execAsync("tasklist.exe",
      ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeout: 8000, windowsHide: true });
    const first = stdout.split(/\r?\n/, 1)[0]?.match(/"([^"]+)"/)?.[1] ?? "";
    return first.replace(/\.exe$/i, "").toLowerCase();
  } catch { return ""; }
}

async function closeWindowHwnd(hwnd) {
  const script = "Add-Type -Namespace W -Name U -MemberDefinition "
    + "'[DllImport(\"user32.dll\")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; "
    + `[W.U]::PostMessage([IntPtr]${Number(hwnd)}, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { stdio: "ignore", windowsHide: true });
  await withTimeout(new Promise(resolve => child.on("exit", resolve)), 10000, "WM_CLOSE powershell")
    .catch(() => { try { child.kill(); } catch { /* already gone */ } });
}

async function waitWindowGone(pid, windowId, ms = 6000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const windows = await findWindows(8000);
      if (!windows.some(w => w.pid === pid && w.window_id === windowId)) return true;
    } catch { /* keep polling */ }
    await delay(500);
  }
  return false;
}

async function taskkillPid(pid) {
  // taskkill exits non-zero when some child already exited, while still
  // printing SUCCESS lines; the caller verifies by window/process state.
  try {
    const { stdout } = await execAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"],
      { timeout: 10000, windowsHide: true });
    return stdout.trim().split(/\r?\n/).slice(0, 2).join(" ");
  } catch (error) {
    return String(error.stdout ?? error.message).trim().split(/\r?\n/).slice(0, 2).join(" ");
  }
}

async function cleanupWindow(win, beforePids, candidateDef) {
  if (!win) return { ok: true, detail: "nothing to clean" };
  const steps = [];
  const proc = await processName(win.pid);
  const killable = !beforePids.has(win.pid) && candidateDef.safeKillNames.includes(proc);
  if (killable) {
    const out = await taskkillPid(win.pid);
    steps.push(`taskkill own pid ${win.pid} (${proc}): ${out.slice(0, 160)}`);
    if (await waitWindowGone(win.pid, win.window_id)) return { ok: true, detail: steps.join("; ") };
    steps.push("window still present after taskkill");
  } else {
    steps.push(`pid ${win.pid} (${proc || "unknown"}) not safely killable (pre-existing=${beforePids.has(win.pid)}, safeKillNames=${candidateDef.safeKillNames.join(",") || "none"}); WM_CLOSE window_id ${win.window_id} only`);
  }
  if (Number.isInteger(win.window_id) && win.window_id > 0) {
    await closeWindowHwnd(win.window_id).catch(error => steps.push(`WM_CLOSE error: ${error.message}`));
    if (await waitWindowGone(win.pid, win.window_id)) {
      // Explorer's launch_app spawns a separate windowless explorer.exe
      // that outlives its folder window; only when that pid was created
      // by this run (never the pre-existing shell pid) may it be killed.
      if (candidateDef.killOwnPidAfterClose && !beforePids.has(win.pid)) {
        const out = await taskkillPid(win.pid);
        steps.push(`window closed; taskkill launched windowless pid ${win.pid}: ${out.slice(0, 160)}`);
      }
      return { ok: true, detail: steps.join("; ") };
    }
    steps.push("window still present after WM_CLOSE");
  }
  return { ok: false, detail: steps.join("; ") };
}

function snapshotOf(body) {
  return body.match(/Refs:\s*(s[0-9a-f]{8})/i)?.[1] ?? null;
}

// 4A: resolve a control by unique match only. Ambiguity is a hard stop with
// a clear-selection message, raised before any input is sent.
function uniqueRow(body, pattern, what) {
  const matches = [];
  for (const line of body.split("\n")) {
    const row = line.match(/\[(\d+)\]/)?.[1];
    if (row && pattern.test(line)) matches.push({ row, line });
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous ${what}: ${matches.length} matches (${matches.map(m => `[${m.row}] ${m.line.slice(0, 80)}`).join("; ")}). Clear the selection or narrow the query before any input is sent.`);
  }
  return matches[0] ?? null;
}

function rowFor(body, pattern) {
  return uniqueRow(body, pattern, "control");
}

// Read-only display topology + foreground snapshot (never sends input).
async function powershellLines(script, ms = 10000) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  await withTimeout(new Promise(resolve => child.on("exit", resolve)), ms, "powershell info")
    .catch(() => { try { child.kill(); } catch { /* already gone */ } });
  return out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

// CharSet.Unicode (not System.Text.Unicode): the latter fails Add-Type
// compilation, every call then fails, and the sampler silently reports pid0.
const FG_SCRIPT = "Add-Type -Namespace W -Name FgInfo -MemberDefinition "
  + "'[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); "
  + "[DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid); "
  + "[DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder t, int c);'; "
  + "$fg=[W.FgInfo]::GetForegroundWindow(); $fgPid=0; [void][W.FgInfo]::GetWindowThreadProcessId($fg,[ref]$fgPid); "
  + "$sb=New-Object System.Text.StringBuilder 260; [void][W.FgInfo]::GetWindowText($fg,$sb,260); "
  + "\"FG|$fgPid|$($sb.ToString())\"; \"HWND|$($fg.ToInt64())\"";

async function foregroundLabel() {
  const lines = await powershellLines(FG_SCRIPT);
  const fg = lines.find(line => line.startsWith("FG|"));
  if (!fg) return "?";
  const [, pid, ...title] = fg.split("|");
  return `pid${pid} ${JSON.stringify(title.join("|").slice(0, 60))}`;
}

async function foregroundHandle() {
  return Number((await powershellLines(FG_SCRIPT)).find(line => line.startsWith("HWND|"))?.slice(5));
}

let displayCache = null;
// Per-monitor topology. The probe process must opt into per-monitor DPI
// awareness first: an unaware PowerShell reports virtualized bounds and a
// bogus system DPI (observed 0), which would misstate the tested scale.
const DISPLAY_SCRIPT = "Add-Type -Namespace W -Name DpiInfo2 -MemberDefinition '"
  + "[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); "
  + "[DllImport(\"user32.dll\")] public static extern uint GetDpiForSystem(); "
  + "[DllImport(\"shcore.dll\")] public static extern int GetDpiForMonitor(IntPtr h, int type, out uint dx, out uint dy); "
  + "[DllImport(\"user32.dll\")] public static extern IntPtr MonitorFromPoint(POINT p, uint flags); "
  + "[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }'; "
  + "[void][W.DpiInfo2]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)); "
  + "\"DPI|$([W.DpiInfo2]::GetDpiForSystem())\"; "
  + "Add-Type -AssemblyName System.Windows.Forms; "
  + "foreach($s in [System.Windows.Forms.Screen]::AllScreens){ "
  + "$pt=New-Object W.DpiInfo2+POINT; $pt.X=$s.Bounds.X+[int]($s.Bounds.Width/2); $pt.Y=$s.Bounds.Y+[int]($s.Bounds.Height/2); "
  + "$h=[W.DpiInfo2]::MonitorFromPoint($pt,2); $dx=[uint32]0; $dy=[uint32]0; "
  + "[void][W.DpiInfo2]::GetDpiForMonitor($h,0,[ref]$dx,[ref]$dy); "
  + "\"MON|$($s.Primary)|$($s.Bounds.X)|$($s.Bounds.Y)|$($s.Bounds.Width)x$($s.Bounds.Height)|$dx\" }";

async function displayInfo() {
  if (displayCache) return displayCache;
  const lines = await powershellLines(DISPLAY_SCRIPT);
  const dpi = Number(lines.find(line => line.startsWith("DPI|"))?.slice(4));
  const pct = value => Number.isFinite(value) && value > 0 ? Math.round(value / 96 * 100) : null;
  const monitors = [];
  const areas = [];
  const scales = [];
  for (const line of lines.filter(line => line.startsWith("MON|"))) {
    const [, primary, x, y, size, monDpiRaw] = line.split("|");
    const monDpi = Number(monDpiRaw);
    const monScale = pct(monDpi);
    if (monScale) scales.push(monScale);
    monitors.push(`${primary === "True" ? "primary " : ""}${size}@${x},${y}${monScale ? `@${monScale}%` : ""}`);
    const [width, height] = size.split("x").map(Number);
    if (monScale && width >= 800 && height >= 600) areas.push({ x: Number(x), y: Number(y), width, height, scale: monScale });
  }
  displayCache = {
    dpi: Number.isFinite(dpi) && dpi > 0 ? dpi : "?",
    scale: pct(dpi) ?? "?",
    scales: [...new Set(scales)],
    monitors,
    areas,
    label: `systemScale=${pct(dpi) ?? "?"}% (${Number.isFinite(dpi) && dpi > 0 ? dpi : "?"} DPI) monitors=${monitors.length} [${monitors.join("; ") || "none reported"}]`,
  };
  return displayCache;
}

function truncateLines(body, count = 4) {
  return body.split("\n").slice(0, count).map(line => line.slice(0, 220)).join(" | ");
}

async function observe(target, ms = 20000) {
  return callHost("observe", { target }, ms);
}

async function verifyDisplayInput(win) {
  const { areas } = await displayInfo();
  assert.ok(areas.length, "at least one display must be available for live input");
  const cases = areas.map(area => ({ ...area, frameX: area.x + 40, description: `${area.scale}% on ${area.x},${area.y}` }));
  const primary = areas.find(area => area.x === 0 && area.y === 0);
  if (primary && !cases.some(area => area.frameX < 0)) {
    cases.push({ ...primary, frameX: -40, description: `${primary.scale}% with the window at x=-40` });
  }
  for (const [index, area] of cases.entries()) {
    const position = await callHost("call", { name: "set_window_frame", target: win.target, args: {
      x: area.frameX, y: area.y + 50, width: 700, height: 500,
    } });
    assert.equal(position.isError, false, position.body);
    const before = await foregroundHandle();
    assert.ok(before && before !== win.window_id, "fixture must begin behind another window");
    const tree = await observe(win.target);
    const row = uniqueRow(tree.body, /Document "Text editor"/i, "Notepad editor");
    assert.ok(row && snapshotOf(tree.body), tree.body);
    const value = `background-${index}-${area.scale}-${uniq}`;
    const result = await callHost("act", { target: win.target, action: "set", ref: `${snapshotOf(tree.body)}:${row.row}`,
      args: { label: "Text editor", value, delivery_mode: "background" } });
    assert.equal(result.isError, false, result.body);
    assert.ok((await observe(win.target)).body.includes(value), "the background write must reach the intended editor");
    assert.equal(await foregroundHandle(), before, "background input changed the foreground");
    const send = delivery_mode => callHost("act", { target: win.target, action: "key", args: {
      key: "end", modifiers: ["ctrl"], delivery_mode,
    } });
    const refused = await send("background");
    assert.equal(refused.isError, true, "the unsupported background modifier chord should be refused");
    assert.match(refused.body, /background|no background route/i);
    const forwarded = await send("foreground");
    assert.equal(forwarded.isError, false, forwarded.body);
    assert.equal(await foregroundHandle(), before, "foreground input did not restore the previous window");
  }
  return cases.map(area => area.description).join(", ");
}

async function verifyNotepadPolicies(win, marker) {
  const settings = join(home, "settings.json");
  const app = win.app.toLowerCase().replace(/\.exe$/, "");
  const setPolicy = (approvalMode, policy) => writeFile(settings,
    JSON.stringify({ approvalMode, appPolicies: { [app]: policy } }));
  const writeProbe = () => callHost("act", {
    target: win.target, action: "type", args: { text: " unexpected policy write" },
  });
  const refused = (result, expected) => {
    assert.equal(result.isError, true, result.body);
    assert.match(result.body, expected);
  };
  try {
    allowApproval = false;
    for (const approvalMode of ["ask", "approve", "full"]) {
      await setPolicy(approvalMode, "blocked");
      refused(await observe(win.target), /blocked/i);
      refused(await writeProbe(), /blocked/i);
      await setPolicy(approvalMode, "read-only");
      const readOnly = await observe(win.target);
      assert.equal(readOnly.isError, false, readOnly.body);
      assert.ok(readOnly.body.includes(marker));
      refused(await writeProbe(), /read.only/i);
      refused(await callHost("call", { name: "clipboard_read", args: {} }), /cannot be isolated/i);
      await setPolicy(approvalMode, "ask");
      const before = approvals.length;
      refused(await writeProbe(), /denied|unavailable/i);
      assert.equal(approvals.length, before + 1, approvalMode);
    }
  } finally {
    allowApproval = true;
    await writeFile(settings, JSON.stringify({ approvalMode: "full" }));
  }
  const snapshot = await observe(win.target);
  assert.equal(snapshot.isError, false, snapshot.body);
  assert.ok(snapshot.body.includes(marker));
  assert.ok(!snapshot.body.includes("unexpected policy write"));
}

async function verifyMixedWorkflow(win) {
  const expected = `workflow-${uniq}`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<title>Mixed workflow fixture</title><table><tr><td>${expected}</td></tr></table>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  let session;
  try {
    const created = await callHost("call", { name: "browser_session", args: {
      mode: "temporary", engine: "managed", browser: "chrome", headless: true,
    } }, 30_000);
    assert.equal(created.isError, false, created.body);
    const browser = JSON.parse(created.body);
    session = browser.session;
    const tab = browser.tabs[0].target;
    const navigation = await callHost("act", { target: tab, action: "navigate", args: { url: origin } });
    assert.equal(navigation.isError, false, navigation.body);
    const work = {
      name: "Copy fixture table to Notepad",
      targets: {
        source: { kind: "origin", origin, target: tab },
        editor: { kind: "app", app: win.app, target: win.target },
      },
      steps: [
        { action: "extract_table", target: "source", id: "table" },
        { action: "set", target: "editor", locator: { label: "Text editor", role: "Document" }, value: "{{steps.table.tsv}}" },
        { action: "wait", target: "editor", text: expected },
      ],
    };
    const result = await callHost("call", { name: "mixed_workflow_run", args: work });
    assert.equal(result.isError, false, result.body);
    const parsed = JSON.parse(result.body);
    assert.equal(parsed.completed, 3);
    assert.equal(parsed.checkpoint.nextStep, null);
    const after = await observe(win.target);
    assert.ok(after.body.includes(expected), "the fixture table must be present in the Notepad editor");
    const checkpoint = await callHost("call", { name: "mixed_workflow_run", args: {
      ...work, checkpoint_id: parsed.checkpoint.checkpointId,
    } });
    assert.equal(checkpoint.isError, false, checkpoint.body);
    assert.equal(JSON.parse(checkpoint.body).completed, 3, "completed workflows must not replay writes");
  } finally {
    if (session) await callHost("call", { name: "end_session", target: session, args: {} }).catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function exerciseCategory(category) {
  const ctx = category.makeCtx(home);
  if (category.id === "notepad") {
    await mkdir(join(home, "work"), { recursive: true });
    await writeFile(ctx.file, "wintether phase5 notepad seed\n");
  }
  if (category.id === "explorer" || category.id === "electron") {
    await mkdir(ctx.folder, { recursive: true });
  }
  const candidates = category.candidates(ctx);
  const probes = candidates.map(cand => {
    const found = cand.paths.filter(p => existsSync(p));
    return { cand, found, checked: cand.paths };
  });
  const probeEvidence = probes.map(p =>
    `${p.cand.name}: ${p.found.length ? `found ${p.found.join(", ")}` : `not found (checked ${p.checked.join(", ")})`}`).join("; ");
  console.log(`\n== ${category.label} ==`);
  console.log(`  probe: ${probeEvidence}`);

  const available = probes.filter(p => p.found.length);
  if (!available.length) {
    return { label: category.label, available: false, exercised: false, status: "UNAVAILABLE", detail: probeEvidence };
  }

  const before = await findWindows();
  const beforeKeys = new Set(before.map(keyOf));
  const beforePids = new Set(before.map(w => w.pid));
  const chosen = available.find(p => !p.cand.skipIfRunning
    || !before.some(w => p.cand.appPattern?.test(w.app ?? "") || p.cand.appPattern?.test(w.title ?? "")));
  if (!chosen) {
    const running = available.map(p => p.cand.name).join(", ");
    return { label: category.label, available: true, exercised: false, status: "SKIP",
      detail: `${running} already running; not exercised to avoid touching a pre-existing window. ${probeEvidence}` };
  }
  const cand = chosen.cand;
  if (probeOnly) {
    return { label: category.label, available: true, exercised: false, status: "SKIP",
      detail: `--probe-only; would launch ${cand.name}. ${probeEvidence}` };
  }
  const fgBefore = await foregroundLabel().catch(() => "?");

  let win = null;
  let interactions = [];
  try {
    const launchArgs = cand.launch(ctx);
    console.log(`  launching ${cand.name}: call launch_app ${JSON.stringify(launchArgs).slice(0, 300)}`);
    const launched = await callHost("call", { name: "launch_app", args: launchArgs }, 25000);
    if (launched.isError) throw new Error(`launch_app failed: ${launched.body.slice(0, 400)}`);
    let launchedWindows = [];
    try {
      const parsed = JSON.parse(launched.body);
      const list = parsed.windows ?? (parsed.pid && parsed.window_id ? [parsed] : []);
      launchedWindows = (Array.isArray(list) ? list : []).filter(w => w && (w.pid ?? w.window_id));
    } catch { /* body may be plain text; poll below */ }
    const polled = await pollForWindow(beforeKeys, cand, launchedWindows);
    win = polled.window;
    if (!win && launchedWindows.length) {
      // launch_app named a window our find poll has not surfaced yet.
      const named = launchedWindows[0];
      const byKey = polled.seen.find(w => w.pid === named.pid && (!named.window_id || w.window_id === named.window_id));
      win = byKey ?? null;
    }
    if (!win) {
      const seen = polled.seen.slice(0, 8).map(w => `${w.app}/${w.pid}:${w.window_id}/${JSON.stringify(w.title)}`).join(", ");
      throw new Error(`launch_app returned without a discoverable new window within 15s. launch body: ${launched.body.slice(0, 300)} | windows seen: ${seen}`);
    }
    console.log(`  new window: app=${win.app} pid=${win.pid} window_id=${win.window_id} title=${JSON.stringify(win.title)} target=${win.target}`);

    let first = await observe(win.target);
    if (first.isError) throw new Error(`observe failed: ${first.body.slice(0, 500)}`);
    if (!/Refs:/.test(first.body)) throw new Error(`observe returned no Refs: ${first.body.slice(0, 500)}`);
    // Electron/Chromium renderers publish their UIA tree asynchronously; a
    // near-empty first tree right after launch is a settle artifact, not
    // evidence. Re-observe briefly and keep the richest tree.
    for (let attempt = 0; first.body.length < 1000 && attempt < 3; attempt++) {
      await delay(2000);
      const again = await observe(win.target);
      console.log(`  settle re-observe ${attempt + 1}: ${again.isError ? `failed ${again.body.slice(0, 200)}` : `${again.body.length} chars`}`);
      if (!again.isError && again.body.length > first.body.length) first = again;
    }
    console.log(`  observe ok (${first.body.length} chars): ${truncateLines(first.body)}`);
    interactions.push(`observe ok, ${first.body.length} chars, snapshot=${snapshotOf(first.body) ?? "?"}`);

    if (cand.interaction === "notepad-set" && displayInputOnly) {
      interactions.push(`background readback, foreground fallback and focus restoration on ${await verifyDisplayInput(win)}`);
    } else if (cand.interaction === "notepad-set") {
      const snapshot = snapshotOf(first.body);
      const row = snapshot && uniqueRow(first.body, /\b(edit|textbox|document)\b/i, "Notepad editable control");
      const marker = `wintether-phase5-marker-${uniq}`;
      if (row) {
        const ref = `${snapshot}:${row.row}`;
        const label = row.line.match(/"([^"]+)"/)?.[1] ?? "";
        const actArgs = { label, value: marker };
        const act = await callHost("act", { target: win.target, action: "set", ref, args: actArgs });
        interactions.push(`set ref=${ref} (${row.line.slice(0, 160)}) -> ${act.isError ? `FAILED ${act.body.slice(0, 400)}` : "ok"}`);
        if (act.isError) throw new Error(`notepad set interaction failed: ${act.body.slice(0, 500)}`);
        const again = await observe(win.target);
        interactions.push(`re-observe contains marker: ${again.body.includes(marker)}`);
        if (!again.body.includes(marker)) {
          throw new Error(`notepad set reported success but marker not in re-observe: ${truncateLines(again.body)}`);
        }
      } else {
        const act = await callHost("act", { target: win.target, action: "type", args: { text: ` ${marker}` } });
        interactions.push(`type (no editable row parsed) -> ${act.isError ? `FAILED ${act.body.slice(0, 400)}` : "ok"}`);
        if (act.isError) throw new Error(`notepad type interaction failed: ${act.body.slice(0, 500)}`);
        const again = await observe(win.target);
        interactions.push(`re-observe contains marker: ${again.body.includes(marker)}`);
        if (!again.body.includes(marker)) {
          throw new Error(`notepad type reported success but marker not in re-observe: ${truncateLines(again.body)}`);
        }
      }
      // 4E + 4A(restart): record on this run-owned window, pause/resume,
      // save parameterized steps, restart the same disposable file, and
      // replay on the fresh window/tree. Ambiguity aborts before input.
      const recordName = `phase5-record-${uniq}`;
      const recStart = await callHost("call", { name: "desktop_record_start", target: win.target, args: {} });
      if (recStart.isError) throw new Error(`desktop_record_start failed: ${recStart.body.slice(0, 400)}`);
      const recObs = await observe(win.target);
      if (recObs.isError) throw new Error(`recorder observe failed: ${recObs.body.slice(0, 400)}`);
      const recLines = recObs.body.split("\n").filter(line => /\b(edit|textbox|document)\b/i.test(line));
      if (recLines.length !== 1) {
        throw new Error(`Ambiguous recorded editable control: ${recLines.length} candidate rows (${recLines.slice(0, 3).map(l => l.slice(0, 120)).join(" | ")}). Clear the selection or narrow the query before any input is sent.`);
      }
      const recToken = recLines[0].trim().split(/\s+/)[0];
      const recLabel = recLines[0].match(/"([^"]+)"/)?.[1] ?? "";
      const recordedMarker = `wintether-phase5-recorded-${uniq}`;
      const recSet = await callHost("act", { target: win.target, action: "set", ref: recToken, args: { label: recLabel, value: recordedMarker } });
      if (recSet.isError) throw new Error(`recorded set failed: ${recSet.body.slice(0, 400)}`);
      const statusOf = async command => {
        const r = await callHost("call", { name: command, target: win.target, args: {} });
        if (r.isError) throw new Error(`${command} failed: ${r.body.slice(0, 300)}`);
        return JSON.parse(r.body);
      };
      // Recorder command results carry `steps`, not the internal status
      // counter; comparing the wrong field passes vacuously on undefined.
      const stepCount = status => Array.isArray(status?.steps) ? status.steps.length : -1;
      const beforePause = await statusOf("desktop_record_status");
      await statusOf("desktop_record_pause");
      const pausedClick = await callHost("act", { target: win.target, action: "click", ref: recToken, args: { label: recLabel } });
      const duringPause = await statusOf("desktop_record_status");
      interactions.push(`recording pause: steps before=${stepCount(beforePause)} duringPause=${stepCount(duringPause)} paused=${duringPause.paused} clickWhilePaused=${pausedClick.isError ? "failed" : "ok"}`);
      if (stepCount(duringPause) !== stepCount(beforePause)) throw new Error(`recording captured an event while paused (${stepCount(beforePause)} -> ${stepCount(duringPause)})`);
      await statusOf("desktop_record_resume");
      const stopRes = await callHost("call", { name: "desktop_record_stop", target: win.target, args: { save_as: recordName } });
      if (stopRes.isError) throw new Error(`desktop_record_stop failed: ${stopRes.body.slice(0, 400)}`);
      const stopped = JSON.parse(stopRes.body);
      const routineId = stopped.routine?.id;
      const stepsJson = JSON.stringify(stopped.steps ?? []);
      interactions.push(`recorded routine=${recordName} id=${routineId ?? "?"} steps=${stepsJson.slice(0, 300)}`);
      if (!routineId) throw new Error(`recorded routine has no id: ${stopRes.body.slice(0, 300)}`);
      if (!stepsJson.includes('"input-1"')) throw new Error(`recorded steps are not parameterized (no input-1): ${stepsJson.slice(0, 300)}`);
      if (stepsJson.includes(recordedMarker)) throw new Error("recorded steps contain the typed value; parameterization failed");
      const firstWindow = win;
      const firstIdentity = `${win.pid}:${win.window_id}`;
      const restartCleanup = await cleanupWindow(win, beforePids, cand);
      if (!restartCleanup.ok) throw new Error(`restart cleanup failed: ${restartCleanup.detail}`);
      const beforeKeys2 = new Set((await findWindows()).map(keyOf));
      const relaunched = await callHost("call", { name: "launch_app", args: cand.launch(ctx) }, 25000);
      if (relaunched.isError) throw new Error(`relaunch after restart failed: ${relaunched.body.slice(0, 400)}`);
      let relaunchedWindows = [];
      try {
        const parsedLaunch = JSON.parse(relaunched.body);
        const list = parsedLaunch.windows ?? (parsedLaunch.pid && parsedLaunch.window_id ? [parsedLaunch] : []);
        relaunchedWindows = (Array.isArray(list) ? list : []).filter(w => w && (w.pid ?? w.window_id));
      } catch { /* poll below */ }
      const polled2 = await pollForWindow(beforeKeys2, cand, relaunchedWindows);
      win = polled2.window;
      if (!win) throw new Error("restarted Notepad window not discoverable within 15s");
      assert.notEqual(`${win.pid}:${win.window_id}`, firstIdentity, "restart must discover a different window identity");
      const stale = await observe(firstWindow.target);
      assert.equal(stale.isError, true, "the pre-restart window handle must be refused");
      interactions.push(`restart: first=${firstIdentity} restarted=${win.pid}:${win.window_id} title=${JSON.stringify(win.title)}`);
      const fresh = await observe(win.target);
      if (fresh.isError || !/Refs:/.test(fresh.body)) throw new Error(`fresh observe after restart failed: ${fresh.body.slice(0, 400)}`);
      const replayMarker = `wintether-phase5-replay-${uniq}`;
      const replay = await callHost("call", { name: "desktop_routine_run", target: win.target,
        args: { id: routineId, inputs: { "input-1": replayMarker } } });
      if (replay.isError) throw new Error(`desktop_routine_run after restart failed: ${replay.body.slice(0, 500)}`);
      interactions.push(`replay after restart: ${replay.body.slice(0, 200)}`);
      const afterReplay = await observe(win.target);
      interactions.push(`replay marker present=${afterReplay.body.includes(replayMarker)} recorded marker present=${afterReplay.body.includes(recordedMarker)}`);
      if (!afterReplay.body.includes(replayMarker)) throw new Error(`replay marker not in fresh tree: ${truncateLines(afterReplay.body)}`);
      await verifyNotepadPolicies(win, replayMarker);
      interactions.push("per-app blocked, read-only and ask exercised in all three modes; denied writes left the document unchanged");
      await verifyMixedWorkflow(win);
      interactions.push("managed browser table transferred to live Notepad with confirmed checkpoint and no completed-step replay");
      interactions.push(`background readback, foreground fallback and focus restoration on ${await verifyDisplayInput(win)}`);
    } else if (cand.interaction === "calculator-click") {
      const snapshot = snapshotOf(first.body);
      const oneMatches = [];
      if (snapshot) {
        for (const line of first.body.split("\n")) {
          const r = line.match(/\[(\d+)\]/)?.[1];
          if (r && /button/i.test(line) && /\bOne\b|"1"|\b1\b/.test(line)) oneMatches.push({ row: r, line });
        }
      }
      if (oneMatches.length > 1) {
        throw new Error(`Ambiguous Calculator One button: ${oneMatches.length} matches (${oneMatches.map(m => `[${m.row}] ${m.line.slice(0, 80)}`).join("; ")}). Clear the selection or narrow the query before any input is sent.`);
      }
      const parsed = oneMatches[0];
      if (!parsed) throw new Error(`No unique One button on Calculator: ${truncateLines(first.body, 6)}`);
      const ref = `${snapshot}:${parsed.row}`;
      const act = await callHost("act", { target: win.target, action: "click", ref, args: { label: "One" } });
      if (act.isError) throw new Error(`calculator click interaction failed: ${act.body.slice(0, 500)}`);
      const again = await callHost("observe", { target: win.target, query: "Display", limit: 50 });
      const display = again.body.split("\n").find(line => /Display (?:is )?1\b|value="1"/i.test(line));
      if (again.isError || !display) throw new Error(`Calculator did not confirm value 1: ${truncateLines(again.body, 8)}`);
      interactions.push(`click One ref=${ref}; verified ${display.trim().slice(0, 200)}`);
    }
  } catch (error) {
    const cleanup = win ? await cleanupWindow(win, beforePids, cand) : { ok: true, detail: "no window to clean" };
    console.log(`  cleanup: ${cleanup.detail}`);
    return { label: category.label, available: true, exercised: !!win, status: "FAIL",
      detail: `${cand.name}: ${error.message} | focus before=${fgBefore} | cleanup: ${cleanup.detail} | ${interactions.join("; ")}` };
  }

  const fgAfterAct = await foregroundLabel().catch(() => "?");
  const cleanup = await cleanupWindow(win, beforePids, cand);
  console.log(`  cleanup: ${cleanup.detail}`);
  const fgAfterCleanup = await foregroundLabel().catch(() => "?");
  // Restoration is recorded, not failed on: on a shared desktop the user
  // or a parallel lane may legitimately hold/move foreground after cleanup.
  const focusNote = `focus before=${fgBefore} afterAct=${fgAfterAct} afterCleanup=${fgAfterCleanup} restoredAfterCleanup=${fgAfterCleanup === fgBefore}`;
  if (!cleanup.ok) {
    return { label: category.label, available: true, exercised: true, status: "FAIL",
      detail: `${cand.name}: window left open after cleanup (${cleanup.detail}); pid=${win.pid} window_id=${win.window_id} title=${JSON.stringify(win.title)} | ${focusNote}` };
  }
  return { label: category.label, available: true, exercised: true, status: "PASS",
    detail: `${cand.name}: ${interactions.join("; ")} | ${focusNote} | cleanup: ${cleanup.detail}` };
}

let failures = 0;
let displayLabel = "";
try {
  await withTimeout(client.connect(transport), 30000, "host connect");
  // Record the real display topology once (read-only). Only the scale
  // actually present is evidence; 100/125/150 scales not present on this
  // machine stay pending, as do negative-coordinate/multi-monitor cases
  // when the topology has none.
  const display = await displayInfo().catch(() => null);
  if (display) {
    displayLabel = display.label;
    const tested = [100, 125, 150].filter(s => display.scales.includes(s));
    const pending = [100, 125, 150].filter(s => !display.scales.includes(s));
    console.log(`display: ${display.label} | scaleEvidence=${tested.length ? tested.join("/") : "none of 100/125/150"} scalePending=${pending.join("/")}`);
  }
  const selected = CATEGORIES.filter(c => !only || c.id.includes(only) || c.label.toLowerCase().includes(only));
  if (!selected.length) throw new Error(`--only ${only} matched no category (ids: ${CATEGORIES.map(c => c.id).join(", ")})`);
  for (const category of selected) {
    let row;
    try {
      row = await exerciseCategory(category);
    } catch (error) {
      row = { label: category.label, available: null, exercised: false, status: "FAIL",
        detail: `harness error: ${error.message}` };
    }
    if (displayLabel) row.detail += ` | display ${displayLabel}`;
    results.push(row);
    if (row.status === "FAIL") failures++;
    console.log(`[${row.status}] ${row.label} available=${row.available} exercised=${row.exercised} — ${row.detail}`);
  }
} catch (error) {
  console.log(`[FAIL] harness — ${error.message}`);
  failures++;
} finally {
  await withTimeout(callHost("call", { name: "end_session" }, 10000).catch(() => null), 12000, "end_session")
    .catch(() => {});
  await withTimeout(client.close(), 10000, "client close").catch(() => {});
  pipe.close();
  console.log(`\napproval pipe decisions: ${approvals.length} ${approvals.length ? JSON.stringify(approvals.slice(0, 10)) : ""}`);
  console.log("\n=== SUMMARY ===");
  for (const row of results) {
    console.log(`[${row.status}] ${row.label} available=${row.available} exercised=${row.exercised} — ${row.detail}`);
  }
  const counts = results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }),
    { PASS: 0, FAIL: 0, SKIP: 0, UNAVAILABLE: 0 });
  console.log(`SUMMARY pass=${counts.PASS} fail=${counts.FAIL} skip=${counts.SKIP} unavailable=${counts.UNAVAILABLE} total=${results.length}`);
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(error => {
    console.log(`cleanup of temp WINTETHER_HOME failed (left at ${home}): ${error.message}`);
  });
}
process.exit(failures ? 1 : 0);
