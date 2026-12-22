# Native engine patch set

*This directory is repository-only (not shipped verbatim inside the signed Windows bundle; compiled engine and rendered licenses ship under `runtime/` and `licenses/`). See [../README.md](../README.md) for contributor entry points.*

Wintether's native engine is a patched build of the pinned upstream Windows automation driver. This directory pins that upstream source and the complete tracked patch set so the engine can be rebuilt cleanly from source without undocumented prebuilt binaries.

| Item | Value |
| --- | --- |
| Upstream revision | `native/upstream-revision.txt` (`13d7cd259e6ef3bfb04ad83bb4ba2629f4859466`) |
| Patch set | `native/patches/wintether-native.patch` (19 tracked files modified + 3 new files = 22 files) |
| Rust toolchain | Channel `1.97.1` (from upstream `rust-toolchain.toml`, applied automatically by rustup) |
| Cargo lockfile | Upstream `Cargo.lock`, always built with `--locked` |
| Engine settings | Generated into the gitignored `native/stage/` directory by `scripts/build-all.mjs` |
| Licenses | `native/licenses/` (`DotNet.txt`, `DotNet-Notices.txt`, `Node.js.txt`, `Native-Engine.md.tmpl`) |

## Prerequisites and building

Pinned toolchains:

- **Node.js `26.15.0`** (`.node-version`, `package.json` `engines.node`, hard-checked by `scripts/build-all.mjs` and `scripts/bundle-layout.mjs`).
- **.NET 10 SDK `10.0.100+`** (`global.json`).
- **Rust `1.97.1`** with Cargo.

```powershell
npm run build                               # native engine + tray + dist/wintether-<version>
npm run build:native                        # native engine only, staged under native/stage/
node scripts/build-all.mjs --skip-native    # reuse a previous native/stage/ build
```

`scripts/build-all.mjs` performs a partial sparse clone of the upstream repository (`libs/@@UP2@@-driver`, `libs/@@UP2@@`, `libs/images`, `.cargo`) into the gitignored `native/src/`, checks out the pinned SHA, decodes placeholders into `native/stage/`, applies the patch set, builds in release mode with `--locked`, publishes the .NET 10 tray, and stages the bundle.

Useful environment variables:

- `WINTETHER_UPSTREAM_URL` — local mirror path or URL for offline builds.
- `WINTETHER_DRIVER` (with `--skip-native`) — reuse an existing engine binary whose directory contains `engine.json` and `licenses/`.
- `WINTETHER_RELEASE_KEY` — path to an external Ed25519 private PEM key to sign `release-manifest.json`.
- `DOTNET_ROOT` — directory containing a .NET 10 SDK `dotnet.exe` (falls back to `%USERPROFILE%\.dotnet10` and `PATH`).

### Optional MSVC-target build

The default build uses the host (`windows-gnu`) Rust toolchain for clean-machine compatibility, which emits a non-fatal `ld.exe: rsrc merge failure: multiple non-default manifests` warning (the shipped binary still carries the single upstream PerMonitorV2 manifest).

Setting `WINTETHER_NATIVE_TARGET=x86_64-pc-windows-msvc` builds the same pinned, patched engine inside a `vcvarsall` environment (located via `vswhere.exe`, `WINTETHER_VCVARSALL`, or standard VS 2022 installation paths) with **zero** linker-manifest merge warnings. Prerequisites:

1. `rustup toolchain install 1.97.1-x86_64-pc-windows-msvc`
2. Visual Studio 2022 Build Tools (or full VS 2022) with `Microsoft.VisualStudio.Component.VC.Tools.x86.x64` **and** `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre` (Spectre-mitigated libs for x64/x86).

```powershell
$env:WINTETHER_NATIVE_TARGET = "x86_64-pc-windows-msvc"
npm run build:native
```

## Placeholder encoding

The repository branding audit (`npm run audit`) forbids legacy upstream brand words in tracked source files. Upstream identifiers therefore appear in `native/patches/wintether-native.patch` and `native/licenses/Native-Engine.md.tmpl` using `@@UP0@@` (upper case), `@@UP1@@` (capitalized), and `@@UP2@@` (lower case). `scripts/build-all.mjs` decodes them only inside the gitignored `native/stage/` output; shipped bundles preserve the complete upstream license attribution in `licenses/Native-Engine.md`.

## What the patch set changes

Relative to `13d7cd259e6ef3bfb04ad83bb4ba2629f4859466` (**19 modified files, 3 new files**):

- **Modified (core browser & authorization):**
  - `libs/@@UP2@@-driver/rust/crates/@@UP2@@-driver-core/src/authorization.rs` — classify page-data reader as a private observation operation.
  - `.../src/browser/cdp_ws.rs` — allow `Page.createIsolatedWorld` and `Network.getCookies` on existing-profile sockets (gated by origin policy).
  - `.../src/browser/engine.rs`, `grant.rs`, `platform.rs`, `prepare.rs` — carry approved origins and read-only flags in existing-profile grants; enforce origin scoping (`browser_origin_outside_scope`); re-prepare with origin unions.
  - `.../src/browser/mod.rs`, `tools.rs`, `.../src/tool.rs` — register new browser tools and capability tags.
  - `.../src/browser/pointer.rs` — pointer handling and unit tests (`browser::pointer::tests`).
  - `.../src/browser/setup_descriptor.rs` — Opera remote-debugging setup descriptor.
  - `.../src/browser/v2_tests.rs` — update existing-profile CDP allowlist tests for admitted-but-gated methods.
- **Modified (clipboard safety & contract):**
  - `libs/@@UP2@@-driver/rust/Cargo.lock` — locked crate metadata for clipboard support.
  - `libs/@@UP2@@-driver/rust/crates/@@UP2@@-driver-contract/src/inputs.rs` — guarded clipboard input fields (`expected_sequence`).
  - `.../src/clipboard.rs` — guarded compare-and-write semantics and sequence reporting.
  - `libs/@@UP2@@-driver/rust/crates/platform-windows/Cargo.toml` and `.../src/clipboard.rs` — Windows clipboard ownership/sequence verification (`GetClipboardSequenceNumber` post-synthesis check under lock, stale-write refusal).
- **Modified (Windows browser platform):**
  - `libs/@@UP2@@-driver/rust/crates/platform-windows/src/browser_platform.rs` — Opera user-data directory and human-consent refusal hook.
  - `.../src/browser_setup_ui.rs` — compare setup-page UIA address value against `document_url` (handles Opera redirect).
- **New files (3):**
  - `.../src/browser/page_actions.rs` — `browser_pdf`, isolated-world `browser_evaluate`, `browser_new_tab`, `browser_close_tab`.
  - `.../src/browser/page_data.rs` — origin-attested text/table/media/storage/cookie extraction (`Network.getCookies` for `cookie-values`, re-filtered by domain and grant policy).
  - `.../src/browser/phase3b.rs` — `browser_key`, `browser_console`, `browser_network`/`browser_response`, `browser_emulate`(+reset), `browser_install_userscript`/`browser_remove_userscript`.

## Troubleshooting

- **Node version mismatch:** `scripts/build-all.mjs` requires exact `v26.15.0`. If your system `PATH` points to another Node release (such as `26.3.0`), invoke the pinned `node.exe` explicitly.
- **Missing Spectre-mitigated libs (MSVC build):** Install `Microsoft.VisualStudio.Component.VC.Runtimes.x86.x64.Spectre` in Visual Studio Installer, or unset `WINTETHER_NATIVE_TARGET` to use the default GNU build.
- **Patch fails to apply:** Confirm `native/upstream-revision.txt` matches the checked-out commit inside `native/src/`; `scripts/build-all.mjs` resets `native/src/` automatically if it diverges.
- **Linking manifest warning (GNU build):** Expected and non-fatal; use the optional MSVC target for zero warnings.

## Regenerating the patch set

When bumping `native/upstream-revision.txt`: check out the new upstream commit, re-apply changes, capture `git diff` (using `git add -N` for new files), apply placeholder encoding, verify the decoded patch applies cleanly to a fresh sparse clone, and run `npm run build:native`.
