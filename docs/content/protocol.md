---
title: "Protocol (zuko/1 & WebRTC)"
description: "Wire protocol, blood-p2p WebRTC endpoints, mutual authentication, AES-256-GCM framing, and lossless terminal resume."
---

Version `0.13+` runs entirely over `anomalyco/blood-p2p` WebRTC (DTLS-SRTP + SCTP DataChannels) with ICE/STUN, direct UDP hole-punching when possible, and blind relay fallback. WebRTC DTLS secures the DataChannel transport; on raw browser channels an additional Ed25519/X25519/AES-256-GCM application layer pins the host identity because DTLS keys are not pinned to the host key.

![Zuko pairing, mutual auth, and lossless resume flow](/diagrams/session-flow.svg)

## Host endpoints and protocols

One `zuko host` process binds two endpoints sharing the same Ed25519 host seed (`identity.key`):

| Endpoint | Mode | Seed | Protocols | Purpose |
|---|---|---|---|---|
| `ep_main` | carrier (`raw_datachannel: false`) | `host_seed` | `zuko/1` | Native multi-stream clients (terminal, RPC, desktop) |
| `ep_raw` | raw DataChannel (`raw_datachannel: true`) | `SHA256("zuko-raw-ep-v1" \|\| host_seed)` | `zuko-pair/1`, `zuko-web/1` | Pairing enrollment and browser terminal/desktop sessions |

The host's primary public key is `host_pub` (Ed25519 of `host_seed`); `host_id` is its first 16 hex characters. The raw endpoint's public key `raw_pub` is returned to clients as `EnrollResp.ext` (32 bytes) and stored by the browser as `rawPeerKeyHex`. Default signaling/relay: `wss://p2p.anoma.ly/ws`; STUN: `p2p.anoma.ly:3478`; optional TURN via `--turn` on the host or the PWA's TURN settings. The relay is blind to encrypted payloads and also carries relayed DataChannel traffic when direct connectivity fails. The PWA badge shows `Direct · P2P` when the connection path is direct, or `Relayed` when using the relay fallback.

Connections on `ep_main` use `secret_key = device_seed`, so the host observes `conn.remote_key` as the client's Ed25519 device public key and accepts the offer only if `is_device_authorized()` matches an entry in `devices` (otherwise `CloseReason.PolicyDenied`). Native connections open multiple SCTP streams on one P2P connection; the first message on each stream is a 2-byte StreamHello `[0x5A, kind]`:

| StreamHello kind | Name | Framing on stream |
|---|---|---|
| `0x01` | Terminal | `wire.blood` frames `[type u8][len u16 BE][payload]` |
| `0x02` | RPC | One request + one reply, then stream close |
| `0x03` | Desktop | Plain `DTAG_*` desktop messages (see [desktop.md](./desktop.md)) |

On raw `ep_raw` channels there is no StreamHello: the role is determined by the `ClientAuth` kind byte, and all streams use stream 0.

## Pairing (`zuko-pair/1`)

1. `zuko host` / `zuko share` generates a 16-byte token, encodes it as 22 canonical base64url characters (trailing bits zero), and registers it in an 8-slot `TokenTable` with a 300-second TTL and single-use semantics. The token is published on `ep_raw` via `me_pair_publish_start` (retried until accepted). The pair link is `<PWA_BASE>#<token>` (default base `https://zuko.adonm.dev/app/`).
2. `ep_raw` accepts `zuko-pair/1` offers only while the token table has at least one active token and the host is not locked out. The joiner looks up the token's lookup key on the relay, then dials `PairFound.peer_key` with protocol `zuko-pair/1` and raw DataChannel first (the native client falls back to a carrier-mode dial if raw fails).
3. The joiner sends a `p2p_pair` token enrollment request (`EnrollReq`: device Ed25519 pubkey, role, name, platform; wrapped in the `opencode-pair-token/1` token-pair handshake). On success the host appends the device pubkey hex to `devices` (`pub_hex\tname\tadded_unix_secs`), and replies with `EnrollResp`:
   - `server_pub` = primary `host_pub`, signed with `host_seed` through the token-pair transcript
   - `device_id` = enrolled device pubkey hex
   - `assigned_name` = sanitized device name, `server_name` = host label
   - `relay_urls` = `[relay]` (empty when `--local`)
   - `ext` = 32-byte `raw_pub` of `ep_raw`
4. A failed pair frame increments the host's failed-auth gate and aborts the connection; the token is consumed only on successful enrollment.

Native clients save `hosts` entries as `name\thost_pub_hex\trelay_url\tlast_used_secs`. Browsers save `hostPubHex`, `rawPeerKeyHex`, `relayUrl`, and a persisted random 16-byte `resumeTokenHex` in `localStorage`.

## Mutual authentication (`zuko-web/1`)

Browser terminal (kind `0x01`) and desktop (kind `0x03`) sessions dial `ep_raw` with protocol `zuko-web/1` on stream 0. Before any application frame, the client must send `ClientAuth`; the host verifies it, checks the device key, and replies `ServerAuthOk`. All subsequent frames are AEAD-sealed. Failed or unauthorized auth gets `AuthFail` (`0xA3 || UTF-8 reason`) and a short 200 ms drain before close. Pre-auth connections must complete within 15 s.

### `ClientAuth` (163 bytes)

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | `0xA1` |
| 1 | 1 | `0x01` (auth version) |
| 2 | 1 | channel kind: `0x01` terminal, `0x03` desktop |
| 3 | 32 | `device_pub` (Ed25519 public key of `device_seed`) |
| 35 | 32 | `c_nonce` (random) |
| 67 | 32 | `c_eph_pub` (ephemeral X25519 public key) |
| 99 | 64 | Ed25519 signature by `device_seed` |

Signature domain: `"zuko-auth-c1" || host_pub[32] || device_pub[32] || c_nonce[32] || c_eph_pub[32] || kind[1]`.

### `ServerAuthOk` (129 bytes) and `AuthFail`

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | `0xA2` |
| 1 | 32 | `h_nonce` (random) |
| 33 | 32 | `h_eph_pub` (ephemeral X25519 public key) |
| 65 | 64 | Ed25519 signature by `host_seed` |

Signature domain: `"zuko-auth-s1" || host_pub[32] || device_pub[32] || h_nonce[32] || h_eph_pub[32] || c_nonce[32] || c_eph_pub[32] || kind[1]`.

`AuthFail` is a single byte `0xA3` followed by a UTF-8 reason string. The host rejects desktop kind when `--no-desktop` is set, and rejects any device not present in `devices`.

### Session keys and AEAD frames

Both sides compute `dh = X25519(eph_sk, peer_eph_pub)`, then:

```text
prk  = HKDF-SHA256(salt = "zuko-session-v1", ikm = dh)
info = "key" || host_pub || device_pub || h_nonce || c_nonce || kind
key  = HKDF-SHA256-Expand(prk, info, 32)
```

Each frame on the channel is:

```text
counter: u64 BE
ciphertext || GCM tag (16 B)
```

AES-256-GCM with empty AAD, key `key`, and nonce `[0x5A, 0x4B, 0x55, dir] || u64be(counter)`, where `dir = 0x00` for host→client and `0x01` for client→host. Counters start at 0 on each side and strictly increment by 1 per frame; out-of-order, duplicate, or replayed counters are rejected. Maximum plaintext per frame is `200000` bytes (maximum wire frame `200024` bytes).

After successful auth on `zuko-web/1` stream 0 there is **no** StreamHello: the client immediately sends a terminal `RESUME` frame or desktop `ATTACH` message, AEAD-sealed.

Host-side failed-auth gate: every failed pair attempt, invalid `ClientAuth`, unauthorized device, or wrong kind increments a counter. On the 8th failure the host sets a 30-second lockout during which all new `ep_main`/`ep_raw` offers are rejected (`Transient`/`PolicyDenied`) and resets the counter. Any successful pair or auth resets the counter.

## Terminal frame protocol

Terminal frames use a 3-byte big-endian header: `[tag: u8][len: u16 BE][payload: len bytes]`, max payload `65535` bytes. Host output is chunked at `30000` payload bytes per frame (host queue cap 512 frames per channel).

| Tag | Name | Direction | Payload |
|---|---|---|---|
| `0x00` | `DATA` | Both | Raw PTY bytes / input keystrokes |
| `0x01` | `RESIZE` | Client → Host | `cols u16, rows u16, pixel_w u16, pixel_h u16` (8 B, BE) |
| `0x04` / `0x05` | `PING` / `PONG` | Both | Empty or `nonce u64 BE` (0 or 8 B) |
| `0x09` | `ERROR` | Host → Client | `code u8` + UTF-8 message (host uses `0x02` for protocol/spawn errors, `0x00` for session exit) |
| `0x0E` | `RESUME` | Client → Host | 33 B: `token[16]`, `last_offset u64 BE`, `cols/rows/pixel_w/pixel_h u16 BE` (8 B), `passive u8` |
| `0x0F` | `RESUMED` | Host → Client | 26 B: `token[16]`, `base_offset u64 BE`, `mode u8` (`0x00` DELTA / `0x01` REHYDRATE), `is_owner u8` |
| `0x10` | `TAKEOVER` | Client → Host | 8 B: `cols/rows/pixel_w/pixel_h u16 BE` |
| `0x11` | `OWNERSHIP` | Host → Client | 1 B: `is_owner u8` |
| `0x12` | `DATA_CHUNK` | Host → Client | `offset u64 BE` + chunk bytes |

### Lossless resume & ownership

- Native session token = `SHA256("zuko-resume-v1" || device_seed || host_pub_hex)[0..16]`; the browser uses its persisted random 16-byte `resumeTokenHex` per host.
- If `last_offset > 0`, is within the host's `stream_offset`, and the gap fits in the **512 KiB rolling ring**, the host replies `RESUMED` with `mode = DELTA`, `base_offset = last_offset`, and streams the missed bytes as `DATA_CHUNK(offset, bytes)`.
- Otherwise (fresh client, gap outside the ring, or rehydrate request) the host replies `RESUMED(mode = REHYDRATE, base_offset = current stream_offset)` and emits a VT snapshot: `ESC[0m ESC[2J ESC[H` followed by `pkg/vt` `format_vt` output with up to 500 scrollback rows, sent as `DATA` frames.
- If no session exists for the token, the host spawns a new PTY (`TERM=xterm-256color`, `COLORTERM=truecolor`, `ZUKO_SESSION=1`) owned by the requester and replies `RESUMED(DELTA, base_offset=0, is_owner=1)`.
- **Ownership:** when a session already has a different owner, a `RESUME` with `passive = false` (or an explicit `TAKEOVER`) becomes the new owner, sends `OWNERSHIP(false)` to the previous owner, resizes to the new geometry, and sends a redraw nudge. A `RESUME` with `passive = true` joins read-only (`is_owner = 0`). Only the owner's `DATA` and `RESIZE` frames take effect; a non-owner's `DATA` elicits `OWNERSHIP(false)`. When the owner channel closes, the next remaining viewer is promoted with `OWNERSHIP(true)`.
- When the last viewer leaves, the session becomes detached and is kept for `600` seconds, continuing to record output into the mirror, before the host kills it.

## RPC streams

RPC streams open with StreamHello `[0x5A, 0x02]`, send one request, receive one reply, and close. Requests carry the client's 16-byte session token; the host auto-spawns a detached `120×30` session for that token if none exists.

| Tag | Name | Layout |
|---|---|---|
| `0x60` | `CAPTURE` | 25 B: `0x60 \| token[16] \| lines u64 BE` |
| `0xE0` | `CAPTURE` reply | `0xE0 \| len u32 BE \| UTF-8 plain text` |
| `0x61` | `SEND` | `0x61 \| token[16] \| enter u8 \| raw u8 \| len u32 BE \| UTF-8 text` |
| `0xE1` | `SEND` reply | `0xE1 \| ok u8 \| len u32 BE \| UTF-8 message` |
| `0x62` | `INFO` | `0x62` (no payload) |
| `0xE2` | `INFO` reply | `0xE2 \| u32 BE len + host_id \| u32 BE len + name \| u32 BE len + version` |

`CAPTURE` reads the host's `pkg/vt` plain text + up to `lines` scrollback rows (after an 80 ms output settle when no viewers are attached). `SEND` sanitizes text unless `raw`, appends `\r` when `enter` is set, and waits 250 ms (60 ms without Enter) to settle the mirror. A view-only host rejects `SEND` with `ok = 0` and message `host is view-only`.

## Paste sanitizer

Both the PWA paste handler and `zuko send` (without `--raw`) strip `ESC`, C0 controls `0x00–0x1F` except `\t`, `\n`, `\r`, `DEL (0x7F)`, C1 controls `0x80–0x9F`, and Unicode BiDi controls `U+061C`, `U+200E`, `U+200F`, `U+202A–U+202E`, `U+2066–U+2069`.

## LAN static HTTP endpoints

The `--port` server exposes only `GET /api/ping` (`text/plain` `ok`), `GET /api/info` (`{"host_id":"…","version":"0.13.1","transport":"blood-p2p"}`), and whitelisted static PWA files from `--web-dir`. Pairing and sessions never run over HTTP.
