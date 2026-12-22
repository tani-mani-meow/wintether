import { randomUUID } from "node:crypto";
import { ingest, SECRETISH } from "./sites.js";

function recordingUrl(address, origin) {
  const url = new URL(address);
  if (url.origin !== origin) throw new Error("The recording belongs to a different origin.");
  url.username = url.password = url.search = url.hash = "";
  return url.href;
}

export class PersonalRecording {
  #refs = new Map();
  #address;
  #state;
  #write;

  constructor(origin, address, write = events => ingest("wintether", events)) {
    this.#state = { id: randomUUID(), origin, startedAt: Date.now(), events: 0, skipped: 0, paused: false, stopped: false };
    this.#write = write;
    this.#address = recordingUrl(address, origin);
    this.#record("page");
  }

  #record(kind, target) {
    this.#write([{ session: this.#state.id, url: this.#address, t: Date.now(), kind, ...(target ? { target } : {}) }]);
    this.#state.events++;
  }

  observe(address, refs) {
    if (address) this.#address = recordingUrl(address, this.#state.origin);
    this.#refs = new Map((refs ?? []).map(({ ref, role, name }) => [ref, { role, name }]));
  }

  capture(action, reference, address, detail = {}) {
    if (this.#state.paused || this.#state.stopped) return;
    if (this.#state.events >= 100) { this.#state.skipped++; return; }
    if (action !== "navigate" && typeof address === "string" && address) {
      // A parseable address on another origin ends the recording instead of
      // attributing the action to the approved origin. Unparseable addresses
      // keep the historical behaviour (non-navigate callers pass labels).
      try {
        if (new URL(address).origin !== this.#state.origin) {
          this.#state.stopped = true;
          throw new Error("The recording belongs to a different origin.");
        }
      } catch (error) {
        if (error.message === "The recording belongs to a different origin.") throw error;
      }
    }
    if (action === "navigate") {
      try { this.#address = recordingUrl(address, this.#state.origin); }
      catch (error) {
        if (error.message === "The recording belongs to a different origin.") this.#state.stopped = true;
        throw error;
      }
      this.#refs.clear();
      this.#record("navigate");
      return;
    }
    if (action === "key") {
      const key = typeof detail.key === "string" ? detail.key : "";
      const keyRow = this.#refs.get(reference);
      if (!key || key.length > 40 || SECRETISH.test(key) || keyRow?.role === "password" ||
        (keyRow?.name && SECRETISH.test(keyRow.name))) { this.#state.skipped++; return; }
      this.#record("key", { key });
      return;
    }
    const row = this.#refs.get(reference);
    if (!["click", "type", "select", "check"].includes(action) || !row?.name ||
      row.name.length > 120 || SECRETISH.test(row.name)) {
      this.#state.skipped++;
      return;
    }
    if (action === "type" && !["input", "textarea", "textbox", "searchbox", "password"].includes(row.role)) {
      this.#state.skipped++;
      return;
    }
    if (action === "select") {
      const rawValue = typeof detail.value === "string" && detail.value.length <= 120 ? detail.value : undefined;
      const value = rawValue !== undefined && SECRETISH.test(rawValue) ? undefined : rawValue;
      this.#record("select", { name: row.name, role: "select", ...(value === undefined ? {} : { value }) });
      return;
    }
    if (action === "check") {
      this.#record("check", { name: row.name, role: row.role,
        ...(typeof detail.checked === "boolean" ? { checked: detail.checked } : {}) });
      return;
    }
    this.#record(action === "type" ? "input" : "click", {
      name: row.name,
      role: action === "type" ? "textbox" : row.role,
    });
  }

  status() { return { ...this.#state }; }
  setPaused(value) { this.#state.paused = value; return this.status(); }
  stop() { this.#state.stopped = true; return this.status(); }
}
