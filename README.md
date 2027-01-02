# <img src="web/icon.svg" alt="Zuko" width="32" align="absmiddle"> zuko

[![CI](https://github.com/adonm/zuko/actions/workflows/ci.yml/badge.svg)](https://github.com/adonm/zuko/actions/workflows/ci.yml)
[![Docs](https://github.com/adonm/zuko/actions/workflows/docs.yml/badge.svg)](https://zuko.adonm.dev/)
[![Release](https://github.com/adonm/zuko/actions/workflows/release.yml/badge.svg)](https://github.com/adonm/zuko/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Private remote terminals and on-demand live desktop sharing in one native [Blood](https://github.com/anomalyco/blood) binary — peer-to-peer WebRTC with zero inbound ports, an installable mobile-first **Web PWA** (native browser WebRTC + WebCrypto, with a zero-import `wasm32` VT engine), and a native CLI client.

**Docs:** [zuko.adonm.dev](https://zuko.adonm.dev/) · **PWA:** [zuko.adonm.dev/app/](https://zuko.adonm.dev/app/)

> **Pre-alpha notice:** Blood's standard library and `pkg/crypto` are unaudited, `crypto.awslc` links static AWS-LC/Argon2 archives via FFI (`allow_ffi: true`), `anomalyco/blood-p2p` is a pre-alpha WebRTC/ICE/DTLS/SCTP stack, and `pkg/pty` uses FFI. Review before high-risk production use.

![Zuko system architecture](docs/public/diagrams/architecture.svg)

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
# 1. Start the host: blood-p2p endpoints + LAN static PWA server on :7654
zuko host

# 2. Mint another single-use pairing code, link, and terminal QR (host must be running)
zuko share

# 3. Pair and connect from another machine, or open the link / scan the QR in a browser
zuko <22-char-code-or-link> --as home
zuko home
```

## Highlights

- **Peer-to-peer WebRTC transport:** Two `blood-p2p` endpoints on one host — a native carrier endpoint (`zuko/1`) and a raw DataChannel endpoint (`zuko-pair/1`, `zuko-web/1`). ICE/STUN performs direct UDP hole-punching (`Direct · P2P` badge) and falls back to the public blind relay (`Relayed` badge); the default signaling/relay is `wss://p2p.anoma.ly/ws` with STUN `p2p.anoma.ly:3478` and optional TURN.
- **Browser-native crypto, no WASM networking:** The PWA uses the vendored `blood-p2p` JS SDK and WebCrypto (Ed25519, X25519, HKDF-SHA256, AES-256-GCM). WebAssembly (`web/zuko_vt.wasm`) is used only for the pure-Blood `pkg/vt` VT500 terminal emulator.
- **Lossless resume & VT rehydration:** The host mirrors each PTY into `pkg/vt` plus a 512 KiB rolling ring, resuming with byte-exact deltas (10 min detached lease) or a VT snapshot. Ownership is explicit: passive reconnects read-only until **Take Over** (PWA) or typing (CLI).
- **Mutual device authentication:** Pairing enrolls a device's Ed25519 pubkey in `~/.config/zuko/devices` using a single-use 22-character code (~5 min). Browser sessions add a signed `ClientAuth`/`ServerAuth` handshake and AES-256-GCM framing; native connections authenticate by device key over DTLS.
- **On-demand live desktop:** Dirty-tile RGBA streaming (64×64 tiles, raw DEFLATE level 1, browser `DecompressionStream('deflate-raw')`) from Gamescope (XWayland window capture), Wayland `xdg-desktop-portal` ScreenCast, X11 `x11grab`, or the pure-Blood `test` pattern. One capture session per attached desktop channel.
- **Safe paste & scripting:** Paste strips ESC/C0/C1 controls, DEL, and Unicode BiDi overrides; `zuko capture` and `zuko send` expose plain-text scripting over a single-use RPC stream.

![Zuko pairing, mutual auth, and lossless resume flow](docs/public/diagrams/session-flow.svg)

See [zuko.adonm.dev](https://zuko.adonm.dev/) for full [host](docs/content/host.md), [PWA/CLI](docs/content/clients.md), [live desktop](docs/content/desktop.md), [protocol](docs/content/protocol.md), [security](docs/content/security.md), and [build](docs/content/building.md) docs.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
