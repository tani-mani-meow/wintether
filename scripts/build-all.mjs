// One-command Windows build: native engine + tray + bundle.
//
//   npm run build            (or: node scripts/build-all.mjs)
//
// Stages a clean checkout of the pinned upstream native workspace into
// native/src (gitignored), applies native/patches/wintether-native.patch,
// builds it with the upstream lockfile, publishes the .NET 10 tray, and
// packages dist/wintether-<version> via scripts/package-wintether.mjs.
// No sibling-directory binaries are required. Legacy upstream brand words
// never appear literally in this repository (see scripts/check-branding.mjs);
// they are reconstructed here from the same base64 forms that script uses
// and are written only into the gitignored native/stage/ output.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const legacy = Buffer.from("Y3Vh", "base64").toString("ascii");
const legacyUpper = legacy.toUpperCase();
const legacyCap = legacy[0].toUpperCase() + legacy.slice(1);
const legacyTether = Buffer.from("dGV0aGVy", "base64").toString("ascii");
const upstreamDriver = `${legacy}-driver`;

function decodePlaceholders(text) {
  return text
    .replaceAll("@@UP0@@", legacyUpper)
    .replaceAll("@@UP1@@", legacyCap)
    .replaceAll("@@UP2@@", legacy);
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
function optionValue(name) {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
if (flag("--help") || flag("-h")) {
  console.log(`Usage: node scripts/build-all.mjs [--native-only] [--skip-native] [--skip-tray] [--skip-package] [--output <dir-under-dist>]

Environment:
  WINTETHER_UPSTREAM_URL  Clone URL for the upstream repo (default: GitHub).
                          Use a local mirror path/URL for offline builds.
  WINTETHER_DRIVER        With --skip-native, reuse this engine executable
                          (its directory must contain engine.json + licenses/).
  WINTETHER_NATIVE_TARGET Set to x86_64-pc-windows-msvc to build the native
                          engine for the MSVC target inside a vcvarsall
                          environment (default: host toolchain, unchanged).
  DOTNET_ROOT             Directory containing a .NET 10 SDK dotnet.exe.`);
  process.exit(0);
}
const nativeOnly = flag("--native-only");
const skipNative = flag("--skip-native");
const skipTray = flag("--skip-tray") || nativeOnly;
const skipPackage = flag("--skip-package") || nativeOnly;

function run(command, commandArgs, { cwd = root, env = process.env, capture = false } = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd, env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = capture ? (result.stderr ?? "").split("\n").slice(-5).join("\n") : "";
    throw new Error(`${command} ${commandArgs.join(" ")} failed${tail ? `:\n${tail}` : ""}`);
  }
  return capture ? (result.stdout ?? "") : "";
}

function gitOk(gitArgs, cwd) {
  const result = spawnSync("git", gitArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return !result.error && result.status === 0;
}

function log(message) {
  console.log(`[build-all] ${message}`);
}

// --- Preflight -------------------------------------------------------------
if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Build on Windows x64 only.");
}
if (process.version !== "v26.15.0") {
  throw new Error(`Pinned Node.js v26.15.0 is required, found ${process.version}. Update licenses/Node.js.txt and .node-version together when intentional.`);
}

function resolveDotnet() {
  const candidates = [];
  if (process.env.DOTNET_ROOT) candidates.push(join(process.env.DOTNET_ROOT, "dotnet.exe"));
  candidates.push(join(homedir(), ".dotnet10", "dotnet.exe"));
  candidates.push("dotnet");
  for (const exe of candidates) {
    if (exe !== "dotnet" && !existsSync(exe)) continue;
    const result = spawnSync(exe, ["--list-sdks"], { cwd: root, encoding: "utf8" });
    if (!result.error && result.status === 0 && /^10\.0\./m.test(result.stdout ?? "")) {
      log(`dotnet SDK 10: ${exe}`);
      return exe;
    }
  }
  throw new Error("No .NET 10 SDK found. Install one (dotnet-install channel 10.0) into %USERPROFILE%\\.dotnet10 or set DOTNET_ROOT.");
}

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const pinnedRevision = readFileSync(join(root, "native", "upstream-revision.txt"), "utf8").trim();
assert.match(pinnedRevision, /^[0-9a-f]{40}$/, "native/upstream-revision.txt must pin a full commit SHA.");
const srcDir = join(root, "native", "src");
const stageDir = join(root, "native", "stage");

// --- Native engine ---------------------------------------------------------
function hasVcTools(installDir) {
  const msvcDir = join(installDir, "VC", "Tools", "MSVC");
  if (!existsSync(msvcDir)) return false;
  try {
    return readdirSync(msvcDir, { withFileTypes: true }).some(entry =>
      entry.isDirectory() && (
        existsSync(join(msvcDir, entry.name, "lib", "spectre")) ||
        existsSync(join(msvcDir, entry.name, "lib", "x64"))
      ));
  } catch {
    return false;
  }
}

function resolveVcvarsall() {
  const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (existsSync(vswhere)) {
    const found = spawnSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], { cwd: root, encoding: "utf8" });
    if (!found.error && found.status === 0) {
      const installationPath = (found.stdout ?? "").split(/\r?\n/)[0]?.trim();
      if (installationPath) {
        const vcvarsall = join(installationPath, "VC", "Auxiliary", "Build", "vcvarsall.bat");
        if (existsSync(vcvarsall)) return vcvarsall;
      }
    }
  }
  if (process.env.WINTETHER_VCVARSALL) {
    const explicit = resolve(process.env.WINTETHER_VCVARSALL);
    if (!existsSync(explicit)) {
      throw new Error(`WINTETHER_VCVARSALL not found: ${explicit}`);
    }
    return explicit;
  }
  const roots = [
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    process.env.ProgramFiles ?? "C:\\Program Files",
  ];
  for (const programRoot of roots) {
    for (const edition of ["BuildTools", "Community", "Professional", "Enterprise"]) {
      const installDir = join(programRoot, "Microsoft Visual Studio", "2022", edition);
      const vcvarsall = join(installDir, "VC", "Auxiliary", "Build", "vcvarsall.bat");
      if (existsSync(vcvarsall) && hasVcTools(installDir)) return vcvarsall;
    }
  }
  throw new Error("vswhere did not locate a Visual Studio installation with Microsoft.VisualStudio.Component.VC.Tools.x86.x64, and no WINTETHER_VCVARSALL or standard VS 2022 BuildTools/Community/Professional/Enterprise vcvarsall.bat with VC tools was found. Install VS Build Tools 2022 with VC tools, set WINTETHER_VCVARSALL, or unset WINTETHER_NATIVE_TARGET.");
}

function stageNative() {
  run("cargo", ["--version"], { capture: true });
  const upstreamUrl = process.env.WINTETHER_UPSTREAM_URL ?? `https://github.com/try${legacy}/${legacy}.git`;
  if (!existsSync(join(srcDir, ".git"))) {
    if (existsSync(srcDir)) rmSync(srcDir, { recursive: true, force: true });
    log(`Cloning pinned upstream workspace (partial, sparse) from ${upstreamUrl}`);
    run("git", ["clone", "--no-checkout", "--filter=blob:none", "--sparse", upstreamUrl, srcDir]);
  }
  run("git", ["sparse-checkout", "set", `libs/${upstreamDriver}`, `libs/${legacy}`, "libs/images", ".cargo"], { cwd: srcDir });
  const head = run("git", ["rev-parse", "HEAD"], { cwd: srcDir, capture: true }).trim();
  if (head !== pinnedRevision) {
    log(`Checking out pinned upstream revision ${pinnedRevision.slice(0, 12)}`);
    run("git", ["checkout", "-f", "-q", pinnedRevision], { cwd: srcDir });
    run("git", ["clean", "-fd", "libs"], { cwd: srcDir });
  }
  mkdirSync(stageDir, { recursive: true });
  const decodedPatch = join(stageDir, "wintether-native.patch");
  writeFileSync(decodedPatch, decodePlaceholders(readFileSync(join(root, "native", "patches", "wintether-native.patch"), "utf8")));
  if (gitOk(["apply", "--reverse", "--check", decodedPatch], srcDir)) {
    log("Native patch set already applied.");
  } else if (gitOk(["apply", "--check", decodedPatch], srcDir)) {
    run("git", ["apply", decodedPatch], { cwd: srcDir });
    log("Applied native patch set.");
  } else {
    log("Staged upstream tree does not match the patch set; resetting it to the pinned revision.");
    run("git", ["checkout", "-f", "-q", pinnedRevision], { cwd: srcDir });
    run("git", ["clean", "-fd", "libs"], { cwd: srcDir });
    run("git", ["apply", decodedPatch], { cwd: srcDir });
  }
  const manifest = join(srcDir, "libs", upstreamDriver, "rust", "Cargo.toml");
  const nativeTarget = process.env.WINTETHER_NATIVE_TARGET;
  const msvc = nativeTarget === "x86_64-pc-windows-msvc";
  if (nativeTarget && !msvc) {
    throw new Error(`Unsupported WINTETHER_NATIVE_TARGET "${nativeTarget}": only "x86_64-pc-windows-msvc" is supported (unset it for the default host build).`);
  }
  let command;
  let commandArgs;
  let displayArgs;
  if (msvc) {
    log("Building native engine (+1.97.1-x86_64-pc-windows-msvc build --target x86_64-pc-windows-msvc --release --locked, vcvarsall environment).");
    // Run via a generated .bat wrapper: Node's Windows argument quoting
    // escapes embedded quotes (\"...\") in a single cmd /c string, which
    // cmd.exe does not understand (probed). Quoting inside the .bat file
    // is native cmd syntax and survives spaces in checkout paths.
    const batPath = join(stageDir, "native-build-msvc.bat");
    writeFileSync(batPath, [
      "@echo off",
      `call "${resolveVcvarsall()}" x64 >nul`,
      "if errorlevel 1 exit /b %errorlevel%",
      `cargo +1.97.1-x86_64-pc-windows-msvc build --target x86_64-pc-windows-msvc --release --locked -p ${upstreamDriver} --manifest-path "${manifest}"`,
      "exit /b %errorlevel%",
      "",
    ].join("\r\n"));
    command = "cmd.exe";
    commandArgs = ["/d", "/c", `"${batPath}"`];
    displayArgs = ["cargo", "+1.97.1-x86_64-pc-windows-msvc", "build", "--target", "x86_64-pc-windows-msvc", "--release", "--locked", "-p", upstreamDriver, "--manifest-path", manifest];
  } else {
    log("Building native engine (cargo build --release --locked).");
    command = "cargo";
    commandArgs = ["build", "--release", "--locked", "-p", upstreamDriver, "--manifest-path", manifest];
    displayArgs = ["cargo", ...commandArgs];
  }
  // Capture (instead of inherit) so the known windows-gnu linker manifest
  // warning can be detected and reported explicitly below; the captured
  // output is forwarded verbatim -- the warning is never suppressed.
  const build = spawnSync(command, commandArgs, {
    cwd: srcDir,
    env: { ...process.env, [`${legacyUpper}_DRIVER_GIT_SHA`]: pinnedRevision },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsVerbatimArguments: msvc,
  });
  if (build.error) throw build.error;
  if (build.stdout) process.stdout.write(build.stdout);
  if (build.stderr) process.stderr.write(build.stderr);
  if (/rsrc merge failure: multiple non-default manifests/.test(build.stderr ?? "")) {
    if (msvc) {
      log("WARNING: native linker manifest warning detected (rsrc merge failure: multiple non-default manifests) on the MSVC-target build. This was expected to resolve the known Phase 1 item; do not treat it as resolved (see VERIFICATION.md).");
    } else {
      log("WARNING: native linker manifest warning detected (windows-gnu ld: multiple non-default manifests).");
      log("Known open Phase 1 item: the shipped binary carries the single upstream PerMonitorV2 manifest (see VERIFICATION.md); the GNU linker also synthesizes a default manifest and warns when merging. Resolution is an x86_64-pc-windows-msvc target build -- do not treat this warning as resolved until that build is verified.");
    }
  }
  if (build.status !== 0) {
    const tail = (build.stderr ?? "").split("\n").slice(-20).join("\n");
    throw new Error(`${displayArgs.join(" ")} failed${tail ? `:\n${tail}` : ""}`);
  }
  const binary = join(srcDir, "libs", upstreamDriver, "rust", "target", ...(msvc ? ["x86_64-pc-windows-msvc"] : []), "release", `${upstreamDriver}.exe`);
  assert.ok(existsSync(binary), `Built engine not found: ${binary}`);
  cpSync(binary, join(stageDir, "wintether-engine.exe"));
  log(`Native engine staged: ${join(stageDir, "wintether-engine.exe")}`);
}

function writeStageAssets() {
  const engineJson = {
    environment: {
      [`${legacyUpper}_DRIVER_RS_TELEMETRY_ENABLED`]: "0",
      [`${legacyUpper}_DRIVER_RS_MCP_ENVELOPES`]: "0",
    },
    previousRegistrations: [legacyTether, `${legacyTether}-browser`, `${legacy}-driver`, `${legacy}_driver`],
    previousEngineNames: [`${legacyCap} Driver`, `${legacy}-driver`],
    homeVariable: `${legacyUpper}_DRIVER_RS_HOME`,
  };
  writeFileSync(join(stageDir, "engine.json"), `${JSON.stringify(engineJson, null, 2)}\n`);
  const licensesDir = join(stageDir, "licenses");
  mkdirSync(licensesDir, { recursive: true });
  for (const name of ["Node.js.txt", "DotNet.txt", "DotNet-Notices.txt"]) {
    cpSync(join(root, "native", "licenses", name), join(licensesDir, name));
  }
  writeFileSync(
    join(licensesDir, "Native-Engine.md"),
    decodePlaceholders(readFileSync(join(root, "native", "licenses", "Native-Engine.md.tmpl"), "utf8")),
  );
}

// --- Tray ------------------------------------------------------------------
function publishTray(dotnet, dotnetDir) {
  log("Publishing tray (.NET 10, win-x64, self-contained single file).");
  const publishDir = join(stageDir, "tray-publish");
  run(dotnet, ["publish", "tray/Wintether.csproj", "-c", "Release", "-r", "win-x64",
    "--self-contained", "true", "-p:PublishSingleFile=true", "-o", publishDir], {
    env: { ...process.env, PATH: `${dotnetDir}${sep}${process.env.PATH ?? ""}` },
  });
  mkdirSync(join(stageDir, "tray"), { recursive: true });
  cpSync(join(publishDir, "Wintether.exe"), join(stageDir, "tray", "Wintether.exe"));
  log(`Tray staged: ${join(stageDir, "tray", "Wintether.exe")}`);
}

// --- Package ---------------------------------------------------------------
function packageBundle(driverExe, dotnetDir) {
  const requested = optionValue("--output") ?? join("dist", `wintether-${version}`);
  const output = resolve(root, requested);
  const distDir = resolve(root, "dist");
  assert.ok(output.startsWith(distDir + sep), `--output must be a directory under dist/: ${requested}`);
  rmSync(output, { recursive: true, force: true });
  const env = {
    ...process.env,
    WINTETHER_DRIVER: driverExe,
    PATH: `${dotnetDir}${sep}${process.env.PATH ?? ""}`,
  };
  if (!env.npm_execpath) {
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    if (existsSync(npmCli)) env.npm_execpath = npmCli;
  }
  log(`Packaging ${output}`);
  run(process.execPath, [join(root, "scripts", "package-wintether.mjs"), output], { env });
  if (process.env.WINTETHER_RELEASE_KEY) {
    run(process.execPath, [join(root, "scripts", "sign-bundle.mjs"), "sign", output,
      "--key", resolve(process.env.WINTETHER_RELEASE_KEY)], { env });
  }
  log(`Bundle ready: ${output}`);
}

// --- Main ------------------------------------------------------------------
const dotnet = skipNative && nativeOnly ? null : resolveDotnet();
const dotnetDir = dotnet && dotnet !== "dotnet" ? dirname(dotnet) : dirname(run("where.exe", ["dotnet"], { capture: true }).split("\n")[0].trim());

let driverExe;
if (skipNative) {
  if (process.env.WINTETHER_DRIVER) {
    driverExe = resolve(process.env.WINTETHER_DRIVER);
    const assets = dirname(driverExe);
    assert.ok(existsSync(join(assets, "engine.json")), "External driver directory must contain engine.json.");
    if (!skipTray) publishTray(dotnet, dotnetDir);
  } else {
    driverExe = join(stageDir, "wintether-engine.exe");
    assert.ok(existsSync(driverExe), "--skip-native needs a previous native build in native/stage or WINTETHER_DRIVER.");
    if (!skipTray) publishTray(dotnet, dotnetDir);
  }
} else {
  stageNative();
  writeStageAssets();
  driverExe = join(stageDir, "wintether-engine.exe");
  if (!skipTray) publishTray(dotnet, dotnetDir);
}
if (!skipPackage) packageBundle(driverExe, dotnetDir);
log("Done.");
