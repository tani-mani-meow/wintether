import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const hostCli = join(root, "host", "wintether.js");

const USAGE = [
  "Usage: node scripts/benchmark-suite.mjs [samples] [options]",
  "  [samples]                   Optional sample count (1..100) for smoke runs (default: 20 cold, 100 warm, 10 paired workflows)",
  "  --cold N                    Cold launch fresh sessions (default: 20, or [samples])",
  "  --warm N                    Warm find/observe/click samples in ONE session (default: 100, or min(100, samples*5))",
  "  --workflows N               Paired workflow repetitions for click/form (default: 10, or [samples])",
  "  --saved-form N              Saved form (run_flow) samples (default: 10, or [samples])",
  "  --transfer N                Browser-to-desktop transfer samples (default: 5, or min(5, [samples]))",
  "  --panel N                   Panel open & activity feedback samples (default: 10, or [samples])",
  "  --signed-in                 Run optional consented signed-in read benchmark (requires human browser consent)",
  "  --signed-in-samples N       Samples for consented signed-in read (default: 3)",
  "  --personal-browser NAME     chrome or opera (default: auto-detect)",
  "  --personal-exe PATH         Explicit browser executable path for --signed-in",
  "  --tray-exe PATH             Explicit Wintether.exe path for panel timing",
  "  --help, -h                  Show usage",
].join("\n");

function parseConfig(argv) {
  let positional = null;
  const overrides = {};
  let signedIn = false;
  let signedInSamples = 3;
  let personalBrowser = null;
  let personalExe = null;
  let trayExe = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--cold") overrides.cold = Number(argv[++i]);
    else if (arg === "--warm") overrides.warm = Number(argv[++i]);
    else if (arg === "--workflows") overrides.workflows = Number(argv[++i]);
    else if (arg === "--saved-form") overrides.savedForm = Number(argv[++i]);
    else if (arg === "--transfer") overrides.transfer = Number(argv[++i]);
    else if (arg === "--panel") overrides.panel = Number(argv[++i]);
    else if (arg === "--signed-in") signedIn = true;
    else if (arg === "--signed-in-samples") signedInSamples = Number(argv[++i]);
    else if (arg === "--personal-browser") personalBrowser = argv[++i];
    else if (arg === "--personal-exe") personalExe = argv[++i];
    else if (arg === "--tray-exe") trayExe = argv[++i];
    else if (!arg.startsWith("-") && positional === null) positional = Number(arg);
    else throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
  }
  if (positional !== null && (!Number.isInteger(positional) || positional < 1 || positional > 100)) {
    throw new Error("Choose between 1 and 100 samples.");
  }
  const checkPositiveInt = (val, label) => {
    if (!Number.isInteger(val) || val < 1 || val > 500) throw new Error(`${label} must be an integer between 1 and 500.`);
    return val;
  };
  const cold = checkPositiveInt(overrides.cold ?? (positional ?? 20), "--cold");
  const warm = checkPositiveInt(overrides.warm ?? (positional !== null ? Math.min(100, Math.max(positional, positional * 5)) : 100), "--warm");
  const workflows = checkPositiveInt(overrides.workflows ?? (positional ?? 10), "--workflows");
  const savedForm = checkPositiveInt(overrides.savedForm ?? (positional ?? 10), "--saved-form");
  const transfer = checkPositiveInt(overrides.transfer ?? (positional !== null ? Math.min(5, positional) : 5), "--transfer");
  const panel = checkPositiveInt(overrides.panel ?? (positional ?? 10), "--panel");
  checkPositiveInt(signedInSamples, "--signed-in-samples");
  return { cold, warm, workflows, savedForm, transfer, panel, signedIn, signedInSamples, personalBrowser, personalExe, trayExe };
}

const PHASE_KEYS = [
  "arrivalMs",
  "queueMs",
  "engineStartMs",
  "bindMs",
  "observeMs",
  "actionMs",
  "confirmMs",
  "feedbackMs",
  "wintetherMs",
  "totalMs",
];
const BREAKDOWN_PHASE_KEYS = [
  "queueMs",
  "engineStartMs",
  "bindMs",
  "observeMs",
  "actionMs",
  "confirmMs",
  "feedbackMs",
];

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Number(val.toFixed(3));
}

// 7A p95 definition: sorted successful samples, one-based rank ceil(0.95*count).
function percentile95(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.ceil(0.95 * sorted.length) - 1].toFixed(3));
}

function classifyFailure(error) {
  const msg = String(error?.message ?? error ?? "");
  const isTimeout = error?.code === "ETIMEDOUT" || error?.killed || error?.name === "TimeoutError" || /timed?\s?out|timeout/i.test(msg);
  const isCancellation = !isTimeout && (error?.name === "AbortError" || error?.name === "CanceledError" || error?.code === "ERR_CANCELED" || Boolean(error?.signal));
  return { isTimeout, isCancellation, message: msg.slice(0, 300) };
}

function readJsonl(filePath, fromLine = 0) {
  if (!filePath || !existsSync(filePath)) return { entries: [], nextLine: fromLine };
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter(l => l.trim().length > 0);
  const entries = [];
  for (let i = fromLine; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") entries.push(parsed);
    } catch { /* ignore malformed lines */ }
  }
  return { entries, nextLine: lines.length };
}

function summarizeTimingLog(entries, fallbackPhases = null) {
  const phaseStats = {};
  let slowestPhase = null;
  if (entries.length) {
    for (const key of PHASE_KEYS) {
      const nums = entries.map(e => e[key]).filter(v => typeof v === "number" && Number.isFinite(v));
      if (nums.length) {
        phaseStats[key] = { count: nums.length, medianMs: median(nums), p95Ms: percentile95(nums) };
      }
    }
    for (const key of BREAKDOWN_PHASE_KEYS) {
      const stat = phaseStats[key];
      if (stat && (!slowestPhase || stat.p95Ms > slowestPhase.p95Ms)) {
        slowestPhase = { phase: key, medianMs: stat.medianMs, p95Ms: stat.p95Ms, source: "WINTETHER_TIMING_LOG" };
      }
    }
    const sumField = key => entries.reduce((acc, e) => acc + (typeof e[key] === "number" ? e[key] : 0), 0);
    return {
      source: "WINTETHER_TIMING_LOG",
      entries: entries.length,
      phases: phaseStats,
      slowestPhase,
      retries: sumField("retries"),
      prompts: sumField("prompts"),
      focusSwitches: sumField("focusSwitches"),
    };
  }
  if (fallbackPhases && Object.keys(fallbackPhases).length) {
    for (const [key, values] of Object.entries(fallbackPhases)) {
      const nums = values.filter(v => typeof v === "number" && Number.isFinite(v));
      if (!nums.length) continue;
      phaseStats[key] = { count: nums.length, medianMs: median(nums), p95Ms: percentile95(nums) };
      if (!slowestPhase || phaseStats[key].p95Ms > slowestPhase.p95Ms) {
        slowestPhase = { phase: key, medianMs: phaseStats[key].medianMs, p95Ms: phaseStats[key].p95Ms, source: "harness" };
      }
    }
  }
  return {
    source: Object.keys(phaseStats).length ? "harness" : "none",
    entries: 0,
    phases: phaseStats,
    slowestPhase,
    retries: 0,
    prompts: 0,
    focusSwitches: 0,
  };
}

function summarizeTrials(trials, timingEntries = [], fallbackPhases = null, { reportIndividualIfUnder20 = false } = {}) {
  const attempts = trials.length;
  const successes = trials.filter(t => t.ok);
  const failed = trials.filter(t => !t.ok);
  const failures = failed.length;
  const timeouts = failed.filter(t => t.timeout).length;
  const cancellations = failed.filter(t => t.cancellation).length;
  const durations = successes.map(t => t.elapsedMs);
  const tooFewForP95 = reportIndividualIfUnder20 && successes.length < 20;
  const timing = summarizeTimingLog(timingEntries, fallbackPhases);
  return {
    sampleSize: successes.length,
    attempts,
    failures,
    timeouts,
    cancellations,
    medianMs: median(durations),
    p95Ms: tooFewForP95 ? null : percentile95(durations),
    ...(tooFewForP95 ? { p95Note: "sampleSize < 20: individual consented runs reported instead of percentile", individualRuns: successes } : {}),
    slowestPhase: timing.slowestPhase,
    timing,
    ...(failures ? { errors: failed.map(f => ({ trial: f.trial, error: f.error, timeout: !!f.timeout, cancellation: !!f.cancellation })) } : {}),
  };
}

const contentText = result => (result?.content ?? []).filter(p => p.type === "text").map(p => p.text).join("\n");

function parseBenchmarksBaseline() {
  const path = join(root, "BENCHMARKS.md");
  if (!existsSync(path)) return { available: false, metrics: {} };
  const md = readFileSync(path, "utf8");
  const num = re => {
    const m = md.match(re);
    return m ? Number(m[1].replaceAll(",", "")) : null;
  };
  return {
    available: true,
    source: "BENCHMARKS.md",
    metrics: {
      initialToolTokens: num(/Current[^:]*:[^\n]*?(\d[\d,]*)\s+initial tool tokens/i) ?? num(/Initial tool definitions[^\n]*?\|\s*(\d[\d,]*)\s+tokens/i),
      warmDiscoveryP95Ms: num(/warm discovery p95\s+([\d.]+)\s*ms/i),
      clickMedianNativeTokens: num(/Locate and click a control\s*\|\s*([\d,.]+)\s*\|/i),
      clickMedianWintetherTokens: num(/Locate and click a control\s*\|\s*[\d,.]+\s*\|\s*([\d,.]+)\s*\|/i),
      clickReductionPercent: num(/Locate and click a control\s*\|\s*[\d,.]+\s*\|\s*[\d,.]+\s*\|\s*([\d.]+)%/i),
      formMedianNativeTokens: num(/Fill and submit a form\s*\|\s*([\d,.]+)\s*\|/i),
      formMedianWintetherTokens: num(/Fill and submit a form\s*\|\s*[\d,.]+\s*\|\s*([\d,.]+)\s*\|/i),
      formReductionPercent: num(/Fill and submit a form\s*\|\s*[\d,.]+\s*\|\s*[\d,.]+\s*\|\s*([\d.]+)%/i),
      combinedWorkflowReductionPercent: num(/Summed request and response tokens fell by\s+([\d.]+)%/i),
      clickMedianWintetherMs: num(/Median measured workflow time, Wintether \/ native\s*\|\s*([\d,.]+)\s*\/\s*[\d,.]+\s*ms/i),
      clickMedianNativeMs: num(/Median measured workflow time, Wintether \/ native\s*\|\s*[\d,.]+\s*\/\s*([\d,.]+)\s*ms/i),
    },
  };
}

function compareMetric(before, after, { lowerIsBetter = true } = {}) {
  if (typeof before !== "number" || typeof after !== "number" || !Number.isFinite(before) || !Number.isFinite(after)) {
    return { before: before ?? null, after: after ?? null, delta: null, deltaPercent: null, improved: null };
  }
  const delta = Number((after - before).toFixed(3));
  const deltaPercent = before !== 0 ? Number((((after - before) / before) * 100).toFixed(1)) : null;
  const improved = lowerIsBetter ? after <= before : after >= before;
  return { before, after, delta, deltaPercent, improved };
}

function discoverTrayExe(explicit) {
  if (explicit) {
    const resolved = resolve(explicit);
    return existsSync(resolved) ? resolved : null;
  }
  try {
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const primary = join(root, "dist", `wintether-${version}`, "runtime", "Wintether.exe");
    if (existsSync(primary)) return primary;
  } catch {}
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
  const staged = join(root, "native", "stage", "tray", "Wintether.exe");
  return existsSync(staged) ? staged : null;
}

function startDisposableDesktopWindow(title) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms;",
    "Add-Type -AssemblyName System.Drawing;",
    "$form = New-Object System.Windows.Forms.Form;",
    `$form.Text = ${JSON.stringify(title)};`,
    "$form.Width = 480; $form.Height = 260;",
    "$form.StartPosition = 'Manual'; $form.Location = New-Object System.Drawing.Point(80, 80);",
    "$box = New-Object System.Windows.Forms.TextBox;",
    "$box.Name = 'TransferDestination';",
    "$box.AccessibleName = 'Transfer Destination';",
    "$box.Multiline = $true;",
    "$box.SetBounds(16, 16, 430, 180);",
    "$form.Controls.Add($box);",
    "$form.Add_Shown({ $form.Activate(); [Console]::Out.WriteLine('READY') });",
    "[System.Windows.Forms.Application]::Run($form);",
  ].join(" ");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  const ready = new Promise((resolveReady, rejectReady) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => rejectReady(new Error(`Disposable desktop window timed out: ${stderr.slice(0, 200)}`)), 15_000);
    child.stdout.on("data", chunk => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("READY")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.once("error", err => { clearTimeout(timer); rejectReady(err); });
    child.once("exit", code => { clearTimeout(timer); rejectReady(new Error(`Disposable window exited (${code}): ${stderr.slice(0, 200)}`)); });
  });
  return {
    child,
    ready,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await Promise.race([once(child, "exit"), delay(2000)]).catch(() => {});
      }
    },
  };
}

function startUiaWorker(trayPid) {
  const script = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$pidCond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, ${Number(trayPid)})
$idCond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ExpandButton')
$actCond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'CurrentActivity')
$statusCond = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'Status')
$win = $null
function Find-TrayWin {
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
  foreach ($w in $wins) {
    if (-not $w.Current.IsOffscreen -and $w.Current.Name -eq 'Wintether activity') { return $w }
  }
  return $null
}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $line = $line.Trim()
  if (-not $line) { continue }
  if ($line -eq 'QUIT') { break }
  $parts = $line.Split('|', 2)
  $cmd = $parts[0]
  $arg = if ($parts.Length -gt 1) { $parts[1] } else { '' }
  try {
    if ($cmd -eq 'INIT') {
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt 10000) {
        $win = Find-TrayWin
        if ($win -ne $null) { break }
        Start-Sleep -Milliseconds 20
      }
      if ($win -eq $null) { throw 'Tray window not visible' }
      $w = [math]::Round($win.Current.BoundingRectangle.Width)
      [Console]::Out.WriteLine((@{ ok=$true; width=$w; elapsedMs=$sw.Elapsed.TotalMilliseconds } | ConvertTo-Json -Compress))
    } elseif ($cmd -eq 'WAIT_FEEDBACK') {
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $matched = $false
      while ($sw.ElapsedMilliseconds -lt 5000) {
        if ($win -eq $null) { $win = Find-TrayWin }
        if ($win -ne $null -and -not $win.Current.IsOffscreen) {
          if (-not $arg) { $matched = $true; break }
          $el = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $actCond)
          $st = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $statusCond)
          $txt = ($el.Current.Name + ' ' + $st.Current.Name)
          if ($txt -like "*$arg*" -or $st.Current.Name -like 'Working*') { $matched = $true; break }
        }
        Start-Sleep -Milliseconds 5
      }
      if (-not $matched) { throw 'Feedback not observed within 5000ms' }
      [Console]::Out.WriteLine((@{ ok=$true; elapsedMs=[math]::Round($sw.Elapsed.TotalMilliseconds, 3) } | ConvertTo-Json -Compress))
    } elseif ($cmd -eq 'OPEN') {
      if ($win -eq $null) { $win = Find-TrayWin }
      if ($win -eq $null) { throw 'Tray window missing' }
      $btn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      if ($btn -eq $null) { throw 'ExpandButton missing' }
      $beforeW = [math]::Round($win.Current.BoundingRectangle.Width)
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      $opened = $false
      while ($sw.ElapsedMilliseconds -lt 5000) {
        $curW = [math]::Round($win.Current.BoundingRectangle.Width)
        if ($curW -gt ($beforeW * 2)) { $opened = $true; break }
        Start-Sleep -Milliseconds 2
      }
      if (-not $opened) { throw "Panel width stayed at $beforeW" }
      [Console]::Out.WriteLine((@{ ok=$true; elapsedMs=[math]::Round($sw.Elapsed.TotalMilliseconds, 3); width=[math]::Round($win.Current.BoundingRectangle.Width) } | ConvertTo-Json -Compress))
    } elseif ($cmd -eq 'COLLAPSE') {
      if ($win -eq $null) { $win = Find-TrayWin }
      $btn = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      if ($btn -ne $null -and $btn.Current.Name -like 'Collapse*') {
        $btn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      }
      $sw = [System.Diagnostics.Stopwatch]::StartNew()
      while ($sw.ElapsedMilliseconds -lt 5000) {
        $curW = [math]::Round($win.Current.BoundingRectangle.Width)
        if ($curW -lt 150) { break }
        Start-Sleep -Milliseconds 15
      }
      [Console]::Out.WriteLine((@{ ok=$true; width=[math]::Round($win.Current.BoundingRectangle.Width) } | ConvertTo-Json -Compress))
    }
  } catch {
    [Console]::Out.WriteLine((@{ ok=$false; error=$_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const rl = createInterface({ input: child.stdout });
  const waiters = [];
  rl.on("line", line => {
    const resolve = waiters.shift();
    if (resolve) resolve(line);
  });
  const sendCmd = async (cmd, timeoutMs = 15_000) => {
    if (child.exitCode !== null) throw new Error("UIA worker exited");
    return new Promise((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => rejectCmd(new Error(`UIA command ${cmd} timed out after ${timeoutMs}ms`)), timeoutMs);
      waiters.push(line => {
        clearTimeout(timer);
        try {
          const parsed = JSON.parse(line);
          if (!parsed.ok) rejectCmd(new Error(parsed.error || `UIA command ${cmd} failed`));
          else resolveCmd(parsed);
        } catch (err) {
          rejectCmd(new Error(`Unparsable UIA response: ${line}`));
        }
      });
      child.stdin.write(cmd + "\n");
    });
  };
  return {
    sendCmd,
    async close() {
      try { child.stdin.write("QUIT\n"); child.stdin.end(); } catch {}
      rl.close();
      if (child.exitCode === null) {
        await Promise.race([once(child, "exit"), delay(1500)]);
        if (child.exitCode === null) child.kill();
      }
    },
  };
}

const config = parseConfig(process.argv.slice(2));
const scratchRoot = mkdtempSync(join(tmpdir(), "wintether-bench-suite-"));
const invocations = [];
const harness = { attempts: 0, failures: 0, timeouts: 0, cancellations: 0 };

function recordTrialFailure(trials, trialIndex, elapsedMs, error) {
  harness.failures++;
  const info = classifyFailure(error);
  if (info.isTimeout) harness.timeouts++;
  if (info.isCancellation) harness.cancellations++;
  trials.push({ trial: trialIndex, ok: false, elapsedMs: Number(elapsedMs.toFixed(3)), error: info.message, timeout: info.isTimeout, cancellation: info.isCancellation });
}

const runChildScript = (name, ...args) => {
  const started = performance.now();
  harness.attempts++;
  try {
    const stdout = execFileSync(process.execPath, [fileURLToPath(new URL(name, import.meta.url)), ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000,
    });
    const parsed = JSON.parse(stdout);
    invocations.push({ script: name, args, elapsedMs: Math.round(performance.now() - started), ok: true });
    return { ok: true, data: parsed };
  } catch (error) {
    harness.failures++;
    const info = classifyFailure(error);
    if (info.isTimeout) harness.timeouts++;
    if (info.isCancellation) harness.cancellations++;
    let parsed = null;
    if (error?.stdout) {
      try { parsed = JSON.parse(String(error.stdout)); } catch {}
    }
    invocations.push({ script: name, args, elapsedMs: Math.round(performance.now() - started), ok: false, error: info.message });
    return { ok: false, data: parsed, error: info };
  }
};

// --- Suite state collected for final JSON emission even on failures ---------
let discovery = null;
let coldLaunch = null;
let warmFind = null;
let warmObserve = null;
let warmClick = null;
let workflows = [];
let savedForm = null;
let browserToDesktopTransfer = null;
let panelOpen = null;
let activityFeedback = null;
let signedInRead = {
  status: "SKIPPED_OPTIONAL",
  reason: "Pass --signed-in to run consented signed-in read benchmark.",
  sampleSize: 0, attempts: 0, failures: 0, timeouts: 0, cancellations: 0, runs: [],
};
const suiteErrors = [];
let allTimingEntriesCount = 0;
let panelTimingEntriesCount = 0;

try {
  // 1. Discovery benchmark
  const discRes = runChildScript("./benchmark.mjs");
  discovery = discRes.ok ? discRes.data : { error: discRes.error?.message ?? "discovery failed" };
  if (!discRes.ok) suiteErrors.push(`discovery: ${discRes.error?.message}`);

  // 2. Cold launch (20 fresh sessions by default)
  {
    const trials = [];
    const coldTimingEntries = [];
    const connectTimes = [];
    const findTimes = [];
    for (let i = 0; i < config.cold; i++) {
      harness.attempts++;
      const trialHome = join(scratchRoot, `cold-${i}`);
      const trialLog = join(trialHome, "timing.jsonl");
      mkdtempSync; // already imported; use mkdirSync via writeFileSync parent? Let's ensure dir exists:
      const { mkdirSync } = await import("node:fs");
      mkdirSync(trialHome, { recursive: true });
      writeFileSync(join(trialHome, "settings.json"), JSON.stringify({ approvalMode: "full" }));
      const client = new Client({ name: "wintether-cold-bench", version: "1" });
      const started = performance.now();
      try {
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [hostCli, "mcp"],
          env: { ...process.env, WINTETHER_HOME: trialHome, WINTETHER_ALLOW_PERSONAL: "0", WINTETHER_TIMING_LOG: trialLog },
          stderr: "ignore",
        });
        await client.connect(transport);
        const connectedAt = performance.now();
        const res = await client.callTool({ name: "find", arguments: { kind: "windows", limit: 10 } }, undefined, { timeout: 30_000 });
        const finishedAt = performance.now();
        if (res.isError) throw new Error(contentText(res) || "cold find failed");
        const parsed = JSON.parse(contentText(res));
        if (!Array.isArray(parsed.windows)) throw new Error("cold find returned no windows array");
        const connectMs = connectedAt - started;
        const firstFindMs = finishedAt - connectedAt;
        const totalMs = finishedAt - started;
        connectTimes.push(connectMs);
        findTimes.push(firstFindMs);
        trials.push({
          trial: i + 1,
          ok: true,
          elapsedMs: Number(totalMs.toFixed(3)),
          connectMs: Number(connectMs.toFixed(3)),
          firstFindMs: Number(firstFindMs.toFixed(3)),
        });
      } catch (error) {
        recordTrialFailure(trials, i + 1, performance.now() - started, error);
      } finally {
        await client.close().catch(() => {});
        const { entries } = readJsonl(trialLog);
        coldTimingEntries.push(...entries);
        allTimingEntriesCount += entries.length;
        rmSync(trialHome, { recursive: true, force: true });
      }
    }
    coldLaunch = {
      ...summarizeTrials(trials, coldTimingEntries, { connectMs: connectTimes, firstFindMs: findTimes }),
      connectMedianMs: median(connectTimes),
      connectP95Ms: percentile95(connectTimes),
      firstFindMedianMs: median(findTimes),
      firstFindP95Ms: percentile95(findTimes),
    };
  }

  // 3. Warm find / observe / click (100 samples inside ONE persistent warm session)
  //    PLUS 5. Saved form (run_flow) inside persistent session
  {
    const warmHome = join(scratchRoot, "warm-session");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(warmHome, { recursive: true });
    writeFileSync(join(warmHome, "settings.json"), JSON.stringify({ approvalMode: "full" }));
    const warmLog = join(warmHome, "timing.jsonl");
    let logCursor = 0;

    const fixture = createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<title>Warm Benchmark Fixture</title><main>
        <h1>Warm Benchmark</h1>
        <p id="counter">Counter: 0</p>
        <button id="inc" onclick="window.__c=(window.__c||0)+1;document.getElementById('counter').textContent='Counter: '+window.__c;">Increment</button>
        <label for="reason">Reason</label><input id="reason">
        <button id="confirm-btn" onclick="document.getElementById('form-status').textContent='Confirmed with '+document.getElementById('reason').value">Confirm request</button>
        <p id="form-status">Ready</p>
        ${Array.from({ length: 12 }, (_, idx) => `<button>Item ${idx}</button>`).join("")}
      </main>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;

    const client = new Client({ name: "wintether-warm-bench", version: "1" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [hostCli, "mcp"],
        env: { ...process.env, WINTETHER_HOME: warmHome, WINTETHER_ALLOW_PERSONAL: "0", WINTETHER_TIMING_LOG: warmLog },
        stderr: "ignore",
      }));

      const managedRes = await client.callTool({
        name: "call",
        arguments: { name: "browser_session", args: { mode: "temporary", engine: "managed", headless: true } },
      }, undefined, { timeout: 60_000 });
      if (managedRes.isError) throw new Error(contentText(managedRes));
      const managed = JSON.parse(contentText(managedRes));
      const tab = managed.tabs[0].target;

      const navRes = await client.callTool({ name: "run", arguments: { target: tab, steps: [{ action: "navigate", args: { url: fixtureUrl } }] } }, undefined, { timeout: 30_000 });
      if (navRes.isError) throw new Error(contentText(navRes));
      // Warm up find, observe, and click once before sampling
      await client.callTool({ name: "find", arguments: { kind: "windows", limit: 10 } });
      const warmupObs = await client.callTool({ name: "observe", arguments: { target: tab, full: true } });
      let incRef = contentText(warmupObs).match(/^(m\d+:\d+) button "Increment"/m)?.[1];
      if (!incRef) throw new Error(`Missing Increment button ref in warmup:\n${contentText(warmupObs)}`);
      const warmupClick = await client.callTool({ name: "run", arguments: { target: tab, steps: [{ action: "click", ref: incRef }] } });
      incRef = contentText(warmupClick).match(/^(m\d+:\d+) button "Increment"/m)?.[1] ?? incRef;
      logCursor = readJsonl(warmLog, logCursor).nextLine;

      // 3a. Warm find (100 samples in same session)
      const findTrials = [];
      for (let i = 0; i < config.warm; i++) {
        harness.attempts++;
        const started = performance.now();
        try {
          const res = await client.callTool({ name: "find", arguments: { kind: "windows", limit: 10 } }, undefined, { timeout: 10_000 });
          if (res.isError) throw new Error(contentText(res));
          const data = JSON.parse(contentText(res));
          if (!Array.isArray(data.windows)) throw new Error("warm find missing windows");
          findTrials.push({ trial: i + 1, ok: true, elapsedMs: Number((performance.now() - started).toFixed(3)) });
        } catch (error) {
          recordTrialFailure(findTrials, i + 1, performance.now() - started, error);
        }
      }
      const findLog = readJsonl(warmLog, logCursor);
      logCursor = findLog.nextLine;
      allTimingEntriesCount += findLog.entries.length;
      warmFind = summarizeTrials(findTrials, findLog.entries);

      // 3b. Warm observe (100 samples in same session)
      const observeTrials = [];
      for (let i = 0; i < config.warm; i++) {
        harness.attempts++;
        const started = performance.now();
        try {
          const res = await client.callTool({ name: "observe", arguments: { target: tab, full: true } }, undefined, { timeout: 15_000 });
          if (res.isError) throw new Error(contentText(res));
          const txt = contentText(res);
          if (!txt.includes("Increment")) throw new Error("warm observe missing Increment control");
          incRef = txt.match(/^(m\d+:\d+) button "Increment"/m)?.[1] ?? incRef;
          observeTrials.push({ trial: i + 1, ok: true, elapsedMs: Number((performance.now() - started).toFixed(3)) });
        } catch (error) {
          recordTrialFailure(observeTrials, i + 1, performance.now() - started, error);
        }
      }
      const observeLog = readJsonl(warmLog, logCursor);
      logCursor = observeLog.nextLine;
      allTimingEntriesCount += observeLog.entries.length;
      warmObserve = summarizeTrials(observeTrials, observeLog.entries);

      // 3c. Warm click + observable confirmation (100 samples in same session)
      const clickTrials = [];
      let expectedCounter = 1; // warmup clicked once -> Counter: 1
      for (let i = 0; i < config.warm; i++) {
        harness.attempts++;
        const started = performance.now();
        try {
          expectedCounter++;
          const res = await client.callTool({ name: "run", arguments: { target: tab, steps: [{ action: "click", ref: incRef }] } }, undefined, { timeout: 15_000 });
          if (res.isError) throw new Error(contentText(res));
          const txt = contentText(res);
          if (!txt.includes(`Counter: ${expectedCounter}`)) {
            throw new Error(`Expected "Counter: ${expectedCounter}" in click confirmation, got:\n${txt.slice(0, 200)}`);
          }
          incRef = txt.match(/^(m\d+:\d+) button "Increment"/m)?.[1] ?? incRef;
          clickTrials.push({ trial: i + 1, ok: true, elapsedMs: Number((performance.now() - started).toFixed(3)) });
        } catch (error) {
          recordTrialFailure(clickTrials, i + 1, performance.now() - started, error);
          // Re-observe to recover ref if a click failed
          try {
            const obs = await client.callTool({ name: "observe", arguments: { target: tab, full: true } });
            incRef = contentText(obs).match(/^(m\d+:\d+) button "Increment"/m)?.[1] ?? incRef;
          } catch {}
        }
      }
      const clickLog = readJsonl(warmLog, logCursor);
      logCursor = clickLog.nextLine;
      allTimingEntriesCount += clickLog.entries.length;
      warmClick = summarizeTrials(clickTrials, clickLog.entries);

      // 4. Saved form (run_flow)
      const saveRes = await client.callTool({
        name: "call",
        arguments: {
          name: "save_flow",
          args: {
            site: "127.0.0.1",
            name: "Benchmark Saved Form",
            inputs: [{ name: "reason" }],
            steps: [
              { do: "open", url: fixtureUrl },
              { do: "type", name: "Reason", value: "{{reason}}" },
              { do: "click", name: "Confirm request" },
              { do: "wait", text: "Confirmed with {{reason}}" },
            ],
          },
        },
      }, undefined, { timeout: 15_000 });
      if (saveRes.isError) throw new Error(contentText(saveRes));
      logCursor = readJsonl(warmLog, logCursor).nextLine;

      const savedFormTrials = [];
      for (let i = 0; i < config.savedForm; i++) {
        harness.attempts++;
        const started = performance.now();
        try {
          const reasonVal = `BenchReason-${i + 1}`;
          const res = await client.callTool({
            name: "call",
            arguments: {
              name: "run_flow",
              target: tab,
              args: { site: "127.0.0.1", name: "Benchmark Saved Form", inputs: { reason: reasonVal } },
            },
          }, undefined, { timeout: 30_000 });
          if (res.isError) throw new Error(contentText(res));
          const flowResult = JSON.parse(contentText(res));
          if (flowResult.next !== null || flowResult.done?.length !== 4) {
            throw new Error(`Incomplete flow result: ${JSON.stringify(flowResult)}`);
          }
          savedFormTrials.push({ trial: i + 1, ok: true, elapsedMs: Number((performance.now() - started).toFixed(3)) });
        } catch (error) {
          recordTrialFailure(savedFormTrials, i + 1, performance.now() - started, error);
        }
      }
      const savedFormLog = readJsonl(warmLog, logCursor);
      logCursor = savedFormLog.nextLine;
      allTimingEntriesCount += savedFormLog.entries.length;
      savedForm = summarizeTrials(savedFormTrials, savedFormLog.entries);

      await client.callTool({ name: "call", arguments: { name: "end_session", target: managed.session } }).catch(() => {});
    } catch (error) {
      suiteErrors.push(`warm/saved-form session error: ${error.message}`);
      if (!warmFind) warmFind = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: error.message };
      if (!warmObserve) warmObserve = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: error.message };
      if (!warmClick) warmClick = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: error.message };
      if (!savedForm) savedForm = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: error.message };
    } finally {
      await client.close().catch(() => {});
      await new Promise(resolveServer => fixture.close(resolveServer));
    }
  }

  // 5. Paired browser workflows (click, form) via ./benchmark-workflow.mjs
  const totalTokens = (samples, key) => samples.reduce((sum, sample) => sum + (sample.tokens?.[key] ?? 0), 0);
  function runPairedWorkflow(scenario) {
    const before = { ...harness };
    const samples = [];
    const errors = [];
    for (let i = 0; i < config.workflows; i++) {
      const res = runChildScript("./benchmark-workflow.mjs", scenario);
      if (res.ok && res.data?.sameResult) {
        samples.push(res.data);
      } else {
        errors.push({ trial: i + 1, error: res.error?.message ?? res.data?.error ?? "sameResult was false" });
        if (res.ok && !res.data?.sameResult) {
          harness.failures++;
        }
      }
    }
    const delta = key => harness[key] - before[key];
    const nativeTok = totalTokens(samples, "native");
    const wtTok = totalTokens(samples, "wintether");
    const allPhases = samples.map(s => s.phases?.slowestPhase).filter(Boolean);
    let slowestPhase = null;
    for (const p of allPhases) {
      if (!slowestPhase || p.ms > slowestPhase.ms) slowestPhase = p;
    }
    return {
      workflow: samples[0]?.workflow ?? scenario,
      scenario,
      verifiedTasks: samples.length,
      repetitions: config.workflows,
      nativeMode: samples[0]?.nativeMode ?? "temporary, visible",
      wintetherMode: samples[0]?.wintetherMode ?? "temporary, visible",
      medianNativeTokens: median(samples.map(s => s.tokens.native)),
      medianWintetherTokens: median(samples.map(s => s.tokens.wintether)),
      medianNativeMs: median(samples.map(s => s.totalMs.native)),
      medianWintetherMs: median(samples.map(s => s.totalMs.wintether)),
      p95NativeMs: percentile95(samples.map(s => s.totalMs.native)),
      p95WintetherMs: percentile95(samples.map(s => s.totalMs.wintether)),
      attempts: delta("attempts"),
      failures: delta("failures"),
      timeouts: delta("timeouts"),
      cancellations: delta("cancellations"),
      slowestPhase,
      reductionPercent: nativeTok > 0 ? Math.round(1000 * (1 - wtTok / nativeTok)) / 10 : null,
      ...(errors.length ? { errors } : {}),
      samples,
    };
  }
  workflows = ["click", "form"].map(runPairedWorkflow);

  // 6. Browser-to-desktop transfer (3-row Unicode + empty cell table -> disposable desktop window)
  {
    const transferHome = join(scratchRoot, "transfer-session");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(transferHome, { recursive: true });
    writeFileSync(join(transferHome, "settings.json"), JSON.stringify({ approvalMode: "full" }));
    const transferLog = join(transferHome, "timing.jsonl");
    let logCursor = 0;

    const transferRows = [
      ["ID-01", "München — café", "ok"],
      ["ID-02", "Beta", ""],
      ["ID-03", "Gamma", "ready"],
    ];
    const tableServer = createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<title>Transfer Benchmark Table</title><main><h1>Records</h1>
        <table><thead><tr><th>ID</th><th>Label</th><th>Status</th></tr></thead>
        <tbody>${transferRows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></main>`);
    });
    tableServer.listen(0, "127.0.0.1");
    await once(tableServer, "listening");
    const tableUrl = `http://127.0.0.1:${tableServer.address().port}/`;
    const winTitle = `Wintether Suite Transfer ${randomUUID().slice(0, 8)}`;
    const desktopWin = startDisposableDesktopWindow(winTitle);
    const client = new Client({ name: "wintether-transfer-bench", version: "1" });
    const trials = [];
    const subPhases = { extractMs: [], desktopObserveMs: [], desktopSetMs: [], desktopConfirmMs: [] };

    try {
      await desktopWin.ready;
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [hostCli, "mcp"],
        env: { ...process.env, WINTETHER_HOME: transferHome, WINTETHER_ALLOW_PERSONAL: "0", WINTETHER_TIMING_LOG: transferLog },
        stderr: "ignore",
      }));

      const managedRes = await client.callTool({
        name: "call",
        arguments: { name: "browser_session", args: { mode: "temporary", engine: "managed", headless: true } },
      }, undefined, { timeout: 60_000 });
      if (managedRes.isError) throw new Error(contentText(managedRes));
      const managed = JSON.parse(contentText(managedRes));
      const tab = managed.tabs[0].target;
      const navRes = await client.callTool({ name: "run", arguments: { target: tab, steps: [{ action: "navigate", args: { url: tableUrl } }] } });
      if (navRes.isError) throw new Error(contentText(navRes));

      let winTarget = null;
      for (let attempt = 0; attempt < 15 && !winTarget; attempt++) {
        const winsRes = await client.callTool({ name: "find", arguments: { kind: "windows", limit: 50 } });
        if (!winsRes.isError) {
          winTarget = JSON.parse(contentText(winsRes)).windows.find(w => String(w.title ?? "").includes(winTitle))?.target ?? null;
        }
        if (!winTarget) await delay(250);
      }
      if (!winTarget) throw new Error("Disposable desktop window not discovered by find");
      logCursor = readJsonl(transferLog, logCursor).nextLine;

      for (let i = 0; i < config.transfer; i++) {
        harness.attempts++;
        const started = performance.now();
        try {
          const t0 = performance.now();
          const tablesRes = await client.callTool({ name: "call", arguments: { name: "browser_tables", target: tab } });
          if (tablesRes.isError) throw new Error(contentText(tablesRes));
          const tables = JSON.parse(contentText(tablesRes)).tables ?? [];
          const rows = tables[0]?.rows ?? [];
          if (rows.length !== 3) throw new Error(`Expected 3 table rows, got ${rows.length}`);
          const t1 = performance.now();

          const obs1 = await client.callTool({ name: "observe", arguments: { target: winTarget } });
          if (obs1.isError) throw new Error(contentText(obs1));
          const obsText = contentText(obs1);
          const snap = obsText.match(/Refs:\s*(s[0-9a-f]+)/i)?.[1];
          const rowNum = obsText.split("\n").find(l => /Transfer Destination/.test(l))?.match(/\[(\d+)\]/)?.[1];
          if (!snap || !rowNum) throw new Error(`Missing Transfer Destination ref in:\n${obsText.slice(0, 300)}`);
          const t2 = performance.now();

          const payload = rows.map(r => r.join(" | ")).join(` | run=${i + 1}; `);
          const setRes = await client.callTool({
            name: "act",
            arguments: { target: winTarget, action: "set", ref: `${snap}:${rowNum}`, args: { label: "Transfer Destination", value: payload } },
          });
          if (setRes.isError) throw new Error(contentText(setRes));
          const t3 = performance.now();

          const obs2 = await client.callTool({ name: "observe", arguments: { target: winTarget } });
          if (obs2.isError) throw new Error(contentText(obs2));
          const confirmed = contentText(obs2);
          if (!confirmed.includes("ID-01") || !confirmed.includes("ID-03") || !confirmed.includes("café") || !confirmed.includes(`run=${i + 1}`)) {
            throw new Error(`Transferred content missing from confirmation:\n${confirmed.slice(0, 300)}`);
          }
          const t4 = performance.now();

          subPhases.extractMs.push(t1 - t0);
          subPhases.desktopObserveMs.push(t2 - t1);
          subPhases.desktopSetMs.push(t3 - t2);
          subPhases.desktopConfirmMs.push(t4 - t3);
          trials.push({ trial: i + 1, ok: true, elapsedMs: Number((t4 - started).toFixed(3)) });
        } catch (error) {
          recordTrialFailure(trials, i + 1, performance.now() - started, error);
        }
      }

      await client.callTool({ name: "call", arguments: { name: "end_session", target: managed.session } }).catch(() => {});
    } catch (error) {
      recordTrialFailure(trials, trials.length + 1, 0, error);
      suiteErrors.push(`browserToDesktopTransfer: ${error.message}`);
    } finally {
      const transferLogRead = readJsonl(transferLog, logCursor);
      allTimingEntriesCount += transferLogRead.entries.length;
      browserToDesktopTransfer = summarizeTrials(trials, transferLogRead.entries, subPhases);
      await client.close().catch(() => {});
      await desktopWin.close();
      await new Promise(resolveServer => tableServer.close(resolveServer));
    }
  }

  // 7. Panel open & first rendered frame (CompositionTarget.Rendering) + activity feedback
  {
    const trayExe = discoverTrayExe(config.trayExe);
    if (!trayExe) {
      suiteErrors.push("Wintether.exe not found for panel timing benchmark");
      panelOpen = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: "Wintether.exe not found" };
      activityFeedback = { sampleSize: 0, attempts: 0, failures: 1, timeouts: 0, cancellations: 0, medianMs: null, p95Ms: null, error: "Wintether.exe not found" };
      harness.failures++;
    } else {
      const panelHome = join(scratchRoot, "panel-home");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(panelHome, { recursive: true });
      writeFileSync(join(panelHome, "settings.json"), JSON.stringify({ approvalMode: "approve", popupMotion: true }));
      const panelLog = join(panelHome, "panel-timing.jsonl");
      let panelCursor = 0;
      const hash = createHash("sha256").update(panelHome.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);

      const tray = spawn(trayExe, [], {
        env: { ...process.env, WINTETHER_HOME: panelHome, WINTETHER_PANEL_TIMING_LOG: panelLog },
        stdio: "ignore",
      });
      let socket = null;
      let uia = null;
      const feedbackTrials = [];
      const openTrials = [];
      const openUiaMs = [];
      const openFrameMs = [];
      const feedbackEntries = [];
      const openEntries = [];

      try {
        await once(tray, "spawn");
        for (let attempt = 0; attempt < 40; attempt++) {
          socket = createConnection("\\\\.\\pipe\\Wintether-" + hash);
          const swallow = () => {};
          socket.on("error", swallow);
          try {
            await once(socket, "connect");
            socket.off("error", swallow);
            break;
          } catch {
            socket.destroy();
            socket = null;
            await delay(100);
          }
        }
        if (!socket) throw new Error("Could not connect to Wintether.exe named pipe");

        const sendPipe = msg => socket.write(JSON.stringify(msg) + "\n");
        sendPipe({ type: "state", pid: process.pid, active: 1, activity: [], recording: false, sharing: false, lastActivity: Date.now() });
        uia = startUiaWorker(tray.pid);
        await uia.sendCmd("INIT");
        panelCursor = readJsonl(panelLog, panelCursor).nextLine;

        // 7a. Activity feedback trials
        for (let i = 0; i < config.panel; i++) {
          harness.attempts++;
          const opId = `bench-feedback-${i + 1}`;
          const label = `Task ${i + 1}`;
          const started = performance.now();
          try {
            sendPipe({
              type: "state",
              pid: process.pid,
              active: 1,
              activity: [{ tool: "observe", agent: "Bench", timestamp: Date.now() }],
              operations: [{ operationId: opId, phase: "running", label, completed: i + 1, total: config.panel }],
              recording: false,
              sharing: false,
              lastActivity: Date.now(),
            });
            const res = await uia.sendCmd(`WAIT_FEEDBACK|`);
            const logRead = readJsonl(panelLog, panelCursor);
            panelCursor = logRead.nextLine;
            panelTimingEntriesCount += logRead.entries.length;
            feedbackEntries.push(...logRead.entries);
            const loggedFrameMs = logRead.entries.map(e => e.elapsedMs ?? e.durationMs ?? e.firstFrameMs ?? e.feedbackMs ?? e.renderMs)
              .find(v => typeof v === "number" && Number.isFinite(v));
            const measuredMs = typeof loggedFrameMs === "number" ? loggedFrameMs : res.elapsedMs;
            feedbackTrials.push({
              trial: i + 1,
              ok: true,
              elapsedMs: Number(measuredMs.toFixed(3)),
              uiaObservedMs: res.elapsedMs,
              timingSource: typeof loggedFrameMs === "number" ? "CompositionTarget.Rendering" : "uia",
            });
          } catch (error) {
            recordTrialFailure(feedbackTrials, i + 1, performance.now() - started, error);
          }
        }

        // 7b. Panel open & first rendered frame trials
        for (let i = 0; i < config.panel; i++) {
          harness.attempts++;
          const started = performance.now();
          try {
            await uia.sendCmd("COLLAPSE");
            await delay(40);
            panelCursor = readJsonl(panelLog, panelCursor).nextLine;
            const res = await uia.sendCmd("OPEN");
            await delay(25);
            const logRead = readJsonl(panelLog, panelCursor);
            panelCursor = logRead.nextLine;
            panelTimingEntriesCount += logRead.entries.length;
            openEntries.push(...logRead.entries);
            const loggedFrameMs = logRead.entries.map(e => e.elapsedMs ?? e.durationMs ?? e.firstFrameMs ?? e.openMs ?? e.renderMs)
              .find(v => typeof v === "number" && Number.isFinite(v));
            const measuredMs = typeof loggedFrameMs === "number" ? loggedFrameMs : res.elapsedMs;
            openUiaMs.push(res.elapsedMs);
            if (typeof loggedFrameMs === "number") openFrameMs.push(loggedFrameMs);
            openTrials.push({
              trial: i + 1,
              ok: true,
              elapsedMs: Number(measuredMs.toFixed(3)),
              uiaObservedMs: res.elapsedMs,
              ...(typeof loggedFrameMs === "number" ? { firstFrameMs: loggedFrameMs } : {}),
              timingSource: typeof loggedFrameMs === "number" ? "CompositionTarget.Rendering" : "uia",
            });
          } catch (error) {
            recordTrialFailure(openTrials, i + 1, performance.now() - started, error);
          }
        }
      } catch (error) {
        recordTrialFailure(openTrials, openTrials.length + 1, 0, error);
        suiteErrors.push(`panel benchmark error: ${error.message}`);
      } finally {
        await uia?.close().catch(() => {});
        socket?.destroy();
        if (tray.pid && tray.exitCode === null && tray.signalCode === null) {
          tray.kill();
          await Promise.race([once(tray, "exit"), delay(3000)]).catch(() => {});
        }
      }

      activityFeedback = {
        ...summarizeTrials(feedbackTrials),
        timingSource: feedbackTrials.some(t => t.timingSource === "CompositionTarget.Rendering") ? "CompositionTarget.Rendering" : "uia",
        panelTimingLogEntries: feedbackEntries.length,
      };
      panelOpen = {
        ...summarizeTrials(openTrials, [], { uiaObservedMs: openUiaMs, ...(openFrameMs.length ? { firstFrameMs: openFrameMs } : {}) }),
        timingSource: openFrameMs.length ? "CompositionTarget.Rendering" : "uia",
        panelTimingLogEntries: openEntries.length,
      };
    }
  }

  // 8. Optional consented signed-in read mode (never automates browser-owned consent prompts)
  if (config.signedIn) {
    const browserCandidates = {
      chrome: [
        [process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"],
        [process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"],
        [process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"],
      ],
      opera: [
        [process.env.LOCALAPPDATA, "Programs", "Opera", "opera.exe"],
        [process.env.ProgramFiles, "Opera", "opera.exe"],
      ],
    };
    const chosenBrowser = config.personalBrowser ?? (["chrome", "opera"].find(b =>
      browserCandidates[b].filter(([r]) => r).map(p => join(...p)).some(existsSync)) ?? "chrome");
    const exe = config.personalExe ?? browserCandidates[chosenBrowser]
      ?.filter(([r]) => r).map(p => join(...p)).find(existsSync);
    const trayExe = discoverTrayExe(config.trayExe);
    if (!exe || !trayExe) {
      signedInRead = {
        status: "UNAVAILABLE",
        reason: !exe ? `Browser ${chosenBrowser} not found` : "Wintether.exe not found",
        sampleSize: 0, attempts: 0, failures: 0, timeouts: 0, cancellations: 0, runs: [],
      };
    } else {
      const personalHome = join(scratchRoot, "personal-home");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(personalHome, { recursive: true });
      writeFileSync(join(personalHome, "settings.json"), JSON.stringify({ approvalMode: "full", personalBrowser: true }));
      const personalLog = join(personalHome, "timing.jsonl");
      const titleNonce = "Wintether Bench Signed-In " + randomUUID().slice(0, 8);
      const personalServer = createServer((_, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<title>${titleNonce}</title><main><h1>${titleNonce}</h1>
          <table><tr><th>Key</th><td>Signed-in bench marker</td></tr></table></main>`);
      });
      personalServer.listen(0, "127.0.0.1");
      await once(personalServer, "listening");
      const origin = `http://127.0.0.1:${personalServer.address().port}`;
      const tray = spawn(trayExe, [], { env: { ...process.env, WINTETHER_HOME: personalHome }, stdio: "ignore", windowsHide: true });
      const client = new Client({ name: "wintether-signedin-bench", version: "1" });
      const trials = [];
      let browserChild = null;
      let tabTarget = null;
      let logCursor = 0;

      try {
        await once(tray, "spawn");
        const hash = createHash("sha256").update(personalHome.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
        const pipe = "\\\\.\\pipe\\Wintether-" + hash;
        const deadline = performance.now() + 10_000;
        for (;;) {
          const socket = createConnection(pipe);
          try {
            await once(socket, "connect");
            socket.end();
            break;
          } catch (error) {
            socket.destroy();
            if (tray.exitCode !== null || performance.now() >= deadline) {
              throw new Error("The signed-in benchmark could not connect to its approval tray.", { cause: error });
            }
            await delay(150);
          }
        }
        browserChild = spawn(exe, ["--new-window", origin], { cwd: dirname(exe), detached: true, stdio: "ignore" });
        await once(browserChild, "spawn");
        browserChild.unref();

        await client.connect(new StdioClientTransport({
          command: process.execPath,
          args: [hostCli, "mcp", "--allow-personal"],
          env: { ...process.env, WINTETHER_HOME: personalHome, WINTETHER_ALLOW_PERSONAL: "1", WINTETHER_TIMING_LOG: personalLog },
          stderr: "ignore",
        }));

        let win = null;
        for (let i = 0; i < 20 && !win; i++) {
          const listing = JSON.parse(contentText(await client.callTool({ name: "find", arguments: { kind: "windows", query: chosenBrowser, limit: 30 } })));
          win = listing.windows.find(w => String(w.title ?? "").includes(titleNonce));
          if (!win) await delay(400);
        }
        if (!win) throw new Error("Signed-in fixture window not found");

        console.error(`Waiting for signed-in ${chosenBrowser} consent for ${origin}`);
        const sessRes = await client.callTool({
          name: "call",
          arguments: { target: win.target, name: "browser_session", args: { mode: "personal", origin, delivery_mode: "foreground" } },
        }, undefined, { timeout: 180_000 });
        if (sessRes.isError) throw new Error(contentText(sessRes));
        const tabsRes = await client.callTool({ name: "find", arguments: { kind: "tabs", window: win.target } });
        if (tabsRes.isError) throw new Error(contentText(tabsRes));
        tabTarget = JSON.parse(contentText(tabsRes)).tabs?.[0]?.target;
        if (!tabTarget) throw new Error("No approved personal tab returned");
        logCursor = readJsonl(personalLog, logCursor).nextLine;

        for (let i = 0; i < config.signedInSamples; i++) {
          harness.attempts++;
          const started = performance.now();
          try {
            const readRes = await client.callTool({ name: "call", arguments: { name: "browser_tables", target: tabTarget } }, undefined, { timeout: 30_000 });
            if (readRes.isError) throw new Error(contentText(readRes));
            if (!contentText(readRes).includes("Signed-in bench marker")) {
              throw new Error("Signed-in read missing expected marker");
            }
            trials.push({ trial: i + 1, ok: true, elapsedMs: Number((performance.now() - started).toFixed(3)) });
          } catch (error) {
            recordTrialFailure(trials, i + 1, performance.now() - started, error);
          }
        }
      } catch (error) {
        recordTrialFailure(trials, trials.length + 1, 0, error);
        suiteErrors.push(`signedInRead: ${error.message}`);
      } finally {
        const pLog = readJsonl(personalLog, logCursor);
        allTimingEntriesCount += pLog.entries.length;
        await client.callTool({ name: "call", arguments: { name: "end_session" } }).catch(() => {});
        await client.close().catch(() => {});
        if (tray.pid && tray.exitCode === null) tray.kill();
        await new Promise(resolveServer => personalServer.close(resolveServer));
        signedInRead = {
          status: trials.some(t => t.ok) ? "MEASURED" : "FAILED",
          browser: chosenBrowser,
          ...summarizeTrials(trials, pLog.entries, null, { reportIndividualIfUnder20: true }),
        };
      }
    }
  }
} catch (error) {
  harness.failures++;
  suiteErrors.push(`fatal: ${error.message}`);
} finally {
  // Compute combined workflow stats & baseline comparisons & 7B target checks
  const allWorkflowSamples = workflows.flatMap(w => w.samples ?? []);
  const totalTok = key => allWorkflowSamples.reduce((sum, s) => sum + (s.tokens?.[key] ?? 0), 0);
  const combinedReduction = totalTok("native") > 0
    ? Math.round(1000 * (1 - totalTok("wintether") / totalTok("native"))) / 10
    : null;

  const baseline = parseBenchmarksBaseline();
  const clickWf = workflows.find(w => w.scenario === "click");
  const formWf = workflows.find(w => w.scenario === "form");
  const baselineComparison = {
    available: baseline.available,
    source: baseline.source ?? "BENCHMARKS.md",
    comparisons: {
      initialToolTokens: compareMetric(baseline.metrics.initialToolTokens, discovery?.initialToolTokens ?? null),
      warmDiscoveryP95Ms: compareMetric(baseline.metrics.warmDiscoveryP95Ms, discovery?.warmListToolsP95Ms ?? null),
      clickMedianWintetherTokens: compareMetric(baseline.metrics.clickMedianWintetherTokens, clickWf?.medianWintetherTokens ?? null),
      clickReductionPercent: compareMetric(baseline.metrics.clickReductionPercent, clickWf?.reductionPercent ?? null, { lowerIsBetter: false }),
      formMedianWintetherTokens: compareMetric(baseline.metrics.formMedianWintetherTokens, formWf?.medianWintetherTokens ?? null),
      formReductionPercent: compareMetric(baseline.metrics.formReductionPercent, formWf?.reductionPercent ?? null, { lowerIsBetter: false }),
      combinedWorkflowReductionPercent: compareMetric(baseline.metrics.combinedWorkflowReductionPercent, combinedReduction, { lowerIsBetter: false }),
      clickMedianWintetherMs: compareMetric(baseline.metrics.clickMedianWintetherMs, clickWf?.medianWintetherMs ?? null),
    },
  };

  const targetCheck = (name, measuredMs, targetMs, note) => ({
    target: `< ${targetMs} ms`,
    targetMs,
    measuredP95Ms: measuredMs ?? null,
    met: typeof measuredMs === "number" ? measuredMs < targetMs : null,
    ...(note ? { note } : {}),
  });

  const targets7B = {
    firstLocalResult: targetCheck("firstLocalResult", coldLaunch?.p95Ms, 1000, "Cold launch connect + first local find p95"),
    warmWindowLookup: targetCheck("warmWindowLookup", warmFind?.p95Ms, 50, "In-session warm find windows p95"),
    activityFeedback: targetCheck("activityFeedback", activityFeedback?.p95Ms, 50, `Tray activity feedback p95 (${activityFeedback?.timingSource ?? "n/a"})`),
    simpleClickConfirmation: targetCheck("simpleClickConfirmation", warmClick?.p95Ms, 100, "In-session click + observable change p95"),
    panelOpen: targetCheck("panelOpen", panelOpen?.p95Ms, 100, `Panel open p95 (${panelOpen?.timingSource ?? "n/a"})`),
    typicalObservation: targetCheck("typicalObservation", warmObserve?.p95Ms, 150, "In-session full observe p95"),
    confirmedEngineRecovery: {
      engineeringTarget: "< 2000 ms (7B)",
      releaseGate: "< 10000 ms (7D)",
      measuredMs: null,
      note: "Measured by scripts/perf-budget.mjs (2 s engineering target distinct from 10 s release gate).",
    },
  };

  // Slowest phase across all instrumented workloads
  const candidateSlowest = [
    coldLaunch?.slowestPhase && { workload: "coldLaunch", ...coldLaunch.slowestPhase },
    warmFind?.slowestPhase && { workload: "warmFind", ...warmFind.slowestPhase },
    warmObserve?.slowestPhase && { workload: "warmObserve", ...warmObserve.slowestPhase },
    warmClick?.slowestPhase && { workload: "warmClick", ...warmClick.slowestPhase },
    savedForm?.slowestPhase && { workload: "savedForm", ...savedForm.slowestPhase },
    browserToDesktopTransfer?.slowestPhase && { workload: "browserToDesktopTransfer", ...browserToDesktopTransfer.slowestPhase },
    panelOpen?.slowestPhase && { workload: "panelOpen", ...panelOpen.slowestPhase },
    ...workflows.map(w => w.slowestPhase && { workload: `workflow:${w.scenario}`, ...w.slowestPhase }),
  ].filter(Boolean);
  let overallSlowestPhase = null;
  for (const item of candidateSlowest) {
    const val = item.p95Ms ?? item.ms ?? 0;
    const cur = overallSlowestPhase ? (overallSlowestPhase.p95Ms ?? overallSlowestPhase.ms ?? 0) : -1;
    if (!overallSlowestPhase || val > cur) overallSlowestPhase = item;
  }

  const ok = harness.failures === 0 && suiteErrors.length === 0 &&
    (combinedReduction === null || combinedReduction >= 70);
  if (!ok) process.exitCode = 1;

  const summary = {
    ok,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    config,
    discovery,
    coldLaunch,
    warmFind,
    warmObserve,
    warmClick,
    savedForm,
    browserToDesktopTransfer,
    panelOpen,
    activityFeedback,
    signedInRead,
    verifiedTasks: allWorkflowSamples.length,
    reductionPercent: combinedReduction,
    workflows,
    baselineComparison,
    targets7B,
    measurement: {
      percentileDefinition: "p95 = sorted successful samples at one-based rank ceil(0.95*count)",
      attempts: harness.attempts,
      failures: harness.failures,
      timeouts: harness.timeouts,
      cancellations: harness.cancellations,
      slowestPhase: overallSlowestPhase,
      timingLogsConsumed: {
        wintetherTimingLogEntries: allTimingEntriesCount,
        wintetherPanelTimingLogEntries: panelTimingEntriesCount,
      },
      invocations,
      ...(suiteErrors.length ? { errors: suiteErrors } : {}),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
  rmSync(scratchRoot, { recursive: true, force: true });
}
