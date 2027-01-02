---
title: "Building & CI"
description: "Workspace layout, Blood toolchain prerequisites, local build/test/docs commands, and GitHub Actions pipelines."
---

## Workspace layout

| Path | Package | Role |
|---|---|---|
| `pkg/zuko` | `zuko` | Single native CLI + host binary: `main.blood` (CLI + `main`), `host.blood` (host reactor: two endpoints, PTY mirror sessions, auth gates, desktop slots, loopback control + static LAN HTTP, QR), `client.blood` (pair, connect/reconnect, RPC capture/send, interactive raw TTY loop), `wire.blood` (terminal framing/tags, paste sanitizer, RPC and desktop codecs), `session_auth.blood` (pure `std.crypto` Ed25519/X25519/HKDF/AES-GCM auth+AEAD + self-test), `store.blood` (config/key/hosts/devices/control persistence), `p2p_util.blood` (protocol constants, endpoint config helpers, token canonicalization, control client), `service.blood` (`doctor` + systemd user `service`), `pty.blood` (`OutputMirror` + detached PTY session/ownership helpers), `tty.blood` (`RawTty` guard + window size), `desktop.blood` (backends, capture, tile split, input injection), `tiles.blood` (64×64 dirty-tile DEFLATE encoder), plus tests `cli_tests.blood`, `desktop_tests.blood`, `foundation_tests.blood`, `session_tests.blood`, `zuko_tests.blood` |
| `pkg/web_vt` | `zuko.web_vt` | Pure-Blood `pkg/vt` VT500/xterm emulator compiled to `wasm32-unknown-unknown` → `web/zuko_vt.wasm` |
| `web/` | — | Static PWA: `index.html`, `app.css`, `app.js`, `desktop_input.js`, `p2p_client.js`, `session_crypto.js`, `tiles.js`, `vendor/p2p.js`, `vt_wasm.js`, `zuko_vt.wasm`, `manifest.json`, `sw.js`, icons |
| `scripts/` | — | `e2e.sh`, `e2e_browser.mjs`, `test_web_p2p.mjs`, `build_p2p_vendor.sh` |
| `docs/` | — | [Bloody](https://bloodydocs.com) docs site (`docs/bloody.json`, `docs/content/`), light/dark SVG diagrams (`docs/public/diagrams/*.svg`), and `docs/public/install.sh` |

## Dependencies

`package.lock` pins 16 verified dependencies: Blood `crypto`, `crypto.awslc` (`allow_ffi: true`), `pty` (`allow_ffi: true`), `tls`, `vt`, `ui.tokens`; `anomalyco/blood-p2p` at rev `d51a0550c44b0141b16b22d80f9f172b19ed51e4` (`p2p_core`, `p2p_conn`, `p2p_endpoint` with `allow_ffi: true`, `p2p_dtls`, `p2p_ice`, `p2p_relay`, `p2p_sctp`, `p2p_stun`, `p2p_pair`; `tls` is still used internally by `p2p_core`); and `adonm/blood-qr` (`qr`, used for terminal QR codes). `workspace.blood` grants `.Fs` to transitive `p2p_dtls`, `p2p_ice`, `p2p_relay`, `p2p_sctp`, `p2p_stun` via `p2p_conn`, and to `tls` via `p2p_core`.

## Prerequisites

- **Blood `0.0.28`** (`blood`, enforced by `workspace.blood`) + C compiler (`BLOOD_CC=clang`, used by `crypto.awslc` and `pty` FFI archives)
- **`bandage` `0.2.1`** (optional locally; enforced in CI)
- **`lld` (`wasm-ld`)** — only when rebuilding `web/zuko_vt.wasm`
- **Node.js ≥ 22** — for `scripts/test_web_p2p.mjs` (Node 24 in CI) and `scripts/e2e_browser.mjs` (needs global `WebSocket`/`fetch`)
- **`bloody` `0.3.4`** — only to check/preview this docs site locally
- **`bun`** (or `mise` with `bun@1.4.5`) — only to rebuild `web/vendor/p2p.js`; `curl` is used if fetching pinned upstream TS files

## Common commands

```sh
# Fetch locked dependencies & verify everything
blood pkg fetch
bandage                 # static analysis, 0 errors
blood check --all-errors
blood test pkg/zuko pkg/web_vt
blood lint              # 0 warnings

# Build the native CLI + host binary (~5.5 MB release)
blood build zuko.main --release -o zuko
./zuko --version

# Rebuild the zero-import wasm32 terminal engine for the Web PWA
blood build zuko.web_vt --emit cdylib --target wasm32-unknown-unknown --release -o web/zuko_vt.wasm

# Pure-JS/Node tests (14 tests, no npm deps)
node scripts/test_web_p2p.mjs

# Full isolated E2E (native CLI + headless Chromium WebRTC; temp ZUKO_CONFIG_DIRs)
bash scripts/e2e.sh

# Rebuild the vendored browser blood-p2p SDK bundle
bash scripts/build_p2p_vendor.sh

# Check and preview the docs site locally
(cd docs && bloody check --strict && bloody dev)
```

Environment overrides: `BLOOD_TOOLCHAIN=0.0.28`, `BLOOD_CC` (e.g. `/usr/bin/clang`). When manifests change, regenerate `package.lock` with `blood pkg lock` (the lock enforces the explicit `grants` in `workspace.blood`). `scripts/build_p2p_vendor.sh` fetches the pinned `blood-p2p` SDK TS sources (`browser.ts`, `signal.ts`, `pair-token.ts`, `types.ts`, `stun.ts`) from `raw.githubusercontent.com` unless `P2P_SRC_DIR` is set, builds `web/vendor/p2p.js` (~40.5 KB ES module) with `bun` from `PATH`/`BUN`/`mise`, and honors `P2P_VENDOR_OUT`.

## Tests

- **Blood tests:** `blood test pkg/zuko pkg/web_vt` covers CLI parsing/normalization, doctor/service helpers, wire frames/RPC/desktop codecs, store files, session-auth golden vectors with WebCrypto, token derivation, `OutputMirror` delta/rehydrate/capture, tile encoding/splitting, and the test desktop backend.
- **Node tests (`scripts/test_web_p2p.mjs`, 14 tests):** WebCrypto golden vectors for `session_auth` (`ClientAuth` 163 B, `ServerAuthOk` 129 B, derived key) and AEAD frames, tamper/counter/direction rejection, `web/vendor/p2p.js` required exports, pair-token generate/parse/derive round-trip, and tile decode/draw including `deflate-raw` via `DecompressionStream`.
- **Isolated E2E (`scripts/e2e.sh`):** Requires a built binary (`ZUKO_BIN` overrides `./zuko`) and uses temp `ZUKO_CONFIG_DIR`s (`mktemp -d`), never touching `~/.config/zuko`. It tests native pairing via `zuko share`, RPC `send`/`capture`, interactive PTY attach through Python `pty` with Ctrl-C ×3 → exit `130`, unauthorized-device rejection, SIGTERM host exit, then launches real headless Chromium via CDP with zero npm dependencies (`scripts/e2e_browser.mjs`; Node ≥ 22; finds Chromium via `CHROMIUM_BIN`, Playwright cache, or `PATH`) for `test-pattern` desktop and live `gamescope` desktop when Gamescope is running. It asserts the Gamescope PID is unchanged and no `ffmpeg`/`gst-launch` capture processes remain.

## GitHub Actions

- **[CI](https://github.com/adonm/zuko/actions/workflows/ci.yml):** Matrix `linux-x86_64`, `linux-arm64`, `macos-arm64`. Installs Blood `0.0.28` and `bandage` `0.2.1`, caches `~/.cache/blood/v1/pkgs`, runs `blood pkg fetch`, `bandage`, `blood check --all-errors`, `blood lint`, `blood test pkg/zuko pkg/web_vt`, `node scripts/test_web_p2p.mjs` (Node 24), and the release build + `--version` smoke test. On `linux-x86_64` it also builds `zuko_vt.wasm`, checks `sh -n docs/public/install.sh`, `bash -n` for the shell scripts, validates all SVGs (`docs/public/diagrams/*.svg`, `docs/public/zuko-logo.svg`, `docs/public/favicon.svg`) with Python ElementTree, and runs `bloody check --strict` + `bloody build --strict` on `docs/`.
- **[Docs](https://github.com/adonm/zuko/actions/workflows/docs.yml):** Builds the wasm VT engine, validates SVGs and `docs/public/install.sh`, checks and builds the [Bloody](https://bloodydocs.com) site into `docs/out`, copies `web/` plus the freshly built `zuko_vt.wasm` into `docs/out/app/` (service worker scope `/app/`), and deploys to GitHub Pages: Bloody docs at [zuko.adonm.dev](https://zuko.adonm.dev/) and the PWA at [zuko.adonm.dev/app/](https://zuko.adonm.dev/app/).
- **[Release](https://github.com/adonm/zuko/actions/workflows/release.yml):** On `v*` tags (or manual dispatch), builds `zuko-<tag>-<target>.tar.gz` containing `zuko`, `web/` (with freshly built `zuko_vt.wasm` on `linux-x86_64` and the prebuilt `web/vendor/p2p.js`), `LICENSE`, and `README.md` for all three targets, generates `SHA256SUMS.txt`, and publishes to GitHub Releases. `docs/public/install.sh` (served at `https://zuko.adonm.dev/install.sh`) verifies the SHA-256 and installs `~/.local/share/zuko/{zuko,web}` plus a symlink in `~/.local/bin/zuko`.
