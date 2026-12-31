# Building & CI

## Workspace layout

| Path | Package | Role |
|---|---|---|
| `pkg/zuko` | `zuko` | Single native CLI + host daemon: `zuko/3` codec (`wire.blood`), XDG store (`store.blood`), OpenTunnel v1 + `pkg/tls` bridge (`opentunnel_*.blood`), `pkg/pty` + `pkg/vt` mirror (`pty.blood`), HTTP/WS server (`host*.blood`), live desktop (`desktop.blood`), raw-TTY client (`tty.blood`, `client.blood`, `main.blood`) |
| `pkg/web_vt` | `zuko.web_vt` | Pure-Blood `pkg/vt` VT500/xterm emulator compiled to `wasm32-unknown-unknown` → `web/zuko_vt.wasm` |
| `web/` | — | Mobile-first installable PWA (`index.html`, `app.css`, `app.js`, `vt_wasm.js`, `zuko_vt.wasm`, `manifest.json`, `sw.js`, icons) |
| `docs/` | — | Concise mdBook source, light/dark SVG diagrams (`docs/diagrams/*.svg`), and `docs/install.sh` |

## Prerequisites

- **Blood `0.0.28`** (`blood`) + C linker (`clang`)
- **`bandage` `0.2.1`** (optional locally; enforced in CI)
- **`lld` (`wasm-ld`)** (only required when rebuilding `web/zuko_vt.wasm`)
- **`mdbook` `0.5.4`** (only required to preview this docs site locally)

## Common commands

```sh
# Fetch locked dependencies & verify everything
blood pkg fetch
bandage
blood check --all-errors
blood test pkg/zuko pkg/web_vt

# Build the native CLI + host binary
blood build zuko.main --release -o zuko

# Rebuild the zero-import wasm32 terminal engine for the Web PWA
blood build zuko.web_vt --emit cdylib --target wasm32-unknown-unknown --release -o web/zuko_vt.wasm

# Preview the docs site locally
mdbook serve --open
```

## GitHub Actions

- **[CI](https://github.com/adonm/zuko/actions/workflows/ci.yml):** Runs `bandage`, `blood check --all-errors`, `blood test`, native release build + `--version` smoke test across `linux-x86_64`, `linux-arm64`, and `macos-arm64`, plus `wasm32` `zuko_vt.wasm`, SVG XML, and `install.sh` syntax validation on Linux.
- **[Release](https://github.com/adonm/zuko/actions/workflows/release.yml):** On `v*` tags (or manual dispatch), builds drop-in archives (`zuko`, `web/`, `LICENSE`, `README.md`) for all three targets with `SHA256SUMS.txt`.
- **[Docs](https://github.com/adonm/zuko/actions/workflows/docs.yml):** Builds this mdBook site (`target/book`) with `mdBook v0.5.4` and deploys to GitHub Pages (`zuko.adonm.dev`).