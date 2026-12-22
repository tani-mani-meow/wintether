
import { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

function removeToml(text, names) {
  let legacySection = false;
  return text.split(/(?<=\n)/).filter(line => {
    if (/^\s*\[/.test(line)) {
      legacySection = names.some(name => {
        const header = line.trim();
        return [name, `"${name}"`, `'${name}'`].some(key =>
          header.startsWith(`[mcp_servers.${key}]`) || header.startsWith(`[mcp_servers.${key}.`));
      });
    }
    return !legacySection;
  }).join("");
}

function removeJson(text, client, names) {
  const config = JSON.parse(text);
  const servers = client === "opencode" ? config.mcp?.servers ?? config.mcp : config.mcpServers;
  if (!servers || !Object.hasOwn(servers, "wintether")) return text;
  const removed = names.filter(name => Object.hasOwn(servers, name));
  if (!removed.length) return text;
  for (const name of removed) delete servers[name];
  return JSON.stringify(config, null, 2) + "\n";
}

export function migrateAgentRegistrations(rows, { home = homedir(), names = [] } = {}) {
  const candidates = {
    codex: join(home, ".codex", "config.toml"),
    claude: join(home, ".claude.json"),
    cursor: join(home, ".cursor", "mcp.json"),
    opencode: ["opencode.json", "opencode.jsonc"]
      .map(file => join(home, ".config", "opencode", file)).find(existsSync),
  };
  return rows.filter(row => ["added", "updated", "ok"].includes(row.status)).flatMap(row => {
    const file = candidates[row.id];
    if (!file || !existsSync(file)) return [];
    try {
      const original = readFileSync(file, "utf8");
      const next = row.id === "codex" ? removeToml(original, names) : removeJson(original, row.id, names);
      if (next === original) return [];
      const nonce = randomUUID();
      const backup = `${file}.wintether-${nonce}.bak`;
      const temporary = `${file}.wintether-${nonce}.tmp`;
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      writeFileSync(temporary, next, { flag: "wx" });
      renameSync(temporary, file);
      return [{ client: row.name, file, backup }];
    } catch (error) {
      return [{ client: row.name, skipped: true, reason: error instanceof SyntaxError
        ? "Configuration contains JSON comments or invalid JSON. Disable the old registrations manually." : error.message }];
    }
  });
}
