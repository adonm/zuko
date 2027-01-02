---
title: "Web PWA & CLI"
description: "Connect with the installable Web PWA or native CLI, manage durable pairs, and automate sessions with capture/send."
---

## Web PWA

The PWA lives in `web/` and is published at [zuko.adonm.dev/app/](https://zuko.adonm.dev/app/) (service worker scoped under `/app/`) or can be served statically from any HTTPS host; `zuko host` also serves the same static files on its LAN HTTP port (default `7654`). It requires a secure context (`https://` or `http://localhost`/`127.0.0.1`) for WebCrypto `crypto.subtle`.

- **No WASM networking:** WebRTC pairing and sessions use the prebuilt ES module `web/vendor/p2p.js` (`blood-p2p` browser SDK) plus native WebCrypto: Ed25519 device identity and signatures, X25519/ECDH, HKDF-SHA256, and AES-256-GCM (`web/session_crypto.js`).
- **Pure-Blood VT engine:** WebAssembly is used only for `pkg/vt` compiled to `web/zuko_vt.wasm` (zero host imports, driven by `web/vt_wasm.js`) and rendered onto `<canvas id="term-canvas">`.
- **Pairing UX:** Paste a 22-character code or full pairing link (`https://zuko.adonm.dev/app/#<code>` or `#pair=<code>`) into the landing page, or open the link / scan the host terminal QR. On load, `#<22 chars>` auto-pairs and is scrubbed from the address bar via `history.replaceState`; the fragment is never sent to an HTTP server. Codes are 128-bit base64url strings, single-use, ~5 minute TTL.
- **Persistent browser identity & hosts:** `localStorage` stores the device seed (`zuko.device_seed.v1`), saved hosts (`zuko.hosts.v1`), last host (`zuko.last_host.v1`), and optional TURN config (`zuko.turn.v1`). Each saved host stores `name`, `hostPubHex`, `rawPeerKeyHex` (the host's raw endpoint key from the pair response), `relayUrl`, a random 16-byte `resumeTokenHex`, and `lastUsed`. The device seed persists across pairs, so re-pairing the same browser reuses the same enrolled device key.
- **Transport badges:** `Relayed` or `Direct · P2P` (`PathMode` from the WebRTC connection route). Direct is ICE/STUN UDP; relayed falls back to blind relayed DataChannel traffic.
- **Terminal view:** Touch keyboard bridge, soft keys (`Esc`, `Tab`, sticky `Ctrl`/`Alt`, arrows, `|`, `/`, `~`, `-`, paste, keyboard), pinch/font sizing, visual-viewport adaptation, title updates. Paste is sanitized before sending. A read-only viewer sees a banner with **Take Over**.
- **Desktop tab:** Switch between **Term** and **Desktop** on the same host entry. See [Live desktop sharing](./desktop.md). The desktop channel opens a separate `BrowserEndpoint` with a fresh random signaling key per connect (same persistent device seed for `ClientAuth`) on `zuko-web/1` with channel kind `0x03`.
- **TURN settings:** The landing page's **Advanced: TURN relay** panel stores a TURN URL/username/password in `localStorage` and adds it to the WebRTC ICE servers. URL query overrides (`?relay=`, `?turn=`, `?turnUser=`, `?turnPass=`) are also supported by `p2p_client.js`.

## Native CLI

The same binary is the client: `zuko pair`, `connect`, `capture`, and `send` dial the host's carrier endpoint (`zuko/1`) as this device (Ed25519 seed in `identity.key`). Interactive attach uses Blood's `std.sys.Tty` raw mode and `std.sys.Poll`.

| Command | Action |
|---|---|
| `zuko` | Interactive host picker on a TTY (number/name/substring); plain host list otherwise |
| `zuko <name>` | Shorthand for `zuko connect <name>` |
| `zuko <22-char-code-or-link>` | Shorthand for `zuko pair <input>` |
| `zuko claim <code\|link> [opts]` | Alias for `pair` (`--label` is rewritten to `--as`) |
| `zuko pair <input> [-a\|--as NAME] [--device-name NAME] [--url RELAY] [--no-connect]` | Pair using a 22-char code or URL; saves the long-lived pair by default (`--as` names the saved host locally, `--device-name` names this client on the host); connects unless `--no-connect` |
| `zuko connect <name>` | Attach to a saved host (also accepts a 22-char code to pair, or a 64-hex host pubkey for an ad-hoc connection) |
| `zuko host [opts]` | Run the host daemon — see [Host daemon](./host.md) |
| `zuko share [--url BASE] [--count N]` | Mint 1..8 single-use codes from the running local host, print link + code + QR (see [host.md](./host.md)) |
| `zuko capture <name> [-n\|--lines N]` | Print plain text from the host's VT mirror (default 40 lines); auto-spawns a detached 120×30 session for that device token if none exists |
| `zuko send <name> <text...> [-e\|--enter] [--raw]` | Send text into the active remote PTY; args are joined with spaces; `--enter` appends CR; sanitized unless `--raw`; auto-spawns if needed |
| `zuko pairs [ls\|rm\|clear] [target] [--hosts\|--devices] [--json] [--yes]` | List, revoke/remove (by name or key prefix, disconnecting live sessions immediately), or clear long-lived pairs |
| `zuko ls [--saved-only\|--hosts\|--devices] [--json]` | Alias for `zuko pairs ls` (lists saved hosts, authorized devices with timestamps & `[online]` status, and local host status) |
| `zuko rm <name-or-key> [--hosts\|--devices]` | Alias for `zuko pairs rm` (supports name, full key, or unambiguous >=6-char hex prefix; disconnects live host sessions) |
| `zuko reset -y\|--yes` | Rotate `identity.key` and clear `hosts` and `devices` (`-y` required) |
| `zuko doctor [--json]` | Diagnostics and desktop tool checks (see [host.md](./host.md)) |
| `zuko service install\|uninstall\|status` | Manage the `systemd --user` unit |
| `zuko completions <bash\|zsh\|fish>` | Print shell completions |
| `zuko help [sub]` | Show help (`help host` -> `host --help`) |
| `zuko --version` | Print `zuko 0.13.1` |

### Interactive session behavior

- **Resume:** native resume token is `SHA256("zuko-resume-v1" || device_seed || host_pub_hex)[0..16]`, stable per device+host, so reconnecting reattaches to the same shell session (or spawns one if the 10-minute detached lease expired).
- **Ownership:** new/reconnected sessions are owner by default when free. After a drop, the CLI reconnects in passive mode (read-only if another viewer owns the shell); pressing any key sends `TAKEOVER` and then forwards input.
- **Reconnect:** automatic exponential backoff from 1 s doubling to 10 s, with a `Ctrl-C x3 to quit` hint.
- **Detach:** press `Ctrl-C` three times within a 1-second rolling window; the CLI exits locally with code `130` without forwarding those `0x03` bytes to the remote PTY.
- **Paste sanitizer:** both the PWA paste path and `zuko send` (unless `--raw`) strip `ESC`, C0/C1 controls except `\t`/`\n`/`\r`, `DEL`, and Unicode BiDi override/isolate characters.

### Scripting examples

```sh
# Inspect the last 40 lines of a remote shell without attaching
zuko capture home --lines 40

# Run a command in the active remote shell (sanitized, appends Enter)
zuko send home --enter "git status -sb"

# Pair a new machine without auto-connecting, then attach later
zuko pair <22-char-code> --as home --no-connect
zuko home
```
