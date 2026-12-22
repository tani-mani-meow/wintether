import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const home = mkdtempSync(join(tmpdir(), "wintether-transfer-"));
process.env.WINTETHER_HOME = home;
const { FLOW_FORMAT_VERSION, getFlow, listFlows, saveFlow } = await import("../host/flows.js");
const { exportLibrary, importLibrary, scrubFlowForExport } = await import("../host/library-transfer.js");
const { listRecords, storeRecord } = await import("../host/browser-library.js");

test.after(() => rmSync(home, { recursive: true, force: true }));

test("Saved flows carry the format version; legacy files read as v1", () => {
  const saved = saveFlow({ site: "example.com", name: "Versioned", steps: [{ do: "open", url: "https://example.com/" }] });
  assert.equal(saved.version, FLOW_FORMAT_VERSION);
  assert.equal(getFlow("Versioned", "example.com").version, FLOW_FORMAT_VERSION);
  const legacyDir = join(home, "sites", "legacy.example.com", "flows");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, "old.json"), JSON.stringify({
    id: "old", name: "Old", site: "legacy.example.com", steps: [{ do: "open", url: "https://legacy.example.com/" }],
    created: 1, updated: 2, runs: 0,
  }));
  assert.equal(getFlow("Old", "legacy.example.com").version, 1);
});

test("Export scrubs secret-looking values into named inputs and disables scripts", async () => {
  saveFlow({ site: "example.com", name: "Secretish", steps: [
    { do: "type", name: "Code", value: "1234 5678 9012" },
  ] });
  await storeRecord("scripts", { id: "11111111-1111-4111-8111-111111111111", name: "S",
    origin: "https://example.com", kind: "javascript", code: "1", enabled: true });
  const bundle = await exportLibrary(listRecords);
  const flow = bundle.flows.find(candidate => candidate.name === "Secretish");
  assert.equal(flow.steps[0].value.startsWith("{{input-"), true);
  assert.ok(flow.inputs.some(input => input.name === flow.steps[0].value.slice(2, -2)));
  assert.equal(bundle.scripts[0].enabled, false);
  assert.equal(JSON.stringify(bundle).includes("1234 5678 9012"), false);
});

test("Import validates, lands inert, and skips conflicts and bad records", async () => {
  const bundle = {
    format: 1,
    flows: [
      { name: "Imported", site: "example.com", steps: [{ do: "open", url: "https://example.com/" }] },
      { name: "Imported", site: "example.com", steps: [{ do: "open", url: "https://example.com/" }] },
      { name: "Broken", site: "example.com", steps: [{ do: "type" }] },
    ],
    scripts: [
      { name: "Good", origin: "https://example.com", kind: "javascript", code: "1" },
      { name: "Bad", origin: "file:///etc/passwd", kind: "javascript", code: "1" },
    ],
    watches: [{ name: "W", url: "https://example.com/", text: "Hi", interval_minutes: 60 }],
  };
  const summary = await importLibrary(bundle, { storeRecord });
  assert.equal(summary.flows, 1);
  assert.equal(summary.scripts, 1);
  assert.equal(summary.watches, 1);
  assert.equal(summary.skipped.length, 3);
  const scripts = await listRecords("scripts");
  assert.equal(scripts.find(record => record.name === "Good").enabled, false);
  const watches = await listRecords("watches");
  assert.equal(watches.find(record => record.name === "W").enabled, false);
  assert.ok(listFlows("example.com").some(flow => flow.name === "Imported"));
});

test("Scrubbing leaves ordinary values and existing holes untouched", () => {
  const scrubbed = scrubFlowForExport({ steps: [
    { do: "type", name: "City", value: "Berlin" },
    { do: "type", name: "Token", value: "{{input-keep}}" },
  ], inputs: [{ name: "input-keep" }] });
  assert.equal(scrubbed.steps[0].value, "Berlin");
  assert.equal(scrubbed.steps[1].value, "{{input-keep}}");
});
