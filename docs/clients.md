# Web PWA & CLI

## Mobile-first Web PWA

Every `zuko host` serves an installable Progressive Web App directly from `web/`. Add it to your phone or desktop home screen for a full-screen terminal and desktop viewer.

- **Pure-Blood `wasm32` VT engine:** `pkg/web_vt` compiles Blood's `pkg/vt` terminal emulator to `web/zuko_vt.wasm` (zero host imports, zero `unsafe`) and renders onto `<canvas>`.
- **Touch ergonomics:** Soft modifier keys (`Esc`, `Tab`, sticky `Ctrl` / `Alt`, arrows, `Ctrl+C`), pinch/font sizing, and visual-viewport keyboard adaptation (`interactive-widget=resizes-content`).
- **Multi-viewer safety:** Passive reconnects join read-only when another viewer owns the PTY. Tap **Take Over** in the top bar to claim resize and input ownership.
- **LAN / Remote toggle:** One-tap handoff between `https://zuko.<id>.opentunnel.xyz` and `http://<lan-ip>:7654` preserving mode (`term` or `desktop`) without re-pairing.
- **Desktop tab:** Switch between **Term** and **Desktop** on the same host connection. See [Live desktop sharing](desktop.md).

## Native CLI

The `zuko` binary acts as both host daemon and zero-FFI raw-TTY client (`std.sys.Tty` + `std.sys.Poll`).

| Command | Action |
|---|---|
| `zuko` | Interactive fuzzy host picker (on a TTY) or plain list of saved hosts |
| `zuko <name>` / `zuko connect <name>` | Connect to a saved host in raw TTY mode |
| `zuko <pair-url>` / `zuko claim <url\|code> [opts]` | Claim a pairing code (`--as <name>`, `--url <url>`, `--label <label>`, `--no-connect`) |
| `zuko share [opts]` | Mint one-time pairing code, URL, and terminal QR (`--count N`, `--timeout S`, `--url URL`) |
| `zuko capture <name> [--lines N]` | Print plain text snapshot from the host's `pkg/vt` mirror (script-friendly) |
| `zuko send <name> [--enter] [--raw] <text...>` | Send text into the active remote PTY (sanitized by default; `--raw` bypasses filter) |
| `zuko ls [--saved-only]` | List saved hosts and authorized clients |
| `zuko rm <name>` | Remove a saved host and/or revoke an authorized client |
| `zuko reset --yes` | Rotate host key and wipe authorized clients & pending shares |
| `zuko --version` | Print version (`zuko 0.2.0`) |

### Scripting examples

```sh
# Inspect the last 40 lines of a remote build without attaching
zuko capture home --lines 40

# Run a command in the active remote shell (sanitized, appends Enter)
zuko send home --enter "git status -sb"
```