import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const manifestName = "release-manifest.json";
const mandatory = [
  "install.cmd", "host/wintether.js", "package.json", "package-lock.json",
  "runtime/node.exe", "runtime/Wintether.exe", "runtime/wintether-engine.exe",
  "runtime/engine.json", "node_modules/@modelcontextprotocol/sdk/package.json",
];
const qualificationMandatory = mandatory.filter(name => name !== "install.cmd");

async function collect(root, prefix = "") {
  const files = new Map();
  for (const leaf of (await readdir(root)).sort()) {
    const name = prefix + leaf;
    if (name === manifestName || name === "release-manifest.sig.json") continue;
    // Windows paths are case insensitive. Refuse aliases and links in the payload.
    if (/[/:*?"<>|\\\u0000-\u001f]|[. ]$/.test(leaf)) throw new Error("Invalid bundle filename.");
    const path = join(root, leaf);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const [child, full] of await collect(path, name + "/")) files.set(child, full);
    } else if (stat.isFile()) files.set(name, path);
    else throw new Error(`Unsupported bundle entry: ${name}`);
  }
  return files;
}

async function hash(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

async function bundleFiles(root, required = mandatory) {
  const files = await collect(root);
  const names = new Set([...files.keys()].map(name => name.toLowerCase()));
  if (names.size !== files.size) throw new Error("Duplicate bundle filename.");
  for (const name of required) if (!files.has(name)) throw new Error(`Incomplete distribution: ${name}`);
  return files;
}

export async function writeBundleManifest(root, version, { qualification = false } = {}) {
  const required = qualification === true ? qualificationMandatory : mandatory;
  const files = [];
  for (const [name, path] of await bundleFiles(root, required)) files.push({ name, sha256: await hash(path) });
  const manifest = {
    format: 1,
    platform: "win32-x64",
    version,
    ...(qualification === true ? { qualification: true } : {}),
    files,
  };
  await writeFile(join(root, manifestName), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
}

export async function verifyBundleManifest(root, version, { allowQualification = false } = {}) {
  const manifest = JSON.parse(await readFile(join(root, manifestName), "utf8"));
  if (manifest.format !== 1 || manifest.platform !== "win32-x64" || manifest.version !== version ||
    !Array.isArray(manifest.files)) throw new Error("Invalid bundle manifest.");
  if (manifest.qualification !== undefined) {
    if (!allowQualification) {
      throw new Error("Qualification stage cannot be installed or treated as a release bundle.");
    }
    if (manifest.qualification !== true) {
      throw new Error("Invalid bundle manifest.");
    }
  }
  const required = manifest.qualification === true ? qualificationMandatory : mandatory;
  const files = await bundleFiles(root, required);
  if (files.size !== manifest.files.length) throw new Error("The bundle file count does not match the manifest.");
  for (const { name, sha256 } of manifest.files) {
    const path = files.get(name);
    if (!path || sha256 !== await hash(path)) throw new Error(`Bundle checksum mismatch: ${name}`);
    files.delete(name);
  }
  if (files.size) throw new Error("The manifest omits bundle files.");
}
