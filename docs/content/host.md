---
title: "Host daemon"
description: "Configure zuko host flags, pairing codes, runtime state, diagnostics, and systemd user services."
---

`zuko host` is a single native Blood process that owns both `blood-p2p` endpoints, the PTY mirror sessions, the per-channel desktop sessions, the loopback control socket, and the LAN static PWA server. There is no HTTP/WebSocket application server: sessions and pairing run over WebRTC DataChannels.

## Options

| Flag | Default | Description |
|---|---|---|
| `--local` | off | Disable public relay URLs and automatic STUN (direct/LAN only; explicit `--turn` still applies). The LAN static PWA server still binds `--port`. |
| `--port <PORT>` | `7654` | Static PWA HTTP port bound on `0.0.0.0`. `0` disables the LAN HTTP listener entirely (pure P2P, no listening TCP PWA port). If binding fails, the host keeps running without LAN HTTP. |
| `--relay <URL>` | `wss://p2p.anoma.ly/ws` | Relay/signaling WebSocket URL for both endpoints. |
| `--shell <PATH>` | `$SHELL`, else `bash`, else `sh` | Shell spawned inside new PTYs. |
| `--shell-args <ARG>` | empty | Repeatable; arguments are joined with spaces and passed as `-c "<joined>"` when non-empty. |
| `--cwd <DIR>` | current directory | Initial working directory for spawned shells. |
| `--label <NAME>` | sanitized hostname or username | Friendly host label returned by RPC `info` and shown in pair responses. |
| `--desktop-backend <MODE>` | `auto` | `auto`, `gamescope`, `portal`, `x11`, or `test`. `steam` is accepted as an alias for `gamescope`. |
| `--desktop-fps <FPS>` | `20` | Target desktop frame rate. An attach request fps in `1..30` overrides it; 0 falls back to the host value. |
| `--web-dir <DIR>` | auto | Directory holding the PWA assets (`index.html`, `zuko_vt.wasm`, etc.). |
| `--turn <URL>` | off | Optional TURN server URL (`turn:`/`turns:` prefix accepted). |
| `--turn-user <USER>` | empty | TURN username. |
| `--turn-pass <PASS>` | empty | TURN password. |
| `--view-only` | off | Read-only terminals: drops terminal input frames and rejects RPC `send`. |
| `--no-desktop` | off | Disable desktop sharing: rejects desktop auth kind and desktop streams. |

`ZUKO_RELAY` overrides the relay used by native CLI connections and is reported by `zuko doctor`; `zuko host` itself takes its relay from `--relay` (or the default above).

## Startup behavior

`zuko host`:

1. Loads or creates `identity.key` (64 hex chars, mode `0600`, atomic temp+rename) and derives its Ed25519 `host_pub` and 16-hex-character `host_id` (first 16 hex chars of `host_pub`).
2. Binds two `blood-p2p` endpoints in one process:
   - `ep_main` carrier (`raw_datachannel: false`, seed = `host_seed`, protocol `zuko/1`) for native multi-stream clients.
   - `ep_raw` raw WebRTC DataChannel endpoint (`raw_datachannel: true`, seed = `SHA256("zuko-raw-ep-v1" || host_seed)`) for `zuko-pair/1` pairing and `zuko-web/1` browser sessions.
3. Opens a loopback control listener on `127.0.0.1:`ephemeral and writes `~/.config/zuko/control` as `<port>\t<token_hex>\n`.
4. Binds the LAN static PWA server on `0.0.0.0:<port>` (default `7654`).
5. Mints an initial single-use pairing code (published through `ep_raw` with a retry queue) and prints the banner:

```text
zuko host online (protocol: blood-p2p zuko/1):
  host key:     <64-hex host public key>
  relay:        wss://p2p.anoma.ly/ws   (or: LAN-only (no relay))
  LAN HTTP:     listening on 0.0.0.0:7654 (PWA static files)
  pairing code: <22-char code>
  pair link:    https://zuko.adonm.dev/app/#<code>
  CLI connect:  zuko <code>
Run `zuko share` for more codes, or scan:
<terminal QR>
```

On `SIGINT`, `SIGTERM`, or `SIGQUIT`, the host tears down all desktop capture children, PTY sessions, channels, and sockets, and removes the `control` file.

## LAN static HTTP server

The only HTTP surface is a small static file server with two read-only endpoints:

| Method & Path | Response |
|---|---|
| `GET /api/ping` | `200` `text/plain` body `ok` |
| `GET /api/info` | `200` `application/json` `{"host_id":"...","version":"0.13.1","transport":"blood-p2p"}` |
| `GET /<asset>` | Static PWA file from `--web-dir` |

Static responses include `Cache-Control: no-cache`, `Access-Control-Allow-Origin: *`, and a MIME type mapped from the extension (`.html`, `.js`, `.css`, `.wasm`, `.json`, `.svg`, `.png`; `manifest.json` is `application/manifest+json`). Only an explicit whitelist of PWA files is served (`index.html`, `app.js`, `desktop_input.js`, `app.css`, `sw.js`, `manifest.json`, icons, `vendor/p2p.js`, `p2p_client.js`, `session_crypto.js`, `tiles.js`, `vt_wasm.js`, `zuko_vt.wasm`). Anything else returns `404`, so directory traversal is impossible. Other methods are not treated specially (the server parses the request line and responds). There is no session, pairing, or control API on HTTP, and no WebSocket upgrade endpoint. Browsers still require a secure context for `crypto.subtle`: use `https://zuko.adonm.dev/app/` (or serve `web/` yourself over HTTPS) unless opening on `http://localhost`/`127.0.0.1`.

## Pairing codes (`zuko share`)

`zuko share` talks to the running local host over the loopback control socket (`~/.config/zuko/control`, mode `0600`).

```sh
zuko share                                  # 1 code, default PWA base URL
zuko share --count 3                        # 1..8 codes (clamped; 0 -> 1)
zuko share --url http://localhost:7654/     # custom PWA base URL -> http://localhost:7654/#<code>
```

Each code is 16 random bytes encoded as 22 canonical base64url characters, inserted into the host's 8-slot single-use token table with a 300-second TTL, and published via `me_pair_publish_start` (retried every loop pass until the relay accepts it). The share URL is `<base>#<code>` (or `<base>/#<code>` when the base does not end in `/`). Codes expire after about 5 minutes and can be used once.

The control socket also accepts `status` (used by `zuko ls` and `zuko doctor` liveness checks), which returns a one-line summary (`zuko 0.13.1 host=<id> sessions=N channels=N`).

## Runtime model

- **Native carrier (`ep_main`, `zuko/1`):** incoming offers are accepted only for authorized device peer keys and when the host is not locked out; unauthorized peers get `PolicyDenied`. Each SCTP stream starts with a 2-byte StreamHello `[0x5A, kind]` (`0x01` terminal, `0x02` RPC, `0x03` desktop). Transport security is WebRTC DTLS; payloads are plain `wire.blood` framing.
- **Browser/raw (`ep_raw`, `zuko-pair/1` and `zuko-web/1`):** pairing offers are accepted only while the token table has active codes; web offers must complete the `ClientAuth`/`ServerAuth` handshake on stream 0 within 15 seconds, using an authorized device key. After auth, every frame is AES-256-GCM sealed with strict counters and a 200,000-byte plaintext limit.
- **Failed-auth gate:** 8 failed pairing/auth attempts (bad pair frame, bad `ClientAuth`, unauthorized device, wrong kind) reset the counter and lock out new pairing/auth offers for 30 seconds. A successful pair or auth clears the counter.
- **PTY sessions:** one detached shell session per session token. The host mirrors output into `pkg/vt` plus a 512 KiB rolling ring. When the last viewer disconnects, the shell stays alive for **600 seconds (10 minutes)** (`DETACHED_LEASE_SECS`), then is killed. For multi-day persistence, run `tmux`, `zellij`, or `screen` inside the shell.
- **Ownership:** one viewer owns input and resize; others are read-only passive viewers. A non-passive resume or `TAKEOVER` frame assigns ownership (demoting the previous owner with `OWNERSHIP(false)`), and the next remaining viewer is promoted when an owner disconnects. Each channel has a 512-frame TX queue; overflow marks the channel to close after flushing.
- **Desktop sessions:** each attached desktop channel creates its own `DesktopSession` and capture child; closing the channel closes its capture child.

## State & configuration paths

Config directory resolution: `ZUKO_CONFIG_DIR` → `$XDG_CONFIG_HOME/zuko` → `~/.config/zuko` → `.zuko`. All host/client state files are written atomically via a temp file with mode `0600`.

| Path | Owner | Purpose |
|---|---|---|
| `identity.key` | Host + client | 32-byte Ed25519 seed as 64 hex chars; host key on the host, device key on a client |
| `hosts` | Client | Saved hosts: `name\thost_pub_hex\trelay_url\tlast_used_secs` per line (entries whose second field is not 64 hex chars are ignored) |
| `devices` | Host | Authorized devices: `pub_hex\tname\tadded_secs` per line |
| `control` | Host | Present only while the host runs: `<port>\t<token_hex>`; removed on clean exit |
| `portal_restore_token` | Host | Portal ScreenCast restore token written by the Python bootstrap when the `portal` backend is used |
| `$XDG_CONFIG_HOME/systemd/user/zuko.service` | Host | User service created by `zuko service install` |

Older release state files are not read. `zuko reset --yes` writes a fresh `identity.key` and clears `hosts` and `devices`; restart a running host afterward.

## Diagnostics (`zuko doctor`)

`zuko doctor` checks and prints:

- config directory and identity key path, host public key
- `session_auth_self_test()` (Ed25519 + X25519 + HKDF + AES-GCM round-trip)
- saved host count and authorized device count
- whether the local host is running (loopback TCP probe using `control`) and its port
- container detection (`/run/.containerenv`)
- relay URL and source (`ZUKO_RELAY` env or default)
- presence of `host-spawn`, `gst-launch-1.0`, `ffmpeg`, `gdbus`, `ydotool`, and `xdotool` on `PATH`

`--json` prints one JSON object with keys `config_dir`, `config_dir_ok`, `identity_ok`, `identity_pub`, `saved_hosts`, `authorized_devices`, `host_running`, `control_port`, `container`, `relay_url`, `relay_source`, `crypto_selftest`, and `tools`.

## Running under `systemd --user`

```sh
zuko service install     # writes unit + systemctl --user daemon-reload + enable --now zuko.service
zuko service status      # systemctl --user status zuko.service --no-pager
zuko service uninstall   # disable --now, remove unit, daemon-reload
```

`zuko service install` renders the unit with the absolute path of the currently running binary:

```ini
[Unit]
Description=Zuko P2P remote terminal and desktop host
After=network-online.target

[Service]
ExecStart=/home/user/.local/bin/zuko host
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```sh
journalctl --user -u zuko.service -f
```
