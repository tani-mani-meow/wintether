import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INSTALL_ENTRYPOINTS, SHIPPED_FILES } from "../scripts/bundle-layout.mjs";
import { verifyBundleManifest, writeBundleManifest } from "../scripts/bundle-manifest.mjs";
import {
  DOCUMENTED_REPLACEMENTS, EXPECTED_BROWSER_IDS, EXPECTED_BUILD,
  EXPECTED_RELEASE_IDS, releaseBlockers,
} from "../scripts/check-features.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function findPinnedNode26_15() {
  if (process.version === "v26.15.0") return process.execPath;
  const distDir = join(repoRoot, "dist");
  if (!existsSync(distDir)) return null;
  const candidates = readdirSync(distDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of candidates) {
    const exe = join(distDir, name, "runtime", "node.exe");
    if (!existsSync(exe)) continue;
    const probe = spawnSync(exe, ["-v"], { encoding: "utf8", windowsHide: true });
    if (!probe.error && probe.status === 0 && probe.stdout.trim() === "v26.15.0") return exe;
  }
  return null;
}

function findNpmExecPath() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(process.env.ProgramFiles ?? "C:\\Program Files", "nodejs", "node_modules", "npm", "bin", "npm-cli.js"),
  ].filter(Boolean);
  return candidates.find(path => existsSync(path)) ?? null;
}

function findExistingReleaseCandidate() {
  const distDir = join(repoRoot, "dist");
  if (!existsSync(distDir)) return null;
  const candidates = readdirSync(distDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^wintether-\d+\.\d+\.\d+-candidate-\d+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of candidates) {
    const dir = join(distDir, name);
    if (existsSync(join(dir, "release-manifest.json")) && existsSync(join(dir, "install.cmd"))) return dir;
  }
  return null;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function collectRelativeHashes(root, prefix = "") {
  const map = new Map();
  for (const leaf of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${leaf.name}` : leaf.name;
    const full = join(root, leaf.name);
    if (leaf.isDirectory()) {
      for (const [k, v] of collectRelativeHashes(full, rel)) map.set(k, v);
    } else if (leaf.isFile()) {
      map.set(rel, sha256File(full));
    }
  }
  return map;
}

function diffMaps(stageMap, shippedMap) {
  const changed = [];
  const onlyInStage = [];
  const onlyInShipped = [];
  for (const [key, hash] of stageMap) {
    if (!shippedMap.has(key)) onlyInStage.push(key);
    else if (shippedMap.get(key) !== hash) changed.push(key);
  }
  for (const key of shippedMap.keys()) {
    if (!stageMap.has(key)) onlyInShipped.push(key);
  }
  return { changed, onlyInStage, onlyInShipped };
}

function createSyntheticAssets(assetsRoot) {
  mkdirSync(join(assetsRoot, "tray"), { recursive: true });
  mkdirSync(join(assetsRoot, "licenses"), { recursive: true });
  const driver = join(assetsRoot, "wintether-engine.exe");
  const tray = join(assetsRoot, "tray", "Wintether.exe");
  writeFileSync(driver, "synthetic-engine-binary");
  writeFileSync(join(assetsRoot, "engine.json"), "{}\n");
  writeFileSync(tray, "synthetic-tray-binary");
  writeFileSync(join(assetsRoot, "licenses", "Native-Engine.md"), "# Native Engine License\n");
  writeFileSync(join(assetsRoot, "licenses", "Node.js.txt"), "MIT\n");
  return { driver, tray };
}

function createIsolatedRepo(root, { version = "1.0.0", inventory } = {}) {
  for (const rel of SHIPPED_FILES) {
    const src = join(repoRoot, rel);
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  }
  for (const script of ["scripts/bundle-layout.mjs", "scripts/package-wintether.mjs", "scripts/stage-qualification.mjs"]) {
    const dest = join(root, script);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(repoRoot, script), dest);
  }
  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  pkg.version = version;
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

  const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");

  if (inventory) {
    writeFileSync(join(root, "capabilities.json"), JSON.stringify(inventory, null, 2) + "\n");
    const regen = spawnSync(process.execPath, [join(root, "scripts", "check-features.mjs"), "--write"], {
      cwd: root, encoding: "utf8", windowsHide: true,
    });
    assert.equal(regen.status, 0, regen.stderr);
  }
}

function buildValidInventory(build) {
  const replacementSet = new Set(DOCUMENTED_REPLACEMENTS);
  const mkEvidence = (testName, env) => ({
    test: testName,
    environment: env,
    verifiedAt: "2026-12-21",
    build,
    artifact: "dist/wintether-stage/release-manifest.json",
  });
  return {
    format: 1,
    browser: EXPECTED_BROWSER_IDS.map(id => {
      const managedReplaced = replacementSet.has(`managed/${id}`);
      const personalReplaced = replacementSet.has(`personal/${id}`);
      const row = {
        id,
        operation: "example operation",
        managed: managedReplaced ? "replaced" : "verified",
        personal: personalReplaced ? "replaced" : "verified",
      };
      if (managedReplaced || personalReplaced) {
        row.evidence = mkEvidence("documented replacement", "windows-x64");
      }
      if (!managedReplaced) {
        row.managedEvidence = mkEvidence("scripts/check-windows.mjs", "windows-x64, chrome, msedge, opera");
      }
      if (!personalReplaced) {
        row.personalEvidence = mkEvidence("scripts/check-personal.mjs", "windows-x64, chrome, opera");
      }
      return row;
    }),
    release: EXPECTED_RELEASE_IDS.map(id => ({
      id,
      operation: "example requirement",
      status: "verified",
      evidence: mkEvidence("scripts/verify-local.mjs", "windows-x64"),
    })),
  };
}

test("Packaging invariants: SHIPPED_FILES, INSTALL_ENTRYPOINTS, bundle-manifest isolation, and no bypass", () => {
  assert.deepEqual([...INSTALL_ENTRYPOINTS], [
    "install.cmd",
    "scripts/install-wintether.mjs",
    "scripts/remove-version.cmd",
    "scripts/uninstall-wintether.ps1",
    "scripts/launcher.mjs",
    "scripts/launcher.cmd",
  ]);
  for (const entry of INSTALL_ENTRYPOINTS) {
    assert.ok(SHIPPED_FILES.includes(entry), `SHIPPED_FILES must include ${entry}`);
  }
  for (const unshipped of ["scripts/bundle-layout.mjs", "scripts/stage-qualification.mjs", "scripts/package-wintether.mjs"]) {
    assert.ok(!SHIPPED_FILES.includes(unshipped), `SHIPPED_FILES must exclude ${unshipped}`);
  }

  const manifestSource = readFileSync(join(repoRoot, "scripts", "bundle-manifest.mjs"), "utf8");
  assert.equal(/bundle-layout|stage-qualification/.test(manifestSource), false,
    "shipped bundle-manifest.mjs must not import unshipped packaging modules");

  const packageSource = readFileSync(join(repoRoot, "scripts", "package-wintether.mjs"), "utf8");
  assert.match(packageSource, /releaseBlockers\(\)\.length/);
  assert.equal(/skip-release-check|--force|WINTETHER_SKIP/i.test(packageSource), false,
    "package-wintether.mjs must not have any bypass flag or env var");

  const buildAllSource = readFileSync(join(repoRoot, "scripts", "build-all.mjs"), "utf8");
  assert.match(buildAllSource, /--native-only/);
  assert.match(buildAllSource, /WINTETHER_VCVARSALL/);
  assert.match(buildAllSource, /BuildTools/);
});

test("Incomplete 1.x packaging fails before creating output and missing install.cmd is rejected", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "wintether-pkg-gate-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  const tempRepo = join(scratch, "repo");
  const openInventory = buildValidInventory("1.0.0");
  openInventory.release.find(r => r.id === "desktop.clipboard").status = "partial";
  delete openInventory.release.find(r => r.id === "desktop.clipboard").evidence;
  createIsolatedRepo(tempRepo, { version: "1.0.0", inventory: openInventory });
  const { driver, tray } = createSyntheticAssets(join(scratch, "assets"));
  const output = join(scratch, "out-1.0.0");
  const npmExecPath = findNpmExecPath() ?? join(scratch, "fake-npm.js");
  if (!existsSync(npmExecPath)) writeFileSync(npmExecPath, "");

  const pinnedNode = findPinnedNode26_15();
  if (pinnedNode) {
    const result = spawnSync(pinnedNode, [join(tempRepo, "scripts", "package-wintether.mjs"), output], {
      cwd: tempRepo,
      env: { ...process.env, WINTETHER_DRIVER: driver, WINTETHER_TRAY: tray, npm_execpath: npmExecPath },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Release acceptance is incomplete/i);
    assert.equal(existsSync(output), false, "failed 1.x gate must not create output directory");
  }

  // Verify verifyBundleManifest also rejects missing install.cmd independently of Node pin.
  const noInstallBundle = join(scratch, "missing-install");
  for (const rel of [
    "host/wintether.js", "package.json", "package-lock.json", "runtime/node.exe",
    "runtime/Wintether.exe", "runtime/wintether-engine.exe", "runtime/engine.json",
    "node_modules/@modelcontextprotocol/sdk/package.json",
  ]) {
    const dest = join(noInstallBundle, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, rel);
  }
  writeFileSync(join(noInstallBundle, "release-manifest.json"), JSON.stringify({
    format: 1, platform: "win32-x64", version: "1.0.0", files: [],
  }));
  await assert.rejects(verifyBundleManifest(noInstallBundle, "1.0.0"), /Incomplete distribution: install\.cmd/);
});

test("Qualification stage omits installers, blocks install-wintether, supports staged asset fallback, and older bundles still install", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "wintether-stage-qual-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  // 1. Older valid release bundle (no qualification field, install.cmd present) verifies & installs under scratch LOCALAPPDATA.
  const olderBundle = join(scratch, "older-0.7.1");
  for (const rel of [
    "install.cmd", "package-lock.json", "runtime/Wintether.exe", "runtime/wintether-engine.exe",
    "runtime/engine.json", "node_modules/@modelcontextprotocol/sdk/package.json",
    "skills/wintether/SKILL.md",
  ]) {
    const dest = join(olderBundle, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, rel);
  }
  cpSync(join(repoRoot, "host"), join(olderBundle, "host"), { recursive: true });
  cpSync(join(repoRoot, "scripts", "install-wintether.mjs"), join(olderBundle, "scripts", "install-wintether.mjs"));
  cpSync(join(repoRoot, "scripts", "bundle-manifest.mjs"), join(olderBundle, "scripts", "bundle-manifest.mjs"));
  cpSync(process.execPath, join(olderBundle, "runtime", "node.exe"));
  writeFileSync(join(olderBundle, "package.json"), JSON.stringify({ name: "wintether", version: "0.7.1", type: "module" }, null, 2) + "\n");
  writeFileSync(join(olderBundle, "host", "wintether.js"), "console.log('doctor ok');\n");
  await writeBundleManifest(olderBundle, "0.7.1");
  const olderManifest = JSON.parse(readFileSync(join(olderBundle, "release-manifest.json"), "utf8"));
  assert.equal("qualification" in olderManifest, false);
  await verifyBundleManifest(olderBundle, "0.7.1");

  const scratchLocal = join(scratch, "local-appdata");
  const installEnv = { ...process.env, LOCALAPPDATA: scratchLocal };
  const printOlder = spawnSync(
    join(olderBundle, "runtime", "node.exe"),
    [join(olderBundle, "scripts", "install-wintether.mjs"), "--print"],
    { env: installEnv, encoding: "utf8", windowsHide: true },
  );
  assert.equal(printOlder.status, 0, printOlder.stderr);
  assert.equal(printOlder.stdout.trim(), join(scratchLocal, "Wintether", "0.7.1"));

  const installOlder = spawnSync(
    join(olderBundle, "runtime", "node.exe"),
    [join(olderBundle, "scripts", "install-wintether.mjs"), "--stage-only"],
    { env: installEnv, encoding: "utf8", windowsHide: true },
  );
  assert.equal(installOlder.status, 0, installOlder.stdout + installOlder.stderr);
  await verifyBundleManifest(join(scratchLocal, "Wintether", "0.7.1"), "0.7.1");

  // Also verify an existing real candidate bundle on disk (read-only) if present.
  const existingCandidate = findExistingReleaseCandidate();
  if (existingCandidate) {
    const candidatePkg = JSON.parse(readFileSync(join(existingCandidate, "package.json"), "utf8"));
    await verifyBundleManifest(existingCandidate, candidatePkg.version);
  }

  // 2. Test install-wintether boundary on a synthetic qualification stage (even with install.cmd manually planted).
  const plantedStage = join(scratch, "planted-stage");
  cpSync(olderBundle, plantedStage, { recursive: true });
  rmSync(join(plantedStage, "release-manifest.json"));
  writeFileSync(join(plantedStage, "package.json"), JSON.stringify({ name: "wintether", version: "1.0.0", type: "module" }, null, 2) + "\n");
  await writeBundleManifest(plantedStage, "1.0.0", { qualification: true });
  // --print must still work BEFORE manifest checks.
  const printPlanted = spawnSync(
    join(plantedStage, "runtime", "node.exe"),
    [join(plantedStage, "scripts", "install-wintether.mjs"), "--print"],
    { env: installEnv, encoding: "utf8", windowsHide: true },
  );
  assert.equal(printPlanted.status, 0, printPlanted.stderr);
  assert.equal(printPlanted.stdout.trim(), join(scratchLocal, "Wintether", "1.0.0"));

  // --no-setup must fail even with install.cmd present because qualification: true is set.
  const installPlanted = spawnSync(
    join(plantedStage, "runtime", "node.exe"),
    [join(plantedStage, "scripts", "install-wintether.mjs"), "--no-setup"],
    { env: installEnv, encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(installPlanted.status, 0);
  assert.match(installPlanted.stderr, /Qualification stage cannot be installed/i);
  assert.equal(existsSync(join(scratchLocal, "Wintether", "1.0.0")), false);

  // Removing install.cmd also fails before verifyBundleManifest.
  rmSync(join(plantedStage, "install.cmd"));
  const installNoCmd = spawnSync(
    join(plantedStage, "runtime", "node.exe"),
    [join(plantedStage, "scripts", "install-wintether.mjs"), "--no-setup"],
    { env: installEnv, encoding: "utf8", windowsHide: true },
  );
  assert.notEqual(installNoCmd.status, 0);
  assert.match(installNoCmd.stderr, /missing install\.cmd/i);

  // 3. Full stage-qualification.mjs + staged-asset fallback package-wintether.mjs + hash comparison (when v26.15.0 + npm_execpath available).
  const pinnedNode = findPinnedNode26_15();
  const npmExecPath = findNpmExecPath();
  if (!pinnedNode || !npmExecPath) return;

  const tempRepo = join(scratch, "full-repo");
  createIsolatedRepo(tempRepo, { version: "1.0.0", inventory: buildValidInventory("1.0.0") });
  const { driver, tray } = createSyntheticAssets(join(scratch, "build-assets"));

  // Rejects existing output directory before any write.
  const existingStage = join(scratch, "existing-stage");
  mkdirSync(existingStage, { recursive: true });
  writeFileSync(join(existingStage, "sentinel.txt"), "keep");
  const existingRes = spawnSync(pinnedNode, [join(tempRepo, "scripts", "stage-qualification.mjs"), existingStage], {
    cwd: tempRepo,
    env: { ...process.env, WINTETHER_DRIVER: driver, WINTETHER_TRAY: tray, npm_execpath: npmExecPath },
    encoding: "utf8",
    windowsHide: true,
  });
  assert.notEqual(existingRes.status, 0);
  assert.match(existingRes.stderr, /fresh output directory/i);
  assert.equal(readFileSync(join(existingStage, "sentinel.txt"), "utf8"), "keep");

  // Stage qualification bundle cleanly.
  const stageDir = join(scratch, "wintether-1.0.0-stage");
  const stageRes = spawnSync(pinnedNode, [join(tempRepo, "scripts", "stage-qualification.mjs"), stageDir], {
    cwd: tempRepo,
    env: { ...process.env, WINTETHER_DRIVER: driver, WINTETHER_TRAY: tray, npm_execpath: npmExecPath },
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(stageRes.status, 0, stageRes.stdout + stageRes.stderr);

  const stageManifest = JSON.parse(readFileSync(join(stageDir, "release-manifest.json"), "utf8"));
  assert.equal(stageManifest.qualification, true);
  assert.equal(stageManifest.version, "1.0.0");
  assert.equal(existsSync(join(stageDir, "node_modules/.bin")), false);
  for (const entry of INSTALL_ENTRYPOINTS) {
    assert.equal(existsSync(join(stageDir, entry)), false, `Qualification stage must omit ${entry}`);
  }
  for (const unshipped of ["scripts/bundle-layout.mjs", "scripts/stage-qualification.mjs", "scripts/package-wintether.mjs"]) {
    assert.equal(existsSync(join(stageDir, unshipped)), false, `Qualification stage must omit ${unshipped}`);
  }
  await assert.rejects(verifyBundleManifest(stageDir, "1.0.0"), /Qualification stage cannot be installed/i);
  await verifyBundleManifest(stageDir, "1.0.0", { allowQualification: true });

  // Staged-bundle asset fallback: point WINTETHER_DRIVER at stageDir/runtime/wintether-engine.exe with WINTETHER_TRAY unset.
  const shippedDir = join(scratch, "wintether-1.0.0-shipped");
  const packageEnv = {
    ...process.env,
    WINTETHER_DRIVER: join(stageDir, "runtime", "wintether-engine.exe"),
    npm_execpath: npmExecPath,
  };
  delete packageEnv.WINTETHER_TRAY;
  const packageRes = spawnSync(pinnedNode, [join(tempRepo, "scripts", "package-wintether.mjs"), shippedDir], {
    cwd: tempRepo,
    env: packageEnv,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(packageRes.status, 0, packageRes.stdout + packageRes.stderr);
  await verifyBundleManifest(shippedDir, "1.0.0");

  // Stage vs shipped SHA-256 comparison: only expected deltas (release-manifest.json, INSTALL_ENTRYPOINTS).
  const stageHashes = collectRelativeHashes(stageDir);
  const shippedHashes = collectRelativeHashes(shippedDir);
  const diff = diffMaps(stageHashes, shippedHashes);
  assert.deepEqual(diff.onlyInStage, []);
  assert.deepEqual(diff.changed, ["release-manifest.json"]);
  assert.deepEqual([...diff.onlyInShipped].sort(), [...INSTALL_ENTRYPOINTS].sort());

  // Tampering any runtime/host file fails both verifyBundleManifest and stage-vs-shipped comparison.
  for (const target of ["runtime/Wintether.exe", "runtime/wintether-engine.exe", "runtime/node.exe", "host/wintether.js"]) {
    const stageTarget = join(stageDir, target);
    const shippedTarget = join(shippedDir, target);
    const origStage = readFileSync(stageTarget);
    const origShipped = readFileSync(shippedTarget);
    writeFileSync(stageTarget, "tampered");
    writeFileSync(shippedTarget, "tampered");
    await assert.rejects(verifyBundleManifest(stageDir, "1.0.0", { allowQualification: true }), /checksum mismatch/);
    await assert.rejects(verifyBundleManifest(shippedDir, "1.0.0"), /checksum mismatch/);
    writeFileSync(stageTarget, origStage);
    const driftedDiff = diffMaps(collectRelativeHashes(stageDir), collectRelativeHashes(shippedDir));
    assert.ok(driftedDiff.changed.includes(target), `SHA-256 diff must detect drift in ${target}`);
    writeFileSync(shippedTarget, origShipped);
  }
});

test("Stale evidence, invalid dates, wrong mode, and missing browser coverage fail releaseBlockers()", t => {
  const valid = buildValidInventory(EXPECTED_BUILD);
  assert.deepEqual(releaseBlockers(valid), []);

  // Build mismatch (e.g. 0.7.1 evidence on 1.0.0 build, including on DOCUMENTED_REPLACEMENTS rows).
  const staleBuild = buildValidInventory("0.0.0");
  const buildBlockers = releaseBlockers(staleBuild);
  assert.ok(buildBlockers.some(b => b === "managed/click (invalid evidence: build mismatch)"));
  assert.ok(buildBlockers.some(b => b === "managed/request_bypass (invalid evidence: build mismatch)"));
  assert.ok(buildBlockers.some(b => b === "desktop.control_center") === false);

  // Also test subprocess check-features.mjs --release in a 1.0.0 temp repo containing 0.7.1 evidence.
  const scratch = mkdtempSync(join(tmpdir(), "wintether-stale-ev-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  createIsolatedRepo(scratch, { version: "1.0.0" });
  writeFileSync(join(scratch, "capabilities.json"), JSON.stringify(buildValidInventory("0.7.1"), null, 2) + "\n");
  const staleRun = spawnSync(process.execPath, [join(scratch, "scripts", "check-features.mjs"), "--release"], {
    cwd: scratch, encoding: "utf8", windowsHide: true,
  });
  assert.notEqual(staleRun.status, 0);
  assert.match(staleRun.stderr, /Invalid (?:managed|personal)?evidence record/i);

  // Invalid date, wrong mode, missing browser coverage.
  const badDate = buildValidInventory(EXPECTED_BUILD);
  badDate.browser.find(r => r.id === "click").managedEvidence.verifiedAt = "2026-02-30";
  assert.deepEqual(releaseBlockers(badDate), ["managed/click (invalid evidence: invalid verifiedAt)"]);

  const wrongMode = buildValidInventory(EXPECTED_BUILD);
  const hover = wrongMode.browser.find(r => r.id === "hover");
  delete hover.managedEvidence;
  delete hover.personalEvidence;
  hover.evidence = {
    test: "scripts/check-personal.mjs",
    environment: "Windows x64, signed-in Chrome and Opera",
    verifiedAt: "2026-12-21",
    build: EXPECTED_BUILD,
    artifact: "dist/wintether-stage/release-manifest.json",
  };
  assert.deepEqual(releaseBlockers(wrongMode), ["managed/hover (evidence does not cover managed)"]);

  const missingBrowser = buildValidInventory(EXPECTED_BUILD);
  missingBrowser.browser.find(r => r.id === "click").managedEvidence.environment = "windows-x64, chrome, opera";
  assert.deepEqual(releaseBlockers(missingBrowser), ["managed/click (invalid evidence: missing browser coverage (msedge))"]);
});
