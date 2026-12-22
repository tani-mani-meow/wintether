// Flows: a task on a site saved as steps, so doing it again is one call.
//
//   ~/.wintether/sites/<host>/flows/<id>.json
//
// A step names its element the way the recorder does (CSS selector, role and
// visible name), and the page finds it again at run time: in the page, inside
// its shadow roots, and inside frames, including ones from another site. Values can hold
// {{inputs}} that the caller fills in. Steps run through the same click, type
// and navigate calls an agent makes by hand, so read-only tabs, pausing and
// the Allow question before risky clicks all still apply.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SITES_DIR } from "./config.js";
import { safe } from "./sites.js";
import { resolveFiles } from "./files.js";
import { savePdfFrom } from "./pdf.js";

const STEP_KINDS = ["open", "click", "type", "select", "check", "press", "wait", "upload", "pdf", "ask_user", "checkpoint"];
export const FLOW_FORMAT_VERSION = 2;
const TEXT_FIELDS = ["url", "selector", "name", "value", "text", "message", "key", "frame"];
const HOLE = /\{\{\s*([\w-]+)\s*\}\}/g;

export const slug = (s) => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "flow";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;

function dirOf(host) {
  return path.join(SITES_DIR, safe(host), "flows");
}

export function listFlows(host) {
  const hosts = host ? [safe(host)] : fs.existsSync(SITES_DIR) ? fs.readdirSync(SITES_DIR) : [];
  const out = [];
  for (const h of hosts) {
    const d = dirOf(h);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith(".json"))) {
      try { out.push(JSON.parse(fs.readFileSync(path.join(d, f), "utf8"))); } catch {}
    }
  }
  // Flows saved before format versioning have no version field: read as v1.
  return out.map(flow => ({ ...flow, version: flow.version ?? 1 }))
    .sort((a, b) => (b.lastRun || b.updated || 0) - (a.lastRun || a.updated || 0));
}

export function getFlow(name, host) {
  const id = slug(name);
  const all = listFlows(host);
  const hits = all.filter((f) => f.id === id || f.name.toLowerCase() === String(name).toLowerCase());
  if (!hits.length) {
    throw new Error(`No flow called ${name}${host ? ` for ${host}` : ""}.${all.length ? ` Saved flows: ${all.map((f) => `${f.name} (${f.site})`).join(", ")}.` : " None are saved yet."}`);
  }
  if (hits.length > 1) throw new Error(`Several sites have a flow called ${name}: ${hits.map((f) => f.site).join(", ")}. Pass site.`);
  return hits[0];
}

function holesIn(steps) {
  const names = new Set();
  for (const s of steps) for (const k of TEXT_FIELDS) if (typeof s[k] === "string") for (const m of s[k].matchAll(HOLE)) names.add(m[1]);
  return [...names];
}

export function migrateFlow(flow) {
  const version = flow?.version ?? 1;
  if (!Number.isInteger(version) || version < 1) throw new Error("A flow needs a format version of 1 or higher.");
  if (version > FLOW_FORMAT_VERSION) throw new Error(`Flow format ${version} is newer than the supported ${FLOW_FORMAT_VERSION}.`);
  return { ...flow, version: FLOW_FORMAT_VERSION };
}

function checkStep(s, i) {
  const n = `Step ${i + 1} (${s.do})`;
  if (!STEP_KINDS.includes(s.do)) throw new Error(`${n} is not a known step kind. Known kinds: ${STEP_KINDS.join(", ")}.`);
  if (s.retries !== undefined && (!Number.isInteger(s.retries) || s.retries < 0 || s.retries > 3)) throw new Error(`${n}: retries must be an integer between 0 and 3.`);
  if (s.retry_delay_ms !== undefined && (!Number.isInteger(s.retry_delay_ms) || s.retry_delay_ms < 0 || s.retry_delay_ms > 5000)) throw new Error(`${n}: retry_delay_ms must be an integer between 0 and 5000.`);
  if (s.retries && ["ask_user", "checkpoint"].includes(s.do)) throw new Error(`${n} cannot be retried.`);
  const target = s.selector || s.name;
  if (s.do === "open" && !s.url) throw new Error(`${n} needs url.`);
  if (["click", "type", "select", "check", "upload"].includes(s.do) && !target) throw new Error(`${n} needs selector or name to find its element.`);
  if (s.secret != null && (s.do !== "type" || typeof s.secret !== "string" || !s.secret)) throw new Error(`${n}: secret is the name of a saved secret, for a type step.`);
  if (s.do === "type" && s.secret && s.value != null) throw new Error(`${n} takes value or secret, not both.`);
  if (["type", "select", "upload"].includes(s.do) && typeof s.value !== "string" && !(s.do === "type" && s.secret)) throw new Error(`${n} needs value as a string${s.do === "type" ? ", or secret with the name of a saved secret" : ""}.`);
  if (s.do === "check" && typeof s.value !== "boolean") throw new Error(`${n} needs value true or false.`);
  if (s.do === "press" && !s.key) throw new Error(`${n} needs key.`);
  if (s.do === "wait" && !s.text && !s.ms) throw new Error(`${n} needs text or ms.`);
  if (s.do === "ask_user" && !s.message) throw new Error(`${n} needs message.`);
  if (s.do === "checkpoint" && !(typeof s.name === "string" && s.name.trim() && s.name.length <= 80)) throw new Error(`${n} needs a name (1-80 characters) identifying the checkpoint.`);
}

export function validateFlowSteps(steps) {
  if (!steps?.length) throw new Error("A flow needs at least one step.");
  steps.forEach(checkStep);
}

// Dry-run validation: reports every step's result instead of throwing on the
// first problem, so an editor can show all failures at once. Never contacts
// a page and never throws for a bad step.
export function dryRunFlowSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const stepResults = list.map((s, i) => {
    try {
      if (!s || typeof s !== "object") throw new Error(`Step ${i + 1} needs to be an object.`);
      checkStep(s, i);
      return { step: i + 1, do: s.do ?? null, ok: true };
    } catch (error) {
      return { step: i + 1, do: s?.do ?? null, ok: false, error: error.message };
    }
  });
  const errors = stepResults.filter((result) => !result.ok);
  if (!list.length) errors.push({ step: 0, do: null, ok: false, error: "A flow needs at least one step." });
  return { valid: list.length > 0 && errors.length === 0, steps: stepResults, errors };
}

// Pure step-array editing primitives for a visual editor: reorder, duplicate,
// delete and parameter-edit one step without mutating the original array.
function stepIndex(steps, index) {
  if (!Array.isArray(steps) || !Number.isInteger(index) || index < 0 || index >= steps.length) throw new Error(`Step index ${index} is out of range.`);
  return index;
}

export function reorderSteps(steps, from, to) {
  stepIndex(steps, from); stepIndex(steps, to);
  const out = [...steps];
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved);
  return out;
}

export function duplicateStep(steps, index) {
  stepIndex(steps, index);
  const out = [...steps];
  out.splice(index + 1, 0, structuredClone(steps[index]));
  return out;
}

export function removeStep(steps, index) {
  stepIndex(steps, index);
  return steps.filter((_, i) => i !== index);
}

export function updateStep(steps, index, patch) {
  stepIndex(steps, index);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("A step patch must be an object.");
  return steps.map((s, i) => (i === index ? { ...s, ...patch } : s));
}

function writeFlow(file, flow, exclusive = false) {
  const stage = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(stage, JSON.stringify(flow, null, 2), { flag: "wx" });
    if (exclusive) fs.linkSync(stage, file);
    else fs.renameSync(stage, file);
  } finally { fs.rmSync(stage, { force: true }); }
}

export function saveFlow({ site, name, description = "", inputs = [], steps }, { exclusive = false, expectedUpdated } = {}) {
  validateFlowSteps(steps);
  const host = safe(String(site).replace(/^https?:\/\//, "").split("/")[0]);
  if (!host) throw new Error("Pass the site's host, e.g. erp.example.com.");
  const declared = new Map(inputs.map((x) => [x.name, x]));
  for (const h of holesIn(steps)) if (!declared.has(h)) declared.set(h, { name: h });
  const d = dirOf(host);
  fs.mkdirSync(d, { recursive: true });
  const id = slug(name);
  if (!id) throw new Error("Give the workflow a name containing a letter or number.");
  const file = path.join(d, id + ".json");
  let old = null;
  try { old = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (expectedUpdated !== undefined && old?.updated !== expectedUpdated) {
    throw new Error("The workflow was changed. Open it again before saving.");
  }
  const updated = Math.max(Date.now(), (old?.updated ?? 0) + 1);
  const flow = { version: FLOW_FORMAT_VERSION, id, name, site: host, description, inputs: [...declared.values()], steps, created: old?.created || updated, updated, runs: old?.runs || 0, lastRun: old?.lastRun };
  try { writeFlow(file, flow, exclusive); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("A workflow with that name already exists.");
    throw error;
  }
  return flow;
}

export function deleteFlow(name, host) {
  const f = getFlow(name, host);
  fs.rmSync(path.join(dirOf(f.site), f.id + ".json"));
  return f;
}

function ran(flow) {
  const file = path.join(dirOf(flow.site), flow.id + ".json");
  try {
    const f = JSON.parse(fs.readFileSync(file, "utf8"));
    f.runs = (f.runs || 0) + 1;
    f.lastRun = Date.now();
    writeFlow(file, f);
  } catch {}
}

// ---- running

// 2D: a failure is only safe to retry blindly when the effect provably did
// not happen. A stale ref (or a locate that never reached the page) is a
// refusal before delivery. A failure on a write step may already have taken
// effect (e.g. a submit that landed just before a timeout), so it is
// "uncertain" and must stop for review instead of being resubmitted.
// Anything else on a non-write step is generic and keeps the bounded retry.
const REFUSAL_BEFORE_DELIVERY = /browser_ref_stale|stale_element|element_token is stale|tab_not_found|not known for target|"status"\s*:\s*"refused"|\bstale\b[^"\n]{0,60}\b(ref|element|token)\b|\b(ref|element[_ ]?token|element)\b[^"\n]{0,60}\bstale\b/i;
const WRITE_STEPS = new Set(["click", "type", "select", "check", "press", "upload"]);

export function classifyFlowFailure(error, step = {}) {
  if (error?.beforeDelivery || error?.phase === "locate") return "refused-before-delivery";
  const text = `${error?.code ?? ""} ${error?.message ?? String(error ?? "")}`;
  if (REFUSAL_BEFORE_DELIVERY.test(text)) return "refused-before-delivery";
  if (WRITE_STEPS.has(step?.do) || step?.submit) return "uncertain";
  return "generic";
}

const abortError = () => {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
};

// Sleep that wakes the moment the caller's signal aborts, instead of
// sleeping through a cancellation (2D: cancellation survives retry delays).
function sleepAbortable(ms, signal) {
  if (!ms) return signal?.aborted ? Promise.reject(abortError()) : Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(abortError()); }, { once: true });
  });
}

const fill = (s, inputs) => {
  const out = { ...s };
  for (const k of TEXT_FIELDS) if (typeof out[k] === "string") out[k] = out[k].replace(HOLE, (_, n) => String(inputs[n]));
  return out;
};

const UNAVAILABLE = "This browser connection does not support the requested workflow step.";

// Finds the step's element on the page, waiting for it to appear. A locate
// failure happens before anything was delivered, so it is tagged
// beforeDelivery: classifyFlowFailure then treats it as a safe refusal
// (bounded retry, then "failed") rather than an uncertain write.
async function locate(hub, handle, s, signal) {
  const end = Date.now() + (s.timeout_seconds ?? 8) * 1000;
  for (;;) {
    if (signal?.aborted) throw abortError();
    try {
      const r = await hub.callTab(handle, "find", { selector: s.selector, role: s.role, name: s.name, scope: s.scope, frame: s.frame });
      if (!r?.ref) throw new Error(UNAVAILABLE);
      return r.ref;
    } catch (e) {
      if (signal?.aborted || e.name === "AbortError") throw e;
      if (!/^No element/.test(e.message) || Date.now() > end) {
        e.beforeDelivery = true;
        e.phase = "locate";
        throw e;
      }
    }
    await sleepAbortable(400, signal);
  }
}

async function runStep(hub, handle, s, agent, leftMs, signal) {
  // An Allow question may only wait as long as this call has left.
  const p = { agent, askWaitMs: Math.max(5000, leftMs) };
  const call = (method, params, timeout = 150000) => hub.callTab(handle, method, { ...params, ...p }, timeout);
  switch (s.do) {
    case "checkpoint":
      return `Checkpoint ${s.name}`;
    case "open":
      return (await call("navigate", { url: s.url })).note;
    case "click":
      return (await call("click", { ref: await locate(hub, handle, s, signal), dialog: s.dialog })).note;
    case "type":
      // A secret is typed by the browser from its own store; only its name is in the flow.
      return (await call("type", { ref: await locate(hub, handle, s, signal), ...(s.secret ? { secret: s.secret } : { text: s.value }), submit: s.submit })).note;
    case "select":
      return (await call("select", { ref: await locate(hub, handle, s, signal), values: [s.value] })).note;
    case "check":
      return (await call("fill", { fields: [{ ref: await locate(hub, handle, s, signal), value: s.value }] })).note;
    case "press":
      return (await call("press", { key: s.key, ref: s.selector || s.name ? await locate(hub, handle, s, signal) : undefined, dialog: s.dialog })).note;
    case "pdf":
      return savePdfFrom(hub, handle, { filename: s.value || undefined, title: hub.allTabs?.().find((t) => t.tab === handle)?.title });
    case "wait": {
      const timeout = (s.timeout_seconds ?? 15) * 1000;
      return (await hub.callTab(handle, "waitFor", { text: s.text, gone: s.gone, ms: s.ms, timeout }, timeout + (s.ms ?? 0) + 5000)).note;
    }
    case "upload": {
      const files = await resolveFiles(String(s.value).split(/\s*\|\s*/).filter(Boolean));
      return (await call("upload", { ref: await locate(hub, handle, s, signal), files })).note;
    }
    case "ask_user": {
      const timeout = Math.max(5000, leftMs);
      const r = await hub.callTab(handle, "waitUser", { agent, message: s.message, timeout, keep: true }, timeout + 10000);
      if (!r.resumed) throw Object.assign(new Error(r.note), { askedUser: true });
      return `Asked the user: ${s.message} They pressed Done.`;
    }
  }
  throw new Error(`Unknown step kind ${s.do}`);
}

// Runs steps from `from` until the end, a failure, or the time one tool call
// can take (MCP clients give up after about a minute). Returns what ran and,
// when it stopped early, the step to continue from.
export async function runFlow(hub, handle, flow, inputs = {}, { from = 0, agent, budgetMs = 40000, signal } = {}) {
  if (from < 0 || from >= flow.steps.length) throw new Error(`from_step must be between 1 and ${flow.steps.length}.`);
  const need = holesIn(flow.steps.slice(from)).filter((n) => inputs[n] === undefined || inputs[n] === "");
  if (need.length) {
    const about = (n) => { const x = flow.inputs.find((i) => i.name === n) || {}; return `${n}${x.description ? ` (${x.description}${x.example ? `, e.g. ${q(x.example)}` : ""})` : x.example ? ` (e.g. ${q(x.example)})` : ""}`; };
    throw new Error(`${flow.name} needs these inputs: ${need.map(about).join("; ")}. Pass them in inputs.`);
  }
  const started = Date.now();
  const done = [];
  for (let i = from; i < flow.steps.length; i++) {
    const left = budgetMs - (Date.now() - started);
    if (left <= 0) return { done, next: i, why: "time", failedStep: i + 1 };
    const step = fill(flow.steps[i], inputs);
    let attempts = 0;
    for (;;) {
      attempts++;
      try {
        if (signal?.aborted) throw abortError();
        done.push(`${i + 1}. ${(await runStep(hub, handle, step, agent, budgetMs - (Date.now() - started), signal)) || flow.steps[i].do}`);
        break;
      } catch (e) {
        const msg = e.message || String(e);
        if (signal?.aborted || e.name === "AbortError") {
          return { done, next: i, why: "cancelled", failedStep: i + 1, attempts, note: msg };
        }
        if (e.askedUser) return { done, next: i + 1, why: "user", failedStep: i + 1, attempts, note: `Step ${i + 1} asked the user: ${q(flow.steps[i].message)} They haven't pressed Done yet.` };
        if (/Repeat (that|the) same call/.test(msg)) return { done, next: i, why: "allow", failedStep: i + 1, attempts, note: msg };
        const kind = classifyFlowFailure(e, step);
        // 2D: only a confirmed pre-delivery refusal (stale ref recovered by
        // re-locating fresh on the next attempt) or a generic failure on a
        // non-write step may be retried. An uncertain write is never
        // resubmitted: stop at that step and expose a review that can skip
        // past it once a human has checked the page.
        const allowedRetries = step.retries ?? 0;
        if (kind !== "uncertain" && attempts <= allowedRetries) {
          const leftNow = budgetMs - (Date.now() - started);
          if (leftNow <= 0) return { done, next: i, why: "time", failedStep: i + 1, attempts, note: msg };
          try {
            await sleepAbortable(Math.min(step.retry_delay_ms ?? 250, leftNow), signal);
          } catch (sleepError) {
            return { done, next: i, why: "cancelled", failedStep: i + 1, attempts, note: sleepError.message || msg };
          }
          continue;
        }
        if (kind === "uncertain") {
          return {
            done, next: i, why: "uncertain", failedStep: i + 1, attempts, note: msg,
            review: {
              step: i + 1, skipFrom: i + 1, action: step.do, note: msg,
              message: `Step ${i + 1} (${step.do}) may already have taken effect; its outcome is uncertain. Review the page, then resume from step ${i + 2} to skip it or rerun the flow to repeat it deliberately.`,
            },
          };
        }
        return { done, next: i, why: "failed", failedStep: i + 1, attempts, note: msg };
      }
    }
  }
  ran(flow);
  return { done, next: null };
}
