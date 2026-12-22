
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createPipeServer } from "node:net";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { once } from "node:events";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { migrateAgentRegistrations } from "../host/wintether-migrate.js";
import { configureStableCodex } from "../host/setup.js";
import { Driver } from "../host/wintether-driver.js";
const execAsync = promisify(execFile);

const cli = fileURLToPath(new URL("../host/wintether.js", import.meta.url));
test("Stable launcher migration backs up and updates only the Codex Wintether entry", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "wintether-launcher-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const directory = join(scratch, ".codex");
  const skills = join(scratch, "skill");
  await mkdir(directory);
  await mkdir(skills);
  await writeFile(join(skills, "SKILL.md"), "# Wintether\n");
  const source = '[mcp_servers.wintether]\r\ncommand = "old"\r\nargs = ["old.js"]\r\nstartup_timeout_sec = 60\r\n\r\n[mcp_servers.other]\r\ncommand = "other"\r\n';
  const file = join(directory, "config.toml");
  await writeFile(file, source);
  const other = join(scratch, ".claude.json");
  await writeFile(other, '{"mcpServers":{"other":{}}}');
  const result = configureStableCodex(join(scratch, "installed"), skills, scratch);
  assert.equal(result.clients[0].status, "updated");
  assert.equal(await readFile(result.backup, "utf8"), source);
  const current = await readFile(file, "utf8");
  assert.match(current, /launcher\.mjs/);
  assert.match(current, /startup_timeout_sec = 60/);
  assert.ok(current.endsWith('[mcp_servers.other]\r\ncommand = "other"\r\n'));
  assert.equal(await readFile(other, "utf8"), '{"mcpServers":{"other":{}}}');
  assert.equal(configureStableCodex(join(scratch, "installed"), skills, scratch).clients[0].status, "ok");
});
async function connect(t, beforeConnect) {
  const home = await mkdtemp(join(tmpdir(), "wintether-test-"));
  await beforeConnect?.(home);
  const client = new Client({ name: "wintether-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli], stderr: "inherit",
    env: { ...process.env, WINTETHER_HOME: home, WINTETHER_ALLOW_PERSONAL: "0" },
  });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(transport);
  return { client, home };
}

async function call(client, name, args, ok = true) {
  const result = await client.callTool({ name, arguments: args });
  const body = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
  assert.equal(!result.isError, ok, body);
  return { body, content: result.content };
}

test("Change requests expose user-selected images and accept one reply", async t => {
  const { client, home } = await connect(t);
  const id = "aaa0668a-eb70-44cd-887e-4c04f70f1596";
  const root = join(home, "library", "change-requests");
  const images = join(root, "images", id);
  await mkdir(images, { recursive: true });
  await writeFile(join(root, id + ".json"), JSON.stringify({
    id, name: "Update headline", origin: "https://example.test", message: "Use the reference image.",
    created: Date.now(), attachments: [{ filename: "reference.png", extension: "png" }],
  }));
  await writeFile(join(images, "0.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKPgAAAAASUVORK5CYII=", "base64"));
  const request = (name, args, ok) => call(client, "call", { name, args }, ok);
  assert.equal(JSON.parse((await request("browser_change_requests")).body)[0].id, id);
  const detail = await request("browser_change_request", { id });
  assert.equal(detail.content.length, 1);
  const withImage = await request("browser_change_request", { id, include_images: true });
  assert.equal(withImage.content[1].mimeType, "image/png");
  await request("browser_change_reply", { id, reply: "The requested heading was updated." });
  assert.match((await request("browser_change_reply", { id, reply: "Duplicate" }, false)).body, /already has a reply/);
  assert.deepEqual(JSON.parse((await request("browser_change_requests")).body), []);
});

test("MCP exposes compact discovery and refuses unavailable targets", async t => {
  const { client, home } = await connect(t);
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(tool => tool.name), ["find", "observe", "act", "run", "wait", "capture", "tools", "call"]);
  const unavailable = await call(client, "observe", { target: "w999" }, false);
  assert.match(unavailable.body, /Unknown target/);
  const personal = await call(client, "call", { name: "browser_session", args: { mode: "personal" } }, false);
  assert.match(personal.body, /personal_disabled/);
  const marker = join(home, "pause");
  await writeFile(marker, "");
  assert.match((await call(client, "observe", { target: "w999" }, false)).body, /paused or stopped/);
  await rm(marker);
  assert.match((await call(client, "observe", { target: "w999" }, false)).body, /Unknown target/);
});

test("Migrates named registrations and keeps a restorable backup", async t => {
  const home = await mkdtemp(join(tmpdir(), "wintether-migrate-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".codex"));
  const file = join(home, ".codex", "config.toml");
  const wintether = '[mcp_servers.wintether]\ncommand = "wintether"\n';
  const existing = '[mcp_servers.other]\ncommand = "other"\n';
  const old = '[mcp_servers."previous"]\ncommand = "previous"\n[mcp_servers."previous".env]\nTEST = "a"\n';
  await writeFile(file, old + existing + wintether);
  const rows = [{ id: "codex", name: "Codex", status: "ok" }];
  const [result] = migrateAgentRegistrations(rows, { home, names: ["previous"] });
  assert.equal(await readFile(result.backup, "utf8"), old + existing + wintether);
  assert.equal(await readFile(file, "utf8"), existing + wintether);
  assert.deepEqual(migrateAgentRegistrations(rows, { home, names: ["previous"] }), []);
});

test("Windows and extension-free Chromium MCP workflow", {
  skip: process.env.WINTETHER_TEST_WINDOWS !== "1",
  timeout: 90_000,
}, async t => {
  let allowDownload = false;
  let allowDesktop = false;
  let requests = 0;
  const { client, home } = await connect(t, async home => {
    const hash = createHash("sha256").update(home.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);
    const pipe = createPipeServer(socket => {
      const lines = createInterface({ input: socket });
      lines.on("error", () => {});
      lines.on("line", line => {
        const message = JSON.parse(line);
        if (message.type !== "approval") return;
        if (message.title === "Allow this Windows action?") {
          socket.write(JSON.stringify({ id: message.id, allow: allowDesktop }) + "\n");
          return;
        }
        if (message.title === "Run this saved workflow?") {
          socket.write(JSON.stringify({ id: message.id, allow: true }) + "\n");
          return;
        }
        if (message.title === "Allow this browser action?") {
          socket.write(JSON.stringify({ id: message.id, allow: true }) + "\n");
          return;
        }
        requests++;
        assert.equal(message.title, "Allow this download?");
        socket.write(JSON.stringify({ id: message.id, allow: allowDownload }) + "\n");
      });
    });
    pipe.listen("\\\\.\\pipe\\Wintether-" + hash);
    await once(pipe, "listening");
    t.after(() => { pipe.close(); });
  });
  const fixture = createServer((req, res) => {
    if (req.url === "/file") {
      if (!req.headers.cookie?.split(/;\s*/).includes("private_fixture=allowed")) {
        res.writeHead(403).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "content-disposition": 'attachment; filename="fixture.txt"' });
      res.end("Wintether native download fixture");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": [
      "public_fixture=visible; SameSite=Strict",
      "private_fixture=allowed; SameSite=Strict; HttpOnly",
    ] });
    res.end('<title>Wintether fixture</title><main><h1>Extension-free fixture</h1><button onclick="this.textContent=\'Confirmed\'">Confirm</button><a href="/file">Download fixture</a><table><tr><td>Private reader fixture</td></tr></table></main>');
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  t.after(() => new Promise(resolve => fixture.close(resolve)));

  const starting = await call(client, "call", { name: "browser_session", args: { mode: "temporary" } });
  const { windows: [window] } = JSON.parse(starting.body);
  assert.ok(window?.target);
  const desktop = await call(client, "observe", { target: window.target });
  assert.match(desktop.body, /Refs:/);
  const { tabs: [tab] } = JSON.parse((await call(client, "find", { kind: "tabs", window: window.target })).body);
  assert.ok(tab?.target);
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  const run = await call(client, "run", { target: tab.target, steps: [{ action: "navigate", args: { url } }] });
  assert.match(run.body, /1\/1 completed/);
  assert.match(run.body, /Extension-free fixture/);
  const row = run.body.split("\n").find(line => /^p\d+:\d+.*Confirm/.test(line));
  const ref = row?.match(/p\d+:\d+/)?.[0];
  assert.ok(ref, run.body);
  const clicked = await call(client, "run", {
    target: tab.target,
    steps: [{ action: "click", ref, args: { input_route: "dom_event" } }],
  });
  assert.match(clicked.body, /Confirmed/);
  const stale = await call(client, "run", {
    target: tab.target,
    steps: [{ action: "click", ref }, { action: "navigate", args: { url: "about:blank" } }],
  }, false);
  assert.match(stale.body, /0\/2 completed/);
  assert.match((await call(client, "observe", { target: tab.target })).body, /Confirmed/);
  const capture = await call(client, "capture", { target: tab.target, max_dimension: 256 });
  assert.ok(capture.content.some(part => part.type === "image"));
  const flow = { site: "127.0.0.1", name: "fixture", steps: [
    { do: "open", url }, { do: "click", role: "button", name: "Confirm" },
  ] };
  await call(client, "call", { name: "save_flow", args: flow });
  const original = JSON.parse((await call(client, "call", { name: "get_flow",
    args: { site: flow.site, name: flow.name } })).body);
  const edited = JSON.parse((await call(client, "call", { name: "update_flow",
    args: { ...flow, description: "Local fixture", expected_updated: original.updated } })).body);
  assert.equal(edited.description, "Local fixture");
  assert.match((await call(client, "call", { name: "update_flow",
    args: { ...flow, expected_updated: original.updated } }, false)).body, /changed/);
  assert.equal(JSON.parse((await call(client, "call", { name: "validate_flow",
    args: { site: flow.site, name: flow.name } })).body).valid, true);
  await call(client, "call", { name: "copy_flow", args: { site: flow.site, name: flow.name, new_name: "fixture copy" } });
  assert.match((await call(client, "call", { name: "copy_flow",
    args: { site: flow.site, name: flow.name, new_name: "fixture copy" } }, false)).body, /already exists/);
  const replay = await call(client, "call", {
    name: "run_flow", target: tab.target, args: { site: flow.site, name: flow.name },
  });
  assert.equal(JSON.parse(replay.body).done.length, 2);
  assert.match((await call(client, "observe", { target: tab.target })).body, /Confirmed/);
  const routine = JSON.parse((await call(client, "call", { name: "desktop_routine_save",
    args: { name: "Maximize browser window", app: window.app, steps: [{ action: "click", locator: { label: "Maximize" } }] },
  })).body);
  await call(client, "call", { name: "desktop_record_start", target: window.target });
  assert.equal(JSON.parse((await call(client, "call", {
    name: "desktop_routine_run", target: window.target, args: { id: routine.id },
  })).body).completed, 1);
  const recorded = JSON.parse((await call(client, "call", { name: "desktop_record_stop", target: window.target,
    args: { save_as: "Recorded maximize" } })).body);
  assert.equal(recorded.routine.steps[0].locator.label, "Maximize");
  assert.equal(recorded.skipped, 0);
  const configureApp = policy => writeFile(join(home, "settings.json"),
    JSON.stringify({ appPolicies: { [window.app]: policy } }));
  await configureApp("read-only");
  await call(client, "observe", { target: window.target });
  assert.match((await call(client, "act", { target: window.target, action: "key", args: { key: "Escape" } }, false)).body,
    /read-only/);
  assert.match((await call(client, "call", { target: window.target, name: "get_desktop_state" }, false)).body,
    /shared desktop operation/);
  await configureApp("ask");
  assert.match((await call(client, "act", { target: window.target, action: "key", args: { key: "Escape" } }, false)).body,
    /approval was denied/);
  allowDesktop = true;
  await call(client, "act", { target: window.target, action: "key", args: { key: "Escape", delivery_mode: "foreground" } });
  await configureApp("blocked");
  assert.match((await call(client, "observe", { target: window.target }, false)).body, /blocked/);
  const available = JSON.parse((await call(client, "find", { kind: "windows" })).body).windows;
  assert.ok(available.every(item => item.pid !== window.pid || item.window_id !== window.window_id));
  await writeFile(join(home, "settings.json"), "{}");
  const downloadDir = join(home, "downloads");
  await mkdir(downloadDir);
  const downloadRef = async () => (await call(client, "observe", { target: tab.target, full: true })).body
    .split("\n").find(line => /^p\d+:\d+.*Download fixture/.test(line))?.match(/p\d+:\d+/)?.[0];
  const download = async ok => {
    const reference = await downloadRef();
    assert.ok(reference);
    return call(client, "act", { target: tab.target, action: "download", ref: reference,
      args: { destination_root: downloadDir } }, ok);
  };
  assert.match((await call(client, "act", { target: tab.target, action: "download",
    ref: await downloadRef(), args: { destination_root: "relative" } }, false)).body, /absolute destination/);
  assert.equal(requests, 0);
  assert.match((await download(false)).body, /approval was denied/);
  assert.deepEqual(await readdir(downloadDir), []);
  allowDownload = true;
  await download(true);
  const files = await readdir(downloadDir);
  assert.equal(files.length, 1);
  assert.equal(await readFile(join(downloadDir, files[0]), "utf8"), "Wintether native download fixture");
  assert.equal(requests, 2);
  await call(client, "call", { name: "end_session" });
  await call(client, "observe", { target: tab.target }, false);
  if (process.env.WINTETHER_TEST_NATIVE_PAGE_DATA === "1") {
    const driver = new Driver();
    const session = "wintether-test-page-data";
    try {
      const prepared = await driver.call("browser_prepare", { session, allow_launch: true, profile: { mode: "isolated_new" } });
      assert.ok(prepared.structuredContent?.prepared_pid);
      const opened = await driver.call("list_windows", { pid: prepared.structuredContent.prepared_pid });
      const [{ pid, window_id }] = opened.structuredContent.windows;
      const binding = await driver.call("get_browser_state", { session, pid, window_id });
      const scope = { session, target_id: binding.structuredContent.target_id, tab_id: binding.structuredContent.tabs[0].tab_id };
      assert.notEqual((await driver.call("browser_navigate", { ...scope, url })).isError, true);
      const result = await driver.call("browser_page_data", { ...scope, kind: "tables", origin: new URL(url).origin });
      assert.deepEqual(result.structuredContent?.data, [[["Private reader fixture"]]], JSON.stringify(result));
      const wrongOrigin = await driver.call("browser_page_data", { ...scope, kind: "tables", origin: "https://example.test" });
      assert.equal(wrongOrigin.isError, true);
      const pageData = (await driver.ready()).get("browser_page_data").inputSchema;
      if (pageData.properties.kind.enum.includes("text")) {
        const origin = new URL(url).origin;
        const sample = await driver.call("browser_page_data", { ...scope, kind: "text", origin, text_limit: 7 });
        assert.equal(sample.structuredContent?.data.text.length, 7);
        assert.equal(sample.structuredContent?.data.next, 7);
        const keys = await driver.call("browser_page_data", { ...scope, kind: "cookie-names", origin });
        assert.deepEqual(keys.structuredContent?.data, [{ name: "public_fixture" }]);
      }
    } finally {
      try { await driver.call("end_session", { session }); } finally { await driver.close(); }
    }
  }
});

test("Managed Chromium exposes advanced browser tools under local policy", {
  skip: process.env.WINTETHER_TEST_WINDOWS !== "1",
  timeout: 90_000,
}, async t => {
  const { client, home } = await connect(t, async home => {
    await writeFile(join(home, "settings.json"), JSON.stringify({ approvalMode: "full" }));
  });
  const fixture = createServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, { "Content-Disposition": 'attachment; filename="example.txt"', "Content-Type": "text/plain" });
      res.end("Wintether download");
      return;
    }
    if (req.url === "/pixel.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKPgAAAAASUVORK5CYII=", "base64"));
      return;
    }
    const page = `<title>Managed browser fixture</title>
      <h1>Example</h1><button onclick="this.textContent='Clicked'">Confirm</button>
      <button onclick="alert('Test alert')">Open dialog</button><a href="/download">Download</a>
      <label for="secret">Password</label><input id="secret" type="password">
      <label for="artifact">Select file</label><input id="artifact" type="file">
      <button id="pointer-target" style="position:absolute;left:40px;top:40px;padding:6px 14px" onclick="this.textContent='Pointer clicked '+(event.detail||1)">Pointer target</button>
      <button onclick="this.remove()">Self vanish</button>
      <form>
        <label for="name-field">Full name</label><input id="name-field" name="full_name" type="text">
        <label for="choice">Choice</label><select id="choice" name="choice"><option value="red">Red</option><option value="blue">Blue</option></select>
        <label for="agree">Agree</label><input id="agree" name="agree" type="checkbox">
      </form>
      <img src="/pixel.png" alt="Sample pixel">
      <table><caption>Report</caption><tr><th>Name</th></tr><tr><td>Quarterly</td></tr></table>
      <script>localStorage.setItem('sample', 'value'); console.log('Fixture log');</script>`;
    res.writeHead(200, { "Content-Type": "text/html", "Content-Length": Buffer.byteLength(page), "Set-Cookie": "example=xyz; HttpOnly" });
    res.end(page);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  const profile = {
    mode: process.env.WINTETHER_TEST_MANAGED_MODE ?? "temporary",
    engine: "managed", headless: true, advanced: true,
    browser: process.env.WINTETHER_TEST_MANAGED_BROWSER ?? "chrome",
  };
  const startup = await call(client, "call", { name: "browser_session", args: profile });
  const { session, tabs: [{ target }] } = JSON.parse(startup.body);
  const action = (action, args, ref, ok = true) => call(client, "act", { target, action, args, ref }, ok);
  const capability = (name, args, ok = true) => call(client, "call", { target, name, args }, ok);
  const row = (body, label) => body.split("\n").find(line => line.includes(label))?.match(/^m\d+:\d+/)?.[0];

  await action("navigate", { url });
  const excerpt = JSON.parse((await capability("browser_text", { limit: 8 })).body);
  assert.equal(excerpt.text.length, 8);
  assert.equal(excerpt.next, 8);
  assert.match(JSON.parse((await capability("browser_text", { offset: excerpt.next })).body).text, /Confirm/);
  const recording = JSON.parse((await capability("browser_record_start")).body);
  const outline = (await call(client, "observe", { target })).body;
  assert.equal((await call(client, "observe", { target })).body, "Unchanged");
  const click = row(outline, "Confirm");
  assert.ok(click, outline);
  const paused = JSON.parse((await capability("browser_record_pause")).body);
  assert.equal(paused.paused, true);
  await action("click", {}, row(outline, "Open dialog"));
  await action("dialog", { choice: "dismiss" });
  assert.equal(JSON.parse((await capability("browser_record_status")).body).events, paused.events);
  assert.equal(JSON.parse((await capability("browser_record_resume")).body).paused, false);
  await action("click", {}, click);
  await call(client, "wait", { target, text: "Clicked", timeout_ms: 1000 });
  // Coordinate click (click_at) on the absolutely positioned button.
  await action("pointer", { x: 70, y: 52 });
  await call(client, "wait", { target, text: "Pointer clicked 1", timeout_ms: 1000 });
  const updated = (await call(client, "observe", { target })).body;
  // Multi-field fill: a bad field is reported, the rest still fill.
  const filled = JSON.parse((await action("fill", { fields: [
    { name: "missing_field", value: "x" },
    { ref: row(updated, "Full name"), value: "Ada Lovelace" },
    { ref: row(updated, "Choice"), value: "blue" },
    { ref: row(updated, "Agree"), value: true },
  ] })).body);
  assert.equal(filled.filled, 3);
  assert.equal(filled.failed, 1);
  assert.equal(filled.fields[0].ok, false);
  assert.deepEqual(filled.fields.slice(1).map(field => field.ok), [true, true, true]);
  // Ref waits: visible first, then gone after the element removes itself.
  const selfVanish = row(updated, "Self vanish");
  assert.ok(selfVanish, updated);
  await call(client, "wait", { target, ref: selfVanish, timeout_ms: 1000 });
  await action("click", {}, selfVanish);
  await call(client, "wait", { target, ref: selfVanish, gone: true, timeout_ms: 2000 });
  await call(client, "wait", { target, text: "Self vanish", gone: true, timeout_ms: 2000 });
  await action("click", {}, click, false);
  assert.match((await action("click", {}, row(updated, "Open dialog"))).body, /Test alert/);
  await action("dialog", { choice: "accept" });
  const download = JSON.parse((await action("download", {}, row(updated, "Download"))).body);
  assert.equal(await readFile(download.path, "utf8"), "Wintether download");
  const history = JSON.parse((await capability("browser_downloads")).body);
  assert.equal(history.length, 1);
  assert.equal(history[0].status, "completed");
  assert.equal(history[0].id, download.id);
  assert.equal(history[0].bytes, download.bytes);
  const completed = JSON.parse((await capability("browser_wait_download", { timeout_ms: 1000 })).body);
  assert.deepEqual(completed, history[0]);
  assert.match((await capability("browser_wait_download", { after: download.id, timeout_ms: 10 }, false)).body,
    /No download completed/);
  // A plain click that starts a download is journaled and captured on wait.
  await action("click", {}, row(updated, "Download"));
  const clickDownload = JSON.parse((await capability("browser_wait_download",
    { after: download.id, timeout_ms: 3000 })).body);
  assert.equal(clickDownload.status, "completed");
  assert.equal(clickDownload.state, "completed");
  assert.equal(clickDownload.filename, "example.txt");
  assert.ok(clickDownload.path);
  assert.equal(await readFile(clickDownload.path, "utf8"), "Wintether download");
  const clickHistory = JSON.parse((await capability("browser_downloads")).body);
  assert.equal(clickHistory.length, 2);
  assert.equal(clickHistory[1].id, clickDownload.id);
  assert.equal(clickHistory[1].filename, "example.txt");
  assert.deepEqual(JSON.parse((await capability("browser_wait_download", { id: clickDownload.id })).body),
    clickDownload);
  const localFile = join(home, "unapproved.txt");
  await writeFile(localFile, "local test");
  await writeFile(join(home, "settings.json"), JSON.stringify({ approvalMode: "approve" }));
  assert.match((await action("upload", { files: [localFile] }, row(updated, "Select file"), false)).body,
    /Upload approval was denied or unavailable/);
  await action("upload", { files: [download.path] }, row(updated, "Select file"));
  const tables = JSON.parse((await capability("browser_tables")).body);
  assert.equal(tables.tables[0].caption, "Report");
  assert.deepEqual(tables.tables[0].headers, ["Name"]);
  assert.deepEqual(tables.tables[0].rows, [["Quarterly"]]);
  const media = JSON.parse((await capability("browser_media")).body);
  const pixel = JSON.parse((await capability("browser_save_media", { url: media[0].url })).body);
  assert.equal((await readFile(pixel.path)).subarray(1, 4).toString(), "PNG");
  assert.match((await capability("browser_console")).body, /Fixture log/);
  const requests = JSON.parse((await capability("browser_network")).body);
  assert.ok(requests.some(entry => entry.status === 200));
  assert.doesNotMatch((await capability("browser_cookies")).body, /xyz/);
  assert.match((await capability("browser_storage")).body, /sample/);
  await capability("browser_evaluate", { expression: "document.title" }, false);
  await writeFile(join(home, "settings.json"), JSON.stringify({ allowBrowserScripts: true, allowBackgroundWatches: true, approvalMode: "full" }));
  assert.match((await capability("browser_evaluate", { expression: "document.title" })).body, /Managed browser fixture/);
  assert.equal((await capability("browser_evaluate", {
    expression: "document.querySelector('#name-field').value + '|' + document.querySelector('#choice').value + '|' + document.querySelector('#agree').checked",
  })).body, "Ada Lovelace|blue|true");
  const { stdout: encrypted } = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "ConvertFrom-SecureString (ConvertTo-SecureString 'mock-phrase' -AsPlainText -Force)"]);
  await mkdir(join(home, "secrets"));
  const secretFile = join(home, "secrets", "example.json");
  await writeFile(secretFile, JSON.stringify({ origin: "http://localhost", protected: encrypted.trim() }));
  const password = row(updated, "Password");
  assert.match((await capability("browser_secret_fill", { name: "example", ref: password }, false)).body, /another origin/);
  await writeFile(secretFile, JSON.stringify({ origin: new URL(url).origin, protected: encrypted.trim() }));
  assert.equal((await capability("browser_secret_fill", { name: "example", ref: password })).body, "Secret filled");
  assert.equal((await capability("browser_evaluate", { expression: "document.querySelector('#secret').value === 'mock-phrase'" })).body, "true");
  const request = requests.find(entry => entry.resource === "document");
  assert.match((await capability("browser_response", { id: request.id })).body, /Quarterly/);
  const saved = JSON.parse((await capability("browser_script_save", {
    name: "Page title", kind: "javascript", origin: url, code: "document.title",
  })).body);
  assert.match((await capability("browser_script_run", { id: saved.id })).body, /Managed browser fixture/);
  await capability("browser_style", { css: "h1 { color: rgb(13, 14, 15) }" });
  assert.match((await capability("browser_evaluate", { expression: "getComputedStyle(document.querySelector('h1')).color" })).body, /13, 14, 15/);
  await capability("browser_style_clear");
  // A window flag, not a DOM write: documentElement is null when init
  // scripts run before the page is parsed.
  const installed = JSON.parse((await capability("browser_install_userscript", {
    script: "window.__wintetherUserscript = 'installed';",
  })).body);
  assert.equal(installed.applied, true);
  assert.ok(installed.identifier);
  assert.equal((await capability("browser_evaluate", {
    expression: "window.__wintetherUserscript",
  })).body, "installed");
  await action("reload", {});
  assert.equal((await capability("browser_evaluate", {
    expression: "window.__wintetherUserscript",
  })).body, "installed");
  const removedScript = JSON.parse((await capability("browser_remove_userscript",
    { identifier: installed.identifier })).body);
  assert.equal(removedScript.removed, true);
  assert.equal((await capability("browser_evaluate", {
    expression: "window.__wintetherUserscript ?? null",
  })).body, "null");
  await capability("browser_emulate", { width: 900, height: 600 });
  assert.equal((await capability("browser_evaluate", { expression: "innerWidth" })).body, "900");
  await capability("browser_emulate_reset");
  assert.ok(JSON.parse((await capability("browser_record_stop")).body).events > 1);
  assert.match((await capability("browser_site_session", { id: recording.id, site: new URL(url).host })).body, /click/);
  const recordedFlow = JSON.parse((await capability("browser_recording_save_flow", {
    id: recording.id, site: new URL(url).host, name: "Recorded fixture",
  })).body);
  assert.ok(recordedFlow.steps > 1);
  const origin = new URL(url).origin;
  await writeFile(join(home, "settings.json"), JSON.stringify({ sitePolicies: { [origin]: { action: "read-only" } } }));
  assert.match((await action("key", { key: "Enter" }, undefined, false)).body, /site is read-only/i);
  assert.match((await capability("browser_tables")).body, /Quarterly/);
  await writeFile(join(home, "settings.json"), JSON.stringify({ sitePolicies: { [origin]: { action: "every-action" } } }));
  assert.match((await action("key", { key: "Enter" }, undefined, false)).body, /approval was denied or unavailable/i);
  await writeFile(join(home, "settings.json"), JSON.stringify({ allowBrowserScripts: true, allowBackgroundWatches: true, approvalMode: "full" }));
  await capability("browser_watch_save", { name: "Report watch", url, text: "Quarterly", interval_minutes: 1 });
  const notifier = await execAsync(process.execPath, [cli, "watches"], { env: { ...process.env, WINTETHER_HOME: home }, timeout: 30000 });
  assert.equal(JSON.parse(notifier.stdout)[0].name, "Report watch");
  const pdf = JSON.parse((await capability("browser_pdf")).body);
  assert.match((await readFile(pdf.path)).subarray(0, 5).toString(), /^%PDF-/);
  assert.equal((await call(client, "capture", { target, max_dimension: 384 })).content[0].type, "image");
  const newTab = JSON.parse((await capability("browser_new_tab", { url })).body);
  assert.equal(JSON.parse((await call(client, "find", { kind: "tabs", window: session })).body).total, 2);
  await call(client, "call", { target: newTab.target, name: "browser_close_tab" });
  if (profile.mode === "dedicated") {
    await capability("browser_evaluate", { expression: "localStorage.setItem('wintether-persistence', 'fixture')" });
  }
  await writeFile(join(home, "settings.json"), JSON.stringify({ blockedSites: ["127.0.0.1"] }));
  assert.match((await call(client, "observe", { target }, false)).body, /blocked/);
  await call(client, "call", { target: session, name: "end_session" });
  await writeFile(join(home, "settings.json"), "{}");
  if (profile.mode === "dedicated") {
    const restarted = JSON.parse((await call(client, "call", { name: "browser_session", args: profile })).body);
    const reopened = restarted.tabs[0].target;
    await call(client, "act", { action: "navigate", target: reopened, args: { url } });
    const storage = (await call(client, "call", { name: "browser_storage", target: reopened })).body;
    assert.match(storage, /wintether-persistence/);
    await call(client, "call", { name: "end_session", target: restarted.session });
  }
  const readOnly = JSON.parse((await call(client, "call", { name: "browser_session",
    args: { mode: "temporary", engine: "managed", headless: true, read_only: true } })).body);
  const readOnlyTarget = readOnly.tabs[0].target;
  await call(client, "act", { target: readOnlyTarget, action: "navigate", args: { url } });
  assert.match((await call(client, "act", { target: readOnlyTarget, action: "key", args: { key: "Enter" } }, false)).body, /read-only/);
  await call(client, "call", { target: readOnly.session, name: "end_session" });
});
