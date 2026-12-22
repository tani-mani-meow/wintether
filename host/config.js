import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { writeJsonAtomic } from "./atomic-write.js";
import { execFileSync } from "node:child_process";

// Best-effort Windows ACL tightening (current user only, inheritance off).
// DPAPI remains the primary protection for secret values; this keeps the
// surrounding files (pairing key, secret envelopes) from inheriting any
// broader ACL the profile directory might carry. Never throws.
export function restrictAcl(target, directory = false) {
  if (process.platform !== "win32") return;
  try {
    const user = os.userInfo().username;
    execFileSync("icacls.exe", [target, "/inheritance:r", "/grant:r",
      directory ? `${user}:(OI)(CI)F` : `${user}:F`], { stdio: "ignore" });
  } catch {}
}

export const HOME = process.env.WINTETHER_HOME || path.join(os.homedir(), ".wintether");
const SCRIPTS_DIR = path.join(HOME, "scripts");
const STYLES_DIR = path.join(HOME, "styles");
export const SITES_DIR = path.join(HOME, "sites");
const REQUESTS_DIR = path.join(HOME, "requests");
const CONFIG_FILE = path.join(HOME, "config.json");

const DEFAULTS = { port: 47821 };

// Pairing key: readable groups so it is easy to paste into the extension.
function newKey() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i % 4 === 3 && i < 15) out += "-";
  }
  return out;
}

export function loadConfig() {
  for (const d of [SCRIPTS_DIR, STYLES_DIR, SITES_DIR, REQUESTS_DIR]) fs.mkdirSync(d, { recursive: true });
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } catch (error) {
    // Only a genuinely missing file gets a fresh pairing key. A corrupt or
    // unreadable config must fail closed instead of silently rotating the key.
    if (error.code !== "ENOENT") throw error;
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error(`Wintether config ${CONFIG_FILE} is not a JSON object; refusing to regenerate it. Fix or delete the file.`);
  }
  let changed = false;
  if (!cfg.port) { cfg.port = DEFAULTS.port; changed = true; }
  if (!cfg.key) { cfg.key = newKey(); changed = true; }
  if (process.env.WINTETHER_PORT) cfg.port = Number(process.env.WINTETHER_PORT);
  if (changed) saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg) {
  fs.mkdirSync(HOME, { recursive: true });
  let onDisk = {};
  try { onDisk = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (!onDisk || typeof onDisk !== "object" || Array.isArray(onDisk)) {
    throw new Error(`Wintether config ${CONFIG_FILE} is not a JSON object; refusing to overwrite it. Fix or delete the file.`);
  }
  // WINTETHER_PORT is a per-run override; don't persist it.
  const out = { ...onDisk, ...cfg };
  if (process.env.WINTETHER_PORT && onDisk.port) out.port = onDisk.port;
  writeJsonAtomic(CONFIG_FILE, out);
  restrictAcl(CONFIG_FILE);
}
