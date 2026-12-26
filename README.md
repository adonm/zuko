# blood-zuko

Pure-[Blood](https://github.com/anomalyco/blood) rewrite of [`adonm/zuko`](https://github.com/adonm/zuko): private remote PTYs with zero open inbound ports, replacing Iroh and the Flutter Android/iOS apps with a pure-Blood **OpenTunnel** blind TLS client, an installable mobile-first **Web PWA** powered by Blood's `pkg/vt` compiled to `wasm32`, a native **Blood CLI**, and a native **Blood desktop GUI** (`pkg/ui` + `pkg/ui/terminal`).

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Do not rely on them for high-risk production deployments without independent review.

## Workspace layout

| Path | Package | Role |
|---|---|---|
| `pkg/wire` | `zuko.wire` | Pure-Blood (`caps: []`) Zuko v2 binary frame codec, memorable OTP pairing codes, host-scoped SHA-256 token derivation, and ISO/IEC 18004 QR code encoder + Unicode terminal renderer |
| `pkg/store` | `zuko.store` | Atomic config/state storage under `$XDG_CONFIG_HOME/zuko` (`key`, `client_key`, `hosts`, `authorized_clients`, `current_endpoint`, `pending_shares`) |
| `pkg/opentunnel` | `zuko.opentunnel` | Pure-Blood OpenTunnel client (`anomalyco/opentunnel` protocol v1): P-256 keygen, PKCS#8 PEM, RFC 2986 PKCS#10 CSR with DNS SANs, compatible `$XDG_DATA_HOME/opentunnel/<profile>/` layout, HTTP provisioning/renewal API, WebSocket bridge (`opentunnel` subprotocol), and sans-I/O local TLS 1.3 termination (`pkg/tls`) |
| `pkg/web_vt` | `zuko.web_vt` | Blood's `pkg/vt` VT500/xterm emulator compiled to `wasm32-unknown-unknown` (`--emit cdylib`, zero host imports, zero `unsafe`) -> `web/zuko_vt.wasm` |
| `pkg/host` | `zuko.host` | Zero-C POSIX PTY host daemon (`posix_openpt`/`fork`/`TIOCSWINSZ`), 5-minute detached PTY leases with `SIGWINCH` redraw nudge, loopback tunnel control listener, HTTP/1.1 + WebSocket server (`/ws`, `/ws/tunnel`, `/api/info`, `/api/pair`), static PWA server, and built-in OpenTunnel bridge |
| `pkg/client` | `zuko.client` | Zero-C POSIX raw TTY client with auto-reconnect, 3× Ctrl-C force-exit, TCP tunnel forwarding (`tunnel` / `files`), `share` / `claim`, fuzzy host picker (`pkg/fuzzy`), `install` / `uninstall` (systemd/launchd), and `doctor` |
| `pkg/cli` | `zuko` | Main `zuko` CLI binary (`zuko.main`) |
| `pkg/desktop` | `zuko.desktop` | Native Blood desktop client (`zuko.desktop.main`) built on `pkg/ui`, `pkg/ui/app`, and `pkg/ui/terminal` |
| `web/` | — | Mobile-first installable PWA (`index.html`, `app.css`, `app.js`, `vt_wasm.js`, `zuko_vt.wasm`, `manifest.json`, `sw.js`, icons) |

## Build & test

Requires Blood `0.0.23` (`blood`), `clang`, and `wasm-ld` (for rebuilding `web/zuko_vt.wasm`):

```sh
blood pkg lock
blood check
blood test pkg/wire pkg/store pkg/opentunnel pkg/web_vt pkg/host pkg/client

# Build the native CLI + host binary
blood build zuko.main --release -o zuko

# Rebuild the zero-import wasm32 terminal engine for the Web PWA
blood build zuko.web_vt --emit cdylib --target wasm32-unknown-unknown --release -o web/zuko_vt.wasm

# Build the native Blood desktop GUI (requires system clang/headers for pkg/ui)
blood build zuko.desktop.main --release -o zuko-desktop
```

## Quick start

### 1. Run the host over OpenTunnel (public HTTPS/WSS + mobile PWA)

```sh
./zuko host                     # provisions/reuses ~/.local/share/opentunnel/zuko
                                # serves https://zuko.<id>.opentunnel.xyz
```

Or run locally on loopback (for LAN testing or pairing with an external `opentunnel` CLI):

```sh
./zuko host --local --port 7654 --web-dir ./web
```

### 2. Pair a mobile PWA or CLI client

On the host:

```sh
./zuko share
```

This prints a one-time pairing URL (`https://zuko.<id>.opentunnel.xyz/#pair=<adjective>-<noun>-<hex>`) and a Unicode QR code in the terminal.

- **Mobile (iOS / Android):** scan the QR code to open the host's HTTPS URL. The PWA reads the `#pair=` fragment, scrubs it from the URL bar, completes `POST /api/pair`, connects to `/ws`, and can be installed via **Add to Home Screen** (`display: standalone`, offline Service Worker cache, safe-area padding, sticky `CTRL`/`ALT`/arrow/escape touch toolbar).
- **CLI client:**

```sh
./zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=amber-alder-abcd' --as home
./zuko home
```

### 3. Manage hosts, tunnels, and services

```sh
./zuko                     # interactive fuzzy host picker (TTY) or host list
./zuko ls                  # list saved hosts & authorized clients
./zuko rm <name>           # remove saved host and/or revoke client token
./zuko reset --yes         # rotate host key and clear all authorized clients
./zuko doctor              # check key, published endpoint, OpenTunnel profile & service
./zuko install             # install systemd (Linux) or launchd (macOS) user service
./zuko uninstall           # remove user service

# Inside a connected Zuko shell:
./zuko tunnel 8000         # forward client loopback -> host 127.0.0.1:8000
./zuko files               # share current directory via dufs -A + tunnel
```

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
