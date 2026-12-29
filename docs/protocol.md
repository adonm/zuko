# Protocol (`zuko/3`)

All traffic travels over HTTP/1.1 + WebSocket (either over OpenTunnel's end-to-end TLS 1.3 bridge or direct LAN HTTP).

![Zuko pairing, ticket auth, and lossless resume flow](diagrams/session-flow.svg)

## HTTP JSON endpoints

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /api/ping` | None | Lightweight reachability check (`200 ok`) for LAN fast-path probing |
| `GET /api/info` | None | Returns `host_id`, `label`, `version`, `protocol` (`zuko/3`), `desktop`, `lan_url`, `remote_url` |
| `POST /api/pair` | OTP code | Exchanges `{ code, token_hex, label }` for persistent client authorization |
| `POST /api/ticket` | Client token | Mints a single-use, 30 s WebSocket ticket bound to `purpose` (`"terminal"` or `"desktop"`) |
| `POST /api/capture` | Client token | Returns plain text snapshot `{ text, stream_offset }` from the host `pkg/vt` mirror |
| `POST /api/send` | Client token | Injects `{ text, sanitize }` into the active PTY |
| `GET /ws?ticket=...` | WS ticket (`terminal`) | Binary `zuko/3` terminal session |
| `GET /ws/desktop?ticket=...` | WS ticket (`desktop`) | Binary desktop video + input stream |

## Terminal channel (`/ws`)

Every binary frame uses a 3-byte big-endian header: `[tag: u8][len: u16 BE][payload: len bytes]` (max payload `65535` bytes). Control frames jump bounded 2 MiB output queues so keystrokes, resizes, and pings stay responsive under flood output.

| Tag | Name | Direction | Payload |
|---|---|---|---|
| `0x00` | `DATA` | Client → Host (or Host → Client) | Raw PTY bytes |
| `0x01` | `RESIZE` | Client → Host | `cols: u16`, `rows: u16`, `pixel_w: u16`, `pixel_h: u16` |
| `0x04` / `0x05` | `PING` / `PONG` | Both | Optional `nonce: u64` |
| `0x09` | `ERROR` | Host → Client | `code: u8` (`0x01` auth, `0x02` protocol) + UTF-8 message |
| `0x0E` | `RESUME` | Client → Host | `token[16]`, `last_offset: u64`, `cols/rows/px_w/px_h: u16`, `passive: u8` |
| `0x0F` | `RESUMED` | Host → Client | `token[16]`, `base_offset: u64`, `mode: u8` (`0x00` DELTA / `0x01` REHYDRATE), `is_owner: u8` |
| `0x10` | `TAKEOVER` | Client → Host | `cols/rows/px_w/px_h: u16` — claims write + resize ownership |
| `0x11` | `OWNERSHIP` | Host → Client | `is_owner: u8` — notifies viewers of ownership change |
| `0x12` | `DATA_CHUNK` | Host → Client | `offset: u64` + PTY bytes for exact resume tracking |

### Lossless resume & ownership

- If `last_offset` still lies inside the host's **512 KiB rolling ring**, the host replies `RESUMED(DELTA)` and streams the exact missed bytes.
- If the client is fresh (`last_offset == 0`) or fell behind the ring, the host replies `RESUMED(REHYDRATE)` and emits a serialized screen + scrollback snapshot (up to 500 rows) from its `pkg/vt` mirror.
- When `passive == 1` and another viewer owns the PTY, the reconnecting viewer joins read-only (`is_owner == 0`) without resizing the PTY until it explicitly sends `TAKEOVER`.

## Desktop channel (`/ws/desktop`)

One WebSocket binary message carries one desktop frame:

| Tag | Name | Direction | Purpose |
|---|---|---|---|
| `0x20` | `INFO` | Host → Client | Stream geometry, codec, and backend metadata |
| `0x21` | `FRAME_JPEG` | Host → Client | Complete JPEG frame (`width`, `height`, bytes) |
| `0x22` | `STATUS` | Host → Client | Informational or error status message |
| `0x23` | `FRAME_H264` | Host → Client | H.264 Annex-B Access Unit (keyframe or delta) |
| `0x30` | `ATTACH` | Client → Host | `token[16]`, `max_w`, `max_h`, `fps`, `want_h264` |
| `0x31`–`0x34` | `POINTER_MOVE` / `BTN` / `SCROLL` / `KEY` | Client → Host | Normalized coordinates (`0..65535`), scroll deltas, X11 keysyms |
| `0x35` | `KEYFRAME` | Client → Host | Requests an immediate H.264 IDR frame |