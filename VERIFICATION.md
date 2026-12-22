# Wintether verification evidence

## Release verification — `1.0.0` (2026-12-22)

| Field | Value |
| --- | --- |
| **Version** | `1.0.0` (`private: true` npm package) |
| **Release gate (`npm run verify:release`)** | **150/150 closed** (Managed `66/66`: 63 `verified` + 3 `replaced`; Personal `66/66`: 64 `verified` + 2 `replaced`; Product `18/18`: 18 `verified`; 0 open) |
| **Test environment** | Windows x64, Node.js `v26.15.0` (bundled runtime), .NET 10 SDK (`10.0.100+` per `global.json`), Rust `1.97.1-x86_64-pc-windows-msvc` + VS 2022 Build Tools |
| **Source provenance** | Base Git revision `4b3a9abebf007522cd61dc112ac6ae31654e1d92`; pinned upstream native commit `13d7cd259e6ef3bfb04ad83bb4ba2629f4859466` + `native/patches/wintether-native.patch` (19 modified + 3 new files) |
| **Signed final bundle** | `dist/wintether-1.0.0-final` (immutable; 3,843 files, 340,826,576 bytes uncompressed) |
| **Ed25519 signing fingerprint** | `411b2fa02b63a67dfe30ec1795f48095cf1b423cf1c23c44619c6e3c4842eed9` (`signed: true`) |
| **Final `release-manifest.json` SHA-256** | `4f77e8ab5079d958fa6185c06cfe6050fe626c4116434dfec1d86304601e91fb` |
| **Local draft release ZIP** | `Wintether-1.0.0-windows-x64.zip` (`129,761,710` bytes, single top-level folder `Wintether-1.0.0-windows-x64/`) |
| **Local draft ZIP SHA-256** | `e01c1032ae877a42fa71a35a280eb4bbb262185142bfb59011a45d2de0e53db4` |
| **Qualification stage digest** | `dist/wintether-1.0.0-qual-stage` (non-installable, omits 6 installer entrypoints) — `release-manifest.json` SHA-256 `1ed54abc3e6833e5e945d7b73faf58cfe6e16c097d429501da287f4b520694aa` |
| **Quarantined draft (do not install)** | `dist/wintether-1.0.0` (failed bundle branding audit; replaced by `dist/wintether-1.0.0-final`) |
| **Rollback bundle preserved** | `0.7.1` candidate-22 (`signed: true`, same Ed25519 fingerprint, `release-manifest.json` SHA-256 `8cf8565fce9ae4cc778221bafc924ad0a2e7a426cf839f5158f26496d5992453`) |
| **Authenticode signing** | `Wintether.exe` and `wintether-engine.exe`: `NotSigned`; bundled `node.exe`: `Valid` (upstream Node.js signature) |
| **Release decision** | **Ready for manual local Windows x64 installation** (no public GitHub release URL published yet) |

> **Documentation note:** The immutable signed `1.0.0` bundle embeds an earlier `VERIFICATION.md` (before the post-signing summary block and this GitHub rewrite), `README.md`, `CHANGELOG.md`, and `BENCHMARKS.md`. `THREAT_MODEL.md`, `native/`, `test/`, `tray/`, and `tray.Tests/` are repository-only.

### Checks executed directly on `1.0.0`

Qualification ran in an isolated source copy (`1.0.0`) leaving the prior `0.7.1` tree untouched on `HEAD` `4b3a9abebf007522cd61dc112ac6ae31654e1d92`. Note: the 5 documented replacements in `capabilities.json` are `managed/request_bypass`, `managed/load_tools`, `personal/load_tools`, `managed/call_tool`, and `personal/call_tool`.

| Check | Result | Notes |
| --- | --- | --- |
| `scripts/verify-local.mjs` | **PASS** | `78` JS syntax checks; `212 pass / 0 fail / 2 skip` (Windows-gated live suites); source branding `167` files; `npm audit` `0` vulnerabilities. |
| `tray.Tests` (`.NET 10 Release`) | **PASS** | `7/7` (includes High Contrast `StateBadge` refresh and animation gating). |
| `scripts/check-windows.mjs` | **PASS** | `214/214`, `0` skipped. |
| `scripts/check-windows.mjs browsers` | **PASS** | `6/6` managed Chrome, Opera, Edge × temporary and dedicated. |
| `scripts/check-managed-resilience.mjs` | **PASS** | `8/8`. |
| `scripts/check-managed-capabilities.mjs` (`WINTETHER_MANAGED_HEADED=1`) | **PASS** | `42/42` across all 6 browser/mode combinations including `handoff`. |
| `scripts/check-clipboard.mjs` (`run-private-clipboard-test.exe --fresh-logon`) | **PASS** | Private window station + final native sequence check + stale-write refusal + packaged host plain-text restore; owner desktop clipboard untouched. |
| `scripts/check-popup.mjs` | **PASS** | `--framing-selftest` `9/9`; Light, Dark, High Contrast (`surfaceRGB=(0,0,0) diff=0`, `accentRGB=(214,180,253) diff=0`, `textContrast=21:1`, restored `dwFlags=0x7e scheme="High Contrast #2"`, `0` leaked listeners); audio peak meter `PASS tray sample peak=0.0169096`. |
| `scripts/benchmark-suite.mjs` | **PASS** | `376/376` attempts ok, `955` initial tokens, `0.82 ms` warm discovery p95, `84,308 K` host WS, `88.6%` reduction vs native baseline, `5/5` browser-to-desktop transfers. |
| `scripts/perf-budget.mjs --minutes 5` | **PASS** | `955` tokens (`< 2000`), `0.95 ms` warm p95 (`< 10 ms`), `98.6 MB` host WS (`< 150 MB`), `25.4 MB` engine WS, `0.017%` combined idle CPU over `301.0 s` (`< 1%`), `1,539 ms` crash recovery (`< 10 s`, within `2 s` engineering target), `505 ms` emergency-stop ack (`< 1 s`). |
| Native core unit test (`cargo +1.97.1-x86_64-pc-windows-msvc test --target x86_64-pc-windows-msvc --locked`) | **PASS** | `browser::pointer::tests` `7/7`. |
| Secret scan (`gitleaks` via verification script) | **PASS** | `0` leaks in `167` tracked and non-ignored files. |
| `scripts/check-desktop-apps.mjs` | **4 pass / 1 fail / 1 skip** | Explorer, Calculator (`Display is 1`), VS Code, and Word passed with `restoredAfterCleanup=true`. Settings skipped (already open; harness refuses to touch pre-existing windows). Notepad passed observe, set, recording pause/resume, parameterized routine, restart, stale-handle refusal, replay, blocked/read-only/ask policies across all 3 modes, and managed Chrome table to live Notepad workflow with checkpoint resume; failed only `verifyDisplayInput` initial foreground precondition (`fixture must begin behind another window`). |
| Release-gate negative check | **PASS** | `scripts/package-wintether.mjs` exited `1` before creating output while `1.0.0` inventory was open. |

### Exceptions and carried-forward `0.7.1` evidence

A **3,828-file SHA-256 identity check** confirmed that `dist/wintether-1.0.0-qual-stage` matches the prior `0.7.1` candidate-22 across all binaries (`runtime/wintether-engine.exe`, `runtime/Wintether.exe`, `runtime/node.exe`, `runtime/engine.json`), all `host/*.js`, `skills/`, `scripts/`, `licenses/`, and `node_modules/`. Only `9` metadata/doc/manifest files differed and `6` installer entrypoints were intentionally omitted from the qualification stage.

Based on that identity match, the following `0.7.1` runs were explicitly carried forward (owner-approved) rather than freshly re-run as `1.0.0`:

- **Signed-in Chrome and Opera personal-browser runs** (`scripts/check-personal.mjs` and `--release-checks` from `0.7.1` candidate-15 through candidate-22). Edge personal-profile attachment is **not verified**.
- **Notepad `verifyDisplayInput`** (`100%/125%/150%` display scaling including `x=-40` placement) from `0.7.1` candidate-18 (manifest SHA-256 `82b0481c5c45320b2cf9d27ec191ca0ec7b1eb9768868bb3b04e03d292ecb21b`).

### Final signed bundle checks (`dist/wintether-1.0.0-final`)

Stage-vs-final comparison confirmed **3,832 identical files by SHA-256**, `5` expected metadata/doc/manifest/sig differences (`capabilities.json`, `FEATURES.md`, `VERIFICATION.md`, `release-manifest.json`, `release-manifest.sig.json`), `0` missing, and `6` installer entrypoints added as expected.

Packaged checks (with `WINTETHER_DRIVER` cleared, using bundled `runtime/node.exe` `v26.15.0`):

- `doctor --json`: exit `0` (`errors: 0`, `76` driver tools, Node `v26.15.0`, 1 expected default-settings notice).
- `verify --all`: exit `0` (`bundle` ok, `release-inventory` `150/150`, `0` open).
- Packaged `scripts/check-features.mjs --release`: exit `0`.
- `scripts/sign-bundle.mjs verify`: exit `0` (`signed: true`, fingerprint `411b2fa02b63a67dfe30ec1795f48095cf1b423cf1c23c44619c6e3c4842eed9`).
- `scripts/check-branding.mjs --bundle`: exit `0` (`59` files PASS).
- `scripts/check-popup.mjs`: PASS (`0` leaked listeners).
- `scripts/check-installer.mjs` (`1.0.0-final` over `0.7.1-candidate-22`): `10/10` scenarios PASS (scratch cleaned).
- Post-test signature & branding recheck: PASS.

### Local draft ZIP verification

- `Wintether-1.0.0-windows-x64.zip` (`129,761,710` bytes, SHA-256 `e01c1032ae877a42fa71a35a280eb4bbb262185142bfb59011a45d2de0e53db4`): single top-level folder `Wintether-1.0.0-windows-x64/`, `3,843` files, `597` dirs, `0` symlinks/reparse/traversal entries.
- Re-extracted CRC and full SHA-256 parity vs `dist/wintether-1.0.0-final`: `3,843 == 3,843` files, `0` missing, `0` extra, `0` mismatches.
- Rerun inside extracted folder (`WINTETHER_DRIVER` cleared): `release-manifest.json` SHA-256 match, `sign-bundle.mjs verify` exit `0`, `check-branding.mjs --bundle` exit `0` (`59` files), `host/wintether.js verify --all` exit `0` (`errors: 0`, `150/150` closed).

### Private clipboard test harness

Build `scripts/run-private-clipboard-test.cpp` from an x64 Visual Studio developer prompt:

```cmd
cl /EHsc /std:c++17 scripts\run-private-clipboard-test.cpp /link user32.lib
```

Run it with the bundle's `runtime\node.exe`, `scripts\check-clipboard.mjs`, the bundle path, and `--fresh-logon`. The launcher requires a fresh Win32 window station, verifies station identity and an empty clipboard before seeding test text, and leaves the interactive desktop clipboard untouched.

---

## Historical pre-1.0.0 records (condensed)

*Dated notes below are retained for provenance only; any earlier "open", "partial", "missing", or "pending" counts reflect those historical dates and are superseded by the `1.0.0` verification above.*

- **2026-12-21 (`0.7.1` candidate-12 through candidate-22):**
  - `candidate-12` (manifest `b5fa37c1…21bf`): Desktop apps `6/6` (0 skips after closing Settings), 5-min idle CPU `0.016%` over `300.7 s`, recovery `2,031 ms`, stop ack `148 ms`, Opera/Chrome personal probes revealed scroll/dialog/handoff fixes needed.
  - `candidate-13` (manifest `ec13f244…2fc3`): Signed-in Opera benchmark 3 reads `4,099.5` / `4,143.6` / `4,056.9 ms`; 6 managed combinations and 11 installer scenarios passed.
  - `candidate-14`–`candidate-16` (manifests `3ee7b125…d819`, `99a41337…c3e`, `eba5e8ad…5ec`): Fixed dialog/handoff/cleanup and mixed-workflow checkpointing (Chrome table transferred to live Notepad; completed checkpoint returned unchanged on resume).
  - `candidate-17` (manifest `20e3282f…3a8`): Closed personal `scroll` (Opera explicit foreground) and `settings.sound` (audio peak `0.0113538`).
  - `candidate-18` (manifest `82b0481c…21b`): Closed personal `answer_dialog` (Chrome + Opera) and `desktop.background` (`100%`/`125%`/`150%` incl. `x=-40`).
  - `candidate-19`–`candidate-20` (manifests `cf111d2e…b2f`, `58b5d6d2…7c8c`): Closed `settings.control_center` (High Contrast `StateBadge` refresh, `tray.Tests` `7/7`, popup Light/Dark/HC checks, 149/150 gate).
  - `candidate-21` (manifest `c03ceedd…af0a9`): Closed `desktop.clipboard` via guarded native compare-and-write with final sequence verification in a fresh Win32 window station (61/61 targeted host tests).
  - `candidate-22` (manifest `8cf8565f…2453`): Closed `0.7.1` gate at `150/150`; retained as the signed rollback candidate.
- **2026-12-14 through 2026-12-20 (Phases 1–9 & Node `26.15.0` migration):**
  - Built one-command clean Windows pipeline (`npm run build`), pinned upstream revision `13d7cd259e6ef3bfb04ad83bb4ba2629f4859466` with placeholder-encoded patch set, migrated tray to .NET 10, bumped Node pin from `26.3.0` to `26.15.0` (updating `native/licenses/Node.js.txt`), resolved GNU `rsrc merge failure` warning with opt-in MSVC target build, completed Phases 2–9 hardening/capabilities/signing/resilience, and ran `scripts/check-installer.mjs` (`11/11` scenarios including mid-stage SIGKILL recovery on 2026-12-16).
  - Gate counts progressed historically from `143` open (2026-12-14) → `116` open (2026-12-15 personal promotions) → `80` open (2026-12-15 managed headless promotions) → `55` open (2026-12-16 managed acceptance & 5-min idle pass) → `18` open (2026-12-20 local release verification) → `1` open (`candidate-20`) → **`0` open (`candidate-22` and `1.0.0-final`)**.
- **2026-12-15 (earlier `0.5.1`–`0.6.0` development builds):**
  - Established application permissions, desktop/personal recording rules, workflow editor validation, change requests, managed Chrome/Opera/Edge matrix, Codex registration backup, and initial native reader checks.
