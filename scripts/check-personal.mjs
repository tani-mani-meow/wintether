import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
const foregroundScroll = args.includes("--foreground-scroll");
const pick = args.filter(arg => arg === "--release-checks" || arg.startsWith("--release-checks="));
const releaseChecksOnly = pick.length === 1;
const allReleaseSteps = ["click-at", "scroll", "recording", "request-bypass", "dialog", "handoff"];
const releaseSteps = new Set(pick[0]?.includes("=") ? pick[0].split("=")[1].split(",") : allReleaseSteps);
const [browser, executable, entry = "host/wintether.js", ...extra] = args.filter(arg => !pick.includes(arg) && arg !== "--foreground-scroll");
if (!["chrome", "opera"].includes(browser) || !executable || extra.length) {
  throw new Error("Usage: node scripts/check-personal.mjs <chrome|opera> <browser.exe> [bundle/host/wintether.js] [--release-checks[=step,step]] [--foreground-scroll]");
}
if (pick.length > 1 || [...releaseSteps].some(name => !allReleaseSteps.includes(name))) {
  throw new Error(`Choose one --release-checks option with steps from ${allReleaseSteps.join(", ")}.`);
}
const name = "Wintether personal verification " + randomUUID().slice(0, 8);
const nonce = randomUUID();
const expected = "Wintether personal download fixture";
const destination = await mkdtemp(join(tmpdir(), "wintether-personal-"));
const settingsHome = await mkdtemp(join(tmpdir(), "wintether-personal-settings-"));
const trayPath = join(dirname(resolve(entry)), "..", "runtime", "Wintether.exe");
let tray;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082", "hex");
let secondOriginHref = "#second-origin-pending";
let thirdOriginHref = "#third-origin-pending";
const fixture = createServer((request, response) => {
  if (request.url === "/file") {
    if (!request.headers.cookie?.split(/;\s*/).includes(`wintether_test=${nonce}`)) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/plain", "Content-Disposition": 'attachment; filename="wintether-fixture.txt"' }).end(expected);
    return;
  }
  if (request.url === "/ping") {
    response.writeHead(200, { "Content-Type": "text/plain" }).end("pong");
    return;
  }
  if (request.url === "/image.png") {
    response.writeHead(200, { "Content-Type": "image/png" }).end(PNG);
    return;
  }
  response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": [
    `wintether_test=${nonce}; HttpOnly; SameSite=Strict; Max-Age=300`,
    "wintether_visible=fixture-value; SameSite=Strict; Max-Age=300",
  ] })
    .end(`<title>${name}</title><main><h1>${name}</h1><table><tr><th>Case</th><td>Personal profile</td></tr></table><a href="/file">Download fixture</a><a id="second-origin-link" target="_blank" rel="noopener" href="${secondOriginHref}">Second origin fixture</a><img src="/image.png" alt="Fixture image"><script>localStorage.setItem('wintether_k','wintether_v');</script><button id="confirm" onclick="this.textContent='Clicked confirmed'">Fixture button</button><button id="alert-btn">Open alert</button><button id="confirm-btn">Open confirm</button><div id="nested-scroll" style="height:120px;overflow-y:auto;border:1px solid #999"><div style="height:600px"><button id="nested-btn" type="button">Nested target</button><div>Nested filler</div></div></div><div id="marker">personal-marker</div><form><label for="wi-name">Full name</label><input id="wi-name" name="full_name" type="text"><label for="wi-choice">Choice</label><select id="wi-choice" name="choice"><option value="red">Red</option><option value="blue">Blue</option></select><label for="wi-agree">Agree</label><input id="wi-agree" name="agree" type="checkbox"><label for="wi-file">Select file</label><input id="wi-file" type="file"></form><div id="hover-box" style="position:absolute;left:40px;top:40px;width:120px;height:40px;background:#eee">Hover target</div><button id="pointer-target" style="position:absolute;left:40px;top:100px;padding:6px 14px">Pointer target</button><div id="drag-src" style="position:absolute;left:40px;top:160px;width:80px;height:40px;background:#ddd">Drag source</div><div id="drag-dst" style="position:absolute;left:200px;top:160px;width:80px;height:40px;background:#dfd">Drag dest</div><div style="height:2000px"></div><script>const hb=document.querySelector('#hover-box');hb.addEventListener('mouseenter',()=>{hb.dataset.hovered='yes'});hb.addEventListener('click',()=>{hb.dataset.clicked='yes'});const ds=document.querySelector('#drag-src'),dd=document.querySelector('#drag-dst');let dragging=false;ds.addEventListener('pointerdown',()=>{dragging=true});document.addEventListener('pointerup',e=>{if(!dragging)return;dragging=false;const r=dd.getBoundingClientRect();if(e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom)dd.dataset.dropped='yes'});window.__wtWheel=[];document.addEventListener('wheel',e=>{let n=e.target;let sc=null;while(n&&n!==document.body){const s=getComputedStyle(n);if(/(auto|scroll)/.test(s.overflow+s.overflowX+s.overflowY)&&n.scrollHeight>n.clientHeight){sc=n;break} n=n.parentElement}window.__wtWheel.push({deltaY:e.deltaY,deltaX:e.deltaX,targetId:e.target.id||e.target.tagName,scrollerId:sc?(sc.id||sc.tagName):null})},{passive:true});const pt=document.querySelector('#pointer-target');window.__wtPointer={clicks:0,dblclicks:0,lastTargetId:null,lastDetail:null};pt.addEventListener('click',e=>{window.__wtPointer.clicks++;window.__wtPointer.lastTargetId=e.target.id;window.__wtPointer.lastDetail=e.detail;pt.textContent='Pointer clicked '+e.detail});pt.addEventListener('dblclick',e=>{window.__wtPointer.dblclicks++;window.__wtPointer.lastTargetId=e.target.id});const ab=document.querySelector('#alert-btn');ab.addEventListener('click',()=>{ab.dataset.result='pending';alert('Fixture alert');ab.dataset.result='accepted';ab.dataset.after='resumed'});const cb=document.querySelector('#confirm-btn');cb.addEventListener('click',()=>{cb.dataset.result='pending';const r=confirm('Fixture confirm?');cb.dataset.result=r?'accepted':'dismissed';cb.dataset.after='resumed'});</script></main>`);
});
const simpleFixture = (title, marker, linkId, linkHref) => createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/html" })
    .end(`<title>${title}</title><main><h1>${title}</h1><div id="marker">${marker}</div><a id="${linkId}" target="_blank" rel="noopener" href="${linkHref()}">Open next origin</a></main>`);
});
const secondFixture = simpleFixture("Wintether second origin fixture", "second-origin-marker", "third-origin-link", () => thirdOriginHref);
const thirdFixture = simpleFixture("Wintether third origin fixture", "third-origin-marker", "third-origin-self-link", () => "#third");
const transport = new StdioClientTransport({
  command: process.execPath, args: [resolve(entry), "mcp", "--allow-personal"],
  env: { ...process.env, WINTETHER_HOME: settingsHome, WINTETHER_ALLOW_PERSONAL: "1" }, stderr: "inherit",
});
const client = new Client({ name: "wintether-personal-check", version: "1" });
const call = async (tool, args, timeout = 210_000) => {
  const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
  const text = result.content.find(item => item.type === "text")?.text;
  if (result.isError) {
    let status;
    try { status = JSON.parse(text); } catch {}
    const error = new Error(status?.message ?? text);
    error.code = status?.code;
    throw error;
  }
  return text;
};
async function waitForTray() {
  const hash = createHash("sha256").update(settingsHome.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
  for (let attempt = 0; attempt < 40; attempt++) {
    const socket = createConnection("\\\\.\\pipe\\Wintether-" + hash);
    try {
      await once(socket, "connect");
      socket.end();
      return;
    } catch {
      socket.destroy();
      if (tray.exitCode !== null) break;
      await delay(100);
    }
  }
  throw new Error("The verification tray did not open its approval connection.");
}
// --- Tray UIA (patterns from scripts/check-popup.mjs, read-only) -----------
// Every lookup is filtered to THIS harness tray process (WINTENDER_TRAY_PID)
// and its single visible "Wintether activity" window, so a click can never
// land on another lane's tray or on unrelated desktop windows. If the count
// is not exactly 1 the caller must stop/record blocked instead of clicking.
const execFileP = promisify(execFile);
const trayPsPrefix = "$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$env:WINTETHER_TRAY_PID); " +
  "$windows = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $condition); ";
const trayVisibleFilter = "-not $_.Current.IsOffscreen -and $_.Current.Name -eq 'Wintether activity'";
async function trayInspectRaw(command, timeout = 10_000) {
  if (!tray || tray.exitCode !== null) throw new Error("harness tray is not running");
  return (await execFileP("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; " +
    trayPsPrefix + command], {
      env: { ...process.env, WINTETHER_TRAY_PID: String(tray.pid) }, windowsHide: true, timeout,
    })).stdout.trim();
}
async function trayInspect(command, timeout = 10_000) {
  return trayInspectRaw(
    `$windows | ForEach-Object { if (${trayVisibleFilter}) { ${command} } }`, timeout);
}
async function trayWindowCount() {
  const out = await trayInspectRaw(
    `[string]@($windows | Where-Object { ${trayVisibleFilter} }).Count`);
  const count = Number(out);
  if (!Number.isInteger(count)) throw new Error(`tray window count unparsable: ${JSON.stringify(out)}`);
  return count;
}
async function trayButtonPresent(name) {
  const safe = name.replaceAll("'", "''");
  const out = await trayInspect(
    `$byName = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '${safe}'); ` +
    `$_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $byName) -ne $null`);
  return out === "True";
}
async function trayInvokeButton(name) {
  const count = await trayWindowCount();
  assert.equal(count, 1, `expected exactly 1 visible harness tray window, found ${count}; refusing UIA click (wrong-window risk)`);
  const safe = name.replaceAll("'", "''");
  return trayInspect(
    `$byName = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, '${safe}'); ` +
    `$byButton = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button); ` +
    `$button = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.AndCondition]::new($byName, $byButton)); ` +
    `if ($button -eq $null) { $button = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $byName) }; ` +
    `if ($button -eq $null) { throw 'button not found: ${safe}' }; ` +
    `$button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); 'invoked'`);
}
async function trayTextByAutomationId(id) {
  const safe = id.replaceAll("'", "''");
  return trayInspect(
    `$condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '${safe}'); ` +
    `$element = $_.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition); ` +
    `if ($element) { $element.Current.Name }`);
}
async function trayPoll(getter, ready, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "<not polled>";
  for (;;) {
    try { last = await getter(); if (ready(last)) return last; }
    catch (error) { last = `<unavailable: ${error.message}>`; }
    if (Date.now() >= deadline) {
      throw new Error(`tray UIA poll "${label}" timed out after ${timeoutMs}ms; last value: ${JSON.stringify(last)}`);
    }
    await delay(250);
  }
}
// Run a call that may raise a tray approval prompt. A human gets first
// chance for `humanGraceMs`; only when WINTETHER_PERSONAL_AUTO_TRAY_CONSENT=1
// (explicitly authorized dedicated localhost test windows) does the harness
// then click "Allow once" on its OWN tray via targeted UIA, and that is
// logged. Without the env flag the prompt stays purely human.
async function withTrayConsent(promise, { button = "Allow once", humanGraceMs = 45_000, deny = false } = {}) {
  let settled = false;
  const tracked = Promise.resolve(promise).then(
    value => { settled = true; return value; },
    error => { settled = true; throw error; });
  tracked.catch(() => {});
  const deadline = Date.now() + humanGraceMs;
  while (!settled && Date.now() < deadline) {
    try { if (await trayButtonPresent(button)) break; } catch { /* tray not ready yet */ }
    await delay(500);
  }
  if (!settled) {
    if (deny) {
      console.log(`tray UIA: invoking "${button}" on harness tray pid ${tray.pid} (test-driven denial)`);
      await trayInvokeButton(button);
    } else if (process.env.WINTETHER_PERSONAL_AUTO_TRAY_CONSENT === "1") {
      console.log(`tray UIA: no human consent within ${humanGraceMs}ms; invoking "${button}" on harness tray pid ${tray.pid} (env-authorized dedicated test window)`);
      await trayInvokeButton(button);
    } else {
      console.log(`tray prompt "${button}" still pending after ${humanGraceMs}ms; leaving it for a human (no auto-consent env)`);
      // Keep waiting for the human until the underlying call settles.
      while (!settled) await delay(500);
    }
  }
  return tracked;
}
try {
  // Full access keeps the live run to the two consent moments that must stay
  // human: the tray origin grant and the browser-owned Allow prompt.
  await writeFile(join(settingsHome, "settings.json"), JSON.stringify({ approvalMode: "full", personalBrowser: true }));
  tray = spawn(trayPath, [], { env: { ...process.env, WINTETHER_HOME: settingsHome }, stdio: "ignore", windowsHide: true });
  await once(tray, "spawn");
  await waitForTray();
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  secondFixture.listen(0, "127.0.0.1");
  await once(secondFixture, "listening");
  thirdFixture.listen(0, "127.0.0.1");
  await once(thirdFixture, "listening");
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const secondOrigin = `http://127.0.0.1:${secondFixture.address().port}`;
  const thirdOrigin = `http://127.0.0.1:${thirdFixture.address().port}`;
  secondOriginHref = secondOrigin;
  thirdOriginHref = thirdOrigin;
  const child = spawn(executable, ["--new-window", origin], { cwd: dirname(executable), detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
  await client.connect(transport);
  let window;
  for (let i = 0; i < 15 && !window; i++) {
    const listing = JSON.parse(await call("find", { kind: "windows", query: browser, limit: 30 }));
    window = listing.windows.find(item => item.title?.includes(name));
    if (!window) await delay(400);
  }
  assert.ok(window, "The new local verification tab must be active in its browser window.");
  console.log(`Waiting for Wintether and ${browser} approval for ${origin}`);
  await call("call", { target: window.target, name: "browser_session", args: { mode: "personal", origin, delivery_mode: "foreground" } });
  console.log("step: session-granted");
  // Wait for the freshly approved window to bind stably twice in a row
  // (geometry correlation refuses while the window is still settling).
  let tabs;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      tabs = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
      const again = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
      if (again.length === tabs.length) break;
      tabs = again;
    } catch { await delay(500); }
  }
  assert.ok(tabs, "Approved window never bound stably.");
  assert.equal(tabs.length, 1, "A personal grant only lists its approved site.");
  console.log("step: tab", JSON.stringify(tabs[0]));
  let { target } = tabs[0];
  const evaluate = async expression => JSON.parse(await call("call",
    { name: "browser_evaluate", target, args: { expression } })).result;
  if (!releaseChecksOnly) {
    console.log("step: tables");
    const data = await call("call", { name: "browser_tables", target });
    assert.match(data, /Personal profile/);
    const excerpt = JSON.parse(await call("call", { name: "browser_text", target, args: { limit: 500 } }));
    assert.match(excerpt.text, /Personal profile/);
    const names = JSON.parse(await call("call", { name: "browser_cookies", target }));
    assert.ok(names.some(cookie => cookie.name === "wintether_visible"));
    assert.ok(names.every(cookie => cookie.name !== "wintether_test" && !Object.hasOwn(cookie, "value")));
    const outline = await call("observe", { target, full: true });
    const ref = outline.split("\n").find(line => /^p\d+:\d+.*Download fixture/.test(line))?.match(/p\d+:\d+/)?.[0];
    assert.ok(ref);
    console.log("Waiting for the protected download approval in Wintether.");
    await call("act", { target, action: "download", ref, args: { destination_root: destination } });
    const files = await readdir(destination);
    assert.equal(files.length, 1);
    assert.equal(await readFile(join(destination, files[0]), "utf8"), expected);
    // Phase 3 personal capabilities on the same approved tab.
    console.log("step: evaluate");
    assert.match(await evaluate("document.title"), new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const stored = JSON.parse(await call("call", { name: "browser_storage", target, args: { key: "wintether_k" } }));
    assert.equal(stored.value, "wintether_v");
    const cookieValues = JSON.parse(await call("call", { name: "browser_cookies", target, args: { include_values: true } }));
    const cookieList = cookieValues.cookies ?? cookieValues;
    assert.ok(cookieList.some(cookie => cookie.name === "wintether_visible" && cookie.value === "fixture-value"));
    // The fixture sets wintether_test via a server Set-Cookie HttpOnly header;
    // the CDP cookie read must include it (flagged http_only), scoped to this origin.
    const httpOnlyCookie = cookieList.find(cookie => cookie.name === "wintether_test");
    assert.ok(httpOnlyCookie && httpOnlyCookie.value === nonce && httpOnlyCookie.http_only === true,
      "HttpOnly cookie value must be included via the origin-scoped CDP read");
    assert.equal(cookieValues.httpOnly, "included");
    console.log("step: console");
    await call("call", { name: "browser_console", target });
    await evaluate("console.log('wintether-console-marker')");
    const consoleText = await call("call", { name: "browser_console", target });
    assert.match(consoleText, /wintether-console-marker/);
    await call("call", { name: "browser_network", target }); // lazily enables buffering
    console.log("step: network");
    await evaluate("fetch('/ping').then(r=>r.text())");
    await delay(600);
    const network = JSON.parse(await call("call", { name: "browser_network", target }));
    const entries = network.entries ?? network.requests ?? network;
    const ping = (Array.isArray(entries) ? entries : []).find(entry => String(entry.url ?? "").includes("/ping"));
    assert.ok(ping, "network buffer must contain the /ping fetch");
    const body = await call("call", { name: "browser_response", target, args: { id: ping.request_id ?? ping.id } });
    assert.match(body, /pong/);
    console.log("step: pdf");
    const pdfPath = join(destination, "fixture.pdf");
    await call("call", { name: "browser_pdf", target, args: { destination_path: pdfPath } });
    assert.ok((await readFile(pdfPath)).length > 100, "PDF must be written");
    console.log("step: media");
    const savedMedia = JSON.parse(await call("call", { name: "browser_save_media", target, args: { url: "/image.png" } }));
    assert.ok((await readFile(savedMedia.path)).length > 0, "Media file must be saved");
    console.log("step: video-frame");
    const frame = await client.callTool({ name: "call", arguments: { name: "browser_video_frame", target, args: {} } },
      undefined, { timeout: 210_000 });
    assert.ok(frame.content.some(part => part.type === "image"), "Video frame must return an image");
    console.log("step: key");
    await call("act", { target, action: "key", args: { key: "Tab" } });
    console.log("step: wait-gone");
    const gone = await call("wait", { target, text: "wintether-absent-marker", gone: true, timeout_ms: 3000 });
    assert.match(gone, /Matched/);
    console.log("step: style");
    await call("call", { name: "browser_style", target, args: { css: "h1{color:rgb(255, 0, 0)}" } });
    assert.equal(await evaluate("getComputedStyle(document.querySelector('h1')).color"), "rgb(255, 0, 0)");
    await call("call", { name: "browser_style_clear", target });
    assert.notEqual(await evaluate("getComputedStyle(document.querySelector('h1')).color"), "rgb(255, 0, 0)");
    console.log("step: emulate");
    await call("call", { name: "browser_emulate", target, args: { width: 800, height: 600 } });
    assert.equal(await evaluate("innerWidth"), 800);
    await call("call", { name: "browser_emulate_reset", target });
    console.log("step: userscript");
    const installed = JSON.parse(await call("call", { name: "browser_install_userscript", target,
      args: { script: "(()=>{const f=()=>{document.documentElement&&document.documentElement.setAttribute('data-wt','ok')};f();document.addEventListener('DOMContentLoaded',f);new MutationObserver(f).observe(document,{childList:true,subtree:true});})()" } }));
    console.log("userscript install:", JSON.stringify(installed));
    await call("act", { target, action: "navigate", args: { url: `${origin}/ping` } });
    await delay(800);
    assert.equal(await evaluate("document.documentElement.getAttribute('data-wt')"), "ok");
    await call("call", { name: "browser_remove_userscript", target, args: { identifier: installed.identifier ?? installed.id } });
    await call("act", { target, action: "navigate", args: { url: origin } });
    console.log("Phase 3 personal capabilities verified (evaluate, values, console, network, pdf, media, frame, key, wait-gone, style, emulate, userscript).");
  }
  // Each selected assertion records its own outcome so a failure stays visible.
  const coverage = [];
  const step = async (label, fn) => {
    if (releaseChecksOnly && !releaseSteps.has(label)) return;
    console.log(`step: ${label}`);
    try {
      await fn();
      coverage.push({ step: label, status: "PASS" });
      console.log(`result: ${label} PASS`);
    } catch (error) {
      coverage.push({ step: label, status: "FAIL", reason: error.message, ...(error.code ? { code: error.code } : {}) });
      console.log(`result: ${label} FAIL ${error.message}`);
    }
  };
  const refFor = (text, label) => {
    const line = text.split("\n").find(item => new RegExp(`^p\\d+:\\d+.*${label}`).test(item));
    const ref = line?.match(/p\d+:\d+/)?.[0];
    assert.ok(ref, `No ref for "${label}" in:\n${text}`);
    return ref;
  };
  const freshRef = async label => refFor(await call("observe", { target, full: true }), label);
  const fixtureTab = async () => {
    const { tabs } = JSON.parse(await call("find", { kind: "tabs", window: window.target }));
    const matches = tabs.filter(tab => tab.title === name && new URL(tab.url).origin === origin);
    assert.equal(matches.length, 1, "the exact primary fixture tab must be visible");
    return matches[0];
  };
  const rectCentre = async selector => evaluate(
    `(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  await delay(800);

  await step("click", async () => {
    await call("act", { target, action: "click", ref: await freshRef("Fixture button") });
    assert.equal(await evaluate("document.querySelector('#confirm').textContent"), "Clicked confirmed");
  });
  await step("type", async () => {
    await call("act", { target, action: "type", ref: await freshRef("Full name"), args: { text: "Grace Hopper", replace: true } });
    assert.equal(await evaluate("document.querySelector('#wi-name').value"), "Grace Hopper");
  });
  await step("select", async () => {
    await call("act", { target, action: "select", ref: await freshRef("Choice"), args: { value: "blue" } });
    assert.equal(await evaluate("document.querySelector('#wi-choice').value"), "blue");
  });
  await step("fill-form-run", async () => {
    const outline2 = await call("observe", { target, full: true });
    const filled = await call("run", { target, observe: false, steps: [
      { action: "type", ref: refFor(outline2, "Full name"), args: { text: "Ada Lovelace", replace: true } },
      { action: "select", ref: refFor(outline2, "Choice"), args: { value: "blue" } },
      { action: "check", ref: refFor(outline2, "Agree"), args: { checked: true } },
    ] });
    assert.match(filled, /3\/3 completed/);
    assert.equal(await evaluate("document.querySelector('#wi-name').value+'|'+document.querySelector('#wi-choice').value+'|'+document.querySelector('#wi-agree').checked"),
      "Ada Lovelace|blue|true");
  });
  await step("hover", async () => {
    const point = await rectCentre("#hover-box");
    await call("call", { name: "browser_pointer", target, args: { action: "hover", x: point.x, y: point.y } });
    assert.equal(await evaluate("document.querySelector('#hover-box').dataset.hovered"), "yes");
  });
  await step("click-at", async () => {
    await evaluate("window.__wtPointer = {clicks:0,dblclicks:0,lastTargetId:null,lastDetail:null}; document.querySelector('#pointer-target').textContent='Pointer target'; window.scrollTo(0, 0);");
    await evaluate(`(() => {
      window.__wtInput = [];
      for (const type of ["pointermove", "pointerdown", "pointerup", "click"]) {
        document.addEventListener(type, event => {
          if (window.__wtInput.length < 16) window.__wtInput.push({
            type, id: event.target?.id, x: event.clientX, y: event.clientY,
            buttons: event.buttons, detail: event.detail, trusted: event.isTrusted,
          });
        }, { capture: true });
      }
      document.addEventListener("dblclick", event => {
        if (window.__wtInput.length < 16) window.__wtInput.push({ type: "dblclick", id: event.target?.id });
      }, { capture: true });
    })()`);
    await delay(100);
    const point = await rectCentre("#pointer-target");
    const hit = await evaluate(`document.elementFromPoint(${point.x}, ${point.y})?.id`);
    assert.equal(hit, "pointer-target", `fixture click point did not hit the button at ${JSON.stringify(point)}`);
    await call("call", { name: "browser_pointer", target, args: { action: "click", x: point.x, y: point.y } });
    const deadline = Date.now() + 2_000;
    let events = await evaluate("window.__wtInput");
    while (!events.some(event => event.type === "click") && Date.now() < deadline) {
      await delay(50);
      events = await evaluate("window.__wtInput");
    }
    const clicks = events.filter(event => event.type === "click");
    assert.equal(clicks.length, 1, `expected one click at ${JSON.stringify(point)}; received ${JSON.stringify(events)}`);
    assert.equal(clicks[0].id, "pointer-target");
    assert.equal(clicks[0].trusted, true);
    assert.equal(clicks[0].detail, 1);
    assert.equal(events.some(event => event.type === "dblclick"), false);
    await assert.rejects(
      call("call", { name: "browser_pointer", target, args: { action: "click", x: -50, y: -50 } }),
      "out-of-viewport coordinate click must be refused");
  });
  await step("drag", async () => {
    const from = await rectCentre("#drag-src");
    const to = await rectCentre("#drag-dst");
    await call("call", { name: "browser_pointer", target, args: { action: "drag", x: from.x, y: from.y, to_x: to.x, to_y: to.y } });
    assert.equal(await evaluate("document.querySelector('#drag-dst').dataset.dropped"), "yes");
  });
  await step("scroll", async () => {
    const scroll = (point, delta_y) => call("act", { target, action: "pointer", args: {
      action: "scroll", ...point, delta_y, delivery_mode: foregroundScroll ? "foreground" : "background",
    } });
    const waitForScroll = async (expr, predicate, label, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      let value = await evaluate(expr);
      while (!predicate(value) && Date.now() < deadline) {
        await delay(50);
        value = await evaluate(expr);
      }
      if (!predicate(value)) {
        const diag = await evaluate("JSON.stringify({scrollY:window.scrollY,innerHeight:window.innerHeight,scrollHeight:document.documentElement.scrollHeight,wheel:window.__wtWheel.slice(-5)})");
        throw new Error(`${label} (actual=${JSON.stringify(value)} diag=${diag})`);
      }
      return value;
    };
    await evaluate("window.scrollTo(0, 0); document.querySelector('#nested-scroll').scrollTop = 0; window.__wtWheel = [];");
    // Browser evaluate runs in an isolated world. Register the event
    // observer there so it and the test's readback share the same state.
    await evaluate(`document.addEventListener("wheel", event => {
      if (window.__wtWheel.length < 30) window.__wtWheel.push({
        deltaY: event.deltaY, trusted: event.isTrusted, targetId: event.target?.id,
        nested: Boolean(event.target?.closest?.("#nested-scroll")),
      });
    }, { capture: true, passive: true })`);
    await delay(150);
    const dims = await evaluate("({innerHeight:window.innerHeight,scrollHeight:document.documentElement.scrollHeight,scrollY:window.scrollY})");
    assert.ok(dims.scrollHeight > dims.innerHeight, `Fixture must overflow vertically: ${JSON.stringify(dims)}`);
    const viewportPoint = await evaluate("({x:Math.max(1, innerWidth - 48),y:32})");
    await scroll(viewportPoint, 600);
    const afterDown = await waitForScroll("window.scrollY", y => y > dims.scrollY, "scroll down must move the viewport");
    const wheelLog = await evaluate("window.__wtWheel");
    assert.ok(Array.isArray(wheelLog) && wheelLog.some(entry => entry.trusted && entry.deltaY > 0), `trusted wheel event missing: ${JSON.stringify(wheelLog)}`);
    await scroll(viewportPoint, -600);
    await waitForScroll("window.scrollY", y => y < afterDown, "reverse scroll must move back up");
    const nestedPoint = await evaluate(`(() => {
      window.scrollTo({ top: 0, behavior: "instant" });
      const nested = document.querySelector("#nested-scroll");
      nested.scrollIntoView({ block: "center", behavior: "instant" });
      nested.scrollTop = 0;
      const rect = nested.getBoundingClientRect();
      const x = Math.min(innerWidth - 5, rect.right - 24);
      const y = rect.top + 24;
      return { x, y, hit: nested.contains(document.elementFromPoint(x, y)) };
    })()`);
    assert.equal(nestedPoint.hit, true, `nested scroll fixture is obscured at ${JSON.stringify(nestedPoint)}`);
    const nestedBefore = await evaluate("document.querySelector('#nested-scroll').scrollTop");
    await scroll({ x: nestedPoint.x, y: nestedPoint.y }, 200);
    await waitForScroll("document.querySelector('#nested-scroll').scrollTop", y => y > nestedBefore, "nested scroll container must scroll");
    const nestedEvents = await evaluate("window.__wtWheel");
    assert.ok(nestedEvents.some(event => event.nested && event.trusted && event.deltaY === 200), "the nested pane must receive the trusted wheel event");
    await evaluate("window.scrollTo(0, 0)");
  });
  await step("screenshot", async () => {
    const capture = () => client.callTool({ name: "capture", arguments: { target, max_dimension: 256 } },
      undefined, { timeout: 210_000 });
    let shot = await capture();
    if (!shot.content.some(part => part.type === "image")) { await delay(800); shot = await capture(); }
    assert.ok(shot.content.some(part => part.type === "image"), "Capture must return an image");
  });
  await step("upload", async () => {
    const uploadPath = join(destination, "upload.txt");
    await writeFile(uploadPath, "upload fixture");
    await call("act", { target, action: "upload", ref: await freshRef("Select file"), args: { files: [uploadPath] } });
    assert.equal(await evaluate("document.querySelector('#wi-file').files[0]?.name"), "upload.txt");
  });
  await step("media-list", async () => {
    const media = JSON.parse(await call("call", { name: "browser_media", target }));
    const entries = Array.isArray(media) ? media : media.media ?? [];
    assert.ok(entries.some(entry => entry.type === "img"), `media list must include the fixture image: ${JSON.stringify(media)}`);
  });
  await step("downloads-list-wait", async () => {
    const journal = JSON.parse(await call("call", { name: "browser_downloads", target }));
    assert.ok(Array.isArray(journal) && journal[0]?.state === "complete", "download journal must list the completed fixture download");
    const waited = JSON.parse(await call("call", { name: "browser_wait_download", target, args: { id: journal[0].id } }));
    assert.equal(waited.id, journal[0].id);
  });
  let watchId;
  await step("watcher-save", async () => {
    const saved = JSON.parse(await call("call", { name: "browser_watch_save",
      args: { name: "Personal harness watch", url: `${origin}/`, text: name, interval_minutes: 1 } }));
    watchId = saved.id;
    assert.ok(watchId, "watch save must return an id");
  });
  await step("watcher-run", async () => {
    const watches = JSON.parse(await call("call", { name: "browser_watches" }));
    assert.ok(watches.some(watch => watch.id === watchId), "saved watch must be listed");
    const run = JSON.parse(await call("call", { name: "browser_watch_run", target, args: { id: watchId } }));
    assert.equal(run.progress?.lastMatched, true, `watch run must match: ${JSON.stringify(run)}`);
  });
  await step("watcher-delete", async () => {
    assert.match(await call("call", { name: "browser_watch_remove", args: { id: watchId } }), /Deleted/);
    const watches = JSON.parse(await call("call", { name: "browser_watches" }));
    assert.ok(!watches.some(watch => watch.id === watchId), "removed watch must leave the list");
  });
  let scriptId;
  await step("script-save", async () => {
    const saved = JSON.parse(await call("call", { name: "browser_script_save",
      args: { name: "Personal harness script", origin, kind: "javascript", code: "(()=>{window.__wtScript='ok';return 'ok';})()" } }));
    scriptId = saved.id;
    assert.ok(scriptId, "script save must return an id");
  });
  await step("script-list-get", async () => {
    const scripts = JSON.parse(await call("call", { name: "browser_scripts" }));
    assert.ok(scripts.some(script => script.id === scriptId), "saved script must be listed");
    const got = JSON.parse(await call("call", { name: "browser_script_get", args: { id: scriptId } }));
    assert.match(got.code, /__wtScript/);
  });
  await step("script-run", async () => {
    await call("call", { name: "browser_script_run", target, args: { id: scriptId } });
    assert.equal(await evaluate("window.__wtScript ?? null"), "ok");
  });
  await step("script-delete", async () => {
    await call("call", { name: "browser_script_remove", args: { id: scriptId } });
    const scripts = JSON.parse(await call("call", { name: "browser_scripts" }));
    assert.ok(!scripts.some(script => script.id === scriptId), "removed script must leave the list");
  });
  let styleId;
  await step("style-save-list-get", async () => {
    const saved = JSON.parse(await call("call", { name: "browser_script_save",
      args: { name: "Personal harness style", origin, kind: "css", code: "h1{color:rgb(0, 128, 0)}" } }));
    styleId = saved.id;
    const scripts = JSON.parse(await call("call", { name: "browser_scripts" }));
    assert.ok(scripts.some(script => script.id === styleId && script.kind === "css"), "saved CSS must be listed as a style");
    const got = JSON.parse(await call("call", { name: "browser_script_get", args: { id: styleId } }));
    assert.match(got.code, /rgb\(0, 128, 0\)/);
  });
  await step("style-delete", async () => {
    await call("call", { name: "browser_script_remove", args: { id: styleId } });
    const scripts = JSON.parse(await call("call", { name: "browser_scripts" }));
    assert.ok(!scripts.some(script => script.id === styleId), "removed style must leave the list");
  });
  let recordingId;
  let siteHost;
  await step("recording", async () => {
    const namedMarker = `recorded-${randomUUID()}`;
    const pausedMarker = `paused-${randomUUID()}`;
    const passwordMarker = `fixture-${randomUUID()}`;
    const site = new URL(origin).host;
    await evaluate(`document.querySelector("form").insertAdjacentHTML("beforeend", '<label for="fixture-password">Fixture password</label><input id="fixture-password" type="password">')`);
    const recording = async name => JSON.parse(await call("call", { name, target }));
    const typeFixture = async (label, text) => call("act", {
      target, action: "type", ref: await freshRef(label), args: { text, replace: true },
    });
    const started = JSON.parse(await call("call", { name: "browser_record_start", target }));
    recordingId = started.id;
    assert.ok(recordingId, "record start must return a session id");
    await typeFixture("Full name", namedMarker);
    const paused = await recording("browser_record_pause");
    assert.equal(paused.paused, true);
    await typeFixture("Full name", pausedMarker);
    assert.equal((await recording("browser_record_status")).events, paused.events);
    assert.equal((await recording("browser_record_resume")).paused, false);
    await typeFixture("Fixture password", passwordMarker);
    const stopped = await recording("browser_record_stop");
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.events, paused.events + 1);
    const evidence = await call("call", { name: "browser_site_session", args: { site, id: recordingId } });
    const flowName = "Recorded signed-in fixture";
    const saved = JSON.parse(await call("call", { name: "browser_recording_save_flow", args: { site, id: recordingId, name: flowName } }));
    const exported = await call("call", { name: "library_export", args: {} });
    for (const marker of [namedMarker, pausedMarker, passwordMarker]) {
      assert.ok(!evidence.includes(marker) && !exported.includes(marker), "a recorded value escaped into storage or export");
    }
    const replay = await call("call", { name: "get_flow", args: { site, name: flowName } });
    assert.equal(saved.inputs.length, 2, "both recorded controls must use named inputs");
    assert.equal(JSON.parse(replay).steps.length, 3, "the paused action must not become a recorded step");
    // The password control was added only for this test. Skip the flow's open
    // step to exercise both saved inputs on the same live test fixture.
    const inputs = Object.fromEntries(saved.inputs.map(input => [input.name, `replay-${input.name}`]));
    const run = JSON.parse(await call("call", { name: "run_flow", target, args: { site, name: flowName, from: 1, inputs } }));
    assert.equal(run.done.length, 2, "both named controls must replay successfully");
    const normalInput = saved.inputs.find(input => input.description === "Full name");
    const passwordInput = saved.inputs.find(input => input.description === "Fixture password");
    assert.ok(normalInput && passwordInput);
    assert.equal(await evaluate("document.querySelector('#wi-name').value"), inputs[normalInput.name]);
    assert.equal(await evaluate("document.querySelector('#fixture-password').value"), inputs[passwordInput.name]);
  });
  await step("sites", async () => {
    const sites = JSON.parse(await call("call", { name: "browser_sites" }));
    const site = sites.find(item => String(item.host).startsWith("127.0.0.1"));
    assert.ok(site, `no recorded 127.0.0.1 site: ${JSON.stringify(sites)}`);
    siteHost = site.host;
    const sessions = JSON.parse(await call("call", { name: "browser_site_sessions", args: { site: siteHost } }));
    assert.ok(sessions.some(item => item.id === recordingId), "recording session must be listed for the site");
    assert.match(await call("call", { name: "browser_site_map", args: { site: siteHost } }), /Recorded:/);
    await call("call", { name: "browser_site_notes", args: { site: siteHost, text: "personal harness note" } });
    assert.match(await call("call", { name: "browser_site_notes", args: { site: siteHost } }), /personal harness note/);
  });
  const flowSite = new URL(origin).host;
  const flowName = "Personal harness flow";
  await step("flow-save-list", async () => {
    const saved = JSON.parse(await call("call", { name: "save_flow",
      args: { site: flowSite, name: flowName, steps: [{ do: "open", url: `${origin}/` }, { do: "click", name: "Fixture button" }] } }));
    assert.equal(saved.name, flowName);
    const flows = JSON.parse(await call("call", { name: "list_flows", args: { site: flowSite } }));
    assert.ok(flows.some(flow => flow.name === flowName), "saved flow must be listed");
  });
  await step("flow-run", async () => {
    const run = JSON.parse(await call("call", { name: "run_flow", target, args: { site: flowSite, name: flowName } }));
    assert.equal(run.done.length, 2, `flow must complete both steps: ${JSON.stringify(run)}`);
  });
  await step("flow-delete", async () => {
    await call("call", { name: "delete_flow", args: { site: flowSite, name: flowName } });
    const flows = JSON.parse(await call("call", { name: "list_flows", args: { site: flowSite } }));
    assert.ok(!flows.some(flow => flow.name === flowName), "deleted flow must leave the list");
  });
  await step("change-requests", async () => {
    // Host/library-level cells: seed the same record the tray writes, then
    // exercise get/resolve through the MCP host on this personal session.
    const requestId = randomUUID();
    await mkdir(join(settingsHome, "library", "change-requests"), { recursive: true });
    await writeFile(join(settingsHome, "library", "change-requests", requestId + ".json"), JSON.stringify({
      id: requestId, name: "Personal harness request", origin, message: "Harness fixture request.",
      created: Date.now(), attachments: [],
    }));
    const unwrap = value => Array.isArray(value) ? value : value.data ?? value.requests ?? value;
    const listed = unwrap(JSON.parse(await call("call", { name: "browser_change_requests", args: {} })));
    assert.ok(Array.isArray(listed) && listed.some(item => item.id === requestId), "seeded request must be listed");
    const replied = JSON.parse(await call("call", { name: "browser_change_reply", args: { id: requestId, reply: "Resolved by the personal harness." } }));
    assert.equal((replied.data ?? replied).resolved, true);
    const after = unwrap(JSON.parse(await call("call", { name: "browser_change_requests", args: {} })));
    assert.ok(Array.isArray(after) && !after.some(item => item.id === requestId), "resolved request must leave the open list");
  });
  await step("handoff", async () => {
    const activeApproved = await fixtureTab();
    assert.equal(activeApproved.active, true, "the primary fixture tab must be selected for handoff");
    target = activeApproved.target;
    const handed = await call("call", { name: "browser_handoff", target, args: { message: "Personal harness handoff" } }, 30_000);
    assert.match(handed, /handed off/i);
    assert.match(await readFile(join(settingsHome, "pause"), "utf8"), /Personal harness handoff/);
    // Attempt another action while paused and expect refusal.
    await assert.rejects(call("observe", { target, full: true }, 10_000), /paused|stopped/i,
      "automation must be refused while paused");
    // Click Resume in the real harness tray via UI Automation.
    await trayPoll(async () => {
      if (await trayButtonPresent("Resume")) {
        await trayInvokeButton("Resume");
      } else if (await trayButtonPresent("Open Wintether control center")) {
        await trayInvokeButton("Open Wintether control center");
      }
      return !existsSync(join(settingsHome, "pause"));
    }, Boolean, "pause marker cleared by tray Resume");
    const marker = await call("call", { name: "browser_evaluate", target,
      args: { expression: "document.querySelector('#marker')?.textContent" } });
    assert.match(marker, /personal-marker/);
  });
  await step("dialog", async () => {
    target = (await fixtureTab()).target;
    const parseDialogId = text => {
      try {
        const dialog = JSON.parse(text);
        return dialog.present === true && /^dialog-\d+$/.test(dialog.dialog_id) ? dialog.dialog_id : null;
      } catch { return null; }
    };
    const openAndInspect = async (selector, kind) => {
      // Schedule the fixture action so the opening MCP request can return.
      // Only the answer tool below is responsible for resolving the real modal.
      await evaluate(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        if (!button) throw new Error("Missing fixture control");
        setTimeout(() => button.click(), 1500);
        return true;
      })()`);
      const deadline = Date.now() + 20_000;
      let inspected;
      do {
        inspected = await call("act", { target, action: "dialog", args: { action: "inspect" } }, 45_000);
        const dialogId = parseDialogId(inspected);
        if (dialogId) {
          assert.equal(JSON.parse(inspected).kind, kind);
          return dialogId;
        }
        await delay(150);
      } while (Date.now() < deadline);
      throw new Error(`The blocked tab did not report a current dialog: ${inspected}`);
    };
    // 1. Alert: listen/inspect and accept while blocked, verify page resumed.
    await evaluate("(()=>{const b=document.querySelector('#alert-btn'); delete b.dataset.after; b.dataset.result='';})()");
    const alertDialogId = await openAndInspect("#alert-btn", "alert");
    await call("act", { target, action: "dialog", args: { action: "accept", dialog_id: alertDialogId } }, 45_000);
    assert.equal(await evaluate("document.querySelector('#alert-btn').dataset.after"), "resumed", "alert must resume page");
    assert.equal(await evaluate("document.querySelector('#alert-btn').dataset.result"), "accepted");
    // Stale dialog ID must be refused.
    await assert.rejects(
      call("act", { target, action: "dialog", args: { action: "accept", dialog_id: alertDialogId } }, 10_000),
      "stale dialog ID must be refused");
    // 2. Confirm: dismiss and verify the page received false ("dismissed").
    await evaluate("(()=>{const b=document.querySelector('#confirm-btn'); delete b.dataset.after; b.dataset.result='';})()");
    const confirmDialogId = await openAndInspect("#confirm-btn", "confirm");
    await call("act", { target, action: "dialog", args: { action: "dismiss", dialog_id: confirmDialogId } }, 45_000);
    assert.equal(await evaluate("document.querySelector('#confirm-btn').dataset.after"), "resumed", "confirm must resume page");
    assert.equal(await evaluate("document.querySelector('#confirm-btn').dataset.result"), "dismissed");
  });
  if (!releaseChecksOnly) {
    console.log("step: new-tab");
    const newTab = JSON.parse(await call("call", { name: "browser_new_tab", target, args: { url: `${origin}/ping` } }));
    assert.ok(newTab.tab_id ?? newTab.target_id, "New tab must return identifiers");
    const tabsAfter = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    assert.equal(tabsAfter.length, 2, "New tab must be discoverable on the approved window");
    const extra = tabsAfter.find(tab => tab.target !== target);
    assert.ok(extra);
    await call("call", { name: "browser_close_tab", target: extra.target });
    const tabsFinal = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    assert.equal(tabsFinal.length, 1, "Closed tab must leave the approved window");
  }
  await step("request-bypass", async () => {
    target = (await fixtureTab()).target;
    // Open the second-origin link in the same browser window, prove it is
    // inaccessible before grant, stays inaccessible after denial, becomes
    // accessible only after an explicit additional grant, and a third origin
    // stays outside the grant.
    const tabsBefore = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    assert.equal(tabsBefore.length, 1, "start with only the primary approved tab");
    await call("act", { target, action: "click", ref: await freshRef("Second origin fixture") }, 30_000);
    await delay(800);
    const tabsUnapproved = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    assert.ok(!tabsUnapproved.some(t => String(t.url).startsWith(secondOrigin)),
      "second origin must remain hidden before additional grant");
    // Denial keeps the second origin inaccessible.
    const denied = await withTrayConsent(
      call("call", { target: window.target, name: "browser_session", args: { mode: "personal", origins: [origin, secondOrigin] } }, 60_000)
        .then(() => ({ allowed: true }), error => ({ allowed: false, error })),
      { button: "Deny", deny: true });
    assert.equal(denied.allowed, false, "denying additional origin must refuse access");
    assert.equal(denied.error.code, "approval_required", "the request must be denied by the approval gate");
    const tabsAfterDeny = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    assert.ok(!tabsAfterDeny.some(t => String(t.url).startsWith(secondOrigin)),
      "second origin must stay inaccessible after denial");
    // Explicit additional grant opens access to secondOrigin only.
    await withTrayConsent(
      call("call", { target: window.target, name: "browser_session", args: { mode: "personal", origins: [origin, secondOrigin] } }, 120_000),
      { button: "Allow once" });
    const tabsAfterGrant = JSON.parse(await call("find", { kind: "tabs", window: window.target })).tabs;
    const secondTab = tabsAfterGrant.find(t => String(t.url).startsWith(secondOrigin));
    assert.ok(secondTab, "second origin tab must be visible in the same window after grant");
    const secondMarker = await call("call", { name: "browser_evaluate", target: secondTab.target,
      args: { expression: "document.querySelector('#marker')?.textContent" } });
    assert.match(secondMarker, /second-origin-marker/);
    const secondOutline = await call("observe", { target: secondTab.target, full: true });
    const thirdReached = once(thirdFixture, "request", { signal: AbortSignal.timeout(20_000) });
    thirdReached.catch(() => {});
    await call("act", { target: secondTab.target, action: "click", ref: refFor(secondOutline, "Open next origin") });
    await thirdReached;
    const { tabs: stillScoped } = JSON.parse(await call("find", { kind: "tabs", window: window.target }));
    assert.ok(!stillScoped.some(t => String(t.url).startsWith(thirdOrigin)),
      "third origin must stay outside the grant after opening its fixture");
    await call("call", { name: "browser_close_tab", target: secondTab.target });
  });
  await call("call", { name: "end_session" }, 12_000);
  await assert.rejects(call("observe", { target, full: true }, 12_000));
  if (releaseChecksOnly) {
    assert.deepEqual(new Set(coverage.map(result => result.step)), releaseSteps, "Every selected release check must run.");
  }
  console.log("coverage summary", JSON.stringify(coverage));
  if (coverage.some(result => result.status === "FAIL")) {
    console.error(JSON.stringify({ browser, status: "FAILED",
      failedSteps: coverage.filter(result => result.status === "FAIL").map(result => result.step) }));
    process.exitCode = 1;
  } else {
    const scope = releaseChecksOnly ? [...releaseSteps].join(", ") : "full profile checks";
    console.log(`Verified ${browser} personal-profile consent, ${scope} and revocation.`);
  }
} catch (error) {
  const consent = /^(approval_required|browser_consent_required)$/.test(error.code ?? "") ||
    error.message === "Download approval was denied or unavailable.";
  const status = consent ? "PENDING_USER_CONSENT" :
    /unsupported|does not support|existing-profile setup is not implemented/i.test(error.message) ?
      "UNSUPPORTED_BROWSER_CONNECTION" : "FAILED";
  console.error(JSON.stringify({ browser, status, reason: error.message }));
  process.exitCode = status === "PENDING_USER_CONSENT" ? 2 : status === "UNSUPPORTED_BROWSER_CONNECTION" ? 3 : 1;
} finally {
  try { await call("call", { name: "end_session" }, 12000); } catch {}
  await client.close();
  if (tray && tray.exitCode === null && tray.signalCode === null) {
    tray.kill();
    await once(tray, "exit");
  }
  fixture.close();
  fixture.closeAllConnections();
  secondFixture.close();
  secondFixture.closeAllConnections();
  thirdFixture.close();
  thirdFixture.closeAllConnections();
  await rm(destination, { recursive: true, force: true });
  await rm(settingsHome, { recursive: true, force: true });
}
