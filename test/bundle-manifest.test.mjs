import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { verifyBundleManifest, writeBundleManifest } from "../scripts/bundle-manifest.mjs";

const RELEASE_PATHS = [
  "install.cmd", "host/wintether.js", "package.json", "package-lock.json",
  "runtime/node.exe", "runtime/Wintether.exe", "runtime/wintether-engine.exe",
  "runtime/engine.json", "node_modules/@modelcontextprotocol/sdk/package.json",
];

async function populateFiles(root, paths) {
  for (const name of paths) {
    const file = join(root, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, name);
  }
}

test("Bundle verification detects changed, missing and added files", async t => {
  const root = await mkdtemp(join(tmpdir(), "wintether-manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await populateFiles(root, RELEASE_PATHS);
  await writeBundleManifest(root, "0.5.1");
  await verifyBundleManifest(root, "0.5.1");
  await assert.rejects(verifyBundleManifest(root, "0.5.2"), /Invalid bundle manifest/);
  await writeFile(join(root, "host/wintether.js"), "changed");
  await assert.rejects(verifyBundleManifest(root, "0.5.1"), /checksum mismatch/);
  await writeFile(join(root, "host/wintether.js"), "host/wintether.js");
  await writeFile(join(root, "unexpected"), "extra");
  await assert.rejects(verifyBundleManifest(root, "0.5.1"), /file count/);
  await rm(join(root, "unexpected"));
  await rm(join(root, "runtime/node.exe"));
  await assert.rejects(verifyBundleManifest(root, "0.5.1"), /Incomplete distribution/);
});

test("Qualification manifest rejects default verification and installability while older release bundles verify", async t => {
  const qualRoot = await mkdtemp(join(tmpdir(), "wintether-qual-manifest-"));
  const relRoot = await mkdtemp(join(tmpdir(), "wintether-rel-manifest-"));
  t.after(async () => {
    await rm(qualRoot, { recursive: true, force: true });
    await rm(relRoot, { recursive: true, force: true });
  });

  await populateFiles(qualRoot, RELEASE_PATHS.filter(p => p !== "install.cmd"));
  await writeBundleManifest(qualRoot, "1.0.0", { qualification: true });
  const qualManifest = JSON.parse(await readFile(join(qualRoot, "release-manifest.json"), "utf8"));
  assert.equal(qualManifest.qualification, true);

  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0"), /Qualification stage cannot be installed/i);
  await verifyBundleManifest(qualRoot, "1.0.0", { allowQualification: true });

  // Planting install.cmd cannot bypass qualification rejection.
  await writeFile(join(qualRoot, "install.cmd"), "@echo off\r\n");
  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0"), /Qualification stage cannot be installed/i);
  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0", { allowQualification: true }), /file count/);
  await rm(join(qualRoot, "install.cmd"));

  // Tampering runtime/host files fails qualification verification.
  for (const target of ["runtime/Wintether.exe", "runtime/wintether-engine.exe", "runtime/node.exe", "host/wintether.js"]) {
    await writeFile(join(qualRoot, target), "tampered");
    await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0", { allowQualification: true }), /checksum mismatch/);
    await writeFile(join(qualRoot, target), target);
  }

  // Non-true qualification field is rejected in both modes.
  qualManifest.qualification = false;
  await writeFile(join(qualRoot, "release-manifest.json"), JSON.stringify(qualManifest, null, 2) + "\n");
  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0"), /Qualification stage cannot be installed/i);
  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0", { allowQualification: true }), /Invalid bundle manifest/);

  // Stripping qualification field still fails because install.cmd is absent.
  delete qualManifest.qualification;
  await writeFile(join(qualRoot, "release-manifest.json"), JSON.stringify(qualManifest, null, 2) + "\n");
  await assert.rejects(verifyBundleManifest(qualRoot, "1.0.0"), /Incomplete distribution: install\.cmd/);

  // Older valid release bundle (no qualification field, install.cmd present) verifies cleanly.
  await populateFiles(relRoot, RELEASE_PATHS);
  await writeBundleManifest(relRoot, "0.7.1");
  const relManifest = JSON.parse(await readFile(join(relRoot, "release-manifest.json"), "utf8"));
  assert.equal("qualification" in relManifest, false);
  await verifyBundleManifest(relRoot, "0.7.1");
  await verifyBundleManifest(relRoot, "0.7.1", { allowQualification: true });
});
