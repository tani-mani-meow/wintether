
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { configureStableCodex } from "../host/setup.js";
import { verifyBundleManifest } from "./bundle-manifest.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const flags = new Set(process.argv.slice(2));
if (process.platform !== "win32" || !process.env.LOCALAPPDATA) throw new Error("Install in a Windows user session.");
if ([...flags].some(flag => !["--no-setup", "--print", "--stage-only", "--preserve-clients"].includes(flag))) {
  throw new Error("Supported options: --no-setup, --print, --stage-only, --preserve-clients");
}
const { version } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid package version.");
const installRoot = resolve(process.env.LOCALAPPDATA, "Wintether");
const destination = join(installRoot, version);
if (flags.has("--print")) {
  console.log(destination);
  process.exit(0);
}
if (!existsSync(join(source, "install.cmd"))) {
  throw new Error("Qualification stage or incomplete bundle cannot be installed (missing install.cmd).");
}
const sourceManifestPath = join(source, "release-manifest.json");
if (existsSync(sourceManifestPath)) {
  const sourceManifest = JSON.parse(readFileSync(sourceManifestPath, "utf8"));
  if (sourceManifest?.qualification !== undefined) {
    throw new Error("Qualification stage cannot be installed.");
  }
}
await verifyBundleManifest(source, version);
if (resolve(source) !== destination) {
  if (existsSync(destination)) await verifyBundleManifest(destination, version);
  else {
    const staging = join(installRoot, `${version}-${randomUUID()}`);
    mkdirSync(staging, { recursive: true });
    try {
      cpSync(source, staging, { recursive: true });
      await verifyBundleManifest(staging, version);
      renameSync(staging, destination);
    } finally {
      rmSync(staging, { force: true, recursive: true });
    }
  }
}
const run = (command, ...options) => {
  const env = { ...process.env };
  delete env.WINTETHER_DRIVER;
  const result = spawnSync(join(destination, "runtime/node.exe"), [join(destination, "host/wintether.js"), command, ...options],
    { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Wintether ${command} exited with code ${result.status}.`);
};
run("doctor", "--browser");
if (flags.has("--stage-only")) {
  console.log(`Wintether staged at ${destination}`);
  process.exit(0);
}

const launcherFiles = [
  ["remove-version.cmd", "remove-version.cmd"], ["uninstall-wintether.ps1", "uninstall-wintether.ps1"],
  ["launcher.cmd", "wintether.cmd"], ["launcher.mjs", "launcher.mjs"],
];
const setup = !flags.has("--no-setup");
const setupCodex = setup && !flags.has("--preserve-clients");
const pointer = join(installRoot, "active-version");
const previousPointer = join(installRoot, "previous-version");
const stableNode = join(installRoot, "wintether-node.exe");
const trayPath = join(destination, "runtime", "Wintether.exe");
const lock = join(installRoot, "activation.lock");

function windows(script, values = {}) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; " + script],
  { env: { ...process.env, ...values }, windowsHide: true, encoding: "utf8", timeout: 30000 });
  if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr.trim());
  return result.stdout.trim();
}

function replaceFile(path, data) {
  if (data === null) {
    rmSync(path, { force: true });
    return;
  }
  const staged = path + "." + randomUUID();
  try {
    writeFileSync(staged, data, { flag: "wx" });
    renameSync(staged, path);
  } finally { rmSync(staged, { force: true }); }
}

function rememberFile(path) {
  const original = existsSync(path) ? readFileSync(path) : null;
  return () => {
    const current = existsSync(path) ? readFileSync(path) : null;
    if (original === null ? current !== null : !original.equals(current ?? Buffer.alloc(0)) || current === null) {
      replaceFile(path, original);
    }
  };
}

function rememberSkill(path) {
  const original = lstatSync(path, { throwIfNoEntry: false });
  if (original && !original.isSymbolicLink()) return () => {};
  const target = original && readlinkSync(path);
  return () => {
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (current?.isSymbolicLink()) {
      if (readlinkSync(path) === target) return;
      unlinkSync(path);
    }
    if (target && !current?.isDirectory()) symlinkSync(target, path, "junction");
  };
}

const startTray = path => windows(
  "$p = Start-Process -FilePath $env:WINTETHER_TRAY_EXE -WindowStyle Hidden -PassThru; " +
  "if ($p.WaitForExit(1200)) { throw 'The tray exited during startup.' }", { WINTETHER_TRAY_EXE: path });
const stopTray = path => windows(
  "Get-Process -Name Wintether -ErrorAction SilentlyContinue | Where-Object " +
  "{ $_.Path -eq $env:WINTETHER_TRAY_EXE } | ForEach-Object { Stop-Process -Id $_.Id; $_.WaitForExit(5000) }",
  { WINTETHER_TRAY_EXE: path });

// Recover a stale activation lock left by an interrupted install: a lock
// whose recorded pid is gone is removed; a live owner's lock still refuses.
if (existsSync(lock)) {
  const owner = Number(readFileSync(lock, "utf8").trim());
  let alive = Number.isInteger(owner) && owner > 0;
  if (alive) {
    try { process.kill(owner, 0); } catch { alive = false; }
  }
  if (alive && owner !== process.pid) throw new Error("Another Wintether installation is in progress.");
  rmSync(lock, { force: true });
}
writeFileSync(lock, String(process.pid), { flag: "wx" });
const restore = [];
try {
  const running = setup ? windows("Get-Process -Name Wintether -ErrorAction SilentlyContinue | ForEach-Object Path")
    .split(/\r?\n/).filter(path => path && dirname(dirname(dirname(path))).toLowerCase() === installRoot.toLowerCase()) : [];
  if (running.length > 1) throw new Error("More than one installed tray is running.");
  const oldTray = running[0];
  const previous = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() :
    oldTray && basename(dirname(dirname(oldTray)));
  if (previous && (!/^\d+\.\d+\.\d+$/.test(previous) || !existsSync(join(installRoot, previous, "host/wintether.js")))) {
    throw new Error("The active installation refers to a missing or invalid version.");
  }
  for (const [from, to] of launcherFiles) {
    const path = join(installRoot, to);
    restore.push(rememberFile(path));
    replaceFile(path, readFileSync(join(source, "scripts", from)));
  }
  if (!existsSync(stableNode)) {
    restore.push(() => rmSync(stableNode, { force: true }));
    cpSync(join(destination, "runtime/node.exe"), stableNode);
  }
  if (setupCodex) {
    const codex = join(homedir(), ".codex");
    restore.push(rememberFile(join(codex, "config.toml")), rememberSkill(join(codex, "skills", "wintether")));
    const result = configureStableCodex(installRoot, join(destination, "skills", "wintether"));
    if ([...result.clients, ...result.skills].some(row => row.status === "manual")) {
      throw new Error("Codex needs manual configuration.");
    }
    console.log(JSON.stringify(result, null, 2));
  }
  if (setup && oldTray?.toLowerCase() !== trayPath.toLowerCase()) {
    if (oldTray) {
      stopTray(oldTray);
      restore.push(() => startTray(oldTray));
    }
    restore.push(() => stopTray(trayPath));
    startTray(trayPath);
  }
  if (previous && previous !== version) {
    restore.push(rememberFile(previousPointer));
    replaceFile(previousPointer, previous + "\n");
  }
  restore.push(rememberFile(pointer));
  replaceFile(pointer, version + "\n");
  if (setup) windows(
    "$installed = $env:WINTETHER_BIN; $existing = [Environment]::GetEnvironmentVariable('Path','User'); " +
    "if (($existing -split ';') -notcontains $installed) { [Environment]::SetEnvironmentVariable('Path', ((@($installed,$existing) -join ';').TrimEnd(';')), 'User') }",
    { WINTETHER_BIN: installRoot });
} catch (error) {
  const failures = [];
  for (const undo of restore.reverse()) {
    try { undo(); } catch (failure) { failures.push(failure.message); }
  }
  if (failures.length) throw new Error(`${error.message} Recovery errors: ${failures.join(" | ")}`, { cause: error });
  throw error;
} finally {
  rmSync(lock, { force: true });
}
console.log(`Wintether installed at ${destination}`);
