import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const browsers = {
  chrome: [
    [process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"],
    [process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"],
    [process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"],
  ],
  opera: [
    [process.env.LOCALAPPDATA, "Programs", "Opera", "opera.exe"],
    [process.env.ProgramFiles, "Opera", "opera.exe"],
  ],
};

const localPath = reference => fileURLToPath(new URL(reference, import.meta.url));

export async function verifyPersonal(entry = localPath("../host/wintether.js")) {
  if (process.platform !== "win32") throw new Error("Personal browser verification requires Windows.");
  if (!existsSync(localPath("../runtime/Wintether.exe"))) {
    throw new Error("Run personal verification from the Windows bundle.");
  }
  const statuses = [];
  for (const [browser, locations] of Object.entries(browsers)) {
    const executable = locations.filter(([root]) => root).map(path => join(...path)).find(existsSync);
    if (!executable) {
      statuses.push({ browser, status: "BROWSER_NOT_FOUND" });
      continue;
    }
    const outcome = await new Promise((resolve, reject) => {
      const check = spawn(process.execPath, [localPath("./check-personal.mjs"), browser, executable, entry],
        { stdio: "inherit", windowsHide: true });
      check.once("error", reject);
      check.once("exit", (code, signal) => resolve({ code, signal }));
    });
    const status = outcome.signal
      ? "FAILED"
      : (["VERIFIED", "FAILED", "PENDING_USER_CONSENT", "UNSUPPORTED_BROWSER_CONNECTION"][outcome.code] ?? "FAILED");
    statuses.push({ browser, status, ...(outcome.signal ? { signal: outcome.signal } : {}) });
  }
  return statuses;
}
