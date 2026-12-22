import assert from "node:assert/strict";
import { cpSync, existsSync, linkSync, mkdirSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeBundleManifest } from "./bundle-manifest.mjs";

// Installer/recovery drill. Everything runs against scratch
// LOCALAPPDATA/WINTETHER_HOME/USERPROFILE roots under one temp dir; the real
// %LOCALAPPDATA%\Wintether and user HOME are never touched.
// Usage: node scripts/check-installer.mjs [candidate-bundle [prior-bundle]]
// With no candidate, dist/wintether-<repo version> is used (so
// `npm run test:installer` works standalone). Each scenario prints PASS/FAIL.
if (process.platform !== "win32") throw new Error("Run this Windows installer drill on Windows.");

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { version: repoVersion } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));

async function defaultCandidate() {
  const dist = join(repoRoot, "dist");
  const guess = join(dist, `wintether-${repoVersion}`);
  if (existsSync(guess)) return guess;
  const found = (await readdir(dist, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^wintether-\d+\.\d+\.\d+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  if (found.length) return join(dist, found[0]);
  throw new Error("No dist bundle found. Pass the Windows bundle and, optionally, a previous bundle.");
}

const candidate = process.argv[2] ? resolve(process.argv[2]) : await defaultCandidate();
const prior = process.argv[3] && resolve(process.argv[3]);
const versionAt = async root => JSON.parse(await readFile(join(root, "package.json"), "utf8")).version;
const version = await versionAt(candidate);
const previous = prior && await versionAt(prior);
const scratch = await mkdtemp(join(tmpdir(), "wintether-install-check-"));
console.log(`candidate: ${candidate} (${version})`);
if (prior) console.log(`prior:     ${prior} (${previous})`);
console.log(`scratch root (only place touched): ${scratch}`);

function envFor(root) {
  const home = join(root, "home");
  // The isolated-Chromium doctor check needs the usual Chrome user-data parent
  // under USERPROFILE to exist; pre-create it inside the scratch home.
  mkdirSync(join(home, "AppData", "Local", "Google", "Chrome", "User Data"), { recursive: true });
  mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(home, ".wintether"), { recursive: true });
  const env = {
    ...process.env,
    LOCALAPPDATA: join(root, "local"),
    WINTETHER_HOME: join(root, "settings"),
    USERPROFILE: home,
    HOME: home,
  };
  delete env.WINTETHER_DRIVER;
  delete env.WINTETHER_ALLOW_PERSONAL;
  delete env.WINTETHER_RELEASE_KEY;
  return env;
}

const env = envFor(scratch);
const installation = join(env.LOCALAPPDATA, "Wintether");
const node = join(candidate, "runtime", "node.exe");

function invoke(command, args, status = 0, runEnv = env) {
  const result = spawnSync(command, args, { env: runEnv, windowsHide: true, encoding: "utf8", timeout: 90_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, status, (result.stdout ?? "") + (result.stderr ?? ""));
  return (result.stdout ?? "") + (result.stderr ?? "");
}
function runCapture(command, args, runEnv = env) {
  const result = spawnSync(command, args, { env: runEnv, windowsHide: true, encoding: "utf8", timeout: 90_000 });
  if (result.error) throw result.error;
  return result;
}

const install = (bundle, option, status, runEnv) =>
  invoke(join(bundle, "runtime", "node.exe"), [join(bundle, "scripts", "install-wintether.mjs"), option], status, runEnv);
const launcher = (...args) => invoke(node, [join(installation, "launcher.mjs"), ...args]);
const active = async () => (await readFile(join(installation, "active-version"), "utf8")).trim();
const versionOutput = expected => assert.equal(launcher("--version").trim(), expected);
const semver = value => value.split(".").map(Number);
const bumpPatch = (value, by) => {
  const parts = semver(value);
  return `${parts[0]}.${parts[1]}.${parts[2] + by}`;
};
const highest = values => [...values].sort((a, b) => {
  const [x, y] = [semver(a), semver(b)];
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
})[0];

const results = [];
async function scenario(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
    results.push({ name, ok: true });
  } catch (error) {
    console.log(`FAIL ${name} — ${String(error.message ?? error).split("\n")[0]}`);
    results.push({ name, ok: false, error });
  }
}

// Clone a bundle under a new version for consecutive-upgrade drills. Files are
// hardlinked where possible (same volume); package.json is rewritten fresh and
// the manifest regenerated, so the candidate bundle itself is never modified.
async function cloneBundleWithVersion(newVersion) {
  const dest = join(scratch, "clones", `wintether-${newVersion}`);
  await mkdir(dest, { recursive: true });
  async function walk(rel) {
    for (const entry of await readdir(join(candidate, rel))) {
      if (!rel && ["release-manifest.json", "release-manifest.sig.json", "package.json"].includes(entry)) continue;
      const from = join(candidate, rel, entry);
      const to = join(dest, rel, entry);
      const stat = await lstat(from);
      if (stat.isDirectory()) {
        await mkdir(to, { recursive: true });
        await walk(join(rel, entry));
      } else if (stat.isFile()) {
        try { linkSync(from, to); } catch { cpSync(from, to); }
      } else {
        cpSync(from, to);
      }
    }
  }
  await walk("");
  const pkg = JSON.parse(await readFile(join(candidate, "package.json"), "utf8"));
  pkg.version = newVersion;
  await writeFile(join(dest, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  await writeBundleManifest(dest, newVersion);
  return dest;
}

let currentBundle = null;
let currentVersion = null;
const expectActive = async expected => {
  assert.equal(await active(), expected);
  versionOutput(expected);
  currentVersion = expected;
};

try {
  await scenario(prior
    ? "fresh-install: prior bundle activates"
    : "fresh-install: stage-only leaves no active version", async () => {
    if (prior) {
      install(prior, "--no-setup");
      await expectActive(previous);
      currentBundle = prior;
      return `active=${previous} (scratch ${installation})`;
    }
    install(candidate, "--stage-only");
    const staged = join(installation, version);
    assert.ok(existsSync(join(staged, "release-manifest.json")));
    assert.equal(existsSync(join(installation, "active-version")), false);
    return `staged ${version} at ${staged}; no active-version`;
  });

  await scenario("tampered staged bundle: checksum mismatch refused, active unchanged", async () => {
    if (prior) install(candidate, "--stage-only");
    const entry = join(installation, version, "host", "wintether.js");
    const original = await readFile(entry);
    await writeFile(entry, "modified staged entry");
    try {
      assert.match(install(candidate, "--no-setup", 1), /checksum mismatch/i);
      if (previous && currentVersion === previous) assert.equal(await active(), previous);
      else assert.equal(existsSync(join(installation, "active-version")), false);
    } finally {
      await writeFile(entry, original);
    }
    return "tampered host/wintether.js refused; original bytes restored";
  });

  await scenario("activation: stable launcher resolves candidate", async () => {
    install(candidate, "--no-setup");
    await expectActive(version);
    currentBundle = candidate;
    return `active=${version}`;
  });

  if (prior) {
    await scenario("rollback: candidate -> prior", async () => {
      launcher("rollback");
      await expectActive(previous);
      currentBundle = prior;
      return `active=${previous}`;
    });
    await scenario("re-activate: prior -> candidate (rollback toggles)", async () => {
      launcher("rollback");
      await expectActive(version);
      currentBundle = candidate;
      return `active=${version}`;
    });
  } else {
    const versionA = bumpPatch(version, 1);
    const versionB = bumpPatch(version, 2);
    let bundleA;
    let bundleB;
    await scenario(`consecutive upgrades: ${version} -> ${versionA} -> ${versionB} (synthetic clones of candidate)`, async () => {
      bundleA = await cloneBundleWithVersion(versionA);
      bundleB = await cloneBundleWithVersion(versionB);
      install(bundleA, "--no-setup");
      await expectActive(versionA);
      install(bundleB, "--no-setup");
      await expectActive(versionB);
      currentBundle = bundleB;
      return `active=${versionB}; previous-version=${(await readFile(join(installation, "previous-version"), "utf8")).trim()}`;
    });
    await scenario(`rollback: ${versionB} -> ${versionA}`, async () => {
      launcher("rollback");
      await expectActive(versionA);
      currentBundle = bundleA;
      return `active=${versionA}`;
    });
    await scenario(`re-activate: ${versionA} -> ${versionB} (rollback toggles)`, async () => {
      launcher("rollback");
      await expectActive(versionB);
      currentBundle = bundleB;
      return `active=${versionB}`;
    });
  }

  await scenario("reinstall: re-running installer for active version is idempotent", async () => {
    assert.ok(currentBundle && currentVersion, "no active version to reinstall (earlier scenario failed)");
    install(currentBundle, "--no-setup");
    await expectActive(currentVersion);
    return `still active=${currentVersion}`;
  });

  await scenario("uninstall: keeps user data, removes active version, falls back", async () => {
    const sentinel = join(env.WINTETHER_HOME, "workflows", "installer-drill-sentinel.txt");
    await mkdir(dirname(sentinel), { recursive: true });
    await writeFile(sentinel, "user data must survive uninstall\n");
    const removed = currentVersion;
    launcher("uninstall");
    assert.equal(await readFile(sentinel, "utf8"), "user data must survive uninstall\n");
    assert.equal(existsSync(join(installation, removed)), false);
    const remaining = (await readdir(installation))
      .filter(name => /^\d+\.\d+\.\d+$/.test(name) && existsSync(join(installation, name, "runtime", "node.exe")));
    const fallback = highest(remaining);
    assert.ok(fallback, "no remaining version to fall back to");
    await expectActive(fallback);
    return `removed ${removed}; fallback=${fallback}; sentinel intact at ${sentinel}`;
  });

  await scenario("tampered release signature: Ed25519 verify passes pristine, refuses tampered manifest", async () => {
    const sigBundle = join(scratch, "sig-bundle");
    await mkdir(sigBundle, { recursive: true });
    const sigPath = join(candidate, "release-manifest.sig.json");
    assert.ok(existsSync(sigPath), `candidate bundle is unsigned (no ${sigPath}); sign it with scripts/sign-bundle.mjs`);
    cpSync(join(candidate, "release-manifest.json"), join(sigBundle, "release-manifest.json"));
    cpSync(sigPath, join(sigBundle, "release-manifest.sig.json"));
    const signScript = join(repoRoot, "scripts", "sign-bundle.mjs");
    const pristine = runCapture(process.execPath, [signScript, "verify", sigBundle]);
    assert.equal(pristine.status, 0, pristine.stdout + pristine.stderr);
    const record = JSON.parse(pristine.stdout);
    assert.equal(record.signed, true);
    await writeFile(join(sigBundle, "release-manifest.json"),
      (await readFile(join(sigBundle, "release-manifest.json"), "utf8")) + " ");
    const tampered = runCapture(process.execPath, [signScript, "verify", sigBundle]);
    assert.equal(tampered.status, 1, tampered.stdout + tampered.stderr);
    assert.equal(JSON.parse(tampered.stdout).signed, false);
    return `pristine signed:true; tampered signed:false exit=1; fingerprint=${record.fingerprintSha256.slice(0, 8)}…`;
  });

  await scenario("stale activation lock (SIMULATED planted locks, real installer lock logic)", async () => {
    const lockRoot = join(scratch, "lock-root");
    const lockEnv = envFor(lockRoot);
    const lockInstall = join(lockEnv.LOCALAPPDATA, "Wintether");
    const lockFile = join(lockInstall, "activation.lock");
    install(candidate, "--no-setup", 0, lockEnv);
    assert.equal((await readFile(join(lockInstall, "active-version"), "utf8")).trim(), version);
    // Live owner (this drill's pid): installer must refuse.
    await writeFile(lockFile, String(process.pid));
    assert.match(install(candidate, "--no-setup", 1, lockEnv), /in progress/i);
    assert.equal((await readFile(join(lockInstall, "active-version"), "utf8")).trim(), version);
    // Dead owner: a just-exited child's pid; installer must recover and proceed.
    let deadPid = null;
    for (let i = 0; i < 5 && deadPid === null; i++) {
      const child = spawn(process.execPath, ["-e", ""], { windowsHide: true });
      const pid = child.pid;
      await new Promise(resolveExit => child.once("exit", resolveExit));
      try { process.kill(pid, 0); } catch { deadPid = pid; }
    }
    assert.ok(deadPid, "could not obtain a dead pid for the stale-lock simulation");
    await writeFile(lockFile, String(deadPid));
    install(candidate, "--no-setup", 0, lockEnv);
    assert.equal((await readFile(join(lockInstall, "active-version"), "utf8")).trim(), version);
    return `live lock refused; dead pid ${deadPid} lock recovered (SIMULATED lock files)`;
  });

  await scenario("interrupted install: real child kill mid-stage, retry recovers", async () => {
    const installScript = join(candidate, "scripts", "install-wintether.mjs");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const killRoot = join(scratch, `kill-root-${attempt}`);
      const killEnv = envFor(killRoot);
      const killInstall = join(killEnv.LOCALAPPDATA, "Wintether");
      let output = "";
      const child = spawn(node, [installScript, "--no-setup"], {
        env: killEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", chunk => { output = (output + chunk).slice(-4096); });
      child.stderr.on("data", chunk => { output = (output + chunk).slice(-4096); });
      const exited = new Promise(resolveExit => child.once("exit", code => resolveExit(code)));
      let killed = false;
      let phase = "";
      const deadline = Date.now() + 90_000;
      while (!killed && child.exitCode === null && Date.now() < deadline) {
        const entries = existsSync(killInstall) ? await readdir(killInstall) : [];
        const staging = entries.find(name => name.startsWith(`${version}-`) && name !== version);
        if (staging) {
          phase = `mid-copy (staging dir ${staging})`;
          child.kill("SIGKILL");
          killed = true;
        } else if (entries.includes(version)) {
          phase = "post-copy/pre-activation (destination present, not yet activated)";
          child.kill("SIGKILL");
          killed = true;
        } else {
          await new Promise(resolveWait => setTimeout(resolveWait, 10));
        }
      }
      await exited;
      if (!killed) {
        await rm(killRoot, { recursive: true, force: true });
        continue;
      }
      const entriesAfter = existsSync(killInstall) ? await readdir(killInstall) : [];
      const orphans = entriesAfter.filter(name => name.startsWith(`${version}-`) && name !== version);
      assert.equal(existsSync(join(killInstall, "active-version")), false,
        `active-version appeared despite kill (${phase}); installer output: ${output}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 500));
      invoke(node, [installScript, "--no-setup"], 0, killEnv);
      assert.equal((await readFile(join(killInstall, "active-version"), "utf8")).trim(), version);
      const out = invoke(node, [join(killInstall, "launcher.mjs"), "--version"], 0, killEnv).trim();
      assert.equal(out, version);
      return `attempt ${attempt}: killed ${phase}; orphan staging dirs left=${orphans.length}; retry activated ${version} at ${killInstall}`;
    }
    throw new Error("could not interrupt the installer mid-stage in 3 attempts (each run finished before the kill landed)");
  });
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}

const failed = results.filter(result => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} installer scenarios passed; scratch cleaned: ${scratch}`);
if (failed.length) {
  throw new Error(`Installer drill failed: ${failed.map(result => result.name).join("; ")}`);
}
console.log("Verified fresh install, consecutive upgrades, interrupted install (real kill), " +
  "tampered bundle (checksum + signature), rollback/re-activate, reinstall, stale-lock recovery " +
  "(simulated locks), and uninstall keeping user data — all in scratch roots.");
