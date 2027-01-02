# Live desktop sharing

The Web PWA includes an on-demand **Desktop** tab. Each attached desktop channel gets its own `DesktopSession` and capture child process — there is no shared multi-viewer refcount. Capture is idle until `DTAG_ATTACH (0x30)` arrives on a desktop channel, and the session and capture child are torn down when that channel closes or the browser leaves the Desktop tab.

![Zuko on-demand desktop streaming pipeline](diagrams/desktop-streaming.svg)

## Backends (`--desktop-backend`)

`auto` (default) probes in order: `gamescope` → `portal` → `x11` → `test`. `steam` is accepted as an alias for `gamescope`. When the chosen backend cannot be spawned, or its capture child exits mid-session, the session falls back to `test-pattern (fallback)`, emits `DTAG_STATUS (0x22)` with code `1` and message `capture backend ended; using test pattern`, and re-emits `DTAG_INFO` with the new backend name.

| Backend | Target environment | Detection | Capture | Input injection |
|---|---|---|---|---|
| `gamescope` | SteamOS / Bazzite Game Mode | `pgrep -x gamescope-wl` or `pgrep -x gamescope`, plus `ffmpeg` and a top-level X window | `xwininfo -root -tree` on `:0`/`:1`/`:2` to pick the largest top-level window, then `ffmpeg -f x11grab -window_id <id>` scaled to aspect-fit | `ydotool` for move/button/key; `xdotool` for scroll |
| `portal` | Wayland desktops with `xdg-desktop-portal` ScreenCast | `busctl --user introspect` exposes `org.freedesktop.portal.ScreenCast` + `python3 -c "import gi"` | Tiny Python Gio bootstrap creates a ScreenCast session, selects a monitor, `OpenPipeWireRemote`, then `execvp`s `gst-launch-1.0 pipewiresrc fd=… path=… ! videoconvert ! videoscale ! video/x-raw,format=RGBA,width=…,height=… ! fdsink fd=1` | `ydotool` for move/button/key; `xdotool` for scroll |
| `x11` | X11 / XWayland sessions | `xwininfo` finds a usable root on `$DISPLAY`, `:0`, `:1`, or `:2`, plus `ffmpeg` | `ffmpeg -f x11grab` on the root window, scaled to aspect-fit | `xdotool` with the captured `DISPLAY` |
| `test` | Headless / CI / fallback | always available | Pure-Blood animated synthetic pattern (`test-pattern`), zero external tools | No-op |

### Gamescope safety note

The `gamescope` backend deliberately does **not** capture Gamescope's internal PipeWire source (`pipewiresrc target-object=gamescope`). In Gamescope 3.17.x, its internal PipeWire source (`src/pipewire.cpp`) has `pipewire_buffer` teardown/double-destroy assertions (`destroy_buffer` → `Assertion 'false' failed`) that can abort the compositor when clients disconnect or renegotiate. Capturing the largest top-level XWayland window with `x11grab` never attaches to Gamescope's PipeWire source; it was verified across repeated browser attach/detach cycles with zero Gamescope PipeWire churn and an unchanged Gamescope PID. The E2E suite asserts the Gamescope PID is unchanged and leaves no `ffmpeg`/`gst-launch` capture processes behind.

### Portal (XDG ScreenCast) note

`portal` runs a short Python Gio D-Bus bootstrap via `python3 -u -c` (about 116 lines). It calls `CreateSession`, `SelectSources` (monitor `types=1`, `multiple=false`, `cursor_mode=2`, `persist_mode=2`, optional `restore_token`), and `Start`, saves the returned restore token to `~/.config/zuko/portal_restore_token` (honoring `ZUKO_CONFIG_DIR`/`XDG_CONFIG_HOME`) to skip re-prompting when the portal supports it, and calls `OpenPipeWireRemote` to obtain the portal's own PipeWire fd. The Python process then `execvp`s `gst-launch-1.0` so no Python process lingers. The first run may show a screen-picker dialog. On Wayland compositors, the X11/XWayland root is typically black — use `portal` there.

### Dimensions, FPS, and container wrapping

- `DTAG_ATTACH` carries requested `max_w`/`max_h` (clamped to `16..1920`, fallback `640×360`) and `fps`. The browser requests `1280×720` at 20 fps (or `960×540` on narrow screens). Host `--desktop-fps` defaults to 20 and is used when the attach fps is 0 or >30; the session clamps effective fps to `1..60` (0 → 20).
- Captured content is aspect-fit into the requested maximum size with even dimensions, minimum 16 px, using the real root/window geometry queried first (never a top-left crop).
- When `/run/.containerenv` exists (e.g., Bazzite / Distrobox / Flatpak), external probe and capture/input commands are wrapped as `host-spawn -no-pty <program> …`. `zuko doctor` reports container detection and whether `host-spawn`, `gst-launch-1.0`, `ffmpeg`, `gdbus`, `ydotool`, and `xdotool` are on `PATH`.
- Input: coordinates scale against the real captured display/window geometry (not the downscaled tile stream). `gamescope` and `portal` probe `ydotool` once at session start and automatically fall back to `xdotool` on the captured X display when `ydotoold` isn't running; `x11` uses `xdotool` directly. Both vertical and horizontal scroll (`dx`, `dy`) and full shifted ASCII / X11 keysyms are supported. `test` ignores input. `--view-only` currently gates terminal input and RPC `send`; `--no-desktop` disables desktop auth kind and desktop streams entirely.

## Dirty-tile codec

Frames are raw RGBA at the negotiated stream size, encoded by `pkg/zuko/tiles.blood` (format adapted from `Dafenxz0/blooddesk`, MIT) into **64×64 tiles** (partial tiles at the right/bottom edge carry their actual `tw`/`th`). Non-solid tiles use raw **DEFLATE level 1** via `std.compress.deflate`; if compression is not smaller than raw, the tile is emitted raw. A frame whose pixels are identical to the previous frame emits no message at all.

Every tile payload (little-endian) begins with an 8-byte frame header:

```text
width: u16 LE
height: u16 LE
flags: u8         // bit0 = keyframe
tile_size: u8     // 64
dirty: u16 LE     // number of tile records in this payload
```

Followed by `dirty` records, each with a 14-byte header and payload:

```text
tx, ty, tw, th: u16 LE each   // tile-grid x/y, tile pixel width/height
encoding: u8                  // 0 = Solid, 1 = Raw, 2 = DeflateRaw
reserved: u8                  // 0
dlen: u32 LE
payload: dlen bytes
```

- `0 Solid`: 4-byte RGBA payload (uniform tile fill).
- `1 Raw`: `tw * th * 4` bytes RGBA.
- `2 DeflateRaw`: raw DEFLATE stream of `tw * th * 4` bytes RGBA (decoded by the browser with `DecompressionStream('deflate-raw')`).

Unchanged tiles are skipped on delta frames. The first frame of a session (and any forced keyframe) sets `flags` bit0 and includes every tile. Each encoded frame is split at whole-tile boundaries into `DTAG_TILES (0x24)` messages whose header payload is at most **190,000 bytes** (total AEAD plaintext stays under the 200,000-byte limit). Each chunk repeats the 8-byte frame header with `dirty` = number of records in that chunk.

## Desktop messages

Host → client:

| Tag | Name | Payload |
|---|---|---|
| `0x20` | `INFO` | `[0x20][width u16 BE][height u16 BE][fps u8][backend UTF-8]` |
| `0x22` | `STATUS` | `[0x22][code u8][message UTF-8]` (code `1` = fallback notice) |
| `0x24` | `TILES` | `[0x24]` followed directly by the tile payload above (LE fields) |

Client → host:

| Tag | Name | Length | Layout |
|---|---|---|---|
| `0x30` | `ATTACH` | 22 or 23 B | `0x30 \| token[16] \| max_w u16 BE \| max_h u16 BE \| fps u8 \| [flags u8]` (bit0 legacy codec flag accepted and ignored; tiles only) |
| `0x31` | `POINTER_MOVE` | 5 B | `0x31 \| nx u16 BE \| ny u16 BE` (normalized `0..65535`) |
| `0x32` | `POINTER_BTN` | 7 B | `0x32 \| nx u16 BE \| ny u16 BE \| button u8 \| pressed u8` |
| `0x33` | `POINTER_SCROLL` | 5 B | `0x33 \| dx i16 BE \| dy i16 BE` (host applies `dx` and `dy`, clamped to -5..5 clicks) |
| `0x34` | `KEY` | 6 B | `0x34 \| keysym u32 BE (X11 keysym) \| pressed u8` |
| `0x35` | `KEYFRAME` | 1 B | `0x35` — force the next frame to be a full keyframe |

Desktop messages on browser `zuko-web/1` channels are AEAD-sealed like all other post-auth frames. On a native carrier `zuko/1` desktop stream (StreamHello `0x03`), `DTAG_*` messages travel as plain stream payloads under WebRTC DTLS transport security. Pointer moves are coalesced to at most ~30 Hz (`33 ms`) before injection.

## Browser decoding & controls

- `web/tiles.js` decodes tile payloads into draw operations (`fillRect` for Solid, `putImageData`/offscreen canvas for Raw and DeflateRaw via `DecompressionStream('deflate-raw')`), drawn onto an offscreen frame canvas sized to `width×height`, then composited to `<canvas id="desktop-canvas">` with aspect-fit.
- `web/app.js` handles `0x20`, `0x22`, and `0x24`. Incoming tile messages are serialized through a `tileChain` promise queue so tile operations apply in order; reconnecting bumps a `seq` generation counter so stale queued draws are dropped. The HUD shows `W×H · fps · backend`.
- **Full-viewport canvas + zoom/pan (`web/desktop_input.js`):** the remote desktop fills 100% of the stage on both mobile and desktop browsers, with pinch-to-zoom (1×–4×) anchored at the pinch midpoint, edge auto-pan when moving the cursor while zoomed, and a one-tap zoom reset chip.
- **Desktop browser (mouse + keyboard):** direct 1:1 pointer mapping with pointer capture (no virtual cursor overlay), normalized vertical/horizontal scroll wheel, automatic canvas focus with `KeyboardEvent.code` key tracking and full input release on `blur`/`visibilitychange`, plus a compact toolbar for **Keys** (sticky `Ctrl`/`Alt`/`Shift`/`Super` and OS combos like `Alt+Tab` / `Super` / `Ctrl+Alt+Del`), **Paste**, **Zoom**, **Refresh**, **Fullscreen**, and **Hide Bars**.
- **Mobile touch (Trackpad default + 1-tap Touch toggle):**
  - **Trackpad:** slide anywhere with velocity-based acceleration, tap to left-click (with ripple feedback), double-tap & drag for left-button drag, 2-finger tap to right-click, 2-finger drag to scroll (or pan when zoomed), and 1-tap **R-Click** / **Drag Lock** / **Keyboard** (with a sticky-modifier quick-key strip).
  - **Touch:** direct tap-to-click, hold to right-click, 1-finger drag (or pan when zoomed), plus 1-tap one-shot right-click mode.
  - **Virtual Gamepad (`Pad`):** opening **Pad** sends `DTAG_GAMEPAD (0x36)` to the host, which registers a real Linux `/dev/uinput` virtual Xbox 360 controller (`Zuko Virtual Gamepad`, `045e:028e`) so Steam, Gamescope, and games detect a connected gamepad immediately — and cleanly unplugs it when **Pad** is closed or the session disconnects. Includes multitouch D-pad (with thumb slide), dual analog sticks (with L3/R3), A/B/X/Y, L1/L2/R1/R2, Select/Start, Steam/Guide, and QAM (`Guide+A`), plus automatic Web Gamepad API (`navigator.getGamepads()`) passthrough for physical Bluetooth/USB controllers. Falls back gracefully to keyboard events on hosts without writable `/dev/uinput`.
