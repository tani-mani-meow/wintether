import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const cwd = resolve(import.meta.dirname, "..");
const node = process.execPath;
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run npm run verify:local.");

function check(label, command, args, options = {}) {
  console.log(`\n${label}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = 1;
}

const sources = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "host", "scripts", "test"], {
  cwd, encoding: "utf8",
}).split("\0").filter(file => /\.[cm]?js$/.test(file) && existsSync(resolve(cwd, file)));
console.log(`Checking JavaScript syntax for ${sources.length} files`);
for (const source of new Set(sources)) {
  const result = spawnSync(node, ["--check", source], { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = 1;
}

check("Automated tests", node, ["--test", "test/*.test.mjs"]);
check("Source branding", node, ["scripts/check-branding.mjs"]);
check("Capability inventory and generated feature report", node, ["scripts/check-features.mjs"]);
check("Production dependency audit", node, [npm, "run", "audit:deps"]);
