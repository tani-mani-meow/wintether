// Phase 8 performance budgets (see BENCHMARKS.md). Measures this machine:
// initial tool-definition tokens, warm discovery latency, idle host/engine
// working set + CPU, emergency-stop acknowledgement, and crash recovery.
// The 5-minute idle average is sampled over short windows here and
// reported as such, not claimed at full duration.
//
// Usage:
//   node scripts/perf-budget.mjs [--idle-seconds N] [--minutes N]
// Defaults keep the normal run fast (<~2 min): a 5 s idle sample.
// `--minutes 5` runs the full five-minute idle window the budget specifies.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getEncoding } from "js-tiktoken";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const USAGE = "Usage: node scripts/perf-budget.mjs [--idle-seconds N] [--minutes N]  (default --idle-seconds 5; --minutes 5 = full 300 s idle window)";
function parseIdleSeconds(argv) {
  let idleSeconds = 5, minutes = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { console.log(USAGE); process.exit(0); }
    else if (arg === "--idle-seconds") idleSeconds = Number(argv[++i]);
    else if (arg === "--minutes") minutes = Number(argv[++i]);
    else throw new Error(`Unknown argument ${arg}. ${USAGE}`);
  }
  const seconds = minutes !== null ? minutes * 60 : idleSeconds;
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`Idle duration must be positive. ${USAGE}`);
  return seconds;
}
const idleSeconds = parseIdleSeconds(process.argv.slice(2));
const fullFiveMinuteIdle = idleSeconds >= 300;

const root = resolve(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "wintether-perf-"));
const results = [];
const record = (metric, value, budget, pass) => { results.push({ metric, value, budget, pass }); console.log(`${pass ? "PASS" : "FAIL"} ${metric}: ${value} (budget: ${budget})`); };

function processInfo(pid) {
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-Process -Id ${pid} -ErrorAction Stop; [pscustomobject]@{ ws = $p.WorkingSet64; cpu = $p.CPU } | ConvertTo-Json -Compress`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const parsed = JSON.parse(out.trim());
    return { ws: parsed.ws, cpu: parsed.cpu };
  } catch { return null; }
}
const BROWSER_NAMES = new Set(["chrome.exe", "msedge.exe", "opera.exe", "brave.exe", "chromium.exe"]);
// The engine (wintether-engine.exe) is a direct child of the host, but so is
// conhost.exe; identify it by name, never by child order.
function enginePidOf(hostPid) {
  return allProcesses().find(p => p.ParentProcessId === hostPid &&
    String(p.Name).toLowerCase().includes("engine"))?.ProcessId ?? null;
}
function allProcesses() {
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-CimInstance Win32_Process | Select ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress`],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    const parsed = JSON.parse(out.trim());
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(p => p?.ProcessId);
  } catch { return []; }
}
// Per-process classification for this run: host and its descendants are owned
// by this run; Wintether.exe tray processes are system-wide (a pre-existing
// user tray is reported separately and excluded from the combined verdict).
function classifyProcesses(hostPid, enginePid) {
  const snapshot = allProcesses();
  const byParent = new Map();
  for (const p of snapshot) {
    const list = byParent.get(p.ParentProcessId) ?? [];
    list.push(p); byParent.set(p.ParentProcessId, list);
  }
  const descendants = [];
  const queue = [...(byParent.get(hostPid) ?? [])];
  while (queue.length) {
    const proc = queue.shift();
    descendants.push(proc);
    queue.push(...(byParent.get(proc.ProcessId) ?? []));
  }
  return {
    browser: descendants.filter(p => BROWSER_NAMES.has(String(p.Name).toLowerCase()) && p.ProcessId !== enginePid)
      .map(p => ({ pid: p.ProcessId, name: p.Name })),
    tray: snapshot.filter(p => String(p.Name).toLowerCase() === "wintether.exe")
      .map(p => ({ pid: p.ProcessId, name: p.Name })),
    descendants: descendants.map(p => p.ProcessId),
  };
}
// 7A percentile definition: sorted successful samples, one-based rank
// ceil(0.95 * count). Caller reports attempts/failures/timeouts/
// cancellations beside it; a fast failed call is a failed trial, not a sample.
function percentile95(successful) {
  if (!successful.length) return null;
  const sorted = [...successful].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1];
}
// A resolved MCP error response must fail recovery measurement: reject
// isError, structured refusals (status refused / ok false / refusal) and
// missing results (no text content and no structured content).
function mcpResultProblem(result) {
  if (!result || typeof result !== "object") return "missing MCP result";
  if (result.isError) return "MCP result isError";
  const structured = result.structuredContent;
  if (structured?.status === "refused" || structured?.ok === false || structured?.refusal) {
    return "structured refusal";
  }
  const text = result.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
  if (!text && !structured) return "missing MCP result content";
  try {
    const parsed = JSON.parse(text);
    if (parsed?.status === "refused" || parsed?.ok === false || parsed?.refusal) return "structured refusal in result text";
  } catch {}
  return null;
}
const mb = bytes => bytes === null || bytes === undefined ? null : Number((bytes / 1024 / 1024).toFixed(1));
function workingSetMb(pid) { const info = processInfo(pid); return info ? mb(info.ws) : null; }

const transport = new StdioClientTransport({
  command: process.execPath, args: [join(root, "host", "wintether.js"), "mcp"],
  env: { ...process.env, WINTETHER_HOME: home }, stderr: "ignore",
});
const client = new Client({ name: "wintether-perf-budget", version: "1" });
try {
  await client.connect(transport);
  const hostPid = transport.pid;
  const listed = await client.listTools();
  const tokens = getEncoding("o200k_base").encode(JSON.stringify(listed.tools)).length;
  record("initial tool-definition tokens (o200k_base)", tokens, "< 2000", tokens < 2000);

  const samples = [];
  const discoveryStats = { attempts: 0, failures: 0, timeouts: 0, cancellations: 0 };
  for (let i = 0; i < 50; i++) {
    discoveryStats.attempts++;
    const started = performance.now();
    try {
      await client.listTools();
      samples.push(performance.now() - started);
    } catch (error) {
      discoveryStats.failures++;
      if (error?.name === "TimeoutError" || /timed?\s?out|timeout/i.test(error?.message ?? "")) discoveryStats.timeouts++;
      else if (error?.name === "AbortError" || error?.name === "CanceledError" || error?.code === "ERR_CANCELED") discoveryStats.cancellations++;
    }
  }
  const p95 = percentile95(samples);
  record("warm discovery p95",
    `${p95 === null ? "n/a" : `${p95.toFixed(2)} ms`} (attempts=${discoveryStats.attempts} failures=${discoveryStats.failures} timeouts=${discoveryStats.timeouts} cancellations=${discoveryStats.cancellations})`,
    "< 10 ms over successful samples, no failed trials",
    p95 !== null && p95 < 10 && discoveryStats.failures === 0);

  // Force engine spawn: the engine connects lazily on the first
  // driver-backed call, so issue one (tools discovery alone may not).
  await client.callTool({ name: "tools", arguments: { name: "browser_session" } }, undefined, { timeout: 60_000 });
  try { await client.callTool({ name: "call", arguments: { name: "check_permissions", args: {} } }, undefined, { timeout: 30_000 }); } catch {}
  await delay(1000);
  const enginePid = enginePidOf(hostPid);
  const hostInfo = processInfo(hostPid);
  const engineInfo = enginePid ? processInfo(enginePid) : null;
  const hostMb = hostInfo ? hostInfo.ws / 1024 / 1024 : null;
  record("idle MCP host working set", hostMb === null ? "n/a" : `${hostMb.toFixed(1)} MB`, "< 150 MB", hostMb !== null && hostMb < 150);

  // Per-process working sets, reported independently. Tray is
  // system-wide Wintether.exe (may be a pre-existing user tray, not this run);
  // browser processes are descendants of this host other than the engine.
  const classified = classifyProcesses(hostPid, enginePid);
  const processes = {
    host: { pid: hostPid, workingSetMb: mb(hostInfo?.ws) },
    engine: { pid: enginePid ?? null, workingSetMb: mb(engineInfo?.ws) },
    tray: classified.tray.map(p => ({ ...p, workingSetMb: workingSetMb(p.pid) })),
    browser: classified.browser.map(p => ({ ...p, workingSetMb: workingSetMb(p.pid) })),
  };
  console.log(`INFO engine working set: ${processes.engine.workingSetMb === null ? "n/a" : `${processes.engine.workingSetMb.toFixed(1)} MB`}`);
  console.log(`INFO tray working sets (system-wide Wintether.exe, not spawned by this run): ${processes.tray.length ? processes.tray.map(p => `${p.pid}=${p.workingSetMb ?? "n/a"} MB`).join(", ") : "none found"}`);
  console.log(`INFO browser working sets (descendants of this host): ${processes.browser.length ? processes.browser.map(p => `${p.name} ${p.pid}=${p.workingSetMb ?? "n/a"} MB`).join(", ") : "n/a (no browser descendant of this host in this run)"}`);

  // Idle CPU: sampled loop (~1 s cadence) over the configured window; the
  // average uses first/last cumulative CPU counters over the measured span.
  // Combined = host + engine + owned browser descendants. A short window is
  // a sample only and does not prove the five-minute budget.
  const cores = Number(process.env.NUMBER_OF_PROCESSORS || 8);
  const cpuPids = [
    { group: "host", pid: hostPid },
    ...(enginePid ? [{ group: "engine", pid: enginePid }] : []),
    ...processes.browser.map(p => ({ group: "browser", pid: p.pid })),
  ];
  const cpuSamples = [];
  const sampleCpu = () => {
    const entry = { at: performance.now(), cpu: {} };
    for (const { pid } of cpuPids) entry.cpu[pid] = processInfo(pid)?.cpu ?? null;
    cpuSamples.push(entry);
  };
  sampleCpu();
  const idleDeadline = performance.now() + idleSeconds * 1000;
  while (performance.now() < idleDeadline) {
    await delay(Math.min(1000, Math.max(0, idleDeadline - performance.now())));
    if (performance.now() >= idleDeadline) break;
    sampleCpu();
  }
  sampleCpu();
  const first = cpuSamples[0], last = cpuSamples[cpuSamples.length - 1];
  const windowSeconds = Math.max(0.001, (last.at - first.at) / 1000);
  const pctFor = pids => {
    let delta = 0, ok = false;
    for (const pid of pids) {
      if (first.cpu[pid] !== null && last.cpu[pid] !== null && first.cpu[pid] !== undefined && last.cpu[pid] !== undefined) {
        delta += Math.max(0, last.cpu[pid] - first.cpu[pid]); ok = true;
      }
    }
    return ok ? (delta / (windowSeconds * cores)) * 100 : null;
  };
  const idleCpuByGroup = {
    host: pctFor(cpuPids.filter(p => p.group === "host").map(p => p.pid)),
    engine: pctFor(cpuPids.filter(p => p.group === "engine").map(p => p.pid)),
    browser: pctFor(cpuPids.filter(p => p.group === "browser").map(p => p.pid)),
  };
  const cpuPct = pctFor(cpuPids.map(p => p.pid));
  console.log(`INFO idle CPU by process over ${windowSeconds.toFixed(1)} s (${cpuSamples.length} samples): host=${idleCpuByGroup.host?.toFixed(3) ?? "n/a"}% engine=${idleCpuByGroup.engine?.toFixed(3) ?? "n/a"}% browser=${idleCpuByGroup.browser?.toFixed(3) ?? "n/a"}%`);
  record(
    fullFiveMinuteIdle ? "idle combined CPU (5-minute average)" : `idle combined CPU (${idleSeconds}s sample, NOT the 5-minute average)`,
    cpuPct === null ? "n/a" : `${cpuPct.toFixed(3)}%`,
    fullFiveMinuteIdle ? "< 1% averaged over five minutes" : "< 1% (5-minute budget; short sample only)",
    cpuPct !== null && cpuPct < 1);

  // Crash recovery first (the stop test below tears the session down).
  // Record the test-owned engine PID, kill it, confirm it exited, then
  // require a DIFFERENT live PID, a successful MCP result (a resolved
  // isError or structured refusal fails) and a fixture read with the
  // expected marker through the respawned engine. recoveryMs ends when the
  // new PID and successful MCP result are confirmed; the fixture read is a
  // further confirmation gate whose duration is reported separately. The
  // 10 s budget is the release budget; the 7B 2 s target is reported beside
  // it as an engineering target, never as the pass/fail gate.
  const recoveryPhases = [];
  let recoveryStart = performance.now();
  const phaseAt = () => Math.round(performance.now() - recoveryStart);
  let recoveryMs = null, fixtureMs = null, recoveryDetail = "";
  const killedPid = enginePidOf(hostPid) ?? enginePid;
  let fixtureServer = null;
  try {
    if (!killedPid) {
      recoveryDetail = "no test-owned engine PID recorded before kill";
    } else {
      const fixtureMarker = "WINTETHER-RECOVERY-FIXTURE-OK";
      fixtureServer = createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end(`<title>Recovery fixture</title><main><h1>${fixtureMarker}</h1></main>`);
      });
      fixtureServer.listen(0, "127.0.0.1");
      await once(fixtureServer, "listening");
      const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;
      const mcpText = result => result?.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";

      recoveryStart = performance.now();
      let killError = null;
      try { execFileSync("taskkill", ["/F", "/PID", String(killedPid)], { stdio: "ignore" }); }
      catch (error) { killError = error; }
      recoveryPhases.push({ phase: "kill-issued", atMs: phaseAt() });
      if (killError) {
        recoveryDetail = `taskkill of engine ${killedPid} failed`;
      } else {
        let exited = false;
        const exitDeadline = performance.now() + 5000;
        while (performance.now() < exitDeadline && !exited) {
          exited = !allProcesses().some(p => p.ProcessId === killedPid);
          if (!exited) await delay(25);
        }
        recoveryPhases.push({ phase: "exit-confirmed", atMs: phaseAt(), ok: exited });
        if (!exited) {
          recoveryDetail = `engine ${killedPid} did not exit after kill`;
        } else {
          let result = null, callError = null;
          try {
            result = await client.callTool({ name: "call", arguments: { name: "check_permissions", args: {} } }, undefined, { timeout: 30_000 });
          } catch (error) { callError = error; }
          const problem = callError ? `recovery MCP call threw: ${callError.message}` : mcpResultProblem(result);
          recoveryPhases.push({ phase: "mcp-result", atMs: phaseAt(), ok: !problem });
          if (problem) {
            recoveryDetail = problem;
          } else {
            let newPid = null;
            const pidDeadline = performance.now() + 2000;
            while (performance.now() < pidDeadline && newPid === null) {
              const candidate = enginePidOf(hostPid);
              if (candidate && candidate !== killedPid && processInfo(candidate)) newPid = candidate;
              else await delay(25);
            }
            recoveryPhases.push({ phase: "new-pid", atMs: phaseAt(), ok: newPid !== null, pid: newPid, previousPid: killedPid });
            if (!newPid) {
              recoveryDetail = "no different live engine PID after recovery call";
            } else {
              recoveryMs = performance.now() - recoveryStart;
              const fixtureStart = performance.now();
              try {
                // Verify the respawned native engine itself responds cleanly
                // to a live query before running the managed browser fixture check.
                const nativeRead = await client.callTool({ name: "find", arguments: { kind: "windows", limit: 5 } }, undefined, { timeout: 30_000 });
                const nativeProblem = mcpResultProblem(nativeRead);
                if (nativeProblem) throw new Error(`respawned native engine read: ${nativeProblem}`);
                recoveryPhases.push({ phase: "native-read", atMs: phaseAt(), ok: true });
                const sessionResult = await client.callTool({ name: "call", arguments: {
                  name: "browser_session", args: { mode: "temporary", engine: "managed", headless: true },
                } }, undefined, { timeout: 60_000 });
                const sessionProblem = mcpResultProblem(sessionResult);
                if (sessionProblem) throw new Error(`browser_session: ${sessionProblem}`);
                const managed = JSON.parse(mcpText(sessionResult));
                const tabTarget = managed.tabs?.[0]?.target;
                if (!managed.session || !tabTarget) throw new Error("browser_session result missing session/tab target");
                try {
                  const navigated = await client.callTool({ name: "run", arguments: {
                    target: tabTarget, steps: [{ action: "navigate", args: { url: fixtureUrl } }],
                  } }, undefined, { timeout: 60_000 });
                  const navProblem = mcpResultProblem(navigated);
                  if (navProblem) throw new Error(`fixture navigate: ${navProblem}`);
                  const observed = await client.callTool({ name: "observe", arguments: { target: tabTarget, full: true } }, undefined, { timeout: 60_000 });
                  const obsProblem = mcpResultProblem(observed);
                  if (obsProblem) throw new Error(`fixture observe: ${obsProblem}`);
                  if (!mcpText(observed).includes(fixtureMarker)) {
                    throw new Error(`fixture marker missing from observation: ${mcpText(observed).slice(0, 200)}`);
                  }
                } finally {
                  try {
                    await client.callTool({ name: "call", arguments: { name: "end_session", target: managed.session } }, undefined, { timeout: 30_000 });
                  } catch {}
                }
                fixtureMs = performance.now() - fixtureStart;
                recoveryPhases.push({ phase: "fixture-read", atMs: phaseAt(), ok: true, fixtureMs: Math.round(fixtureMs) });
              } catch (error) {
                fixtureMs = performance.now() - fixtureStart;
                recoveryPhases.push({ phase: "fixture-read", atMs: phaseAt(), ok: false, fixtureMs: Math.round(fixtureMs) });
                recoveryDetail = `fixture read failed: ${error.message}`;
              }
            }
          }
        }
      }
    }
  } finally {
    if (fixtureServer) await new Promise(resolve => fixtureServer.close(resolve));
  }
  record("crash recovery (engine killed)",
    recoveryMs === null
      ? `failed${recoveryDetail ? ` (${recoveryDetail})` : ""}`
      : `${recoveryMs.toFixed(0)} ms to new engine + MCP success; fixture read ${fixtureMs === null ? "not reached" : `${fixtureMs.toFixed(0)} ms`}${recoveryDetail ? `; ${recoveryDetail}` : ""}`,
    "< 10000 ms (release budget); 2 s is the separate 7B engineering target",
    recoveryMs !== null && recoveryMs < 10000 && !recoveryDetail);
  console.log(`INFO recovery phases (monotonic ms from kill): ${recoveryPhases.map(p => `${p.phase}@${p.atMs}ms${p.pid ? ` pid=${p.pid}` : ""}${p.ok === false ? " FAILED" : ""}`).join(" -> ") || "none"}`);
  console.log(`INFO proposed 2 s target (7B engineering target, NOT the release gate): ${recoveryMs !== null && recoveryMs < 2000 ? "met" : "not met"}${recoveryMs === null ? "" : ` (${(recoveryMs / 1000).toFixed(2)} s confirmed engine recovery)`}`);

  // Emergency stop acknowledgement: time from stop flag to session-status removal.
  const statusFile = join(home, "sessions", `${hostPid}.json`);
  const stopAt = performance.now();
  writeFileSync(join(home, "stop"), "");
  let ackMs = null;
  for (let i = 0; i < 200 && ackMs === null; i++) {
    if (!existsSync(statusFile)) ackMs = performance.now() - stopAt;
    else await delay(10);
  }
  record("emergency-stop acknowledgement", ackMs === null ? "timeout" : `${ackMs.toFixed(0)} ms`, "< 1000 ms", ackMs !== null && ackMs < 1000);
  try { unlinkSync(join(home, "stop")); } catch {}

  console.log(fullFiveMinuteIdle
    ? "NOTE: full 5-minute idle average run above. WS values are point samples."
    : `NOTE: full 5-minute idle average NOT RUN (idle sampled ${idleSeconds}s only); re-run with --minutes 5 for the 5-minute average. CPU/WS are short-window samples.`);
  if (results.some(r => !r.pass)) process.exitCode = 1;
} finally {
  try { await client.close(); } catch {}
  rmSync(home, { recursive: true, force: true });
}
