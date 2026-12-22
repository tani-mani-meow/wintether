![Wintether — Windows and browser automation](docs/wintether-banner.svg)

# Wintether

Wintether connects an AI assistant to Windows apps and Chromium tabs through a local Model Context Protocol (MCP) server. Ask it to read a table in Chrome, write the rows into Notepad, and check the result. Use the Windows tray to review approvals, pause work, revoke access, or stop active sessions.

## Install on Windows x64

Download the ZIP and its SHA-256 sidecar from [Wintether 1.0.0](https://github.com/tani-mani-meow/wintether/releases/tag/v1.0.0). Compare the sidecar with `Get-FileHash .\Wintether-1.0.0-windows-x64.zip -Algorithm SHA256`, extract the ZIP, and run `install.cmd`. Restart Codex after setup and check the connection with `wintether.cmd doctor`.

The [installer tarball](https://github.com/tani-mani-meow/wintether/releases/download/v1.0.0/wintether-1.0.0.tgz) works with npm or Bun and verifies the release ZIP before running setup.

```powershell
npm exec --yes --package=https://github.com/tani-mani-meow/wintether/releases/download/v1.0.0/wintether-1.0.0.tgz -- wintether-install
```

For Bun, download the tarball, run `bun install --global .\wintether-1.0.0.tgz`, then run `wintether-install`. Both commands use Node.js 20 or later for setup. The repository's [WinGet manifest](packaging/winget/Wintether.Wintether.yaml) uses the offline setup EXE. Run `winget install --manifest .\packaging\winget\Wintether.Wintether.yaml --interactive` where local manifests are enabled.

The release manifest is signed with Ed25519. Wintether's own Windows executables are unsigned under Authenticode and can trigger a SmartScreen prompt. See [verification](VERIFICATION.md) and [recovery](RECOVERY.md) for signing details, client settings, and rollback.

## Try a task

Open a sample browser table and an empty Notepad document. Ask your assistant to transfer two rows, read the result back, and leave the document unsaved. Use a temporary browser profile for one-off tasks, a dedicated profile to retain its state, or opt in to an exact window and origin in Chrome or Opera for signed-in work.

## How it works

```mermaid
flowchart LR
  Client["MCP client"] --> Host["Local Wintether host"]
  Host <-->|Approvals and activity| Tray["Windows tray"]
  Host --> Engine["Native engine"]
  Host --> Managed["Managed Chromium"]
  Engine --> Desktop["Windows apps"]
  Engine --> Personal["Approved personal tabs"]
```

```mermaid
sequenceDiagram
  participant A as Assistant
  participant W as Wintether
  participant B as Browser
  participant N as Notepad
  A->>W: Transfer the sample rows
  W->>B: Read the table
  B-->>W: Return rows
  W->>N: Write to the verified target
  W->>N: Read back the text
  W-->>A: Confirm the result or request inspection
```

## When to use it

| Tool | Good fit |
| --- | --- |
| Wintether | One MCP workflow crossing Chromium and native Windows apps, with session controls in the tray. |
| [Playwright MCP](https://github.com/microsoft/playwright-mcp) | Browser-focused automation with Playwright's browser tooling. |
| [Windows-MCP](https://github.com/CursorTouch/Windows-MCP) | Direct Windows desktop automation through MCP. |
| [Power Automate for desktop](https://learn.microsoft.com/en-us/power-automate/desktop-flows/introduction) | Repeatable desktop flows maintained in a visual designer. |

[Feature coverage](FEATURES.md) · [Benchmarks](BENCHMARKS.md) · [Permissions and data boundaries](THREAT_MODEL.md) · [Build from source](native/README.md) · [License](LICENSE)
