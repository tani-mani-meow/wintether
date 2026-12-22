# Wintether changes

## 1.0.0 — 2026-12-22

Verified manual local Windows x64 release. The `1.0.0` release gate (`npm run verify:release`) passed with **150/150 checks closed** (66 managed, 66 personal, 18 product; 5 documented replacements preserved). See [VERIFICATION.md](VERIFICATION.md) and [FEATURES.md](FEATURES.md) for full records.

- **Signed final bundle:** `dist/wintether-1.0.0-final` — Ed25519 signing fingerprint `411b2fa02b63a67dfe30ec1795f48095cf1b423cf1c23c44619c6e3c4842eed9`, `release-manifest.json` SHA-256 `4f77e8ab5079d958fa6185c06cfe6050fe626c4116434dfec1d86304601e91fb`.
- **Quarantined draft (do not install):** `dist/wintether-1.0.0` failed the bundle branding audit and was replaced by `dist/wintether-1.0.0-final`.
- **Documentation note:** The immutable signed `1.0.0` bundle embeds an earlier `README.md`, `CHANGELOG.md`, `BENCHMARKS.md`, and `VERIFICATION.md` written before this GitHub documentation update (for example, the embedded `CHANGELOG.md` still contains pre-qualification wording). The signed bundle itself was not modified after signing.
- **Included in 1.0.0:**
  - Compact local MCP server (`find`, `observe`, `act`, `run`, `wait`, `capture`, `tools`, `call`) with Windows desktop automation and extension-free Chromium support (managed Chrome/Edge/Opera; verified personal Chrome/Opera).
  - Default **Approve for me** mode alongside **Ask for approval** and **Full access**, per-site and per-app rules, sensitive-read prompts, fail-closed policy parsing, and 30-minute personal grant idle expiry.
  - Checkpointed cross-app transfers via `mixed_workflow_run` with target verification and pre-write `pendingStep` safety against duplicate retries.
  - Guarded native clipboard compare-and-write with post-synthesis sequence verification and plain-text restore-if-unchanged.
  - High Contrast `StateBadge` refresh fix, tray per-tab revocation protocol, accessible control center, and synthesized sound controls.
  - Shared `scripts/bundle-layout.mjs`, non-installable `scripts/stage-qualification.mjs`, Ed25519 release signing (`scripts/sign-bundle.mjs`), and `resolveVcvarsall()` fallback for optional MSVC native builds.
  - Node.js pinned to `26.15.0`, .NET 10 SDK (`10.0.100+`) tray, and Rust `1.97.1` pinned upstream native engine patch set (`native/patches/wintether-native.patch`, 19 modified + 3 new files).
- **Carried evidence:** Signed-in Chrome and Opera personal runs and mixed-DPI Notepad `verifyDisplayInput` (`100%/125%/150%`, incl. `x=-40`) were carried forward from verified `0.7.1` runs backed by a `3,828`-file SHA-256 identity match.
- **Known limits:** `Wintether.exe` and `wintether-engine.exe` are not Authenticode-signed (bundled `node.exe` carries its upstream valid signature); Edge personal-profile attachment is not verified; `scripts/check-desktop-apps.mjs` recorded 4 passed / 1 failed (`verifyDisplayInput` foreground precondition) / 1 skipped (already-open Settings).

## Unreleased / historical development milestones (incorporated into 1.0.0)

*Historical records from the pre-1.0.0 development phases below are preserved for context. Any "open", "partial", "missing", or "pending" counts inside these dated notes reflect their original dates and are superseded by the 1.0.0 release above.*

### Apple-style panel redesign & Phases 1–9

- Rebuilt the panel, launcher, approval card, and mode menu with layered gradient materials, continuous corners, grouped list rows, filled primary actions, tinted destructive actions, and a critically damped spring transition (disabled under reduced-motion and high-contrast).
- **Phase 1 — Build foundation:** one-command Windows build (`npm run build`), pinned upstream native engine with tracked patch set (`native/`), .NET 10 tray, Node.js `26.15.0` pin, clean production dependency audit.
- **Phase 2 — Permissions hardening:** sensitive browser reads prompt before returning values; invalid policy data fails closed to `ask`; native browser actions pass the global approval gate; engine-side origin/read-only enforcement on personal grants; workflow approvals bound to reviewed revisions; 30-minute personal grant idle TTL; emergency stop aborts in-flight work; 16 KB IPC line caps, atomic writes, and secrets-directory ACLs; [THREAT_MODEL.md](THREAT_MODEL.md) and `test/security.test.mjs`.
- **Phase 3 — Personal browser:** PDF export, isolated-world evaluate, tab create/close, key presses, console/network buffers with response bodies, emulation overrides, persistent userscripts, storage/cookie value reads (including HttpOnly cookies via CDP `Network.getCookies` scoped to the attested origin), downloads journal, watcher polling, and Opera setup-page proof fix.
- **Phase 4 — Managed browser:** coordinate pointer clicks, multi-field `fill_form` with readback verification, ref/gone wait predicates, structured table extraction, click-triggered download materialization, and userscript install/remove lifecycle across Chrome, Edge, and Opera (`temporary` and `dedicated`).
- **Phase 5 — Desktop reliability:** single retry for confirmed pre-delivery stale-token failures on unique exact matches, clipboard restore-if-unchanged after writes, and minimized-window error hints.
- **Phase 6 — Workflows and library:** versioned flow format (v2 on save, v1 read-migrated), library export with secret scrubbing to named inputs, validated inert import, `pdf` step dispatch, `secret` step name-only forwarding, and reviewed gallery scripts.
- **Phase 7 — Control center:** accessible names and live regions, safe keyboard approval shortcuts, focus landing/return, dual-edge work-area clamping, High Contrast badge/combo fixes, diagnostics line, and tray→host per-tab revocation protocol (`test/revocation-protocol.test.mjs`).
- **Phase 8 — Runtime resilience:** `doctor --json`, redacted `diagnostics`, `verify --all`, and `perf:budget` measurements (5-minute idle average, crash recovery, emergency-stop acknowledgement).
- **Phase 9 — Installation and recovery:** Ed25519 release signing (`sign-bundle.mjs`), stale activation-lock recovery, and evidence records validated by `scripts/check-features.mjs`.
- **Node.js `26.15.0` & optional MSVC build:** updated `.node-version`, `engines`, lockfile mirror, hard packaging checks, and `native/licenses/Node.js.txt`; added opt-in `WINTETHER_NATIVE_TARGET=x86_64-pc-windows-msvc` (zero linker-manifest merge warnings; GNU remains default).

## 0.7.1 panel redesign (prior rollback candidate)

- Made the approval mode the first control in the panel: **Ask for approval**, **Approve for me** (default), and **Full access**.
- Routed desktop, managed, and personal browser actions, uploads, downloads, scripts, and workflow steps through one approval decision with site/app rules applied first.
- Consolidated the control center into one compact panel: home, Sessions, Library, and grouped Settings with in-panel views and inline confirmations.

## 0.7.0 development build

- Replaced the rectangular popup with a circular launcher and animated control center.
- Added grouped settings, browser profile and access indicators, compact approval card, Windows accent colors, light/dark themes, and per-monitor DPI awareness.

## 0.6.0 development build

- Added application permissions in Settings and enforcement across existing handles, routine replay, and window discovery.
- Added recording and named inputs for supported Windows accessibility actions and Wintether-issued personal-tab actions.
- Added version-checked browser workflow editing, copy, and validation without execution, plus local change-request inbox with optional reference images.
- Added personal browser text excerpts, visible-cookie names, site maps, manual watcher checks, and named script/style retrieval over MCP.

## 0.5.1 development build

- Added capability inventory and release check, Opera Stable setup descriptor, managed download history/waits, bounded text excerpts, double-click, managed upload approval, per-tab recording pause/resume, `verify --personal`, bundle checksum manifest, stage-only install, and stable Codex registration.
