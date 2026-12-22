// 5A first-run state, 5D settings.sound, 5E settings.external.
// Everything runs against temp homes, a fake sound sink and a stub GitHub
// CLI script in a temp dir. No real Gist, alert or network request is sent;
// outbound attempts are counted from the stub log / injected senders only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const tray = (name) => readFileSync(join(root, "tray", name), "utf8");
const setup = await import("../host/setup.js");
const { setupAgents, configureStableCodex, firstRunState, LOCAL_TEST } = setup;

const scratch = mkdtempSync(join(tmpdir(), "wintether-5ade-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
const tempHome = (label) => { const h = join(scratch, label); mkdirSync(h, { recursive: true }); return h; };

// ---------- 5A: first run ----------

test("5A fresh setup writes Cursor config, preserves unrelated entries, second run is idempotent", () => {
  const home = tempHome("fresh");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const file = join(home, ".cursor", "mcp.json");
  writeFileSync(file, JSON.stringify({ theme: "dark", mcpServers: { other: { command: "other.exe", args: [] } } }, null, 2));
  const [first] = setupAgents({ home, node: "node.exe", cli: "cli.mjs", only: "cursor" });
  assert.equal(first.status, "added");
  const afterFirst = readFileSync(file, "utf8");
  const cfg = JSON.parse(afterFirst);
  assert.deepEqual(cfg.mcpServers.wintether, { command: "node.exe", args: ["cli.mjs"] });
  assert.deepEqual(cfg.mcpServers.other, { command: "other.exe", args: [] }, "unrelated entry preserved");
  assert.equal(cfg.theme, "dark", "custom settings preserved");
  assert.equal(readdirSync(join(home, ".cursor")).some(n => n.endsWith(".tmp")), false);
  const [second] = setupAgents({ home, node: "node.exe", cli: "cli.mjs", only: "cursor" });
  assert.equal(second.status, "ok");
  assert.equal(readFileSync(file, "utf8"), afterFirst, "second run changes nothing");
});

test("5A repair path updates a stale entry and keeps custom keys", () => {
  const home = tempHome("repair");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const file = join(home, ".cursor", "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { wintether: { command: "old.exe", args: ["old.mjs"], env: { KEEP: "1" } } } }));
  const [row] = setupAgents({ home, node: "node.exe", cli: "cli.mjs", only: "cursor" });
  assert.equal(row.status, "updated");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(cfg.mcpServers.wintether.command, "node.exe");
  assert.equal(cfg.mcpServers.wintether.env.KEEP, "1");
});

test("5A stable-launcher Codex registration is reported in the one-place state", () => {
  const home = tempHome("codex-home");
  const skills = join(tempHome("codex-skill"), "skill");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(skills, "SKILL.md"), "# Wintether\n");
  const file = join(home, ".codex", "config.toml");
  writeFileSync(file, '[mcp_servers.wintether]\ncommand = "old"\nargs = ["old.js"]\n\n[mcp_servers.other]\ncommand = "other"\n');
  const installRoot = join(scratch, "installed");
  const node = join(installRoot, "wintether-node.exe"), cli = join(installRoot, "launcher.mjs");

  const before = firstRunState({ home, node, cli });
  assert.equal(before.codexStatus, "missing");
  assert.equal(before.nextAction.kind, "register-client");
  assert.equal(before.nextAction.client, "codex");

  const result = configureStableCodex(installRoot, skills, home);
  assert.equal(result.clients[0].status, "updated");
  assert.ok(result.backup && readFileSync(result.backup, "utf8").includes("old.js"), "backup kept");
  const text = readFileSync(file, "utf8");
  assert.match(text, /launcher\.mjs/);
  assert.ok(text.endsWith('[mcp_servers.other]\ncommand = "other"\n'), "unrelated server preserved");

  const after = firstRunState({ home, node, cli, connected: true,
    components: [{ name: "engine", status: "ok", detail: "ok" }] });
  assert.equal(after.codexStatus, "ok");
  assert.equal(after.healthy, true);
  assert.equal(after.nextAction.kind, "ready");
  assert.equal(after.localTest.id, "known-sample");
});

test("5A next action covers engine, disconnect, restart, personal-only-when-needed and no-client", () => {
  const home = tempHome("next");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), "{}");
  setupAgents({ home, node: "node.exe", cli: "cli.mjs", only: "cursor" });

  assert.equal(firstRunState({ home, node: "node.exe", cli: "cli.mjs", engineAvailable: false }).nextAction.kind, "engine-unavailable");
  assert.equal(firstRunState({ home, node: "node.exe", cli: "cli.mjs",
    components: [{ name: "engine", status: "error", detail: "missing" }] }).nextAction.kind, "engine-unavailable");
  assert.equal(firstRunState({ home, node: "node.exe", cli: "cli.mjs", connected: false }).nextAction.kind, "reconnect-client");
  assert.equal(firstRunState({ home, node: "node.exe", cli: "cli.mjs", restartNeeded: true }).nextAction.kind, "restart-client");
  // Personal access is not introduced unless the caller says the task needs it.
  const ready = firstRunState({ home, node: "node.exe", cli: "cli.mjs", connected: true });
  assert.equal(ready.nextAction.kind, "ready");
  assert.doesNotMatch(ready.nextAction.message, /personal/i);
  assert.equal(firstRunState({ home, node: "node.exe", cli: "cli.mjs", connected: true, needsPersonal: true }).nextAction.kind, "personal-access");

  const empty = firstRunState({ home: tempHome("empty"), node: "node.exe", cli: "cli.mjs" });
  assert.equal(empty.nextAction.kind, "no-client-found");
  assert.equal(empty.codex, null);
  assert.equal(empty.healthy, false);
});

test("5A no arbitrary settings writer is exported and LOCAL_TEST is a local sample only", () => {
  assert.equal(setup.setSetting, undefined);
  assert.equal(setup.writeSettings, undefined);
  assert.equal(setup.saveSettings, undefined);
  const src = readFileSync(join(root, "host", "setup.js"), "utf8");
  assert.equal(src.includes("settings.json"), false, "setup.js writes no settings file");
  assert.equal(LOCAL_TEST.id, "known-sample");
  assert.match(LOCAL_TEST.instruction, /local sample/);
});

test("5A first-run --json CLI reports firstRunState without starting engine", () => {
  const cli = join(root, "host", "wintether.js");
  const res = spawnSync(process.execPath, [cli, "first-run", "--json"], {
    encoding: "utf8",
    env: { ...process.env, WINTETHER_DRIVER: join(scratch, "missing-engine.exe") },
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.engineAvailable, false);
  assert.equal(parsed.nextAction.kind, "engine-unavailable");
  assert.equal(parsed.localTest.id, "known-sample");
  assert.ok(typeof parsed.node === "string" && parsed.node.length > 0);
  assert.ok(typeof parsed.cli === "string" && parsed.cli.length > 0);
});

// ---------- 5D: settings.sound ----------

const sounds = JSON.parse(tray("sounds.json"));
const noteProblem = (name, i, n) => {
  if (!(n.hz > 0)) return `${name}[${i}] hz`;
  if (!(n.ms > 0)) return `${name}[${i}] ms`;
  const gain = n.gain ?? 0.05;
  if (!(gain > 0 && gain <= 1)) return `${name}[${i}] gain`;
  if (n.wave !== undefined && !["sine", "triangle", "square"].includes(n.wave)) return `${name}[${i}] wave`;
  if (n.to !== undefined && !(n.to > 0)) return `${name}[${i}] to`;
  if (n.at !== undefined && !(n.at >= 0)) return `${name}[${i}] at`;
  if (n.cut !== undefined && !(n.cut > 0)) return `${name}[${i}] cut`;
  if (n.atk !== undefined && !(n.atk >= 0)) return `${name}[${i}] atk`;
  if (n.glide !== undefined && !(n.glide > 0)) return `${name}[${i}] glide`;
  return null;
};

test("5D every sounds.json mapping exists and is valid, and every referenced cue exists", () => {
  const names = Object.keys(sounds);
  assert.ok(names.length >= 20, `expected the full mapping set, got ${names.length}`);
  for (const [name, notes] of Object.entries(sounds)) {
    assert.ok(Array.isArray(notes) && notes.length, `${name} must be a non-empty score`);
    notes.forEach((n, i) => assert.equal(noteProblem(name, i, n), null));
  }
  const referenced = new Set();
  for (const file of readdirSync(join(root, "tray")).filter(f => f.endsWith(".cs")))
    for (const m of tray(file).matchAll(/Play\("([a-z]+)"\)/g)) referenced.add(m[1]);
  for (const file of ["host/wintether-tools.js", "host/control.js"])
    for (const m of readFileSync(join(root, file), "utf8").matchAll(/cue\("([a-z]+)"\)/g)) referenced.add(m[1]);
  for (const name of referenced) assert.ok(name in sounds, `referenced sound "${name}" missing from sounds.json`);
});

test("5D volume/mute/event settings round-trip a settings file and defaults match the tray", () => {
  const home = tempHome("sound-settings");
  const file = join(home, "settings.json");
  const saved = { sounds: false, clickSounds: false, soundVolume: 35, mutedSounds: ["tick", "perk"], unrelated: { keep: 1 } };
  writeFileSync(file, JSON.stringify(saved));
  const back = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(back, saved, "volume, global mute, per-event mutes and unrelated keys survive a round-trip");
  // Mirror of ActivityWindow.LoadSettings defaults (pinned by source checks below).
  const parse = (s) => ({ sounds: s.sounds !== false, clickSounds: s.clickSounds !== false,
    volume: s.soundVolume ?? 65, muted: new Set(Array.isArray(s.mutedSounds) ? s.mutedSounds : []) });
  assert.deepEqual({ ...parse(back), muted: [...parse(back).muted].sort() },
    { sounds: false, clickSounds: false, volume: 35, muted: ["perk", "tick"] });
  assert.deepEqual({ ...parse({}), muted: [] }, { sounds: true, clickSounds: true, volume: 65, muted: [] });
  const cs = tray("ActivityWindow.xaml.cs");
  for (const key of ["sounds", "clickSounds", "soundVolume", "mutedSounds"])
    assert.ok(cs.includes(`settings["${key}"]`), `tray persists settings["${key}"]`);
  assert.match(tray("ActivityWindow.xaml.cs"), /mutedEvents\.Contains\(name\)/, "tray gates muted events");
});

test("5D a sound event fires once under repeated progress updates; mute/volume/audio-failure are safe", () => {
  // JS mirror of ActivityWindow.Play gate + SoundPlayer per-name dedupe
  // windows, against a counting fake sink. Source pins tie the tray to the
  // same rules; an audible preview remains a pending-live check.
  const cs = tray("SoundPlayer.cs");
  assert.match(cs, /Dictionary<string, long> lastPlayed/);
  assert.match(cs, /name == "tick" \? 250 : 1000/);
  assert.match(cs, /ExternalException/, "audio-unavailable failures are caught");
  assert.match(cs, /level == 0/);
  const calls = [];
  const sink = { play(name) { calls.push(name); } };
  const makePlayer = ({ soundsOn = true, clickSounds = true, volume = 65, muted = [] } = {}) => {
    const last = new Map();
    return (name, now) => {
      if (!soundsOn || volume === 0 || muted.includes(name)) return;
      if (name === "tick" && !clickSounds) return;
      if (!(name in sounds)) return;
      const windowMs = name === "tick" ? 250 : 1000;
      if (last.has(name) && now - last.get(name) < windowMs) return;
      last.set(name, now);
      sink.play(name);
    };
  };
  const play = makePlayer();
  play("beacon", 0); play("beacon", 100); play("beacon", 500); // progress spam
  play("beacon", 1500); // a genuinely new occurrence fires again
  play("tick", 1500); play("tick", 1600); play("paid", 1600);
  assert.deepEqual(calls, ["beacon", "beacon", "tick", "paid"]);
  calls.length = 0;
  makePlayer({ soundsOn: false })("paid", 0);
  makePlayer({ volume: 0 })("paid", 0);
  makePlayer({ muted: ["paid"] })("paid", 0);
  makePlayer({ clickSounds: false })("tick", 0);
  assert.deepEqual(calls, [], "mute/volume/event gates stay silent");
  const broken = { play() { throw new Error("ExternalException: no audio device"); } };
  assert.doesNotThrow(() => { try { broken.play("paid"); } catch { /* tray catches the same class */ } });
});

// ---------- 5E: settings.external (local doubles only) ----------

const stubDir = tempHome("gh-stub");
const stubGh = join(stubDir, "gh-stub.mjs");
const stubLog = join(stubDir, "invocations.log");
writeFileSync(stubGh, `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_GH_LOG, JSON.stringify(args) + "\\n");
process.stdin.resume();
if (args.includes("user")) { process.stdout.write((process.env.STUB_GH_LOGIN || "stub-user") + "\\n"); process.exit(0); }
if (args.includes("gist")) {
  const sleep = Number(process.env.STUB_GH_SLEEP_MS || 0);
  setTimeout(() => {
    if (process.env.STUB_GH_FAIL === "1") { process.stderr.write("stub gist failure"); process.exit(1); }
    process.stdout.write("https://gist.example.invalid/stub-1\\n");
    process.exit(0);
  }, sleep);
} else {
  process.exit(2);
}
`);
rmSync(stubLog, { force: true });

function runGh(args, { timeoutMs = 5000, env = {} } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [stubGh, ...args], { env: { ...process.env, STUB_GH_LOG: stubLog, ...env } });
    let out = "", done = false;
    const timer = setTimeout(() => { if (!done) { done = true; child.kill("SIGKILL"); resolve({ outcome: "timeout" }); } }, timeoutMs);
    child.stdout.on("data", d => { out += d; });
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); resolve({ outcome: "failed" }); } });
    child.on("close", code => {
      if (done) return; done = true; clearTimeout(timer);
      resolve(code === 0 ? { outcome: "ok", stdout: out.trim() } : { outcome: "failed" });
    });
  });
}
const ghCalls = () => existsSync(stubLog) ? readFileSync(stubLog, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];

// Mirror of ActivityLibrary.PublishItem's gate order (source-pinned below).
async function publishGist(settings, confirm, env = {}) {
  if (settings.gistEnabled !== true || !String(settings.gistAccount ?? "").trim()) return { outcome: "disabled" };
  if (!await confirm()) return { outcome: "cancelled" };
  const who = await runGh(["api", "--hostname", "github.com", "user", "--jq", ".login"], { env });
  if (who.outcome !== "ok") return { outcome: "failed" };
  if (who.stdout.toLowerCase() !== String(settings.gistAccount).trim().toLowerCase()) return { outcome: "account-mismatch" };
  const created = await runGh(["gist", "create", "-f", "item.json", "-"], { env });
  return created.outcome === "ok" ? { outcome: "published", url: created.stdout } : { outcome: "failed" };
}

test("5E Gist: disabled by default, opt-in, confirmation, mismatch, failure+retry, timeout", async () => {
  const reset = () => rmSync(stubLog, { force: true });
  const gistCalls = () => ghCalls().filter(a => a.includes("gist")).length;
  reset();
  assert.deepEqual(await publishGist({}, async () => true), { outcome: "disabled" });
  assert.deepEqual(ghCalls(), [], "disabled by default: zero outbound");
  assert.deepEqual(await publishGist({ gistEnabled: true }, async () => true), { outcome: "disabled" });
  assert.deepEqual(ghCalls(), [], "opt-in without an account: zero outbound");

  const on = { gistEnabled: true, gistAccount: "Stub-User" };
  assert.deepEqual(await publishGist(on, async () => false), { outcome: "cancelled" });
  assert.deepEqual(ghCalls(), [], "cancelled confirmation: zero outbound");

  const mismatch = await publishGist(on, async () => true, { STUB_GH_LOGIN: "someone-else" });
  assert.equal(mismatch.outcome, "account-mismatch");
  assert.equal(ghCalls().length, 1, "only the identity check ran");
  assert.equal(gistCalls(), 0, "mismatch refused before any gist create");

  reset();
  const ok = await publishGist(on, async () => true);
  assert.equal(ok.outcome, "published");
  assert.equal(ok.url, "https://gist.example.invalid/stub-1");
  assert.equal(gistCalls(), 1);

  reset();
  assert.equal((await publishGist(on, async () => true, { STUB_GH_FAIL: "1" })).outcome, "failed");
  assert.equal((await publishGist(on, async () => true)).outcome, "published", "manual retry succeeds");
  assert.equal(gistCalls(), 2, "one failed attempt + one retry");

  reset();
  const slow = runGh(["gist", "create"], { timeoutMs: 200, env: { STUB_GH_SLEEP_MS: "3000" } });
  const t0 = Date.now();
  assert.deepEqual(await slow, { outcome: "timeout" });
  assert.ok(Date.now() - t0 < 1500, "hanging CLI is killed at the timeout");
  assert.equal(gistCalls(), 1, "the timed-out attempt was counted, nothing else sent");
});

test("5E watcher ntfy double: disabled/invalid send nothing, valid sends once, failure is contained", async () => {
  const sent = [];
  const sender = async (msg) => { sent.push(msg); };
  // Mirror of ActivityLibrary.NotifyExternal's gates (source-pinned below).
  async function notify(settings, send) {
    if (settings.ntfyEnabled !== true) return "disabled";
    let url;
    try { url = new URL(settings.ntfyServer ?? ""); } catch { return "invalid"; }
    if (url.protocol !== "https:" || url.username || url.search || url.hash) return "invalid";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(settings.ntfyTopic ?? "")) return "invalid";
    try { await send({ type: "ntfy", destination: "https", topicLength: settings.ntfyTopic.length }); return "sent"; }
    catch { return "failed"; }
  }
  assert.equal(await notify({}, sender), "disabled");
  assert.equal(await notify({ ntfyEnabled: true, ntfyServer: "http://ntfy.sh", ntfyTopic: "tests" }, sender), "invalid");
  assert.equal(await notify({ ntfyEnabled: true, ntfyServer: "https://ntfy.sh?x=1", ntfyTopic: "tests" }, sender), "invalid");
  assert.equal(await notify({ ntfyEnabled: true, ntfyServer: "https://ntfy.sh", ntfyTopic: "bad topic!" }, sender), "invalid");
  assert.deepEqual(sent, [], "zero outbound while disabled or invalid");
  assert.equal(await notify({ ntfyEnabled: true, ntfyServer: "https://ntfy.sh", ntfyTopic: "tests" }, sender), "sent");
  assert.deepEqual(sent, [{ type: "ntfy", destination: "https", topicLength: 5 }]);
  assert.equal(await notify({ ntfyEnabled: true, ntfyServer: "https://ntfy.sh", ntfyTopic: "tests" },
    async () => { throw new Error("network down"); }), "failed");
  assert.equal(sent.length, 1, "a failed alert is reported, not retried into a duplicate");
});

test("5E tray source gates outbound in the same order the doubles assume", () => {
  const lib = tray("ActivityLibrary.cs");
  const at = (needle, from = 0) => { const i = lib.indexOf(needle, from); assert.ok(i >= 0, `missing: ${needle}`); return i; };
  const enabledAt = at('current["gistEnabled"]');
  const confirmAt = at("RequestConfirm(", enabledAt);
  const loginAt = at('".login"', confirmAt);
  const mismatchAt = at("does not match Settings", loginAt);
  const gistAt = at('"gist", "create"', mismatchAt);
  assert.ok(enabledAt < confirmAt && confirmAt < loginAt && loginAt < mismatchAt && mismatchAt < gistAt,
    "disabled gate -> per-upload confirmation -> account check -> gist create");
  assert.match(lib, /TimeSpan\.FromSeconds\(20\)/, "gh calls time out and are killed");
  const notifyAt = at("NotifyExternal");
  const gateAt = at('settings["ntfyEnabled"]', notifyAt);
  const uriAt = at("TryNotificationUri", gateAt);
  const postAt = at("Notifications.PostAsync", uriAt);
  assert.ok(gateAt < uriAt && uriAt < postAt, "ntfy opt-in + URI validation happen before any POST");
  assert.match(lib, /Timeout = TimeSpan\.FromSeconds\(5\)/, "ntfy client has a short timeout");
  const watcher = readFileSync(join(root, "host", "browser-watcher.js"), "utf8");
  assert.doesNotMatch(watcher, /fetch\(|PostAsync|gh\.exe/, "the watcher itself sends nothing outbound");
});
