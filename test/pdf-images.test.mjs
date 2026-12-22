import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const downloads = mkdtempSync(join(tmpdir(), "wintether-pdf-images-"));
process.env.WINTETHER_DOWNLOADS = downloads;
const { savePdfFrom } = await import("../host/pdf.js");

test.after(() => rmSync(downloads, { recursive: true, force: true }));

// Characterization: the screenshot-to-PDF byte layout (object order, xref
// offsets, stream framing) must stay byte-identical across the
// imagesToPdf copy-reduction refactor (F-22b). Golden values captured from
// the pre-refactor implementation with these exact fake images.
test("screenshot PDF output is byte-identical to the golden fixture", async () => {
  const img = (n, seed) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + seed) % 256)).toString("base64");
  const hub = { callTab: async () => ({ images: [
    { data: img(64, 11), width: 800, height: 600 },
    { data: img(48, 7), width: 595, height: 842 },
  ] }) };
  const out = await savePdfFrom(hub, "tab", { filename: "golden.pdf", title: "Golden" });
  assert.match(out, /^Saved .+\n2 pages,/);
  const file = out.split("\n")[0].replace(/^Saved /, "");
  const buf = readFileSync(file);
  assert.equal(buf.length, 1234);
  assert.equal(createHash("sha256").update(buf).digest("hex"),
    "c36ae52294ba034d233e0bbe8310d9c143a7c0da4381453b208af46ac03fdfa1");
  assert.ok(buf.toString("latin1").startsWith("%PDF-1.4\n"));
  assert.ok(buf.toString("latin1").endsWith("%%EOF\n"));
});
