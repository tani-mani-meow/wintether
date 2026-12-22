import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolveRoot();
function resolveRoot() {
  return dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
}
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("Phase 1 pins: .NET 10 SDK, net10 tray, Node 26.15.0", () => {
  const globalJson = JSON.parse(read("global.json"));
  assert.match(globalJson.sdk.version, /^10\.0\./, "global.json must pin a .NET 10 SDK line");
  assert.match(read("tray/Wintether.csproj"), /<TargetFramework>net10\.0-windows<\/TargetFramework>/);
  assert.equal(read(".node-version").trim(), "26.15.0");
  const pkg = JSON.parse(read("package.json"));
  assert.match(pkg.engines.node, /26/, "package.json engines must pin Node 26");
  assert.equal(pkg.scripts.build, "node scripts/build-all.mjs");
  assert.equal(pkg.scripts["build:native"], "node scripts/build-all.mjs --native-only");
});

test("Native patch set is pinned, placeholder-encoded and complete", () => {
  assert.match(read("native/upstream-revision.txt").trim(), /^[0-9a-f]{40}$/);
  const patch = read("native/patches/wintether-native.patch");
  assert.ok(patch.includes("@@UP2@@-driver"), "patch paths must use placeholders");
  assert.ok(patch.includes("page_data.rs"), "patch must include the new page-data file");
  const legacy = Buffer.from("Y3Vh", "base64").toString("ascii");
  const decoded = patch
    .replaceAll("@@UP0@@", legacy.toUpperCase())
    .replaceAll("@@UP1@@", legacy[0].toUpperCase() + legacy.slice(1))
    .replaceAll("@@UP2@@", legacy);
  assert.ok(decoded.includes("BrowserProduct::Opera"), "decoded patch must carry the Opera descriptor");
  assert.ok(decoded.includes("browser_page_data"), "decoded patch must register the page-data tool");
  assert.ok(read("native/licenses/Native-Engine.md.tmpl").includes("@@UP1@@"));
  for (const name of ["Node.js.txt", "DotNet.txt", "DotNet-Notices.txt"]) {
    assert.ok(read(join("native", "licenses", name)).length > 0, `${name} must be tracked`);
  }
  assert.ok(read("scripts/build-all.mjs").includes("--native-only"));
});
