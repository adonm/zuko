<p align="center">
  <img src="zuko-logo.svg" width="96" height="96" alt="Zuko logo">
</p>

<h1 align="center">zuko</h1>

<p align="center">
  Private remote terminals and on-demand live desktop sharing in one pure-<a href="https://github.com/anomalyco/blood">Blood</a> binary — zero open inbound ports.
</p>

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Review before high-risk production use.

![Zuko system architecture](diagrams/architecture.svg)

## Why zuko

- **Zero inbound ports:** `zuko host` opens a single outbound blind-TLS [OpenTunnel](https://opentunnel.xyz) bridge while also serving direct LAN (`:7654`) for sub-millisecond local sessions.
- **Installable Web PWA:** Served directly by the host and powered by Blood's `pkg/vt` compiled to zero-import `wasm32` (`zuko_vt.wasm`). No app stores required.
- **Lossless resume & safe multi-viewer ownership:** Every PTY is mirrored in `pkg/vt` alongside a 512 KiB rolling ring buffer. Reconnects replay exact missed bytes (`DELTA`) or a clean state snapshot (`REHYDRATE`), and passive reconnects never shrink an active viewer's terminal.
- **On-demand live desktop:** Switch to the **Desktop** tab in the PWA to stream Gamescope, Wayland (`xdg-desktop-portal`), or X11 via VA-API H.264 or GPU JPEG. Capture starts on first viewer and stops immediately on last leave.

## Quick start

```sh
# 1. Start the host (OpenTunnel HTTPS/WSS + direct LAN :7654)
zuko host

# 2. Mint a one-time pairing URL + terminal QR code
zuko share

# 3. Scan the QR on mobile, or claim from another machine's CLI
zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=<code-here>' --as home
zuko home
```

Next: [Getting started](getting-started.md) · [Host daemon](host.md) · [Web PWA & CLI](clients.md) · [Protocol (`zuko/3`)](protocol.md)