import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";

// --- Pipe framing -------------------------------------------------------
// tray/ActivityPipe.cs speaks newline-delimited JSON over a byte pipe:
// StreamWriter.WriteLineAsync (CRLF on Windows) out, StreamReader.ReadLineAsync
// in, and a line longer than 16384 chars breaks the connection. A socket
// "data" event may carry a partial line or several lines at once, so every
// chunk goes through a bounded StringDecoder-backed framer and complete
// messages are matched to waiters by type/command/target/id where present.
export const MAX_PIPE_LINE_CHARS = 16384;

export class PipeFramingError extends Error {}

export class LineFramer {
  #decoder = new StringDecoder("utf8");
  #buffer = "";
  #maxLineChars;
  constructor(maxLineChars = MAX_PIPE_LINE_CHARS) { this.#maxLineChars = maxLineChars; }
  get bufferedChars() { return this.#buffer.length; }
  push(chunk) {
    this.#buffer += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    const lines = [];
    let newline;
    while ((newline = this.#buffer.indexOf("\n")) >= 0) {
      let line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) continue;
      if (line.length > this.#maxLineChars) {
        this.#buffer = "";
        throw new PipeFramingError(`pipe line exceeds ${this.#maxLineChars} chars (${line.length})`);
      }
      lines.push(line);
    }
    if (this.#buffer.length > this.#maxLineChars) {
      const length = this.#buffer.length;
      this.#buffer = "";
      throw new PipeFramingError(`pipe line exceeds ${this.#maxLineChars} chars (${length}+)`);
    }
    return lines;
  }
  pushMessages(chunk) {
    return this.push(chunk).map(line => {
      try { return JSON.parse(line); }
      catch { throw new PipeFramingError(`invalid JSON pipe line (${line.length} chars)`); }
    });
  }
}

export function matchPipeMessage(expected = {}) {
  return message => message !== null && typeof message === "object" &&
    Object.entries(expected).every(([key, value]) => value === undefined || message[key] === value);
}

function matchesSafely(match, message) {
  try { return Boolean(match(message)); } catch { return false; }
}

export class PipeMessageRouter {
  #socket;
  #framer = new LineFramer();
  #waiters = new Set();
  #pending = [];
  #recent = [];
  #closed = false;
  #maxPending;
  constructor(socket, { maxPending = 100 } = {}) {
    this.#socket = socket;
    this.#maxPending = maxPending;
    this.onData = chunk => this.#onData(chunk);
    this.onError = error => this.#fail(error instanceof Error ? error : new Error(String(error)));
    this.onClose = () => this.#fail(new Error("pipe closed"));
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
    const listeners = socket.listenerCount("data");
    if (listeners > 1) console.error(`[popup-harness] warning: ${listeners} "data" listeners on pipe socket`);
  }
  get waiterCount() { return this.#waiters.size; }
  get closed() { return this.#closed; }
  // Safe to log: counters plus type/command/target of recent messages,
  // never message bodies, titles, details or origins.
  safeStatus() {
    return {
      closed: this.#closed,
      bufferedChars: this.#framer.bufferedChars,
      waiters: this.#waiters.size,
      pending: this.#pending.length,
      recentMessages: this.#recent,
    };
  }
  waitFor(match, { step = "pipe-wait", expected = "matching pipe message", timeoutMs = 8000 } = {}) {
    if (this.#closed) {
      // Pre-handle: a caller that registers then fails before awaiting must
      // not surface as an unhandled rejection when dispose() rejects it.
      const rejected = Promise.reject(this.#describe(step, expected, "pipe already closed"));
      rejected.catch(() => {});
      return rejected;
    }
    const pendingIndex = this.#pending.findIndex(message => matchesSafely(match, message));
    if (pendingIndex >= 0) {
      const [message] = this.#pending.splice(pendingIndex, 1);
      return Promise.resolve(message);
    }
    const promise = new Promise((resolve, reject) => {
      const waiter = { match, resolve, reject, step, expected, timer: null };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        reject(this.#describe(step, expected, `timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
    promise.catch(() => {});
    return promise;
  }
  dispose() {
    this.#closed = true;
    this.#pending.length = 0;
    for (const waiter of [...this.#waiters]) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.reject(this.#describe(waiter.step, waiter.expected, "router disposed"));
    }
    this.#socket.off("data", this.onData);
    this.#socket.off("error", this.onError);
    this.#socket.off("close", this.onClose);
    const remaining = this.#socket.listenerCount("data");
    if (remaining > 0) console.error(`[popup-harness] warning: ${remaining} "data" listener(s) remain on pipe socket after router dispose`);
    return remaining;
  }
  #describe(step, expected, why) {
    return new Error(`[popup-harness] step "${step}" waiting for ${expected}: ${why}. last safe status: ${JSON.stringify(this.safeStatus())}`);
  }
  #onData(chunk) {
    let messages;
    try { messages = this.#framer.pushMessages(chunk); }
    catch (error) { this.#fail(error); return; }
    for (const message of messages) {
      this.#remember(message);
      this.#dispatch(message);
    }
  }
  #remember(message) {
    if (message === null || typeof message !== "object") return;
    this.#recent.push({
      type: typeof message.type === "string" ? message.type : null,
      command: typeof message.command === "string" ? message.command : null,
      target: typeof message.target === "string" ? message.target : null,
      idPresent: typeof message.id === "string",
    });
    if (this.#recent.length > 8) this.#recent.shift();
  }
  #dispatch(message) {
    for (const waiter of [...this.#waiters]) {
      if (!matchesSafely(waiter.match, message)) continue;
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve(message);
      return;
    }
    this.#pending.push(message);
    if (this.#pending.length > this.#maxPending) this.#pending.shift();
  }
  #fail(error) {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of [...this.#waiters]) {
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.reject(this.#describe(waiter.step, waiter.expected, `disconnected (${error.message})`));
    }
    this.#pending.length = 0;
  }
}

// Unit tests for the framer/router above. Run with:
//   node scripts/check-popup.mjs --framing-selftest
// (or import { LineFramer, PipeMessageRouter } without launching the tray).
async function runFramingSelfTest() {
  const test = async (name, fn) => { await fn(); console.log(`ok - ${name}`); };
  const fakeRouter = () => {
    const socket = new EventEmitter();
    return { socket, router: new PipeMessageRouter(socket) };
  };
  await test("split message across chunks (CRLF framing)", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(
      matchPipeMessage({ type: "tab-command", command: "record-start", target: "b1" }),
      { step: "selftest-split", expected: 'pipe message {type:"tab-command", command:"record-start", target:"b1"}' });
    socket.emit("data", Buffer.from('{"type":"tab-com'));
    socket.emit("data", Buffer.from('mand","command":"record-start","target":"b1","id":"x"}\r\n'));
    const message = await waiting;
    assert.deepEqual([message.type, message.command, message.target], ["tab-command", "record-start", "b1"]);
    assert.equal(router.waiterCount, 0);
    router.dispose();
    assert.equal(socket.listenerCount("data"), 0);
    assert.equal(socket.listenerCount("error"), 0);
    assert.equal(socket.listenerCount("close"), 0);
  });
  await test("combined messages in one chunk matched by type/command/target/id", async () => {
    const { socket, router } = fakeRouter();
    const revoke = router.waitFor(matchPipeMessage({ type: "revoke", target: "b1" }),
      { step: "selftest-revoke", expected: 'pipe message {type:"revoke", target:"b1"}' });
    const recording = router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-pause", target: "b1" }),
      { step: "selftest-pause", expected: 'pipe message {type:"tab-command", command:"record-pause", target:"b1"}' });
    const approval = router.waitFor(matchPipeMessage({ id: "popup-test" }),
      { step: "selftest-approval", expected: 'pipe reply {id:"popup-test"}' });
    socket.emit("data", Buffer.from(
      '{"type":"revoke","id":"r1","target":"b1"}\r\n' +
      '{"id":"popup-test","allow":false}\n' +
      '{"type":"tab-command","id":"t1","command":"record-pause","target":"b1"}\r\n'));
    assert.equal((await revoke).id, "r1");
    assert.deepEqual(await approval, { id: "popup-test", allow: false });
    assert.equal((await recording).command, "record-pause");
    router.dispose();
  });
  await test("message arriving before waitFor is buffered, delayed message still resolves", async () => {
    const { socket, router } = fakeRouter();
    socket.emit("data", Buffer.from('{"type":"tab-command","command":"record-start","target":"w1","id":"early"}\n'));
    const early = await router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-start", target: "w1" }),
      { step: "selftest-early", expected: "early tab-command" });
    assert.equal(early.id, "early");
    const late = router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-resume", target: "b1" }),
      { step: "selftest-late", expected: "late tab-command" });
    setTimeout(() => socket.emit("data", Buffer.from('{"type":"unrelated"}\n{"type":"tab-command","command":"record-resume","target":"b1","id":"late"}\n')), 20);
    assert.equal((await late).id, "late");
    router.dispose();
  });
  await test("split multi-byte UTF-8 character survives chunking", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-start", target: "b1" }),
      { step: "selftest-utf8", expected: "tab-command with unicode name" });
    const bytes = Buffer.from(JSON.stringify({ type: "tab-command", command: "record-start", target: "b1", name: "café" }) + "\r\n", "utf8");
    const splitAt = bytes.indexOf(0xc3);
    socket.emit("data", bytes.subarray(0, splitAt));
    socket.emit("data", bytes.subarray(splitAt));
    assert.equal((await waiting).name, "café");
    router.dispose();
  });
  await test("timeout reports step, expected event and last safe status, and releases the waiter", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-start", target: "b1" }),
      { step: "selftest-timeout", expected: 'pipe message {type:"tab-command", command:"record-start", target:"b1"}', timeoutMs: 40 });
    await assert.rejects(waiting, /step "selftest-timeout" waiting for pipe message \{type:"tab-command", command:"record-start", target:"b1"\}: timed out after 40ms\. last safe status: \{/);
    assert.equal(router.waiterCount, 0);
    router.dispose();
    assert.equal(socket.listenerCount("data"), 0);
  });
  await test("disconnect rejects pending waiters instead of hanging", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(matchPipeMessage({ id: "popup-test" }),
      { step: "selftest-disconnect", expected: 'pipe reply {id:"popup-test"}' });
    socket.emit("close");
    await assert.rejects(waiting, /step "selftest-disconnect" waiting for .*disconnected \(pipe closed\)/);
    assert.equal(router.waiterCount, 0);
    router.dispose();
  });
  await test("oversized line is a framing error, never an unbounded buffer", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(matchPipeMessage({ type: "tab-command" }),
      { step: "selftest-oversized", expected: "tab-command" });
    socket.emit("data", Buffer.alloc(MAX_PIPE_LINE_CHARS + 1, 0x78));
    await assert.rejects(waiting, /disconnected \(pipe line exceeds 16384 chars/);
    router.dispose();
  });
  await test("CR and LF split across chunks still frames one line", async () => {
    const { socket, router } = fakeRouter();
    const waiting = router.waitFor(matchPipeMessage({ type: "tab-command", command: "record-start", target: "b1" }),
      { step: "selftest-crlf-split", expected: "record-start across CRLF split" });
    socket.emit("data", Buffer.from('{"type":"tab-command","command":"record-start","target":"b1"}\r'));
    socket.emit("data", Buffer.from("\n"));
    assert.equal((await waiting).command, "record-start");
    router.dispose();
  });
  await test("dispose is idempotent, rejects abandoned waiters safely, and later waitFor fails fast", async () => {
    const { socket, router } = fakeRouter();
    const abandoned = router.waitFor(matchPipeMessage({ type: "tab-command" }),
      { step: "selftest-dispose", expected: "tab-command" });
    assert.equal(router.dispose(), 0);
    assert.equal(router.dispose(), 0);
    await assert.rejects(abandoned, /router disposed/);
    await assert.rejects(router.waitFor(matchPipeMessage({ type: "tab-command" }),
      { step: "selftest-after-dispose", expected: "tab-command" }), /pipe already closed/);
    assert.equal(socket.listenerCount("data"), 0);
    assert.equal(socket.listenerCount("error"), 0);
    assert.equal(socket.listenerCount("close"), 0);
  });
}

// Repo-relative tray discovery (cwd-independent): the packaged dist bundle
// first, then the native stage build. An explicit argv path still wins.
const root = resolve(import.meta.dirname, "..");
function discoverTrayExe() {
  const dist = join(root, "dist");
  if (existsSync(dist)) {
    const bundles = readdirSync(dist, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith("wintether-"))
      .map(entry => entry.name).sort().reverse();
    for (const bundle of bundles) {
      const exe = join(dist, bundle, "runtime", "Wintether.exe");
      if (existsSync(exe)) return exe;
    }
  }
  return join(root, "native", "stage", "tray", "Wintether.exe");
}
const isMainModule = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--framing-selftest")) {
  await runFramingSelfTest();
  console.log("check-popup framing selftest passed");
} else if (isMainModule) {
const exec = promisify(execFile);
const highContrastRequested = cliArgs.includes("--high-contrast") || process.env.WINTETHER_POPUP_THEME === "HighContrast";
const exeArg = cliArgs.find(arg => !arg.startsWith("--"));
const exe = exeArg ? resolve(exeArg) : discoverTrayExe();
const themeFixture = highContrastRequested ? "HighContrast" : process.env.WINTETHER_POPUP_THEME;

const runPowerShell = async (script, env = {}, timeout = 10000) => (await exec(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-Command", script],
  { env: { ...process.env, ...env }, windowsHide: true, timeout }
)).stdout.trim();

const getDisplayScales = async () => {
  const output = await runPowerShell(
    "Add-Type @'\n" +
    "using System;\n" +
    "using System.Runtime.InteropServices;\n" +
    "public static class WintetherDpiProbe {\n" +
    "  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }\n" +
    "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);\n" +
    "  [DllImport(\"user32.dll\")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);\n" +
    "  [DllImport(\"shcore.dll\")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);\n" +
    "}\n" +
    "'@\n" +
    "[void][WintetherDpiProbe]::SetProcessDpiAwarenessContext([IntPtr](-4));\n" +
    "Add-Type -AssemblyName System.Windows.Forms;\n" +
    "[System.Windows.Forms.Screen]::AllScreens | ForEach-Object {\n" +
    "  $pt = [WintetherDpiProbe+POINT]::new(); $pt.X = $_.Bounds.Left + 1; $pt.Y = $_.Bounds.Top + 1;\n" +
    "  $mon = [WintetherDpiProbe]::MonitorFromPoint($pt, 2);\n" +
    "  $dx = [uint32]0; $dy = [uint32]0;\n" +
    "  $hr = [WintetherDpiProbe]::GetDpiForMonitor($mon, 0, [ref]$dx, [ref]$dy);\n" +
    "  $scale = if ($hr -eq 0 -and $dx -gt 0) { [math]::Round($dx * 100 / 96) } else { 100 };\n" +
    "  \"{0} primary={1} {2}x{3} dpi={4} scale={5}%\" -f $_.DeviceName, $_.Primary, $_.Bounds.Width, $_.Bounds.Height, $dx, $scale\n" +
    "}"
  );
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
};

const hcPInvokePrefix =
  "Add-Type @'\n" +
  "using System;\n" +
  "using System.Runtime.InteropServices;\n" +
  "public static class WintetherHcApi {\n" +
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]\n" +
  "  public struct HIGHCONTRAST {\n" +
  "    public uint cbSize;\n" +
  "    public uint dwFlags;\n" +
  "    public IntPtr lpszDefaultScheme;\n" +
  "  }\n" +
  "  [DllImport(\"user32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]\n" +
  "  public static extern bool SystemParametersInfoW(uint uiAction, uint uiParam, ref HIGHCONTRAST pvParam, uint fWinIni);\n" +
  "  public static string Get() {\n" +
  "    IntPtr buf = Marshal.AllocHGlobal(1024);\n" +
  "    try {\n" +
  "      Marshal.WriteInt16(buf, 0);\n" +
  "      var hc = new HIGHCONTRAST { cbSize = (uint)Marshal.SizeOf<HIGHCONTRAST>(), dwFlags = 0, lpszDefaultScheme = buf };\n" +
  "      bool ok = SystemParametersInfoW(0x0042, hc.cbSize, ref hc, 0);\n" +
  "      int err = ok ? 0 : Marshal.GetLastWin32Error();\n" +
  "      string scheme = hc.lpszDefaultScheme != IntPtr.Zero ? (Marshal.PtrToStringUni(hc.lpszDefaultScheme) ?? \"\") : \"\";\n" +
  "      return ok + \"|\" + err + \"|\" + hc.dwFlags + \"|\" + scheme;\n" +
  "    } finally { Marshal.FreeHGlobal(buf); }\n" +
  "  }\n" +
  "  public static string Set(uint flags, string scheme) {\n" +
  "    IntPtr ptr = string.IsNullOrEmpty(scheme) ? IntPtr.Zero : Marshal.StringToHGlobalUni(scheme);\n" +
  "    try {\n" +
  "      var hc = new HIGHCONTRAST { cbSize = (uint)Marshal.SizeOf<HIGHCONTRAST>(), dwFlags = flags, lpszDefaultScheme = ptr };\n" +
  "      bool ok = SystemParametersInfoW(0x0043, hc.cbSize, ref hc, 3);\n" +
  "      int err = ok ? 0 : Marshal.GetLastWin32Error();\n" +
  "      return ok + \"|\" + err;\n" +
  "    } finally { if (ptr != IntPtr.Zero) Marshal.FreeHGlobal(ptr); }\n" +
  "  }\n" +
  "}\n" +
  "'@;\n";

const parseHcResult = raw => {
  const [okStr, errStr, flagsStr, ...schemeParts] = raw.split("|");
  return {
    ok: okStr === "True",
    err: Number(errStr),
    dwFlags: Number(flagsStr),
    scheme: schemeParts.join("|"),
  };
};

const getHighContrastState = async () => {
  const raw = await runPowerShell(hcPInvokePrefix + "[WintetherHcApi]::Get()");
  const state = parseHcResult(raw);
  assert.equal(state.ok, true, `SPI_GETHIGHCONTRAST failed (Win32 ${state.err})`);
  return state;
};

const setHighContrastState = async ({ dwFlags, scheme }) => {
  const setRaw = await runPowerShell(
    hcPInvokePrefix + "[WintetherHcApi]::Set([uint32]$env:WT_HC_FLAGS, $env:WT_HC_SCHEME)",
    { WT_HC_FLAGS: String(dwFlags >>> 0), WT_HC_SCHEME: scheme ?? "" },
    15000
  );
  const [okStr, errStr] = setRaw.split("|");
  assert.equal(okStr, "True", `SPI_SETHIGHCONTRAST failed (Win32 ${errStr})`);
  const dialog = await runPowerShell(
    "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; " +
    "$root = [System.Windows.Automation.AutomationElement]::RootElement; " +
    "$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, " +
    "[System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'High Contrast')); " +
    "if ($win) { $win.Current.Name }"
  );
  assert.equal(dialog, "", `Unexpected OS High Contrast dialog appeared: ${dialog}`);
  return await getHighContrastState();
};

const home = await mkdtemp(join(tmpdir(), "wintether-popup-"));
if (["Light", "Dark"].includes(themeFixture)) {
  await writeFile(join(home, "settings.json"), JSON.stringify({ theme: themeFixture, popupMotion: false }));
} else if (themeFixture === "HighContrast") {
  await writeFile(join(home, "settings.json"), JSON.stringify({ theme: "System", popupMotion: false }));
}
const hash = createHash("sha256").update(home.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
let initialHighContrast = null;
if (themeFixture === "HighContrast") {
  initialHighContrast = await getHighContrastState();
  console.log(`[popup-harness] captured initial HIGHCONTRAST: dwFlags=0x${initialHighContrast.dwFlags.toString(16)} scheme=${JSON.stringify(initialHighContrast.scheme)}`);
}
const displays = await getDisplayScales();
console.log(`[popup-harness] displays: ${displays.join("; ")}`);
const child = spawn(exe, [], { env: { ...process.env, WINTETHER_HOME: home }, stdio: "ignore" });
const spawned = once(child, "spawn");
let socket;
let router;
try {
  console.log(`[popup-harness] tray: ${exe}`);
  try { await spawned; }
  catch (error) {
    throw new Error(`[popup-harness] step "tray-spawn" could not start tray: ${error.code ?? error.message}`);
  }
  const swallowConnectError = () => {};
  let lastConnectError;
  for (let i = 0; i < 30; i++) {
    socket = createConnection("\\\\.\\pipe\\Wintether-" + hash);
    socket.on("error", swallowConnectError);
    try { await once(socket, "connect"); break; }
    catch (error) { lastConnectError = error; socket.destroy(); socket = undefined; await delay(100); }
  }
  if (!socket) {
    throw new Error(`[popup-harness] step "pipe-connect" timed out after 30 attempts waiting for pipe connection. last safe status: ${JSON.stringify({ lastErrorCode: lastConnectError?.code ?? "unknown", childExit: child.exitCode, childSignal: child.signalCode })}`);
  }
  socket.off("error", swallowConnectError);
  router = new PipeMessageRouter(socket);
  const inspect = async (command, timeout = 5000) => (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; " +
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:WINTETHER_SMOKE_PID); " +
    "$windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition); " +
    "$windows | ForEach-Object { if (-not $_.Current.IsOffscreen -and $_.Current.Name -eq 'Wintether activity') { " + command + " } }"], {
      env: { ...process.env, WINTETHER_SMOKE_PID: String(child.pid) }, windowsHide: true, timeout,
    })).stdout.trim();
  const title = () => inspect("$_.Current.Name");
  // Wait for the actual control before invoking it: a delayed panel must
  // not race the InvokePattern when the button element does not exist yet.
  // (waitForButton is defined below; it is initialized before any call.)
  const invoke = async name => {
    await waitForButton(name, `invoke:${name}`);
    return inspect(
      "$byName = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '" + name + "'); " +
      "$byButton = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button); " +
      "$button = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.AndCondition]::new($byName, $byButton)); " +
      "if ($button -eq $null) { $button = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $byName) }; " +
      "$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); 'invoked'");
  };
  const launcherBounds = () => inspect(
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ExpandButton'); " +
    "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition).Current.BoundingRectangle.ToString()");
  const popupWidth = async () => Number(await inspect("[math]::Round($_.Current.BoundingRectangle.Width)"));
  // Poll real UI state instead of fixed sleeps: delayed tray refresh/animation
  // must not fail a step whose control simply has not appeared yet. On
  // timeout the error names the step, the expected UI state and the last
  // safe status (observed value + pipe counters, never window contents).
  const pollValue = async (getValue, isReady, { step, expected, timeoutMs = 10000 }) => {
    const deadline = Date.now() + timeoutMs;
    let last = "<not polled>";
    for (;;) {
      try { last = await getValue(); if (isReady(last)) return last; }
      catch { last = "<unavailable>"; }
      if (Date.now() >= deadline) {
        throw new Error(`[popup-harness] step "${step}" timed out waiting for ${expected}. last safe status: ${JSON.stringify({ ui: last, pipe: router?.safeStatus() ?? "unavailable" })}`);
      }
      await delay(100);
    }
  };
  const waitForTitle = (expected, step, timeoutMs) => pollValue(title, value => value === expected,
    { step, expected: `window title ${JSON.stringify(expected)}`, timeoutMs });
  const waitForButton = (name, step) => pollValue(
    () => inspect(
      "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '" + name + "'); " +
      "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) -ne $null"),
    value => value === "True", { step, expected: `button ${JSON.stringify(name)} visible` });
  const waitForWidth = (isReady, step, expected, timeoutMs) => pollValue(popupWidth, isReady, { step, expected, timeoutMs });
  const send = message => socket.write(JSON.stringify(message) + "\n");
  assert.equal(await title(), "", "Popup is hidden at startup");
  const state = { type: "state", pid: process.pid, active: 1, activity: [], recording: false, sharing: false };
  send({ ...state, lastActivity: Date.now() });
  await waitForTitle("Wintether activity", "popup-visible-during-work");
  if (themeFixture === "HighContrast") {
    const targetScheme = initialHighContrast.scheme || "Night sky";
    const enabledHc = await setHighContrastState({
      dwFlags: (initialHighContrast.dwFlags | 1) >>> 0,
      scheme: targetScheme,
    });
    assert.equal((enabledHc.dwFlags & 1) === 1, true, "SPI_SETHIGHCONTRAST enabled HCF_HIGHCONTRASTON");
    console.log(`[popup-harness] enabled HIGHCONTRAST: dwFlags=0x${enabledHc.dwFlags.toString(16)} scheme=${JSON.stringify(enabledHc.scheme)}`);
    await pollValue(
      () => runPowerShell("Add-Type -AssemblyName PresentationFramework; [System.Windows.SystemParameters]::HighContrast"),
      value => value === "True",
      { step: "os-high-contrast-active", expected: "SystemParameters.HighContrast == True" }
    );
  }
  const collapsedWidth = await popupWidth();
  const anchor = await launcherBounds();
  assert.ok(collapsedWidth > 50 && collapsedWidth < 150, "The resting window fits the launcher");
  assert.equal(await inspect(
    "Add-Type 'using System; using System.Runtime.InteropServices; public static class Hittest { " +
    "[StructLayout(LayoutKind.Sequential)] public struct Point { public int x, y; public Point(int x, int y) { this.x = x; this.y = y; } } " +
    "[DllImport(\"user32.dll\")] public static extern IntPtr WindowFromPoint(Point point); }'; " +
    "$p = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ExpandButton'); " +
    "$r = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $p).Current.BoundingRectangle; " +
    "$middle = [Hittest]::WindowFromPoint([Hittest+Point]::new([int]($r.Left+$r.Width/2), [int]($r.Top+$r.Height/2))); " +
    "$corner = [Hittest]::WindowFromPoint([Hittest+Point]::new([int]($r.Left+2), [int]($r.Top+2))); " +
    "($middle.ToInt64() -eq $_.Current.NativeWindowHandle) -and ($corner -ne $middle)"), "True",
  "The circle receives clicks and its transparent corners pass them through");
  await invoke("Open Wintether control center");
  // Spring animation (response 0.35s, critically damped): poll the width
  // until it settles past 3x the resting width instead of sleeping a guess.
  await waitForWidth(width => width > collapsedWidth * 3, "control-center-expanded",
    `popup width > ${collapsedWidth * 3}px (launcher unfolds into the control center)`);
  assert.equal(await launcherBounds(), anchor, "Expansion keeps the launcher in the same location");
  await invoke("Collapse Wintether control center");
  await waitForWidth(width => width === collapsedWidth, "control-center-collapsed",
    `popup width === ${collapsedWidth}px`);
  const savedMode = async () => {
    try { return JSON.parse(await readFile(join(home, "settings.json"), "utf8")).approvalMode; }
    catch { return null; }
  };
  const selectMode = async (rowName, expected) => {
    const modeButton = "Approval mode: " + (expected === "full" ? "Approve for me" : "Full access");
    const buttonPresent = async name => (await inspect(
      "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, " +
      "'" + name.replaceAll("'", "''") + "'); " +
      "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) -ne $null")) === "True";
    for (let attempt = 0; attempt < 4 && await savedMode() !== expected; attempt++) {
      try {
        if (!await buttonPresent(modeButton) && await buttonPresent("Open Wintether control center")) {
          await invoke("Open Wintether control center");
        }
        await waitForButton(modeButton, "approval-mode-button-visible");
        await invoke(modeButton);
        await waitForButton(rowName, "approval-mode-row-visible");
        await invoke(rowName);
        await pollValue(savedMode, value => value === expected,
          { step: "approval-mode-saved", expected: `saved approvalMode ${JSON.stringify(expected)}`, timeoutMs: 2000 });
      } catch { /* Retry the invoke sequence; the final assert below reports the outcome. */ }
    }
    const saved = await savedMode();
    assert.equal(saved, expected, `Selecting ${rowName} in the panel saves the mode. last safe status: ${JSON.stringify({ savedMode: saved, pipe: router?.safeStatus() ?? "unavailable" })}`);
  };
  await selectMode("Full access", "full");
  assert.equal(await inspect(
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Approval mode: Full access'); " +
    "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) -ne $null"), "True",
    "The home panel keeps Full access visible");
  await selectMode("Approve for me", "approve");
  await invoke("Collapse Wintether control center");
  await waitForWidth(width => width === collapsedWidth, "control-center-collapsed-after-mode-select",
    `popup width === ${collapsedWidth}px`);
  const stressCycles = Number(process.env.WINTETHER_POPUP_TEST_CYCLES ?? 0);
  if (stressCycles) {
    const result = await inspect(
      "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ExpandButton'); " +
      "$button = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition); " +
      "$action = $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); " +
      "$before = (Get-Process -Id $env:WINTETHER_SMOKE_PID).PrivateMemorySize64; " +
      "for ($i = 0; $i -lt " + stressCycles + "; $i++) { " +
        "$action.Invoke(); Start-Sleep -Milliseconds 9; $action.Invoke(); Start-Sleep -Milliseconds 9 }; " +
      "Start-Sleep -Milliseconds 800; " +
      "if ($button.Current.Name -ne 'Open Wintether control center') { throw 'Animation did not settle in the collapsed state' }; " +
      "((Get-Process -Id $env:WINTETHER_SMOKE_PID).PrivateMemorySize64 - $before)",
      55000);
    assert.ok(Number(result) < 32 * 1024 * 1024, "Interrupted transitions should not retain more than 32 MiB");
    assert.equal(await popupWidth(), collapsedWidth);
    console.log(`Completed ${stressCycles} rapid reversals. Private memory change: ${Number(result)} bytes.`);
  }
  send({ ...state, active: 0, lastActivity: Date.now() });
  await waitForTitle("", "popup-hides-after-idle-grace", 15000);
  send({ ...state, active: 0, sharing: true, lastActivity: 0 });
  await waitForTitle("Wintether activity", "popup-visible-while-sharing");
  // Register the waiter BEFORE sending the approval (and therefore before
  // the later Deny invoke): the reply is matched by id, never by whichever
  // chunk happens to arrive next.
  const approvalReply = router.waitFor(matchPipeMessage({ id: "popup-test" }),
    { step: "approval-deny", expected: 'pipe reply {id:"popup-test", allow:boolean}' });
  send({ type: "approval", id: "popup-test", title: "Test approval", detail: "A disposable smoke-test request." });
  assert.equal(await inspect(
    "Add-Type 'using System; using System.Runtime.InteropServices; public static class Foreground { " +
    "[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }'; " +
    "[Foreground]::GetForegroundWindow().ToInt64() -ne $_.Current.NativeWindowHandle"), "True",
  "The approval card does not activate the popup");
  await invoke("Deny");
  assert.deepEqual(await approvalReply, { id: "popup-test", allow: false });
  const settings = spawn(exe, ["--settings"], { env: { ...process.env, WINTETHER_HOME: home }, stdio: "ignore" });
  const settingsExit = await Promise.race([
    once(settings, "exit").then(([code]) => code),
    delay(10000).then(() => { settings.kill(); return -1; }),
  ]);
  assert.equal(settingsExit, 0, "Settings routes to the tray instance");
  send({ ...state, active: 0, lastActivity: 0 });
  await waitForTitle("Wintether activity", "expanded-settings-visible-when-idle");
  if (["Light", "Dark", "HighContrast"].includes(themeFixture)) {
    const expectedSelection = themeFixture === "HighContrast" ? "System" : themeFixture;
    await invoke("Appearance");
    await pollValue(() => inspect(
      "$desc = [System.Windows.Automation.TreeScope]::Descendants; " +
      "$id = [System.Windows.Automation.AutomationElement]::AutomationIdProperty; " +
      "$theme = $_.FindFirst($desc, [System.Windows.Automation.PropertyCondition]::new($id, 'Theme')); " +
      "$motion = $_.FindFirst($desc, [System.Windows.Automation.PropertyCondition]::new($id, 'Motion')); " +
      "if ($theme -and $motion) { " +
      "$theme.SetFocus(); $hasFocus = [System.Windows.Automation.AutomationElement]::FocusedElement.Current.AutomationId -eq 'Theme'; " +
      "$selection = $theme.GetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern).Current.GetSelection(); " +
      "$toggle = $motion.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Current.ToggleState; " +
      "\"$($selection[0].Current.Name)|$toggle|$hasFocus|$($motion.Current.IsKeyboardFocusable)\" }"),
      value => value === `${expectedSelection}|Off|True|True`,
      { step: "settings-appearance-accessible", expected: `${expectedSelection} theme and disabled motion in keyboard-focusable controls` });
    if (themeFixture === "HighContrast") {
      const hcVerify = await pollValue(() => runPowerShell(
        "Add-Type -AssemblyName PresentationFramework; Add-Type -AssemblyName System.Drawing; " +
        "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes;\n" +
        "Add-Type @'\n" +
        "using System;\n" +
        "using System.Runtime.InteropServices;\n" +
        "public static class WintetherHcDpi {\n" +
        "  [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);\n" +
        "}\n" +
        "'@\n" +
        "[void][WintetherHcDpi]::SetProcessDpiAwarenessContext([IntPtr](-4));\n" +
        "$cond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:WINTETHER_SMOKE_PID);\n" +
        "$win = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond) | Where-Object { -not $_.Current.IsOffscreen -and $_.Current.Name -eq 'Wintether activity' } | Select-Object -First 1;\n" +
        "if (-not $win) { return 'no-window' };\n" +
        "$desc = [System.Windows.Automation.TreeScope]::Descendants;\n" +
        "$save = $win.FindFirst($desc, [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'SaveSettingsButton'));\n" +
        "if (-not $save) { return 'no-save' };\n" +
        "$rect = $save.Current.BoundingRectangle;\n" +
        "if ($rect.Width -le 10 -or $rect.Height -le 10) { return 'bad-rect' };\n" +
        "$sx = [int]($rect.Right + 28); $sy = [int]($rect.Top + $rect.Height / 2);\n" +
        "$ax = [int]($rect.Left + 8); $ay = [int]($rect.Top + $rect.Height / 2);\n" +
        "$bmp = New-Object System.Drawing.Bitmap 1, 1;\n" +
        "$g = [System.Drawing.Graphics]::FromImage($bmp);\n" +
        "$g.CopyFromScreen($sx, $sy, 0, 0, [System.Drawing.Size]::new(1, 1)); $surfacePx = $bmp.GetPixel(0, 0);\n" +
        "$g.CopyFromScreen($ax, $ay, 0, 0, [System.Drawing.Size]::new(1, 1)); $accentPx = $bmp.GetPixel(0, 0);\n" +
        "$g.Dispose(); $bmp.Dispose();\n" +
        "$sysWin = [System.Drawing.SystemColors]::Window; $sysTxt = [System.Drawing.SystemColors]::WindowText; $sysHi = [System.Drawing.SystemColors]::Highlight;\n" +
        "$surfDiff = [math]::Max([math]::Abs($surfacePx.R - $sysWin.R), [math]::Max([math]::Abs($surfacePx.G - $sysWin.G), [math]::Abs($surfacePx.B - $sysWin.B)));\n" +
        "$accDiff = [math]::Max([math]::Abs($accentPx.R - $sysHi.R), [math]::Max([math]::Abs($accentPx.G - $sysHi.G), [math]::Abs($accentPx.B - $sysHi.B)));\n" +
        "function RelLum([int]$r, [int]$g, [int]$b) {\n" +
        "  $vals = @($r, $g, $b) | ForEach-Object { $c = $_ / 255.0; if ($c -le 0.03928) { $c / 12.92 } else { [math]::Pow(($c + 0.055) / 1.055, 2.4) } };\n" +
        "  0.2126 * $vals[0] + 0.7152 * $vals[1] + 0.0722 * $vals[2]\n" +
        "}\n" +
        "$l1 = RelLum $surfacePx.R $surfacePx.G $surfacePx.B; $l2 = RelLum $sysTxt.R $sysTxt.G $sysTxt.B;\n" +
        "$cr = [math]::Round((([math]::Max($l1, $l2) + 0.05) / ([math]::Min($l1, $l2) + 0.05)), 2);\n" +
        "$hc = [System.Windows.SystemParameters]::HighContrast;\n" +
        "\"$hc|$surfDiff|$accDiff|$cr|$($surfacePx.R),$($surfacePx.G),$($surfacePx.B)|$($accentPx.R),$($accentPx.G),$($accentPx.B)|$($sysWin.R),$($sysWin.G),$($sysWin.B)|$($sysHi.R),$($sysHi.G),$($sysHi.B)\"",
        { WINTETHER_SMOKE_PID: String(child.pid) }
      ), value => {
        const parts = value.split("|");
        return parts.length === 8 && parts[0] === "True" && Number(parts[1]) <= 6 && Number(parts[2]) <= 6 && Number(parts[3]) >= 4.5;
      }, { step: "high-contrast-surface-and-accent", expected: "HighContrast system colors (Window/Highlight) and >=4.5 contrast on live popup" });
      const [hcOn, surfDiff, accDiff, contrastRatio, surfRgb, accRgb, sysWinRgb, sysHiRgb] = hcVerify.split("|");
      console.log(`PASS HighContrast system colors verified: SystemParameters.HighContrast=${hcOn} surfaceRGB=(${surfRgb}) expectedWindow=(${sysWinRgb}) diff=${surfDiff} accentRGB=(${accRgb}) expectedHighlight=(${sysHiRgb}) diff=${accDiff} textContrast=${contrastRatio}:1`);
    }
    console.log(`PASS ${themeFixture} appearance and disabled motion exposed through accessible controls`);
    await invoke("‹ All settings");
  }
  await invoke("Permissions");
  const appPolicy = await pollValue(() => inspect(
    "$id = [System.Windows.Automation.AutomationElement]::AutomationIdProperty; " +
    "$desc = [System.Windows.Automation.TreeScope]::Descendants; " +
    "$policy = $_.FindFirst($desc, [System.Windows.Automation.PropertyCondition]::new($id, 'AppPolicyMode')); " +
    "if ($policy) { $policy.Current.Name }"),
    value => value === "Application access",
    { step: "settings-application-policy-visible", expected: 'AppPolicyMode name "Application access"' });
  assert.equal(appPolicy, "Application access", "The Settings panel exposes application policy controls");
  await invoke("‹ All settings");
  await invoke("Sound");
  const soundSetting = await pollValue(() => inspect(
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Sound volume'); " +
    "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition).Current.Name"),
    value => value === "Sound volume",
    { step: "sound-setting-visible", expected: '"Sound volume" setting visible' });
  assert.equal(soundSetting, "Sound volume");
  if (process.env.WINTETHER_PREVIEW_METER) {
    await waitForButton("Preview selected sound", "sound-preview-action");
    // Measure only the disposable tray's render session after earlier cues end.
    await delay(700);
    const meter = spawn(resolve(process.env.WINTETHER_PREVIEW_METER), [String(child.pid)], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    meter.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    meter.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });
    const finished = once(meter, "exit");
    finished.catch(() => {});
    try {
      await pollValue(async () => output, value => /(^|\s)READY(\s|$)/.test(value),
        { step: "sound-preview-meter-ready", expected: "Windows render session meter ready", timeoutMs: 4000 });
      await invoke("Preview selected sound");
      const [code] = await finished;
      assert.equal(code, 0, output.trim());
      assert.match(output, /PASS tray sample peak=/);
      console.log(output.split(/\r?\n/).find(line => line.startsWith("PASS tray sample peak=")));
    } finally {
      if (meter.exitCode === null && meter.signalCode === null) meter.kill();
    }
  }
  send({ ...state, active: 0, lastActivity: 0, tabs: [
    { target: "b1", browser: "opera", origin: "https://example.test", recording: null },
  ] });
  const recordingRequest = router.waitFor(
    matchPipeMessage({ type: "tab-command", command: "record-start", target: "b1" }),
    { step: "browser-record-start", expected: 'pipe message {type:"tab-command", command:"record-start", target:"b1"}' });
  await invoke("‹ All settings");
  await invoke("Back to home");
  await invoke("Sessions");
  await waitForButton("Start recording", "sessions-start-recording-visible");
  await invoke("Start recording");
  const command = await recordingRequest;
  assert.equal(command.type, "tab-command");
  assert.equal(command.command, "record-start");
  assert.equal(command.target, "b1");
  for (const paused of [false, true]) {
    send({ ...state, active: 0, lastActivity: Date.now(), recording: true, tabs: [
      { target: "b1", browser: "opera", origin: "https://example.test",
        recording: { events: 2, startedAt: Date.now(), paused } },
    ] });
    await waitForButton(paused ? "Resume recording" : "Pause recording",
      paused ? "resume-recording-visible" : "pause-recording-visible");
    const pending = router.waitFor(
      matchPipeMessage({ type: "tab-command", command: paused ? "record-resume" : "record-pause", target: "b1" }),
      { step: paused ? "record-resume" : "record-pause", expected: `pipe message {type:"tab-command", command:"${paused ? "record-resume" : "record-pause"}", target:"b1"}` });
    const invoked = await invoke(paused ? "Resume recording" : "Pause recording");
    assert.equal(invoked, "invoked", paused ? "Resume control is available" : "Pause control is available");
    const request = await pending;
    assert.equal(request.command, paused ? "record-resume" : "record-pause");
    assert.equal(request.target, "b1");
  }
  send({ ...state, active: 0, lastActivity: Date.now(), tabs: [
    { target: "w1", browser: "Windows", origin: "Notepad", desktop: true, recording: null },
  ] });
  await pollValue(() => inspect(
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, 'Resume recording'); " +
    "$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition) -eq $null"),
    value => value === "True",
    { step: "desktop-target-switched", expected: 'tray switched from paused b1 to w1 ("Resume recording" gone)' });
  const desktopRequest = router.waitFor(
    matchPipeMessage({ type: "tab-command", command: "record-start", target: "w1" }),
    { step: "desktop-record-start", expected: 'pipe message {type:"tab-command", command:"record-start", target:"w1"}' });
  await waitForButton("Start recording", "desktop-start-recording-visible");
  await invoke("Start recording");
  const desktop = await desktopRequest;
  assert.equal(desktop.target, "w1");
  assert.equal(desktop.command, "record-start");
  // Live tray revocation: Sessions -> Revoke access -> Confirm must emit a
  // normalized revoke message on the pipe, and a revoke-result reply must
  // surface as the tray status text. (Host-side invalidation of pending
  // approvals/access is covered by test/revocation-protocol.test.mjs.)
  send({ ...state, active: 1, lastActivity: Date.now(), tabs: [
    { target: "b1", browser: "opera", origin: "https://example.test", recording: null },
  ] });
  await waitForButton("Sessions", "sessions-button-visible");
  await invoke("Sessions");
  await waitForButton("Revoke access for opera tab https://example.test", "revoke-access-visible");
  // Register before the Revoke invoke (not only before Confirm) so no chunk
  // emitted by either control can be consumed by the wrong waiter.
  const revokeRequest = router.waitFor(matchPipeMessage({ type: "revoke", target: "b1" }),
    { step: "revoke-access", expected: 'pipe message {type:"revoke", target:"b1"}' });
  await invoke("Revoke access for opera tab https://example.test");
  await waitForButton("Confirm revocation", "confirm-revocation-visible");
  await invoke("Confirm revocation");
  const revoke = await revokeRequest;
  assert.equal(revoke.type, "revoke");
  assert.equal(revoke.target, "b1");
  assert.equal(revoke.origin, "https://example.test");
  assert.ok(revoke.id, "revoke message carries an id");
  send({ type: "revoke-result", id: revoke.id, ok: true });
  const revokeStatus = await pollValue(() => inspect(
    "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'TabActionStatus'); " +
    "$element = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition); " +
    "if ($element) { $element.Current.Name }"),
    value => value === "Access revoked.",
    { step: "revoke-result-visible", expected: 'TabActionStatus "Access revoked."' });
  assert.equal(revokeStatus, "Access revoked.", "Tray shows the revoke result");
  // Tray Resume (the second half of wait_for_user): with the pause marker
  // present the home panel's toggle reads "Resume", and invoking it must
  // clear the marker the host checks before every action.
  await writeFile(join(home, "pause"), "handoff");
  send({ ...state, active: 1, lastActivity: Date.now() });
  await waitForButton("Resume", "resume-button-visible");
  await invoke("Resume");
  await pollValue(() => existsSync(join(home, "pause")), value => value === false,
    { step: "pause-marker-cleared", expected: "pause marker file removed" });
  assert.equal(existsSync(join(home, "pause")), false, "Tray Resume clears the pause marker");
  console.log("Verified popup startup, idle dismissal, sharing, approval, application settings and desktop and browser recording controls.");
} finally {
  try {
    router?.dispose();
    console.log(`[popup-harness] pipe socket "data" listeners after dispose: ${socket?.listenerCount("data") ?? 0}`);
    socket?.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await Promise.race([once(child, "exit"), delay(5000).then(() => child.kill())]);
    }
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } finally {
    if (initialHighContrast !== null) {
      const restored = await setHighContrastState({
        dwFlags: initialHighContrast.dwFlags,
        scheme: initialHighContrast.scheme,
      });
      assert.equal(restored.dwFlags, initialHighContrast.dwFlags,
        `HIGHCONTRAST dwFlags restored (expected 0x${initialHighContrast.dwFlags.toString(16)}, got 0x${restored.dwFlags.toString(16)})`);
      assert.equal(restored.scheme, initialHighContrast.scheme,
        `HIGHCONTRAST scheme restored (expected ${JSON.stringify(initialHighContrast.scheme)}, got ${JSON.stringify(restored.scheme)})`);
      console.log(`[popup-harness] restored HIGHCONTRAST: dwFlags=0x${restored.dwFlags.toString(16)} scheme=${JSON.stringify(restored.scheme)}`);
    }
  }
}
} // else if (isMainModule)
