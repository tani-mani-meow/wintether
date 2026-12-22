# Wintether

**Automate a browser task and a Windows app from the same AI session.**

![Editorial illustration of browser table rows flowing through a pause control into a Windows text editor](docs/wintether-workflow.webp)

![Wintether 1.0.0](https://img.shields.io/badge/Wintether-1.0.0-0969da)
![Platform Windows x64](https://img.shields.io/badge/platform-Windows%20x64-0078d4)
![Protocol MCP](https://img.shields.io/badge/protocol-MCP-435471)
![License MIT](https://img.shields.io/badge/license-MIT-38804a)

[Install and verify](#install-and-verify) · [Try your first task](#first-task) · [Compare alternatives](#compare-alternatives) · [Controls and privacy](#controls-and-privacy)

Wintether connects a compatible AI client such as Codex to your Windows x64 PC through a local Model Context Protocol (MCP) server. Your assistant can read a table in Chromium, enter the rows in Notepad, and read back the document to check its work. Chromium automation runs without a browser extension.

Use the Windows tray to review approvals, pause work, revoke a session, or stop active connections.

> **Try it with sample data:** “Read the two rows in my sample browser table. Put them in an empty Notepad window, then check that the text matches. Leave the document unsaved.”

> [!NOTE]
> Version 1.0.0 is verified for Windows x64. Downloads become available when the [GitHub release](https://github.com/tani-mani-meow/wintether/releases) is published. The README inside the signed archive predates this repository edition.

## Contents

- [Who benefits](#who-benefits)
- [Install and verify](#install-and-verify)
- [First task](#first-task)
- [Browser to desktop walkthrough](#browser-to-desktop-walkthrough)
- [Compare alternatives](#compare-alternatives)
- [Profiles and boundaries](#profiles-and-boundaries)
- [Controls and privacy](#controls-and-privacy)
- [Results and limits](#results-and-limits)
- [Troubleshooting and development](#troubleshooting-and-development)

## Who benefits

Prompts below are **illustrative examples**, not recorded test transcripts.

| User | Starting state | Example prompt | Expected result | One important boundary |
| --- | --- | --- | --- | --- |
| Moving reports from web to desktop | A local or signed-in Chromium tab with a report table and an empty Notepad window | "Read the first table from this browser tab, enter the rows into the empty Notepad window, and read Notepad back without saving." | Tab rows appear in Notepad as tab-separated text and match the source table. | Sensitive reads (cookie/storage/response values) ask for tray approval unless you enable Full access. |
| Checking a Windows UI after a browser action | A managed test page open alongside your Windows app | "Submit the sample value in the managed tab, then inspect the target app window and report whether the updated status text appears." | The assistant observes the new status text in the desktop window using current element references. | Submitting forms or clicking consequential labels asks for approval under the default **Approve for me** mode. |
| Replaying a routine with new inputs | A saved Windows desktop routine or browser flow created from a prior recording | "Run my saved status-entry routine on the open Notepad window using `Draft Q4` as the input." | Wintether checks the expected app, resolves fresh accessibility references per step, and enters your runtime input. | Typed secret values are not stored in recordings; supply them at runtime or via `wintether secret set`. |

## Install and verify

After publication, choose the signed ZIP on [GitHub Releases](https://github.com/tani-mani-meow/wintether/releases) or use one of these commands from a Windows x64 checkout at `v1.0.0`.

```powershell
npm run install:windows
bun scripts/install-release.mjs
winget install --manifest .\packaging\winget\Wintether.Wintether.yaml --interactive
```

The npm and Bun commands download the same ZIP and verify its pinned SHA-256 before running setup. npm requires Node.js 20 or newer. If you already have the ZIP, use `npm run install:windows -- --archive "C:\path\to\Wintether-1.0.0-windows-x64.zip"`.

WinGet uses a local manifest and may require local manifests to be enabled on your PC. Interactive setup registers Codex and starts the tray. The manifest uses `--no-setup` for silent installs, which skip client registration and user PATH changes. Community catalog and npm registry listings are separate from this GitHub release. Use `wintether.cmd uninstall` for removal.

GitHub's source download does **not** include the prebuilt native engine, .NET tray, bundled Node.js runtime, or `node_modules`. For normal use, obtain the standalone Windows x64 release archive (`Wintether-1.0.0-windows-x64.zip` when distributed separately).

### 1. Verify before running

Check the archive's SHA-256 against its companion `.sha256` file before extracting:

```powershell
Get-FileHash .\Wintether-1.0.0-windows-x64.zip -Algorithm SHA256
```

Extract the **entire** archive into a temporary folder, keeping hidden files, `runtime/`, `scripts/`, `licenses/`, and `node_modules/`. Verify the signed release metadata inside the extracted folder (replace `<extracted>` with your folder path):

```powershell
& "<extracted>\runtime\node.exe" "<extracted>\scripts\sign-bundle.mjs" verify "<extracted>"
Get-FileHash "<extracted>\release-manifest.json" -Algorithm SHA256
```

Expected values for the verified `1.0.0` bundle:

- **Archive (`Wintether-1.0.0-windows-x64.zip`, local draft — `129,761,710` bytes):** SHA-256 `e01c1032ae877a42fa71a35a280eb4bbb262185142bfb59011a45d2de0e53db4`
- **Ed25519 signing fingerprint:** `411b2fa02b63a67dfe30ec1795f48095cf1b423cf1c23c44619c6e3c4842eed9` (`"signed": true`)
- **`release-manifest.json` SHA-256:** `4f77e8ab5079d958fa6185c06cfe6050fe626c4116434dfec1d86304601e91fb`

> **Signing distinction:** The Ed25519 signature verifies the release manifest (`release-manifest.json`). Wintether's own Windows executables (`Wintether.exe` and `wintether-engine.exe`) are **not** Authenticode-signed (bundled `node.exe` carries its upstream valid signature).

### 2. Install and check connection

From the extracted folder, run:

```cmd
install.cmd
```

Setup performs these steps:

1. Verifies the bundle manifest and copies it to `%LOCALAPPDATA%\Wintether\1.0.0`.
2. Runs `doctor --browser` to verify the native engine and an isolated Chromium check.
3. Installs the stable launcher (`wintether.cmd`, `launcher.mjs`, `wintether-node.exe`) under `%LOCALAPPDATA%\Wintether\`.
4. If `%USERPROFILE%\.codex` exists, updates `[mcp_servers.wintether]` in `config.toml` and links `%USERPROFILE%\.codex\skills\wintether`. When `config.toml` already exists and its Wintether entry is added or changed, a byte-for-byte backup named `config.toml.wintether-<uuid>.bak` is saved beside it.
5. Starts the tray application and adds `%LOCALAPPDATA%\Wintether` to your user `Path`.

Restart Codex (or register another MCP client using `wintether.cmd setup --print`), then verify from a new terminal:

```cmd
wintether.cmd doctor
```

A healthy connection reports JSON with `"errors": 0` in `summary`, `76` driver tools, and the tray present. If the doctor reports an error or the tool is missing in your client, see [Troubleshooting and development](#troubleshooting-and-development).

### Advanced install options

These flags are handled by `scripts/install-wintether.mjs`:

| Command | Behavior |
| --- | --- |
| `install.cmd --preserve-clients` | Full install, launcher, tray start, and user `Path` update, while leaving Codex `config.toml` and skills untouched. |
| `install.cmd --no-setup` | Verifies and copies the bundle, runs `doctor --browser`, updates the launcher files and `active-version` / `previous-version` pointers; does **not** touch Codex, start/stop the tray, or edit user `Path`. |
| `install.cmd --stage-only` | Verifies and copies the bundle and runs `doctor --browser`; leaves the active version, tray, user `Path`, and client registrations unchanged. |
| `install.cmd --print` | Prints `%LOCALAPPDATA%\Wintether\<version>` and exits without modifying anything. |

To upgrade later, run `wintether.cmd update <bundle-folder>`. To switch back to the prior installed version, run `wintether.cmd rollback`. To remove the active version (leaving `%USERPROFILE%\.wintether` user data untouched), run `wintether.cmd uninstall`. See [RECOVERY.md](RECOVERY.md) for full recovery steps.

## First task

Try one harmless task using a **disposable empty Notepad document** — no personal files, no clipboard writes, and no saving.

1. Open Notepad with a new empty tab.
2. Ask your connected AI assistant (illustrative prompt):

   > "Find my empty Notepad window, inspect it, type `Hello from Wintether 1.0` without saving, and read the editor text back to verify it."

3. What you should see:
   - The Wintether launcher dot appears at the bottom-right corner of the active monitor while work runs, then fades after five idle seconds.
   - Under the default **Approve for me** mode, finding, observing, and routine typing into Notepad proceed without a prompt unless you set an application rule for Notepad.
   - Your assistant confirms `Hello from Wintether 1.0` by reading the updated text back.
4. How to cancel: click the launcher dot (or tray icon) and choose **Pause** or **Emergency stop**.

### The four-step loop

Wintether exposes a compact set of core MCP tools:

- **`find`** — lists apps (`kind: "apps"`), windows (`kind: "windows"`), or browser tabs (`kind: "tabs"`), returning short handles such as `w1` or `b2`.
- **`observe`** — returns compact accessibility text and fresh action references (`<snapshot>:<row>`) for one handle.
- **`act` / `run`** — executes a single action (`act`) or a sequential batch up to 30 steps that stops at the first error (`run`), then optionally observes again.
- **Observe again** — confirms the outcome using fresh text/references before starting the next step.

Use the `tools` MCP tool (for example `group: "desktop"`, `group: "browser"`, or a specific `name`) to discover current capabilities and exact argument schemas.

```json
{ "tool": "find", "arguments": { "kind": "windows", "query": "Notepad" } }
{ "tool": "observe", "arguments": { "target": "w1" } }
{ "tool": "act", "arguments": { "target": "w1", "action": "type", "ref": "<ref-from-observe>", "args": { "text": "Hello from Wintether 1.0" } } }
```

*(Replace `w1` and `<ref-from-observe>` with the handles returned by your live `find` and `observe` calls.)*

## Browser to desktop walkthrough

Consider a synthetic local HTML page served at `http://127.0.0.1:4173/report.html` containing a fictional two-row table:

| Region | Units |
| --- | --- |
| North | 12 |
| South | 18 |

When transferred into an empty Notepad window, the expected tab-separated text is:

```text
Region	Units
North	12
South	18
```

### Structured transfer with `mixed_workflow_run`

Free-form `act` and `run` calls do **not** automatically create durable checkpoints. For cross-app workflows that need target verification and crash-safe resume tracking, use `call` with `name: "mixed_workflow_run"`.

The illustrative call below matches the schema in `host/desktop-routines.js`:

```json
{
  "tool": "call",
  "arguments": {
    "name": "mixed_workflow_run",
    "args": {
      "name": "copy-sample-table",
      "targets": {
        "report": { "kind": "origin", "origin": "http://127.0.0.1:4173", "target": "b2" },
        "notes": { "kind": "app", "app": "Notepad", "target": "w1" }
      },
      "steps": [
        { "id": "read_rows", "target": "report", "action": "extract_table", "table_index": 0 },
        { "id": "paste_rows", "target": "notes", "action": "set", "locator": { "label": "Text editor" }, "value": "{{steps.read_rows.tsv}}" }
      ]
    }
  }
}
```

How Wintether protects this transfer:

1. **Target verification.** Before each step runs, Wintether confirms the browser tab is still on the declared exact `origin` and the desktop window still belongs to the declared `app`, matching a unique `locator` in a complete observation.
2. **Pre-write checkpointing.** Before any mutating step (`click`, `type`, `set`, `key`, `navigate`), Wintether writes `pendingStep` to `%USERPROFILE%\.wintether\library\workflow-checkpoints\<checkpointId>.json`. Only non-sensitive metadata (`checkpointId`, `name`, `definitionHash`, `lastConfirmedStep`, `totalSteps`, `nextStep`, optional `pendingStep`, `updatedAt`) is stored — never extracted rows or input values.
3. **Inspect before retrying.** After the target confirms the action, Wintether clears `pendingStep` and increments `lastConfirmedStep`. If a write fails or times out while `pendingStep` is set, calling `mixed_workflow_run` again with that `checkpoint_id` refuses to replay it automatically so you do not duplicate a write. Inspect Notepad first, then run a fresh workflow only if needed.
4. **Resuming clean checkpoints.** When no `pendingStep` is set, passing `checkpoint_id` (and optionally `from_step`, which must equal `lastConfirmedStep + 1`) with an identical `definitionHash` resumes at the next unconfirmed step.

```mermaid
sequenceDiagram
  participant A as Assistant
  participant W as Wintether host
  participant B as Browser tab
  participant D as Notepad
  A->>W: mixed_workflow_run (two sample rows)
  W->>B: Read table from verified origin
  B-->>W: Return TSV rows
  W->>W: Save pendingStep checkpoint
  W->>D: Write to verified Notepad control
  alt Action confirmed by target
    W->>W: Clear pendingStep, increment completed
    W-->>A: Return completed count and checkpoint
  else Write outcome uncertain
    W-->>A: Retain pendingStep; inspect before retry
  end
```

*Caption: Illustrative `mixed_workflow_run` workflow. Checkpoints guard mutating steps against blind duplicate retries when an outcome is uncertain.*

*Text alternative: The assistant sends `mixed_workflow_run` to the Wintether host. Wintether reads the table from the verified browser origin, writes `pendingStep` to the checkpoint file, and writes the TSV rows to the verified Notepad control. If Notepad confirms the write, Wintether clears `pendingStep`, increments `lastConfirmedStep`, and returns the completed checkpoint. If the write fails after dispatch or times out, Wintether keeps `pendingStep` set and tells the assistant to inspect the target before retrying.*

## Compare alternatives

Use this table to choose a tool for the workflow you need. The linked project documentation covers each alternative. The Wintether results below come from its own qualification runs.

| Alternative | Specific job | Wintether advantage (with evidence) | When the alternative may fit better |
| --- | --- | --- | --- |
| [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp) | Reading a Chromium table and entering it into a native Windows app | One local MCP connection handles both Chromium and native Windows apps, with tray approvals, Pause/Stop, and checkpointed `mixed_workflow_run` transfers ([FEATURES.md](FEATURES.md), [VERIFICATION.md](VERIFICATION.md)). | Browser-focused automation. Playwright MCP supports persistent profiles, isolated mode (`--isolated`), and existing browser tabs via its Chrome extension. |
| [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) | Combining signed-in or managed browser profile selection with desktop references | Adds exact-origin personal browser grants with engine-enforced scope, managed Chrome/Edge/Opera profiles, per-site rules, and checkpointed cross-app workflows ([FEATURES.md](FEATURES.md), `host/managed-browser.js`, `host/desktop-routines.js`). | If you want a lightweight Python/`uvx` Windows UI MCP server with its direct tool model and DOM mode (`use_dom=True`). |
| [Power Automate for desktop](https://learn.microsoft.com/en-us/power-automate/desktop-flows/introduction) | Running browser-and-desktop steps from an MCP client where the next action depends on live observations | Connects directly to your MCP client with dynamic `find`/`observe`/`act` inspection and low-overhead tool discovery (955 initial tokens; [BENCHMARKS.md](BENCHMARKS.md)). | Teams maintaining explicit, repeatable RPA flows with a visual designer, prebuilt action library, built-in recorder, and attended/unattended orchestration. |

### Where commands go

```mermaid
flowchart TD
  Client["AI client (external)"] -->|MCP over stdio| Host["Local Wintether host"]
  Host <-->|Named pipe: state & approvals| Tray["Windows tray"]
  Host -->|Authorized actions| Engine["Native engine"]
  Engine --> Desktop["Windows apps"]
  Engine --> Personal["Personal Chromium tabs"]
  Host -->|Playwright| Managed["Managed browser"]
  Managed --> ManagedTabs["Managed Chromium tabs"]
```

*Caption: Command routing and data boundary. All permission checks run inside the local Wintether host (plus origin enforcement in the native engine for personal tabs); tool results return across MCP to your AI client.*

*Text alternative: Your external AI client talks to the local Wintether host over MCP stdio. The host exchanges activity state, approvals, and revocation messages with the Windows tray over a current-user named pipe. Authorized desktop actions and personal-browser actions go to the native engine (which also enforces personal origin policy). Managed browser sessions are launched and controlled directly by the host through `playwright-core`. Returned observations and screenshots flow back to the connected AI client.*

## Profiles and boundaries

Choose the least-privileged session that fits the job:

| Mode | Browsers | Lifetime and reuse | Consent required | Start / end |
| --- | --- | --- | --- | --- |
| **Temporary** (`mode: "temporary"`) | Managed: Chrome, Edge (`msedge`), Opera | Isolated profile under `%USERPROFILE%\.wintether\browser-profiles\`; discarded when closed. | Global approval mode and site rules apply. | `browser_session` (`engine: "managed"`, `mode: "temporary"`) / `end_session` |
| **Dedicated** (`mode: "dedicated"`) | Managed: Chrome, Edge (`msedge`), Opera | Persistent profile separate from your daily browser; reused across sessions by `profile` name. | Global approval mode and site rules apply. | `browser_session` (`engine: "managed"`, `mode: "dedicated"`) / `end_session` |
| **Personal** (`mode: "personal"`) | Verified in `1.0.0` evidence: Chrome and Opera (Edge personal not verified) | Attaches to an already-open signed-in window; grant idle-expires after 30 minutes or on engine reconnect. | Opt-in in tray Settings + reconnect MCP client + tray approval per window and exact origin(s) + **browser-owned** remote-debugging prompt. | `find` window → `browser_session` (`mode: "personal"`, `target`, `origin`/`origins`) / `end_session` or tray **Revoke access** |

Useful options on managed sessions (`engine: "managed"`):

- `headless: true` runs without a visible browser window.
- `read_only: true` blocks page mutations, downloads, and scripts on that session.
- `advanced: true` enables page scripts, stored scripts, CSS injection, network bodies, and cookie/storage value reads — **only** when **Allow advanced page scripts in managed profiles** is also enabled in tray Settings.

### Personal browser consent and refusal

Wintether never clicks the browser's own remote-debugging consent prompt (`WINTETHER_HUMAN_BROWSER_CONSENT` refusal path). Declining either the tray prompt or the browser prompt stops the request — Wintether never escalates automatically. An **expired reference** (or changed origin, tab replacement, engine restart, or 30-minute idle timeout) is distinct from a refusal: re-run `find`/`observe` or request access again.

```mermaid
flowchart TD
  Start{"Need a signed-in personal tab?"}
  Start -->|Yes| Enable["Enable in tray Settings & reconnect"]
  Enable --> Scope["Pick exact window & origin(s)"]
  Scope --> TrayConsent{"Tray approval granted?"}
  TrayConsent -->|No| Stop["Stop or pick another mode"]
  TrayConsent -->|Yes| BrowserConsent{"Browser prompt approved?"}
  BrowserConsent -->|No| Stop
  BrowserConsent -->|Yes| Personal["Use approved tab (30m idle TTL)"]
  Start -->|No| Persist{"Keep profile data?"}
  Persist -->|Yes| Dedicated["Dedicated managed profile"]
  Persist -->|No| Temporary["Temporary managed profile"]
```

*Caption: Exact consent order for personal sessions compared with isolated managed sessions. Declining either prompt stops without automatic escalation.*

*Text alternative: If you do not need a signed-in personal tab, choose a dedicated managed profile (if keeping profile data) or a temporary managed profile (disposable). If you do need a signed-in personal tab, enable personal access in tray Settings and reconnect the MCP client, choose the exact window and origin(s), grant the Wintether tray approval prompt (or choose Read-only), and then approve the browser's own remote-debugging prompt. Declining either prompt stops the flow so you can quit or choose another mode.*

## Controls and privacy

### Default mode: **Approve for me**

New installs default to **Approve for me** (`approvalMode: "approve"`). You can switch between **Ask for approval**, **Approve for me**, and **Full access** in the tray panel; only the tray can write `approvalMode` to `%USERPROFILE%\.wintether\settings.json`.

- **Proceeds automatically in Approve for me:** read/observation tools (`find`, `observe`, `tools`, `browser_tables`, `browser_text`, `browser_media`, `browser_console`, `browser_network`, `clipboard_read`, `get_window_state`, etc.) and routine non-consequential actions (plain typing, setting values, selecting options, routine clicks with benign labels, scrolling, navigation, answering non-consent page dialogs).
- **Still prompts in Approve for me:**
  - **Consequential actions:** `clipboard_write`, form submits, or labels matching terms like `buy`, `order`, `pay`, `purchase`, `submit`, `send`, `publish`, `post`, `delete`, `remove`, `transfer`, `unsubscribe`, `confirm`, `book`, `checkout`.
  - **Unclassified clicks:** `click` / `double_click` without a determined label or submit state.
  - **Uncertain-effect actions:** `key`, `pointer`, `drag`, `browser_emulate`, `browser_key`.
  - **Transfers:** `upload`, `file_picker`, `download`, `browser_download` (exceptions: managed `download` saves into Wintether's own artifacts folder, and managed `upload`/`file_picker` skips the prompt only when every file was downloaded unchanged from that exact origin in the same session and no site rule asks).
  - **Scripts and styles:** `browser_evaluate`, `browser_style`, `browser_install_userscript`.
  - **Sensitive reads:** cookie values (`include_values: true`), storage values (`key` specified), network response bodies (`browser_response`), and `browser_secret_fill` — these prompt in every mode except **Full access**.
  - **Saved and mixed workflows:** reviewed once up front if any step is consequential, transfer, script, sensitive, or uncertain (bound to `flow.updated` for saved flows and `definitionHash` for mixed workflows).
- **Per-site and per-app rules override every global mode** (including **Full access**): `blocked` denies access, `read-only` denies mutations, `ask`/`every-action` asks on every action outside an approved workflow, and `risky` asks on non-routine or unclassified actions.
- **Shared desktop operations:** while any application restriction is active, shared operations (`clipboard_read`, `clipboard_write`, `get_desktop_state`, `zoom`, and full-desktop recording) are refused because they cannot be isolated to one application.
- **Foreground input and focus:** native window actions without an explicit `background` delivery mode acquire exclusive foreground input ownership and restore prior valid focus when complete (unless stopped or revoked).

### Session controls

- **Pause / Resume** — tray flags pause new work immediately; hosts poll every 500 ms and fail pending prompts closed.
- **Revoke access** — ends access for the selected tab/origin (cancelling queued work and clearing host grants for that target/origin).
- **Emergency stop** — writes the `stop` flag, aborts in-flight calls via a shared `AbortSignal`, denies pending approvals, and closes active MCP sessions. Resume from the tray and reconnect your client to start again.
- **Reconnection** — if the native engine restarts, its generation increments and prior handles and personal grants are invalidated until you run `find` again.

### Data boundary

Wintether itself does not send automation data to a hosted Wintether service. However, **everything returned by MCP tools** — accessibility text, table excerpts, console/network metadata, and screenshots — is sent to **whichever AI client and model you connected**. Do not assume universal offline processing or automatic redaction of visible secrets on screen. For deeper security design and residual risks, read [THREAT_MODEL.md](THREAT_MODEL.md) *(repository-only; absent from the signed bundle)*.

## Results and limits

All numbers below come from one Windows x64 test environment running Wintether `1.0.0` with Node.js `v26.15.0`. Details and exact logs are in [VERIFICATION.md](VERIFICATION.md) and [BENCHMARKS.md](BENCHMARKS.md).

| Record | Command / source | Conditions & units | Result and meaning |
| --- | --- | --- | --- |
| Release gate | `npm run verify:release` | `capabilities.json` inventory | **150/150 closed** (66 managed, 66 personal, 18 product; 5 documented replacements). Not 150 independent live tests. |
| Windows & tray suites | `scripts/check-windows.mjs`, `tray.Tests` | Separate suites; `verify:local` skipped 2 live Windows tests | Windows **214/214** (0 skipped); tray **.NET 10 Release 7/7**; local suite **212 pass / 0 fail / 2 skip**. |
| Benchmark suite | `scripts/benchmark-suite.mjs` | Paired workloads, tokens & attempts | **376/376** attempts ok, including **5/5** browser-to-desktop transfers; `955` initial tokens (`88.6%` reduction vs native baseline), `0.82 ms` warm discovery p95, `84,308 K` host WS. |
| Five-minute budget run | `scripts/perf-budget.mjs --minutes 5` | 301.0 s idle window, bundle engine | Warm discovery p95 **0.95 ms**, combined idle CPU **0.017%**, host WS **98.6 MB**, engine WS **25.4 MB**, crash recovery **1,539 ms**, emergency-stop ack **505 ms**. |
| Desktop app suite | `scripts/check-desktop-apps.mjs` | 6 Windows apps, run-owned instances | **4 passed / 1 failed / 1 skipped**. Settings skipped (already open); Notepad mixed Chrome table transfer with checkpoint resume passed; `verifyDisplayInput` failed its initial foreground precondition (`fixture must begin behind another window`). |
| Carried evidence | `0.7.1` verified runs + SHA-256 audit | **3,828** identical files vs `0.7.1` candidate-22 | Signed-in Chrome and Opera personal runs and mixed-DPI Notepad `verifyDisplayInput` (100%/125%/150% incl. `x=-40`) were carried forward from `0.7.1`, not freshly re-run as `1.0.0`. |

**Known limits:**

- Actions that explicitly require foreground input (`delivery_mode: "foreground"`, personal handoff, browser-owned consent dialogs, and `verifyDisplayInput`) can require window focus.
- Personal-browser verification covers Chrome and Opera; Edge personal-profile attachment is not verified.
- Managed sessions were verified across Chrome, Edge, and Opera (temporary and dedicated profiles, headless matrix plus headed capability checks including handoff).
- `Wintether.exe` and `wintether-engine.exe` are not Authenticode-signed; only `release-manifest.json` carries the Ed25519 signature (bundled `node.exe` carries its upstream valid signature).
- Binary/HTML clipboard formats are not preserved by clipboard restore (plain text only), and some minimized windows cannot be detected as minimized if the engine returns empty content.

## Troubleshooting and development

### Troubleshooting

| Symptom | Check | Recovery |
| --- | --- | --- |
| Missing Wintether tool in AI client | Run `wintether.cmd doctor`; inspect `%USERPROFILE%\.codex\config.toml` | Re-run `install.cmd` (or `wintether.cmd setup --print` for other clients) and restart your AI client. |
| Stale element or tab reference | Error mentions stale ref/token or changed page | Call `observe` again (or `find` if the tab/window closed) and retry with fresh references. |
| Denied browser consent prompt | Tray or browser remote-debugging prompt declined or timed out (120 s) | Verify personal access is enabled in tray Settings, reconnect your client, and approve both prompts when requested — or switch to a managed profile. |
| Blocked app or shared operation refused | Check Settings → Application access in the tray | Remove or relax the app rule if intended; shared clipboard/desktop-state operations stay unavailable while any app restriction is active. |
| Disconnected native engine | `wintether.cmd doctor` reports engine error or generation mismatch | Wait for automatic reconnect, or restart the tray/client and call `find` for fresh handles. |
| Bad upgrade or need earlier version | Run `wintether.cmd status` (prints doctor JSON report) | Run `wintether.cmd rollback`, restart your AI client, and close/relaunch the tray. See [RECOVERY.md](RECOVERY.md). |

### Developing from source

Required toolchains:

- **Node.js `26.15.0`** (pinned in `.node-version` and `package.json` `engines.node`; release/packaging scripts hard-check `v26.15.0`).
- **.NET 10 SDK `10.0.100+`** (pinned in `global.json`).
- **Rust `1.97.1`** (upstream `rust-toolchain.toml`, built with `--locked`). For the optional MSVC target (`WINTETHER_NATIVE_TARGET=x86_64-pc-windows-msvc`), see prerequisites in [native/README.md](native/README.md) *(repository-only)*.

Quick verification loop:

```powershell
npm ci
npm run features
npm run verify:local
npm run verify:release
npm run audit
dotnet run --project tray.Tests/Wintether.Tests.csproj -c Release
```

To produce a clean signed Windows bundle locally (using pinned Node.js `v26.15.0` and `WINTETHER_RELEASE_KEY` pointing to an external Ed25519 PEM key):

```powershell
npm run build
```

### License and attribution

Wintether is distributed under the [MIT License](LICENSE) (`Copyright (c) 2026 Udaysinh Sapate, Kuro Labs`). Synthesized sound definitions include material credited to Lorenzo Cabra and Daniel Belyi under the same MIT terms. Upstream native engine, Node.js, and .NET notices live in `native/licenses/` *(repository-only)* and in `licenses/` inside the signed Windows bundle.
