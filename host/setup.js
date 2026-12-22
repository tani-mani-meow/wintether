// `wintether setup`: finds the coding agents on this machine and adds Wintether to
// each one's MCP config, then links the skill. `wintether doctor` uses the same
// code with write off to report what is missing.
//
// Each agent's file is touched as little as possible: one entry is added or
// replaced, the rest of the file is left as it was, and a file that can't be
// read safely is left alone with the snippet printed instead.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeTextAtomic } from "./atomic-write.js";

const exists = (p) => fs.existsSync(p);
const read = (p) => fs.readFileSync(p, "utf8");
const indentOf = (text) => /\n([ \t]+)"/.exec(text)?.[1] || "  ";

// The config an agent needs, as text to paste. Also what `setup --print` shows.
export function snippets(node, cli, serverName = "wintether") {
  const sh = (s) => (/\s/.test(s) ? `"${s}"` : s);
  const lit = (s) => (s.includes("'") ? JSON.stringify(s) : `'${s}'`);
  return {
    claude: `claude mcp add --scope user ${serverName} -- ${sh(node)} ${sh(cli)}`,
    codex: `[mcp_servers.${serverName}]\ncommand = ${lit(node)}\nargs = [${lit(cli)}]`,
    cursor: JSON.stringify({ mcpServers: { [serverName]: { command: node, args: [cli] } } }, null, 2),
    opencode: JSON.stringify({ mcp: { [serverName]: { type: "local", command: [node, cli] } } }, null, 2),
    other: `${sh(node)} ${sh(cli)}`,
  };
}

// Runs a command the way a terminal would, so `claude` resolves on Windows
// too, where it is a .cmd or .exe on PATH.
function shell(cmd, args) {
  if (process.platform !== "win32") return execFileSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
  return execSync([cmd, ...args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(" "), { stdio: "pipe", encoding: "utf8" });
}

// JSON with comments and trailing commas, as OpenCode and Cursor accept.
function parseJsonc(text) {
  let out = "", i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      i = i < 0 ? text.length : i + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => path.normalize(String(x)) === path.normalize(b[i]));

function claude({ home, node, cli, serverName, write, run }) {
  const file = path.join(home, ".claude.json");
  if (!exists(file) && !exists(path.join(home, ".claude"))) return null;
  let entry = null;
  try { entry = JSON.parse(read(file)).mcpServers?.[serverName] || null; } catch {}
  if (entry && sameList([entry.command, ...(entry.args || [])], [node, cli])) return { status: "ok" };
  if (!write) return { status: "missing" };
  try {
    if (entry) { try { run("claude", ["mcp", "remove", "--scope", "user", serverName]); } catch {} }
    run("claude", ["mcp", "add", "--scope", "user", serverName, "--", node, cli]);
    return { status: entry ? "updated" : "added", where: "claude mcp add" };
  } catch {
    return { status: "manual", why: "the claude command isn't on your PATH, so run this yourself", snippet: snippets(node, cli, serverName).claude };
  }
}

function codex({ home, node, cli, serverName, write }) {
  const dir = path.join(home, ".codex");
  if (!exists(dir)) return null;
  const file = path.join(dir, "config.toml");
  const text = exists(file) ? read(file) : "";
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const start = lines.findIndex((l) => l.trim() === `[mcp_servers.${serverName}]`);
  const block = snippets(node, cli, serverName).codex;
  if (start < 0) {
    if (!write) return { status: "missing" };
    writeCodexConfig(file, text + (text && !text.endsWith("\n") ? newline : "") +
      (text.trim() ? newline : "") + block.replaceAll("\n", newline) + newline);
    return { status: "added", where: file };
  }
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const body = lines.slice(start + 1, end);
  const raw = body.join("");
  // Paths may be written with either slash, and with backslashes doubled.
  const flat = (s) => s.replace(/\\\\/g, "\\").replace(/\\/g, "/");
  // A lone backslash inside double quotes (a pasted Windows path) is invalid TOML.
  const badEscape = /"[^"\n]*\\[^nrtbfu"][^"\n]*"/.test(raw.replace(/\\\\/g, ""));
  const good = flat(raw).includes(flat(cli)) && flat(raw).includes(flat(node)) && !badEscape;
  if (good) return { status: "ok" };
  if (!write) return { status: "missing" };
  // Replace command and args, keep anything else the user set (env, timeouts).
  const kept = [];
  for (let i = 0; i < body.length; i++) {
    if (!/^\s*(command|args)\s*=/.test(body[i])) { kept.push(body[i]); continue; }
    if (/^\s*args\s*=/.test(body[i])) while (!body[i].includes("]") && i < body.length - 1) i++;
  }
  const header = lines[start].endsWith("\n") ? lines[start] : lines[start] + newline;
  const registration = block.split("\n").slice(1).join(newline) + newline;
  lines.splice(start, end - start, header, registration, ...kept);
  writeCodexConfig(file, lines.join(""));
  return { status: "updated", where: file };
}

function writeCodexConfig(file, content) {
  writeTextAtomic(file, content);
}

function cursor({ home, node, cli, serverName, write }) {
  const dir = path.join(home, ".cursor");
  if (!exists(dir)) return null;
  const file = path.join(dir, "mcp.json");
  const want = { command: node, args: [cli] };
  const text = exists(file) ? read(file) : "";
  let cfg = {};
  if (text.trim()) {
    try { cfg = JSON.parse(text); } catch { return write ? { status: "manual", why: `${file} isn't plain JSON, so merge this in yourself`, snippet: snippets(node, cli, serverName).cursor } : { status: "missing" }; }
  }
  const cur = cfg.mcpServers?.[serverName];
  if (cur && sameList([cur.command, ...(cur.args || [])], [node, cli])) return { status: "ok" };
  if (!write) return { status: "missing" };
  cfg.mcpServers = { ...cfg.mcpServers, [serverName]: { ...cur, ...want } };
  writeTextAtomic(file, JSON.stringify(cfg, null, text ? indentOf(text) : 2) + "\n");
  return { status: cur ? "updated" : "added", where: file };
}

function opencode({ home, node, cli, serverName, write }) {
  const dir = path.join(home, ".config", "opencode");
  if (!exists(dir)) return null;
  const file = ["opencode.json", "opencode.jsonc"].map((f) => path.join(dir, f)).find(exists) || path.join(dir, "opencode.json");
  const want = { type: "local", command: [node, cli] };
  const manual = (why) => (write ? { status: "manual", why, snippet: snippets(node, cli, serverName).opencode } : { status: "missing" });
  const text = exists(file) ? read(file) : "";
  let cfg = {}, plain = true;
  if (text.trim()) {
    try { cfg = JSON.parse(text); } catch {
      plain = false;
      try { cfg = parseJsonc(text); } catch { return manual(`${file} couldn't be read, so merge this in yourself`); }
    }
  }
  // OpenCode 2 groups servers under mcp.servers; older configs put them in mcp.
  const v2 = cfg.mcp?.servers && typeof cfg.mcp.servers === "object";
  const cur = v2 ? cfg.mcp.servers[serverName] : cfg.mcp?.[serverName];
  if (cur && sameList(cur.command, [node, cli])) return { status: "ok" };
  if (!write) return { status: "missing" };
  if (plain) {
    if (v2) cfg.mcp.servers[serverName] = { ...cur, ...want };
    else cfg.mcp = { ...cfg.mcp, [serverName]: { ...cur, ...want } };
    if (!text.trim()) cfg = { $schema: "https://opencode.ai/config.json", ...cfg };
    writeTextAtomic(file, JSON.stringify(cfg, null, text ? indentOf(text) : 2) + "\n");
    return { status: cur ? "updated" : "added", where: file };
  }
  // A file with comments is edited as text so the comments survive. That is
  // only safe when it has no mcp section yet: the entry goes in as the first key.
  if (cfg.mcp) return manual(`${file} has comments and already has an mcp section, so add this entry to it yourself`);
  const open = text.indexOf("{");
  const pad = indentOf(text);
  const entry = JSON.stringify({ [serverName]: want }, null, pad).split("\n").map((l, i) => (i ? pad + l : l)).join("\n");
  writeTextAtomic(file, `${text.slice(0, open + 1)}\n${pad}"mcp": ${entry}${Object.keys(cfg).length ? "," : ""}${text.slice(open + 1)}`);
  return { status: "added", where: file };
}

const AGENTS = [
  { id: "claude", name: "Claude Code", fn: claude },
  { id: "codex", name: "Codex", fn: codex },
  { id: "cursor", name: "Cursor", fn: cursor },
  { id: "opencode", name: "OpenCode", fn: opencode },
];

// Looks at every known agent. Returns one row per agent that is installed:
// status is ok, added, updated, missing (write was off) or manual (the user
// has to paste `snippet`, for the reason in `why`).
export function setupAgents({ home = os.homedir(), node = process.execPath, cli, serverName = "wintether", write = true, run = shell, only } = {}) {
  const rows = [];
  for (const a of AGENTS) {
    if (only && only !== a.id) continue;
    let r;
    try { r = a.fn({ home, node, cli, serverName, write, run }); } catch (e) { r = { status: "manual", why: `couldn't update it (${e.message}), so add this yourself`, snippet: snippets(node, cli, serverName)[a.id] }; }
    if (r) rows.push({ id: a.id, name: a.name, ...r });
  }
  return rows;
}

// Agents read skills from these folders. Cursor and OpenCode read ~/.agents
// and ~/.claude, so three links cover all four agents.
function linkSkill({ home = os.homedir(), skillDir, skillName = "wintether", write = true, only } = {}) {
  const has = (d) => exists(path.join(home, d));
  const wanted = [
    has(".claude") && ".claude/skills",
    has(".codex") && ".codex/skills",
    (has(".agents") || has(".codex") || has(".cursor") || has(".config/opencode")) && ".agents/skills",
  ].filter(dir => dir && (!only || dir === `.${only}/skills`));
  const rows = [];
  for (const d of wanted) {
    const link = path.join(home, d, skillName);
    let stat = null;
    try { stat = fs.lstatSync(link); } catch {}
    const isLink = !!stat?.isSymbolicLink();
    let target = "";
    if (isLink) { try { target = fs.readlinkSync(link); } catch {} }
    const current = isLink && path.resolve(target.replace(/^\\\\\?\\/, "")) === path.resolve(skillDir) && exists(path.join(link, "SKILL.md"));
    if (current) { rows.push({ dir: d, status: "ok" }); continue; }
    // A real folder is the user's own copy: leave it. Only a stale link is replaced.
    if (stat && !isLink) { rows.push({ dir: d, status: exists(path.join(link, "SKILL.md")) ? "own" : "manual" }); continue; }
    if (!write) { rows.push({ dir: d, status: "missing" }); continue; }
    try {
      if (isLink) { try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); } }
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(skillDir, link, process.platform === "win32" ? "junction" : "dir");
      rows.push({ dir: d, status: isLink ? "updated" : "added" });
    } catch (e) {
      rows.push({ dir: d, status: "manual", why: e.message });
    }
  }
  return rows;
}

// Short local test offered once registration looks healthy: the user asks
// their agent to read back the known heading from a local sample page. It
// only reads a local sample; no real site is opened by the test itself.
export const LOCAL_TEST = Object.freeze({
  id: "known-sample",
  label: "Short local test",
  instruction: "Ask Wintether to open the local sample page and read its heading back to you.",
  expected: "The sample heading comes back and nothing else happens.",
});

// One-place first-run state: installation health (from `components`, the
// diagnostics rows), Codex/client registration, and the single next required
// action. Read-only: it never writes configs or settings. `connected` is
// only consulted when the caller actually knows it; personal access is only
// surfaced when `needsPersonal` says the current task needs it.
export function firstRunState({ home = os.homedir(), node = process.execPath, cli, serverName = "wintether",
  components = [], connected, needsPersonal = false, engineAvailable, restartNeeded = false } = {}) {
  const clients = setupAgents({ home, node, cli, serverName, write: false });
  const codex = clients.find(row => row.id === "codex") ?? null;
  const engineBad = engineAvailable === false || components.some(c => c.name === "engine" && c.status === "error");
  const missing = clients.filter(row => row.status === "missing" || row.status === "manual");
  const restart = restartNeeded || clients.some(row => row.status === "added" || row.status === "updated");
  let nextAction;
  if (engineBad) {
    nextAction = { kind: "engine-unavailable",
      message: "The Wintether engine is unavailable. Restart Wintether; if it stays unavailable, run `wintether doctor` and reinstall the bundle." };
  } else if (!clients.length) {
    nextAction = { kind: "no-client-found",
      message: "No supported coding agent was found (Claude Code, Codex, Cursor or OpenCode). Install one, then run `wintether setup`." };
  } else if (missing.length) {
    const first = missing[0];
    nextAction = { kind: "register-client", client: first.id,
      message: first.status === "manual"
        ? `${first.name} could not be updated automatically (${first.why}). Add this entry yourself${first.snippet ? `:\n${first.snippet}` : "."}`
        : `${first.name} is not registered with Wintether yet. Run \`wintether setup\`, then restart ${first.name}.`,
      ...(first.snippet ? { snippet: first.snippet } : {}) };
  } else if (connected === false) {
    nextAction = { kind: "reconnect-client",
      message: "Wintether is registered but your client is not connected. Reconnect or restart the client so it loads Wintether." };
  } else if (needsPersonal) {
    nextAction = { kind: "personal-access",
      message: "This task needs personal browser access. Enable it in Wintether Settings, reconnect the client, then approve the specific site when asked." };
  } else if (restart) {
    nextAction = { kind: "restart-client",
      message: "Registration changed, so restart your coding client once; it only loads the Wintether entry at startup." };
  } else {
    nextAction = { kind: "ready",
      message: "Wintether is registered and healthy. Try the short local test, or ask your agent to use Wintether." };
  }
  return {
    healthy: !engineBad && clients.length > 0 && !missing.length && connected !== false,
    clients,
    codex,
    codexStatus: codex?.status ?? null,
    engineAvailable: !engineBad,
    restartNeeded: restart,
    nextAction,
    localTest: LOCAL_TEST,
  };
}

export function configureStableCodex(root, skillDir, home = os.homedir()) {
  const node = path.join(root, "wintether-node.exe");
  const cli = path.join(root, "launcher.mjs");
  const file = path.join(home, ".codex", "config.toml");
  const available = setupAgents({ home, node, cli, only: "codex", write: false })[0];
  if (!available) return { clients: [], skills: [] };
  const backup = available.status !== "ok" && exists(file) ? `${file}.wintether-${randomUUID()}.bak` : undefined;
  if (backup) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  return { clients: setupAgents({ home, node, cli, only: "codex" }), backup,
    skills: linkSkill({ home, skillDir, only: "codex" }) };
}
