# blood-zuko

Pure-[Blood](https://github.com/anomalyco/blood) rewrite of [`adonm/zuko`](https://github.com/adonm/zuko): private remote PTYs with zero open inbound ports, replacing Iroh and the Flutter Android/iOS apps with a pure-Blood **OpenTunnel** blind TLS client, an installable mobile-first **Web PWA** powered by Blood's `pkg/vt` compiled to `wasm32`, a native **Blood CLI**, and a native **Blood desktop GUI** (`pkg/ui` + `pkg/ui/terminal`).

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Do not rely on them for high-risk production deployments without independent review.

## Workspace layout

| Path | Package | Role |
|---|---|---|
| `pkg/wire` | `zuko.wire` | Pure-Blood (`caps: []`) `zuko/3` binary frame codec (`RESUME`/`RESUMED`/`TAKEOVER`/`OWNERSHIP`/`DATA_CHUNK` + v2 fallback), paste sanitizer (strips ESC, C0/C1, and BiDi overrides), memorable OTP pairing codes, host-scoped SHA-256 token derivation, and ISO/IEC 18004 QR code encoder + Unicode terminal renderer |
| `pkg/store` | `zuko.store` | Atomic config/state storage under `$XDG_CONFIG_HOME/zuko` (`key`, `client_key`, `hosts`, `authorized_clients`, `current_endpoint`, `pending_shares`) |
| `pkg/opentunnel` | `zuko.opentunnel` | Pure-Blood OpenTunnel client (`anomalyco/opentunnel` protocol v1): P-256 keygen, PKCS#8 PEM, RFC 2986 PKCS#10 CSR with DNS SANs, compatible `$XDG_DATA_HOME/opentunnel/<profile>/` layout, HTTP provisioning/renewal API, WebSocket bridge (`opentunnel` subprotocol), and sans-I/O local TLS 1.3 termination (`pkg/tls`) |
| `pkg/web_vt` | `zuko.web_vt` | Blood's `pkg/vt` VT500/xterm emulator compiled to `wasm32-unknown-unknown` (`--emit cdylib`, zero host imports, zero `unsafe`) -> `web/zuko_vt.wasm` |
| `pkg/host` | `zuko.host` | Zero-C POSIX PTY host daemon (`posix_openpt`/`fork`/`TIOCSWINSZ`), host-side `pkg/vt` mirror + 512 KiB output ring buffer (instant VT rehydration, lossless byte-offset delta resume, centralized DSR/DA1 query replies), explicit resize/writer ownership + takeover, control-priority TX queues, strict same-origin WebSocket upgrades + single-use purpose-bound tickets (`/api/ticket`, `/api/capture`, `/api/send`, `/api/info`, `/api/pair`), loopback tunnel control listener, static PWA server, and built-in OpenTunnel bridge |
| `pkg/client` | `zuko.client` | Zero-C POSIX raw TTY client with ticketed WebSocket resume, passive auto-reconnect + keystroke takeover, 3× Ctrl-C force-exit, `capture` / `send`, TCP tunnel forwarding (`tunnel` / `files`), `share` / `claim`, fuzzy host picker (`pkg/fuzzy`), `install` / `uninstall` (systemd/launchd), and `doctor` |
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

### 3. Manage hosts, script sessions, tunnels, and services

```sh
./zuko                              # interactive fuzzy host picker (TTY) or host list
./zuko capture <name> [--lines N]   # capture plain terminal screen from host VT mirror
./zuko send <name> [--enter] <text> # send sanitized text into active remote PTY (--raw disables filter)
./zuko ls                           # list saved hosts & authorized clients
./zuko rm <name>                    # remove saved host and/or revoke client token
./zuko reset --yes                  # rotate host key and clear all authorized clients
./zuko doctor                       # check key, published endpoint, OpenTunnel profile & service
./zuko install                      # install systemd (Linux) or launchd (macOS) user service
./zuko uninstall                    # remove user service

# Inside a connected Zuko shell:
./zuko tunnel 8000                  # forward client loopback -> host 127.0.0.1:8000
./zuko files                        # share current directory via dufs -A + tunnel
```

### Protocol (`zuko/3`)

- **Lossless resume & VT rehydration:** Each hosted PTY mirrors output into Blood's pure-Blood `pkg/vt` and a 512 KiB rolling byte-offset ring buffer. Reconnecting clients send `RESUME(last_offset)`: if the gap fits in the ring, the host replays exact missed bytes (`RESUME_MODE_DELTA`); otherwise it emits an instant VT state snapshot (`Terminal.format_vt`, `RESUME_MODE_REHYDRATE`) so clients never wake to a blank screen.
- **Explicit resize/writer ownership:** Passive auto-reconnects join read-only when another client owns the session (preventing a waking phone from shrinking a laptop's terminal), with an explicit **Take Over** button in the Web PWA / Desktop GUI or keystroke takeover in the CLI.
- **Hardened WebSocket upgrades:** Browser upgrades enforce strict same-origin `Origin` checks (`403` on mismatch) and single-use, 30-second, purpose-bound (`terminal` vs `tunnel`) tickets minted via `POST /api/ticket` (wrong-purpose presentation immediately burns the ticket).
- **Control priority, centralized VT queries & safe paste:** Control frames (`RESIZE`, `PING`/`PONG`, `OWNERSHIP`, `ERROR`) flush ahead of bounded 2 MiB output buffers; the host `pkg/vt` mirror answers terminal queries (DSR/DA1) centrally; and paste / `zuko send` strips ESC, C0/C1 controls, and Unicode BiDi overrides by default.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
