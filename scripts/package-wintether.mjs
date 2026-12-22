import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { driverPath } from "../host/wintether-driver.js";
import { stageBundleLayout } from "./bundle-layout.mjs";
import { releaseBlockers } from "./check-features.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build the Windows bundle on Windows x64.");
const driver = driverPath();
if (!driver || !process.env.npm_execpath) throw new Error("Set WINTETHER_DRIVER and run npm run package:windows.");
if (process.version !== "v26.15.0") throw new Error("Update licenses/Node.js.txt for the Node.js version being bundled.");
const output = resolve(process.argv[2] || "dist/wintether");
if (existsSync(output)) throw new Error("Choose a fresh output directory.");
const { version } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
if (Number(version.split(".")[0]) > 0 && releaseBlockers().length) {
  throw new Error("Release acceptance is incomplete. Run npm run verify:release.");
}
await stageBundleLayout({
  repoRoot,
  output,
  version,
  driver,
  tray: process.env.WINTETHER_TRAY,
  npmExecPath: process.env.npm_execpath,
  includeInstallers: true,
});
console.log(`Windows bundle: ${output}`);
