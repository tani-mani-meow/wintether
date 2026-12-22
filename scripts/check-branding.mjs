import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyBundleManifest } from "./bundle-manifest.mjs";

const prohibited = ["Y3Vh", "dGV0aGVy"].map(word => Buffer.from(word, "base64").toString("ascii"));
const legacyName = new RegExp(`(?<![a-z0-9])(?:${prohibited.join("|")})(?![a-z0-9])`, "i");
const [mode, directory] = process.argv.slice(2);
if (mode !== undefined && (mode !== "--bundle" || !directory || process.argv.length !== 4)) {
  throw new Error("Usage: node scripts/check-branding.mjs [--bundle <directory>]");
}

function bundleText(root, name) {
  // Preserve required attribution, migration identifiers and the engine's
  // private environment interface.
  if (name === "licenses/Native-Engine.md") return "";
  const source = readFileSync(join(root, name), "utf8");
  if (name !== "runtime/engine.json") return source;
  const engine = JSON.parse(source);
  delete engine.previousRegistrations;
  delete engine.previousEngineNames;
  const enginePrefix = `${prohibited[0].toUpperCase()}_DRIVER_RS_`;
  if (engine.homeVariable === `${enginePrefix}HOME`) delete engine.homeVariable;
  for (const key of [`${enginePrefix}TELEMETRY_ENABLED`, `${enginePrefix}MCP_ENVELOPES`]) {
    if (engine.environment?.[key] === "0") delete engine.environment[key];
  }
  return JSON.stringify(engine);
}

let files, matches;
if (mode === "--bundle") {
  const root = resolve(directory);
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  await verifyBundleManifest(root, version);
  const manifest = JSON.parse(readFileSync(join(root, "release-manifest.json"), "utf8"));
  files = manifest.files.map(({ name }) => name).filter(name => !name.startsWith("node_modules/"));
  const textFile = /(?:^|\/)(?:LICENSE|[^/]+\.(?:cmd|js|json|md|mjs|ps1|txt|yml))$/i;
  matches = files.filter(name => legacyName.test(name) || (textFile.test(name) && legacyName.test(bundleText(root, name))));
} else {
  files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
    .split("\0").filter(file => file && existsSync(file) && statSync(file).isFile());
  matches = files.filter(file => legacyName.test(file) || legacyName.test(readFileSync(file, "utf8")));
}
if (matches.length) {
  console.error("Legacy branding in " + matches.join(", "));
  process.exitCode = 1;
} else {
  console.log(`Branding audit passed for ${new Set(files).size} files.`);
}
