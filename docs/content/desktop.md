---
title: "Live desktop sharing"
description: "On-demand remote desktop streaming over WebRTC with Gamescope, KMS/DRM, Wayland portal, X11, audio, and virtual gamepad support."
---

The Web PWA includes an on-demand **Desktop** tab. Each attached desktop channel gets its own `DesktopSession` and capture pipeline — capture stays completely idle until `DTAG_ATTACH (0x30)` arrives, and every capture/audio child and virtual `/dev/uinput` device is torn down immediately on detach or disconnect.

![Zuko on-demand desktop streaming pipeline](/diagrams/desktop-streaming.svg)

## Backends (`--desktop-backend`)

`auto` (default) probes in order: `kms` (only when DRM/KMS framebuffer capture is permitted) → `gamescope` → `portal` (Wayland) → `x11` → `test`. `drm` is an alias for `kms`, `steam` for `gamescope`, and `wayland` for `portal`.

| Backend | Target environment | Capture | Hardware Video / Media | Input injection |
|---|---|---|---|---|
| `kms` | Any Linux compositor (Gamescope, Wayland, X11, fullscreen Vulkan/DXVK games) when `kmsgrab` is permitted | Zero-copy DRM/KMS framebuffer (`ffmpeg -f kmsgrab`) | `hwmap=derive_device=vaapi,scale_vaapi` → `h264_vaapi` (zero CPU readback) | Persistent `/dev/uinput` → `ydotool`/`xdotool` |
| `gamescope` | SteamOS / Bazzite Game Mode | Largest top-level XWayland window (`ffmpeg -f x11grab -window_id`), never Gamescope PipeWire | GPU `hwupload,scale_vaapi` → `h264_vaapi` / NVENC / QSV / AMF / x264 + PipeWire Opus audio (or WebRTC SRTP if `webrtcbin`+`nice` installed) | Persistent `/dev/uinput` → `ydotool`/`xdotool` |
| `portal` | Wayland desktops (KDE Plasma, GNOME, Hyprland, Sway, Cosmic, wlroots) | XDG Desktop Portal (`RemoteDesktop` + `ScreenCast`, fallback `ScreenCast`-only) → PipeWire DMA-BUF | Optional GStreamer `webrtcbin` SRTP (video + Opus) → zero-copy `vapostproc ! vah264enc` / NVENC / VAAPI / V4L2 / x264 → dirty tiles | Persistent `/dev/uinput` → Portal `RemoteDesktop` D-Bus (zero forks, works without `/dev/uinput`) → `ydotool` |
| `x11` | X11 / XWayland sessions | `ffmpeg -f x11grab` root window (aspect-fit) | GPU `h264_vaapi` / NVENC / QSV / AMF / VideoToolbox / x264 + Opus audio (or WebRTC SRTP) | Persistent `/dev/uinput` → `xdotool` |
| `test` | Headless / CI / fallback | Pure-Blood animated synthetic pattern (`test-pattern`) | Lossless dirty tiles | No-op |

### 3-tier streaming & fallback ladder

1. **Native WebRTC SRTP MediaTrack (auto-negotiated when host has GStreamer `webrtcbin` + `nicesrc` + `dtlssrtpenc`):** Streams hardware-encoded H.264 + PipeWire/PulseAudio Opus over unreliable RTP/SRTP directly into `<video playoutDelayHint="0">`, signaled over the already-authenticated encrypted `blood-p2p` DataChannel (`DTAG_RTC_SIGNAL 0x27 / 0x37`).
2. **Hardware H.264 + Opus Audio over `blood-p2p` (WebCodecs — works out of the box on stock Bazzite, Wayland, Gamescope, X11, KMS, macOS):** Streams zero-B-frame CBR H.264 (`DTAG_VIDEO 0x25`) + low-latency 20ms 48kHz stereo Opus (`DTAG_AUDIO 0x26`) with strict low-latency host queue bounds (<= 6 video packets, <= 4 audio packets, IDR recovery on congestion) and 1 ms reactor cadence. Decoded on the browser GPU via WebCodecs `VideoDecoder` (zero-copy `VideoFrame` draw) and `AudioDecoder` + `AudioWorklet` stereo ring buffer.
3. **Lossless Dirty Tiles (`DTAG_TILES 0x24`):** 64×64 RGBA tile diff + `deflate-raw`, automatically used on browsers without WebCodecs, hosts without an H.264 encoder, `test` backend, or when the user chooses **Tiles (Lossless)** in Stream Quality.

### Gamescope & Wayland safety notes

- **Gamescope:** Deliberately avoids Gamescope's internal PipeWire source (`target-object=gamescope`), which has teardown assertions in Gamescope 3.17.x. Uses either `kms` (zero-copy DRM when permitted) or XWayland `x11grab` with GPU VA-API CSC + downscale (`hwupload,scale_vaapi=format=nv12`).
- **Wayland (`portal`):** Attempts combined `org.freedesktop.portal.RemoteDesktop` + `ScreenCast` first (saving separate restore tokens in `~/.config/zuko/portal_restore_token_rd` and `portal_restore_token`) so GNOME and KDE Plasma support native Wayland pointer/keyboard input even without writable `/dev/uinput`. On wlroots compositors (Sway, Hyprland) without `RemoteDesktop`, it falls back transparently to `ScreenCast` + `/dev/uinput`.

## Input architecture

- **Zero-fork Linux `/dev/uinput` (`pkg/zuko/uinput_linux.c`, `uinput.blood`):** On Linux hosts with writable `/dev/uinput`, `zuko` opens persistent in-process virtual devices for **Absolute Pointer** (`Zuko Virtual Pointer`), **Relative Mouse + Scroll** (`Zuko Virtual Mouse`, for 3D/FPS Pointer Lock and wheel), **Keyboard** (`Zuko Virtual Keyboard`), and on-demand **Xbox 360 Gamepad** (`Zuko Virtual Gamepad`, `045e:028e`). Pointer moves coalesce to ~120 Hz (`8 ms`) with zero subprocess forks, and every virtual device is destroyed cleanly on disconnect.
- **Fallbacks:** Wayland XDG `RemoteDesktop` D-Bus stdin pipe → `ydotool` → `xdotool`. Non-Linux hosts compile clean no-op stubs.

## Desktop wire protocol

Host → client:

| Tag | Name | Payload |
|---|---|---|
| `0x20` | `INFO` | `[0x20][width u16 BE][height u16 BE][fps u8][backend UTF-8]` |
| `0x22` | `STATUS` | `[0x22][code u8][message UTF-8]` (structured status notices & fallback alerts) |
| `0x24` | `TILES` | `[0x24]` followed by 8-byte tile header + dirty tile records (LE) |
| `0x25` | `VIDEO` | `[0x25][flags u8][seq u16 BE][pts_ms u32 BE][Annex-B H.264 chunk]` (bit0=keyframe, bit1=more fragments) |
| `0x26` | `AUDIO` | `[0x26][seq u16 BE][pts_ms u32 BE][raw 20ms 48kHz stereo Opus packet]` |
| `0x27` | `RTC_SIGNAL` | `[0x27][UTF-8 JSON offer / ICE candidate]` |

Client → host:

| Tag | Name | Length | Layout |
|---|---|---|---|
| `0x30` | `ATTACH` | 22, 23, or 25 B | `0x30 \| token[16] \| max_w u16 BE \| max_h u16 BE \| fps u8 (1..60) \| [flags u8] \| [bitrate_kbps u16 BE]` (`flags`: bit0=H.264, bit1=Audio, bit2=WebRTC). Re-sending mid-session dynamically reconfigures resolution, FPS, bitrate, codec, and audio. |
| `0x31` | `POINTER_MOVE` | 5 B | `0x31 \| nx u16 BE \| ny u16 BE` (normalized `0..65535`) |
| `0x32` | `POINTER_BTN` | 7 B | `0x32 \| nx u16 BE \| ny u16 BE \| button u8 \| pressed u8` |
| `0x33` | `POINTER_SCROLL` | 5 B | `0x33 \| dx i16 BE \| dy i16 BE` (clamped to -5..5 clicks) |
| `0x34` | `KEY` | 6 B | `0x34 \| keysym u32 BE (X11 keysym) \| pressed u8` |
| `0x35` | `KEYFRAME` | 1 B | `0x35` — request immediate IDR / full keyframe |
| `0x36` | `GAMEPAD` | 14 B | `0x36 \| active u8 \| buttons u16 BE \| lx,ly,rx,ry i16 BE \| lt,rt u8` |
| `0x37` | `RTC_SIGNAL_IN` | var | `0x37 \| UTF-8 JSON SDP answer / ICE candidate` |
| `0x38` | `POINTER_REL` | 5 B | `0x38 \| dx i16 BE \| dy i16 BE` (relative mouse delta for Pointer Lock / 3D games) |

## Browser controls & UX

- **Media (`web/media_player.js`):** GPU WebCodecs `VideoDecoder` + Opus `AudioDecoder`/`AudioWorklet` + optional WebRTC `<video>` receiver, with live FPS & bitrate HUD and persistent **Stream Quality** controls (Resolution `Auto`/`720p`/`1080p`, FPS `Auto`/`60`/`30`/`20`, Bitrate `Auto`/`4`/`8`/`15`/`25 Mbps`, Codec `Auto (H.264)` / `Tiles (Lossless)`), plus one-tap **Sound** mute/unmute.
- **Desktop browser:** Direct 1:1 pointer mapping, **Lock Mouse (FPS)** (`Ctrl+Alt+L` / Pointer Lock API) sending raw relative deltas (`0x38`), wheel scroll, sticky modifiers/OS shortcuts, Paste, Zoom, Refresh, Fullscreen, and Zen mode.
- **Mobile touch:** Trackpad (default, velocity-accelerated, tap/double-tap-drag/2-finger-right-click/2-finger-scroll) + 1-tap Touch mode, pinch zoom (1×–4×) with edge auto-pan, and mobile keyboard quick-key strip.
- **Virtual Gamepad (`Pad`):** Available on every desktop backend. Multitouch D-pad (with thumb slide), dual analog sticks + L3/R3, A/B/X/Y, L1/L2/R1/R2, Select/Start, Steam (`BTN_MODE`), QAM (`Guide+A`), live status badge, and automatic physical `navigator.getGamepads()` passthrough.