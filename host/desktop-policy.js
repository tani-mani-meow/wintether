
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config.js";
import { classifyAction, decideAction } from "./approval.js";

const modes = new Set(["allow", "ask", "read-only", "blocked"]);
const discovery = new Set(["list_windows", "list_apps", "check_permissions", "health_report", "end_session"]);
const observations = new Set(["get_window_state", "get_browser_state", "verify_state"]);
const globalGeometry = new Set(["get_screen_size", "get_cursor_position"]);
const sharedOperations = new Set(["clipboard_read", "clipboard_write", "get_desktop_state", "zoom",
  "start_recording", "stop_recording", "get_recording_state"]);

export const appKey = value => typeof value === "string" ? value.trim().toLowerCase().replace(/\.exe$/, "") : "";

export function appPolicies() {
  let settings;
  try { settings = JSON.parse(readFileSync(join(HOME, "settings.json"), "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return new Map();
  }
  // An unrecognized saved mode is invalid policy data: ask rather than
  // silently widening the application to the global default.
  return new Map(Object.entries(settings?.appPolicies ?? {})
    .map(([name, mode]) => [appKey(name), modes.has(mode) ? mode : "ask"])
    .filter(([key]) => key));
}

export async function authorizeDesktop(name, args, rules, call, approve, signal) {
  // Browser-tab scopes carry target_id and are decided by the browser path;
  // a desktop action that merely mentions target_id must not skip the
  // application rules below.
  const tabScoped = "target_id" in args && (name.startsWith("browser_") || name === "get_browser_state");
  if (discovery.has(name) || globalGeometry.has(name) || tabScoped) return;
  const restricted = [...rules.values()].some(mode => mode !== "allow");
  if (restricted && sharedOperations.has(name)) {
    throw new Error("This shared desktop operation cannot be isolated to an application while application restrictions are active.");
  }
  const classification = classifyAction(name, { label: typeof args.label === "string" ? args.label : "" });
  const browserAction = name.startsWith("browser_");
  // Without any application rule the global approval mode still decides for
  // mutating desktop actions. Browser actions are decided by the browser
  // path in wintether-tools/managed-browser, so they are not asked twice.
  if (!rules.size && (browserAction || classification === "read")) return;

  let identify;
  if (name === "launch_app") {
    identify = async () => {
      if (typeof args.name !== "string" || args.bundle_id || args.url || args.urls || args.additional_arguments) {
        if (rules.size) throw new Error("Use the exact Windows application name when application policies are configured.");
        return typeof args.name === "string" ? args.name : "an application";
      }
      const result = await call("list_apps", {}, signal);
      const candidates = result.structuredContent?.apps ?? [];
      const names = [...new Set(candidates.filter(app => appKey(app.name) === appKey(args.name)).map(app => app.name))];
      if (result.isError || names.length !== 1) throw new Error("Choose an exact application name from find.");
      return names[0];
    };
  } else if (args.pid != null && args.window_id != null) {
    identify = async () => {
      const result = await call("list_windows", { pid: args.pid }, signal);
      const window = result.structuredContent?.windows?.find(item => item.pid === args.pid && item.window_id === args.window_id);
      if (result.isError || !window?.app_name) throw new Error("The application window could not be verified. Use find again.");
      return window.app_name;
    };
  } else {
    if (browserAction && !("pid" in args || "window_id" in args)) return;
    if (restricted) {
      throw new Error("This operation needs a specific application window while application restrictions are active.");
    }
    // No window to scope a rule to: the global mode decides with a generic prompt.
    const decision = decideAction({ action: name, label: typeof args.label === "string" ? args.label : "",
      unclassified: (name === "click" || name === "double_click") && !(typeof args.label === "string" && args.label) });
    if (decision.decision === "ask" && !await approve?.("Allow this Windows action?", name.replaceAll("_", " "), signal)) {
      throw new Error("Windows action approval was denied or unavailable.");
    }
    // A late approval must not execute a cancelled/revoked action.
    signal?.throwIfAborted();
    return;
  }

  const app = await identify();
  const key = appKey(app);
  if (key === "wintether" && !observations.has(name) && !discovery.has(name)) {
    throw new Error("Wintether's own control window cannot be automated. Use the tray directly.");
  }
  const mode = rules.get(key) ?? "allow";
  if (mode === "blocked") throw new Error(`${app} is blocked in Wintether settings.`);
  let prompted = false;
  if (!observations.has(name)) {
    if (mode === "read-only") throw new Error(`${app} is read-only in Wintether settings.`);
    const scoped = mode === "ask" ? { mode: "ask", kind: "application rule" } : null;
    const decision = browserAction
      ? { decision: scoped ? "ask" : "allow" }
      : decideAction({ action: name, label: typeof args.label === "string" ? args.label : "", scoped,
          unclassified: (name === "click" || name === "double_click") && !(typeof args.label === "string" && args.label) });
    if (decision.decision === "ask") {
      prompted = true;
      if (!await approve?.("Allow this Windows action?", `${app} · ${name.replaceAll("_", " ")}`, signal)) {
        throw new Error("Windows action approval was denied or unavailable.");
      }
    }
  }
  // Cancellation/revocation wins over a late approval, before any further
  // driver traffic. After a prompt (or under an ask rule) the window must
  // still belong to the approved application, and its policy must be the
  // one that was approved; otherwise this action must not execute.
  signal?.throwIfAborted();
  const stillSameApp = observations.has(name) || !(prompted || mode === "ask") ||
    appKey(await identify()) === key;
  signal?.throwIfAborted();
  if (!stillSameApp || (appPolicies().get(key) ?? "allow") !== mode) {
    throw new Error("The application or its policy changed. Find the window again.");
  }
}
