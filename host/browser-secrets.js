
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HOME, restrictAcl } from "./config.js";
import { checkAddress } from "./browser-policy.js";

const directory = join(HOME, "secrets");
export const secretName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/i).refine(name =>
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name), "Choose a name that Windows permits.").transform(name => name.toLowerCase());
const secretFile = key => join(directory, secretName.parse(key) + ".json");

function securePowerShell(script, environment, interactive = false) {
  if (process.platform !== "win32") throw new Error("Protected secrets use Windows account encryption.");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", ...(interactive ? [] : ["-NonInteractive"]), "-Command", script], {
      env: { ...process.env, ...environment },
      stdio: interactive ? "inherit" : ["ignore", "pipe", "ignore"],
      windowsHide: !interactive,
    });
    let secret = "";
    child.stdout?.setEncoding("utf8").on("data", text => { secret += text; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(secret) : reject(new Error("Windows could not access the protected secret.")));
  });
}

export async function secretCommand([operation, key, address]) {
  if (operation === "list") {
    if (!existsSync(directory)) return [];
    const entries = await Promise.all((await readdir(directory)).filter(file => file.endsWith(".json")).map(async file => {
      try {
        const { origin } = JSON.parse(await readFile(join(directory, file), "utf8"));
        return { name: file.slice(0, -5), origin };
      } catch (error) {
        if (error.code === "ENOENT") return null;
        console.error(`Wintether: skipping unreadable secret ${file}: ${error.message}`);
        return null;
      }
    }));
    return entries.filter(Boolean);
  }
  if (operation === "remove") {
    await rm(secretFile(key));
    return "Deleted";
  }
  if (operation !== "set") throw new Error("Use secret list, secret set <name> <origin>, or secret remove <name>.");
  if (!process.stdin.isTTY) throw new Error("Set secrets in an interactive Windows terminal.");
  const path = secretFile(key);
  const origin = new URL(checkAddress(address)).origin;
  if (origin === "null") throw new Error("Choose a web origin.");
  await mkdir(directory, { recursive: true });
  restrictAcl(directory, true);
  const stage = path + "." + randomUUID() + ".tmp";
  try {
    await securePowerShell(
      "$ErrorActionPreference = 'Stop'; $value = Read-Host 'Secret' -AsSecureString; " +
      "try { @{ origin = $env:WINTETHER_SECRET_ORIGIN; protected = (ConvertFrom-SecureString $value) } | ConvertTo-Json | " +
      "Set-Content -LiteralPath $env:WINTETHER_SECRET_PATH -Encoding Ascii } finally { $value.Dispose() }",
      { WINTETHER_SECRET_PATH: stage, WINTETHER_SECRET_ORIGIN: origin }, true);
    await rename(stage, path);
    return { name: secretName.parse(key), origin };
  } finally {
    await rm(stage, { force: true });
  }
}

export async function useSecret(key, origin, consume) {
  const path = secretFile(key);
  const stored = JSON.parse(await readFile(path, "utf8"));
  if (stored.origin !== origin) throw new Error("This secret belongs to another origin.");
  const plaintext = await securePowerShell(
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
    "$entry = Get-Content -Raw -LiteralPath $env:WINTETHER_SECRET_PATH | ConvertFrom-Json; " +
    "if ($entry.origin -cne $env:WINTETHER_SECRET_ORIGIN) { throw 'Origin changed' }; " +
    "$secure = ConvertTo-SecureString $entry.protected; $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure); " +
    "try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)) } " +
    "finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secure.Dispose() }",
    { WINTETHER_SECRET_PATH: path, WINTETHER_SECRET_ORIGIN: origin });
  return consume(plaintext);
}
