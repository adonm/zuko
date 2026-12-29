# Host daemon

`zuko host` serves the Web PWA, JSON control API, terminal WebSocket (`/ws`), and on-demand desktop WebSocket (`/ws/desktop`) from a single native Blood process.

## Options

| Flag | Default | Description |
|---|---|---|
| `--local` | off | Bind local HTTP/WS only without provisioning OpenTunnel |
| `--port <PORT>` | `7654` | Local HTTP/WS listen port (both `--local` and LAN fast-path) |
| `--profile <NAME>` | `zuko` | OpenTunnel identity directory under `$XDG_DATA_HOME/opentunnel/` |
| `--route <NAME>` | `zuko` | OpenTunnel subdomain (`zuko.<id>.opentunnel.xyz`, or `@` for apex) |
| `--web-dir <DIR>` | auto | Directory holding `index.html`, `zuko_vt.wasm`, and PWA assets |
| `--key <PATH>` | `~/.config/zuko/key` | 32-byte host secret used to derive host ID and client tokens |
| `--shell <PATH>` | `$SHELL` or `/bin/bash` | Login/interactive shell spawned inside new PTYs |
| `--cwd <DIR>` | current dir | Initial working directory for spawned shells |
| `--label <NAME>` | hostname | Friendly label shown in `/api/info` and PWA header |
| `--desktop-backend <MODE>` | `auto` | `auto`, `gamescope`, `portal`, `x11`, or `test` |
| `--desktop-fps <FPS>` | `15` | Target desktop frame rate (`1..30`) |

## Detached PTY lease

When the last viewer disconnects from a PTY, the host keeps the shell alive for **300 seconds (5 minutes)** while continuing to mirror output into `pkg/vt` and the 512 KiB output ring. Reconnecting within the lease resumes seamlessly; for multi-day persistence across reboots, run `tmux`, `zellij`, or `screen` inside the shell.

## State & configuration paths

| Path | Owner | Purpose |
|---|---|---|
| `~/.config/zuko/key` | Host | 32-byte host secret (`XDG_CONFIG_HOME` respected) |
| `~/.config/zuko/authorized_clients` | Host | Authorized client names and host-scoped tokens |
| `~/.config/zuko/pending_shares` | Host | Active salted SHA-256 OTP hashes, expiry, and remaining uses |
| `~/.config/zuko/current_endpoint` | Host | Current URL, host ID, and heartbeat timestamp (refreshed every 30 s) |
| `~/.config/zuko/hosts` | Client | Saved host names, URLs, host IDs, and tokens |
| `~/.config/zuko/client_key` | Client | 32-byte client key used to derive per-host tokens |
| `~/.local/share/opentunnel/<profile>/` | Host | OpenTunnel P-256 private key, TLS certificate, and bridge token |

## Running under `systemd --user`

```ini
# ~/.config/systemd/user/zuko.service
[Unit]
Description=Zuko remote shell host
After=network-online.target

[Service]
ExecStart=%h/.local/bin/zuko host
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now zuko.service
journalctl --user -u zuko -f
```

## Pairing options (`zuko share`)

```sh
zuko share                        # 1 use, 300 s expiry, uses running host endpoint
zuko share --count 3 --timeout 600
zuko share --url http://192.168.1.20:7654
```