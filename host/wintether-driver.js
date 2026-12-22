
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

export function driverPath() {
  if (process.env.WINTETHER_DRIVER) {
    const configured = resolve(process.env.WINTETHER_DRIVER);
    if (!existsSync(configured)) throw new Error(`WINTETHER_DRIVER does not exist: ${configured}`);
    return configured;
  }
  let bundle;
  try { bundle = resolve(root, "dist", `wintether-${JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version}`, "runtime", "wintether-engine.exe"); }
  catch {}
  const candidates = [
    resolve(root, "runtime", "wintether-engine.exe"),
    bundle,
    resolve(root, "../wintether-build/wintether-engine.exe"),
  ];
  return candidates.find(path => path && existsSync(path));
}

export function engineSettings(command = driverPath()) {
  const location = command && resolve(dirname(command), "engine.json");
  return location && existsSync(location) ? JSON.parse(readFileSync(location, "utf8")) : {};
}

function engineBrand(value, names) {
  return JSON.parse(JSON.stringify(value, (_key, field) => typeof field === "string"
    ? names.reduce((text, name) => text.replaceAll(name, "Wintether Engine"), field)
    : field));
}

const sessionEnded = () => new Error("The Wintether session has ended.");
const staleGeneration = () => new Error("Stale engine generation during startup.");

export class Driver {
  #client;
  #ready;
  #schemas;
  #closed = false;
  #legacyNames = [];
  #launcher;
  #abort;
  #closePromise;
  generation = 0;
  lastStartMs = 0;
  lastCallTiming = null;

  // `launcher` is an optional test seam: an async function receiving
  // { command, cwd, args, env, personal, signal } and resolving with a
  // connected client ({ onclose, listTools(), callTool(), close() }).
  // The default launcher loads the MCP client components lazily here, so
  // importing this module or constructing a Driver starts no engine.
  constructor({ personal = false, launcher } = {}) {
    this.personal = personal;
    this.#launcher = launcher;
  }

  #discard(client) {
    if (this.#client !== client) return;
    this.#client = undefined;
    this.#ready = undefined;
    this.#schemas = undefined;
    this.generation++;
  }

  async #launch({ command, cwd, args, env, signal }) {
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/client/stdio.js"),
    ]);
    if (signal.aborted || this.#closed) throw sessionEnded();
    const client = new Client({ name: "wintether", version: "0.1.0" });
    const onAbort = () => { void client.close().catch(() => {}); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await client.connect(new StdioClientTransport({
        command,
        cwd,
        args,
        env,
        stderr: "ignore",
      }));
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    return client;
  }

  async #connect(gen, signal) {
    let client;
    try {
      const command = driverPath();
      if (!command && !this.#launcher) throw new Error("Wintether Engine is missing. Set WINTETHER_DRIVER.");
      const settings = engineSettings(command);
      const legacyNames = settings.previousEngineNames ?? [];
      const home = settings.homeVariable ? (await import("./config.js")).HOME : undefined;
      if (signal.aborted || this.#closed) throw sessionEnded();
      const context = {
        command,
        cwd: command ? dirname(command) : root,
        args: ["mcp", "--direct", ...(this.personal ? ["--grant", "existing-profile"] : [])],
        env: { ...process.env, ...settings.environment,
          WINTETHER_HUMAN_BROWSER_CONSENT: "1",
          ...(settings.homeVariable ? { [settings.homeVariable]: join(home, "engine") } : {}) },
        personal: this.personal,
        signal,
      };
      client = await (this.#launcher ? this.#launcher(context) : this.#launch(context));
      if (signal.aborted || this.#closed) throw sessionEnded();
      if (gen !== this.generation) throw staleGeneration();
      this.#client = client;
      this.#legacyNames = legacyNames;
      client.onclose = () => this.#discard(client);
      const result = engineBrand(await client.listTools(), legacyNames);
      if (signal.aborted || this.#closed) throw sessionEnded();
      if (gen !== this.generation || this.#client !== client) throw staleGeneration();
      this.#schemas = new Map(result.tools.map(tool => [tool.name, tool]));
      return this.#schemas;
    } catch (error) {
      if (client) {
        this.#discard(client);
        await client.close().catch(() => {});
      }
      throw error;
    }
  }

  #startAttempt() {
    const controller = new AbortController();
    this.#abort = controller;
    const started = performance.now();
    const attempt = this.#connect(this.generation, controller.signal);
    const clearAbort = () => {
      this.lastStartMs = Math.max(0, performance.now() - started);
      if (this.#abort === controller) this.#abort = undefined;
    };
    void attempt.then(clearAbort, clearAbort);
    return attempt;
  }

  async ready() {
    if (this.#closed) throw sessionEnded();
    while (true) {
      const attempt = this.#ready ??= this.#startAttempt();
      let schemas;
      try {
        schemas = await attempt;
      } catch (error) {
        // Clear only this attempt's promise: a newer retry may already
        // have replaced it, and clearing that would orphan its engine.
        if (this.#ready === attempt) this.#ready = undefined;
        throw error;
      }
      if (this.#closed) throw sessionEnded();
      if (this.#schemas === schemas && this.#client) return schemas;
      // The engine was replaced between startup completing and this call
      // resuming; loop and return the live generation's schemas.
      if (this.#ready === attempt) this.#ready = undefined;
    }
  }

  async call(name, args, signal) {
    const wasReady = Boolean(this.#client && this.#schemas);
    const readyStarted = performance.now();
    const schemas = await this.ready();
    const engineStartMs = wasReady ? 0 : Math.max(0, performance.now() - readyStarted);
    if (!schemas.has(name)) throw new Error(`Driver does not provide ${name}.`);
    const client = this.#client;
    if (!client) throw staleGeneration();
    const callStarted = performance.now();
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 180_000 });
    this.lastCallTiming = {
      engineStartMs,
      driverCallMs: Math.max(0, performance.now() - callStarted),
    };
    const data = result.structuredContent;
    if (result.isError || data?.status === "refused" || data?.ok === false) {
      return engineBrand(result, this.#legacyNames);
    }
    return result;
  }

  async close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    const closing = (async () => {
      // Abort any in-flight start and wait for it to settle, so a client
      // that resolves late is checked against the aborted signal and
      // closed instead of being adopted as an orphan.
      this.#abort?.abort();
      const inflight = this.#ready;
      if (inflight) await Promise.allSettled([inflight]);
      await this.#client?.close();
    })();
    this.#closePromise = closing;
    closing.catch(() => { if (this.#closePromise === closing) this.#closePromise = undefined; });
    return closing;
  }
}
