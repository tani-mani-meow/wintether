
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { HOME } from "./config.js";

// The three approval modes a local user can pick in the Wintether panel.
// Only the tray writes `approvalMode` to settings.json (no tool exposes it),
// so an agent cannot raise its own mode. The host re-reads the file for every
// decision, so a change applies to future actions only; an approval that is
// already on screen keeps waiting for its original decision.
const APPROVAL_MODES = ["ask", "approve", "full"];
const DEFAULT_APPROVAL_MODE = "approve";

export function approvalMode() {
  let value;
  try {
    value = JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return DEFAULT_APPROVAL_MODE;
    return "ask"; // Unreadable settings must fail closed, never into Full access.
  }
  if (!value || typeof value !== "object") return "ask";
  if (value.approvalMode === undefined) return DEFAULT_APPROVAL_MODE;
  // A present but unrecognized value is invalid policy data: fail closed.
  return APPROVAL_MODES.includes(value.approvalMode) ? value.approvalMode : "ask";
}

// Observations of an authorized target always proceed, in every mode.
const readActions = new Set(["list_windows", "list_apps", "check_permissions", "health_report",
  "end_session", "find", "observe", "tools", "browser_tabs", "browser_tables", "browser_media",
  "browser_video_frame", "browser_pdf", "browser_console", "browser_network", "browser_response",
  "browser_cookies", "browser_storage", "browser_record_stop", "browser_record_status",
  "browser_handoff", "browser_downloads", "browser_wait_download", "browser_record_pause",
  "browser_text", "get_window_state", "get_browser_state", "verify_state", "get_screen_size",
  "get_cursor_position", "clipboard_read", "browser_page_data", "browser_change_requests",
  "browser_change_request"]);
// Actions whose effect depends on the element they touch.
const uncertainActions = new Set(["key", "pointer", "drag", "browser_emulate", "browser_key"]);
// File movement and unfamiliar code ask in "Approve for me".
const transferActions = new Set(["upload", "file_picker", "download", "browser_download"]);
const scriptActions = new Set(["browser_evaluate", "browser_style", "browser_install_userscript"]);
export const consequential = /\b(buy|order|pay|purchase|submit|send|publish|post|delete|remove|transfer|unsubscribe|confirm|book|checkout)\b/i;

const workflowStore = new AsyncLocalStorage();
const inApprovedWorkflow = () => workflowStore.getStore() === true;
export const withWorkflowApproval = run => workflowStore.run(true, run);

export function classifyAction(action, { label = "", submits = false, inspect = false, sensitive = false } = {}) {
  if (action === "dialog" && inspect) return "read";
  // Sensitive reads (cookie/storage/response values) must never be waved
  // through by the read set: sensitivity wins over observation.
  if (sensitive) return "sensitive";
  if (readActions.has(action)) return "read";
  if (transferActions.has(action)) return "transfer";
  if (scriptActions.has(action)) return "script";
  // A browser-owned dialog is answered as part of routine interaction; the
  // browser's own consent UI is never replaced by a Wintether prompt.
  if (action === "dialog") return "routine";
  if (uncertainActions.has(action)) return "uncertain";
  if (action === "clipboard_write") return "consequential";
  if (submits || consequential.test(label)) return "consequential";
  return "routine";
}

// One decision for desktop, managed and personal browser actions, uploads,
// downloads, scripts and workflow steps. `scoped` is the narrower per-site or
// per-application rule; it is applied before the global mode and always wins,
// even in Full access. `unclassified` marks a click whose label and submit
// state could not be determined, which asks in "Approve for me".
export function decideAction({ mode, action, label = "", submits = false,
  inspect = false, sensitive = false, unclassified = false, scoped = null } = {}) {
  const classification = classifyAction(action, { label, submits, inspect, sensitive });
  const scopedKind = scoped?.kind ?? "rule";
  if (scoped?.mode === "blocked") {
    return { decision: "deny", classification, reason: `Blocked by ${scopedKind}.` };
  }
  if (scoped?.mode === "read-only" && classification !== "read") {
    return { decision: "deny", classification, reason: `Read only · ${scopedKind}` };
  }
  if (classification === "read") return { decision: "allow", classification, reason: "Observation" };
  if (scoped?.mode === "every-action" || scoped?.mode === "ask") {
    if (inApprovedWorkflow()) return { decision: "allow", classification, reason: `Approved workflow · ${scopedKind}` };
    return { decision: "ask", classification, reason: `${scopedKind === "site rule" ? "Site" : "Application"} rule asks` };
  }
  if (scoped?.mode === "risky") {
    const risky = classification !== "routine" || unclassified ||
      ((action === "click" || action === "double_click") && !label);
    if (risky) {
      if (inApprovedWorkflow()) return { decision: "allow", classification, reason: `Approved workflow · ${scopedKind}` };
      return { decision: "ask", classification, reason: `${scopedKind} rule asks about risky actions` };
    }
  }
  if (inApprovedWorkflow()) return { decision: "allow", classification, reason: "Approved workflow" };
  const effectiveMode = mode === undefined ? approvalMode() : mode;
  if (effectiveMode === "full") return { decision: "allow", classification, reason: "Full access" };
  if (effectiveMode === "ask") return { decision: "ask", classification, reason: "Ask for approval" };
  // "Approve for me": routine interaction proceeds; anything that could have
  // consequences, moves files, runs a script, or cannot be classified asks.
  if (classification !== "routine" || unclassified) {
    return { decision: "ask", classification, reason: "Approve for me" };
  }
  return { decision: "allow", classification, reason: "Routine action" };
}
