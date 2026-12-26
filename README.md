# blood-zuko

Pure-[Blood](https://github.com/anomalyco/blood) rewrite of [`adonm/zuko`](https://github.com/adonm/zuko): private remote PTYs with zero open inbound ports, replacing Iroh and the Flutter Android/iOS apps with a pure-Blood **OpenTunnel** blind TLS client, an installable mobile-first **Web PWA** powered by Blood's `pkg/vt` compiled to `wasm32`, and a single native **Blood CLI** binary.

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Do not rely on them for high-risk production deployments without independent review.

## Workspace layout

| Path | Package | Role |
|---|---|---|
| `pkg/zuko` | `zuko` | Single native CLI + host daemon: `zuko/3` wire codec & paste sanitizer (`wire.blood`), atomic XDG state store (`store.blood`), pure-Blood OpenTunnel v1 client (`opentunnel_*.blood`), zero-C POSIX PTY + `pkg/vt` mirror + 512 KiB output ring (`posix_pty.blood`, `pty.blood`), modular HTTP/PWA/ticket server (`host_http.blood`, `host.blood`), raw-TTY client + `adonm/blood-qr` pairing + `capture`/`send` (`tty.blood`, `client.blood`, `main.blood`) |
| `pkg/web_vt` | `zuko.web_vt` | Blood's `pkg/vt` VT500/xterm emulator compiled to `wasm32-unknown-unknown` (`--emit cdylib`, zero host imports, zero `unsafe`) -> `web/zuko_vt.wasm` |
| `web/` | — | Mobile-first installable PWA (`index.html`, `app.css`, `app.js`, `vt_wasm.js`, `zuko_vt.wasm`, `manifest.json`, `sw.js`, icons) |

## Build & test

Requires Blood `0.0.23` (`blood`), `clang`, and `wasm-ld` (only when rebuilding `web/zuko_vt.wasm`):

```sh
blood pkg lock
blood check
blood test pkg/zuko pkg/web_vt

# Build the native CLI + host binary
blood build zuko.main --release -o zuko

# Rebuild the zero-import wasm32 terminal engine for the Web PWA
blood build zuko.web_vt --emit cdylib --target wasm32-unknown-unknown --release -o web/zuko_vt.wasm
```

## Quick start

### 1. Run the host over OpenTunnel (public HTTPS/WSS + mobile PWA)

```sh
./zuko host                     # provisions/reuses ~/.local/share/opentunnel/zuko
                                # serves https://zuko.<id>.opentunnel.xyz
                                # AND direct LAN http://<lan-ip>:7654 simultaneously
```

Or run locally only without OpenTunnel:

```sh
./zuko host --local --port 7654 --web-dir ./web
```

### 2. Pair a mobile PWA or CLI client

On the host:

```sh
./zuko share
```

This prints a one-time pairing URL (`https://zuko.<id>.opentunnel.xyz/#pair=<adjective>-<noun>-<hex>`) and a scannable Unicode QR code rendered with [`adonm/blood-qr`](https://github.com/adonm/blood-qr).

- **Mobile (iOS / Android) & Desktop Web:** scan the QR code or open the URL. The PWA reads `#pair=`, scrubs it from the address bar, completes `POST /api/pair`, connects over `/ws?ticket=...`, and can be installed via **Add to Home Screen** (`display: standalone`, offline Service Worker cache, safe-area padding, sticky `CTRL`/`ALT`/arrow/escape touch toolbar).
- **CLI client:**

```sh
./zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=amber-alder-abcd' --as home
./zuko home
```

### 3. Manage hosts and script active sessions

```sh
./zuko                              # interactive fuzzy host picker (TTY) or host list
./zuko capture <name> [--lines N]   # capture plain terminal screen from host VT mirror
./zuko send <name> [--enter] <text> # send sanitized text into active remote PTY (--raw disables filter)
./zuko ls [--saved-only]            # list saved hosts & authorized clients
./zuko rm <name>                    # remove saved host and/or revoke client token
./zuko reset --yes                  # rotate host key and clear all authorized clients
```

## Protocol (`zuko/3`)

- **Lossless resume & VT rehydration:** Each hosted PTY mirrors output into Blood's `pkg/vt` and a 512 KiB rolling byte-offset ring buffer. Reconnecting clients send `RESUME(last_offset)`: if the gap fits in the ring, the host replays exact missed bytes (`RESUME_MODE_DELTA`); otherwise it emits an instant VT state snapshot (`Terminal.format_vt`, `RESUME_MODE_REHYDRATE`) so clients never wake to a blank screen.
- **Explicit resize/writer ownership:** Passive auto-reconnects join read-only when another client owns the session (preventing a waking phone from shrinking a laptop's terminal), with an explicit **Take Over** button in the Web PWA or keystroke takeover in the CLI.
- **Hardened WebSocket upgrades:** Browser upgrades enforce strict same-origin `Origin` checks (`403` on mismatch) and single-use, 30-second, purpose-bound tickets minted via `POST /api/ticket`.
- **Control priority, centralized VT queries & safe paste:** Control frames (`RESIZE`, `PING`/`PONG`, `OWNERSHIP`, `ERROR`) flush ahead of bounded 2 MiB output buffers; the host `pkg/vt` mirror answers terminal queries (DSR/DA1) centrally; and paste / `zuko send` strips ESC, C0/C1 controls, and Unicode BiDi overrides by default.
- **Live Steam / Wayland / X11 desktop sharing (`/ws/desktop`):** Toggle **Term | Desktop** in the Web PWA to stream live desktop frames over a purpose-bound `desktop` WebSocket ticket. Negotiates GPU hardware **H.264** (`vapostproc` + `vah264enc` -> browser `WebCodecs` `VideoDecoder` over HTTPS/OpenTunnel) or GPU-scaled fast **JPEG** (`vapostproc` + `jpegenc` over plain-HTTP LAN / fallback). Auto-detects Steam Game Mode / Gamescope (`pipewiresrc target-object=gamescope` + `/dev/uinput` virtual pointer/keyboard), Wayland desktops (`xdg-desktop-portal` `RemoteDesktop` + `ScreenCast` with persistent `restore_token` + PipeWire `gst-launch-1.0`), X11/Xwayland (`ffmpeg -f x11grab` + `libXtst`), or pure-Blood `pkg/image` `test` fallback (`--desktop-backend auto|gamescope|portal|x11|test`, `--desktop-fps 1..30`). Capture starts on demand for the first viewer and stops automatically when the last viewer leaves.
- **Automatic LAN fast-path:** `zuko host` binds `0.0.0.0:7654` alongside OpenTunnel and advertises both `lan_url` and `remote_url` via `/api/info` (with CORS `GET /api/ping`). The CLI probes `lan_url` automatically and switches to direct LAN when reachable; the Web PWA offers a one-tap **LAN / Remote** switcher that hands off your paired token seamlessly without re-pairing.

## License

Apache-2.0 — see [`LICENSE`](LICENSE).
