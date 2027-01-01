<p align="center">
  <img src="zuko-logo.svg" width="96" height="96" alt="Zuko logo">
</p>

<h1 align="center">zuko</h1>

<p align="center">
  Private remote terminals and on-demand live desktop sharing in one native <a href="https://github.com/anomalyco/blood">Blood</a> binary — peer-to-peer WebRTC with zero inbound ports.
</p>

> **Pre-alpha notice:** Blood's standard library and `pkg/crypto` are unaudited, `crypto.awslc` links static AWS-LC/Argon2 archives via FFI (`allow_ffi: true`), `anomalyco/blood-p2p` is a pre-alpha WebRTC/ICE/DTLS/SCTP stack, and `pkg/pty` uses FFI. Review before high-risk production use.

![Zuko system architecture](diagrams/architecture.svg)

## Why zuko

- **Zero inbound ports:** `zuko host` runs two `blood-p2p` endpoints in one process. NAT traversal uses ICE/STUN; if direct UDP fails, encrypted payloads ride the public blind relay `wss://p2p.anoma.ly/ws` (or your own relay / optional TURN).
- **Installable Web PWA:** `https://zuko.adonm.dev/app/` (or static files from `web/`). Networking and pairing are browser-native WebRTC + WebCrypto via vendored `web/vendor/p2p.js`; WebAssembly powers only the `pkg/vt` terminal emulator (`zuko_vt.wasm`) rendered on canvas.
- **Lossless resume & safe multi-viewer ownership:** Every PTY is mirrored in `pkg/vt` alongside a 512 KiB rolling ring buffer. Reconnects replay exact missed bytes (`DELTA`) or a clean state snapshot (`REHYDRATE`), and passive reconnects never shrink an active viewer's terminal. Detached shells live for 10 minutes.
- **On-demand live desktop:** Switch to the **Desktop** tab in the PWA to stream Gamescope, Wayland ScreenCast portal, X11/XWayland, or the built-in pure-Blood test pattern as dirty 64×64 tiles. Capture starts when a desktop channel attaches and stops when it closes.

## Quick start

```sh
# 1. Start the host (blood-p2p relay + LAN static PWA on :7654)
zuko host

# 2. Mint another single-use pairing code, link, and terminal QR (host must be running)
zuko share

# 3. Scan the QR in a browser, or pair and connect from another machine's CLI
zuko pair 'https://zuko.adonm.dev/app/#<code-here>' --as home
zuko home
```

Next: [Getting started](getting-started.md) · [Host daemon](host.md) · [Web PWA & CLI](clients.md) · [Live desktop](desktop.md) · [Protocol (zuko/1 & WebRTC)](protocol.md)
