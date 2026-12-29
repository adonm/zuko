# Live desktop sharing

The Web PWA includes an on-demand **Desktop** tab backed by `/ws/desktop`. Capture is completely idle until a client attaches, and tears down automatically when the last desktop viewer leaves.

![Zuko on-demand desktop streaming pipeline](diagrams/desktop-streaming.svg)

## Backends (`--desktop-backend`)

`auto` probes backends in order: `gamescope` → `portal` → `x11` → `test`.

| Backend | Target environment | Capture | Input injection |
|---|---|---|---|
| `gamescope` | SteamOS / Bazzite Game Mode | PipeWire (`gamescope` node) via GStreamer | `/dev/uinput` virtual pointer/keyboard + `libei` (`gamescope-0-ei`) |
| `portal` | Universal Wayland (GNOME, KDE, Hyprland, Sway) | `xdg-desktop-portal` `ScreenCast` + PipeWire (persists `restore_token`) | `xdg-desktop-portal` `RemoteDesktop.Notify*` |
| `x11` | X11 / Xwayland | `ffmpeg -f x11grab` | `libXtst` (`XTestFake*`) |
| `test` | Headless / CI / fallback | Pure-Blood animated canvas via `pkg/image` (`640×360` JPEG) | Virtual cursor feedback on canvas |

## Codec negotiation

When a viewer sends `DTAG_ATTACH (0x30)`, it advertises maximum dimensions, target FPS, and whether the browser supports `WebCodecs` (`VideoDecoder` requires a secure context):

- **HTTPS / OpenTunnel:** Negotiates **VA-API H.264** (`DTAG_FRAME_H264`, `0x23`), preserving Access Unit ordering and supporting on-demand IDR keyframes (`DTAG_KEYFRAME`, `0x35`).
- **Direct LAN HTTP / fallback:** Streams **JPEG frames** (`DTAG_FRAME_JPEG`, `0x21`) and collapses any send backlog to the freshest frame for minimal latency.

## Mobile controls

- **Trackpad mode:** Relative cursor movement, tap-to-click, right-click, two-finger scroll, and quick desktop keys (`Esc`, `Tab`, `Super`).
- **Direct touch mode:** Absolute normalized pointer mapping (`0..65535`).
- **Steam gamepad mode:** On-screen D-pad, A/B/X/Y, Guide, and Quick Access buttons tailored for Gamescope / Big Picture.