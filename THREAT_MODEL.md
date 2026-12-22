# Wintether threat model

*Note: `THREAT_MODEL.md` is repository-only and is not included inside the signed Windows bundle.*

Scope: the local Windows x64 build — Node.js MCP host, Rust native engine (upstream driver, locally patched; see [native/README.md](native/README.md)), WPF tray control center, and installer/launcher. Distribution is a manually installed, manifest-signed local bundle; no hosted Wintether service is in scope.

## Trust boundaries

1. **Model / MCP client → host.** Tool arguments are untrusted input from an agent that may be processing hostile web pages, files, or imported workflows. The host never lets tool arguments raise privileges: `approvalMode` is written only by the tray (no MCP tool exposes it), per-site and per-application rules override every global mode including **Full access**, and invalid policy data fails closed (invalid `approvalMode` or unrecognized app policy → `ask`; corrupt `settings.json` → `ask` with personal browsers disabled; unrecognized site actions → `every-action`).
2. **Web content → agent → host.** Page text, labels, and URLs can try to mislabel actions. Mitigations:
   - Consequential-action classification (`host/approval.js`): submit controls, `clipboard_write`, and consequential labels (`buy`, `order`, `pay`, `purchase`, `submit`, `send`, `publish`, `post`, `delete`, `remove`, `transfer`, `unsubscribe`, `confirm`, `book`, `checkout`) ask in **Approve for me**, as do unclassified clicks, uncertain actions (`key`, `pointer`, `drag`, `browser_emulate`, `browser_key`), transfers (`upload`, `file_picker`, `download`, `browser_download`), and scripts/styles (`browser_evaluate`, `browser_style`, `browser_install_userscript`).
   - Sensitive reads (`browser_cookies` with `include_values: true`, `browser_storage` with a `key`, `browser_response`, `browser_secret_fill`) override the read set and ask in every mode except **Full access**.
   - Managed `download` saves into Wintether's artifacts folder and managed `upload`/`file_picker` may skip the prompt in **Approve for me** only when every file was downloaded unchanged from that exact origin in the same session and no site rule asks.
   - Saved browser workflows bind approval to `flow.updated` and re-check before execution; `mixed_workflow_run` binds checkpoints to `definitionHash` and records `pendingStep` before mutating steps (`click`, `type`, `set`, `key`, `navigate`) so uncertain writes are not replayed blindly.
   - Wintether's own tray window is blocked from desktop automation, and Wintether's home directory is blocked from browser uploads.
3. **Host → native engine.** The host spawns the engine over stdio and re-attests personal-browser grants (PID, window, origin, engine generation, 30-minute idle TTL) before mutations. Approved origins and read-only flags are enforced in the native engine grant as well as the host, so bypassing the host still cannot operate outside the approved origins of a personal window.
4. **Tray ↔ host named pipe.** Current-user-only named pipe (`\\.\pipe\Wintether-<hash-of-HOME>`) with a single tray instance. Inbound lines are capped at 16 KB on both sides and tray pipe instances are capped at 8. There is no token/PID authentication beyond the OS current-user ACL (accepted residual risk: any same-user process can already read or modify `settings.json`).
5. **On disk (`%USERPROFILE%\.wintether` or `WINTETHER_HOME`).** Settings, library, recordings (without typed values), workflow checkpoints (non-sensitive metadata only), session logs, pairing key, and DPAPI-encrypted secret envelopes. Key writes use atomic temp-file + rename. Best-effort current-user-only ACLs (`icacls`) are applied to `config.json` and the secrets directory; secret values remain DPAPI-encrypted per Windows user.
6. **Browser-owned consent.** Wintether never answers a browser's own remote-debugging prompt (`WINTETHER_HUMAN_BROWSER_CONSENT` refusal path in the engine): a human must approve in the browser window. Personal access additionally requires enabling personal browsers in tray Settings, reconnecting the MCP client, approving the tray prompt per exact origin(s) (with optional Read-only), and re-attestation after navigation, tab replacement, or engine restart. Host personal grants idle-expire after 30 minutes.
7. **Local host → connected AI client.** Wintether sends tool outputs — accessibility text, extracted tables, console/network metadata, and user-invoked screenshots — over MCP stdio to whichever AI client and model the user configured. Wintether does not promise offline processing or automatic redaction of visible secrets on screen.

## Emergency stop & revocation

Tray **Pause** and **Emergency stop** write flag files and fail pending prompts closed. The host polls every 500 ms, denies pending approvals, aborts in-flight work through a shared `AbortSignal` (threaded into driver calls and checked between managed/flow/routine steps), and tears down sessions on stop.

Per-tab revocation sends a normalized, field-stripped `revoke` message over the tray→host pipe (oversized or malformed messages are rejected; failures cannot widen access), aborts queued work and matching approval waits for that target/origin, and removes host grants. `end_session` clears all personal grants; engine reconnect invalidates every generation-bound handle and grant.

## Fail-closed behavior

- Approval UI unavailable, disconnected, or timed out (120 s) → deny.
- Corrupt `settings.json` → `ask` mode, personal browsers disabled; policy readers throw (deny) rather than allowing.
- Invalid `approvalMode` or app policy values → `ask`; invalid site actions → `every-action`.
- Expired grants, stale references, or workflows changed after review → refuse and require fresh observation or approval.
- Uncertain `mixed_workflow_run` writes (`pendingStep` set) → refuse automatic resume until the user inspects the target.

## Residual risks (accepted, documented)

- Same-user processes share the OS security boundary (see named pipe note above).
- Caller-supplied labels on native desktop/browser clicks: an agent that deliberately mislabels a destructive element where the host cannot cheaply re-inspect the live label could receive a routine classification in **Approve for me**; unlabelled clicks always ask.
- `clipboard_read` and ordinary page text/DOM content are returned raw by design; structured secret reads (cookie/storage/response values) are gated.
- Screenshots and PDFs may contain visible secrets when invoked by the user/client.
- The local extension pairing key in `config.json` is plaintext (ACL-hardened); it is not a credential for remote services.
- Windows executables inside release bundles are not Authenticode-signed; only `release-manifest.json` is Ed25519-signed.

## Verification

`test/security.test.mjs`, `test/approval.test.mjs`, `test/desktop-policy-1.0.test.mjs`, and `test/revocation-protocol.test.mjs` cover sensitive-read precedence, fail-closed policy handling, risky site rules, hostname validation, personal-browser defaults, tray self-protection, atomic writes, and normalized revocation dispatch. `scripts/check-popup.mjs` verifies live approval denial, pause/stop, resume, and tray revocation UI flows.
