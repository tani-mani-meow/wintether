import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-phase6-dispatch-"));
process.env.WINTETHER_HOME = home;
process.env.WINTETHER_DOWNLOADS = join(home, "downloads");
const execAsync = promisify(execFile);
const { saveFlow } = await import("../host/flows.js");
const { dispatchFlow } = await import("../host/wintether-flows.js");
const { browserLibrary, libraryTools, listRecords, storeRecord } = await import("../host/browser-library.js");
const { registerWintether } = await import("../host/wintether-tools.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

const signal = () => new AbortController().signal;
const fakeSnapshot = query => async () => ({
  refs: [{ ref: "r1", name: query === "Password" ? "Password" : "Go", role: "button" }],
  outline: "button Go",
  snapshot: { id: "s1", complete: true },
});

test("selector-only flow step fails with a clear per-step error and never acts", async () => {
  saveFlow({ site: "selector.example.com", name: "Selector Only",
    steps: [{ do: "click", selector: "#go" }] });
  const calls = [];
  let snapshots = 0;
  const result = await dispatchFlow("run_flow",
    { site: "selector.example.com", name: "Selector Only", inputs: {} }, {},
    signal(),
    async () => { snapshots++; return fakeSnapshot()(); },
    async action => { calls.push(action); });
  assert.equal(result.why, "failed");
  assert.equal(result.failedStep, 1);
  assert.match(result.note, /Selector-only flow steps cannot be resolved/);
  assert.match(result.note, /no CSS-selector-to-ref mapping/);
  assert.match(result.note, /#go/);
  assert.equal(calls.length, 0);
  assert.equal(snapshots, 0);

  // The name-addressed path is unchanged: it still resolves to the ref.
  saveFlow({ site: "selector.example.com", name: "By Name",
    steps: [{ do: "click", name: "Go", role: "button" }] });
  const named = await dispatchFlow("run_flow",
    { site: "selector.example.com", name: "By Name", inputs: {} }, {},
    signal(), fakeSnapshot("Go"), async action => { calls.push(action); });
  assert.equal(named.next, null);
  assert.deepEqual(calls, [{ action: "click", ref: "r1", args: {} }]);
});

test("pdf flow step routes act pdf and saves the returned file (personal-style)", async () => {
  saveFlow({ site: "pdf.example.com", name: "Save Pdf",
    steps: [{ do: "pdf", value: "report.pdf" }] });
  const calls = [];
  const act = async action => {
    calls.push(action);
    assert.equal(action.action, "pdf");
    assert.match(action.args.destination_path, /\.pdf$/);
    await mkdir(dirname(action.args.destination_path), { recursive: true });
    await writeFile(action.args.destination_path, "%PDF-1.4 fake\n/Type /Page\n%%EOF");
    return { destination_path: action.args.destination_path };
  };
  const result = await dispatchFlow("run_flow",
    { site: "pdf.example.com", name: "Save Pdf", inputs: {} }, {},
    signal(), fakeSnapshot(), act);
  assert.equal(result.next, null, JSON.stringify(result));
  assert.match(result.done[0], /Saved .*report\.pdf/);
  const saved = join(home, "downloads", "report.pdf");
  assert.ok(existsSync(saved));
  assert.match(readFileSync(saved, "utf8"), /^%PDF-/);
});

test("pdf flow step reads the managed-style artifact path", async () => {
  saveFlow({ site: "pdf.example.com", name: "Save Managed Pdf",
    steps: [{ do: "pdf", value: "managed-report.pdf" }] });
  const artifact = join(home, "managed-artifact.pdf");
  await writeFile(artifact, "%PDF-1.4 managed\n/Type /Page\n/Type /Page\n%%EOF");
  const act = async action => {
    assert.equal(action.action, "pdf");
    return { path: artifact, bytes: 42 };
  };
  const result = await dispatchFlow("run_flow",
    { site: "pdf.example.com", name: "Save Managed Pdf", inputs: {} }, {},
    signal(), fakeSnapshot(), act);
  assert.equal(result.next, null, JSON.stringify(result));
  assert.match(result.done[0], /Saved .*managed-report\.pdf/);
  assert.match(result.done[0], /2 pages/);
  assert.ok(existsSync(join(home, "downloads", "managed-report.pdf")));
});

test("secret flow step forwards only the secret name; the value never reaches the result", async () => {
  saveFlow({ site: "secret.example.com", name: "Login",
    steps: [{ do: "type", name: "Password", secret: "vault-pass" }] });
  const secretValue = "super-secret-value-123";
  const store = new Map([["vault-pass", secretValue]]);
  const calls = [];
  const act = async action => {
    calls.push(action);
    // Fake secret store resolution, like perform/managed dispatch: the
    // plaintext is consumed here and only the filled outcome comes back.
    const typed = store.get(action.args.secret);
    assert.equal(typed, secretValue);
    calls.typed = typed;
  };
  const snapshot = async () => ({
    refs: [{ ref: "r1", name: "Password", role: "textbox" }],
    outline: "textbox Password",
    snapshot: { id: "s1", complete: true },
  });
  const result = await dispatchFlow("run_flow",
    { site: "secret.example.com", name: "Login", inputs: {} }, {},
    signal(), snapshot, act);
  assert.equal(result.next, null, JSON.stringify(result));
  assert.equal(calls[0].action, "type");
  assert.equal(calls[0].args.secret, "vault-pass");
  assert.equal(calls[0].args.text, undefined);
  assert.equal(calls.typed, secretValue);
  assert.equal(JSON.stringify(result).includes(secretValue), false);
  assert.equal(JSON.stringify(calls[0].args).includes(secretValue), false);
});

test("gallery scripts can be enabled after review, with origin re-validated", async () => {
  assert.ok(libraryTools.includes("browser_script_enable"));
  const id = "22222222-2222-4222-8222-222222222222";
  await storeRecord("scripts", { id, name: "Imported", origin: "https://example.com",
    kind: "javascript", code: "window.__phase6 = 1", enabled: false });
  let runs = 0;
  const runScript = async script => { runs++; return `ran ${script.code}`; };
  await assert.rejects(
    browserLibrary("browser_script_run", { id }, runScript), /disabled/);
  assert.equal(runs, 0);

  const enabled = await browserLibrary("browser_script_enable", { id });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.code, undefined);
  assert.equal(await browserLibrary("browser_script_run", { id }, runScript), "ran window.__phase6 = 1");
  assert.equal(runs, 1);

  // A record whose origin no longer passes save's validation stays disabled.
  const badId = "33333333-3333-4333-8333-333333333333";
  await storeRecord("scripts", { id: badId, name: "Bad", origin: "file:///etc/passwd",
    kind: "javascript", code: "1", enabled: false });
  await assert.rejects(browserLibrary("browser_script_enable", { id: badId }));
  const records = await listRecords("scripts");
  assert.equal(records.find(record => record.id === badId).enabled, false);
  await assert.rejects(
    browserLibrary("browser_script_run", { id: badId }, runScript), /disabled/);
});

test("personal act type with a secret resolves via the store and act pdf saves via the engine", async t => {
  const secretValue = "phase6-secret-value-456";
  const captured = { typed: [], pdf: [] };
  const ok = data => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  const driver = {
    generation: "gen1",
    personal: true,
    async ready() {
      return new Map([
        ["browser_page_data", { inputSchema: { properties: { kind: { enum: ["origin"] } } } }],
        ["browser_type", { inputSchema: {} }],
        ["browser_pdf", { inputSchema: {} }],
      ]);
    },
    async call(name, args = {}) {
      switch (name) {
        case "list_windows": return ok({ windows: [{ pid: 111, window_id: 222, app_name: "Chrome", title: "Browser" }] });
        case "browser_prepare": return ok({ message: "Ready" });
        case "get_browser_state":
          return args.target_id
            ? ok({ target_id: args.target_id, tab_id: args.tab_id,
                page: { title: "Example", url: "https://example.com/" },
                snapshot: { id: "s1", complete: true },
                refs: [{ ref: "s1:1", role: "textbox", name: "Password", actions: ["type"] }],
                outline: 'textbox "Password"' })
            : ok({ target_id: "t1", tabs: [{ tab_id: "tab1", title: "Example", url: "https://example.com/", active: true }] });
        case "browser_page_data": return ok({ origin: "https://example.com" });
        case "browser_type": captured.typed.push(args.text); return ok({});
        case "browser_pdf": {
          captured.pdf.push(args.destination_path);
          await mkdir(dirname(args.destination_path), { recursive: true });
          await writeFile(args.destination_path, "%PDF-1.4 fake\n/Type /Page\n%%EOF");
          return ok({ path: args.destination_path });
        }
        default: return ok({});
      }
    },
  };
  const handlers = new Map();
  const server = {
    registerTool(name, _definition, handler) { handlers.set(name, handler); },
    server: { getClientVersion: () => ({ name: "phase6-test" }) },
  };
  const control = {
    registerTabs() {}, registerRevoke() {}, assertRunning() {},
    begin() { return () => {}; }, cue() {}, share() {},
    async approve() { return true; },
  };
  const close = registerWintether(server, driver, control);
  t.after(async () => { await close(); });
  const tool = async (name, args) => handlers.get(name)(args, { signal: signal() });
  const body = result => result.content.filter(part => part.type === "text").map(part => part.text).join("\n");

  // Real DPAPI-backed secret file in the fake store's on-disk format.
  const { stdout } = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `ConvertFrom-SecureString (ConvertTo-SecureString ${JSON.stringify(secretValue)} -AsPlainText -Force)`]);
  await mkdir(join(home, "secrets"), { recursive: true });
  await writeFile(join(home, "secrets", "vault-pass.json"),
    JSON.stringify({ origin: "https://example.com", protected: stdout.trim() }));

  const windows = JSON.parse(body(await tool("find", { kind: "windows" })));
  const windowTarget = windows.windows[0].target;
  const session = await tool("call", { name: "browser_session", target: windowTarget,
    args: { mode: "personal", origin: "https://example.com" } });
  assert.equal(session.isError, undefined, body(session));
  const tabs = JSON.parse(body(await tool("find", { kind: "tabs", window: windowTarget })));
  const tabTarget = tabs.tabs[0].target;
  assert.match(body(await tool("observe", { target: tabTarget })), /Password/);

  const typed = await tool("act", { target: tabTarget, action: "type", ref: "s1:1",
    args: { secret: "vault-pass" } });
  assert.equal(typed.isError, undefined, body(typed));
  assert.equal(body(typed), "Secret filled");
  assert.equal(body(typed).includes(secretValue), false);
  assert.deepEqual(captured.typed, [secretValue]);

  const destination = join(home, "personal.pdf");
  const pdf = await tool("act", { target: tabTarget, action: "pdf",
    args: { destination_path: destination } });
  assert.equal(pdf.isError, undefined, body(pdf));
  assert.deepEqual(captured.pdf, [destination]);
  assert.match(await readFile(destination, "utf8"), /^%PDF-/);
  assert.ok(readdirSync(home).includes("personal.pdf"));
});
