// PDFs for save_pdf: writes what Chromium printed, or builds a PDF from
// page-sized JPEG screenshots (one image per page, no text layer).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { kb } from "./files.js";

function downloadsDir() {
  return process.env.WINTETHER_DOWNLOADS || path.join(os.homedir(), "Downloads");
}

const safe = (s) => String(s || "").replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 100);

function pdfName(filename, title) {
  let n = safe(path.basename(String(filename || ""))) || safe(title) || "page";
  if (!/\.pdf$/i.test(n)) n += ".pdf";
  return n;
}

function unique(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; ; i++) {
    const q = path.join(dir, `${name} (${i})${ext}`);
    if (!fs.existsSync(q)) return q;
  }
}

// Pages in a PDF Chromium printed: each page object has /Type /Page.
function pageCount(buf) {
  const m = buf.toString("latin1").match(/\/Type\s*\/Page(?![a-z])/g);
  return m ? m.length : 0;
}

// images: [{ data: base64 JPEG, width, height }] in pixels. Each becomes a page
// 595 points wide (A4), as tall as its image needs.
function imagesToPdf(images) {
  const objs = [];
  const add = (body) => { objs.push(body); return objs.length; };
  const catalog = add(null);
  const pages = add(null);
  const kids = [];
  for (const img of images) {
    const jpg = Buffer.from(img.data, "base64");
    const w = 595, h = Math.round((595 * img.height) / img.width);
    const im = add([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, "latin1"), jpg, Buffer.from("\nendstream", "latin1")]);
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    const content = add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${im} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`;
  objs[pages - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const parts = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  let size = parts[0].length;
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(size);
    // Push header/body/footer buffers directly instead of concatenating each
    // object (and each image) into a fresh copy first; bytes are identical.
    const header = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const footer = Buffer.from("\nendobj\n", "latin1");
    const bodies = Array.isArray(body) ? body : [Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1")];
    parts.push(header, ...bodies, footer);
    size += header.length + footer.length + bodies.reduce((total, b) => total + b.length, 0);
  });
  const xref = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

function writePdf(buf, filename, title) {
  const dir = downloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = unique(path.join(dir, pdfName(filename, title)));
  fs.writeFileSync(file, buf);
  return file;
}

// Asks the tab for a PDF and stores it. Returns the text for the agent.
export async function savePdfFrom(hub, handle, { title, ...p }) {
  const r = await hub.callTab(handle, "savePdf", p, 330000);
  if (r.kind === "dialog") {
    const name = pdfName(p.filename, title);
    if (r.status === "canceled" || r.status === "not_saved") return "The user closed Firefox's Save as PDF dialog without saving. Call again with as_image: true to make a PDF from screenshots with no dialog.";
    const guess = path.join(downloadsDir(), name);
    return `The user saved it through Firefox's dialog (${r.status}). Firefox doesn't say where; the name was ${name}${fs.existsSync(guess) ? `, and it is at\n${guess}` : ", in the folder they picked"}.`;
  }
  let buf, note;
  if (r.kind === "print") {
    buf = Buffer.concat(r.chunks.map((c) => Buffer.from(c, "base64")));
    if (buf.subarray(0, 5).toString() !== "%PDF-") throw new Error("Chrome didn't return a PDF.");
    const n = pageCount(buf);
    note = `${n} page${n === 1 ? "" : "s"}, ${kb(buf.length)}. The text is selectable.`;
  } else {
    if (!r.images?.length) throw new Error("Couldn't capture the page.");
    buf = imagesToPdf(r.images);
    note = `${r.images.length} page${r.images.length === 1 ? "" : "s"}, ${kb(buf.length)}, made from screenshots of the page, so the text isn't selectable${r.fallback ? " (printing needs Chrome with Real input on)" : ""}.${r.truncated ? ` The page is longer than that: the PDF stops at ${r.maxPages || r.images.length} pages.` : ""}`;
  }
  return `Saved ${writePdf(buf, p.filename, title)}\n${note}`;
}
