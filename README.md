# <img src="web/icon.svg" alt="Zuko" width="32" align="absmiddle"> zuko

[![CI](https://github.com/adonm/zuko/actions/workflows/ci.yml/badge.svg)](https://github.com/adonm/zuko/actions/workflows/ci.yml)
[![Docs](https://github.com/adonm/zuko/actions/workflows/docs.yml/badge.svg)](https://zuko.adonm.dev/)
[![Release](https://github.com/adonm/zuko/actions/workflows/release.yml/badge.svg)](https://github.com/adonm/zuko/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Private remote terminals and on-demand live desktop sharing in one pure-[Blood](https://github.com/anomalyco/blood) binary — zero open inbound ports, an installable mobile-first **Web PWA** (`pkg/vt` compiled to zero-import `wasm32`), and a native CLI client.

**Docs:** [zuko.adonm.dev](https://zuko.adonm.dev/)

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Review before high-risk production use.

![Zuko system architecture](docs/diagrams/architecture.svg)

## Install

```sh
curl -fsSL https://zuko.adonm.dev/install.sh | sh
```

Or download a drop-in tarball (`zuko`, `web/`, `LICENSE`, `README.md`) from [GitHub Releases](https://github.com/adonm/zuko/releases) (`linux-x86_64`, `linux-arm64`, `macos-arm64`), or build from source with Blood `0.0.28`:

```sh
blood pkg fetch && blood build zuko.main --release -o zuko
```

## Quick start

```sh
# 1. Serve PTYs + Web PWA over OpenTunnel (HTTPS/WSS) and direct LAN (:7654)
zuko host                            # or: zuko host --local --port 7654

# 2. Mint a one-time pairing URL + terminal QR code (adonm/blood-qr)
zuko share

# 3. Connect from mobile/desktop browser (scan QR) or CLI
zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=<code-here>' --as home
zuko home
```

## Highlights

- **Lossless resume & VT rehydration:** Host mirrors each PTY into `pkg/vt` + a 512 KiB rolling ring (`DELTA` byte replay or `REHYDRATE` snapshot).
- **Safe multi-viewer ownership:** Passive reconnects join read-only so waking phones never shrink an active desktop PTY; click **Take Over** (PWA) or type (CLI) to claim ownership.
- **Hardened WebSockets & safe paste:** Same-origin `Origin` checks, single-use 30 s purpose-bound tickets (`terminal` vs `desktop`), control-frame priority, and ESC/C0/C1/BiDi paste sanitization.
- **Automatic LAN fast-path:** `zuko host` serves `:7654` alongside OpenTunnel; CLI probes `/api/ping` automatically and the PWA offers a one-tap **LAN / Remote** switch.
- **On-demand live desktop (`/ws/desktop`):** VA-API H.264 (`WebCodecs` over HTTPS) or GPU JPEG (LAN) across Gamescope, Wayland (`xdg-desktop-portal`), X11, or pure-Blood `test`.

![Zuko pairing, ticket auth, and lossless resume flow](docs/diagrams/session-flow.svg)

See [zuko.adonm.dev](https://zuko.adonm.dev/) for full host, PWA/CLI, live desktop, protocol (`zuko/3`), security, and build docs.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).