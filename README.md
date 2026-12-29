# <img src="web/icon.svg" alt="Zuko" width="32" align="absmiddle"> zuko

Private remote terminals and on-demand live desktop sharing in one pure-[Blood](https://github.com/anomalyco/blood) binary — zero open inbound ports, an installable mobile-first **Web PWA** (`pkg/vt` compiled to zero-import `wasm32`), and a native CLI client.

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Review before high-risk production use.

![Zuko system architecture](docs/diagrams/architecture.svg)

## Install

Download a drop-in archive (`zuko`, `web/`, `LICENSE`, `README.md`) from [GitHub Releases](https://github.com/adonm/zuko/releases) for `linux-x86_64`, `linux-arm64`, or `macos-arm64`:

```sh
tar -xzf zuko-<tag>-<target>.tar.gz
./zuko --version
```

### Build from source

Requires Blood `0.0.26` (`blood`), `clang`, and `lld` (`wasm-ld`, only needed when rebuilding `web/zuko_vt.wasm`):

```sh
blood pkg fetch
blood check --all-errors
blood test pkg/zuko pkg/web_vt

# Native CLI + host daemon
blood build zuko.main --release -o zuko

# Optional: rebuild zero-import wasm32 VT engine for the Web PWA
blood build zuko.web_vt --emit cdylib --target wasm32-unknown-unknown --release -o web/zuko_vt.wasm
```

## Quick start

```sh
# 1. Serve PTYs + Web PWA over OpenTunnel (HTTPS/WSS) and direct LAN (:7654)
./zuko host                          # or: ./zuko host --local --port 7654 --web-dir ./web

# 2. Mint a one-time pairing URL + terminal QR code (adonm/blood-qr)
./zuko share

# 3. Connect from mobile/desktop browser (scan QR) or CLI
./zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=<code-here>' --as home
./zuko home
```

### Common commands

| Command | Action |
|---|---|
| `zuko` | Interactive fuzzy host picker (TTY) or saved host list |
| `zuko host [opts]` | Run host daemon (`--local`, `--port`, `--web-dir`, `--desktop-backend auto\|gamescope\|portal\|x11\|test`, `--desktop-fps 1..30`) |
| `zuko share` | Print one-time pairing code, URL, and Unicode QR code |
| `zuko claim <url\|code> [--as name]` | Pair with a host and save it locally |
| `zuko capture <name> [--lines N]` | Snapshot plain terminal text from the host VT mirror |
| `zuko send <name> [--enter] <text>` | Send sanitized text to the active remote PTY (`--raw` disables filter) |
| `zuko ls` / `zuko rm <name>` / `zuko reset --yes` | Inspect hosts/clients, revoke access, or rotate host key |

## Protocol (`zuko/3`)

![Zuko pairing, ticket auth, and lossless resume flow](docs/diagrams/session-flow.svg)

- **Lossless resume & VT rehydration:** Host mirrors each PTY into `pkg/vt` + a 512 KiB rolling ring. Reconnects replay exact missed bytes (`DELTA`) or a `pkg/vt` state snapshot (`REHYDRATE`) so clients never wake to a blank screen.
- **Explicit resize/writer ownership:** Passive auto-reconnects join read-only when another viewer owns the PTY; click **Take Over** (PWA) or type (CLI) to claim ownership.
- **Hardened WebSockets & safe paste:** Browser upgrades enforce same-origin `Origin` checks and single-use, 30 s purpose-bound tickets (`terminal` vs `desktop`); control frames jump output queues; paste/`send` strips ESC, C0/C1, and BiDi overrides.
- **Automatic LAN fast-path:** `zuko host` binds `:7654` alongside OpenTunnel; CLI probes `/api/ping` automatically and the PWA offers a one-tap **LAN / Remote** switch without re-pairing.
- **On-demand live desktop (`/ws/desktop`):** Negotiates VA-API H.264 (`WebCodecs` over HTTPS) or GPU JPEG (LAN/fallback) across Gamescope (`pipewiresrc` + `/dev/uinput`), Wayland (`xdg-desktop-portal`), X11 (`x11grab` + `libXtst`), or pure-Blood `test`.

## Workspace & CI

| Path | Role |
|---|---|
| `pkg/zuko` | Native CLI + host daemon: `zuko/3` codec (`wire.blood`), XDG store (`store.blood`), OpenTunnel v1 + `pkg/tls` bridge (`opentunnel_*.blood`), `pkg/pty` + `pkg/vt` mirror (`pty.blood`), HTTP/WS server (`host*.blood`), live desktop (`desktop.blood`), raw-TTY client (`tty.blood`, `client.blood`, `main.blood`) |
| `pkg/web_vt` | Pure-Blood `pkg/vt` VT500/xterm engine compiled to `wasm32-unknown-unknown` → `web/zuko_vt.wasm` |
| `web/` | Installable mobile-first PWA (`index.html`, `app.css`, `app.js`, `vt_wasm.js`, `zuko_vt.wasm`, `manifest.json`, `sw.js`, icons) |
| `.github/workflows/` | `ci.yml` (`bandage`, `blood check`, `blood test`, native + `wasm32` builds on Linux/macOS) and `release.yml` (tagged drop-in tarballs + `SHA256SUMS.txt`) |

## License

Apache-2.0 — see [`LICENSE`](LICENSE).