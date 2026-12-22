import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getEncoding } from "js-tiktoken";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Driver } from "../host/wintether-driver.js";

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

function parseArgs(argv) {
  let scenario = "click";
  let timingLogPath = process.env.WINTETHER_TIMING_LOG || null;
  let headless = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--timing-log") timingLogPath = argv[++i];
    else if (arg === "--headless") headless = true;
    else if (!arg.startsWith("-")) scenario = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!["click", "form", "saved-form", "transfer"].includes(scenario)) {
    throw new Error(`Unsupported workflow scenario: ${scenario}`);
  }
  return { scenario, timingLogPath, headless };
}

function readTimingLog(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") entries.push(parsed);
    } catch { /* ignore partial/corrupted lines */ }
  }
  return entries;
}

function summarizeTimingEntries(entries) {
  if (!entries.length) {
    return { available: false, count: 0, totals: {}, slowestPhase: null, retries: 0, prompts: 0, focusSwitches: 0 };
  }
  const totals = {};
  for (const key of PHASE_KEYS) {
    const nums = entries.map(e => e[key]).filter(v => typeof v === "number" && Number.isFinite(v));
    if (nums.length) totals[key] = Number(nums.reduce((a, b) => a + b, 0).toFixed(3));
  }
  let slowestPhase = null;
  for (const key of BREAKDOWN_PHASE_KEYS) {
    if (typeof totals[key] === "number" && (!slowestPhase || totals[key] > slowestPhase.ms)) {
      slowestPhase = { phase: key, ms: totals[key], source: "WINTETHER_TIMING_LOG" };
    }
  }
  const sumField = key => entries.reduce((acc, e) => acc + (typeof e[key] === "number" ? e[key] : 0), 0);
  return {
    available: true,
    count: entries.length,
    totals,
    slowestPhase,
    retries: sumField("retries"),
    prompts: sumField("prompts"),
    focusSwitches: sumField("focusSwitches"),
  };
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
  const ready = new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Disposable desktop window timed out: ${stderr.slice(0, 200)}`)), 15_000);
    child.stdout.on("data", chunk => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Disposable window exited early (${code}): ${stderr.slice(0, 200)}`)); });
  });
  return {
    child,
    ready,
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await Promise.race([once(child, "exit"), new Promise(r => setTimeout(r, 2000))]).catch(() => {});
      }
    },
  };
}

const { scenario, timingLogPath: requestedTimingLog, headless } = parseArgs(process.argv.slice(2));
const ownedHome = !process.env.WINTETHER_HOME;
const home = process.env.WINTETHER_HOME || mkdtempSync(join(tmpdir(), "wintether-bench-wf-"));
if (ownedHome) {
  writeFileSync(join(home, "settings.json"), JSON.stringify({ approvalMode: "full" }));
}
const timingLogFile = requestedTimingLog || join(home, "timing.jsonl");
const removeTimingLog = !requestedTimingLog && ownedHome;

const engine = new Driver();
const client = new Client({ name: "wintether-workflow-benchmark", version: "1" });
const session = "benchmark-" + randomUUID();
const form = scenario === "form" || scenario === "saved-form";
const isSavedForm = scenario === "saved-form";
const isTransfer = scenario === "transfer";
const expected = form ? "Confirmed with Local fixture reason" : "Confirmed";

const transferRows = [
  ["ROW-101", "München — café", "approved"],
  ["ROW-102", "Alpha", ""],
  ["ROW-103", "Omega", "ready"],
];

const fixture = createServer((_, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  if (isTransfer) {
    response.end(`<title>Transfer fixture</title><main><h1>Quarterly Table</h1>
      <table><thead><tr><th>ID</th><th>Label</th><th>Status</th></tr></thead>
      <tbody>${transferRows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></main>`);
    return;
  }
  const field = form ? '<label for="reason">Reason</label><input id="reason">' : "";
  const outcome = form ? "this.textContent='Confirmed with '+document.querySelector('#reason').value" :
    "this.textContent='Confirmed'";
  response.end(`<title>Workflow fixture</title><main><h1>Review request</h1>
    <p>Select the approved action.</p>
    ${Array.from({ length: 18 }, (_, index) => `<button>Information ${index}</button>`).join("")}
     ${field}<button onclick="${outcome}">Confirm request</button></main>`);
});

fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const url = `http://127.0.0.1:${fixture.address().port}/`;
const counts = { native: 0, wintether: 0 };
const elapsed = { native: 0, wintether: 0 };
const harnessPhaseMs = {};
const encoding = getEncoding("o200k_base");

function measure(name, invoke) {
  return async (tool, args, phaseName) => {
    const start = performance.now();
    const response = await invoke(tool, args);
    const dt = performance.now() - start;
    elapsed[name] += dt;
    if (name === "wintether" && phaseName) {
      harnessPhaseMs[phaseName] = (harnessPhaseMs[phaseName] ?? 0) + dt;
    }
    counts[name] += encoding.encode(JSON.stringify({ tool, args, response })).length;
    assert.ok(!response.isError, JSON.stringify(response.content));
    return response;
  };
}
const native = measure("native", (name, args) => engine.call(name, args));
const wrapped = measure("wintether", (name, args) => client.callTool({ name, arguments: args }));
const content = result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n");

let desktopWindow = null;
let output = null;
let failure = null;

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../host/wintether.js", import.meta.url))],
    env: {
      ...process.env,
      WINTETHER_HOME: home,
      WINTETHER_TIMING_LOG: timingLogFile,
    },
    stderr: "ignore",
  }));
  await engine.ready();

  if (isTransfer) {
    const winTitle = `Wintether Benchmark Transfer ${randomUUID().slice(0, 8)}`;
    desktopWindow = startDisposableDesktopWindow(winTitle);
    await desktopWindow.ready;

    // Native baseline transfer
    const prepared = await native("browser_prepare", { session, allow_launch: true, profile: { mode: "isolated_new" } });
    const windows = await native("list_windows", { pid: prepared.structuredContent.prepared_pid });
    const win = windows.structuredContent.windows[0];
    const initial = await native("get_browser_state", { session, pid: win.pid, window_id: win.window_id });
    const target = { session, target_id: initial.structuredContent.target_id, tab_id: initial.structuredContent.tabs[0].tab_id };
    await native("browser_navigate", { ...target, url });
    const browserState = await native("get_browser_state", { ...target, snapshot_format: "semantic_v2" });
    assert.ok(browserState.structuredContent.outline.includes("ROW-101"));
    const allWins = await native("list_windows", { app: "powershell" });
    const desktopTarget = allWins.structuredContent.windows.find(w => String(w.title ?? "").includes(winTitle));
    assert.ok(desktopTarget, "Native list_windows did not find disposable desktop fixture");
    const winState = await native("get_window_state", {
      pid: desktopTarget.pid, window_id: desktopTarget.window_id, tree_format: "elements", include_screenshot: false, max_elements: 50,
    });
    const boxEl = (winState.structuredContent.elements ?? []).find(el => el.label === "Transfer Destination");
    assert.ok(boxEl, "Native desktop observation did not find Transfer Destination");
    const nativeTsv = transferRows.map(r => r.join(" | ")).join("; ");
    await native("set_value", {
      pid: desktopTarget.pid, window_id: desktopTarget.window_id, element_token: boxEl.element_token, value: nativeTsv,
    });
    const afterWin = await native("get_window_state", {
      pid: desktopTarget.pid, window_id: desktopTarget.window_id, tree_format: "elements", include_screenshot: false, max_elements: 50,
    });
    assert.ok(JSON.stringify(afterWin.structuredContent).includes("ROW-101"));
    await native("end_session", { session });

    // Wintether transfer
    const managed = JSON.parse(content(await wrapped("call", {
      name: "browser_session", args: { mode: "temporary", engine: "managed", headless },
    }, "browserSessionMs")));
    const tab = managed.tabs[0].target;
    await wrapped("run", { target: tab, steps: [{ action: "navigate", args: { url } }] }, "navigateMs");
    const tableOut = JSON.parse(content(await wrapped("call", { name: "browser_tables", target: tab }, "extractMs")));
    const rows = tableOut.tables?.[0]?.rows ?? [];
    assert.equal(rows.length, 3, "Expected 3 extracted table rows");
    const tsv = rows.map(r => r.join(" | ")).join("; ");

    const foundWins = JSON.parse(content(await wrapped("find", { kind: "windows", limit: 40 }, "findWindowMs")));
    const wTarget = foundWins.windows.find(w => String(w.title ?? "").includes(winTitle));
    assert.ok(wTarget, "Wintether find did not locate disposable desktop fixture");
    const winObs = content(await wrapped("observe", { target: wTarget.target }, "desktopObserveMs"));
    const snap = winObs.match(/Refs:\s*(s[0-9a-f]+)/i)?.[1];
    const rowNum = winObs.split("\n").find(l => /Transfer Destination/.test(l))?.match(/\[(\d+)\]/)?.[1];
    assert.ok(snap && rowNum, `Could not resolve Transfer Destination in:\n${winObs}`);
    await wrapped("act", {
      target: wTarget.target, action: "set", ref: `${snap}:${rowNum}`, args: { label: "Transfer Destination", value: tsv },
    }, "desktopSetMs");
    const confirmedWin = content(await wrapped("observe", { target: wTarget.target }, "desktopConfirmMs"));
    assert.ok(confirmedWin.includes("ROW-101") && confirmedWin.includes("ROW-103") && confirmedWin.includes("café"),
      `Transferred table missing from desktop observation:\n${confirmedWin}`);
    await wrapped("call", { name: "end_session", target: managed.session }, "endSessionMs");

    const timingEntries = readTimingLog(timingLogFile);
    const phases = summarizeTimingEntries(timingEntries);
    if (!phases.slowestPhase) {
      let slowest = null;
      for (const [k, v] of Object.entries(harnessPhaseMs)) {
        if (!slowest || v > slowest.ms) slowest = { phase: k, ms: Number(v.toFixed(3)), source: "harness" };
      }
      phases.slowestPhase = slowest;
    }
    output = {
      ok: true,
      scenario,
      tokens: counts,
      totalMs: elapsed,
      reductionPercent: Math.round(1000 * (1 - counts.wintether / counts.native)) / 10,
      sameResult: true,
      nativeMode: "temporary, visible",
      wintetherMode: headless ? "temporary, headless" : "temporary, visible",
      phases,
      harnessPhaseMs,
      workflow: "Extract 3-row Unicode table from browser and transfer to desktop window",
    };
  } else {
    // Native paired baseline for click, form, saved-form
    const prepared = await native("browser_prepare", { session, allow_launch: true, profile: { mode: "isolated_new" } });
    const windows = await native("list_windows", { pid: prepared.structuredContent.prepared_pid });
    const window = windows.structuredContent.windows[0];
    const initial = await native("get_browser_state", { session, pid: window.pid, window_id: window.window_id });
    const target_id = initial.structuredContent.target_id;
    const tab_id = initial.structuredContent.tabs[0].tab_id;
    const target = { session, target_id, tab_id };
    await native("browser_navigate", { ...target, url });
    let before = await native("get_browser_state", { ...target, snapshot_format: "semantic_v2" });
    if (form) {
      const field = before.structuredContent.refs.find(item => item.name === "Reason");
      assert.ok(field, "The native form observation includes the labeled field");
      await native("browser_type", { ...target, ref: field.ref, text: "Local fixture reason", input_route: "dom_event" });
      before = await native("get_browser_state", { ...target, snapshot_format: "semantic_v2" });
    }
    const chosen = before.structuredContent.refs.find(item => item.name === "Confirm request");
    assert.ok(chosen);
    await native("browser_click", { ...target, ref: chosen.ref, input_route: "dom_event" });
    const after = await native("get_browser_state", { ...target, snapshot_format: "semantic_v2" });
    assert.ok(after.structuredContent.outline.includes(expected));
    await native("end_session", { session });

    const managed = JSON.parse(content(await wrapped("call", { name: "browser_session", args: {
      mode: "temporary", engine: "managed", headless,
    } }, "browserSessionMs")));
    const tab = managed.tabs[0].target;

    let responseTextTokens = null;
    if (isSavedForm) {
      await wrapped("call", {
        name: "save_flow",
        args: {
          site: "127.0.0.1",
          name: "Benchmark Saved Form",
          inputs: [{ name: "reason" }],
          steps: [
            { do: "open", url },
            { do: "type", name: "Reason", value: "{{reason}}" },
            { do: "click", name: "Confirm request" },
            { do: "wait", text: "Confirmed with {{reason}}" },
          ],
        },
      }, "saveFlowMs");
      const flowRun = JSON.parse(content(await wrapped("call", {
        name: "run_flow",
        target: tab,
        args: { site: "127.0.0.1", name: "Benchmark Saved Form", inputs: { reason: "Local fixture reason" } },
      }, "runFlowMs")));
      assert.equal(flowRun.next, null, JSON.stringify(flowRun));
      assert.equal(flowRun.done?.length, 4, JSON.stringify(flowRun));
    } else {
      let observed = content(await wrapped("run", { target: tab, steps: [{ action: "navigate", args: { url } }] }, "navigateMs"));
      if (form) {
        const field = observed.match(/^(m\d+:\d+) (?:input|textbox) "Reason"/m)?.[1];
        assert.ok(field, observed);
        const changed = content(await wrapped("run", { target: tab, steps: [{ action: "type", ref: field,
          args: { text: "Local fixture reason" } }] }, "typeMs"));
        if (!changed.endsWith("\nUnchanged")) observed = changed;
      }
      const reference = observed.match(/^(m\d+:\d+) button "Confirm request"/m)?.[1];
      assert.ok(reference, observed);
      const finished = content(await wrapped("run", { target: tab, steps: [{ action: "click", ref: reference }] }, "clickConfirmMs"));
      assert.ok(finished.includes(expected));
      const sample = (name, args) => client.callTool({ name, arguments: args }).then(result => {
        assert.ok(!result.isError, JSON.stringify(result.content));
        return content(result);
      });
      const typical = await sample("observe", { target: tab, full: true });
      const unchanged = await sample("observe", { target: tab });
      const info = typical.match(/^(m\d+:\d+) button "Information 0"/m)?.[1];
      assert.ok(info, typical);
      const acknowledgement = await sample("act", { target: tab, action: "click", ref: info });
      responseTextTokens = {
        typicalObservation: encoding.encode(typical).length,
        unchangedObservation: encoding.encode(unchanged).length,
        actionAcknowledgement: encoding.encode(acknowledgement).length,
      };
    }

    await wrapped("call", { name: "end_session", target: managed.session }, "endSessionMs");
    const timingEntries = readTimingLog(timingLogFile);
    const phases = summarizeTimingEntries(timingEntries);
    if (!phases.slowestPhase) {
      let slowest = null;
      for (const [k, v] of Object.entries(harnessPhaseMs)) {
        if (!slowest || v > slowest.ms) slowest = { phase: k, ms: Number(v.toFixed(3)), source: "harness" };
      }
      phases.slowestPhase = slowest;
    }
    output = {
      ok: true,
      scenario,
      tokens: counts,
      totalMs: elapsed,
      reductionPercent: Math.round(1000 * (1 - counts.wintether / counts.native)) / 10,
      sameResult: true,
      nativeMode: "temporary, visible",
      wintetherMode: headless ? "temporary, headless" : "temporary, visible",
      ...(responseTextTokens ? { responseTextTokens } : {}),
      phases,
      harnessPhaseMs,
      workflow: isSavedForm
        ? "Run saved form workflow (run_flow) with named input, confirm and close session"
        : form
          ? "Open fixture, fill the form, submit, verify result and close session"
          : "Open fixture, locate one control, click it, verify result and close session",
    };
  }
} catch (error) {
  failure = error;
  process.exitCode = 1;
} finally {
  await Promise.allSettled([
    client.close(),
    engine.close(),
    desktopWindow?.close() ?? Promise.resolve(),
  ]);
  await new Promise(resolve => fixture.close(resolve));
  const timingEntries = readTimingLog(timingLogFile);
  if (!output) {
    output = {
      ok: false,
      scenario,
      error: String(failure?.message ?? failure ?? "Unknown workflow error"),
      tokens: counts,
      totalMs: elapsed,
      sameResult: false,
      phases: summarizeTimingEntries(timingEntries),
      harnessPhaseMs,
    };
  }
  if (removeTimingLog) {
    rmSync(home, { recursive: true, force: true });
  } else if (ownedHome) {
    rmSync(home, { recursive: true, force: true });
  }
  console.log(JSON.stringify(output, null, 2));
}
