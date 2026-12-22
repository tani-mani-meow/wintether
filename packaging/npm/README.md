# Wintether installer

Installs the Windows x64 release from GitHub and verifies the ZIP SHA-256 before running setup.

```powershell
npm exec --yes --package=wintether@1.0.0 -- wintether-install
bunx --package wintether@1.0.0 wintether-install
```

Node.js 20 or later is required. Restart Codex after setup, then run `wintether.cmd doctor`. For installation options, pass `--help`. See the [Wintether repository](https://github.com/tani-mani-meow/wintether) for the signed release and documentation.

## Build the registry tarball

Copy this directory to a temporary location. Copy `../../scripts/install-release.mjs` and the root `LICENSE` into that directory, then run `npm pack`. The package uses the same installer as the source checkout.
