
import { mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { HOME } from "./config.js";
import { deleteFlow, dryRunFlowSteps, getFlow, listFlows, runFlow, saveFlow, validateFlowSteps } from "./flows.js";
import { checkAddress } from "./browser-policy.js";

const flowStep = z.object({
  do: z.enum(["open", "click", "type", "select", "wait", "check", "press", "upload", "pdf", "ask_user", "checkpoint"]),
  name: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  selector: z.string().min(1).optional(),
  scope: z.string().optional(),
  frame: z.string().optional(),
  url: z.string().optional(),
  value: z.union([z.string(), z.boolean()]).optional(),
  secret: z.string().min(1).optional(),
  key: z.string().optional(),
  message: z.string().max(400).optional(),
  text: z.string().optional(),
  gone: z.boolean().optional(),
  submit: z.boolean().optional(),
  dialog: z.boolean().optional(),
  ms: z.number().int().min(1).max(5000).optional(),
  timeout_seconds: z.number().min(1).max(20).optional(),
  retries: z.number().int().min(0).max(3).optional(),
  retry_delay_ms: z.number().int().min(0).max(5000).optional(),
}).strict();
const identity = { site: z.string().min(1), name: z.string().min(1) };
const inputs = z.array(z.object({
  name: z.string().regex(/^[\w-]{1,80}$/),
  description: z.string().max(400).optional(),
  example: z.string().max(400).optional(),
}).strict()).max(30).optional();
const content = {
  description: z.string().max(4000).optional(),
  inputs,
  steps: z.array(flowStep).min(1).max(100),
};
const runtimeInputs = z.record(z.string(), z.string().max(65536));
const schemas = {
  list_flows: z.object({ site: identity.site.optional() }).strict(),
  get_flow: z.object(identity).strict(),
  save_flow: z.object({ ...identity, ...content }).strict(),
  update_flow: z.object({ ...identity, ...content, expected_updated: z.number().int().positive() }).strict(),
  copy_flow: z.object({ ...identity, new_name: z.string().min(1).max(120) }).strict(),
  validate_flow: z.object({ ...identity, inputs: runtimeInputs.default({}) }).strict(),
  run_flow: z.object({ ...identity, inputs: runtimeInputs.optional(), from: z.number().int().min(0).optional() }).strict(),
  delete_flow: z.object(identity).strict(),
};
export const flowCommands = Object.keys(schemas);
export const flowSchemas = Object.fromEntries(Object.entries(schemas).map(([name, schema]) =>
  [name, z.toJSONSchema(schema, { io: "input" })]));

// ---- browser wait (7C) ----
// Waits for text in the current tab outline. Where the provider supports
// change events the wait subscribes BEFORE the initial check (so an event
// landing during that first snapshot is queued and rechecked, never lost)
// and otherwise falls back to bounded polling. Listeners are disposed on
// every exit (success, timeout, abort, disconnect). A page payload carried
// by an event is reused only when its target/tab scope matches the scope of
// the last fresh snapshot; navigation events always invalidate earlier data
// and force a fresh snapshot in the new scope.
const WAIT_DISCONNECT_TYPES = new Set(["disconnect", "disconnected", "close", "closed"]);
const WAIT_NAVIGATION_TYPES = new Set(["navigation", "navigated", "framenavigated"]);

function waitScopeKeyOf(page) {
  const scope = page?.scope ?? page;
  const target = scope?.target_id ?? scope?.target?.id ?? page?.target_id;
  const tabId = scope?.tab_id ?? page?.tab_id;
  if (target !== undefined || tabId !== undefined) return `${target ?? ""}:${tabId ?? ""}`;
  return page?.page?.url ?? null;
}

function waitPayloadPageOf(event) {
  if (typeof event?.outline === "string") return event;
  // event.page is a snapshot only when it carries an outline; a managed
  // page descriptor ({ title, url }) has none and is not reused as data.
  if (typeof event?.page?.outline === "string") return event.page;
  if (typeof event?.data?.outline === "string") return event.data;
  return null;
}

function adaptWaitSubscribe(raw) {
  if (typeof raw === "function") return handler => raw(handler);
  if (typeof raw?.subscribe === "function") return handler => raw.subscribe(handler);
  if (typeof raw?.addEventListener === "function" && typeof raw?.removeEventListener === "function") {
    return handler => {
      for (const type of ["change", "navigation", "disconnect"]) raw.addEventListener(type, handler);
      return () => {
        for (const type of ["change", "navigation", "disconnect"]) raw.removeEventListener(type, handler);
      };
    };
  }
  return null;
}

function disposeWaitListener(disposed) {
  try {
    if (typeof disposed === "function") disposed();
    else if (typeof disposed?.dispose === "function") disposed.dispose();
    else if (typeof disposed?.unsubscribe === "function") disposed.unsubscribe();
    else if (typeof disposed?.close === "function") disposed.close();
  } catch {}
}

export async function waitForText({ snapshot, subscribe = null, text, gone = false, timeoutMs = 15000,
  signal, pollIntervalMs = 100 } = {}) {
  if (typeof snapshot !== "function") throw new Error("Browser wait needs a snapshot function.");
  const started = performance.now();
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
  const deadline = started + budget;
  const timings = { mode: "poll", checks: 0, events: 0, polls: 0, subscribeMs: 0, totalMs: 0 };

  let seq = 0, seenSeq = 0, lastEvent = null, sawNavigation = false, disconnected = false;
  let wakeResolve = null;
  let wakePromise = new Promise(resolve => { wakeResolve = resolve; });
  const wake = () => {
    const resolve = wakeResolve;
    wakePromise = new Promise(next => { wakeResolve = next; });
    resolve?.();
  };
  const onEvent = event => {
    seq++;
    lastEvent = event;
    if (WAIT_NAVIGATION_TYPES.has(event?.type)) sawNavigation = true;
    if (WAIT_DISCONNECT_TYPES.has(event?.type)) disconnected = true;
    wake();
  };
  const onAbort = () => wake();
  signal?.addEventListener?.("abort", onAbort, { once: true });

  let dispose = null;
  try {
    const subscribeStart = performance.now();
    if (subscribe) {
      try {
        const adapted = adaptWaitSubscribe(subscribe);
        if (adapted) {
          let registered = adapted(onEvent);
          if (registered && typeof registered.then === "function") registered = await registered;
          dispose = registered ?? null;
          timings.mode = "event";
        }
      } catch { dispose = null; timings.mode = "poll"; }
    }
    timings.subscribeMs = performance.now() - subscribeStart;
    signal?.throwIfAborted();

    let scopeKey = null;
    let lastPage = null;
    const evaluate = page => {
      const matched = page?.outline?.includes(text) ?? false;
      return gone ? (!matched && page?.snapshot?.complete === true) : matched;
    };
    const runCheck = async candidate => {
      lastPage = candidate ?? await snapshot(text);
      timings.checks++;
      const key = waitScopeKeyOf(lastPage);
      if (key !== null) scopeKey = key;
      return evaluate(lastPage);
    };
    const reusablePayload = event => {
      if (!event || WAIT_NAVIGATION_TYPES.has(event.type) || WAIT_DISCONNECT_TYPES.has(event.type)) return null;
      const candidate = waitPayloadPageOf(event);
      if (!candidate) return null;
      const key = waitScopeKeyOf(candidate);
      return key !== null && scopeKey !== null && key === scopeKey ? candidate : null;
    };

    let satisfied = await runCheck(null);
    while (!satisfied) {
      signal?.throwIfAborted();
      if (disconnected) throw new Error("Browser tab disconnected while waiting.");
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("Browser wait expired.");
      if (seq !== seenSeq) {
        seenSeq = seq;
        timings.events++;
        if (disconnected) throw new Error("Browser tab disconnected while waiting.");
        const invalidated = sawNavigation;
        sawNavigation = false;
        satisfied = await runCheck(invalidated ? null : reusablePayload(lastEvent));
        continue;
      }
      const timers = [];
      const timer = ms => new Promise(resolve => {
        const handle = setTimeout(resolve, ms);
        timers.push(handle);
      });
      const racers = [wakePromise, timer(remaining)];
      if (timings.mode === "poll") racers.push(timer(Math.min(pollIntervalMs, remaining)));
      try { await Promise.race(racers); } finally { for (const handle of timers) clearTimeout(handle); }
      signal?.throwIfAborted();
      if (seq === seenSeq && timings.mode === "poll" && performance.now() < deadline) {
        timings.polls++;
        satisfied = await runCheck(null);
      }
    }
    signal?.throwIfAborted();
    return { page: lastPage, timings: { ...timings, totalMs: performance.now() - started } };
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    disposeWaitListener(dispose);
  }
}

function validateDefinition(flow) {
  const parsed = schemas.save_flow.parse(flow);
  validateFlowSteps(parsed.steps);
  for (const { url } of parsed.steps) {
    if (url && !url.includes("{{")) checkAddress(url);
  }
  return parsed;
}

export async function dispatchFlow(command, args, tab, signal, snapshot, act, prefetchedFlow) {
  args = schemas[command].parse(args);
  if (command === "list_flows") {
    return listFlows(args.site).map(({ site, name, description, inputs }) => ({ site, name, description, inputs }));
  }
  if (command === "save_flow") return saveFlow(validateDefinition(args));
  if (command === "update_flow") {
    const { expected_updated, ...data } = args;
    return saveFlow(validateDefinition(data), { expectedUpdated: expected_updated });
  }
  if (command === "delete_flow") return deleteFlow(args.name, args.site);
  const flow = command === "run_flow" && prefetchedFlow ? prefetchedFlow : getFlow(args.name, args.site);
  if (command === "get_flow") return flow;
  if (command === "copy_flow") {
    return saveFlow(validateDefinition({ site: flow.site, name: args.new_name, description: flow.description,
      inputs: flow.inputs, steps: flow.steps }), { exclusive: true });
  }
  if (command === "validate_flow") {
    // Dry-run: collect a result per step instead of throwing on the first
    // problem, so callers see every failure at once. Contacts no page.
    const missing = (flow.inputs ?? []).filter(input => !Object.hasOwn(args.inputs, input.name)).map(input => input.name);
    const stepResults = dryRunFlowSteps(flow.steps ?? []).steps.map(result => {
      const step = flow.steps?.[result.step - 1];
      let error = result.error;
      if (!error) {
        const parsed = flowStep.safeParse(step);
        if (!parsed.success) error = parsed.error.issues[0]?.message ?? "Invalid step.";
      }
      if (!error && step?.do === "open" && step.url) {
        const url = step.url.replace(/\{\{\s*([\w-]+)\s*\}\}/g,
          (token, key) => Object.hasOwn(args.inputs, key) ? args.inputs[key] : token);
        if (!url.includes("{{")) {
          try { checkAddress(url); } catch (addressError) { error = addressError.message; }
        }
      }
      return error
        ? { step: result.step, do: step?.do ?? null, ok: false, error }
        : { step: result.step, do: step?.do ?? null, ok: true };
    });
    const errors = stepResults.filter(result => !result.ok);
    return { valid: missing.length === 0 && errors.length === 0, missing,
      steps: flow.steps?.length ?? 0, stepResults, errors };
  }
  if (!tab) throw new Error("Pass a browser tab target to run a flow.");
  const { inputs, from } = args;
  content.steps.parse(flow.steps);
  const hub = {
    async callTab(_handle, method, params) {
      signal.throwIfAborted();
      if (method === "find") {
        if (!params.name) {
          // Snapshot refs carry role/name only (managed readFrame and the
          // personal engine alike) and act needs a ref, so no
          // CSS-selector-to-ref primitive exists to resolve this step with.
          // Fail the step now (not as "No element ...", which locate()
          // would retry) instead of guessing a target by name.
          throw new Error(`Selector-only flow steps cannot be resolved on this tab: no CSS-selector-to-ref mapping is available (snapshot refs are by name and role only)${params.selector ? ` for selector ${JSON.stringify(params.selector)}` : ""}. Give the step a name, optionally with role.`);
        }
        const page = await snapshot(params.name);
        const refs = page.refs.filter(item => item.name === params.name && (!params.role || params.role === item.role));
        if (refs.length > 1) throw new Error(`Multiple elements named ${params.name}. Specify the role or use a distinct label.`);
        if (!refs.length) throw new Error(`No element named ${params.name}.`);
        return { ref: refs[0].ref };
      }
      if (method === "waitFor") {
        if (params.ms) await delay(params.ms, undefined, { signal });
        if (params.text) {
          // Event support is duck-typed: a provider may attach subscribe to
          // the snapshot function or the tab target. Absent that, waitForText
          // uses bounded polling under the same deadline/cancellation.
          const subscribe = snapshot?.subscribe ?? tab?.subscribe ?? null;
          const waited = await waitForText({ snapshot, subscribe, text: params.text,
            gone: params.gone, timeoutMs: params.timeout, signal });
          return { note: "Wait completed", wait: waited.timings };
        }
        return { note: "Wait completed" };
      }
      if (method === "savePdf") {
        // savePdfFrom (flows) expects print chunks; both backends save a
        // file instead (managed browser_pdf to its artifact store, personal
        // browser_pdf to destination_path), so route act pdf and read the
        // saved file back for it to write under the step's filename.
        const artifacts = join(HOME, "artifacts");
        await mkdir(artifacts, { recursive: true });
        const destination_path = join(artifacts, randomUUID() + ".pdf");
        const saved = await act({ action: "pdf", args: { destination_path } });
        if (saved?.kind) return saved;
        const file = typeof saved === "string" ? saved
          : saved?.path ?? saved?.destination_path ?? destination_path;
        const buf = await readFile(file);
        return { kind: "print", chunks: [buf.toString("base64")] };
      }
      const args = { ...params };
      const ref = args.ref;
      for (const key of ["agent", "askWaitMs", "ref", "dialog", "submit"]) delete args[key];
      if (method === "select") {
        args.value = args.values[0];
        delete args.values;
      }
      if (method === "type") args.replace = true;
      if (method === "fill") {
        const fields = params.fields ?? [];
        if (tab?.managed) {
          // Managed tabs fill every field (text, select, checkbox) in one
          // action and report per-field results.
          await act({ action: "fill", args: { fields } });
          return {};
        }
        for (const field of fields) {
          await act({ action: "check", ref: field.ref, args: { checked: field.value } });
        }
        return {};
      }
      if (method === "press") {
        await act({ action: "key", ref, args });
        return {};
      }
      if (method === "upload") args.files = args.files.map(file => file.path);
      if (method === "waitUser") {
        await act({ action: "browser_handoff", args: { message: params.message } });
        return { resumed: false, note: params.message };
      }
      await act({ action: method, ref, args });
      return {};
    },
  };
  return runFlow(hub, "tab", flow, inputs, { from, agent: "Wintether" });
}
