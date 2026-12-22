
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HOME } from "./config.js";
import { writeJsonAtomic } from "./atomic-write.js";
import { listRecords, storeRecord } from "./browser-library.js";

export const ROUTINE_FORMAT_VERSION = 1;

const locator = z.object({ label: z.string().min(1).max(200), role: z.string().max(80).optional() });
// A step may name the target slot it belongs to (see validateDesktopRoutine).
const targetSlot = z.string().min(1).max(40).regex(/^[A-Za-z][\w-]*$/).optional();
const step = z.discriminatedUnion("action", [
  z.object({ action: z.literal("click"), locator, target: targetSlot }),
  z.object({ action: z.literal("set"), locator, input: z.string().min(1).max(80), target: targetSlot }),
  z.object({ action: z.literal("type"), locator, input: z.string().min(1).max(80), target: targetSlot }),
  z.object({ action: z.literal("key"), key: z.string().min(1).max(40), target: targetSlot }),
]);
const identity = z.object({ id: z.string().uuid() });
const targetSlotSchema = z.object({
  slot: z.string().min(1).max(40).regex(/^[A-Za-z][\w-]*$/),
  app: z.string().min(1).max(120).optional(),
  origin: z.string().url().optional(),
});
const mixedSlotName = z.string().min(1).max(40).regex(/^[A-Za-z][\w-]*$/);
const mixedTargetSchema = z.object({
  kind: z.enum(["app", "origin"]),
  app: z.string().min(1).max(120).optional(),
  origin: z.string().url().optional(),
  target: z.string().min(1).max(128).optional(),
}).strict();
const mixedStepSchema = z.object({
  id: mixedSlotName.optional(),
  target: mixedSlotName,
  action: z.enum(["extract_table", "navigate", "click", "type", "set", "key", "wait"]),
  ref: z.string().min(1).max(200).optional(),
  locator: locator.optional(),
  value: z.string().max(65536).optional(),
  text: z.string().max(65536).optional(),
  url: z.string().max(4096).optional(),
  key: z.string().min(1).max(40).optional(),
  input: z.string().min(1).max(80).optional(),
  output: mixedSlotName.optional(),
  table_index: z.number().int().min(0).max(20).optional(),
  ms: z.number().int().min(0).max(30_000).optional(),
  timeout_ms: z.number().int().min(1).max(60_000).optional(),
  gone: z.boolean().optional(),
  delivery_mode: z.enum(["background", "foreground"]).optional(),
}).strict();
const mixedWorkflowSchema = z.object({
  name: z.string().min(1).max(80),
  targets: z.record(mixedSlotName, mixedTargetSchema),
  steps: z.array(mixedStepSchema).min(1).max(50),
  inputs: z.record(z.string(), z.string().max(65536)).default({}),
  from_step: z.number().int().min(1).max(50).optional(),
  checkpoint_id: z.string().uuid().optional(),
}).strict();
const schemas = {
  desktop_routine_save: z.object({ name: z.string().min(1).max(80), app: z.string().min(1).max(120),
    steps: z.array(step).min(1).max(30),
    targets: z.array(targetSlotSchema).max(16).optional() }),
  desktop_routines: z.object({}).strict(),
  desktop_routine_run: identity.extend({ inputs: z.record(z.string(), z.string().max(65536)).default({}) }),
  mixed_workflow_run: mixedWorkflowSchema,
};
export const desktopRoutineSchemas = Object.fromEntries(Object.entries(schemas).map(([name, schema]) =>
  [name, z.toJSONSchema(schema, { io: "input" })]));

const recording = {
  desktop_record_start: z.object({}).strict(),
  desktop_record_pause: z.object({}).strict(),
  desktop_record_resume: z.object({}).strict(),
  desktop_record_status: z.object({}).strict(),
  desktop_record_stop: z.object({ save_as: z.string().min(1).max(80).optional() }).strict(),
};
export const desktopRecordingSchemas = Object.fromEntries(Object.entries(recording).map(([name, schema]) =>
  [name, z.toJSONSchema(schema, { io: "input" })]));

export class DesktopRecorder {
  #app;
  #steps = [];
  #refs = new Map();
  #skipped = 0;
  #paused = false;
  #stopped = false;
  #startedAt = Date.now();

  constructor(app) { this.#app = app; }
  status() { return { events: this.#steps.length, paused: this.#paused, stopped: this.#stopped, startedAt: this.#startedAt }; }

  observe(elements) {
    this.#refs.clear();
    for (const { element_token, label, role } of elements ?? []) {
      if (element_token && label && locator.safeParse({ label, role }).success) {
        this.#refs.set(element_token, { label, role });
      }
    }
  }

  capture(action, ref, args) {
    if (this.#paused || this.#stopped) return;
    const target = this.#refs.get(ref);
    const next = this.#steps.length + 1;
    let entry;
    if (target && action === "click") entry = { action, locator: target };
    if (target && (action === "set" || action === "type")) {
      entry = { action, locator: target, input: `input-${next}` };
    }
    if (action === "key" && /^(Enter|Escape|Tab|Home|End|PageUp|PageDown|Up|Down|Left|Right)$/i.test(args?.key ?? "")) {
      entry = { action, key: args.key };
    }
    if (entry && next <= 30) this.#steps.push(entry);
    else this.#skipped++;
  }

  async command(name, input) {
    const args = recording[name].parse(input);
    if (name === "desktop_record_pause") this.#paused = true;
    if (name === "desktop_record_resume") this.#paused = false;
    if (name === "desktop_record_stop") {
      this.#stopped = true;
      if (args.save_as) {
        const routine = await handleDesktopRoutine("desktop_routine_save",
          { name: args.save_as, app: this.#app, steps: this.#steps });
        return { ...this.#result(), routine };
      }
    }
    return this.#result();
  }

  #result() { return { app: this.#app, paused: this.#paused, stopped: this.#stopped, skipped: this.#skipped, steps: [...this.#steps] }; }
}

// Full-definition validation for a saved routine, applied before review or
// any step runs. Old records without a version field load as version 1 and
// are never rewritten here; a record from a newer format, or one whose
// steps no longer parse, is refused before execution instead of failing
// part-way through a replay.
export function validateDesktopRoutine(routine) {
  if (!routine || typeof routine !== "object") throw new Error("This saved routine is not readable. Record it again.");
  const version = routine.version ?? 1;
  if (!Number.isInteger(version) || version < 1) throw new Error("This saved routine has an invalid format version. Record it again.");
  if (version > ROUTINE_FORMAT_VERSION) {
    throw new Error(`This saved routine uses format ${version}, newer than the supported ${ROUTINE_FORMAT_VERSION}. Update Wintether before running it.`);
  }
  if (typeof routine.name !== "string" || !routine.name.trim() || routine.name.length > 80) {
    throw new Error("This saved routine has no valid name. Record it again.");
  }
  if (typeof routine.app !== "string" || !routine.app.trim() || routine.app.length > 120) {
    throw new Error("This saved routine has no target application. Record it again.");
  }
  if (!Array.isArray(routine.steps) || routine.steps.length < 1 || routine.steps.length > 30) {
    throw new Error("This saved routine has no valid steps. Record it again.");
  }
  const steps = routine.steps.map((entry, index) => {
    const parsed = step.safeParse(entry);
    if (!parsed.success) throw new Error(`This saved routine step ${index + 1} is not valid. Record the routine again.`);
    return parsed.data;
  });
  // Optional named target slots (mixed-workflow contract): each slot names
  // the expected application and/or browser origin a step targets. Slots
  // are resolved to fresh handles by the caller at execution time; this
  // validation only proves the definition is internally consistent before
  // review. Existing routines without targets validate exactly as before.
  let targets;
  if (routine.targets !== undefined) {
    if (!Array.isArray(routine.targets) || routine.targets.length < 1 || routine.targets.length > 8) {
      throw new Error("This saved routine has invalid target slots. Record it again.");
    }
    const seen = new Set();
    targets = routine.targets.map((entry, index) => {
      if (!entry || typeof entry !== "object" || typeof entry.slot !== "string"
        || !/^[A-Za-z][\w-]*$/.test(entry.slot) || entry.slot.length > 40) {
        throw new Error(`This saved routine target slot ${index + 1} has no valid name. Record it again.`);
      }
      if (seen.has(entry.slot)) throw new Error(`This saved routine repeats target slot ${entry.slot}. Record it again.`);
      seen.add(entry.slot);
      let app;
      if (entry.app !== undefined) {
        if (typeof entry.app !== "string" || !entry.app.trim() || entry.app.length > 120) {
          throw new Error(`This saved routine target slot ${entry.slot} has no valid expected application. Record it again.`);
        }
        app = entry.app;
        // The desktop runner executes against the routine's single selected
        // window; a slot expecting a different application cannot be honored.
        if (app.trim().toLowerCase() !== routine.app.trim().toLowerCase()) {
          throw new Error(`This saved routine target slot ${entry.slot} expects ${app}, not ${routine.app}. Record it again.`);
        }
      }
      let origin;
      if (entry.origin !== undefined) {
        let url;
        try { url = new URL(entry.origin); } catch { url = null; }
        if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
          throw new Error(`This saved routine target slot ${entry.slot} has no valid expected origin. Record it again.`);
        }
        origin = url.origin;
      }
      if (!app && !origin) {
        throw new Error(`This saved routine target slot ${entry.slot} needs an expected application or origin. Record it again.`);
      }
      return { slot: entry.slot, ...(app ? { app } : {}), ...(origin ? { origin } : {}) };
    });
    for (const entry of steps) {
      if (entry.target && !seen.has(entry.target)) {
        throw new Error(`This saved routine step targets unknown slot ${entry.target}. Record it again.`);
      }
    }
  } else if (steps.some(entry => entry.target)) {
    throw new Error("This saved routine step names a target slot that is not declared. Record it again.");
  }
  // The approved definition is the validated copy: freeze it (and its steps
  // and slots) so nothing can change between review and the last step.
  const frozenSteps = steps.map(entry => Object.freeze({
    ...entry, ...(entry.locator ? { locator: Object.freeze({ ...entry.locator }) } : {}),
  }));
  return Object.freeze({
    ...routine, name: routine.name, app: routine.app, version,
    steps: Object.freeze(frozenSteps),
    ...(targets ? { targets: Object.freeze(targets.map(entry => Object.freeze(entry))) } : {}),
  });
}

// The named inputs a routine needs, in first-use order. Values are supplied
// by the caller at run time; nothing sensitive is stored in the routine.
export function routineInputs(routine) {
  const { steps } = validateDesktopRoutine(routine);
  return [...new Set(steps.filter(entry => entry.input).map(entry => entry.input))];
}

// Recovery metadata for an interrupted replay: how many steps were
// confirmed and how many remain. Step indices and counts only — no input
// values or window content — so a checkpoint is safe to persist and a
// resume can restart from the first unfinished step.
export function routineCheckpoint(routine, completed) {
  const { steps } = validateDesktopRoutine(routine);
  if (!Number.isInteger(completed) || completed < 0 || completed > steps.length) {
    throw new Error("A routine checkpoint needs a completed step count within the routine.");
  }
  return { lastConfirmedStep: completed, totalSteps: steps.length, nextStep: completed < steps.length ? completed + 1 : null };
}

export function validateMixedWorkflow(definition) {
  const parsed = mixedWorkflowSchema.parse(definition);
  const name = parsed.name.trim();
  if (!name) throw new Error("Mixed workflow requires a valid name.");
  const targetEntries = Object.entries(parsed.targets);
  if (targetEntries.length < 1 || targetEntries.length > 16) {
    throw new Error("Mixed workflow requires between 1 and 16 named target slots.");
  }
  const normalizedTargets = Object.create(null);
  for (const [slot, spec] of targetEntries) {
    if (spec.kind === "app") {
      if (!spec.app || !spec.app.trim() || spec.origin !== undefined) {
        throw new Error(`Target slot ${slot} with kind "app" requires an app name and must not set origin.`);
      }
      normalizedTargets[slot] = Object.freeze({
        kind: "app",
        app: spec.app.trim(),
        ...(spec.target ? { target: spec.target } : {}),
      });
    } else {
      if (!spec.origin || spec.app !== undefined) {
        throw new Error(`Target slot ${slot} with kind "origin" requires an origin URL and must not set app.`);
      }
      let url;
      try { url = new URL(spec.origin); } catch { url = null; }
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error(`Target slot ${slot} has an invalid expected origin.`);
      }
      normalizedTargets[slot] = Object.freeze({
        kind: "origin",
        origin: url.origin,
        ...(spec.target ? { target: spec.target } : {}),
      });
    }
  }
  const seenIds = new Set();
  const frozenSteps = parsed.steps.map((entry, index) => {
    const stepNum = index + 1;
    const slot = normalizedTargets[entry.target];
    if (!slot) throw new Error(`Step ${stepNum} targets unknown slot "${entry.target}".`);
    for (const name of new Set([entry.id, entry.output].filter(Boolean))) {
      if (seenIds.has(name)) throw new Error(`Duplicate step id or output "${name}" at step ${stepNum}.`);
    }
    if (entry.action === "extract_table" && slot.kind !== "origin") {
      throw new Error(`Step ${stepNum} (extract_table) requires a browser origin target slot.`);
    }
    if (entry.action === "navigate") {
      if (slot.kind !== "origin") throw new Error(`Step ${stepNum} (navigate) requires a browser origin target slot.`);
      if (!entry.url) throw new Error(`Step ${stepNum} (navigate) requires url.`);
      if (!entry.url.includes("{{")) {
        let url;
        try { url = new URL(entry.url); } catch { url = null; }
        if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
          throw new Error(`Step ${stepNum} (navigate) has an invalid url.`);
        }
      }
    }
    if (entry.action === "key" && !entry.key) {
      throw new Error(`Step ${stepNum} (key) requires key.`);
    }
    if (entry.action === "click" && !entry.locator && !entry.ref) {
      throw new Error(`Step ${stepNum} (click) requires locator or ref.`);
    }
    if (entry.action === "set" || entry.action === "type") {
      if (entry.value === undefined && entry.text === undefined && !entry.input) {
        throw new Error(`Step ${stepNum} (${entry.action}) requires value, text, or input.`);
      }
      if ((entry.action === "set" || slot.kind === "origin") && !entry.locator && !entry.ref) {
        throw new Error(`Step ${stepNum} (${entry.action}) requires a locator or ref to confirm the control.`);
      }
    }
    if (entry.action === "wait") {
      if (slot.kind === "origin" && !entry.text && entry.ms === undefined) {
        throw new Error(`Step ${stepNum} (wait) on a browser target requires text or ms.`);
      }
      if (slot.kind === "app" && entry.ms === undefined && !entry.text && !entry.locator) {
        throw new Error(`Step ${stepNum} (wait) on an app target requires ms, text, or locator.`);
      }
    }
    for (const field of [entry.value, entry.text, entry.url]) {
      if (typeof field !== "string") continue;
      for (const match of field.matchAll(/\{\{\s*steps\.([A-Za-z][\w-]*)\.([A-Za-z][\w-]*)\s*\}\}/g)) {
        const [, refId, prop] = match;
        if (!seenIds.has(refId)) {
          throw new Error(`Step ${stepNum} references unknown or future step "${refId}".`);
        }
        if (prop !== "text" && prop !== "tsv") {
          throw new Error(`Step ${stepNum} references unsupported step output ".${prop}" (expected .text or .tsv).`);
        }
      }
    }
    if (entry.id) seenIds.add(entry.id);
    if (entry.output) seenIds.add(entry.output);
    return Object.freeze({
      ...entry,
      ...(entry.locator ? { locator: Object.freeze({ ...entry.locator }) } : {}),
    });
  });
  if (parsed.from_step !== undefined && parsed.from_step > frozenSteps.length) {
    throw new Error(`from_step must be between 1 and ${frozenSteps.length}.`);
  }
  const canonicalTargets = Object.fromEntries(
    Object.keys(normalizedTargets).sort().map(k => {
      const { target: _ignoredHandle, ...spec } = normalizedTargets[k];
      return [k, spec];
    }),
  );
  const definitionHash = createHash("sha256")
    .update(JSON.stringify({ name, targets: canonicalTargets, steps: frozenSteps }))
    .digest("hex");
  return Object.freeze({
    name,
    targets: Object.freeze(normalizedTargets),
    steps: Object.freeze(frozenSteps),
    inputs: Object.freeze({ ...parsed.inputs }),
    ...(parsed.from_step !== undefined ? { from_step: parsed.from_step } : {}),
    ...(parsed.checkpoint_id !== undefined ? { checkpoint_id: parsed.checkpoint_id } : {}),
    definitionHash,
  });
}

export function interpolateMixedTemplate(template, { step, inputs = {}, stepOutputs = {} } = {}) {
  if (typeof template !== "string") return template;
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_whole, rawExpr) => {
    const expr = rawExpr.trim();
    if (expr === "input") {
      const key = step?.input ?? "input";
      if (!Object.hasOwn(inputs, key)) {
        throw new Error(`Missing required workflow input "${key}".`);
      }
      return String(inputs[key]);
    }
    const stepMatch = expr.match(/^steps\.([A-Za-z][\w-]*)\.(text|tsv)$/);
    if (stepMatch) {
      const [, refId, prop] = stepMatch;
      const out = stepOutputs[refId];
      if (out && typeof out[prop] === "string") return out[prop];
      const overrideKey = `steps.${refId}.${prop}`;
      if (Object.hasOwn(inputs, overrideKey)) return String(inputs[overrideKey]);
      throw new Error(`Step output "{{${expr}}}" is not available. Resume from step 1 or provide it in inputs.`);
    }
    const inputMatch = expr.match(/^inputs\.([\w-]+)$/);
    if (inputMatch) {
      const key = inputMatch[1];
      if (!Object.hasOwn(inputs, key)) throw new Error(`Missing required workflow input "${key}".`);
      return String(inputs[key]);
    }
    if (Object.hasOwn(inputs, expr)) return String(inputs[expr]);
    throw new Error(`Unresolved workflow template "{{${expr}}}".`);
  });
}

export function mixedWorkflowCheckpointPath(checkpointId, home = HOME) {
  z.string().uuid().parse(checkpointId);
  return join(home, "library", "workflow-checkpoints", `${checkpointId}.json`);
}

export function loadMixedCheckpoint(checkpointId, home = HOME) {
  const file = mixedWorkflowCheckpointPath(checkpointId, home);
  if (!existsSync(file)) throw new Error(`No saved workflow checkpoint matches ${checkpointId}.`);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || parsed.checkpointId !== checkpointId ||
    typeof parsed.definitionHash !== "string" || !Number.isInteger(parsed.lastConfirmedStep) ||
      !Number.isInteger(parsed.totalSteps) || parsed.lastConfirmedStep < 0 ||
      parsed.lastConfirmedStep > parsed.totalSteps ||
      (parsed.pendingStep !== undefined && parsed.pendingStep !== parsed.lastConfirmedStep + 1)) {
    throw new Error("The saved workflow checkpoint is unreadable.");
  }
  return parsed;
}

export function saveMixedCheckpoint(checkpoint, home = HOME) {
  const file = mixedWorkflowCheckpointPath(checkpoint.checkpointId, home);
  mkdirSync(join(home, "library", "workflow-checkpoints"), { recursive: true });
  const nonSensitive = {
    checkpointId: checkpoint.checkpointId,
    name: String(checkpoint.name ?? ""),
    definitionHash: String(checkpoint.definitionHash),
    lastConfirmedStep: checkpoint.lastConfirmedStep,
    totalSteps: checkpoint.totalSteps,
    nextStep: checkpoint.nextStep ?? null,
    ...(checkpoint.pendingStep ? { pendingStep: checkpoint.pendingStep } : {}),
    updatedAt: Date.now(),
  };
  writeJsonAtomic(file, nonSensitive);
  return nonSensitive;
}

export async function runMixedWorkflow(workflow, { prepare, review, signal }) {
  const previous = workflow.checkpoint_id ? loadMixedCheckpoint(workflow.checkpoint_id) : null;
  if (previous && (previous.definitionHash !== workflow.definitionHash || previous.totalSteps !== workflow.steps.length)) {
    throw new Error("The workflow definition changed. Start a new run or restore the original definition.");
  }
  if (previous?.pendingStep) throw new Error(`Step ${previous.pendingStep} may already have run. Verify its effect before starting another run.`);
  let completed = previous?.lastConfirmedStep ?? 0;
  if (workflow.from_step !== undefined && workflow.from_step !== completed + 1) {
    throw new Error("Resume at the first unfinished step in the saved checkpoint.");
  }
  const checkpointId = previous?.checkpointId ?? randomUUID();
  const checkpoint = pendingStep => ({
    checkpointId, name: workflow.name, definitionHash: workflow.definitionHash,
    lastConfirmedStep: completed, totalSteps: workflow.steps.length,
    nextStep: completed < workflow.steps.length ? completed + 1 : null,
    ...(pendingStep ? { pendingStep } : {}),
  });
  if (completed === workflow.steps.length) return { completed, checkpoint: checkpoint() };

  const outputs = Object.create(null);
  return review(async () => {
    let pendingStep;
    saveMixedCheckpoint(checkpoint());
    try {
      for (const step of workflow.steps.slice(completed)) {
        signal?.throwIfAborted();
        const dispatch = await prepare(step, template => interpolateMixedTemplate(template, {
          step, inputs: workflow.inputs, stepOutputs: outputs,
        }));
        signal?.throwIfAborted();
        if (["click", "type", "set", "key", "navigate"].includes(step.action)) {
          pendingStep = completed + 1;
          saveMixedCheckpoint(checkpoint(pendingStep));
        }
        const output = await dispatch();
        if (step.id) outputs[step.id] = output;
        if (step.output) outputs[step.output] = output;
        completed++;
        pendingStep = undefined;
        saveMixedCheckpoint(checkpoint());
      }
      return { completed, checkpoint: checkpoint() };
    } catch (error) {
      return {
        completed, checkpoint: checkpoint(pendingStep),
        error: pendingStep ? "The last action could not be confirmed. Inspect its target before trying again." :
          error.name === "AbortError" ? "Workflow cancelled." : error.message,
      };
    }
  });
}

export async function handleDesktopRoutine(name, input, execute) {
  if (name === "mixed_workflow_run") {
    const validated = validateMixedWorkflow(input);
    return execute(validated);
  }
  const args = schemas[name].parse(input);
  if (name === "desktop_routine_save") return storeRecord("desktop-routines", { ...args, version: ROUTINE_FORMAT_VERSION, id: randomUUID() });
  const routines = await listRecords("desktop-routines");
  if (name === "desktop_routines") return routines.map(({ id, name, app, version, steps }) => ({ id, name, app, version: version ?? 1, steps: Array.isArray(steps) ? steps.length : 0 }));
  const selected = routines.find(item => item.id === args.id);
  if (!selected) throw new Error("No saved routine matches this ID.");
  const validated = validateDesktopRoutine(selected);
  // Validation proves the whole definition before review, but the desktop
  // runner can only drive the selected application window. A step aimed at
  // a browser-origin slot must stop here rather than silently run against
  // whichever window happens to be selected.
  const originOnlySlots = new Set((validated.targets ?? []).filter(t => t.origin && !t.app).map(t => t.slot));
  if (validated.steps.some(entry => entry.target && originOnlySlots.has(entry.target))) {
    throw new Error("This routine includes steps for a browser origin target, which the desktop routine runner cannot execute. Run it through a mixed workflow runner.");
  }
  return execute(validated, args.inputs);
}
