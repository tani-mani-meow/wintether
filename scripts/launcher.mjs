import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const atRoot = path => fileURLToPath(new URL(path, import.meta.url));
const run = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: "inherit", windowsHide: true });
  child.once("error", reject);
  child.once("exit", code => resolve(code ?? 1));
});
function readVersion(file) {
  const version = readFileSync(atRoot(file), "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${file} contains an invalid version.`);
  return version;
}
function writeVersion(file, version) {
  const stage = atRoot(`${file}-${randomUUID()}.tmp`);
  writeFileSync(stage, version + "\n", { flag: "wx" });
  renameSync(stage, atRoot(file));
}
const invoke = (version, args) => run(atRoot(`${version}/runtime/node.exe`),
  [atRoot(`${version}/host/wintether.js`), ...args]);

try {
  const version = readVersion("active-version");
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "rollback") {
    const previous = readVersion("previous-version");
    if (previous === version) throw new Error("There is no different version to restore.");
    if (await invoke(previous, ["doctor"]) !== 0) throw new Error("The previous version did not pass diagnostics.");
    writeVersion("active-version", previous);
    writeVersion("previous-version", version);
    console.log(`Wintether command and Codex launcher now resolve to ${previous}. Restart active sessions to use it.`);
  } else {
    const uninstall = args.length === 1 && args[0] === "uninstall";
    process.exitCode = await invoke(version, [...args, ...(uninstall ? ["--prepare"] : [])]);
    if (uninstall && process.exitCode === 0) {
      process.exitCode = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", atRoot("uninstall-wintether.ps1"), "-InstallDirectory", atRoot(version)]);
    }
  }
} catch (error) {
  console.error(`Wintether: ${error.message}`);
  process.exitCode = 1;
}
