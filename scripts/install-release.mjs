#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const filename = "Wintether-1.0.0-windows-x64.zip";
const expectedHash = "e01c1032ae877a42fa71a35a280eb4bbb262185142bfb59011a45d2de0e53db4";
const url = `https://github.com/tani-mani-meow/wintether/releases/download/v1.0.0/${filename}`;
const flags = new Set(["--no-setup", "--print", "--stage-only", "--preserve-clients"]);

async function install(args) {
  if (args.includes("--help")) {
    console.log("Usage: wintether-install [--archive PATH] [--no-setup | --preserve-clients | --stage-only | --print]");
    return;
  }
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Wintether 1.0.0 requires Windows x64.");
  }
  let localArchive;
  if (args[0] === "--archive") {
    if (!args[1] || args[1].startsWith("--")) throw new Error("--archive requires a ZIP path.");
    localArchive = resolve(args[1]);
    args = args.slice(2);
  }
  if (args.some(flag => !flags.has(flag))) throw new Error("Unknown installer option. Run with --help.");
  const work = await mkdtemp(join(tmpdir(), "wintether-release-"));
  try {
    const archive = localArchive || join(work, filename);
    if (!localArchive) {
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error(`Release download failed (HTTP ${response.status}). A public release is required.`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(archive, { flags: "wx" }));
    }
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(archive)) digest.update(chunk);
    if (digest.digest("hex") !== expectedHash) throw new Error("Release ZIP SHA-256 mismatch.");

    const unpack = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath $env:WINTETHER_INSTALL_ZIP -DestinationPath $env:WINTETHER_INSTALL_TEMP",
    ], { stdio: "inherit", env: { ...process.env, WINTETHER_INSTALL_ZIP: archive, WINTETHER_INSTALL_TEMP: work } });
    if (unpack.error || unpack.status !== 0) throw unpack.error ?? new Error("Could not extract the release ZIP.");
    const bundle = join(work, filename.slice(0, -4));
    const result = spawnSync(join(bundle, "runtime", "node.exe"), [
      join(bundle, "scripts", "install-wintether.mjs"), ...args,
    ], { stdio: "inherit" });
    if (result.error || result.status !== 0) throw result.error ?? new Error(`Installer exited with code ${result.status}.`);
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

await install(process.argv.slice(2)).catch(error => {
  console.error(`Wintether: ${error.message}`);
  process.exitCode = 1;
});
