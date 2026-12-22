// Release signing for local Windows bundles (Phase 9).
//
//   node scripts/sign-bundle.mjs generate-key [--out <pem>]
//   node scripts/sign-bundle.mjs sign <bundle-dir> [--key <pem>]
//   node scripts/sign-bundle.mjs verify <bundle-dir>
//
// The manifest (release-manifest.json) is signed with Ed25519; the detached
// signature lives beside it as release-manifest.sig.json (excluded from the
// manifest's own file count). The private key never enters the repository:
// generate it once into ~/.wintether/release-key.pem (ACL-restricted) and
// point WINTETHER_RELEASE_KEY at it during `npm run build` to sign bundles.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { restrictAcl } from "../host/config.js";

const [mode, target, ...options] = process.argv.slice(2);
const option = name => { const i = options.indexOf(name); return i >= 0 ? options[i + 1] : undefined; };
const defaultKey = join(homedir(), ".wintether", "release-key.pem");
const keyPath = () => resolve(option("--key") ?? process.env.WINTETHER_RELEASE_KEY ?? defaultKey);

if (mode === "generate-key") {
  const out = resolve(option("--out") ?? defaultKey);
  if (existsSync(out)) throw new Error(`Refusing to overwrite existing key: ${out}`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(out, pem, { flag: "wx", mode: 0o600 });
  restrictAcl(out);
  const spki = publicKey.export({ type: "spki", format: "der" });
  console.log(JSON.stringify({
    privateKeyPath: out,
    publicKeySpkiBase64: spki.toString("base64"),
    fingerprintSha256: createHash("sha256").update(spki).digest("hex"),
  }, null, 2));
} else if (mode === "sign" || mode === "verify") {
  if (!target) throw new Error(`Pass the bundle directory to ${mode}.`);
  const bundle = resolve(target);
  const manifestPath = join(bundle, "release-manifest.json");
  const sigPath = join(bundle, "release-manifest.sig.json");
  if (!existsSync(manifestPath)) throw new Error(`No release manifest in ${bundle}`);
  const manifestBytes = readFileSync(manifestPath);
  if (mode === "sign") {
    const pemPath = keyPath();
    if (!existsSync(pemPath)) throw new Error(`Release key not found: ${pemPath}. Run: node scripts/sign-bundle.mjs generate-key`);
    const privateKey = createPrivateKey(readFileSync(pemPath, "utf8"));
    const publicKey = createPublicKey(privateKey);
    const record = {
      format: 1, algorithm: "Ed25519", file: "release-manifest.json",
      publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      signature: sign(null, manifestBytes, privateKey).toString("base64"),
    };
    writeFileSync(sigPath, JSON.stringify(record, null, 2) + "\n");
    console.log(`Signed ${bundle} (signature: release-manifest.sig.json)`);
  } else {
    if (!existsSync(sigPath)) throw new Error("Bundle is not signed (no release-manifest.sig.json).");
    const record = JSON.parse(readFileSync(sigPath, "utf8"));
    if (record.format !== 1 || record.algorithm !== "Ed25519" || record.file !== "release-manifest.json") {
      throw new Error("Invalid signature record.");
    }
    const publicKey = createPublicKey({ key: Buffer.from(record.publicKey, "base64"), format: "der", type: "spki" });
    const ok = verify(null, manifestBytes, publicKey, Buffer.from(record.signature, "base64"));
    console.log(JSON.stringify({ bundle, signed: ok, fingerprintSha256: createHash("sha256").update(Buffer.from(record.publicKey, "base64")).digest("hex") }, null, 2));
    if (!ok) process.exitCode = 1;
  }
} else {
  throw new Error("Usage: sign-bundle.mjs generate-key [--out <pem>] | sign <bundle> [--key <pem>] | verify <bundle>");
}
