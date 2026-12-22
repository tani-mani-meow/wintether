
import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { HOME } from "./config.js";
import { writeJsonAtomic } from "./atomic-write.js";

const pipe = "\\\\.\\pipe\\Wintether-" + createHash("sha256")
  .update(HOME.replaceAll("/", "\\").toLowerCase()).digest("hex").slice(0, 24);

// Tray -> host revocation. Only the whitelisted string fields survive;
// anything else (including a smuggled approval `allow`) is dropped so a
// revoke message can never widen access. Returns null for malformed input.
export function revokeRequest(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return null;
  if (message.type !== "revoke") return null;
  if (typeof message.id !== "string" || !message.id || message.id.length > 128) return null;
  if (typeof message.target !== "string" || !message.target || message.target.length > 512) return null;
  if (message.origin !== undefined &&
    (typeof message.origin !== "string" || message.origin.length > 512)) return null;
  return { type: "revoke", id: message.id, target: message.target,
    ...(message.origin ? { origin: message.origin } : {}) };
}

export async function dispatchRevoke(message, onRevoke) {
  const revoke = revokeRequest(message);
  if (!revoke) return null;
  if (typeof onRevoke === "function") await onRevoke(revoke);
  return revoke;
}

// ---- Progress contract (task 5B) ----
// Optional fields inside the existing state update. Older hosts simply omit
// `operations`; older trays ignore it. Labels are the caller's safe text
// (e.g. "Saving files") and are additionally sanitized here so a label can
// never carry newlines, control characters or unbounded length into the UI.
// Typed values and page content must never be passed as a label.
export const PROGRESS_PHASES = ["queued", "running", "waiting", "recovering",
  "completed", "failed", "cancelled"];
const progressPhaseSet = new Set(PROGRESS_PHASES);
const terminalPhases = new Set(["completed", "failed", "cancelled"]);

export function sanitizeProgressLabel(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ")
    .trim().slice(0, 80).trimEnd();
}

export function normalizeProgress(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { operationId, phase, completed, total } = input;
  if (typeof operationId !== "string" || !operationId || operationId.length > 128 ||
    /[\u0000-\u001F\u007F]/.test(operationId)) return null;
  if (!progressPhaseSet.has(phase)) return null;
  for (const count of [completed, total]) {
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0)) return null;
  }
  if (completed !== undefined && total !== undefined && completed > total) return null;
  const label = sanitizeProgressLabel(input.label);
  return { operationId, phase, ...(label ? { label } : {}),
    ...(completed !== undefined ? { completed } : {}),
    ...(total !== undefined ? { total } : {}) };
}

export function formatProgress(op) {
  if (!op || typeof op !== "object") return "";
  const label = sanitizeProgressLabel(op.label);
  const valid = count => Number.isSafeInteger(count) && count >= 0;
  const countText = valid(op.completed) && valid(op.total) ? `${op.completed} of ${op.total}`
    : valid(op.completed) ? `${op.completed} completed` : "";
  if (label && countText) return `${label} · ${countText}`;
  return label || countText;
}

export function createProgressTracker() {
  const live = new Map();
  const finished = new Set();
  const finishedOrder = [];
  const recentTerminal = [];
  const same = (a, b) => a.phase === b.phase && a.label === b.label &&
    a.completed === b.completed && a.total === b.total;
  return {
    apply(input) {
      const op = normalizeProgress(input);
      if (!op || finished.has(op.operationId)) return false;
      if (terminalPhases.has(op.phase)) {
        live.delete(op.operationId);
        finished.add(op.operationId);
        finishedOrder.push(op.operationId);
        if (finishedOrder.length > 128) finished.delete(finishedOrder.shift());
        recentTerminal.push(op);
        if (recentTerminal.length > 8) recentTerminal.shift();
        return true;
      }
      const existing = live.get(op.operationId);
      if (existing && same(existing, op)) return false;
      live.set(op.operationId, op);
      return true;
    },
    snapshot() {
      return [...live.values(), ...recentTerminal.filter(op => !live.has(op.operationId))]
        .map(op => ({ ...op }));
    },
    isFinished(operationId) { return finished.has(operationId); },
    clear() { live.clear(); finished.clear(); finishedOrder.length = 0; recentTerminal.length = 0; },
  };
}

// ---- Grant revocation (task 2E) ----
// A scope identifies one grant: a target handle and/or an origin. Scopes are
// normalized to bounded strings only. An unscoped (legacy) wait matches any
// revoke so revocation always fails closed for callers that pass no scope.
export function normalizeScope(scope) {
  const clean = value => typeof value === "string" && value && value.length <= 512 ? value : undefined;
  if (typeof scope === "string") { const target = clean(scope); return target ? { target } : undefined; }
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return undefined;
  const target = clean(scope.target);
  const origin = clean(scope.origin);
  if (!target && !origin) return undefined;
  return { ...(target ? { target } : {}), ...(origin ? { origin } : {}) };
}

export function revokeMatchesScope(revoke, scope) {
  if (!revoke || typeof revoke !== "object") return false;
  const normalized = normalizeScope(scope);
  if (!normalized) return true;
  const rTarget = typeof revoke.target === "string" && revoke.target ? revoke.target : undefined;
  const rOrigin = typeof revoke.origin === "string" && revoke.origin ? revoke.origin : undefined;
  if (!rTarget && !rOrigin) return false;
  if (rOrigin && normalized.origin) return rOrigin === normalized.origin;
  if (rOrigin && !normalized.origin) {
    return normalized.target ? (!rTarget || rTarget === normalized.target) : true;
  }
  if (normalized.target) return rTarget === normalized.target;
  return true;
}

export function createGrantTracker() {
  const entries = []; // { scope, controller } for each revoked grant
  const controllers = new Map(); // key -> { scope, controller }
  let anyController;
  const keyOf = scope => scope.target ? `t:${scope.target}\0${scope.origin ?? ""}` : `o:${scope.origin}`;
  const ensure = scope => {
    const key = keyOf(scope);
    let entry = controllers.get(key);
    if (!entry) { entry = { scope, controller: new AbortController() }; controllers.set(key, entry); }
    return entry.controller;
  };
  const ensureAny = () => (anyController ??= new AbortController()).signal;
  const scopeMatchesClear = (cleared, candidate) => {
    if (!cleared || !candidate) return false;
    if (cleared.origin) {
      if (candidate.origin) return candidate.origin === cleared.origin;
      return !!(cleared.target && candidate.target === cleared.target);
    }
    if (cleared.target) return candidate.target === cleared.target;
    return false;
  };
  return {
    invalidate(revoke) {
      const scope = normalizeScope(revoke);
      if (!scope || !revoke || typeof revoke !== "object") return false;
      if (entries.some(entry => entry.scope.target === scope.target &&
        entry.scope.origin === scope.origin)) return false;
      const controller = new AbortController();
      entries.push({ scope, controller });
      if (entries.length > 256) entries.shift();
      controller.abort();
      ensure(scope).abort();
      for (const entry of controllers.values())
        if (revokeMatchesScope(revoke, entry.scope)) entry.controller.abort();
      anyController?.abort();
      return true;
    },
    isRevoked(scope) { return entries.some(entry => revokeMatchesScope(entry.scope, scope)); },
    signalFor(scope, extra) {
      const normalized = normalizeScope(scope);
      const signals = [normalized ? ensure(normalized).signal : ensureAny()];
      for (const entry of entries)
        if (revokeMatchesScope(entry.scope, scope)) signals.push(entry.controller.signal);
      if (extra) signals.push(extra);
      return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    },
    clearScope(scope) {
      const normalized = normalizeScope(scope);
      if (!normalized) return false;
      let cleared = 0;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (scopeMatchesClear(normalized, entries[i].scope)) {
          entries.splice(i, 1);
          cleared++;
        }
      }
      for (const [key, entry] of [...controllers]) {
        if (scopeMatchesClear(normalized, entry.scope) && entry.controller.signal.aborted) {
          controllers.delete(key);
          cleared++;
        }
      }
      if (!entries.length && anyController?.signal.aborted) anyController = undefined;
      return cleared > 0;
    },
    clear() { entries.length = 0; controllers.clear(); anyController = undefined; },
  };
}

export function controlSession(driver, release) {
  const directory = join(HOME, "sessions");
  mkdirSync(directory, { recursive: true });
  const status = join(directory, `${process.pid}.json`);
  const pendingDirectory = join(directory, "approvals");
  mkdirSync(pendingDirectory, { recursive: true });
  const activity = [];
  let socket, active = 0, lastActivity = 0, sharing = false;
  let closed = false;
  let trayCommand;
  let describeTabs = () => [];
  let revokeHandler;
  const approvals = new Map();
  const grants = createGrantTracker();
  const progressTracker = createProgressTracker();
  let lastPublishAt = 0;
  let progressPublishTimer;
  const stopController = new AbortController();
  const stopped = () => existsSync(join(HOME, "stop"));
  const paused = () => existsSync(join(HOME, "pause"));
  const send = message => socket?.writable && !socket.connecting &&
    socket.write(JSON.stringify(message) + "\n");
  const publish = (cue, tabs) => {
    lastPublishAt = Date.now();
    const snapshot = tabs ?? describeTabs();
    send({ type: "state", pid: process.pid, active, lastActivity,
      sharing, recording: snapshot.some(tab => tab.recording), paused: paused(), activity, cue,
      operations: progressTracker.snapshot(), tabs: snapshot.slice(0, 25) });
  };
  // Coalesce frequent progress updates to at most one publish per 100 ms;
  // the trailing update is still delivered.
  const scheduleProgressPublish = () => {
    const wait = 100 - (Date.now() - lastPublishAt);
    if (wait <= 0) { publish(); return; }
    if (!progressPublishTimer) {
      progressPublishTimer = setTimeout(() => { progressPublishTimer = undefined; publish(); }, wait);
      progressPublishTimer.unref();
    }
  };
  function connect() {
    if (process.platform !== "win32" || closed || socket) return;
    const connection = createConnection(pipe);
    socket = connection;
    connection.unref();
    connection.on("error", () => {});
    connection.on("connect", () => publish());
    connection.on("close", () => {
      socket = undefined;
      progressTracker.clear();
      for (const entry of approvals.values()) entry.finish(false);
    });
    const lines = createInterface({ input: connection });
    lines.on("error", () => {});
    lines.on("line", line => {
      if (line.length > 16384) { connection.destroy(); return; }
      try {
        const message = JSON.parse(line);
        if (message.type === "tab-command" && typeof message.id === "string") {
          void Promise.resolve().then(() => trayCommand?.(message))
            .then(() => send({ type: "tab-result", id: message.id, ok: true }))
            .catch(error => send({ type: "tab-result", id: message.id, ok: false, error: error.message }));
        } else if (message?.type === "revoke") {
          // Invalidate first (grant signals abort, matching pending waits are
          // cancelled, queued work linked to grantSignal stops), then let the
          // registered handler drop references, and only then acknowledge.
          // Unscoped legacy waits match any revoke (fail closed); a scoped
          // wait for another target/origin is left running. Malformed revokes
          // are ignored here and never reach approval handling.
          const revoke = revokeRequest(message);
          if (revoke) {
            grants.invalidate(revoke);
            for (const entry of [...approvals.values()])
              if (revokeMatchesScope(revoke, entry.scope)) entry.finish(false);
            const handler = revokeHandler;
            void dispatchRevoke(revoke, handler)
              .then(() => send(handler
                ? { type: "revoke-result", id: revoke.id, ok: true }
                : { type: "revoke-result", id: revoke.id, ok: false,
                    error: "Revocation is not available in this host session." }))
              .catch(error => send({ type: "revoke-result", id: revoke.id, ok: false, error: error.message }));
          }
        } else approvals.get(message.id)?.finish(message.allow === true, message.readOnly === true);
      } catch {}
    });
  }
  const update = () => {
    let tabs;
    try {
      tabs = describeTabs();
      writeJsonAtomic(status, { pid: process.pid, lastSeen: Date.now(), activity,
        active, lastActivity, sharing, recording: tabs.some(tab => tab.recording),
        operations: progressTracker.snapshot() });
    } catch { tabs = undefined; /* Heartbeat is best-effort; the tray tolerates a stale file. */ }
    if (stopped()) {
      stopController.abort();
      close();
      void driver.close().finally(release);
    } else {
      connect();
      publish(undefined, tabs);
    }
  };
  const timer = setInterval(update, 500);
  timer.unref();
  function close() {
    if (closed) return;
    closed = true;
    stopController.abort();
    clearInterval(timer);
    clearTimeout(progressPublishTimer);
    progressTracker.clear();
    for (const entry of approvals.values()) entry.finish(false);
    socket?.destroy();
    function removeStatus(attempt = 0) {
      try { unlinkSync(status); } catch (error) {
        if (error.code === "ENOENT") return;
        // The Windows tray can hold this file open while it reads session state.
        if (["EBUSY", "EPERM", "EACCES"].includes(error.code) && attempt < 4) {
          setTimeout(() => removeStatus(attempt + 1), 50 * (attempt + 1));
          return;
        }
        console.error(`Could not remove Wintether session status (${error.code ?? "unknown error"}).`);
      }
    }
    removeStatus();
  }
  if (!stopped()) update();
  const assertNotRevoked = scope => {
    const normalized = normalizeScope(scope);
    if (normalized && grants.isRevoked(normalized))
      throw new Error("Wintether access to this target was revoked. Share it again to continue.");
  };
  return {
    stopSignal: stopController.signal,
    begin(tool, agent, operation) {
      activity.push({ tool, timestamp: Date.now(), ...(agent && { agent: agent.slice(0, 64) }) });
      if (activity.length > 12) activity.shift();
      active++;
      lastActivity = Date.now();
      if (operation) progressTracker.apply({ ...operation, phase: operation.phase ?? "running" });
      publish();
      return finalOperation => {
        if (finalOperation) progressTracker.apply(finalOperation);
        active--; lastActivity = Date.now(); publish();
      };
    },
    progress(input) {
      if (!progressTracker.apply(input)) return false;
      scheduleProgressPublish();
      return true;
    },
    operations() { return progressTracker.snapshot(); },
    clearProgress() { progressTracker.clear(); publish(); },
    isRevoked(scope) {
      const normalized = normalizeScope(scope);
      return normalized ? grants.isRevoked(normalized) : false;
    },
    clearGrantScope(scope) {
      const normalized = normalizeScope(scope);
      return normalized ? grants.clearScope(normalized) : false;
    },
    isPaused() { return paused(); },
    isStopped() { return stopped(); },
    assertNotRevoked,
    grantSignal(scope, signal) {
      const own = grants.signalFor(normalizeScope(scope), stopController.signal);
      return signal ? AbortSignal.any([own, signal]) : own;
    },
    cue(name) { publish(name); },
    registerTabs(list, command) { describeTabs = list; trayCommand = command; },
    registerRevoke(handler) { revokeHandler = typeof handler === "function" ? handler : undefined; },
    share(value) { sharing = value; publish(value ? "landed" : "hush"); },
    async approve(title, detail, signal, offerReadOnly = false, scope) {
      const scoped = normalizeScope(scope);
      if (!socket?.writable || socket.connecting || signal?.aborted ||
        (scoped && grants.isRevoked(scoped))) return false;
      return new Promise(resolve => {
        const id = randomUUID();
        const marker = join(pendingDirectory, `${process.pid}-${id}`);
        try { writeFileSync(marker, "", { flag: "wx" }); }
        catch { resolve(false); return; }
        const cancel = () => finish(false);
        const timer = setTimeout(cancel, 120_000);
        const finish = (allow, readOnly) => {
          clearTimeout(timer);
          approvals.delete(id);
          try { unlinkSync(marker); } catch (error) { if (error.code !== "ENOENT") resolve(false); }
          signal?.removeEventListener("abort", cancel);
          send({ type: "dismiss", id });
          // Recheck after the prompt: a revoke (or pause/stop) that landed
          // while waiting suppresses the allowance even if the tray said yes.
          const allowed = allow && !paused() && !stopped() && !signal?.aborted &&
            !(scoped && grants.isRevoked(scoped));
          resolve(allowed ? (offerReadOnly && readOnly ? "read-only" : true) : false);
        };
        approvals.set(id, { finish, scope: scoped });
        signal?.addEventListener("abort", cancel, { once: true });
        send({ type: "approval", id, title, detail, offerReadOnly });
      });
    },
    assertRunning(scope) {
      if (stopped() || paused()) throw new Error("Wintether is paused or stopped. Resume it from the tray.");
      assertNotRevoked(scope);
    },
    assertDesktopInputAllowed() {
      for (const file of readdirSync(pendingDirectory)) {
        const pid = Number(file.split("-", 1)[0]);
        if (!Number.isSafeInteger(pid) || pid < 1) continue;
        try { process.kill(pid, 0); }
        catch (error) {
          if (error.code === "ESRCH") {
            try { unlinkSync(join(pendingDirectory, file)); } catch {}
            continue;
          }
        }
        throw new Error("Use the desktop to answer the pending Wintether approval.");
      }
    },
    close,
  };
}

export function preferences() {
  try {
    const settings = JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8"));
    return { personalBrowser: settings?.personalBrowser === true };
  } catch {
    return { personalBrowser: false };
  }
}
