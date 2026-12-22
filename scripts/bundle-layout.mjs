import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeBundleManifest } from "./bundle-manifest.mjs";

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const SHIPPED_FILES = Object.freeze([
  "host", "skills/wintether", "package.json", "package-lock.json", "wintether.cmd",
  "install.cmd", "README.md", "BENCHMARKS.md", "VERIFICATION.md", "LICENSE", "scripts/install-wintether.mjs",
  "scripts/remove-version.cmd", "scripts/uninstall-wintether.ps1", "scripts/launcher.mjs", "scripts/launcher.cmd",
  "scripts/bundle-manifest.mjs", "scripts/check-features.mjs", "scripts/verify-personal.mjs", "scripts/check-personal.mjs",
  "FEATURES.md", "capabilities.json", "CHANGELOG.md", "RECOVERY.md",
]);

export const INSTALL_ENTRYPOINTS = Object.freeze([
  "install.cmd",
  "scripts/install-wintether.mjs",
  "scripts/remove-version.cmd",
  "scripts/uninstall-wintether.ps1",
  "scripts/launcher.mjs",
  "scripts/launcher.cmd",
]);

export async function stageBundleLayout({
  repoRoot = defaultRepoRoot,
  output,
  version,
  driver,
  tray,
  npmExecPath,
  includeInstallers = true,
} = {}) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Build the Windows bundle on Windows x64.");
  }
  if (process.version !== "v26.15.0") {
    throw new Error("Update licenses/Node.js.txt for the Node.js version being bundled.");
  }
  if (!driver || !npmExecPath) {
    throw new Error("Set WINTETHER_DRIVER and run npm run package:windows.");
  }
  if (!output) {
    throw new Error("Choose a fresh output directory.");
  }

  const resolvedRoot = resolve(repoRoot);
  const resolvedOutput = resolve(output);
  if (existsSync(resolvedOutput)) {
    throw new Error("Choose a fresh output directory.");
  }

  const resolvedDriver = resolve(driver);
  if (!existsSync(resolvedDriver)) {
    throw new Error(`WINTETHER_DRIVER does not exist: ${resolvedDriver}`);
  }
  const resolvedNpmExecPath = resolve(npmExecPath);
  if (!existsSync(resolvedNpmExecPath)) {
    throw new Error(`npm_execpath does not exist: ${resolvedNpmExecPath}`);
  }

  const resolvedVersion = version ?? JSON.parse(readFileSync(join(resolvedRoot, "package.json"), "utf8")).version;
  const assets = dirname(resolvedDriver);
  const engineJson = resolve(assets, "engine.json");
  if (!existsSync(engineJson)) {
    throw new Error("Missing build asset: engine.json");
  }

  const licensesDir = existsSync(resolve(assets, "licenses"))
    ? resolve(assets, "licenses")
    : resolve(assets, "..", "licenses");
  for (const file of ["Native-Engine.md", "Node.js.txt"]) {
    if (!existsSync(resolve(licensesDir, file))) {
      throw new Error(`Missing build asset: licenses/${file}`);
    }
  }

  const trayInput = tray || process.env.WINTETHER_TRAY;
  const resolvedTray = trayInput
    ? resolve(trayInput)
    : existsSync(resolve(assets, "tray/Wintether.exe"))
      ? resolve(assets, "tray/Wintether.exe")
      : resolve(assets, "Wintether.exe");
  if (!existsSync(resolvedTray)) {
    throw new Error(`Missing tray executable: ${resolvedTray}`);
  }

  const installerSet = new Set(INSTALL_ENTRYPOINTS);
  const selectedFiles = includeInstallers
    ? SHIPPED_FILES
    : SHIPPED_FILES.filter(file => !installerSet.has(file));

  mkdirSync(resolve(resolvedOutput, "runtime"), { recursive: true });
  for (const file of selectedFiles) {
    const dest = resolve(resolvedOutput, file);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(resolvedRoot, file), dest, { recursive: true });
  }
  cpSync(resolvedDriver, resolve(resolvedOutput, "runtime/wintether-engine.exe"));
  cpSync(engineJson, resolve(resolvedOutput, "runtime/engine.json"));
  cpSync(resolvedTray, resolve(resolvedOutput, "runtime/Wintether.exe"));
  cpSync(licensesDir, resolve(resolvedOutput, "licenses"), { recursive: true });
  cpSync(process.execPath, resolve(resolvedOutput, "runtime/node.exe"));

  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  const npm = spawnSync(
    process.execPath,
    [resolvedNpmExecPath, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: resolvedOutput, env: environment, stdio: "inherit" },
  );
  if (npm.error || npm.status !== 0) {
    throw npm.error ?? new Error("Production dependency install failed.");
  }

  // npm creates these convenience links for development. The packaged launcher uses direct paths.
  rmSync(resolve(resolvedOutput, "node_modules/.bin"), { recursive: true, force: true });
  await writeBundleManifest(resolvedOutput, resolvedVersion, { qualification: !includeInstallers });
  return resolvedOutput;
}
