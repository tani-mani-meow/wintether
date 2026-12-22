// Phase 4 managed-browser resilience evidence:
// navigation interruptions, dialogs, browser crashes, profile locking,
// simultaneous sessions, downloads, pop-ups and cleanup.
//
// Exercises resilience areas the fixture in test/wintether.test.mjs does not
// cover, using only the public MCP host surface (browser_session / act /
// call / observe / find) plus, for crash injection only, killing the exact
// browser main process identified by its --user-data-dir under our temp HOME.
// Areas that cannot be exercised through the public surface are reported as
// SKIP with a reason, never as PASS.
//
// Usage: node scripts/check-managed-resilience.mjs [--browser=chrome|opera|msedge]
//        WINTETHER_MANAGED_HEADED=1 for a visible (non-headless) run.
// Exit code: 1 if any area FAILs, 0 otherwise (SKIPs are reported, not fatal).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execAsync = promisify(execFile);
const cli = fileURLToPath(new URL("../host/wintether.js", import.meta.url));
const browserArg = process.argv.slice(2).find(arg => arg.startsWith("--browser="))?.slice("--browser=".length);
const browser = browserArg ?? process.env.WINTETHER_TEST_MANAGED_BROWSER ?? "chrome";
if (!["chrome", "opera", "msedge"].includes(browser)) {
  throw new Error("--browser must be chrome, opera or msedge.");
}
const headless = process.env.WINTETHER_MANAGED_HEADED !== "1";
const OVERALL_MS = 10 * 60_000;
setTimeout(() => { console.error("RESULT area=overall status=FAIL detail=overall watchdog timeout"); process.exit(2); }, OVERALL_MS).unref();

class Skip extends Error {}

// ---------------------------------------------------------------- fixture
function page(name, extra = "") {
  return `<title>Resilience ${name}</title><main><h1>Resilience ${name}</h1>${extra}</main>`;
}
const mainPage = page("main", `
  <button id="confirm-btn" onclick="document.getElementById('confirm-result').textContent='Confirmed: '+confirm('Proceed?')">Ask confirm</button>
  <span id="confirm-result"></span>
  <button id="prompt-btn" onclick="document.getElementById('prompt-result').textContent='Prompted: '+prompt('Name?','default')">Ask prompt</button>
  <span id="prompt-result"></span>
  <button id="alert-btn" onclick="alert('Test alert')">Open alert</button>
  <button id="popup-btn" onclick="window.open('/popup','_blank')">Open popup</button>
  <button id="popup-auto-btn" onclick="window.open('/popup-auto','_blank')">Open auto popup</button>
  <button id="batch-inc" onclick="const el=document.getElementById('batch-count');el.textContent=String(Number(el.textContent)+1)">Batch step</button>
  <span id="batch-count">0</span>
  <a id="abort-link" href="/abort-download">Abort download</a>
  <a id="slow-link" href="/slow-download">Slow download</a>`);
const fixture = createServer((req, res) => {
  req.on("error", () => {});
  res.on("error", () => {});
  const { pathname } = new URL(req.url, "http://127.0.0.1");
  const send = (status, type, body, headers = {}) => {
    res.writeHead(status, { "content-type": type, "content-length": Buffer.byteLength(body), ...headers });
    res.end(body);
  };
  if (pathname === "/slow-batch") {
    const timer = setTimeout(() => {
      if (!res.destroyed && !res.writableEnded) {
        send(200, "text/html", page("slow-batch", "<p>SlowBatchMarker</p>"));
      }
    }, 1500);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  if (pathname === "/abort-download") {
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="aborted.bin"',
      "content-length": 1_000_000,
    });
    res.write(Buffer.alloc(4096, 0x61));
    const timer = setTimeout(() => req.socket.destroy(), 150);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  if (pathname === "/slow-download") {
    const chunk = Buffer.alloc(4096, 0x62);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="slow.bin"',
      "content-length": chunk.length * 16,
    });
    let sent = 0;
    const timer = setInterval(() => {
      sent++;
      if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
      res.write(chunk);
      if (sent >= 16) { clearInterval(timer); res.end(); }
    }, 250);
    res.on("close", () => clearInterval(timer));
    return;
  }
  if (pathname === "/popup") return send(200, "text/html", page("popup", "<p>Popup marker</p>"));
  if (pathname === "/popup-auto") {
    return send(200, "text/html", page("popup-auto",
      "<p>Auto popup marker</p><script>setTimeout(() => window.close(), 400)</script>"));
  }
  if (pathname === "/a") return send(200, "text/html", page("alpha", "<p>SessionAlphaMarker</p>"));
  if (pathname === "/b") return send(200, "text/html", page("beta", "<p>SessionBetaMarker</p>"));
  if (pathname === "/crash") return send(200, "text/html", page("crash", "<p>CrashMarker</p>"));
  return send(200, "text/html", mainPage);
});

// ------------------------------------------------------------------- client
let home;
let client;
let base;
async function mcpCall(name, args, timeout = 30_000) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
  const body = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  return { body, isError: Boolean(result.isError) };
}
const callCap = (name, target, args = {}, timeout) => mcpCall("call", { name, target, args }, timeout);
const act = (target, action, args = {}, timeout) => mcpCall("act", { target, action, args }, timeout);
// full:true everywhere: a plain observe may answer "Unchanged", which
// carries no content to assert on.
const observe = (target, args = {}, timeout) => mcpCall("observe", { target, full: true, ...args }, timeout);
async function textOf(target) {
  const body = expectOk(await callCap("browser_text", target, { limit: 4000 }), "browser_text");
  return parse(body)?.text ?? body;
}
function parse(body) { try { return JSON.parse(body); } catch { return null; } }
function expectOk(result, what) {
  assert.equal(result.isError, false, `${what} failed: ${result.body.slice(0, 400)}`);
  return result.body;
}
function expectError(result, pattern, what) {
  assert.equal(result.isError, true, `${what} unexpectedly succeeded: ${result.body.slice(0, 400)}`);
  if (pattern) assert.match(result.body, pattern, `${what} error did not match ${pattern}: ${result.body.slice(0, 400)}`);
}
async function openSession(args, timeout = 60_000) {
  const body = expectOk(await callCap("browser_session", undefined, args, timeout), "browser_session");
  const parsed = parse(body);
  assert.ok(parsed?.session && parsed?.tabs?.[0]?.target, `browser_session shape: ${body.slice(0, 400)}`);
  return { session: parsed.session, target: parsed.tabs[0].target };
}
async function endSession(session, timeout = 30_000) {
  return mcpCall("call", { name: "end_session", target: session }, timeout);
}
async function navigate(target, url, timeout) {
  expectOk(await act(target, "navigate", { url }, timeout), `navigate ${url}`);
}
function refFor(body, label) {
  const ref = body.split("\n").find(line => line.includes(label))?.match(/^m\d+:\d+/)?.[0];
  assert.ok(ref, `no ref for ${JSON.stringify(label)} in:\n${body.slice(0, 1200)}`);
  return ref;
}
async function tabsOf(target, timeout = 15_000) {
  const body = expectOk(await callCap("browser_tabs", target, {}, timeout), "browser_tabs");
  const parsed = parse(body);
  assert.ok(Array.isArray(parsed?.tabs), `browser_tabs shape: ${body.slice(0, 400)}`);
  return parsed.tabs;
}
async function pollTabs(target, predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let tabs = [];
  while (Date.now() < deadline) {
    tabs = await tabsOf(target).catch(() => []);
    if (predicate(tabs)) return tabs;
    await delay(300);
  }
  throw new Error(`Timed out waiting for ${what}; tabs=${JSON.stringify(tabs.map(t => t.url))}`);
}
const sessionArgs = (mode, extra = {}) => ({ mode, engine: "managed", browser, headless, advanced: true, ...extra });

// --------------------------------------------------------------------- areas
async function profileLock() {
  const first = await openSession(sessionArgs("dedicated", { profile: "locktest" }));
  let second;
  try {
    await navigate(first.target, `${base}/a`);
    const started = Date.now();
    let result;
    try {
      result = await callCap("browser_session", undefined, sessionArgs("dedicated", { profile: "locktest" }), 60_000);
    } catch (error) {
      throw new Error(`second launch on locked profile did not fail cleanly (hung/transport error after ${Date.now() - started}ms): ${error.message}`);
    }
    const elapsed = Date.now() - started;
    if (!result.isError) {
      // Unexpected success: record, clean up the extra session, then fail.
      const parsed = parse(result.body);
      if (parsed?.session) { second = parsed.session; await endSession(second).catch(() => {}); }
      throw new Error(`second launch on locked dedicated profile unexpectedly succeeded in ${elapsed}ms: ${result.body.slice(0, 300)}`);
    }
    // First session must still be usable after the refused second launch.
    expectOk(await observe(first.target), "observe first session after lock refusal");
    await navigate(first.target, `${base}/b`);
    const body = expectOk(await observe(first.target), "observe after re-navigate");
    assert.match(body, /SessionBetaMarker/);
    return `second launch refused in ${elapsed}ms (${result.body.slice(0, 160)}); first session still usable`;
  } finally {
    await endSession(first.session).catch(() => {});
    if (second) await endSession(second).catch(() => {});
  }
}

async function simultaneous() {
  const a = await openSession(sessionArgs("temporary"));
  const b = await openSession(sessionArgs("temporary"));
  let c;
  try {
    await navigate(a.target, `${base}/a`);
    await navigate(b.target, `${base}/b`);
    assert.match(expectOk(await observe(a.target), "observe A"), /SessionAlphaMarker/);
    assert.match(expectOk(await observe(b.target), "observe B"), /SessionBetaMarker/);
    // A third, dedicated session joins while B is alive; ending A must not
    // disturb B or C.
    c = await openSession(sessionArgs("dedicated", { profile: "simultest" }));
    await navigate(c.target, `${base}/a`);
    assert.match(expectOk(await observe(c.target), "observe C"), /SessionAlphaMarker/);
    expectOk(await endSession(a.session), "end session A");
    expectError(await observe(a.target), /[Uu]nknown target|session ended|Browser tab closed/, "observe ended A");
    assert.match(expectOk(await observe(b.target), "observe B after A ended"), /SessionBetaMarker/);
    await navigate(b.target, `${base}/a`);
    assert.match(expectOk(await observe(b.target), "observe B after re-navigate"), /SessionAlphaMarker/);
    assert.match(expectOk(await observe(c.target), "observe C after A ended"), /SessionAlphaMarker/);
    return "temporary A+B and dedicated C coexisted with isolated pages; ending A left B and C usable";
  } finally {
    await endSession(a.session).catch(() => {});
    await endSession(b.session).catch(() => {});
    if (c) await endSession(c.session).catch(() => {});
  }
}

async function dialogs() {
  const s = await openSession(sessionArgs("temporary"));
  try {
    await navigate(s.target, `${base}/`);
    let body = expectOk(await observe(s.target, { full: true }), "observe main");
    // confirm(): click surfaces the dialog, inspect works, other actions are
    // refused while it is open, dismiss resolves it to false.
    let clicked = expectOk(await act(s.target, "click", { ref: refFor(body, "Ask confirm") }), "click confirm button");
    assert.match(clicked, /confirm|Proceed/, `click should surface the confirm dialog: ${clicked.slice(0, 300)}`);
    const inspected = parse(expectOk(await act(s.target, "dialog", { choice: "inspect" }), "dialog inspect"));
    assert.equal(inspected?.open, true, `dialog inspect: ${clicked.slice(0, 300)}`);
    assert.equal(inspected?.type, "confirm");
    expectError(await act(s.target, "navigate", { url: `${base}/a` }), /dialog is open/i, "navigate during dialog");
    expectOk(await act(s.target, "dialog", { choice: "dismiss" }), "dialog dismiss");
    // Result text lands in a plain span, which outlines omit; read page text.
    assert.match(await textOf(s.target), /Confirmed: false/, "confirm dismiss result");
    // prompt(): accept with text lands in the page.
    expectOk(await act(s.target, "click", { ref: refFor(body, "Ask prompt") }), "click prompt button");
    expectOk(await act(s.target, "dialog", { choice: "accept", text: "Ada" }), "prompt accept");
    assert.match(await textOf(s.target), /Prompted: Ada/, "prompt accept result");
    body = expectOk(await observe(s.target, { full: true }), "observe after prompt accept");
    // alert(): accept clears it and the page stays usable.
    expectOk(await act(s.target, "click", { ref: refFor(body, "Open alert") }), "click alert button");
    expectOk(await act(s.target, "dialog", { choice: "accept" }), "alert accept");
    await navigate(s.target, `${base}/b`);
    assert.match(expectOk(await observe(s.target), "observe after alert"), /SessionBetaMarker/);
    return "confirm inspect+dismiss, prompt accept(text), alert accept all behaved; mutations refused while dialog open";
  } finally {
    await endSession(s.session).catch(() => {});
  }
}

async function popups() {
  const s = await openSession(sessionArgs("temporary"));
  try {
    await navigate(s.target, `${base}/`);
    const body = expectOk(await observe(s.target, { full: true }), "observe main");
    // window.open popup appears as a second tab, then closes cleanly.
    expectOk(await act(s.target, "click", { ref: refFor(body, "Open popup") }), "click popup button");
    let tabs = await pollTabs(s.target, t => t.length === 2, 10_000, "popup tab to appear");
    const popup = tabs.find(t => t.target !== s.target);
    assert.ok(popup, `popup tab: ${JSON.stringify(tabs)}`);
    assert.match(popup.url ?? "", /\/popup$/, `popup url: ${popup.url}`);
    expectOk(await callCap("browser_close_tab", popup.target), "close popup tab");
    tabs = await pollTabs(s.target, t => t.length === 1, 10_000, "popup tab to disappear after close");
    // Self-closing popup cleans itself up.
    expectOk(await act(s.target, "click", { ref: refFor(body, "Open auto popup") }), "click auto popup button");
    await pollTabs(s.target, t => t.length === 2, 10_000, "auto popup tab to appear");
    tabs = await pollTabs(s.target, t => t.length === 1, 10_000, "auto popup tab to close itself");
    // Explicit new tab (browser_new_tab) closes cleanly too.
    const opened = parse(expectOk(await callCap("browser_new_tab", s.target, { url: `${base}/b` }), "browser_new_tab"));
    assert.ok(opened?.target, `new tab shape: ${JSON.stringify(opened)}`);
    await pollTabs(s.target, t => t.length === 2, 10_000, "new tab to appear");
    expectOk(await callCap("browser_close_tab", opened.target), "close new tab");
    await pollTabs(s.target, t => t.length === 1, 10_000, "new tab to disappear after close");
    // Original page survived all of it.
    assert.match(expectOk(await observe(s.target), "observe original after popups"), /Resilience main/);
    return "window.open popup, self-closing popup and browser_new_tab each appeared as a tab and cleaned back to one tab";
  } finally {
    await endSession(s.session).catch(() => {});
  }
}

async function downloadInterruption() {
  const s = await openSession(sessionArgs("temporary"));
  try {
    await navigate(s.target, `${base}/`);
    const body = expectOk(await observe(s.target, { full: true }), "observe main");
    // Server destroys the socket mid-body: the journaled download must
    // settle as failed/cancelled (never completed, never stuck pending).
    expectOk(await act(s.target, "click", { ref: refFor(body, "Abort download") }), "click abort link");
    const waited = parse(expectOk(
      await callCap("browser_wait_download", s.target, { timeout_ms: 10_000 }), "wait for aborted download"));
    assert.ok(["failed", "cancelled", "canceled"].includes(waited?.status),
      `aborted download status: ${JSON.stringify(waited)}`);
    assert.ok(!waited.path, `aborted download must not materialize an asset: ${JSON.stringify(waited)}`);
    const history = parse(expectOk(await callCap("browser_downloads", s.target), "download history"));
    const entry = Array.isArray(history) ? history.find(e => e.id === waited.id) : undefined;
    assert.equal(entry?.status, waited.status, `journal entry: ${JSON.stringify(history)}`);
    assert.match(expectOk(await observe(s.target), "observe after aborted download"), /Abort download/);
    // Informational: navigate away mid slow-download and record the outcome
    // (not gated — continuing/cancelling are both defensible behaviours).
    let slowOutcome = "unknown";
    try {
      const now = expectOk(await observe(s.target, { full: true }), "observe for slow link");
      expectOk(await act(s.target, "click", { ref: refFor(now, "Slow download") }), "click slow link");
      await delay(700);
      await navigate(s.target, `${base}/b`);
      const slow = parse((await callCap("browser_wait_download", s.target,
        { after: waited.id, timeout_ms: 10_000 }, 20_000)).body);
      slowOutcome = slow?.status ?? "no-entry";
    } catch (error) {
      slowOutcome = `error: ${error.message.slice(0, 120)}`;
    }
    return `socket-abort settled as ${waited.status} (id ${waited.id}, no asset, session usable); navigate-during-slow-download outcome=${slowOutcome}`;
  } finally {
    await endSession(s.session).catch(() => {});
  }
}

async function findBrowserMainPid(profileDir) {
  const escaped = profileDir.replaceAll("'", "''");
  const script = `$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(chrome|opera|msedge)\\.exe$' -and $_.CommandLine -like '*${escaped}*' -and $_.CommandLine -notlike '*--type=*' } | Select-Object -First 1 -ExpandProperty ProcessId; if ($p) { $p }`;
  const { stdout } = await execAsync("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 30_000 });
  const pid = Number.parseInt(stdout.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function crashRestart() {
  const profileDir = join(home, "browser-profiles", `${browser}-crashtest`);
  const first = await openSession(sessionArgs("dedicated", { profile: "crashtest" }));
  let restarted;
  try {
    await navigate(first.target, `${base}/crash`);
    assert.match(expectOk(await observe(first.target), "observe before crash"), /CrashMarker/);
    const pid = await findBrowserMainPid(profileDir);
    if (!pid) throw new Skip(`could not identify browser main process by --user-data-dir=${profileDir}; crash cannot be injected via public APIs`);
    await execAsync("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `Stop-Process -Id ${pid} -Force`], { timeout: 20_000 });
    await delay(800);
    // Post-crash calls must fail cleanly and promptly, not hang or succeed.
    let post;
    try {
      post = await observe(first.target, {}, 20_000);
    } catch (error) {
      throw new Error(`post-crash observe hung/transport-failed instead of failing cleanly: ${error.message}`);
    }
    assert.equal(post.isError, true, `observe unexpectedly succeeded after killing browser pid ${pid}: ${post.body.slice(0, 300)}`);
    const postAct = await act(first.target, "navigate", { url: `${base}/a` }, 20_000);
    assert.equal(postAct.isError, true, `act unexpectedly succeeded after killing browser pid ${pid}: ${postAct.body.slice(0, 300)}`);
    let endNote;
    try {
      const ended = await endSession(first.session, 30_000);
      endNote = ended.isError ? `end_session errored cleanly (${ended.body.slice(0, 120)})` : "end_session ok";
    } catch (error) {
      throw new Error(`end_session after crash did not complete within bound: ${error.message}`);
    }
    // A fresh session on the same dedicated profile recovers, while the
    // stale pre-crash handle stays refused.
    restarted = await openSession(sessionArgs("dedicated", { profile: "crashtest" }));
    await navigate(restarted.target, `${base}/crash`);
    assert.match(expectOk(await observe(restarted.target), "observe after restart"), /CrashMarker/);
    const staleAfterRestart = await observe(first.target, {}, 15_000);
    assert.equal(staleAfterRestart.isError, true, "stale pre-crash handle must remain refused after restart");
    return `killed main pid ${pid}; post-crash observe/act failed cleanly (${post.body.slice(0, 120)}); ${endNote}; restarted dedicated session recovered and stale handle refused`;
  } finally {
    await endSession(first.session).catch(() => {});
    if (restarted) await endSession(restarted.session).catch(() => {});
  }
}

async function withIsolatedHost(isolatedHome, fn) {
  const isoTransport = new StdioClientTransport({
    command: process.execPath, args: [resolve(cli)], stderr: "inherit",
    env: { ...process.env, WINTETHER_HOME: isolatedHome, WINTETHER_ALLOW_PERSONAL: "0" },
  });
  const isoClient = new Client({ name: "wintether-resilience-iso", version: "1.0.0" });
  await isoClient.connect(isoTransport);
  const isoCall = async (name, args, options = {}) => {
    const { timeout = 30_000, signal } = options;
    const result = await isoClient.callTool({ name, arguments: args }, undefined, { timeout, ...(signal ? { signal } : {}) });
    const body = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    return { body, isError: Boolean(result.isError) };
  };
  try {
    return await fn({ client: isoClient, pid: isoTransport.pid, call: isoCall });
  } finally {
    try { await isoClient.close(); } catch {}
  }
}

async function stopRunningBatch() {
  const stopHome = await mkdtemp(join(tmpdir(), "wintether-resilience-stop-"));
  await writeFile(join(stopHome, "settings.json"),
    JSON.stringify({ approvalMode: "full", allowBrowserScripts: true, allowBackgroundWatches: true }));
  try {
    const stopSummary = await withIsolatedHost(stopHome, async ({ pid, call }) => {
      const opened = JSON.parse(expectOk(await call("call", { name: "browser_session", args: sessionArgs("temporary") }, { timeout: 60_000 }), "isolated browser_session"));
      const tabTarget = opened.tabs[0].target;
      expectOk(await call("act", { target: tabTarget, action: "navigate", args: { url: `${base}/` } }), "navigate /");
      const outline = expectOk(await call("observe", { target: tabTarget, full: true }), "observe batch page");
      const incRef = refFor(outline, "Batch step");
      // Start a 4-step batch with a 1500ms server delay on step 2 so we can
      // drop the stop flag mid-batch and confirm remaining steps are halted.
      const batchPromise = call("run", {
        target: tabTarget,
        steps: [
          { action: "click", ref: incRef },
          { action: "navigate", args: { url: `${base}/slow-batch` } },
          { action: "navigate", args: { url: `${base}/a` } },
          { action: "navigate", args: { url: `${base}/b` } },
        ],
      }, { timeout: 20_000 });
      await delay(350);
      const stopAt = Date.now();
      await writeFile(join(stopHome, "stop"), "");
      let batchResult;
      try {
        batchResult = await batchPromise;
      } catch (error) {
        batchResult = { isError: true, body: error.message };
      }
      assert.equal(batchResult.isError, true, `running batch unexpectedly completed after stop flag: ${batchResult.body.slice(0, 300)}`);
      assert.ok(!/4\/4 completed/.test(batchResult.body), `stopped batch must not complete 4/4 steps: ${batchResult.body.slice(0, 300)}`);
      const statusFile = join(stopHome, "sessions", `${pid}.json`);
      let ackMs = null;
      const ackDeadline = Date.now() + 3000;
      while (Date.now() < ackDeadline) {
        if (!existsSync(statusFile)) { ackMs = Date.now() - stopAt; break; }
        await delay(50);
      }
      assert.notEqual(ackMs, null, "session status file was not removed within 3s of stop flag");
      return { ackMs, body: batchResult.body.slice(0, 120) };
    });
    // Clear the stop marker and confirm a fresh host + session starts and works cleanly.
    await unlink(join(stopHome, "stop")).catch(() => {});
    await withIsolatedHost(stopHome, async ({ call }) => {
      const fresh = JSON.parse(expectOk(await call("call", { name: "browser_session", args: sessionArgs("temporary") }, { timeout: 60_000 }), "post-stop browser_session"));
      const tabTarget = fresh.tabs[0].target;
      expectOk(await call("act", { target: tabTarget, action: "navigate", args: { url: `${base}/a` } }), "post-stop navigate");
      assert.match(expectOk(await call("observe", { target: tabTarget, full: true }), "post-stop observe"), /SessionAlphaMarker/);
      await call("call", { name: "end_session", target: fresh.session });
    });
    return `running batch halted on stop flag (${stopSummary.body}); session acked in ${stopSummary.ackMs}ms; fresh session recovered`;
  } finally {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { await rm(stopHome, { recursive: true, force: true }); break; }
      catch { await delay(300); }
    }
  }
}

async function cancelWait() {
  const s = await openSession(sessionArgs("temporary"));
  const flowName = `resilience-cancel-wait-${Date.now()}`;
  try {
    await navigate(s.target, `${base}/`);
    // 1) Abort a direct MCP `wait` call mid-flight via AbortController.
    const waitAbort = new AbortController();
    const waitTimer = setTimeout(() => waitAbort.abort(new Error("harness abort wait")), 300);
    const waitStarted = Date.now();
    let waitAborted = false;
    try {
      await client.callTool(
        { name: "wait", arguments: { target: s.target, text: "NeverAppearsMarker", timeout_ms: 15_000 } },
        undefined,
        { signal: waitAbort.signal, timeout: 10_000 },
      );
    } catch {
      waitAborted = true;
    } finally {
      clearTimeout(waitTimer);
    }
    const waitElapsed = Date.now() - waitStarted;
    assert.equal(waitAborted, true, "aborted wait must reject rather than succeed");
    assert.ok(waitElapsed < 5000, `cancelled wait took too long (${waitElapsed}ms)`);

    // 2) Abort a `run_flow` containing a long `wait` step mid-flight.
    expectOk(await callCap("save_flow", undefined, {
      site: "127.0.0.1",
      name: flowName,
      steps: [{ do: "wait", text: "NeverAppearsMarker", timeout_seconds: 15 }],
    }), "save_flow cancel-wait");
    const flowAbort = new AbortController();
    const flowTimer = setTimeout(() => flowAbort.abort(new Error("harness abort flow wait")), 300);
    const flowStarted = Date.now();
    let flowAborted = false;
    try {
      await client.callTool(
        { name: "call", arguments: { name: "run_flow", target: s.target, args: { site: "127.0.0.1", name: flowName } } },
        undefined,
        { signal: flowAbort.signal, timeout: 10_000 },
      );
    } catch {
      flowAborted = true;
    } finally {
      clearTimeout(flowTimer);
    }
    const flowElapsed = Date.now() - flowStarted;
    assert.equal(flowAborted, true, "aborted run_flow wait must reject");
    assert.ok(flowElapsed < 5000, `cancelled run_flow wait took too long (${flowElapsed}ms)`);

    // 3) Confirm tab and ResourceQueue remain healthy after cancellation.
    assert.match(expectOk(await observe(s.target), "observe after wait cancellation"), /Resilience main/);
    expectOk(await mcpCall("wait", { target: s.target, text: "Resilience main", timeout_ms: 2000 }), "wait for present text after cancel");
    await navigate(s.target, `${base}/a`);
    assert.match(expectOk(await observe(s.target), "observe /a after cancel"), /SessionAlphaMarker/);
    return `wait cancelled in ${waitElapsed}ms and run_flow wait cancelled in ${flowElapsed}ms; tab remained usable`;
  } finally {
    await callCap("delete_flow", undefined, { site: "127.0.0.1", name: flowName }).catch(() => {});
    await endSession(s.session).catch(() => {});
  }
}

// --------------------------------------------------------------------- main
const areas = [
  ["profile-lock", profileLock],
  ["simultaneous-sessions", simultaneous],
  ["dialogs", dialogs],
  ["popup-newtab-cleanup", popups],
  ["download-interruption", downloadInterruption],
  ["stop-running-batch", stopRunningBatch],
  ["cancel-wait", cancelWait],
  ["browser-crash-restart", crashRestart],
];

let failures = 0;
const results = [];
try {
  home = await mkdtemp(join(tmpdir(), "wintether-resilience-"));
  await writeFile(join(home, "settings.json"),
    JSON.stringify({ approvalMode: "full", allowBrowserScripts: true, allowBackgroundWatches: true }));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  base = `http://127.0.0.1:${fixture.address().port}`;
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve(cli)], stderr: "inherit",
    env: { ...process.env, WINTETHER_HOME: home, WINTETHER_ALLOW_PERSONAL: "0" },
  });
  client = new Client({ name: "wintether-resilience-check", version: "1.0.0" });
  await client.connect(transport);

  for (const [name, run] of areas) {
    const started = Date.now();
    try {
      const detail = await run();
      results.push({ area: name, status: "PASS", duration_ms: Date.now() - started, detail });
    } catch (error) {
      const status = error instanceof Skip ? "SKIP" : "FAIL";
      if (status === "FAIL") failures++;
      results.push({ area: name, status, duration_ms: Date.now() - started, detail: error.message });
    }
    const r = results.at(-1);
    console.log(`RESULT area=${r.area} status=${r.status} duration_ms=${r.duration_ms} detail=${JSON.stringify(r.detail)}`);
  }
} catch (error) {
  failures++;
  console.log(`RESULT area=harness status=FAIL duration_ms=0 detail=${JSON.stringify(error.message)}`);
  results.push({ area: "harness", status: "FAIL", duration_ms: 0, detail: error.message });
} finally {
  try { await client?.close(); } catch {}
  try { fixture.closeAllConnections?.(); } catch {}
  await new Promise(r => fixture.close(() => r()));
  for (let attempt = 0; attempt < 5 && home; attempt++) {
    try { await rm(home, { recursive: true, force: true }); break; }
    catch { await delay(500); }
  }
}

process.exitCode = failures ? 1 : 0;
