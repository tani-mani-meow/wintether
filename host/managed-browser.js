
import { mkdtemp, mkdir, rm, open, realpath, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, extname, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import { HOME } from "./config.js";
import { blockedReason, resolveFiles } from "./files.js";
import { browserPreferences, checkAddress, sitePolicy } from "./browser-policy.js";
import { decideAction } from "./approval.js";
import { readFrame } from "./browser-observe.js";
import { ingest } from "./sites.js";
import { secretName, useSecret } from "./browser-secrets.js";

// Actions that change page content; a read-only session may still navigate,
// scroll and read. Mirrors the write gate in #perform, plus script actions.
const sessionWriteActions = new Set(["click", "double_click", "check", "type", "select", "key", "drag",
  "pointer", "fill", "fill_form",
  "upload", "download", "file_picker", "browser_evaluate", "browser_style", "browser_secret_fill",
  "browser_install_userscript", "browser_remove_userscript"]);
const optionsSchema = z.object({
  engine: z.literal("managed").default("managed"),
  mode: z.enum(["temporary", "dedicated"]),
  browser: z.enum(["chrome", "msedge", "opera"]).default("chrome"),
  profile: z.string().regex(/^[a-z0-9-]{1,48}$/i).default("default"),
  headless: z.boolean().default(false),
  read_only: z.boolean().default(false),
  advanced: z.boolean().default(false),
});
const id = z.string().min(1).max(4096);
const numeric = z.number().finite();
const max = (size, fallback) => z.number().int().min(1).max(size).default(fallback);
const ref = { ref: id };
const noArgs = z.object({}).strict();
// One form field for the multi-field fill action: a snapshot ref, or a field
// name (the `name` attribute, element id or label text), plus the value to
// set. Boolean values are for checkboxes/radios; anything else is text.
const fillField = z.object({
  ref: id.optional(),
  name: id.optional(),
  value: z.union([z.string().max(65536), z.boolean()]),
}).refine(field => field.ref !== undefined || field.name !== undefined, "Pass a ref or a name for each field.");
const fillForm = z.object({ fields: z.array(fillField).min(1).max(50) });
const actions = {
  navigate: z.object({ url: id }),
  click: z.object(ref),
  double_click: z.object(ref),
  check: z.object({ ...ref, checked: z.boolean() }),
  type: z.object({ ...ref, text: z.string().max(65536), replace: z.boolean().default(true) }),
  select: z.object({ ...ref, value: z.string().optional(), label: id.optional() })
    .refine(data => (data.value === undefined) !== (data.label === undefined), "Pass a value or a label."),
  key: z.object({ key: id, ref: id.optional() }),
  pointer: z.object({
    x: z.number().finite().min(0).max(10000),
    y: z.number().finite().min(0).max(10000),
    button: z.enum(["left", "right", "middle"]).default("left"),
    click_count: z.number().int().min(1).max(3).default(1),
  }),
  fill: fillForm,
  fill_form: fillForm,
  hover: z.object(ref),
  drag: z.object({ ...ref, destination_ref: id }),
  scroll: z.object({ x: numeric.default(0), y: numeric.default(400) }),
  upload: z.object({ ...ref, files: z.array(id).min(1).max(20) }),
  file_picker: z.object({ ...ref, files: z.array(id).min(1).max(20) }),
  download: z.object(ref),
  dialog: z.object({ choice: z.enum(["inspect", "accept", "dismiss"]).default("inspect"), text: z.string().max(8192).optional() }),
  back: noArgs,
  forward: noArgs,
  reload: noArgs,
};
const capabilities = {
  browser_tabs: noArgs,
  browser_console: z.object({ limit: max(100, 30), clear: z.boolean().default(false) }),
  browser_network: z.object({ limit: max(100, 30), clear: z.boolean().default(false) }),
  browser_response: z.object({ id: z.number().int().positive() }),
  browser_cookies: z.object({ include_values: z.boolean().default(false) }),
  browser_storage: z.object({ area: z.enum(["local", "session"]).default("local"), key: z.string().max(512).optional() }),
  browser_evaluate: z.object({ expression: z.string().min(1).max(16384) }),
  browser_pdf: noArgs,
  browser_text: z.object({
    ref: id.optional(),
    offset: z.number().int().nonnegative().max(1_000_000).default(0),
    limit: z.number().int().min(1).max(8_000).default(2_000),
  }),
  browser_downloads: z.object({ limit: max(100, 20) }),
  browser_wait_download: z.object({
    after: z.number().int().nonnegative().default(0),
    id: z.number().int().positive().optional(),
    timeout_ms: z.number().int().min(1).max(60_000).default(10_000),
  }),
  browser_install_userscript: z.object({ script: z.string().min(1).max(65536) }),
  browser_remove_userscript: z.object({ identifier: id.optional() }),
  browser_tables: z.object({ limit: max(21, 5), rows: max(200, 30) }),
  browser_media: noArgs,
  browser_video_frame: z.object({ index: z.number().int().min(0).max(99).default(0) }),
  browser_save_media: z.object({ url: id }),
  browser_new_tab: z.object({ url: id.optional() }),
  browser_close_tab: noArgs,
  browser_emulate: z.object({
    width: z.number().int().min(240).max(3840),
    height: z.number().int().min(240).max(3840),
    mobile: z.boolean().default(false),
    scale: z.number().min(1).max(3).default(1),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    offline: z.boolean().optional(),
    latency_ms: z.number().int().min(0).max(10000).optional(),
    download_kbps: z.number().int().min(1).max(1000000).optional(),
    upload_kbps: z.number().int().min(1).max(1000000).optional(),
  }).refine(data => (data.latitude === undefined) === (data.longitude === undefined), "Pass both location coordinates."),
  browser_emulate_reset: noArgs,
  browser_style: z.object({ css: z.string().max(32768) }),
  browser_style_clear: noArgs,
  browser_record_start: noArgs,
  browser_record_pause: noArgs,
  browser_record_resume: noArgs,
  browser_record_stop: noArgs,
  browser_record_status: noArgs,
  browser_secret_fill: z.object({ ...ref, name: secretName }),
  browser_handoff: z.object({ message: z.string().max(400).optional() }),
};
const operations = { ...actions, ...capabilities };

export const managedSchemas = Object.fromEntries(Object.entries(operations)
  .map(([name, schema]) => [name, z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })]));
export const managedActions = Object.keys(actions);
export const managedCapabilities = Object.keys(capabilities);
export const managedSessionSchema = z.toJSONSchema(optionsSchema, { io: "input" });

function append(list, item) {
  list.push(item);
  if (list.length > 100) list.shift();
}

function publicUrl(address) {
  try {
    const url = new URL(address);
    url.username = url.password = url.search = url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

async function saveAsset(contents, suggested, sizeLimit = 32 * 1024 * 1024) {
  if (contents.length > sizeLimit) throw new Error("The artifact exceeds the size limit.");
  const dir = join(HOME, "artifacts");
  await mkdir(dir, { recursive: true });
  const suffix = extname(suggested).slice(0, 12).replace(/[^.a-z0-9]/gi, "");
  const path = join(dir, randomUUID() + suffix);
  const file = await open(path, "wx");
  try {
    try { await file.writeFile(contents); } finally { await file.close(); }
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
  return { path, bytes: contents.length };
}

function downloadView(entry) {
  return { id: entry.id, status: entry.status, state: entry.status, at: entry.at,
    ...(entry.filename ? { filename: entry.filename } : {}),
    ...(entry.url ? { url: entry.url } : {}),
    ...(entry.asset ?? {}), ...(entry.saveError ? { save_error: entry.saveError } : {}) };
}

function waitForDownload(state, page, origin, { after, id: downloadId, timeout_ms }, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = (error, entry) => {
      clearTimeout(timeout);
      state.downloadEvents.off("change", check);
      signal?.removeEventListener("abort", cancelled);
      if (error) reject(error);
      else resolve(downloadView(entry));
    };
    const cancelled = () => done(signal.reason ?? new Error("Download wait cancelled."));
    const check = () => {
      if (state.downloadsClosed || new URL(page.url()).origin !== origin) {
        return done(new Error("The tab closed or changed site."));
      }
      const entry = state.downloads.find(item => item.origin === origin &&
        (downloadId !== undefined ? item.id === downloadId : item.id > after) && item.status !== "pending");
      if (entry) done(null, entry);
    };
    const timeout = setTimeout(() => done(new Error("No download completed before the timeout.")), timeout_ms);
    signal?.addEventListener("abort", cancelled, { once: true });
    state.downloadEvents.on("change", check);
    check();
  });
}

async function uploadFile(input) {
  const path = await realpath(input);
  if (!isAbsolute(path) || blockedReason(path)) {
    throw new Error("One of the resolved paths is protected.");
  }
  return { path, identity: await fileIdentity(path) };
}

async function fileIdentity(path) {
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) throw new Error("Choose regular files to upload.");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function safeUpload(inputs) {
  const files = await resolveFiles(inputs);
  return Promise.all(files.map(file => uploadFile(file.path)));
}

function bounded(value) {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return null;
  return serialized.length <= 16000 ? value : { truncated: true, preview: serialized.slice(0, 16000) };
}

export class ManagedBrowser {
  #context;
  #temporary;
  #pageIds = new WeakMap();
  #pages = new Map();
  #states = new WeakMap();
  #closing;
  #approve;
  #userscripts = new Map();
  #userscriptSeq = 0;

  constructor(options) {
    this.options = options;
  }

  static async launch(input, approve) {
    const options = optionsSchema.parse(input);
    const engine = new ManagedBrowser(options);
    engine.#approve = approve;
    await engine.#start();
    return engine;
  }

  async #start() {
    const { chromium } = await import("playwright-core");
    const root = join(HOME, "browser-profiles");
    await mkdir(root, { recursive: true });
    const { mode, browser, profile, headless, read_only } = this.options;
    const folder = mode === "temporary"
      ? this.#temporary = await mkdtemp(join(root, "temporary-"))
      : join(root, browser + "-" + profile.toLowerCase());
    try {
      const launch = browser === "opera" ? {
        executablePath: [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs", "Opera", "opera.exe"),
          process.env.ProgramFiles && join(process.env.ProgramFiles, "Opera", "opera.exe")]
          .find(file => file && existsSync(file)),
      } : { channel: browser };
      if (browser === "opera" && !launch.executablePath) throw new Error("Installed Opera Stable was not found.");
      let context;
      try {
        context = await chromium.launchPersistentContext(folder, {
          ...launch, headless, acceptDownloads: !read_only,
          serviceWorkers: "block", chromiumSandbox: true, viewport: { width: 1280, height: 800 },
          timeout: 15000,
        });
      } catch (error) {
        if (/has been closed|already in use|SingletonLock/i.test(String(error?.message ?? ""))) {
          throw new Error(`Browser profile may be locked by another session or browser process: ${folder}. Close the other Wintether session using this profile, then retry.`);
        }
        throw error;
      }
      this.#context = context;
      context.setDefaultTimeout(5000);
      context.setDefaultNavigationTimeout(15000);
      await context.route("**/*", async route => {
        try {
          const request = route.request();
          checkAddress(request.url());
          let document;
          try { document = request.frame().url(); } catch {}
          const sourceReadOnly = document && this.#allowed(document) && sitePolicy(document).action === "read-only";
          if ((read_only || sourceReadOnly || sitePolicy(request.url()).action === "read-only") &&
            !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
            await route.abort("blockedbyclient");
            return;
          }
        } catch {
          await route.abort("blockedbyclient");
          return;
        }
        await route.continue();
      });
      await context.routeWebSocket("**/*", socket => {
        try {
          checkAddress(socket.url(), { socket: true });
          const hasRestrictedSite = [...this.#pages.values()].some(page =>
            this.#allowed(page.url()) && sitePolicy(page.url()).action === "read-only");
          if (!read_only && !hasRestrictedSite) return void socket.connectToServer();
        } catch { /* The owner blocked this origin. */ }
        return void socket.close();
      });
      await context.exposeBinding("__wintetherRecord", ({ page, frame }, event) => {
        const state = this.#states.get(page);
        if (!state?.recording || state.recording.paused || !this.#allowed(frame.url()) || state.recording.events >= 2000) return;
        const address = new URL(frame.url());
        if (address.origin !== state.recording.origin || !["click", "input"].includes(event?.kind)) return;
        this.#record(state, address.href, event.kind, {
          target: { name: String(event.name ?? "").slice(0, 120), role: String(event.role ?? "").slice(0, 32) },
          ...(event.kind === "input" && event.ordinary === true && sitePolicy(address.href).recordText === true &&
            typeof event.value === "string" && !/\d[\s\d-]{3,}|[a-z0-9_+/=-]{24,}/i.test(event.value) ?
            { value: event.value.slice(0, 400) } : {}),
        });
      });
      await context.addInitScript(() => {
        for (const kind of ["click", "input"]) {
          document.addEventListener(kind === "input" ? "change" : "click", event => {
            if (!event.isTrusted) return;
            const node = event.target?.closest?.("button,a,input,select,textarea,[role]");
            if (!node) return;
            const role = node.getAttribute("role") || node.localName;
            const name = node.getAttribute("aria-label") || node.labels?.[0]?.innerText ||
              (kind === "click" && !node.matches("input,select,textarea") ? node.innerText : "");
            const description = [name, node.name, node.id, node.placeholder, node.autocomplete, node.inputMode, location.pathname].join(" ");
            const ordinary = kind === "input" && node.autocomplete === "off" &&
              (node.matches("textarea") || node.matches("input[type=text]")) &&
              !/pass|secret|auth|token|key|login|user|otp|pin|card|credit|debit|cvv|cvc|billing|payment|security|routing|bank|ssn|email|phone|code/i.test(description) &&
              !/\d[\s\d-]{3,}|[a-z0-9_+/=-]{24,}/i.test(node.value);
            void globalThis.__wintetherRecord({ kind, role, name: String(name || "").slice(0, 120),
              ...(ordinary ? { ordinary: true, value: node.value } : {}) }).catch(() => {});
          }, true);
        }
      });
      context.on("page", page => this.#attach(page));
      for (const page of context.pages()) this.#attach(page);
      if (!context.pages().length) await context.newPage();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  #attach(page) {
    if (this.#pageIds.has(page)) return;
    const pageId = randomUUID();
    const state = { refs: new Map(), frames: [], generation: 0, console: [], network: [], responseId: 0, dialog: null, style: null };
    state.downloads = [];
    state.downloadId = 0;
    state.downloadEvents = new EventEmitter();
    this.#pageIds.set(page, pageId);
    this.#pages.set(pageId, page);
    this.#states.set(page, state);
    page.on("close", () => {
      state.downloadsClosed = true;
      state.downloadEvents.emit("change");
      this.#pages.delete(pageId);
      void this.#invalidate(state);
    });
    page.on("download", event => {
      const origin = new URL(page.url()).origin;
      let filename;
      try { filename = event.suggestedFilename(); } catch { /* The journal still records the download. */ }
      const entry = { id: ++state.downloadId, origin, at: Date.now(), status: "pending", event,
        filename, url: publicUrl(event.url()) };
      append(state.downloads, entry);
      if (!this.#allowed(page.url()) || !this.#allowed(event.url()) || this.options.read_only ||
        sitePolicy(page.url()).action === "read-only") {
        entry.status = "blocked";
        void event.cancel().catch(() => {});
        state.downloadEvents.emit("change");
        return;
      }
      void event.failure().then(error => {
        entry.status = error === "canceled" ? "cancelled" : error ? "failed" : "completed";
      }, () => { entry.status = "failed"; }).finally(() => state.downloadEvents.emit("change"));
    });
    page.on("framenavigated", frame => {
      void this.#invalidate(state);
      if (frame === page.mainFrame()) {
        state.downloadEvents.emit("change");
        state.style = null;
        if (state.recording) {
          if (this.#allowed(page.url()) && new URL(page.url()).origin === state.recording.origin) this.#record(state, page.url(), "page");
          else state.recording = null;
        }
        if (!state.recording && !this.options.read_only && this.#allowed(page.url())) {
          const policy = sitePolicy(page.url());
          const origin = new URL(page.url()).origin;
          if (policy.autoRecord === true && policy.action !== "read-only" && origin !== state.suppressAutoRecord) {
            this.#startRecording(state, page.url());
          }
        }
      }
    });
    page.on("dialog", dialog => {
      if (this.options.read_only || !this.#allowed(page.url())) void dialog.dismiss().catch(() => {});
      else state.dialog = dialog;
    });
    page.on("console", item => {
      if (this.#allowed(page.url())) append(state.console, { type: item.type(), text: item.text().slice(0, 1000) });
    });
    page.on("pageerror", error => {
      if (this.#allowed(page.url())) append(state.console, { type: "error", text: error.message.slice(0, 1000) });
    });
    page.on("response", response => {
      if (!this.#allowed(response.url())) return;
      append(state.network, { response, id: ++state.responseId, url: publicUrl(response.url()),
        status: response.status(), method: response.request().method(), resource: response.request().resourceType() });
    });
  }

  #record(state, address, kind, data = {}) {
    if (!state.recording || state.recording.paused || state.recording.events >= 2000 ||
      existsSync(join(HOME, "pause")) || existsSync(join(HOME, "stop")) ||
      sitePolicy(address).action === "read-only") return;
    ingest("wintether", [{ session: state.recording.id, t: Date.now(), url: publicUrl(address), kind, ...data }]);
    state.recording.events++;
  }

  #startRecording(state, address) {
    const origin = new URL(address).origin;
    if (origin === "null") throw new Error("Open a web page before recording.");
    state.recording ??= { id: randomUUID(), origin, events: 0, startedAt: Date.now() };
    if (!state.recording.events) this.#record(state, address, "page");
    return state.recording;
  }

  #allowed(address) {
    try { return Boolean(checkAddress(address)); } catch { return false; }
  }

  #page(id) {
    const page = this.#pages.get(id);
    if (!page || page.isClosed()) throw new Error("Browser tab closed. Use find to refresh tabs.");
    checkAddress(page.url());
    return page;
  }

  async tabs() {
    return Promise.all([...this.#pages].filter(([, page]) => !page.isClosed() && this.#allowed(page.url()))
      .map(async ([id, page]) => ({ page: id, url: page.url(), title: await page.title().catch(() => ""),
        recording: this.#states.get(page).recording ?? null })));
  }

  tabInfo(id) {
    const page = this.#pages.get(id);
    if (!page || page.isClosed() || !this.#allowed(page.url())) return null;
    const recording = this.#states.get(page).recording;
    const last = this.#states.get(page).lastRecording;
    const origin = new URL(page.url()).origin;
    return { origin, browser: this.options.browser, mode: this.options.mode,
      access: this.options.read_only ? "read-only" : "allow", recording: recording ?? null,
      lastRecording: last?.origin === origin ? { id: last.id, events: last.events } : null };
  }

  async #invalidate(state) {
    state.generation++;
    state.refs.clear();
    state.observed = undefined;
    const stale = state.frames.splice(0);
    await Promise.allSettled(stale.map(frame => frame.dispose()));
  }

  async snapshot(id, { query, limit = 32, full = false } = {}, signal) {
    const page = this.#page(id);
    const state = this.#states.get(page);
    const previous = state.generation;
    const generation = previous + 1;
    const observed = [];
    const refs = [];
    const lines = [];
    const frames = page.frames().filter(frame => this.#allowed(frame.url()));
    let complete = frames.length <= 8;
    try {
      for (const frame of frames.slice(0, 8)) {
        signal?.throwIfAborted();
        const remaining = limit - lines.length;
        if (!remaining) { complete = false; break; }
        const handle = await readFrame(frame, { query, limit: remaining });
        const record = { handle, frame };
        observed.push(record);
        const result = await handle.evaluate(value => ({ rows: value.rows, complete: value.complete }));
        record.rows = result.rows;
        complete &&= result.complete;
        lines.push(...result.rows.map(row => row.name));
      }
      let unchanged = !full && !query && state.lastSnapshot?.page.url === page.url() && state.observed?.length === observed.length &&
        state.complete === complete && state.generation === previous;
      for (let index = 0; unchanged && index < observed.length; index++) {
        const before = state.observed[index], after = observed[index];
        unchanged = before.frame === after.frame && JSON.stringify(before.rows) === JSON.stringify(after.rows) &&
          await before.handle.evaluate((old, next) => old.elements.every((element, i) => element === next.elements[i]), after.handle);
      }
      if (state.generation !== previous) throw new Error("Page changed during observation. Observe it again.");
      if (unchanged) {
        return { unchanged: true, ...state.lastSnapshot };
      }
      const title = await page.title();
      checkAddress(page.url());
      if (state.generation !== previous) throw new Error("Page changed during observation. Observe it again.");
      await this.#invalidate(state);
      if (state.generation !== generation) throw new Error("Page changed during observation. Observe it again.");
      lines.length = 0;
      for (const { handle, frame, rows } of observed) {
        for (const [index, row] of rows.entries()) {
          const label = row.name ? ` ${JSON.stringify(row.name)}` : "";
          const flags = row.disabled ? " (disabled)" : row.checked ? " (checked)" : "";
          let pointer = "";
          if (row.actionable) {
            const reference = `m${generation}:${refs.length + 1}`;
            state.refs.set(reference, { frameHandle: handle, frame, index });
            refs.push({ ref: reference, role: row.role, name: row.name });
            pointer = reference + " ";
          }
          lines.push(pointer + row.role + label + flags);
        }
      }
      state.frames = observed.map(item => item.handle);
      state.observed = query ? undefined : observed;
      state.complete = complete;
      return state.lastSnapshot = { page: { title, url: page.url() }, outline: lines.join("\n"), refs,
        snapshot: { id: `m${generation}`, complete } };
    } finally {
      await Promise.allSettled(observed.filter(item => !state.frames.includes(item.handle)).map(item => item.handle.dispose()));
    }
  }

  async #withElement(state, ref, callback) {
    const row = state.refs.get(ref);
    if (!row) throw new Error("Browser ref is stale. Use the current observation.");
    checkAddress(row.frame.url());
    const collection = await row.frameHandle.getProperty("elements");
    const handle = await collection.getProperty(String(row.index));
    try {
      const element = handle.asElement();
      if (!element || !await element.evaluate(node => node.isConnected)) {
        throw new Error("Browser ref is stale. Use the current observation.");
      }
      return await callback(element);
    } finally {
      await Promise.allSettled([handle.dispose(), collection.dispose()]);
    }
  }

  // Compatible with older callers: wait(pageId, "text", timeoutMs, signal)
  // waits for visible text. The object form waits on whichever target is
  // given: { text } visible text, { ref } a snapshot element, and
  // { gone: true } either of those becoming hidden or absent.
  async wait(id, target, timeout, signal) {
    const page = this.#page(id);
    let text, ref, gone = false, timeoutMs = 5000, activeSignal = signal;
    if (target && typeof target === "object") {
      ({ text, ref, gone = false, timeout_ms: timeoutMs = 5000 } = target);
      if (timeout && typeof timeout.throwIfAborted === "function") activeSignal = timeout;
    } else {
      text = target;
      if (typeof timeout === "number") timeoutMs = timeout;
    }
    if (!text && !ref) throw new Error("Pass text or a ref to wait for.");
    try {
      if (ref) {
        const pageState = this.#states.get(page);
        await this.#withElement(pageState, ref, element =>
          element.waitForElementState(gone ? "hidden" : "visible", { timeout: timeoutMs }));
      } else {
        await page.getByText(text, { exact: false }).first()
          .waitFor({ state: gone ? "hidden" : "visible", timeout: timeoutMs });
      }
    } catch (error) {
      // A ref whose element is already gone satisfies a `gone` wait.
      if (!(gone && ref && /ref is stale/.test(error.message))) throw error;
    }
    activeSignal?.throwIfAborted();
    checkAddress(page.url());
  }

  async capture(id, dimension) {
    const page = this.#page(id);
    const client = await this.#context.newCDPSession(page);
    try {
      const { cssVisualViewport } = await client.send("Page.getLayoutMetrics");
      const { clientWidth, clientHeight, pageX, pageY } = cssVisualViewport;
      const scale = Math.min(1, dimension / Math.max(clientWidth, clientHeight));
      const shot = await client.send("Page.captureScreenshot", {
        format: "jpeg", quality: 72, clip: { x: pageX, y: pageY, width: clientWidth, height: clientHeight, scale },
      });
      return { type: "image", mimeType: "image/jpeg", data: shot.data };
    } finally {
      await client.detach().catch(() => {});
    }
  }

  #requireWrite() {
    if (this.options.read_only) throw new Error("This browser session is read-only.");
  }

  #requireScripts() {
    this.#requireWrite();
    if (!this.options.advanced || !browserPreferences().allowBrowserScripts) {
      throw new Error("Enable advanced page access in Wintether settings and start a managed session with advanced: true.");
    }
  }

  async run(id, name, input, signal) {
    if (!Object.hasOwn(operations, name)) throw new Error("Unknown managed browser capability.");
    const args = operations[name].parse(input);
    const page = this.#page(id);
    const state = this.#states.get(page);
    signal?.throwIfAborted();
    const address = page.url();
    const policy = sitePolicy(address).action;
    const info = { inspect: args.choice === "inspect", sensitive: args.include_values === true ||
      name === "browser_storage" && args.key !== undefined || name === "browser_response" ||
      name === "browser_secret_fill" };
    if (this.options.read_only && sessionWriteActions.has(name)) {
      throw new Error("This browser session is read-only.");
    }
    if (["click", "double_click"].includes(name) && args.ref) {
      try {
        Object.assign(info, await this.#withElement(state, args.ref, element => element.evaluate(node => ({
          label: node.getAttribute("aria-label") || node.innerText || node.value || node.title || "",
          submits: Boolean(node.form && ["submit", "image"].includes(node.type)),
        }))));
      } catch { /* An unresolvable ref is disposed of by the action itself. */ }
    }
    // Managed downloads land in Wintether's own download directory, so they
    // are routine; downloads to a user-chosen folder ask as transfers.
    const managedDownload = name === "download";
    const decision = decideAction({
      action: name, ...info,
      unclassified: ["click", "double_click"].includes(name) && !info.label && !info.submits,
      scoped: policy ? { mode: policy, kind: "site rule" } : null,
    });
    if (managedDownload && decision.reason === "Approve for me") decision.decision = "allow";
    if (decision.decision === "deny") {
      throw new Error(decision.reason.startsWith("Read only") ? "This site is read-only." : decision.reason);
    }
    if (decision.decision === "ask" && name !== "upload" && name !== "file_picker" &&
      !await this.#approve?.("Allow this browser action?",
        `${new URL(address).origin} · ${name.replaceAll("_", " ")}${info.label ? " · " + info.label.slice(0, 120) : ""}`, signal)) {
      throw new Error("Browser action approval was denied or unavailable.");
    }
    signal?.throwIfAborted();
    if (page.url() !== address || sitePolicy(address, true).action !== policy) throw new Error("The page or its policy changed. Observe it again.");
    if (state.dialog && name !== "dialog") throw new Error("A browser dialog is open. Use the dialog action first.");
    if (name === "dialog" || !Object.hasOwn(actions, name)) return this.#perform(page, state, name, args, signal);
    let onDialog;
    const prompt = new Promise(resolve => {
      onDialog = dialog => resolve({ dialog: { type: dialog.type(), message: dialog.message() } });
      page.once("dialog", onDialog);
    });
    try {
      return await Promise.race([this.#perform(page, state, name, args, signal), prompt]);
    } finally {
      page.off("dialog", onDialog);
    }
  }

  runScript(id, script, signal) {
    const page = this.#page(id);
    if (new URL(page.url()).origin !== script.origin) throw new Error("This saved item belongs to another origin.");
    return script.kind === "css" ? this.run(id, "browser_style", { css: script.code }, signal)
      : this.run(id, "browser_evaluate", { expression: script.code }, signal);
  }

  async #authorizeUpload(page, state, inputs, signal) {
    const address = page.url();
    const generation = state.generation;
    const policy = sitePolicy(address).action;
    const approved = await safeUpload(inputs);
    const origin = new URL(address).origin;
    const unrecognized = approved.some(({ path, identity }) => !state.downloads.some(entry =>
      entry.origin === origin && entry.asset?.path.toLowerCase() === path.toLowerCase() &&
      entry.assetIdentity === identity));
    // Uploads ask in Ask/Approve-for-me modes unless every file was already
    // downloaded from this origin in this session; a site rule that asks
    // every time wins in all modes, and Full access skips the prompt.
    const uploadDecision = decideAction({ action: "upload",
      scoped: policy ? { mode: policy, kind: "site rule" } : null });
    const mustAsk = uploadDecision.decision === "ask" && (unrecognized || policy === "every-action" ||
      policy === "risky" || uploadDecision.reason !== "Approve for me");
    if (mustAsk &&
      !await this.#approve?.("Allow these browser uploads?",
        `${new URL(address).origin}\n${approved.map(file => file.path).join("\n")}`, signal)) {
      throw new Error("Upload approval was denied or unavailable.");
    }
    return async () => {
      signal?.throwIfAborted();
      if (page.url() !== address || state.generation !== generation || sitePolicy(address, true).action !== policy) {
        throw new Error("The tab or its permissions changed during upload.");
      }
      const current = await Promise.all(approved.map(file => uploadFile(file.path)));
      if (current.some((file, index) => file.path !== approved[index].path || file.identity !== approved[index].identity)) {
        throw new Error("An approved upload file changed.");
      }
      signal?.throwIfAborted();
      if (page.url() !== address || state.generation !== generation || sitePolicy(address, true).action !== policy) {
        throw new Error("The tab or its permissions changed during upload.");
      }
      return current.map(file => file.path);
    };
  }

  // Copy a completed Playwright download into Wintether's artifact store and
  // remember it on the journal entry. Shared by the explicit download action
  // and by browser_wait_download, so a plain click that starts a download
  // can be captured after the fact from the per-page journal.
  async #materializeDownload(page, state, entry, signal) {
    if (entry.asset) return entry.asset;
    const event = entry.event;
    checkAddress(event.url());
    if (entry.status === "blocked") throw new Error("The browser blocked the download.");
    const location = await event.path();
    if (!location) throw new Error("The download is not available to save.");
    signal?.throwIfAborted();
    if (new URL(checkAddress(page.url())).origin !== entry.origin ||
      sitePolicy(page.url()).action === "read-only") {
      throw new Error("The site or its permissions changed during the download.");
    }
    if ((await stat(location)).size > 32 * 1024 * 1024) throw new Error("The download exceeds the size limit.");
    const data = await open(location, "r");
    try {
      const contents = await data.readFile();
      signal?.throwIfAborted();
      entry.asset = await saveAsset(contents, event.suggestedFilename?.() || entry.filename || "download");
      entry.assetIdentity = await fileIdentity(entry.asset.path);
    } finally { await data.close(); }
    await event.delete().catch(() => {});
    return entry.asset;
  }

  // Fill one field addressed by name (attribute, id or label) instead of by
  // snapshot ref. Returns the verified final value (boolean for a checkbox).
  async #fillByName(page, field) {
    const readValue = node => typeof node.checked === "boolean" &&
      (node.type === "checkbox" || node.type === "radio") ? node.checked : (node.value ?? null);
    const candidates = [page.locator(`[name=${JSON.stringify(field.name)}]`)];
    if (/^[A-Za-z_][\w-]*$/.test(field.name)) candidates.push(page.locator(`#${field.name}`));
    candidates.push(page.getByLabel(field.name, { exact: false }));
    let lastError;
    for (const candidate of candidates) {
      const locator = candidate.first();
      try {
        if (!await locator.count()) continue;
        const info = await locator.evaluate(node => ({ tag: node.localName, type: node.type ?? "" }));
        if (info.tag === "select") await locator.selectOption({ value: String(field.value) });
        else if (info.type === "checkbox" || info.type === "radio") await locator.setChecked(Boolean(field.value));
        else await locator.fill(String(field.value));
        return await locator.evaluate(readValue);
      } catch (error) { lastError = error; }
    }
    throw lastError ?? new Error(`No field named ${JSON.stringify(field.name)} on this page.`);
  }

  async #perform(page, state, name, args, signal) {
    const withElement = (reference, callback) => this.#withElement(state, reference, callback);
    const navigate = url => page.goto(checkAddress(url), { waitUntil: "domcontentloaded" }).then(() => checkAddress(page.url()));
    if (["click", "double_click", "check", "type", "select", "key", "drag", "pointer", "fill", "fill_form", "upload", "download", "file_picker"].includes(name)) this.#requireWrite();
    switch (name) {
      case "navigate": return { url: await navigate(args.url) };
      case "back": await page.goBack({ waitUntil: "domcontentloaded" }); break;
      case "forward": await page.goForward({ waitUntil: "domcontentloaded" }); break;
      case "reload": await page.reload({ waitUntil: "domcontentloaded" }); break;
      case "click": await withElement(args.ref, element => element.click()); break;
      case "double_click": await withElement(args.ref, element => element.dblclick()); break;
      case "browser_text": {
        const address = page.url();
        const generation = state.generation;
        const excerpt = (node, { offset, limit }) => {
          const value = node.innerText ?? "";
          const text = value.slice(offset, offset + limit);
          return { text, next: value.length > offset + text.length ? offset + text.length : null };
        };
        const range = { offset: args.offset, limit: args.limit };
        const result = args.ref ? await withElement(args.ref, element => element.evaluate(excerpt, range)) :
          await page.locator("body").evaluate(excerpt, range);
        signal?.throwIfAborted();
        if (page.url() !== address || state.generation !== generation) throw new Error("The page changed. Read it again.");
        checkAddress(address);
        return result;
      }
      case "check": await withElement(args.ref, element => element.setChecked(args.checked)); break;
      case "type":
        await withElement(args.ref, element => args.replace ? element.fill(args.text) : element.type(args.text)); break;
      case "select":
        await withElement(args.ref, element => element.selectOption(args.value === undefined ? { label: args.label } : { value: args.value })); break;
      case "key":
        if (args.ref) await withElement(args.ref, element => element.press(args.key));
        else await page.keyboard.press(args.key);
        break;
      case "pointer": await page.mouse.click(args.x, args.y, { button: args.button, count: args.click_count }); break;
      case "fill": case "fill_form": {
        // Fill every field, verifying each final value; a bad field is
        // reported in the result instead of aborting the remaining fields.
        const results = [];
        for (const field of args.fields) {
          const base = { ...(field.ref ? { ref: field.ref } : {}), ...(field.name ? { name: field.name } : {}) };
          try {
            signal?.throwIfAborted();
            let value;
            if (field.ref) {
              value = await withElement(field.ref, async element => {
                const info = await element.evaluate(node => ({ tag: node.localName, type: node.type ?? "" }));
                if (info.tag === "select") await element.selectOption({ value: String(field.value) });
                else if (info.type === "checkbox" || info.type === "radio") await element.setChecked(Boolean(field.value));
                else await element.fill(String(field.value));
                return await element.evaluate(node => typeof node.checked === "boolean" &&
                  (node.type === "checkbox" || node.type === "radio") ? node.checked : (node.value ?? null));
              });
            } else {
              value = await this.#fillByName(page, field);
            }
            const ok = typeof value === "boolean" ? value === Boolean(field.value) :
              String(value ?? "") === String(field.value);
            results.push({ ...base, ok, value,
              ...(ok ? {} : { error: `Expected ${JSON.stringify(field.value)}, found ${JSON.stringify(value)}.` }) });
          } catch (error) {
            results.push({ ...base, ok: false, error: error.message.slice(0, 300) });
          }
        }
        const failed = results.filter(result => !result.ok).length;
        return { fields: results, filled: results.length - failed, failed, ok: failed === 0 };
      }
      case "hover": await withElement(args.ref, element => element.hover()); break;
      case "drag":
        await withElement(args.ref, source => withElement(args.destination_ref, async destination => {
          await source.hover();
          await page.mouse.down();
          try { await destination.hover(); await destination.hover(); } finally { await page.mouse.up(); }
        }));
        break;
      case "scroll": await page.mouse.wheel(args.x, args.y); break;
      case "upload": {
        const verify = await this.#authorizeUpload(page, state, args.files, signal);
        await withElement(args.ref, async element => element.setInputFiles(await verify()));
        break;
      }
      case "file_picker": {
        const verify = await this.#authorizeUpload(page, state, args.files, signal);
        await verify();
        const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 5000 }),
          withElement(args.ref, element => element.click())]);
        await chooser.setFiles(await verify());
        break;
      }
      case "download": {
        const [event] = await Promise.all([page.waitForEvent("download", { timeout: 10000 }),
          withElement(args.ref, element => element.click())]);
        const entry = state.downloads.find(item => item.event === event);
        try {
          checkAddress(event.url());
          if (!entry || entry.status === "blocked") throw new Error("The browser blocked the download.");
          const asset = await this.#materializeDownload(page, state, entry, signal);
          return { id: entry.id, ...asset };
        } finally { await event.delete().catch(() => {}); }
      }
      case "browser_downloads": {
        const origin = new URL(page.url()).origin;
        return state.downloads.filter(item => item.origin === origin).slice(-args.limit).map(downloadView);
      }
      case "browser_wait_download": {
        const origin = new URL(page.url()).origin;
        const result = await waitForDownload(state, page, origin, args, signal);
        if (new URL(checkAddress(page.url())).origin !== origin) throw new Error("The tab changed site.");
        // A download started by a plain click is only journaled; capture it
        // into the artifact store now that it has completed.
        const entry = state.downloads.find(item => item.id === result.id);
        if (entry?.status === "completed" && !entry.asset && !entry.saveError) {
          try { await this.#materializeDownload(page, state, entry, signal); }
          catch (error) { entry.saveError = error.message.slice(0, 300); }
        }
        return entry ? downloadView(entry) : result;
      }
      case "dialog": {
        const dialog = state.dialog;
        if (!dialog) return { open: false };
        if (args.choice === "inspect") return { open: true, type: dialog.type(), message: dialog.message() };
        this.#requireWrite();
        if (args.choice === "accept") await dialog.accept(args.text);
        else await dialog.dismiss();
        state.dialog = null;
        break;
      }
      case "browser_tabs": return this.tabs();
      case "browser_new_tab": {
        const address = args.url && checkAddress(args.url);
        const tab = await this.#context.newPage();
        try {
          if (address) await tab.goto(address, { waitUntil: "domcontentloaded" });
          checkAddress(tab.url());
          return { page: this.#pageIds.get(tab), title: await tab.title(), url: tab.url() };
        } catch (error) { await tab.close(); throw error; }
      }
      case "browser_close_tab": await page.close(); return "Done";
      case "browser_console": case "browser_network": {
        const list = name === "browser_console" ? state.console : state.network;
        const entries = name === "browser_network" ? list.slice(-args.limit).map(({ response, ...summary }) => summary)
          : list.slice(-args.limit);
        if (args.clear) list.length = 0;
        return entries;
      }
      case "browser_response": {
        this.#requireScripts();
        const record = state.network.find(entry => entry.id === args.id);
        if (!record) throw new Error("The response is no longer in the tab log.");
        if (new URL(checkAddress(record.response.url())).origin !== new URL(page.url()).origin) {
          throw new Error("Choose a response from the current page origin.");
        }
        const headers = record.response.headers();
        const size = Number(headers["content-length"]);
        if (!Number.isFinite(size) || size > 65536 || headers["content-encoding"] ||
            !/^(text\/|application\/(json|xml|javascript))/.test(headers["content-type"] ?? "")) {
          throw new Error("The response must be uncompressed text with a known length under 64 KiB.");
        }
        return { status: record.status, contentType: headers["content-type"], text: (await record.response.text()).slice(0, 16000) };
      }
      case "browser_cookies": {
        if (args.include_values) this.#requireScripts();
        return bounded((await this.#context.cookies(page.url())).map(({ value, ...metadata }) =>
          args.include_values ? { ...metadata, value } : metadata));
      }
      case "browser_storage":
        if (args.key !== undefined) this.#requireScripts();
        return bounded(await page.evaluate(({ area, key }) => {
          const storage = area === "local" ? localStorage : sessionStorage;
          return key === undefined ? Object.keys(storage).slice(0, 100) : storage.getItem(key)?.slice(0, 12000);
        }, args));
      case "browser_evaluate": {
        this.#requireScripts();
        const client = await this.#context.newCDPSession(page);
        try {
          const { result, exceptionDetails } = await client.send("Runtime.evaluate", {
            expression: args.expression, returnByValue: true, timeout: 3000,
          });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return bounded(result.value);
        } finally { await client.detach(); }
      }
      case "browser_pdf": return saveAsset(await page.pdf({ printBackground: true }), "page.pdf");
      case "browser_tables":
        return bounded({ tables: await page.evaluate(({ limit, rows }) =>
          Array.from(document.querySelectorAll("table")).slice(0, limit).map(table => {
            const cellsOf = row => Array.from(row.cells).slice(0, 30)
              .map(cell => cell.innerText.trim().slice(0, 256));
            const allRows = Array.from(table.rows);
            // The header row is the thead row when present, else a first
            // row made of <th> cells; it is reported apart from the data.
            let headerRow = null;
            if (table.tHead?.rows?.length) headerRow = table.tHead.rows[0];
            else if (allRows.length && allRows[0].querySelector("th")) headerRow = allRows[0];
            return {
              caption: table.caption?.innerText.trim().slice(0, 160) ?? "",
              headers: headerRow ? cellsOf(headerRow) : [],
              rows: allRows.filter(row => row !== headerRow).slice(0, rows).map(cellsOf),
            };
          }), args) });
      case "browser_media":
        return bounded(await page.evaluate(() => [...document.querySelectorAll("img,video,audio")].slice(0, 100)
          .map(element => ({ kind: element.localName, url: element.currentSrc || element.src,
            label: element.getAttribute("alt")?.slice(0, 160) }))));
      case "browser_video_frame": {
        const image = await page.locator("video").nth(args.index).screenshot({ type: "jpeg", quality: 72 });
        return saveAsset(image, "video.jpg");
      }
      case "browser_save_media": {
        this.#requireWrite();
        const url = new URL(checkAddress(args.url));
        if (url.origin !== new URL(page.url()).origin) throw new Error("Save media from the current page origin.");
        const data = await page.evaluate(async asset => {
          const response = await fetch(asset, { redirect: "error" });
          if (!response.ok || !/^(image|audio|video)\//i.test(response.headers.get("content-type") || "")) {
            throw new Error("The URL did not return supported media.");
          }
          const reader = response.body.getReader();
          const chunks = [];
          let length = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.length;
            if (length > 12 * 1024 * 1024) { await reader.cancel(); throw new Error("Media exceeds 12 MiB."); }
            chunks.push(value);
          }
          const blob = new Blob(chunks);
          return await new Promise((resolve, reject) => {
            const file = new FileReader();
            file.onload = () => resolve(file.result.split(",")[1]);
            file.onerror = reject;
            file.readAsDataURL(blob);
          });
        }, url.href);
        return saveAsset(Buffer.from(data, "base64"), url.pathname);
      }
      case "browser_emulate": {
        this.#requireWrite();
        const client = state.emulator ??= await this.#context.newCDPSession(page);
        await client.send("Emulation.setDeviceMetricsOverride", {
          width: args.width, height: args.height, deviceScaleFactor: args.scale, mobile: args.mobile,
        });
        if (args.latency_ms !== undefined || args.download_kbps !== undefined || args.upload_kbps !== undefined) {
          const rate = kbps => kbps === undefined ? -1 : Math.round(kbps * 1024 / 8);
          await client.send("Network.emulateNetworkConditions", { offline: false, latency: args.latency_ms ?? 0,
            downloadThroughput: rate(args.download_kbps), uploadThroughput: rate(args.upload_kbps) });
        }
        if (args.latitude !== undefined) {
          await this.#context.setGeolocation({ latitude: args.latitude, longitude: args.longitude });
          await this.#context.grantPermissions(["geolocation"], { origin: new URL(page.url()).origin });
        }
        if (args.offline !== undefined) await this.#context.setOffline(args.offline);
        break;
      }
      case "browser_emulate_reset":
        this.#requireWrite();
        if (state.emulator) {
          await state.emulator.send("Emulation.clearDeviceMetricsOverride");
          await state.emulator.send("Network.emulateNetworkConditions", {
            offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
          });
          await state.emulator.detach();
          state.emulator = null;
        }
        await this.#context.setOffline(false);
        await this.#context.setGeolocation(null);
        await this.#context.clearPermissions();
        break;
      case "browser_install_userscript": {
        this.#requireScripts();
        const identifier = `us-${++this.#userscriptSeq}`;
        let disposable;
        try {
          disposable = await this.#context.addInitScript({ content: args.script });
        } catch {
          disposable = await this.#context.addInitScript(args.script);
        }
        this.#userscripts.set(identifier, { id: identifier, identifier, script: args.script, disposable, at: Date.now() });
        let applied = true, applyError;
        try {
          await page.evaluate(code => { (0, eval)(code); }, args.script);
        } catch (error) { applied = false; applyError = error.message.slice(0, 300); }
        return { identifier, id: identifier, applied, ...(applyError ? { apply_error: applyError } : {}),
          note: applied
            ? "Registered for future navigations in this managed context and applied to the current page."
            : "Registered for future navigations in this managed context; it could not be applied to the current page, so reload to apply it." };
      }
      case "browser_remove_userscript": {
        this.#requireWrite();
        const identifier = args.identifier ?? [...this.#userscripts.keys()].at(-1);
        if (!identifier) throw new Error("No userscript identifier to remove.");
        const record = this.#userscripts.get(identifier);
        if (!record) throw new Error(`No userscript ${identifier} is registered in this managed session.`);
        this.#userscripts.delete(identifier);
        // Playwright 1.66 returns a Disposable from addInitScript; disposing
        // it removes the init script from the context for future pages.
        if (typeof record.disposable?.dispose !== "function") {
          return { removed: false, identifier, id: identifier,
            note: "Playwright returned no disposable handle for this init script, so it cannot be removed from the live context; it stops running when this managed session ends. The registry entry was cleared." };
        }
        await record.disposable.dispose();
        let note = "Removed the init script from this managed context; reloading the tab so the current page reloads without it.";
        try { await page.reload({ waitUntil: "domcontentloaded" }); }
        catch (error) { note += ` The reload failed (${error.message.slice(0, 200)}); navigate again to drop its effects.`; }
        return { removed: true, identifier, id: identifier, note };
      }
      case "browser_style":
        this.#requireScripts();
        if (state.style) await state.style.evaluate(node => node.remove());
        state.style = await page.addStyleTag({ content: args.css });
        break;
      case "browser_style_clear":
        this.#requireScripts();
        if (state.style) await state.style.evaluate(node => node.remove());
        state.style = null;
        break;
      case "browser_record_start": {
        this.#requireWrite();
        return this.#startRecording(state, page.url());
      }
      case "browser_record_pause": {
        if (!state.recording) throw new Error("Start a recording first.");
        state.recording.paused = true;
        return state.recording;
      }
      case "browser_record_resume": {
        this.#requireWrite();
        if (!state.recording) throw new Error("Start a recording first.");
        state.recording.paused = false;
        return state.recording;
      }
      case "browser_record_stop": {
        const recording = state.recording;
        state.suppressAutoRecord = new URL(page.url()).origin;
        if (recording) state.lastRecording = recording;
        state.recording = null;
        return recording ?? { events: 0 };
      }
      case "browser_record_status": return state.recording ?? { events: 0 };
      case "browser_handoff":
        if (this.options.headless) throw new Error("Handoff requires a visible browser window.");
        await page.bringToFront();
        await writeFile(join(HOME, "pause"), args.message ?? "Browser handed to the user.");
        return "Browser handed off. Resume Wintether from its tray menu.";
      case "browser_secret_fill": {
        this.#requireWrite();
        const origin = new URL(page.url()).origin;
        await withElement(args.ref, async element => {
          const field = await element.evaluate(node => ({
            password: node instanceof HTMLInputElement && node.type === "password", origin: location.origin,
          }));
          if (!field.password || field.origin !== origin) throw new Error("Use a password field on the current page origin.");
          await useSecret(args.name, origin, async plaintext => {
            if (new URL(page.url()).origin !== origin) throw new Error("The page origin changed.");
            try { await element.fill(plaintext); } catch {
              throw new Error("Could not fill the protected secret. Observe the field again.");
            }
          });
        });
        return "Secret filled";
      }
    }
    signal?.throwIfAborted();
    checkAddress(page.url());
    return "Done";
  }

  async close() {
    this.#closing ??= (async () => {
      try { await this.#context?.close(); } finally {
        if (this.#temporary) await rm(this.#temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    })();
    return this.#closing;
  }
}
