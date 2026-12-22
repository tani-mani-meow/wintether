import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "wintether-known-bugs-"));
process.env.WINTETHER_HOME = home;
process.env.USERPROFILE = home;
process.env.HOME = home;
const { blockedReason, payload, resolveFiles } = await import("../host/files.js");
const { listRecords } = await import("../host/browser-library.js");
const { secretCommand } = await import("../host/browser-secrets.js");
const { loadConfig, saveConfig } = await import("../host/config.js");
const { setupAgents } = await import("../host/setup.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

async function captureErrors(fn) {
  const original = console.error;
  const messages = [];
  console.error = (...args) => messages.push(args.join(" "));
  try { return { result: await fn(), messages }; }
  finally { console.error = original; }
}

test("Upload blocklist resolves junctions before checking", async () => {
  const allowed = join(home, "allowed");
  const secretDir = join(home, "secrets");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(secretDir, "data.txt"), "secret");
  symlinkSync(secretDir, join(allowed, "link"), "junction");
  const viaLink = join(allowed, "link", "data.txt");
  assert.notEqual(blockedReason(viaLink), "", "junction into a blocked dir is blocked");
  await assert.rejects(resolveFiles([viaLink]), /won't upload/);
  assert.throws(() => payload([{ path: viaLink, name: "data.txt", size: 1, type: "text/plain" }]), /won't upload/);
  // Non-existent paths still get a verdict instead of throwing.
  assert.notEqual(blockedReason(join(secretDir, "not-there.txt")), "");
  assert.equal(blockedReason(join(allowed, "not-there.txt")), "");
  assert.notEqual(blockedReason(join(allowed, "id_rsa")), "");
});

test("One corrupt library record does not break the listing", async () => {
  const dir = join(home, "library", "scripts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "good.json"), JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", name: "Good" }));
  writeFileSync(join(dir, "bad.json"), "{corrupt");
  const { result, messages } = await captureErrors(() => listRecords("scripts"));
  assert.deepEqual(result.map(r => r.name), ["Good"]);
  assert.ok(messages.some(m => m.includes("bad.json")), `skip is reported: ${messages}`);
});

test("One corrupt secret envelope does not break secret list", async () => {
  const dir = join(home, "secrets");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "good.json"), JSON.stringify({ origin: "https://example.com", protected: "x" }));
  writeFileSync(join(dir, "bad.json"), "{corrupt");
  const { result, messages } = await captureErrors(() => secretCommand(["list"]));
  assert.deepEqual(result, [{ name: "good", origin: "https://example.com" }]);
  assert.ok(messages.some(m => m.includes("bad.json")), `skip is reported: ${messages}`);
});

test("Genuinely missing config gets a fresh key; corrupt config fails closed", () => {
  const file = join(home, "config.json");
  rmSync(file, { force: true });
  const cfg = loadConfig();
  assert.ok(cfg.key && cfg.port, "missing config is generated");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).key, cfg.key);

  writeFileSync(file, "{corrupt");
  assert.throws(() => loadConfig());
  assert.equal(readFileSync(file, "utf8"), "{corrupt", "corrupt config is not silently regenerated");
  assert.throws(() => saveConfig({ port: 47821 }));
  assert.equal(readFileSync(file, "utf8"), "{corrupt", "saveConfig does not overwrite a corrupt config");
});

test("Setup writes Cursor/OpenCode configs atomically", () => {
  const agentHome = join(home, "agent-home");
  mkdirSync(join(agentHome, ".cursor"), { recursive: true });
  const [cursor] = setupAgents({ home: agentHome, node: "node.exe", cli: "cli.mjs", only: "cursor" });
  assert.equal(cursor.status, "added");
  const cfg = JSON.parse(readFileSync(join(agentHome, ".cursor", "mcp.json"), "utf8"));
  assert.deepEqual(cfg.mcpServers.wintether, { command: "node.exe", args: ["cli.mjs"] });
  assert.equal(readdirSync(join(agentHome, ".cursor")).some(n => n.endsWith(".tmp")), false);

  mkdirSync(join(agentHome, ".config", "opencode"), { recursive: true });
  const jsonc = join(agentHome, ".config", "opencode", "opencode.jsonc");
  writeFileSync(jsonc, '{\n  // keep me\n  "theme": "dark"\n}\n');
  const [opencode] = setupAgents({ home: agentHome, node: "node.exe", cli: "cli.mjs", only: "opencode" });
  assert.equal(opencode.status, "added");
  const text = readFileSync(jsonc, "utf8");
  assert.ok(text.includes("// keep me") && text.includes('"wintether"'), "JSONC comment preserved, entry added");
  assert.equal(readdirSync(join(agentHome, ".config", "opencode")).some(n => n.endsWith(".tmp")), false);

  // Atomicity is not observable after a successful write, so pin the mechanism:
  // no plain writeFileSync to agent config files, text writes go through writeTextAtomic.
  const src = readFileSync(fileURLToPath(new URL("../host/setup.js", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /fs\.writeFileSync\(file,/);
  assert.ok((src.match(/writeTextAtomic\(file,/g) ?? []).length >= 3, "cursor/opencode writes use writeTextAtomic");
});
