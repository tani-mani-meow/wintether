// Managed-browser capability acceptance for the inventory entries that the
// browser matrix (scripts/check-windows.mjs) and resilience harness do not
// exercise end-to-end: hover/type/select_option/press_key/scroll/drag,
// video_frame, gallery list/get/remove for scripts and CSS styles, recorded
// site list/map/sessions/notes, watcher list/run/delete, flow
// list/run/delete, and (headed only) wait_for_user handoff.
//
// Every area asserts a real effect in the page or library, not merely the
// absence of an error. Runs against the public MCP host surface only, in a
// temporary WINTETHER_HOME, mirroring scripts/check-managed-resilience.mjs.
//
// Usage: node scripts/check-managed-capabilities.mjs [--browser=chrome|opera|msedge]
//        [--mode=temporary|dedicated] [--only <substring>]
//        WINTETHER_MANAGED_HEADED=1 for a visible run (required for handoff).
// Exit code: 1 if any area FAILs (SKIP of handoff in headless runs is not fatal).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const cli = fileURLToPath(new URL("../host/wintether.js", import.meta.url));
const argv = process.argv.slice(2);
const argValue = (prefix) => argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
const browser = argValue("--browser=") ?? process.env.WINTETHER_TEST_MANAGED_BROWSER ?? "chrome";
const mode = argValue("--mode=") ?? process.env.WINTETHER_TEST_MANAGED_MODE ?? "temporary";
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1]?.toLowerCase() : null;
if (!["chrome", "opera", "msedge"].includes(browser)) throw new Error("--browser must be chrome, opera or msedge.");
if (!["temporary", "dedicated"].includes(mode)) throw new Error("--mode must be temporary or dedicated.");
const headless = process.env.WINTETHER_MANAGED_HEADED !== "1";
setTimeout(() => { console.error("RESULT area=overall status=FAIL detail=overall watchdog timeout"); process.exit(2); }, 10 * 60_000).unref();

class Skip extends Error {}

const interactionPage = `<!doctype html><title>Capability fixture</title>
<style>#dragSrc,#dragDst{width:140px;height:48px;border:1px solid #333;padding:6px}</style>
<button id="hoverBtn">Hover me</button><span id="hoverOut">not hovered</span>
<button id="keyBtn">Key button</button><span id="keyCount">0</span>
<label for="name-field">Full name</label><input id="name-field" type="text">
<label for="choice">Choice</label><select id="choice"><option value="red">Red</option><option value="blue">Blue</option></select>
<button id="dragSrc" draggable="true">Drag source</button>
<button id="dragDst">Drop target</button>
<button id="flowBtn" onclick="document.querySelector('#flowCount').textContent = Number(document.querySelector('#flowCount').textContent) + 1">Flow target</button>
<span id="flowCount">0</span>
<p>Quarterly capability report</p>
<video id="vid" width="320" height="180" autoplay muted playsinline></video>
<canvas id="cv" width="320" height="180" style="display:none"></canvas>
<div style="height:3000px">tall spacer</div>
<script>
  document.querySelector('#hoverBtn').addEventListener('mouseover', () => { document.querySelector('#hoverOut').textContent = 'hovered'; });
  document.querySelector('#keyBtn').addEventListener('click', () => { const el = document.querySelector('#keyCount'); el.textContent = Number(el.textContent) + 1; });
  const src = document.querySelector('#dragSrc'), dst = document.querySelector('#dragDst');
  src.addEventListener('pointerdown', () => { window.__dragging = true; });
  src.addEventListener('dragstart', (event) => { window.__dragging = true; event.dataTransfer?.setData('text/plain', 'src'); });
  dst.addEventListener('pointerup', () => { if (window.__dragging) dst.textContent = 'dropped'; window.__dragging = false; });
  dst.addEventListener('dragover', (event) => event.preventDefault());
  dst.addEventListener('drop', (event) => { event.preventDefault(); dst.textContent = 'dropped'; });
  const cv = document.querySelector('#cv'), ctx = cv.getContext('2d');
  const vid = document.querySelector('#vid');
  vid.srcObject = cv.captureStream(10);
  let x = 0;
  (function draw() { ctx.fillStyle = 'rgb(' + (x % 255) + ',80,160)'; ctx.fillRect(0, 0, 320, 180); ctx.fillStyle = '#fff'; ctx.fillRect(x % 300, 20, 20, 140); x += 3; requestAnimationFrame(draw); })();
  vid.play().catch(() => {});
</script>`;

const fixture = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://127.0.0.1");
  if (pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": Buffer.byteLength(interactionPage) });
    return res.end(interactionPage);
  }
  res.writeHead(404); res.end("nope");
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
const actTop = (target, action, args = {}, ref, timeout) => mcpCall("act", { target, action, args, ...(ref ? { ref } : {}) }, timeout);
const observe = (target, timeout) => mcpCall("observe", { target, full: true }, timeout);
function parse(body) { try { return JSON.parse(body); } catch { return null; } }
function expectOk(result, what) {
  assert.equal(result.isError, false, `${what} failed: ${result.body.slice(0, 500)}`);
  return result.body;
}
async function openSession(timeout = 60_000) {
  const args = { mode, engine: "managed", browser, headless, advanced: true,
    ...(mode === "dedicated" ? { profile: `capcheck-${browser}` } : {}) };
  const body = expectOk(await callCap("browser_session", undefined, args, timeout), "browser_session");
  const parsed = parse(body);
  assert.ok(parsed?.session && parsed?.tabs?.[0]?.target, `browser_session shape: ${body.slice(0, 400)}`);
  return { session: parsed.session, target: parsed.tabs[0].target };
}
async function navigate(target, url = base + "/", timeout) {
  expectOk(await actTop(target, "navigate", { url }, undefined, timeout), `navigate ${url}`);
}
function refFor(body, label) {
  const ref = body.split("\n").find(line => line.includes(label))?.match(/^m\d+:\d+/)?.[0];
  assert.ok(ref, `no ref for ${JSON.stringify(label)} in:\n${body.slice(0, 1500)}`);
  return ref;
}
async function outline(target) { return expectOk(await observe(target), "observe"); }
async function evaluate(target, expression) {
  const body = expectOk(await callCap("browser_evaluate", target, { expression }), "browser_evaluate");
  return parse(body) ?? body;
}
async function poll(target, expression, expected, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await evaluate(target, expression).catch(error => error.message);
    if (String(last) === expected) return expected;
    await delay(250);
  }
  throw new Error(`${what}: expected ${JSON.stringify(expected)}, last=${JSON.stringify(last)}`);
}

// --------------------------------------------------------------------- areas
let session;
async function interaction() {
  const { target } = session;
  await navigate(target);
  // hover
  await actTop(target, "hover", {}, refFor(await outline(target), "Hover me"));
  await poll(target, "document.querySelector('#hoverOut').textContent", "hovered", "hover effect");
  // type
  await actTop(target, "type", { text: "Ada Lovelace" }, refFor(await outline(target), "Full name"));
  assert.equal(await evaluate(target, "document.querySelector('#name-field').value"), "Ada Lovelace");
  // select_option
  await actTop(target, "select", { value: "blue" }, refFor(await outline(target), "Choice"));
  assert.equal(await evaluate(target, "document.querySelector('#choice').value"), "blue");
  // press_key on the button (Enter activates it)
  await actTop(target, "key", { key: "Enter" }, refFor(await outline(target), "Key button"));
  await poll(target, "document.querySelector('#keyCount').textContent", "1", "key effect");
  // scroll down the tall page
  await actTop(target, "scroll", { y: 600 });
  const scrolled = await poll(target, "String(window.scrollY > 0)", "true", "scroll effect");
  assert.equal(scrolled, "true");
  // drag source onto the drop target (reload first: the scrolled outline no
  // longer includes the elements at the top of the page)
  await navigate(target);
  const fresh = await outline(target);
  expectOk(await actTop(target, "drag",
    { destination_ref: refFor(fresh, "Drop target") }, refFor(fresh, "Drag source"), 30_000), "drag");
  assert.equal(await poll(target, "document.querySelector('#dragDst').textContent", "dropped", "drag effect"), "dropped");
  return "hover mouseover, type fill, selectOption, Enter press, wheel scroll and drag-drop all took effect";
}

async function videoFrame() {
  const { target } = session;
  await navigate(target);
  await poll(target, "String(document.querySelector('video')?.readyState >= 2)", "true", "video ready", 15_000);
  const body = expectOk(await callCap("browser_video_frame", target, { index: 0 }), "browser_video_frame");
  const parsed = parse(body);
  assert.ok(parsed?.path, `video_frame shape: ${body.slice(0, 400)}`);
  const buf = await readFile(parsed.path);
  assert.ok(buf.length > 500, `video frame too small: ${buf.length} bytes`);
  assert.equal(buf[0], 0xff, "video frame is not a JPEG");
  assert.equal(buf[1], 0xd8, "video frame is not a JPEG");
  return `captured ${buf.length}-byte JPEG frame from <video> at ${parsed.path}`;
}

async function gallery() {
  const { target } = session;
  const origin = new URL(base).origin;
  const js = parse(expectOk(await callCap("browser_script_save", target,
    { name: "Cap JS", origin, kind: "javascript", code: "return document.title" }), "browser_script_save"));
  assert.ok(js?.id, `script save shape: ${JSON.stringify(js)}`);
  const css = parse(expectOk(await callCap("browser_script_save", target,
    { name: "Cap CSS", origin, kind: "css", code: "h1 { color: red; }" }), "browser_script_save (css)"));
  assert.ok(css?.id, `style save shape: ${JSON.stringify(css)}`);
  const listed = parse(expectOk(await callCap("browser_scripts", target), "browser_scripts"));
  assert.ok(Array.isArray(listed) && listed.some(item => item.id === js.id), "saved JS script missing from list");
  assert.ok(listed.some(item => item.id === css.id && item.kind === "css"), "saved CSS style missing from list (list_styles)");
  const fetched = parse(expectOk(await callCap("browser_script_get", target, { id: js.id }), "browser_script_get"));
  assert.equal(fetched.code, "return document.title");
  const fetchedCss = parse(expectOk(await callCap("browser_script_get", target, { id: css.id }), "browser_script_get (css)"));
  assert.equal(fetchedCss.kind, "css");
  assert.match(fetchedCss.code, /color: red/);
  expectOk(await callCap("browser_script_remove", target, { id: js.id }), "browser_script_remove (delete_script)");
  expectOk(await callCap("browser_script_remove", target, { id: css.id }), "browser_script_remove (delete_style)");
  const after = parse(expectOk(await callCap("browser_scripts", target), "browser_scripts after remove"));
  assert.ok(!after.some(item => item.id === js.id), "removed JS script still listed");
  assert.ok(!after.some(item => item.id === css.id), "removed CSS style still listed");
  return "script+css save, list (scripts/styles), get, and remove (delete_script/delete_style) verified";
}

async function sites() {
  const { target } = session;
  await navigate(target);
  const recording = parse(expectOk(await callCap("browser_record_start", target), "browser_record_start"));
  assert.ok(recording?.id, `record_start shape: ${JSON.stringify(recording)}`);
  await actTop(target, "click", {}, refFor(await outline(target), "Hover me"));
  const stopped = parse(expectOk(await callCap("browser_record_stop", target), "browser_record_stop"));
  assert.ok(stopped.events > 0, `recording captured no events: ${JSON.stringify(stopped)}`);
  const host = new URL(base).host;
  const siteList = parse(expectOk(await callCap("browser_sites", target), "browser_sites"));
  assert.ok(Array.isArray(siteList) && siteList.some(entry => String(entry.host).startsWith("127.0.0.1")),
    `fixture site missing from browser_sites: ${JSON.stringify(siteList)?.slice(0, 400)}`);
  const sessions = parse(expectOk(await callCap("browser_site_sessions", target, { site: host }), "browser_site_sessions"));
  assert.ok(Array.isArray(sessions) && sessions.some(entry => entry.id === recording.id),
    `recording session missing from browser_site_sessions: ${JSON.stringify(sessions)?.slice(0, 400)}`);
  const mapBody = expectOk(await callCap("browser_site_map", target, { site: host }), "browser_site_map");
  assert.match(mapBody + JSON.stringify(parse(mapBody) ?? ""), /Hover me|127\.0\.0\.1/);
  expectOk(await callCap("browser_site_notes", target, { site: host, text: "capability check note" }), "browser_site_notes write");
  const notes = expectOk(await callCap("browser_site_notes", target, { site: host }), "browser_site_notes read");
  assert.match(notes, /capability check note/);
  return "recorded session listed by browser_sites/site_sessions, site_map rendered, notes round-tripped";
}

async function watchers() {
  const { target } = session;
  const saved = parse(expectOk(await callCap("browser_watch_save", target,
    { name: "Cap watch", url: base + "/", text: "Quarterly", interval_minutes: 1 }), "browser_watch_save"));
  assert.ok(saved?.id, `watch save shape: ${JSON.stringify(saved)}`);
  const listed = parse(expectOk(await callCap("browser_watches", target), "browser_watches"));
  assert.ok(Array.isArray(listed) && listed.some(watch => watch.id === saved.id), "saved watcher missing from browser_watches");
  const run = parse(expectOk(await callCap("browser_watch_run", target, { id: saved.id }, 60_000), "browser_watch_run"));
  assert.ok(run?.progress?.lastMatched === true, `watch run did not match fixture text: ${JSON.stringify(run)?.slice(0, 500)}`);
  expectOk(await callCap("browser_watch_remove", target, { id: saved.id }), "browser_watch_remove");
  const after = parse(expectOk(await callCap("browser_watches", target), "browser_watches after remove"));
  assert.ok(!after.some(watch => watch.id === saved.id), "removed watcher still listed");
  return "watcher save/list, run matched 'Quarterly' with progress, remove verified";
}

async function flows() {
  const { target } = session;
  const flowSite = "127.0.0.1";
  expectOk(await callCap("save_flow", undefined,
    { site: flowSite, name: "Cap flow", steps: [{ do: "open", url: base + "/" }, { do: "click", name: "Flow target" }] }), "save_flow");
  const listed = parse(expectOk(await callCap("list_flows", undefined, { site: flowSite }), "list_flows"));
  assert.ok(Array.isArray(listed) && listed.some(flow => flow.name === "Cap flow"), `saved flow missing from list_flows: ${JSON.stringify(listed)?.slice(0, 400)}`);
  const run = parse(expectOk(await callCap("run_flow", target, { site: flowSite, name: "Cap flow" }, 60_000), "run_flow"));
  assert.ok(run && !run.next, `run_flow shape: ${JSON.stringify(run)?.slice(0, 400)}`);
  assert.equal(String(await evaluate(target, "document.querySelector('#flowCount').textContent")), "1");
  expectOk(await callCap("delete_flow", undefined, { site: flowSite, name: "Cap flow" }), "delete_flow");
  const after = parse(expectOk(await callCap("list_flows", undefined, { site: flowSite }), "list_flows after delete"));
  assert.ok(!after.some(flow => flow.name === "Cap flow"), "deleted flow still listed");
  return "flow save/list, run_flow clicked through on the managed tab (counter=1), delete verified";
}

async function handoff() {
  if (headless) throw new Skip("browser_handoff requires a visible window; rerun with WINTETHER_MANAGED_HEADED=1");
  const { target } = session;
  await navigate(target);
  const body = expectOk(await callCap("browser_handoff", target, { message: "Capability check handoff" }), "browser_handoff");
  assert.match(body, /handed off/i);
  const pauseFile = join(home, "pause");
  assert.ok(existsSync(pauseFile), "handoff did not create the pause marker");
  await rm(pauseFile, { force: true });
  assert.equal(await evaluate(target, "document.title"), "Capability fixture");
  return "headed handoff paused the host (pause marker present) and removing it resumed control";
}

const areas = [
  ["interaction", interaction],
  ["video-frame", videoFrame],
  ["gallery", gallery],
  ["sites", sites],
  ["watchers", watchers],
  ["flows", flows],
  ["handoff", handoff],
];

let failures = 0;
try {
  home = await mkdtemp(join(tmpdir(), "wintether-capcheck-"));
  await writeFile(join(home, "settings.json"),
    JSON.stringify({ approvalMode: "full", allowBrowserScripts: true, allowBackgroundWatches: true }));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  base = `http://127.0.0.1:${fixture.address().port}`;
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve(cli)], stderr: "inherit",
    env: { ...process.env, WINTETHER_HOME: home, WINTETHER_ALLOW_PERSONAL: "0" },
  });
  client = new Client({ name: "wintether-capabilities-check", version: "1.0.0" });
  await client.connect(transport);
  session = await openSession();
  for (const [name, run] of areas) {
    if (only && !name.includes(only) && !only.includes(name)) continue;
    const started = Date.now();
    try {
      const detail = await run();
      console.log(`RESULT area=${name} browser=${browser} mode=${mode} status=PASS duration_ms=${Date.now() - started} detail=${JSON.stringify(detail)}`);
    } catch (error) {
      const status = error instanceof Skip ? "SKIP" : "FAIL";
      if (status === "FAIL") failures++;
      console.log(`RESULT area=${name} browser=${browser} mode=${mode} status=${status} duration_ms=${Date.now() - started} detail=${JSON.stringify(String(error.message ?? error).slice(0, 600))}`);
    }
  }
} catch (error) {
  failures++;
  console.log(`RESULT area=harness browser=${browser} mode=${mode} status=FAIL duration_ms=0 detail=${JSON.stringify(String(error.message ?? error).slice(0, 600))}`);
} finally {
  try { if (session) await mcpCall("call", { name: "end_session", target: session.session }, 30_000); } catch {}
  try { await client?.close(); } catch {}
  try { fixture.closeAllConnections?.(); } catch {}
  await new Promise(r => fixture.close(() => r())).catch(() => {});
  for (let attempt = 0; attempt < 5 && home; attempt++) {
    try { await rm(home, { recursive: true, force: true }); break; }
    catch { await delay(500); }
  }
}
process.exitCode = failures ? 1 : 0;
