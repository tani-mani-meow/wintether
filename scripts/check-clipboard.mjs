import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hasNonTextClipboardFormats } from "../host/clipboard-restore.js";

assert.ok(process.argv[2], "Pass the path to a signed local Windows bundle.");
const bundle = resolve(process.argv[2]);
assert.ok(!process.env.WINTETHER_DRIVER, "Clear WINTETHER_DRIVER before verifying the packaged engine.");
const guardOnly = process.argv.includes("--guard-only");
const { Driver } = await import(pathToFileURL(join(bundle, "host", "wintether-driver.js")).href);
const direct = new Driver();
const home = await mkdtemp(join(tmpdir(), "wintether-clipboard-check-"));
const client = new Client({ name: "wintether-clipboard-check", version: "1.0.0" });
const marker = `Wintether verification ${randomUUID()}`;
let original;
let markerSequence;

const read = async () => {
  const response = await direct.call("clipboard_read", { include_text: true });
  assert.equal(!!response.isError, false, "The Windows clipboard could not be read.");
  return response.structuredContent;
};

try {
  const definition = (await direct.ready()).get("clipboard_write");
  assert.ok(definition?.inputSchema?.properties?.expected_sequence, "Use a Windows bundle with compare-and-write clipboard support.");
  const station = process.env.WINTETHER_CLIPBOARD_FIXTURE_STATION;
  if (station) {
    const observed = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -Namespace Wintether -Name ClipboardTest -MemberDefinition " +
      "'[DllImport(\"user32.dll\")] public static extern IntPtr GetProcessWindowStation(); " +
      "[DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder value, uint length, out uint needed);'; " +
      "$name = [System.Text.StringBuilder]::new(256); $size = 0; " +
      "if ([Wintether.ClipboardTest]::GetUserObjectInformation([Wintether.ClipboardTest]::GetProcessWindowStation(), 2, $name, 512, [ref]$size)) { $name.ToString() }",
    ], { windowsHide: true, encoding: "utf8" }).trim();
    assert.ok(station.toLowerCase() !== "winsta0" && observed.toLowerCase() === station.toLowerCase(),
      "Refusing to seed text outside the private verification clipboard.");
    const blank = await read();
    assert.equal(blank.types?.length, 0, "The supposedly private clipboard already contains a format.");
    assert.ok(blank.text === null || blank.text === undefined, "The supposedly private clipboard already contains text.");
    const seeded = await direct.call("clipboard_write", { text: "Private Windows clipboard fixture" });
    assert.equal(!!seeded.isError, false, "The private clipboard fixture could not be initialized.");
    const seededReadback = await read();
    assert.ok(Number.isInteger(seeded.structuredContent?.sequence), "The native write did not return an owned sequence.");
    assert.equal(seededReadback.sequence, seeded.structuredContent.sequence,
      "The native write did not return the final sequence after Windows added text formats.");
    console.log("PASS private window station and final native clipboard sequence verified");
  }
  original = await read();

  if (guardOnly) {
    // Zero is never a live Windows sequence. This exercises the actual
    // native lock and refusal without depending on restorable clipboard data.
    const rejected = await direct.call("clipboard_write", { text: marker, expected_sequence: 0 });
    assert.equal(rejected.isError, true, "A write with an impossible sequence must refuse.");
    assert.match(rejected.content?.[0]?.text ?? "", /clipboard changed before the write/i);
    assert.equal((await read()).sequence, original.sequence, "Clipboard sequence changed during the guard probe.");
    console.log("PASS native Windows guard refuses a stale write without changing the clipboard");
  } else if (!Number.isInteger(original.sequence) || typeof original.text !== "string" || hasNonTextClipboardFormats(original)) {
    console.log("SKIP clipboard write probes: the existing clipboard does not contain safely restorable plain text.");
    process.exitCode = 2;
  } else {
    // Windows never issues sequence zero. Verify refusal before the
    // positive test, using the existing restorable text as cleanup state.
    const rejected = await direct.call("clipboard_write", { text: marker, expected_sequence: 0 });
    if (!rejected.isError) markerSequence = rejected.structuredContent?.sequence;
    assert.equal(rejected.isError, true, "A write with an impossible sequence must refuse.");
    assert.match(rejected.content?.[0]?.text ?? "", /clipboard changed before the write/i);
    assert.equal((await read()).sequence, original.sequence, "The rejected write changed the clipboard.");
    console.log("PASS native Windows guard refuses a stale write without changing the clipboard");

    await writeFile(join(home, "settings.json"), JSON.stringify({ approvalMode: "full" }));
    await client.connect(new StdioClientTransport({
      command: join(bundle, "runtime", "node.exe"), args: [join(bundle, "host", "wintether.js")],
      env: { ...process.env, WINTETHER_HOME: home }, stderr: "inherit",
    }));
    const result = await client.callTool({
      name: "call", arguments: { name: "clipboard_write", args: { text: marker, expected_sequence: original.sequence } },
    });
    assert.equal(!!result.isError, false, "The guarded clipboard test write was refused.");
    const written = await read();
    assert.ok(written.text === marker, "The temporary text did not reach the clipboard.");
    markerSequence = written.sequence;
    const deadline = performance.now() + 5000;
    let current = written;
    while (current.text === marker && performance.now() < deadline) {
      await delay(150);
      current = await read();
    }
    assert.ok(current.text === original.text,
      `The host did not restore the original text (prior sequence: ${original.sequence}, temporary sequence: ${written.sequence}, final sequence: ${current.sequence}).`);
    console.log("PASS packaged host restored the original plain text after a guarded clipboard write");
  }
} finally {
  try {
    if (original && Number.isInteger(markerSequence)) {
      const current = await read();
      if (current.text === marker && current.sequence === markerSequence) {
        const restored = await direct.call("clipboard_write", {
          text: original.text, expected_sequence: markerSequence,
        });
        if (restored.isError) console.error("Clipboard changed before cleanup or could not be restored.");
      }
    }
  } finally {
    await client.close().catch(() => {});
    await direct.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
