
import { z } from "zod";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { outlineDelta } from "./outline.js";
import { dispatchFlow, flowCommands, flowSchemas } from "./wintether-flows.js";
import { ManagedBrowser, managedActions, managedCapabilities, managedSchemas, managedSessionSchema } from "./managed-browser.js";
import { browserLibrary, libraryTools, librarySchemas } from "./browser-library.js";
import { DesktopRecorder, desktopRecordingSchemas, desktopRoutineSchemas, handleDesktopRoutine, routineCheckpoint, runMixedWorkflow, validateMixedWorkflow } from "./desktop-routines.js";
import { appKey, appPolicies, authorizeDesktop } from "./desktop-policy.js";
import { hasNonTextClipboardFormats, restoreClipboardIfUnchanged } from "./clipboard-restore.js";
import { PersonalRecording } from "./personal-recording.js";
import { changeRequest, requestSchemas } from "./change-requests.js";
import { HOME } from "./config.js";
import { checkAddress, sitePolicy } from "./browser-policy.js";
import { approvalMode, classifyAction, decideAction, withWorkflowApproval } from "./approval.js";
import { getFlow } from "./flows.js";
import { resolveFiles } from "./files.js";
import { secretName, useSecret } from "./browser-secrets.js";
import { AsyncLocalStorage } from "node:async_hooks";

const obj = z.record(z.string(), z.unknown());
const id = z.string().min(1);
const groups = {
  desktop: ["launch_app", "bring_to_front", "set_window_frame", "invoke_menu", "clipboard_read", "clipboard_write", "get_screen_size", "get_cursor_position", "get_desktop_state", "zoom", "start_recording", "stop_recording", "get_recording_state"],
  browser: ["browser_pointer", "browser_dialog", "browser_set_input_files", "browser_download", "browser_motion_policy"],
  help: ["check_permissions", "health_report"],
};
const desktop = {
  click: "click", double_click: "double_click", right_click: "right_click",
  drag: "drag", type: "type_text", key: "press_key", hotkey: "hotkey",
  set: "set_value", scroll: "scroll",
};
const browser = {
  click: "browser_click", type: "browser_type", select: "browser_select",
  navigate: "browser_navigate", pointer: "browser_pointer", dialog: "browser_dialog",
  upload: "browser_set_input_files", download: "browser_download", key: "browser_key",
};
const step = z.object({ action: id, ref: id.optional(), args: obj.optional() });
// Dispatch schemas hoisted verbatim (strictness/defaults preserved per site).
const handoffMessageSchema = z.object({ message: z.string().max(400).optional() }).strict();
const emptyStrictSchema = z.object({}).strict();
const destinationPathSchema = z.object({ destination_path: id }).strict();
const browserTextRangeSchema = z.object({ offset: z.number().int().min(0).max(1_000_000).optional(),
  limit: z.number().int().min(1).max(8000).optional() });
const newTabSchema = z.object({ url: id.optional() }).strict();
const evaluateSchema = z.object({ expression: z.string().min(1).max(16384) }).strict();
const styleSchema = z.object({ css: z.string().max(32768) }).strict();
const saveMediaSchema = z.object({ url: id }).strict();
const videoFrameSchema = z.object({ index: z.number().int().min(0).max(99).default(0) }).strict();
const consoleNetworkSchema = z.object({ limit: z.number().int().min(1).max(500).optional(),
  clear: z.boolean().optional() }).strict();
const responseSchema = z.object({ id: z.union([id, z.number().int().positive()]),
  request_id: id.optional() }).strict();
const emulateSchema = z.object({ width: z.number().int().min(240).max(3840).optional(),
  height: z.number().int().min(240).max(3840).optional(), mobile: z.boolean().optional(),
  scale: z.number().min(1).max(3).optional(), device_scale_factor: z.number().gt(0).max(10).optional(),
  user_agent: z.string().max(2048).optional(), timezone_id: z.string().max(128).optional(),
  reduced_motion: z.boolean().optional() }).strict();
const installUserscriptSchema = z.object({ script: z.string().min(1).max(65536) }).strict();
const removeUserscriptSchema = z.object({ identifier: id.optional() }).strict();
const waitDownloadSchema = z.object({ id: id.optional(), timeout_ms: z.number().int().min(0).max(120000).optional(),
  timeout: z.number().int().min(0).max(120000).optional() }).passthrough();
const personalCapabilities = {
  browser_tables: "Bounded tables on the approved origin.",
  browser_text: "Page text with offset and limit. Element refs require a managed profile.",
  browser_media: "Visible media metadata.",
  browser_storage: "Storage keys; one value by key with tray approval.",
  browser_cookies: "Visible cookie names; values (non-HttpOnly) with tray approval. HttpOnly cookies are reported unreachable, never faked.",
  browser_evaluate: "Run JavaScript in an isolated world on the approved origin.",
  browser_pdf: "Save the approved tab as PDF to an absolute destination_path.",
  browser_new_tab: "Open a tab in the approved window.",
  browser_close_tab: "Close the approved tab (not the window's last tab).",
  browser_style: "Apply CSS through a tracked style element on the approved tab.",
  browser_style_clear: "Remove the tracked Wintether style element.",
  browser_save_media: "Save a media file found on the approved tab by URL.",
  browser_video_frame: "Capture the frame of the video at index (default 0, whole viewport) on the approved tab.",
  browser_downloads: "Downloads initiated through Wintether this session.",
  browser_wait_download: "Wait for a Wintether-initiated download to complete.",
  browser_console: "Console entries buffered on the approved tab.",
  browser_network: "Network request metadata buffered on the approved tab.",
  browser_response: "Response body for one buffered request (asks; 16 KiB cap).",
  browser_emulate: "Emulation overrides on the approved tab (device size, scale, mobile, user agent, timezone, reduced motion).",
  browser_emulate_reset: "Clear emulation overrides on the approved tab.",
  browser_install_userscript: "Register a userscript on the approved tab for future navigations.",
  browser_remove_userscript: "Remove a registered userscript from the approved tab.",
  browser_record_start: "Record supported actions issued through Wintether.",
  browser_record_status: "Read personal recording status.",
  browser_record_pause: "Pause the personal recording.",
  browser_record_resume: "Resume the approved personal recording.",
  browser_record_stop: "Stop the personal recording.",
  browser_handoff: "Bring the approved active tab forward and pause.",
};
const text = value => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });
const fail = (code, message) => ({ ...text({ code, message }), isError: true });
const supported = (dictionary, key) => Object.hasOwn(dictionary, key) && dictionary[key];

// Personal-tab helpers, kept pure so test/personal-host.test.mjs can cover
// the media-fetch guard, the streaming cap, and the indexed video clip
// without a live browser.

// True for literal loopback/private/link-local/reserved hosts. Input is a
// URL hostname (already normalized by the URL parser). DNS names are not
// resolved here: fetch() would re-resolve them, so only literal addresses
// can be pinned before the request.
export function isPrivateHost(hostname) {
  const host = String(hostname ?? "").toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (ipv4.slice(1).some(part => Number(part) > 255)) return true; // malformed literal: fail closed
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    const first = parseInt(host.split(":")[0] || "0", 16);
    if ((first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00 || (first & 0xff00) === 0xff00) return true;
    if (host.startsWith("::ffff:")) {
      const rest = host.slice("::ffff:".length);
      const dotted = rest.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (dotted) return isPrivateHost(dotted[0]);
      const [hi = "0", lo = "0"] = rest.split(":");
      return isPrivateHost(`${parseInt(hi, 16) >> 8}.${parseInt(hi, 16) & 0xff}.${parseInt(lo, 16) >> 8}.${parseInt(lo, 16) & 0xff}`);
    }
  }
  return false;
}

// Stream a fetch body into memory, refusing as soon as the cap is exceeded
// (mirrors the managed in-page reader) instead of buffering everything first.
export async function collectCapped(body, cap) {
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > cap) {
      await reader.cancel().catch(() => {});
      const error = new Error("Media exceeds the size limit.");
      error.code = "media_too_large";
      throw error;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, length);
}

// Intersect a video element rect (viewport CSS pixels) with the viewport so
// it is a valid engine screenshot_clip, or null when nothing is visible.
export function videoClip(rect, viewport) {
  if (!rect || !viewport ||
    ![rect.x, rect.y, rect.width, rect.height, viewport.width, viewport.height].every(Number.isFinite)) return null;
  const x = Math.max(0, Math.floor(rect.x));
  const y = Math.max(0, Math.floor(rect.y));
  const right = Math.min(viewport.width, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(viewport.height, Math.ceil(rect.y + rect.height));
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

// The engine reads cookie values via CDP scoped to the approved origin and
// flags each entry with http_only. Engines predating that read document.cookie
// entries carry no http_only flag - say which happened instead of letting a
// partial list read as "no such cookies".
export function cookieValuesResult(cookies) {
  const cdp = Array.isArray(cookies) && cookies.some(entry => typeof entry?.http_only === "boolean");
  return { cookies, httpOnly: cdp ? "included" : "unknown",
    note: cdp
      ? "Cookie values are read by the engine via CDP scoped to the approved origin; HttpOnly values are included and flagged per entry (http_only). Values are truncated per cookie."
      : "Cookie values are listed as returned by the engine for the approved origin. Entries carry no http_only flag, so this engine read document.cookie and HttpOnly values are not included; values are never invented." };
}

// ---- 2A: resource queue -------------------------------------------------
// Work is queued by the resource it reads or changes instead of one global
// native queue: writes to the same target stay in arrival order, independent
// reads and isolated sessions overlap, and FIFO fairness stops a later read
// jumping ahead of an earlier writer on the same resource. Multiple
// resources are granted atomically (a task holds all of them or none), which
// keeps multi-resource tasks from deadlocking regardless of request order.
// This is an in-process queue: no cross-process lock exists in the host today
// (the only file lock is the watcher mkdir lock in browser-watcher.js), so
// two separate Wintether hosts on one desktop are not yet coordinated here;
// that gap is tracked for the Windows user-session lock in 2A.
export function normalizeResources(resources) {
  if (!resources) return [];
  const list = Array.isArray(resources) ? resources : [resources];
  const byKey = new Map();
  for (const item of list) {
    if (!item) continue;
    const resource = typeof item === "string"
      ? { key: item, mode: "exclusive" }
      : { key: String(item.key), mode: item.mode === "shared" ? "shared" : "exclusive" };
    if (!resource.key || resource.key === "undefined" || resource.key === "null") continue;
    const previous = byKey.get(resource.key);
    if (!previous || resource.mode === "exclusive") byKey.set(resource.key, resource);
  }
  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const conflicts = (a, b) => a === "exclusive" || b === "exclusive";
const abortError = () => {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
};

export class ResourceQueue {
  #waiting = [];
  #running = new Set();
  #seq = 0;

  // Number of tasks currently holding their resources.
  get size() { return this.#running.size; }
  get pending() { return this.#waiting.length; }

  run(resources, optionsOrFn, maybeFn) {
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
    const options = typeof optionsOrFn === "function" ? {} : (optionsOrFn ?? {});
    const task = {
      seq: ++this.#seq,
      resources: normalizeResources(resources),
      tags: new Set(options.tags ?? []),
      signal: options.signal ?? null,
      held: new Map(),
      released: new Map(),
      hold: null,
    };
    task.hold = {
      release: async keys => {
        const wanted = keys === undefined ? [...task.held.keys()] : normalizeResources(keys).map(r => r.key);
        for (const key of wanted) {
          if (task.held.has(key)) { task.released.set(key, task.held.get(key)); task.held.delete(key); }
        }
        this.#schedule();
      },
      reacquire: keys => {
        const wanted = keys === undefined
          ? [...task.released.entries()].map(([key, mode]) => ({ key, mode }))
          : normalizeResources(keys).map(r => ({
            key: r.key,
            mode: task.resources.find(x => x.key === r.key)?.mode ?? task.released.get(r.key) ?? r.mode,
          }));
        // Only keys this task actually released are reacquired; asking for
        // anything else is a no-op rather than a fresh acquisition.
        const missing = wanted.filter(r => !task.held.has(r.key) && task.released.has(r.key));
        if (!missing.length) return Promise.resolve();
        return new Promise((resolve, reject) => {
          const entry = {
            type: "reacquire", task, resources: normalizeResources(missing),
            // A reacquire continues the task that arrived first, so it keeps
            // the task's arrival rank against later waiters; otherwise a
            // task queued behind our other held resources could deadlock us.
            effectiveSeq: task.seq, resolve, reject, onAbort: null,
          };
          if (task.signal) {
            entry.onAbort = () => {
              this.#remove(entry);
              reject(abortError());
              this.#schedule();
            };
            task.signal.addEventListener("abort", entry.onAbort, { once: true });
          }
          this.#waiting.push(entry);
          this.#schedule();
        });
      },
    };
    return new Promise((resolve, reject) => {
      if (task.signal?.aborted) { reject(abortError()); return; }
      const entry = {
        type: "task", task, resources: task.resources, effectiveSeq: task.seq,
        fn, resolve, reject, onAbort: null,
      };
      if (task.signal) {
        entry.onAbort = () => {
          this.#remove(entry);
          reject(abortError());
          this.#schedule();
        };
        task.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.#waiting.push(entry);
      this.#schedule();
    });
  }

  // Cancel work still waiting (never started) that carries any of the tags,
  // e.g. when its session ends. Running work is left to finish.
  cancelQueuedTags(tags) {
    const wanted = new Set(tags ?? []);
    if (!wanted.size) return 0;
    let cancelled = 0;
    for (const entry of [...this.#waiting]) {
      if (![...wanted].some(tag => entry.task.tags.has(tag))) continue;
      this.#remove(entry);
      entry.reject(new Error("Session ended: queued work was cancelled."));
      cancelled++;
    }
    if (cancelled) this.#schedule();
    return cancelled;
  }

  #remove(entry) {
    const index = this.#waiting.indexOf(entry);
    if (index >= 0) this.#waiting.splice(index, 1);
    if (entry.onAbort && entry.task.signal) entry.task.signal.removeEventListener("abort", entry.onAbort);
  }

  #canStart(entry) {
    for (const resource of entry.resources) {
      for (const running of this.#running) {
        const mode = running.held.get(resource.key);
        if (mode && conflicts(mode, resource.mode)) return false;
      }
      for (const other of this.#waiting) {
        if (other === entry || other.effectiveSeq >= entry.effectiveSeq) continue;
        const mode = other.resources.find(r => r.key === resource.key)?.mode;
        if (mode && conflicts(mode, resource.mode)) return false;
      }
    }
    return true;
  }

  #schedule() {
    for (;;) {
      const next = this.#waiting.find(entry => this.#canStart(entry));
      if (!next) return;
      this.#waiting.splice(this.#waiting.indexOf(next), 1);
      if (next.onAbort && next.task.signal) next.task.signal.removeEventListener("abort", next.onAbort);
      this.#grant(next);
    }
  }

  #grant(entry) {
    const { task } = entry;
    for (const resource of entry.resources) {
      task.held.set(resource.key, resource.mode);
      task.released.delete(resource.key);
    }
    if (entry.type === "reacquire") { entry.resolve(); return; }
    this.#running.add(task);
    const signal = task.signal ?? new AbortController().signal;
    (async () => entry.fn(signal, task.hold))().then(
      value => { this.#finish(task); entry.resolve(value); },
      error => { this.#finish(task); entry.reject(error); },
    );
  }

  #finish(task) {
    this.#running.delete(task);
    task.held.clear();
    task.released.clear();
    this.#schedule();
  }
}

// ---- 2A: request -> resources mapping -----------------------------------

function targetResourceKey(desc, handle) {
  if (!desc) return handle ? `target:${handle}` : null;
  if (desc.kind === "session") return `managed-session:${desc.managed}`;
  if (desc.managed) return `managed-page:${desc.managed}:${desc.page}`;
  const scope = desc.scope ?? {};
  if (desc.kind === "window") return `window:${scope.pid}:${scope.window_id}`;
  if (desc.kind === "tab") return `tab:${scope.target_id}:${scope.tab_id}`;
  if (scope.pid !== undefined) return `window:${scope.pid}:${scope.window_id}`;
  if (scope.target_id !== undefined) return `tab:${scope.target_id}:${scope.tab_id}`;
  return handle ? `target:${handle}` : null;
}

const INPUT_RESOURCE = { key: "input:foreground", mode: "exclusive" };

function actResources(desc, handle, action, args = {}) {
  const key = targetResourceKey(desc, handle);
  if (!key) return [];
  if (action === "dialog" && (desc?.managed ? args.choice : args.action) === "inspect") {
    return [{ key, mode: "shared" }];
  }
  const out = [{ key, mode: "exclusive" }];
  // Native window actions without an explicit background delivery mode use
  // the physical foreground input, so they also own it for their duration.
  if ((desc?.kind === "window" && args.delivery_mode !== "background") ||
      (desc?.kind === "tab" && !desc.managed && args.delivery_mode === "foreground")) out.push(INPUT_RESOURCE);
  return out;
}

const CALL_READ_NAMES = new Set([
  "browser_tables", "browser_text", "browser_media", "browser_storage", "browser_cookies",
  "browser_console", "browser_network", "browser_response", "browser_downloads",
  "browser_record_status", "browser_tabs", "browser_page_data", "get_browser_state",
  "get_window_state",
]);
const DESKTOP_INPUT_NAMES = new Set([
  "click", "double_click", "right_click", "drag", "type_text", "press_key",
  "hotkey", "set_value", "scroll", "browser_pointer",
]);

function callResources(args, descFor) {
  const { name, target } = args;
  const inner = args.args ?? {};
  if (name === "clipboard_write") return [{ key: "clipboard", mode: "exclusive" }];
  if (name === "clipboard_read") return [{ key: "clipboard", mode: "shared" }];
  // Waits and session teardown hold no target or input ownership.
  if (name === "browser_wait_download" || name === "end_session") return [];
  if (name === "browser_session") {
    // A personal grant is set up against one window; managed launches are
    // isolated sessions that may overlap everything else.
    return inner.mode === "personal" && target ? actResources(descFor(target), target, "prepare", { delivery_mode: "background" }) : [];
  }
  if (name === "launch_app") return [INPUT_RESOURCE];
  if (name === "mixed_workflow_run") {
    const slots = inner.targets ?? {};
    return (Array.isArray(inner.steps) ? inner.steps : []).flatMap(step => {
      const slot = slots[step?.target];
      if (!slot?.target) return [];
      return actResources(descFor(slot.target), slot.target, step.action, step);
    });
  }
  if (!target) return [];
  const desc = descFor(target);
  const key = targetResourceKey(desc, target);
  if (!key) return [];
  if (CALL_READ_NAMES.has(name)) return [{ key, mode: "shared" }];
  const out = [{ key, mode: "exclusive" }];
  if (name === "browser_handoff" || name === "bring_to_front") out.push(INPUT_RESOURCE);
  else if (desc?.kind === "window" && DESKTOP_INPUT_NAMES.has(name) && inner.delivery_mode !== "background") out.push(INPUT_RESOURCE);
  return out;
}

export function resourcesForRequest(tool, args = {}, lookup = () => undefined) {
  const descFor = handle => (handle ? lookup(handle) : undefined);
  const sharedTarget = handle => {
    const key = targetResourceKey(descFor(handle), handle);
    return key ? [{ key, mode: "shared" }] : [];
  };
  switch (tool) {
    case "wait":
    case "tools":
      return [];
    case "observe":
    case "capture":
      return normalizeResources(sharedTarget(args.target));
    case "act":
      return normalizeResources(actResources(descFor(args.target), args.target, args.action, args.args ?? {}));
    case "run": {
      const out = [];
      for (const step of args.steps ?? []) {
        const handle = step.target ?? args.target;
        out.push(...actResources(descFor(handle), handle, step.action, step.args ?? {}));
      }
      return normalizeResources(out);
    }
    case "find":
      return args.kind === "tabs" && args.window ? normalizeResources(sharedTarget(args.window)) : [];
    case "call":
      return normalizeResources(callResources(args, descFor));
    default:
      return args.target ? normalizeResources(sharedTarget(args.target)) : [];
  }
}

// ---- 2C: focus policy decisions (pure) -----------------------------------

const focusControlStopped = control =>
  !!(control?.paused || control?.stopped || control?.revoked || control?.handoff);

function sameFocus(a, b) {
  if (!a || !b || a.pid !== b.pid || a.window_id !== b.window_id) return false;
  if (a.target_id !== undefined && b.target_id !== undefined && a.target_id !== b.target_id) return false;
  if (a.tab_id !== undefined && b.tab_id !== undefined && a.tab_id !== b.tab_id) return false;
  return true;
}

export function preSendFocusDecision({ expected, current, control } = {}) {
  if (focusControlStopped(control)) return { decision: "stop" };
  if (expected && sameFocus(expected, current)) return { decision: "send" };
  return { decision: "reacquire" };
}

export function restoreFocusDecision({ savedWindow, current, savedValid, pendingInput, control } = {}) {
  if (focusControlStopped(control)) return { decision: "stop" };
  if (pendingInput) return { decision: "drain" };
  if (!savedWindow || !savedValid || sameFocus(savedWindow, current)) return { decision: "skip-restore" };
  return { decision: "restore", reason: "restore-prior-valid-window", window: savedWindow };
}

// ---- 2D: confirmed pre-delivery refusals ---------------------------------

const REFUSAL_TEXT = /browser_ref_stale|stale_element|element_token is stale|tab_not_found|not known for target|background delivery is not available|no background route|"status"\s*:\s*"refused"|\bstale\b[^"\n]{0,60}\b(ref|element|token)\b|\b(ref|element[_ ]?token|element)\b[^"\n]{0,60}\bstale\b/i;

export function isRefusalBeforeDelivery(input) {
  if (!input) return false;
  if (typeof input === "string") return REFUSAL_TEXT.test(input);
  if (input instanceof Error) return REFUSAL_TEXT.test(`${input.code ?? ""} ${input.message}`);
  const data = input.data ?? input.structuredContent;
  const result = input.result ?? input;
  if (data?.status === "refused" || data?.refusal) return true;
  if (data?.code && REFUSAL_TEXT.test(String(data.code))) return true;
  if (input.code && REFUSAL_TEXT.test(String(input.code))) return true;
  const texts = [];
  if (typeof result?.message === "string") texts.push(result.message);
  if (Array.isArray(result?.content)) {
    texts.push(...result.content.filter(part => part.type === "text").map(part => part.text));
  }
  if (data) texts.push(JSON.stringify(data));
  return texts.some(text => REFUSAL_TEXT.test(text));
}

export function registerWintether(server, driver, control) {
  const targets = new Map();
  const browsers = new Map();
  const personalWindows = new Map();
  const personalTabs = new Map();
  const downloadsJournal = new Map();
  const userscriptIds = new Map();
  // Host-side personal grants idle-expire on the same clock as the engine
  // grant (30 min); use refreshes the window grant, expiry forces re-approval.
  const PERSONAL_GRANT_TTL_MS = 30 * 60_000;
  const safeOrigin = url => { try { return new URL(url).origin; } catch { return ""; } };
  const livePersonalGrant = key => {
    const grant = personalWindows.get(key);
    if (!grant || grant.generation !== driver.generation) return null;
    if (Date.now() - (grant.lastUsed ?? 0) > PERSONAL_GRANT_TTL_MS) {
      personalWindows.delete(key);
      return null;
    }
    return grant;
  };
  const personalPolicy = (personal, fresh = false) => personal.readOnly ? "read-only" : sitePolicy(personal.origin, fresh).action ?? "risky";
  const personalScoped = personal => {
    if (personal.readOnly) return { mode: "read-only", kind: "site rule" };
    const policy = sitePolicy(personal.origin);
    return policy.action ? { mode: policy.action, kind: "site rule" } : null;
  };
  // 2A/2C: one resource queue for the host, the current task's hold (so
  // approval prompts can release foreground input while they wait), and the
  // last window this host deliberately brought to the foreground.
  const resourceQueue = new ResourceQueue();
  const taskContext = new AsyncLocalStorage();

  const lookupTarget = handle => (browsers.has(handle) ? { kind: "session", managed: handle } : targets.get(handle));

  // Approval prompts wait on the user, so a task holding the physical
  // foreground input releases it for the duration and reacquires (waiting
  // its FIFO turn) before any further input is sent.
  async function approveWithRelease(title, detail, signal, ...rest) {
    const hold = taskContext.getStore()?.hold;
    try { await hold?.release(["input:foreground"]); } catch {}
    try {
      return await control?.approve(title, detail, signal, ...rest);
    } finally {
      try { await hold?.reacquire(["input:foreground"]); } catch {}
    }
  }

  // A saved workflow gets one review naming its declared actions and target
  // instead of a prompt per step. Scoped read-only/blocked rules still deny.
  async function workflowReview(signal, detail, actions) {
    const mode = approvalMode();
    if (mode === "full" || !actions.length) return false;
    const needsReview = mode === "ask" ||
      actions.some(({ action, label = "" }) => ["consequential", "transfer", "script", "sensitive", "uncertain"]
        .includes(classifyAction(action, { label })));
    if (!needsReview) return false;
    if (!await approveWithRelease("Run this saved workflow?", detail, signal)) {
      throw new Error("Workflow approval was denied or unavailable.");
    }
    return true;
  }
  const approvalFor = target => target.scope && personalTabs.get(`${target.scope.target_id}:${target.scope.tab_id}`);
  let next = 0;
  const queues = new Map();
  let ended = false;
  const session = "wintether";
  control?.registerTabs(() => {
    let rules;
    try { rules = appPolicies(); } catch { return []; }
    return [...targets].flatMap(([target, entry]) => {
      const info = tabInfo(entry, rules);
      return info ? [{ target, ...info }] : [];
    }).sort((a, b) => Number(!!b.recording) - Number(!!a.recording) || Number(!!a.desktop) - Number(!!b.desktop));
  }, async ({ command, target, name }) => {
    const selected = findTarget(target);
    if (selected.kind === "window" && !selected.app || selected.kind === "tab" && !selected.managed && !approvalFor(selected)) {
      throw new Error("Select an application window, managed tab or shared personal tab.");
    }
    if (command === "save-recording") {
      if (selected.kind === "window") {
        const draft = selected.desktopDraft;
        if (!draft?.steps.length) throw new Error("Stop a recording for this window first.");
        await handleDesktopRoutine("desktop_routine_save", { name, app: draft.app, steps: draft.steps });
        return;
      }
      const info = tabInfo(selected);
      if (!info?.lastRecording) throw new Error("Stop a recording for this tab first.");
      await browserLibrary("browser_recording_save_flow", {
        id: info.lastRecording.id, site: new URL(info.origin).host, name,
      });
      return;
    }
    const commands = {
      "record-start": "browser_record_start", "record-stop": "browser_record_stop",
      "record-pause": "browser_record_pause", "record-resume": "browser_record_resume",
      handoff: "browser_handoff",
    };
    if (!Object.hasOwn(commands, command)) throw new Error("Unsupported tab command.");
    const key = selected.managed ?? "native";
    if (queues.has(key)) throw new Error("Wait for the current tab action to finish.");
    if (!["record-stop", "record-pause"].includes(command)) control?.assertRunning();
    const signal = AbortSignal.timeout(15_000);
    const task = selected.kind === "window" ?
      desktopRecord(selected, commands[command].replace(/^browser_/, "desktop_"), {}, signal) :
      selected.managed ? managedCall(selected, commands[command], {}, signal) :
        command === "handoff" ? personalHandoff(selected, {}, signal) : personalRecord(selected, commands[command], {}, signal);
    queues.set(key, task);
    try { await task; }
    finally { if (queues.get(key) === task) queues.delete(key); }
  });
  // Tray-initiated per-tab revocation. The tray-supplied origin is only a
  // bounded string (validated in control.js) and is cross-checked here
  // against the approved origin before anything is cleared.
  control?.registerRevoke(async ({ target, origin }) => {
    const selected = findTarget(target);
    resourceQueue.cancelQueuedTags([`target:${target}`], "Access revoked. Queued operation cancelled.");
    if (selected.managed) {
      const managed = browsers.get(selected.managed);
      if (managed) await managed.run(selected.page, "browser_close_tab", {}, AbortSignal.timeout(15_000));
      targets.delete(target);
      control?.cue();
      return;
    }
    if (selected.kind === "window") { targets.delete(target); control?.cue(); return; }
    const approval = approvalFor(selected);
    if (!approval) throw new Error("Select a shared personal tab to revoke.");
    if (origin && origin !== approval.origin) throw new Error("Origin does not match the selected tab.");
    const windowKey = `${approval.window.pid}:${approval.window.window_id}`;
    personalTabs.delete(`${selected.scope.target_id}:${selected.scope.tab_id}`);
    for (const [key, entry] of [...personalTabs]) {
      if (entry.window?.pid === approval.window.pid &&
        entry.window?.window_id === approval.window.window_id &&
        entry.origin === approval.origin) personalTabs.delete(key);
    }
    const grant = livePersonalGrant(windowKey);
    if (grant) {
      grant.origins.delete(approval.origin);
      if (!grant.origins.size) personalWindows.delete(windowKey);
    }
    targets.delete(target);
    control?.cue();
  });

  function tabInfo(target, rules) {
    if (target.managed) return browsers.get(target.managed)?.tabInfo(target.page);
    if (target.kind === "window") {
      if (!target.app || target.generation !== driver.generation ||
        rules?.get(appKey(target.app)) === "blocked") return null;
      return { origin: target.app, browser: "Windows", desktop: true, access: rules?.get(appKey(target.app)) ?? "allow",
        recording: target.recorder?.status() ?? null,
        lastRecording: target.desktopDraft?.steps.length ? { events: target.desktopDraft.steps.length } : null };
    }
    const approval = approvalFor(target);
    if (!approval || approval.generation !== driver.generation) return null;
    const recording = scopedRecording(target);
    return { origin: approval.origin, browser: "Personal", mode: "personal", access: personalPolicy(approval),
      recording: recording?.status() ?? null,
      lastRecording: target.lastRecording?.origin === approval.origin ? target.lastRecording : null };
  }

  function scopedRecording(target) {
    const recording = target.personalRecording;
    if (!recording) return null;
    if (recording.status().origin === approvalFor(target)?.origin) return recording;
    target.lastRecording = recording.status();
    delete target.personalRecording;
    return null;
  }

  async function personalHandoff(target, args, signal) {
    const { message } = handoffMessageSchema.parse(args);
    const approved = approvalFor(target);
    if (!approved || approved.generation !== driver.generation) throw new Error("Share the personal tab first.");
    const confirmed = await invoke("get_browser_state", {
      ...target.scope, snapshot_format: "semantic_v2",
    }, signal);
    if (confirmed.failed) throw new Error("Could not verify the personal tab. Find it again.");
    const page = confirmed.data.page;
    const window = await invoke("get_browser_state", approved.window, signal);
    // Binding a native window mints new IDs. Compare the freshly read page to
    // the exact window's selected tab, and refuse duplicate matches.
    const matches = window.failed || safeOrigin(page?.url) !== approved.origin ? [] :
      (window.data.tabs ?? []).filter(tab => tab.url === page.url && tab.title === page.title);
    if (matches.length !== 1 || matches[0].active !== true) {
      throw new Error("Bring the shared tab forward manually, then request handoff again.");
    }
    const foreground = await invoke("bring_to_front", approved.window, signal);
    if (foreground.failed) throw new Error("Could not bring the personal browser window forward.");
    await writeFile(join(HOME, "pause"), message ?? "Browser handed to the user.");
    control?.cue("beacon");
    return text("Browser handed off. Resume Wintether from its tray menu.");
  }

  async function personalRecord(target, name, args, signal) {
    emptyStrictSchema.parse(args);
    const approved = approvalFor(target);
    if (!approved || approved.generation !== driver.generation) throw new Error("Share the personal tab first.");
    const recording = scopedRecording(target);
    if (name === "browser_record_start" || name === "browser_record_resume") {
      if (personalPolicy(approved) === "read-only") throw new Error("This site is read-only.");
      const method = name === "browser_record_start" ? "get_browser_state" : "browser_page_data";
      const params = method === "get_browser_state" ? { snapshot_format: "semantic_v2" } :
        { kind: "origin", origin: approved.origin };
      const state = await invoke(method, { ...target.scope, ...params }, signal);
      if (state.failed) throw new Error("Could not verify the personal tab. Find it again.");
      if (name === "browser_record_start") {
        if (recording) throw new Error("Stop the current recording first.");
        const address = state.data.page?.url ?? approved.origin;
        target.personalRecording = new PersonalRecording(approved.origin, address);
        return text(target.personalRecording.status());
      }
    }
    if (!recording) return text({ events: 0 });
    if (name === "browser_record_stop") {
      recording.stop();
      target.lastRecording = recording.status();
      delete target.personalRecording;
      return text(target.lastRecording);
    }
    if (name === "browser_record_pause") return text(recording.setPaused(true));
    if (name === "browser_record_resume") return text(recording.setPaused(false));
    return text(recording.status());
  }
  const register = (name, description, inputSchema, handler) => {
    server.registerTool(name, { description, inputSchema }, (args, { signal }) => {
      const resources = resourcesForRequest(name, args, lookupTarget);
      const tags = new Set(["wintether"]);
      if (typeof args?.target === "string" && args.target) tags.add(`target:${args.target}`);
      for (const resource of resources) {
        const managed = resource.key.match(/^managed-(?:page|session):([^:]+)/);
        if (managed) tags.add(`managed:${managed[1]}`);
      }
      if (name === "call" && args.name === "end_session" && args.target && browsers.has(args.target)) {
        tags.add(`managed:${args.target}`);
      }
      // end_session maps to no resources, so it runs at once and cancels
      // queued work for its session instead of waiting behind running work.
      const result = resourceQueue.run(resources, { signal, tags: [...tags] }, async (taskSignal, hold) => {
        signal?.throwIfAborted();
        const opName = name === "call" ? args.name : name;
        control?.assertRunning();
        const operationId = `op-${++next}`;
        const label = `Running ${opName.replaceAll("_", " ")}`;
        const finish = control?.begin(opName, server.server.getClientVersion?.()?.name,
          { operationId, phase: "running", label });
        let finalPhase = "completed";
        try {
          const out = await taskContext.run({ hold, signal }, () => handler(args, signal));
          if (out?.isError) finalPhase = "failed";
          return out;
        } catch (error) {
          finalPhase = error?.name === "AbortError" ? "cancelled" : "failed";
          throw error;
        } finally {
          finish?.({ operationId, phase: finalPhase, label });
        }
      }).catch(error => fail("wintether_error", error.message));
      return result;
    });
  };

  async function invoke(name, args, signal) {
    if (control?.stopSignal) {
      signal = signal ? AbortSignal.any([signal, control.stopSignal]) : control.stopSignal;
    }
    control?.assertRunning();
    await authorizeDesktop(name, args, appPolicies(), driver.call.bind(driver), control?.approve, signal);
    control?.assertRunning();
    const personal = personalTabs.get(`${args.target_id}:${args.tab_id}`);
    let verifyPersonal;
    // A geometry-correlation refusal means the engine proved nothing and
    // did nothing; rebinding the window re-proves the exact correlation.
    const isGeometryRefusal = result => /geometry|singleton-cardinality|moved or resized|exact.*correlation/i
      .test(result?.content?.find(part => part.type === "text")?.text ?? JSON.stringify(result?.structuredContent ?? ""));
    const isStaleBindingRefusal = result => isGeometryRefusal(result) ||
      /tab_not_found|not known for target/i.test(JSON.stringify(result?.structuredContent ?? ""));
    const rebindPersonal = async () => {
      if (!personal) return false;
      try { await driver.call("bring_to_front", { pid: personal.window.pid, window_id: personal.window.window_id, session }, signal); } catch {}
      for (let attempt = 0; attempt < 3; attempt++) {
        const rebound = await driver.call("get_browser_state",
          { pid: personal.window.pid, window_id: personal.window.window_id, session }, signal);
        if (!rebound.isError) {
          // A rebind mints fresh target/tab ids; refresh the host-side
          // registration to the tab still on the approved origin.
          const { target_id, tabs } = rebound.structuredContent ?? {};
          const match = (tabs ?? []).find(tab => {
            try { return new URL(tab.url).origin === personal.origin; } catch { return false; }
          });
          if (target_id && match?.tab_id) {
            const oldScope = personal.scope;
            const freshScope = { target_id, tab_id: match.tab_id };
            personalTabs.delete(`${oldScope.target_id}:${oldScope.tab_id}`);
            personal.scope = freshScope;
            personalTabs.set(`${target_id}:${match.tab_id}`, personal);
            for (const tracked of targets.values()) {
              if (tracked.scope?.tab_id === oldScope.tab_id && tracked.scope?.target_id === oldScope.target_id) {
                tracked.scope = { ...tracked.scope, ...freshScope };
              }
            }
          }
          return true;
        }
        await delay(300, undefined, { signal });
      }
      return false;
    };
    if (personal) {
      if (personal.generation !== driver.generation) throw new Error("The browser connection changed. Request access again.");
      const grant = livePersonalGrant(`${personal.window.pid}:${personal.window.window_id}`);
      if (!grant) throw new Error("Personal browser access expired. Request access to the site again.");
      grant.lastUsed = Date.now();
      verifyPersonal = async () => {
        signal?.throwIfAborted();
        if (personal.generation !== driver.generation) throw new Error("The browser connection changed. Request access again.");
        checkAddress(personal.origin, { fresh: true });
        let result = await driver.call("browser_page_data", {
          ...personal.scope, session, kind: "origin", origin: personal.origin,
        }, signal);
        if (result.isError && isStaleBindingRefusal(result) && await rebindPersonal()) {
          result = await driver.call("browser_page_data", {
            ...personal.scope, session, kind: "origin", origin: personal.origin,
          }, signal);
        }
        if (result.isError || result.structuredContent?.origin !== personal.origin) {
          console.error(`[personal-verify] origin check failed: ${JSON.stringify(result.structuredContent ?? result.content).slice(0, 500)}`);
          throw new Error("The tab is no longer on its approved site.");
        }
      };
      if (name === "browser_page_data") {
        // The engine enforces this exact origin within the read itself,
        // including in the renderer. Avoid a second native round trip.
        if (args.origin !== personal.origin) throw new Error("The requested origin does not match the approved tab.");
      } else {
        await verifyPersonal();
      }
      if (name === "browser_navigate" && new URL(checkAddress(args.url)).origin !== personal.origin) {
        throw new Error("Approve the destination site before navigating there.");
      }
      if (name !== "browser_page_data" && name !== "get_browser_state") {
        const mode = personalPolicy(personal);
        const action = Object.keys(browser).find(key => browser[key] === name) ?? name;
        const decision = decideAction({
          action, inspect: action === "dialog" && args.action === "inspect",
          label: typeof args.label === "string" ? args.label : "",
          unclassified: (action === "click" || action === "double_click") &&
            !(typeof args.label === "string" && args.label),
          scoped: personalScoped(personal),
        });
        if (decision.decision === "deny") {
          throw new Error(decision.reason.startsWith("Read only") ? "This site is read-only." : decision.reason);
        }
        if (decision.decision === "ask" && name !== "browser_download") {
          const approvalScope = { target: personal.scope.tab_id, origin: personal.origin };
          if (!await approveWithRelease("Allow this browser action?", `${personal.origin} · ${action.replaceAll("_", " ")}`, signal, false, approvalScope)) {
            throw new Error("Browser action approval was denied or unavailable.");
          }
          if (personalPolicy(personal, true) !== mode) throw new Error("The site policy changed. Observe the tab again.");
          await verifyPersonal();
        }
      }
    } else if (name.startsWith("browser_") && name !== "browser_prepare" && name !== "browser_download") {
      // Native-engine browser tabs that are neither personal (handled above)
      // nor managed (routed elsewhere) still pass the global approval mode.
      const action = Object.keys(browser).find(key => browser[key] === name) ?? name;
      const label = typeof args.label === "string" ? args.label : "";
      const decision = decideAction({ action, label,
        unclassified: (action === "click" || action === "double_click") && !label,
        sensitive: args.include_values === true });
      if (decision.decision === "deny") throw new Error(decision.reason);
      if (decision.decision === "ask") {
        if (!await approveWithRelease("Allow this browser action?",
          `${action.replaceAll("_", " ")} in a native browser tab`, signal)) {
          throw new Error("Browser action approval was denied or unavailable.");
        }
        control?.assertRunning();
      }
    }
    if (!name.startsWith("browser_") && !["list_windows", "list_apps", "get_window_state", "get_browser_state", "end_session"].includes(name)) {
      control?.assertDesktopInputAllowed();
    }
    if (name === "browser_download") {
      if (typeof args.destination_root !== "string" || !isAbsolute(args.destination_root)) {
        throw new Error("Choose an absolute destination directory.");
      }
      const details = await lstat(args.destination_root);
      const destination = await realpath(args.destination_root);
      const normalized = path => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
      if (!details.isDirectory() || normalized(destination) !== normalized(args.destination_root)) {
        throw new Error("Choose the destination directory directly.");
      }
      const downloadDecision = decideAction({ action: "download",
        scoped: personal ? personalScoped(personal) : null });
      if (downloadDecision.decision === "deny") {
        throw new Error(downloadDecision.reason.startsWith("Read only") ? "This site is read-only." : downloadDecision.reason);
      }
      if (downloadDecision.decision === "ask" &&
        !await approveWithRelease("Allow this download?",
          `Save one file from ${personal?.origin ?? "the selected browser tab"} to ${destination}`, signal, false,
          personal ? { target: personal.scope.tab_id, origin: personal.origin } : undefined)) {
        throw new Error("Download approval was denied or unavailable.");
      }
      signal?.throwIfAborted();
      control?.assertRunning();
      if (personal && personalPolicy(personal, true) === "read-only") throw new Error("This site is read-only.");
      await verifyPersonal?.();
      if (await realpath(destination) !== destination) throw new Error("The approved destination changed.");
      args = { ...args, destination_root: destination };
    }
    const schema = (await driver.ready()).get(name)?.inputSchema;
    const { label: _hostLabel, ...forwardArgs } = args;
    const sessionArgs = schema?.properties?.session ? { session } : {};
    const guardedClipboard = name === "clipboard_write" && !!schema?.properties?.expected_sequence;
    // clipboard_write clobbers the user's clipboard: remember the prior
    // structured text and sequence number (best-effort, direct driver read)
    // so it can be put back shortly after only if nobody else touched it.
    const clipboardEntryOf = call => {
      if (!call || call.isError) return null;
      const structured = call.structuredContent;
      if (!structured || structured.status === "refused" || structured.ok === false) return null;
      const sequence = typeof structured.sequence === "number" ? structured.sequence
        : typeof structured.clipboard_sequence === "number" ? structured.clipboard_sequence : undefined;
      const text = [structured.text, structured.content, structured.clipboard_text, structured.value]
        .find(value => typeof value === "string");
      return { text, sequence, restorable: !hasNonTextClipboardFormats(structured) };
    };
    const readClipboard = async readSignal => {
      try {
        const readSchema = (await driver.ready()).get("clipboard_read")?.inputSchema;
        const readArgs = {
          ...(readSchema?.properties?.session ? { session } : {}),
          ...(readSchema?.properties?.include_text ? { include_text: true } : {}),
        };
        return clipboardEntryOf(await driver.call("clipboard_read", readArgs, readSignal));
      } catch { return null; }
    };
    const writeClipboard = async (clipboardText, sequence) => {
      if (guardedClipboard && !Number.isInteger(sequence)) return;
      const written = await driver.call("clipboard_write", {
        text: clipboardText, ...sessionArgs, ...(guardedClipboard ? { expected_sequence: sequence } : {}),
      }, signal);
      if (written.isError || written.structuredContent?.status === "refused" ||
        written.structuredContent?.ok === false) throw new Error("Clipboard restore failed.");
    };
    const priorEntry = name === "clipboard_write" && typeof args.text === "string"
      ? await readClipboard(signal) : null;
    if (guardedClipboard && Number.isInteger(priorEntry?.sequence) && forwardArgs.expected_sequence === undefined) {
      forwardArgs.expected_sequence = priorEntry.sequence;
    }
    let result = await driver.call(name, { ...forwardArgs, ...sessionArgs }, signal);
    if (personal && result.isError && isStaleBindingRefusal(result) && await rebindPersonal()) {
      result = await driver.call(name, { ...forwardArgs, ...personal.scope, ...sessionArgs }, signal);
    }
    const data = result.structuredContent;
    const failed = !!(result.isError || data?.status === "refused" || data?.ok === false);
    if (name === "clipboard_write" && !failed && priorEntry?.restorable && typeof priorEntry.text === "string") {
      const writtenText = args.text;
      const writtenSequence = typeof data?.sequence === "number" ? data.sequence
        : typeof data?.clipboard_sequence === "number" ? data.clipboard_sequence : undefined;
      if (!guardedClipboard || Number.isInteger(writtenSequence)) {
        const timer = setTimeout(() => {
          void restoreClipboardIfUnchanged({
            read: () => readClipboard(signal), write: writeClipboard,
            prior: priorEntry.text, written: writtenText,
            writtenSequence, signal,
          });
        }, 1500);
        timer.unref?.();
      }
    }
    if (name === "browser_download" && !failed) {
      const downloadId = data?.download_id ?? `local-${Date.now()}`;
      downloadsJournal.set(downloadId, { id: downloadId, state: "complete",
        filename: data?.filename ? resolve(args.destination_root, data.filename.split(/[\\/]/).pop()) : args.destination_root,
        destination_root: args.destination_root, origin: personal?.origin ?? null,
        bytes: data?.bytes ?? null, at: Date.now() });
      if (downloadsJournal.size > 50) downloadsJournal.delete(downloadsJournal.keys().next().value);
    }
    // Discard results if the tab left its authorized origin during the request.
    // Private page-data operations already attest inside the engine.
    // Closing is authorized and scoped before dispatch. A successful close destroys
    // the binding, so asking the closed tab to prove its origin cannot succeed.
    // A renderer blocked by an open dialog cannot answer a fresh origin probe.
    const openedDialog = name === "browser_click" && data?.dialog?.present === true;
    if (!failed && verifyPersonal && !openedDialog && !["browser_page_data", "browser_close_tab"].includes(name)) {
      await verifyPersonal();
    }
    return { result, data, failed };
  }

  function describeFailure({ result, data }) {
    const refusal = data?.refusal;
    const message = [refusal?.message ?? result.content.find(part => part.type === "text")?.text ?? "Driver request failed.",
      refusal?.hint ?? data?.hint].filter(Boolean).join(" ");
    return fail(refusal?.code ?? data?.code ?? "driver_error",
      /minimi[sz]ed|iconic/i.test(message)
        ? `${message} The window may be minimized; restore it, then observe again.` : message);
  }

  function findTarget(handle, kind) {
    const target = targets.get(handle);
    if (!target || (kind && target.kind !== kind)) throw new Error("Unknown target. Use find for a current handle.");
    if (!target.managed && target.generation !== driver.generation) {
      targets.delete(handle);
      throw new Error("The engine reconnected. Use find to obtain a new target.");
    }
    return target;
  }

  function managedTabs(session, pages) {
    return pages.map(({ page, ...info }) => {
      for (const [handle, existing] of targets) {
        if (existing.managed === session && existing.page === page) return { target: handle, ...info };
      }
      const handle = `b${++next}`;
      targets.set(handle, { kind: "tab", managed: session, page });
      return { target: handle, ...info };
    });
  }

  async function closeBrowsers() {
    const active = [...browsers.values()];
    browsers.clear();
    await Promise.all(active.map(browser => browser.close()));
  }

  async function managedCall(target, name, args, signal) {
    control?.assertRunning();
    const managed = browsers.get(target.managed);
    if (!managed) throw new Error("Managed browser session ended.");
    const result = await managed.run(target.page, name, args, signal);
    if (name.startsWith("browser_record_")) control?.cue();
    if (name === "browser_handoff") control?.cue("beacon");
    if (name === "click") control?.cue("tick");
    if (name === "browser_tabs") return text({ tabs: managedTabs(target.managed, result) });
    if (name === "browser_new_tab") return text(managedTabs(target.managed, [result])[0]);
    return text(result);
  }

  function remember(kind, scope) {
    for (const [handle, target] of targets) {
      if (target.generation === driver.generation && target.kind === kind && JSON.stringify(target.scope) === JSON.stringify(scope)) return handle;
    }
    const handle = `${kind === "window" ? "w" : "b"}${++next}`;
    targets.set(handle, { kind, scope, generation: driver.generation });
    return handle;
  }

  function windows(rows, limit) {
    return rows.slice(0, limit).map(({ pid, window_id, app_name, title }) => {
      const target = remember("window", { pid, window_id });
      targets.get(target).app = app_name;
      return { target, pid, window_id, app: app_name, title };
    });
  }

  async function observe({ target: handle, query, continuation, changes, limit, full }, signal) {
    const target = findTarget(handle);
    if (target.managed) {
      if (continuation) return fail("unsupported_continuation", "Use a query to narrow a managed browser observation.");
      const data = await browsers.get(target.managed).snapshot(target.page, { query, limit, full }, signal);
      if (data.unchanged) return text("Unchanged");
      return text([
        [data.page.title, data.page.url].filter(Boolean).join(" | "),
        data.outline || "No visible matches.",
        !data.snapshot.complete && "Partial observation. Use a narrower query.",
      ].filter(Boolean).join("\n"));
    }
    const web = target.kind === "tab";
    const recorder = !web && target.recorder;
    const params = web
      ? { snapshot_format: "semantic_v2", ...(continuation ? { continuation } : {}) }
      : { include_screenshot: false, max_elements: limit ?? 60,
        ...(recorder ? { tree_format: "elements" } :
          changes && target.nativeSnapshot && query === target.lastQuery ? { since: target.nativeSnapshot } : {}) };
    if (continuation && !web) throw new Error("Continuation is only available for browser observations.");
    const call = await invoke(web ? "get_browser_state" : "get_window_state",
      { ...target.scope, ...params, ...(query ? { query } : {}) }, signal);
    if (call.failed) return describeFailure(call);
    const data = call.data;
    if (web) {
      target.snapshot = data.snapshot?.id;
      const recording = scopedRecording(target);
      try { recording?.observe(data.page?.url, data.refs); }
      catch {
        if (recording) {
          target.lastRecording = recording.status();
          delete target.personalRecording;
        }
      }
      const heading = [data.page?.title, data.page?.url].filter(Boolean).join(" | ");
      const footer = data.snapshot?.continuation
        ? `Continue with ${data.snapshot.continuation}`
        : data.snapshot?.complete === false ? "Partial observation. Use a narrower query." : "";
      const refs = (data.refs ?? []).map(({ ref, role, name, actions }) =>
        `${ref} ${role}${name ? ` ${JSON.stringify(name)}` : ""} (${actions.join(",")})`);
      let outline = data.outline;
      if (!query && !continuation && data.snapshot?.complete) {
        const full = `URL: ${data.page?.url ?? ""}\n\n${outline}`;
        if (changes) outline = outlineDelta(target.outline, full, { refsStable: false }) ?? outline;
        target.outline = full;
      } else {
        target.outline = undefined;
      }
      return text([heading, outline, refs.length && ["Current action refs", ...refs].join("\n"),
        footer].filter(Boolean).join("\n") || "Empty page.");
    }
    target.nativeSnapshot = data.snapshot_id;
    target.lastQuery = query;
    if (recorder) {
      recorder.observe(data.elements);
      const rows = (data.elements ?? []).map(({ element_token, role, label }) =>
        `${element_token} ${role}${label ? " " + JSON.stringify(label) : ""}`);
      return text(rows.join("\n") || "No elements matched.");
    }
    return text([
      `Refs: ${data.snapshot_id}:<row>`,
      data.tree_markdown ?? call.result.content.find(part => part.type === "text")?.text,
      data.elements_complete === false ? "Partial observation. Use a narrower query." : "",
    ].filter(Boolean).join("\n"));
  }

  async function mixedTarget(slot, locator, signal, query = locator?.label) {
    const selected = findTarget(slot.target, slot.kind === "app" ? "window" : "tab");
    if (selected.kind === "window") {
      const state = await invoke("get_window_state", {
        ...selected.scope, tree_format: "elements", include_screenshot: false,
        max_elements: query ? 100 : 1, ...(query ? { query } : {}),
      }, signal);
      if (state.failed || !state.data?.app_name || appKey(state.data.app_name) !== appKey(slot.app)) {
        throw new Error(`The selected window could not be confirmed as ${slot.app}.`);
      }
      return { selected, rows: state.data.elements ?? [], complete: !state.data.truncated };
    }
    if (selected.managed) {
      const managed = browsers.get(selected.managed);
      if (managed?.tabInfo(selected.page)?.origin !== slot.origin) throw new Error("The selected tab is not on the expected site.");
      if (!query) return { selected };
      const page = await managed.snapshot(selected.page, { query, full: true, limit: 100 }, signal);
      if (safeOrigin(page.page.url) !== slot.origin) throw new Error("The selected tab changed during observation.");
      return { selected, rows: page.refs, outline: page.outline, complete: page.snapshot.complete };
    }
    const approved = approvalFor(selected);
    if (approved?.origin !== slot.origin) throw new Error("Share a tab on the expected site before running this workflow.");
    const read = await invoke(query ? "get_browser_state" : "browser_page_data", {
      ...selected.scope,
      ...(query ? { snapshot_format: "semantic_v2", query } : { kind: "origin", origin: slot.origin }),
    }, signal);
    if (read.failed || safeOrigin(query ? read.data.page?.url : read.data.origin) !== slot.origin) {
      throw new Error("The selected personal tab could not be verified.");
    }
    if (query) selected.snapshot = read.data.snapshot?.id;
    return { selected, rows: read.data.refs ?? [], outline: read.data.outline, complete: read.data.snapshot?.complete };
  }

  const matchesLocator = (row, locator) =>
    (row.label ?? row.name) === locator.label && (!locator.role || row.role === locator.role);

  async function prepareMixedStep(slot, step, interpolate, signal) {
    control?.assertRunning();
    const { selected, rows, complete } = await mixedTarget(slot, step.locator, signal);
    if (step.action === "wait") {
      return async () => {
        const query = step.locator?.label ?? interpolate(step.text);
        await delay(step.ms ?? 0, undefined, { signal });
        if (!query) return;
        const deadline = Date.now() + (step.timeout_ms ?? 5000);
        do {
          const state = await mixedTarget(slot, step.locator, signal, query);
          const present = step.locator ? state.rows.some(row => matchesLocator(row, step.locator)) :
            (state.outline?.includes(query) ||
              state.rows.some(row => [row.label, row.name, row.value].some(value => typeof value === "string" && value.includes(query))));
          if (step.gone ? !present && state.complete : present) return;
          if (Date.now() < deadline) await delay(100, undefined, { signal });
        } while (Date.now() < deadline);
        throw new Error("The expected state could not be confirmed before the wait timed out.");
      };
    }
    if (step.action === "extract_table") {
      return async () => {
        const index = step.table_index ?? 0;
        let data;
        if (selected.managed) {
          const managed = browsers.get(selected.managed);
          data = await managed.run(selected.page, "browser_tables", { limit: index + 1 }, signal);
          if (managed.tabInfo(selected.page)?.origin !== slot.origin) throw new Error("The site changed during extraction.");
        } else {
          const result = await invoke("browser_page_data",
            { ...selected.scope, kind: "tables", origin: slot.origin, limit: index + 1 }, signal);
          if (result.failed) throw new Error("The personal tab could not return a table.");
          data = result.data.data;
        }
        const table = (data?.tables ?? data)?.[index];
        if (!Array.isArray(table?.rows) || !table.rows.every(Array.isArray)) throw new Error("No table matches the requested index.");
        const matrix = table.headers?.length ? [table.headers, ...table.rows] : table.rows;
        const tsv = matrix.map(row => row.map(cell => String(cell).replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
        if (tsv.length > 65_536) throw new Error("The table exceeds the workflow output limit.");
        return { tsv, text: tsv };
      };
    }
    let ref = step.ref;
    if (step.locator) {
      const found = rows.filter(row => matchesLocator(row, step.locator));
      if (!complete || found.length !== 1) throw new Error("Expected one exact matching control in a complete observation.");
      ref = found[0].element_token ?? found[0].ref;
      if (!ref) throw new Error("The matching control has no current action reference.");
    }
    const value = interpolate(step.value ?? step.text ?? (step.input ? "{{input}}" : undefined));
    const url = interpolate(step.url);
    if (step.action === "navigate" && safeOrigin(url) !== slot.origin) throw new Error("The destination must stay on the approved site.");
    const action = selected.kind === "tab" && step.action === "set" ? "type" : step.action;
    const args = {
      ...(step.locator && { label: step.locator.label }),
      ...(step.delivery_mode && { delivery_mode: step.delivery_mode }),
      ...(action === "set" && { value }),
      ...(action === "type" && { text: value, ...(selected.kind === "tab" && { replace: true }) }),
      ...(action === "navigate" && { url }),
      ...(action === "key" && { key: step.key }),
    };
    return async () => {
      const result = await perform(selected, { action, ref, args }, signal);
      if (result.isError) throw new Error("The target did not confirm the action.");
    };
  }

  async function perform(target, { action, ref, args }, signal) {
    if (action === "type" && args && Object.hasOwn(args, "secret")) {
      // Resolve the named secret only inside the store's consume callback;
      // results and recording detail below never carry its value.
      if (target.managed) {
        if (!ref) return fail("browser_ref_stale", "Use a ref from the current observation of this tab.");
        // Managed resolution stays inside the browser
        // (browser_secret_fill -> useSecret on a password field).
        return managedCall(target, "browser_secret_fill", { ref, name: args.secret }, signal);
      }
      if (target.kind !== "tab") {
        return fail("unsupported_action", "Secret typing is only available on browser tabs.");
      }
      if (!ref || !currentRef(target, ref)) return fail("browser_ref_stale", "Use a ref from the current observation of this tab.");
      const approved = personalTabs.get(`${target.scope.target_id}:${target.scope.tab_id}`);
      if (!approved) return fail("personal_scope_required", "Choose a tab on an approved personal site.");
      let call;
      try {
        await useSecret(secretName.parse(args.secret), approved.origin, async plaintext => {
          call = await invoke("browser_type", { ...target.scope, ref, text: plaintext }, signal);
        });
      } catch (error) {
        return fail("secret_unavailable", error.message);
      }
      if (!call) return fail("secret_unavailable", "This secret could not be used.");
      if (call.failed) return describeFailure(call);
      const recording = scopedRecording(target);
      try { recording?.capture("type", ref, undefined, {}); }
      catch {
        target.lastRecording = recording.status();
        delete target.personalRecording;
      }
      return text("Secret filled");
    }
    if (target.managed) {
      if (action === "pdf") return managedCall(target, "browser_pdf", {}, signal);
      if (!managedActions.includes(action)) return fail("unsupported_action", "Choose a managed action from tools.");
      return managedCall(target, action, { ...args, ...(ref && { ref }) }, signal);
    }
    const web = target.kind === "tab";
    if (web && action === "pdf") {
      const parsed = destinationPathSchema.parse(args ?? {});
      const call = await invoke("browser_pdf", { ...target.scope, destination_path: parsed.destination_path }, signal);
      return call.failed ? describeFailure(call) : text(call.data ?? { destination_path: parsed.destination_path });
    }
    if (web && ["back", "forward", "reload"].includes(action)) {
      const expression = action === "reload" ? "location.reload()" : `history.${action}()`;
      const call = await invoke("browser_evaluate", { ...target.scope, expression }, signal);
      return call.failed ? describeFailure(call) : text("Done");
    }
    if (web && action === "check") {
      if (!ref || !currentRef(target, ref)) return fail("browser_ref_stale", "Use a ref from the current observation of this tab.");
      const want = args.checked !== false;
      const checkedState = data => {
        const match = JSON.stringify(data ?? {}).match(/"checked"\s*:\s*(true|false)/);
        return match ? match[1] === "true" : undefined;
      };
      let call = await invoke("browser_click", { ...target.scope, ref }, signal);
      if (call.failed) return describeFailure(call);
      if (checkedState(call.data) !== undefined && checkedState(call.data) !== want) {
        call = await invoke("browser_click", { ...target.scope, ref }, signal);
        if (call.failed) return describeFailure(call);
      }
      return text("Done");
    }
    const name = supported(web ? browser : desktop, action);
    if (!name) return fail("unsupported_action", `Available actions: ${Object.keys(web ? browser : desktop).join(", ")}`);
    const params = { ...args };
    const focusWindow = web ? approvalFor(target)?.window : target.scope;
    const explicitForeground = !!focusWindow && params.delivery_mode === "foreground";
    for (const key of ["session", "pid", "window_id", "target_id", "tab_id", "target"]) delete params[key];
    if (ref) params[web ? "ref" : "element_token"] = ref;
    if (web) {
      for (const reference of [params.ref, params.destination_ref]) {
        if (reference !== undefined && !currentRef(target, reference)) {
          return fail("browser_ref_stale", "Use a ref from the current observation of this tab.");
        }
      }
      if (action === "navigate") target.snapshot = undefined;
      if (action === "upload") {
        // Forward the resolved paths, not the caller's forms: the engine's
        // browser_set_input_files requires absolute regular files, while
        // ~/, %VAR%, globs, directories and download:N only resolve here.
        // (Managed upload forwards its verified paths the same way.)
        try { params.files = (await resolveFiles(params.files ?? [],
          { downloads: downloadId => downloadsJournal.get(downloadId) })).map(file => file.path); }
        catch (error) { return fail("invalid_upload", error.message); }
      }
    }
    let call;
    let savedPriorFocus = null;
    if (explicitForeground) {
      const { foreground } = await nativeFocus(signal);
      const focusDecision = preSendFocusDecision({
        expected: focusWindow, current: foreground,
        control: { stopped: signal?.aborted },
      });
      if (focusDecision.decision === "stop") return fail("cancelled", "Focus acquisition cancelled.");
      if (focusDecision.decision === "reacquire") {
        savedPriorFocus = foreground ?? null;
        const brought = await invoke("bring_to_front", { ...focusWindow }, signal);
        if (brought.failed) return describeFailure(brought);
      }
    }
    try {
      call = await invoke(name, { ...params, ...target.scope }, signal);
      // Stale element_token retry (desktop only, once): only retry when the
      // engine confirmed a pre-delivery refusal. When the outcome is uncertain
      // (e.g. timeout after dispatch), stop and report uncertain without retry.
      const retryable = new Set(["click", "double_click", "right_click", "set_value"]);
      const writeActions = new Set([...retryable, "type_text", "press_key", "hotkey", "drag", "scroll"]);
      if (!web && call.failed && isRefusalBeforeDelivery(call) && retryable.has(name) &&
        params.element_token && typeof args?.label === "string" && args.label) {
        const original = call;
        try {
          const state = await invoke("get_window_state",
            { ...target.scope, tree_format: "elements", include_screenshot: false, max_elements: 200 }, signal);
          const matches = !state.failed ? (state.data?.elements ?? []).filter(element =>
            element.label === args.label && typeof element.element_token === "string" && element.element_token) : [];
          if (matches.length === 1) {
            params.element_token = matches[0].element_token;
            call = await invoke(name, { ...params, ...target.scope }, signal);
            if (call.failed) return describeFailure(call);
          } else {
            return describeFailure(original);
          }
        } catch {
          return describeFailure(original);
        }
      } else if (!web && call.failed && writeActions.has(name) && !isRefusalBeforeDelivery(call)) {
        const detail = call.data?.refusal?.message ?? call.result?.content?.find(part => part.type === "text")?.text ?? "Request failed after dispatch.";
        return fail("uncertain_outcome", `Outcome uncertain — do not blindly retry. Observe the window to verify before continuing. (${detail})`);
      }
    } finally {
      if (explicitForeground && savedPriorFocus && !signal?.aborted) {
        try {
          const { windows, foreground } = await nativeFocus(signal);
          if (sameFocus(foreground, focusWindow)) {
            const restore = restoreFocusDecision({
              savedWindow: savedPriorFocus, current: foreground,
              savedValid: windows.some(window => sameFocus(window, savedPriorFocus)),
              pendingInput: false, control: { stopped: signal?.aborted },
            });
            if (restore.decision === "restore") await invoke("bring_to_front", restore.window, signal);
          }
        } catch {}
      }
    }
    if (call.failed) return describeFailure(call);
    if (!web) target.recorder?.capture(action, params.element_token, params);
    if (web) {
      const recording = scopedRecording(target);
      try { recording?.capture(action, params.ref, params.url, params); }
      catch {
        target.lastRecording = recording.status();
        delete target.personalRecording;
      }
    }
    if (action === "click") control?.cue("tick");
    const outcome = call.data?.outcome;
    if (name === "browser_dialog") return text(call.data);
    if (name === "browser_download" || outcome || call.data?.dialog || call.data?.warning) {
      return { content: call.result.content.filter(part => part.type === "text") };
    }
    return text("Done");
  }

  function currentRef(target, reference) {
    return typeof reference === "string" && !!target.snapshot && reference.split(":")[0] === target.snapshot;
  }

  async function nativeFocus(signal) {
    const result = await invoke("list_windows", {}, signal);
    const windows = result.failed ? [] : result.data.windows ?? [];
    const active = windows.find(window => window.is_foreground === true && window.pid && window.window_id);
    return { windows, foreground: active ? { pid: active.pid, window_id: active.window_id } : null };
  }

  register("find", "Find Windows apps, windows or browser tabs. Bind a browser window before using page tools.", {
    kind: z.enum(["apps", "windows", "tabs"]), query: id.optional(), window: id.optional(),
    limit: z.number().int().min(1).max(100).default(20),
  }, async ({ kind, query, window, limit }, signal) => {
    if (kind === "tabs") {
      if (!window || browsers.has(window)) {
        const sessions = window ? [[window, browsers.get(window)]] : [...browsers.entries()];
        const tabs = (await Promise.all(sessions.map(async ([session, managed]) => managedTabs(session, await managed.tabs())))).flat();
        return text({ total: tabs.length, tabs: tabs.slice(0, limit) });
      }
      const windowScope = findTarget(window, "window").scope;
      const personal = livePersonalGrant(`${windowScope.pid}:${windowScope.window_id}`);
      const call = await invoke("get_browser_state", windowScope, signal);
      if (call.failed) return describeFailure(call);
      const data = call.data;
      const tabOrigin = url => {
        try { return new URL(checkAddress(url)).origin; }
        catch { return null; }
      };
      const tabs = data.tabs.filter(({ url }) => {
        try { return !personal || personal.origins.has(tabOrigin(url)); }
        catch { return false; }
      });
      return text({ total: tabs.length, tabs: tabs.slice(0, limit).map(({ tab_id, title, url, active }) => {
        const scope = { target_id: data.target_id, tab_id };
        const origin = tabOrigin(url);
        if (personal) personalTabs.set(`${scope.target_id}:${scope.tab_id}`, {
          origin, scope, window: windowScope, generation: personal.generation, readOnly: personal.origins.get(origin),
        });
        return { target: remember("tab", scope), title, url, active };
      }) });
    }
    const call = await invoke(kind === "apps" ? "list_apps" : "list_windows", kind === "windows" && query ? { app: query } : {}, signal);
    if (call.failed) return describeFailure(call);
    const rules = appPolicies();
    if (kind === "windows") {
      const allowed = call.data.windows.filter(window => rules.get(appKey(window.app_name)) !== "blocked");
      return text({ total: allowed.length, windows: windows(allowed, limit) });
    }
    const apps = call.data.apps.filter(app => rules.get(appKey(app.name)) !== "blocked" &&
      (!query || app.name.toLowerCase().includes(query.toLowerCase())));
    return text({ total: apps.length, apps: apps.slice(0, limit).map(({ name, pid, running }) => ({ name, pid, running })) });
  });

  register("observe", "Get compact text and current element refs. Use a query to focus the observation.", {
    target: id, query: id.optional(), continuation: id.optional(),
    limit: z.number().int().min(1).max(100).optional(), full: z.boolean().optional(),
  }, observe);

  register("act", "Act on a window or tab using the latest ref and tool-specific arguments. Discover actions with tools.", {
    target: id, ...step.shape,
  }, ({ target, ...action }, signal) => perform(findTarget(target), action, signal));

  register("run", "Run actions in order and stop at first failure. A step can override the default target.", {
    target: id, steps: z.array(step.extend({ target: id.optional() })).min(1).max(30), observe: z.boolean().default(true),
  }, async ({ target, steps, observe: after }, signal) => {
    const selected = findTarget(target);
    let completed = 0;
    for (const action of steps) {
      signal.throwIfAborted();
      let result;
      try {
        result = await perform(action.target ? findTarget(action.target) : selected, action, signal);
      } catch (error) {
        result = fail("step_error", error.message);
      }
      if (result.isError) return { ...result, content: [...text(`${completed}/${steps.length} completed. Stop and re-observe before retrying.`).content, ...result.content] };
      ++completed;
    }
    const result = text(`${completed}/${steps.length} completed`);
    if (!after) return result;
    try {
      const state = await observe({ target, changes: true }, signal);
      return { ...state, content: [...result.content, ...state.content] };
    } catch (error) {
      return { ...result, isError: true, content: [...result.content, ...text(`Observation failed: ${error.message}`).content] };
    }
  });

  register("wait", "Verify desktop predicates or wait for visible text in a tab (or its disappearance with gone).", {
    target: id, expect: z.array(obj).min(1).optional(), text: id.optional(), ref: id.optional(),
    gone: z.boolean().optional(),
    timeout_ms: z.number().int().min(1).max(60000).optional(),
  }, async ({ target, expect, text: expected, ref, gone, timeout_ms }, signal) => {
    const selected = findTarget(target);
    if (selected.kind === "tab") {
      if ((!expected && !ref) || expect) return fail("invalid_condition", "Pass text or a ref for a browser tab.");
      if (selected.managed) {
        try {
          await browsers.get(selected.managed).wait(selected.page,
            { text: expected, ref, gone: !!gone, timeout_ms: timeout_ms ?? 5000 }, signal);
          return text(gone ? "Matched" : "Gone");
        } catch (error) {
          if (error.name !== "TimeoutError") throw error;
          const what = ref ? "The referenced element" : "The requested text";
          return fail("timeout", gone ? `${what} did not disappear.` : `${what} did not appear.`);
        }
      }
      if (!expected) return fail("invalid_condition", "Pass text for a personal browser tab; refs are only supported on managed tabs.");
      const deadline = Date.now() + (timeout_ms ?? 5000);
      do {
        const observed = await invoke("get_browser_state", { ...selected.scope, snapshot_format: "semantic_v2", query: expected }, signal);
        if (observed.failed) return describeFailure(observed);
        selected.snapshot = observed.data.snapshot?.id;
        selected.outline = undefined;
        const present = observed.data.outline.includes(expected);
        if (present !== !!gone) return text(gone ? "Matched" : "Gone");
        if (Date.now() < deadline) await delay(Math.min(250, deadline - Date.now()), undefined, { signal });
      } while (Date.now() < deadline);
      return fail("timeout", gone ? "The requested text did not disappear." : "The requested text did not appear.");
    }
    if (!expect || expected) return fail("invalid_condition", "Pass expect for a Windows window.");
    const { scope } = selected;
    const call = await invoke("verify_state", { ...scope, expect, ...(timeout_ms ? { timeout_ms } : {}) }, signal);
    return call.failed ? describeFailure(call) : text(call.data ?? call.result.content);
  });

  register("capture", "Capture an image of one bound window or tab.", {
    target: id, max_dimension: z.number().int().min(128).max(2048).default(1024),
  }, async ({ target, max_dimension }, signal) => {
    const { kind, scope, managed, page } = findTarget(target);
    if (managed) return { content: [await browsers.get(managed).capture(page, max_dimension)] };
    const web = kind === "tab";
    const call = await invoke(web ? "get_browser_state" : "get_window_state", {
      ...scope, include_screenshot: true, max_image_dimension: max_dimension,
      ...(web ? { include_snapshot: false, screenshot_format: "jpeg" } : { include_accessibility_tree: false }),
    }, signal);
    if (call.failed) return describeFailure(call);
    const images = call.result.content.filter(part => part.type === "image");
    return images.length ? { content: images } : fail("capture_unavailable", "Driver returned no image.");
  });

  register("tools", "Discover browser and desktop capabilities or get one detailed argument schema.", {
    group: z.enum(["desktop", "browser", "flows", "help"]).optional(), name: id.optional(),
  }, async ({ group, name }) => {
    if (name === "browser_session") return text({
      managed: managedSessionSchema,
      native: "Mode temporary, dedicated or personal. Personal requires an exact window and origin (or origins). Answer any browser-owned prompts.",
    });
    if (name && Object.hasOwn(librarySchemas, name)) return text(librarySchemas[name]);
    if (name && Object.hasOwn(desktopRoutineSchemas, name)) return text(desktopRoutineSchemas[name]);
    if (name && Object.hasOwn(desktopRecordingSchemas, name)) return text(desktopRecordingSchemas[name]);
    if (name && Object.hasOwn(flowSchemas, name)) return text(flowSchemas[name]);
    if (name && Object.hasOwn(requestSchemas, name)) return text(requestSchemas[name]);
    if (name && Object.hasOwn(managedSchemas, name) && (group === "browser" || managedCapabilities.includes(name))) {
      return text({ backend: "managed", input: managedSchemas[name],
        ...(Object.hasOwn(personalCapabilities, name) ? { personal: personalCapabilities[name] } : {}) });
    }
    const names = [...Object.values(groups).flat(), ...Object.values(desktop), ...Object.values(browser), "verify_state",
      "browser_install_userscript", "browser_remove_userscript"];
    if (name) {
      const schema = names.includes(name) && (await driver.ready()).get(name);
      return schema ? text(schema) : fail("unknown_tool", "Choose a name from tools.");
    }
    if (group === "flows") return text({ tools: flowCommands });
    return text(group ? {
      actions: group === "desktop" ? desktop : group === "browser" ? browser : {},
      tools: group === "desktop" ? [...groups.desktop, ...Object.keys(desktopRoutineSchemas), ...Object.keys(desktopRecordingSchemas)] : groups[group],
      ...(group === "browser" ? {
        sessions: ["dedicated", "temporary", "personal", "end_session"],
        managed: { actions: managedActions, tools: [...managedCapabilities, ...libraryTools] },
        personal: Object.keys(personalCapabilities),
        requests: Object.keys(requestSchemas),
      } : {}),
    } : { groups: [...Object.keys(groups), "flows"] });
  });

  async function desktopRecord(selected, name, args, signal) {
    if (!Object.hasOwn(desktopRecordingSchemas, name)) throw new Error("Unsupported desktop recording command.");
    if (name === "desktop_record_start") {
      if (selected.recorder) throw new Error("Stop the current recording first.");
      const state = await invoke("get_window_state", { ...selected.scope, include_screenshot: false, max_elements: 1 }, signal);
      if (state.failed) throw new Error("The application window could not be inspected.");
      const recorder = new DesktopRecorder(state.data.app_name);
      const result = await recorder.command(name, args);
      selected.recorder = recorder;
      return text(result);
    }
    if (!selected.recorder) throw new Error("Start a recording for this window first.");
    const result = await selected.recorder.command(name, args);
    if (name === "desktop_record_stop") {
      selected.desktopDraft = result;
      delete selected.recorder;
    }
    return text(result);
  }

  register("call", "Call a discovered capability. Use browser_session to open a session. Managed profiles support advanced tools. Use end_session to release resources.", {
    name: id, target: id.optional(), args: obj.optional(),
  }, async ({ name, target, args = {} }, signal) => {
    if (Object.hasOwn(requestSchemas, name)) {
      const { data, images = [] } = await changeRequest(name, args);
      return { content: [...text(data).content, ...images] };
    }
    if (Object.hasOwn(desktopRecordingSchemas, name)) return desktopRecord(findTarget(target, "window"), name, args, signal);
    if (name === "mixed_workflow_run") {
      const workflow = validateMixedWorkflow(args);
      for (const [name, slot] of Object.entries(workflow.targets)) {
        if (!slot.target) throw new Error(`Pass a current handle for workflow target "${name}".`);
        await mixedTarget(slot, undefined, signal);
      }
      const result = await runMixedWorkflow(workflow, {
        signal,
        prepare: (step, interpolate) => prepareMixedStep(workflow.targets[step.target], step, interpolate, signal),
        review: async run => {
          const description = workflow.steps.map(step => {
            const slot = workflow.targets[step.target];
            return `${step.action} in ${slot.app ?? slot.origin}`;
          }).join("\n");
          const approved = await workflowReview(signal, `${workflow.name}\n${description}`,
            workflow.steps.map(step => ({ action: step.action === "extract_table" ? "browser_tables" : step.action, label: step.locator?.label ?? "" })));
          return approved ? withWorkflowApproval(run) : run();
        },
      });
      return result.error ? { ...text(result), isError: true } : text(result);
    }
    if (Object.hasOwn(desktopRoutineSchemas, name)) {
      const result = await handleDesktopRoutine(name, args, async (routine, inputs) => {
        const selected = findTarget(target, "window");
        const missing = routine.steps.find(step => step.input && !Object.hasOwn(inputs, step.input));
        if (missing) throw new Error(`Pass the required input: ${missing.input}`);
        const reviewed = await workflowReview(signal,
          `${routine.name} in ${routine.app}\n${routine.steps.map(step => step.action + (step.locator ? ` ${step.locator.label}` : step.key ? ` ${step.key}` : "")).join(", ")}`,
          routine.steps.map(step => ({ action: step.action, label: step.locator?.label ?? "" })));
        const runSteps = async () => {
        let completed = 0;
        for (const step of routine.steps) {
          try {
            signal.throwIfAborted();
            control?.assertRunning();
            const state = await invoke("get_window_state", { ...selected.scope, tree_format: "elements",
              include_screenshot: false, max_elements: 100, ...(step.locator ? { query: step.locator.label } : {}) }, signal);
            if (state.failed) return { completed, checkpoint: routineCheckpoint(routine, completed), error: "Could not inspect the selected window." };
            if (state.data.app_name?.toLowerCase() !== routine.app.toLowerCase()) {
              return { completed, checkpoint: routineCheckpoint(routine, completed), error: "The selected window belongs to a different application." };
            }
            selected.recorder?.observe(state.data.elements);
            if (step.locator && state.data.truncated) return { completed, checkpoint: routineCheckpoint(routine, completed), error: "Window inspection was incomplete." };
            const matches = step.locator ? state.data.elements.filter(element =>
              element.label === step.locator.label && (!step.locator.role || step.locator.role === element.role)) : [];
            if (step.locator && matches.length !== 1) return { completed, checkpoint: routineCheckpoint(routine, completed), error: "Expected one exact matching element." };
            const result = await perform(selected, { action: step.action, ref: matches[0]?.element_token,
              args: { ...(step.locator?.label ? { label: step.locator.label } : {}),
                ...(step.action === "key" ? { key: step.key } :
                 step.action === "set" ? { value: inputs[step.input] } :
                 step.action === "type" ? { text: inputs[step.input] } : {}) } }, signal);
            if (result.isError) return { completed, checkpoint: routineCheckpoint(routine, completed), error: "An action failed. Observe the window before retrying." };
            completed++;
          } catch {
            return { completed, checkpoint: routineCheckpoint(routine, completed), error: "Routine stopped. Observe the window before retrying." };
          }
        }
        return { completed, checkpoint: routineCheckpoint(routine, completed) };
        };
        return reviewed ? withWorkflowApproval(runSteps) : runSteps();
      });
      return result.error ? { ...text(result), isError: true } : text(result);
    }
    if (libraryTools.includes(name)) {
      const watchTab = target && name === "browser_watch_run" ? findTarget(target, "tab") : undefined;
      const checkWatch = watchTab && !watchTab.managed ? async saved => {
        const call = await invoke("get_browser_state",
          { ...watchTab.scope, snapshot_format: "semantic_v2", query: saved.text }, signal);
        if (call.failed) throw new Error(describeFailure(call).content[0].text);
        return call.data.outline?.includes(saved.text) ?? false;
      } : undefined;
      return text(await browserLibrary(name, args, async script => {
        const selected = findTarget(target, "tab");
        if (!selected.managed) {
          const call = await invoke("browser_evaluate",
            { ...selected.scope, expression: String(script.code ?? "") }, signal);
          if (call.failed) throw new Error(describeFailure(call).content[0].text);
          return call.data;
        }
        return browsers.get(selected.managed).runScript(selected.page, script, signal);
      }, checkWatch));
    }
    if (flowCommands.includes(name)) {
      const tab = target ? findTarget(target, "tab") : undefined;
      const executeFlow = prefetchedFlow => dispatchFlow(name, args, tab, signal, async query => {
        if (tab.managed) return browsers.get(tab.managed).snapshot(tab.page, { query }, signal);
        const call = await invoke("get_browser_state", {
          ...tab.scope, snapshot_format: "semantic_v2", ...(query ? { query } : {}),
        }, signal);
        if (call.failed) throw new Error(describeFailure(call).content[0].text);
        tab.snapshot = call.data.snapshot?.id;
        tab.outline = undefined;
        return call.data;
      }, async action => {
        control?.assertRunning();
        const result = action.action === "browser_handoff"
          ? (tab.managed ? await managedCall(tab, action.action, action.args, signal)
            : await personalHandoff(tab, action.args, signal))
          : await perform(tab, action, signal);
        if (result.isError) throw new Error(result.content[0].text);
        if (action.action === "pdf") {
          // Hand the hub the saved-file details ({ path } on managed,
          // engine data on personal) so it can read the PDF back.
          const body = result.content?.find(part => part.type === "text")?.text;
          try { return JSON.parse(body); } catch { return { destination_path: action.args?.destination_path }; }
        }
      }, prefetchedFlow);
      let result;
      if (name === "run_flow" && tab) {
        const flow = getFlow(args.name, args.site);
        const origin = tab.managed ? "managed tab" : (personalTabs.get(`${tab.scope?.target_id}:${tab.scope?.tab_id}`)?.origin ?? "browser tab");
        const reviewed = await workflowReview(signal,
          `${flow.name} on ${flow.site} · ${origin}\n${flow.steps.map(step => step.do + (step.name ? ` ${step.name}` : step.url ? ` ${safeOrigin(step.url)}` : "")).join(", ")}`,
          flow.steps.map(step => ({ action: step.do === "open" ? "navigate" : step.do, label: step.name ?? "" })));
        const boundExecute = () => {
          const current = getFlow(args.name, args.site);
          if (current.updated !== flow.updated) {
            throw new Error("The workflow changed after review. Run it again.");
          }
          return executeFlow(current);
        };
        result = await (reviewed ? withWorkflowApproval(boundExecute) : boundExecute());
      } else {
        result = await executeFlow();
      }
      return result?.next != null ? { ...text(result), isError: true } : text(result);
    }
    if (name === "end_session") {
      if (target && browsers.has(target)) {
        resourceQueue.cancelQueuedTags([`managed:${target}`], "Session ended. Queued operation cancelled.");
        const managed = browsers.get(target);
        browsers.delete(target);
        await managed.close();
        for (const [handle, value] of targets) if (value.managed === target) targets.delete(handle);
        return text("Session ended");
      }
      resourceQueue.cancelQueuedTags(["wintether"], "Session ended. Queued operation cancelled.");
      await closeBrowsers();
      if ([...targets.values()].some(value => !value.managed)) {
        const call = await invoke("end_session", {}, signal);
        if (call.failed) return describeFailure(call);
      }
      targets.clear();
      personalTabs.clear();
      personalWindows.clear();
      userscriptIds.clear();
      control?.share(false);
      return text("Session ended");
    }
    if (name === "browser_session") {
      const mode = z.enum(["dedicated", "temporary", "personal"]).parse(args.mode);
      if (args.engine === "managed") {
        if (mode === "personal" || target) return fail("managed_profile_required", "Managed browsers use Wintether-owned profiles.");
        const managed = await ManagedBrowser.launch(args, control?.approve);
        if (ended || signal.aborted) { await managed.close(); throw new Error("Wintether session closed."); }
        const handle = `browser${++next}`;
        browsers.set(handle, managed);
        return text({ session: handle, tabs: managedTabs(handle, await managed.tabs()) });
      }
      if (mode === "personal" && !driver.personal) return fail("personal_disabled",
        "Start Wintether with --allow-personal in your MCP client, then select the exact browser window.");
      const personalScope = mode === "personal" ? findTarget(target, "window").scope : undefined;
      const approvedOrigins = personalScope ? [...new Set(z.array(z.string().url()).min(1).max(8)
        .parse(args.origins ?? [args.origin]).map(address => new URL(checkAddress(address)).origin))] : [];
      if (personalScope && (approvedOrigins.includes("null") || !(await driver.ready()).has("browser_page_data"))) {
        return fail("secure_browser_engine_required", "Use an updated engine and select a web origin.");
      }
      const deliveryMode = z.enum(["background", "foreground"]).optional().parse(args.delivery_mode);
      const windowKey = personalScope && `${personalScope.pid}:${personalScope.window_id}`;
      const currentGrant = personalScope ? livePersonalGrant(windowKey) : null;
      const newOrigins = approvedOrigins.filter(origin => !currentGrant?.origins.has(origin));
      const permission = newOrigins.length && await approveWithRelease("Share these browser sites?",
        `Allow this session to access ${newOrigins.join(", ")} in the selected signed-in browser window (process ${personalScope.pid}). Answer any prompts shown by the browser.`, signal, true,
        { target: String(personalScope.window_id), origin: newOrigins[0] });
      if (newOrigins.length && !permission) {
        return fail("approval_required", "Personal browser access was denied or unavailable.");
      }
      if (currentGrant && !newOrigins.length) {
        currentGrant.lastUsed = Date.now();
        return text("Site access ready");
      }
      // Additional origins must reach the engine grant too: re-prepare with
      // the union policy before the host map accepts them (Phase 2 engine
      // enforcement would otherwise refuse the newly approved origins).
      const unionOrigins = currentGrant
        ? [...currentGrant.origins.entries()].map(([origin, read_only]) => ({ origin, read_only }))
          .concat(newOrigins.map(origin => ({ origin, read_only: permission === "read-only" })))
        : approvedOrigins.map(origin => ({ origin, read_only: permission === "read-only" }));
      const seed = !personalScope && target ? findTarget(target, "window").scope.pid : undefined;
      const call = await invoke("browser_prepare", personalScope
        ? { ...personalScope, strategy: { kind: "existing_profile", origins: unionOrigins },
          ...(deliveryMode && { delivery_mode: deliveryMode }) }
        : { ...(seed ? { pid: seed } : {}), allow_launch: true,
          profile: mode === "dedicated" ? { mode: "isolated_named", name: "wintether" } : { mode: "isolated_new" } }, signal);
      if (call.failed) return describeFailure(call);
      if (personalScope) {
        const originMap = new Map(unionOrigins.map(entry => [entry.origin, entry.read_only]));
        personalWindows.set(windowKey, {
          origins: originMap, generation: driver.generation,
          lastUsed: Date.now(),
        });
        control?.share(true);
        try {
          const tabState = await invoke("get_browser_state", personalScope, signal);
          const tabData = !tabState.failed ? tabState.data : null;
          const matches = (tabData?.tabs ?? []).filter(tab => originMap.has(safeOrigin(tab.url)));
          if (tabData?.target_id && matches.length) {
            const registered = matches.map(({ tab_id, title, url, active }) => {
              const scope = { target_id: tabData.target_id, tab_id };
              const origin = safeOrigin(url);
              personalTabs.set(`${scope.target_id}:${scope.tab_id}`, {
                origin, scope, window: personalScope, generation: driver.generation, readOnly: originMap.get(origin),
              });
              return { target: remember("tab", scope), tab: { title, url, active } };
            });
            if (registered.length === 1) return text(registered[0]);
            return text({ selectionRequired: true, tabs: registered.map(item => ({ target: item.target, ...item.tab })) });
          }
        } catch {}
        return text(call.data?.message ?? "Ready. Use find with kind tabs and the approved window.");
      }
      const result = await invoke("list_windows", { pid: call.data.prepared_pid }, signal);
      if (result.failed) return describeFailure(result);
      return text({ pid: call.data.prepared_pid, windows: windows(result.data.windows, 20) });
    }
    if (managedCapabilities.includes(name) || ["browser_install_userscript", "browser_remove_userscript"].includes(name)) {
      const selected = findTarget(target, "tab");
      if (!selected.managed && name === "browser_handoff") return personalHandoff(selected, args, signal);
      if (!selected.managed && ["browser_record_start", "browser_record_pause", "browser_record_resume",
        "browser_record_status", "browser_record_stop"].includes(name)) {
        return personalRecord(selected, name, args, signal);
      }
      if (!selected.managed && ["browser_tables", "browser_media", "browser_storage", "browser_text", "browser_cookies"].includes(name)) {
        const scope = selected.scope;
        const approved = personalTabs.get(`${scope.target_id}:${scope.tab_id}`);
        if (!approved) return fail("personal_scope_required", "Choose a tab on an approved personal site.");
        if (name === "browser_text" && args.ref !== undefined) return fail("unsupported", "Use a page-level text excerpt in a personal tab.");
        const kind = name === "browser_tables" ? "tables" : name === "browser_media" ? "media" :
          name === "browser_text" ? "text" :
          name === "browser_cookies" ? (args.include_values === true ? "cookie-values" : "cookie-names") :
          args.key !== undefined ? "storage-value" :
          args.area === "session" ? "session-storage" : "local-storage";
        const schema = (await driver.ready()).get("browser_page_data")?.inputSchema;
        if (!schema?.properties?.kind?.enum?.includes(kind)) return fail("unsupported", "Update the native engine to use this personal browser capability.");
        if ((kind === "storage-value" || kind === "cookie-values") && approvalMode() !== "full") {
          const detail = kind === "storage-value"
            ? `${approved.origin} · storage key ${String(args.key)}` : `${approved.origin} · cookie values`;
          if (!await approveWithRelease("Read sensitive browser data?", detail, signal, false,
            { target: scope.tab_id, origin: approved.origin })) {
            return fail("approval_required", "Sensitive browser reads require tray approval.");
          }
        }
        const range = name === "browser_text" ? browserTextRangeSchema.parse(args) : {};
        const result = await invoke("browser_page_data", { ...scope, kind, origin: approved.origin,
          ...(kind === "storage-value" ? { key: String(args.key), area: args.area === "session" ? "session" : "local" } : {}),
          ...(name === "browser_text" ? { offset: range.offset, text_limit: range.limit } : { limit: args.limit }) }, signal);
        return result.failed ? describeFailure(result) :
          text(kind === "cookie-values" ? cookieValuesResult(result.data.data) : result.data.data);
      }
      if (!selected.managed && name === "browser_new_tab") {
        const parsed = newTabSchema.parse(args);
        const result = await invoke("browser_new_tab", { ...selected.scope, ...(parsed.url ? { url: parsed.url } : {}) }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_close_tab") {
        const result = await invoke("browser_close_tab", { ...selected.scope }, signal);
        if (result.failed) return describeFailure(result);
        targets.delete(target);
        personalTabs.delete(`${selected.scope.target_id}:${selected.scope.tab_id}`);
        userscriptIds.delete(`${selected.scope.target_id}:${selected.scope.tab_id}`);
        return text("Tab closed");
      }
      if (!selected.managed && name === "browser_evaluate") {
        const parsed = evaluateSchema.parse(args);
        const result = await invoke("browser_evaluate", { ...selected.scope, expression: parsed.expression }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_pdf") {
        const parsed = destinationPathSchema.parse(args);
        const result = await invoke("browser_pdf", { ...selected.scope, destination_path: parsed.destination_path }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && (name === "browser_style" || name === "browser_style_clear")) {
        const expression = name === "browser_style_clear"
          ? "(()=>{document.getElementById('__wintether_style')?.remove();return true;})()"
          : (() => { const parsed = styleSchema.parse(args);
              return `(()=>{let s=document.getElementById('__wintether_style');if(!s){s=document.createElement('style');s.id='__wintether_style';(document.head||document.documentElement).appendChild(s);}s.textContent=${JSON.stringify(parsed.css)};return true;})()`; })();
        const result = await invoke("browser_evaluate", { ...selected.scope, expression }, signal);
        return result.failed ? describeFailure(result) : text("Style applied");
      }
      if (!selected.managed && name === "browser_save_media") {
        const parsed = saveMediaSchema.parse(args);
        const approved = personalTabs.get(`${selected.scope.target_id}:${selected.scope.tab_id}`);
        if (!approved) return fail("personal_scope_required", "Choose a tab on an approved personal site.");
        const listed = await invoke("browser_page_data", { ...selected.scope, kind: "media-src", origin: approved.origin }, signal);
        if (listed.failed) return describeFailure(listed);
        const items = listed.data.data?.media ?? listed.data.data ?? [];
        const source = items.flatMap(item => [item.current_src, item.src, item.poster].filter(Boolean))
          .find(candidate => candidate === parsed.url || candidate.endsWith(parsed.url));
        if (!source) return fail("media_not_found", "No media on this tab matches that URL.");
        // Fetch from the host only after the same checks on every hop:
        // a timeout so a hanging URL cannot stall the call, literal
        // private/loopback/link-local targets refused unless they are the
        // explicitly approved origin, and redirects re-validated by hand
        // (fetch "follow" would happily land on a local address). The body
        // is counted as it streams, like the managed in-page reader.
        const MEDIA_CAP = 32 * 1024 * 1024;
        let address = checkAddress(new URL(source, `${approved.origin}/`).href);
        const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)].filter(Boolean));
        let response;
        for (let hop = 0; hop <= 5; hop++) {
          const target = new URL(address);
          if (target.origin !== approved.origin && isPrivateHost(target.hostname)) {
            return fail("media_blocked",
              `Refusing to fetch media from a local or private address (${target.hostname}).`);
          }
          response = await fetch(address, { redirect: "manual", signal: fetchSignal });
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location) break;
          if (hop === 5) return fail("media_fetch_failed", "Media URL redirected too many times.");
          address = checkAddress(new URL(location, address).href);
          response = undefined;
        }
        if (!response?.ok) return fail("media_fetch_failed", `Media request failed (${response?.status ?? "no response"}).`);
        let bytes;
        try { bytes = response.body ? await collectCapped(response.body, MEDIA_CAP) : Buffer.alloc(0); }
        catch (error) {
          if (error.code === "media_too_large") return fail("media_too_large", "Media file exceeds the 32 MB save limit.");
          throw error;
        }
        const extension = (new URL(address).pathname.match(/\.[a-z0-9]{1,5}$/i)?.[0] ?? "").toLowerCase();
        const directory = join(HOME, "artifacts");
        await mkdir(directory, { recursive: true });
        const destination = join(directory, randomUUID() + extension);
        await writeFile(destination, bytes, { flag: "wx" });
        return text({ path: destination, bytes: bytes.length });
      }
      if (!selected.managed && name === "browser_video_frame") {
        const parsed = videoFrameSchema.parse(args);
        // Index 0 keeps the whole-viewport capture. A later index mirrors
        // the managed locator screenshot by clipping the engine capture to
        // that video element: read its viewport rect (scrolling it into
        // view first, like a scroll action) and pass screenshot_clip.
        let clip;
        if (parsed.index > 0) {
          const rectCall = await invoke("browser_evaluate", { ...selected.scope,
            expression: `(()=>{const v=document.querySelectorAll('video')[${parsed.index}];if(!v)return null;v.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=v.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,viewportWidth:innerWidth,viewportHeight:innerHeight};})()` }, signal);
          if (rectCall.failed) return describeFailure(rectCall);
          const rect = rectCall.data?.result ?? rectCall.data;
          clip = videoClip(rect, { width: rect?.viewportWidth, height: rect?.viewportHeight });
          if (!clip) return fail("video_not_found", `No visible video element at index ${parsed.index} on this tab.`);
        }
        const call = await invoke("get_browser_state", { ...selected.scope, include_screenshot: true,
          include_snapshot: false, screenshot_format: "jpeg", max_image_dimension: 1024,
          ...(clip && { screenshot_clip: clip }) }, signal);
        if (call.failed) return describeFailure(call);
        const images = call.result.content.filter(part => part.type === "image");
        return images.length ? { content: images } : fail("capture_unavailable", "Driver returned no image.");
      }
      if (!selected.managed && (name === "browser_console" || name === "browser_network")) {
        const parsed = consoleNetworkSchema.parse(args);
        const result = await invoke(name, { ...selected.scope, ...parsed }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_response") {
        const parsed = responseSchema.parse(args);
        const requestId = parsed.request_id ?? String(parsed.id);
        const approved = personalTabs.get(`${selected.scope.target_id}:${selected.scope.tab_id}`);
        if (approvalMode() !== "full" && !await approveWithRelease("Read sensitive browser data?",
          `${approved?.origin ?? "approved tab"} · response body ${requestId}`, signal, false,
          approved ? { target: selected.scope.tab_id, origin: approved.origin } : undefined)) {
          return fail("approval_required", "Response bodies require tray approval.");
        }
        const result = await invoke("browser_response", { ...selected.scope, request_id: requestId }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_emulate") {
        const parsed = emulateSchema.parse(args);
        const engineArgs = { width: parsed.width, height: parsed.height, mobile: parsed.mobile,
          device_scale_factor: parsed.device_scale_factor ?? parsed.scale,
          user_agent: parsed.user_agent, timezone_id: parsed.timezone_id, reduced_motion: parsed.reduced_motion };
        for (const key of Object.keys(engineArgs)) if (engineArgs[key] === undefined) delete engineArgs[key];
        const result = await invoke("browser_emulate", { ...selected.scope, ...engineArgs }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_emulate_reset") {
        const result = await invoke("browser_emulate_reset", { ...selected.scope }, signal);
        return result.failed ? describeFailure(result) : text(result.data);
      }
      if (!selected.managed && name === "browser_install_userscript") {
        const parsed = installUserscriptSchema.parse(args);
        const result = await invoke("browser_install_userscript", { ...selected.scope, script: parsed.script }, signal);
        if (result.failed) return describeFailure(result);
        const identifier = result.data?.identifier ?? result.data?.id;
        if (identifier) {
          const key = `${selected.scope.target_id}:${selected.scope.tab_id}`;
          userscriptIds.set(key, [...(userscriptIds.get(key) ?? []), identifier]);
        }
        return text(result.data);
      }
      if (!selected.managed && name === "browser_remove_userscript") {
        const parsed = removeUserscriptSchema.parse(args);
        const key = `${selected.scope.target_id}:${selected.scope.tab_id}`;
        const tracked = userscriptIds.get(key) ?? [];
        const identifier = parsed.identifier ?? tracked[tracked.length - 1];
        if (!identifier) return fail("invalid_args", "No userscript identifier to remove.");
        const result = await invoke("browser_remove_userscript", { ...selected.scope, identifier }, signal);
        if (result.failed) return describeFailure(result);
        userscriptIds.set(key, tracked.filter(value => value !== identifier));
        return text(result.data);
      }
      if (!selected.managed && name === "browser_downloads") {
        return text([...downloadsJournal.values()].reverse());
      }
      if (!selected.managed && name === "browser_wait_download") {
        const parsed = waitDownloadSchema.parse(args);
        const deadline = Date.now() + (parsed.timeout_ms ?? parsed.timeout ?? 30000);
        const started = Date.now();
        for (;;) {
          const entry = parsed.id ? downloadsJournal.get(parsed.id)
            : [...downloadsJournal.values()].reverse().find(item => item.at >= started - 1000);
          if (entry) return text(entry);
          if (Date.now() >= deadline) return fail("timeout", "No download completed in time.");
          await delay(Math.min(250, deadline - Date.now()), undefined, { signal });
        }
      }
      if (!selected.managed) return fail("managed_required", "Start a temporary or dedicated managed browser for this capability.");
      return managedCall(selected, name, args, signal);
    }
    const approved = Object.values(groups).some(group => group.includes(name));
    if (!approved) return fail("unknown_tool", "Choose a capability from tools.");
    if (name.startsWith("browser_") && !target) return fail("target_required", "Select a browser tab from find.");
    const selected = target ? findTarget(target, name.startsWith("browser_") ? "tab" : "window") : undefined;
    const scope = selected?.scope ?? {};
    const values = { ...args };
    for (const key of ["session", "pid", "window_id", "target_id", "tab_id"]) {
      delete values[key];
    }
    if (selected?.kind === "tab" && [values.ref, values.destination_ref]
      .some(reference => reference !== undefined && !currentRef(selected, reference))) {
      return fail("browser_ref_stale", "Use a ref from the current observation of this tab.");
    }
    if (name === "browser_set_input_files" && selected?.kind === "tab" && !selected.managed) {
      // A direct call skips perform()'s validation; resolve here too so the
      // engine only ever receives absolute paths inside the upload policy.
      try { values.files = (await resolveFiles(values.files ?? [],
        { downloads: downloadId => downloadsJournal.get(downloadId) })).map(file => file.path); }
      catch (error) { return fail("invalid_upload", error.message); }
    }
    const call = await invoke(name, { ...values, ...scope }, signal);
    return call.failed ? describeFailure(call) : { content: call.result.content };
  });
  return async () => { ended = true; await closeBrowsers(); };
}
