# Recover a Windows installation

Run `wintether.cmd status` (outputs the full `doctor` JSON report) to inspect the active version, engine tools, and settings health. Use `wintether.cmd doctor --browser` to verify the native engine and an isolated Chromium session.

## Control an active session

- **Pause / Resume** — pause or resume work from the tray menu or launcher panel. While paused, new actions stop and pending approvals fail closed.
- **Revoke access** — select a tab or target under **Sessions** in the tray panel and choose **Revoke access**. Queued work for that target is cancelled and personal-browser grants for that origin are cleared.
- **Emergency stop** — stops all active MCP connections and aborts in-flight calls via a shared `AbortSignal` (polled every 500 ms). Clear the stop state by resuming in the tray, then reconnect your AI client to start a new session.
- **Reconnecting after an engine restart** — when the native engine reconnects, old handles and personal-browser grants are invalidated. Run `find` again (and re-approve personal access if needed).

## Stage a candidate

From the candidate bundle directory, run:

```cmd
install.cmd --stage-only
```

This verifies the manifest, copies the versioned directory to `%LOCALAPPDATA%\Wintether\<version>`, and runs `doctor --browser`. The active version, tray, user `Path`, and AI client registrations remain unchanged.

## Return to an earlier version

Run `wintether.cmd rollback` when `%LOCALAPPDATA%\Wintether\previous-version` points to an earlier installed version. Rollback checks the previous version with `doctor`, swaps `active-version` and `previous-version`, and updates future CLI and Codex launches.

Restart your AI client to reconnect to the rolled-back version. Close the current tray and run `wintether.cmd settings` to open the tray from the earlier version.

When setup adds or changes Wintether's Codex entry in `%USERPROFILE%\.codex\config.toml`, it writes a byte-for-byte backup named `config.toml.wintether-<uuid>.bak` beside it. Use that backup if you need to undo a client configuration edit manually.

## Uninstall one version

Run `wintether.cmd uninstall` from the stable launcher. It:

1. Removes Wintether's registration from Codex (backing up `config.toml` first).
2. Stops the tray belonging to that installed version.
3. Deletes only that active version folder under `%LOCALAPPDATA%\Wintether\<version>`.

If another version remains installed, `active-version` falls back to the highest remaining version; running uninstall again removes that version too. The install-root entry is removed from your user `Path` only when no version remains.

Uninstall **never** deletes user data: `%USERPROFILE%\.wintether` (or `WINTETHER_HOME` when set) is left untouched. Close the tray and delete that folder manually if you want settings, library items, profiles, and secrets removed.

## Recover an interrupted installation

Re-run `install.cmd` from the verified bundle. An interrupted install can leave a partially copied folder named `<version>-<uuid>` under `%LOCALAPPDATA%\Wintether`; the installer ignores it and copies afresh — delete the leftover folder yourself if you want to reclaim disk space. Re-running `install.cmd` for the already-active version re-verifies it and leaves it active.

If setup refuses with `"Another Wintether installation is in progress."`, a live installer owns `activation.lock` in `%LOCALAPPDATA%\Wintether`. Wait for it to exit. A lock left by a dead process ID is recovered automatically on the next run; delete `activation.lock` manually only after confirming no installer process is running.

## Preserve personal data and profiles

Back up `%USERPROFILE%\.wintether` before replacing or removing an installation. Settings, workflows, workflow checkpoints, managed browser profiles (`browser-profiles/`), exported artifacts (`artifacts/`), protected secrets (Windows DPAPI-encrypted for the current Windows user), and activity history live there. Personal browser profiles (your daily Chrome/Opera data) remain in their own browser locations and are never deleted by Wintether. Keep backups private.
