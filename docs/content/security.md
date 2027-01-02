---
title: "Security"
description: "Transport encryption, host identity pinning, device authorization, input safeguards, and live revocation."
---

:::warning[Pre-alpha notice]
Blood's standard library and `pkg/crypto` are unaudited, `crypto.awslc` links static AWS-LC/Argon2 archives via FFI (`allow_ffi: true`), `anomalyco/blood-p2p` is a pre-alpha WebRTC/ICE/DTLS/SCTP stack, and `pkg/pty` uses FFI. Do not rely on them for high-risk production deployments without independent review.
:::

## Transport and relay model

- **WebRTC data channels:** All sessions run over `blood-p2p` WebRTC (DTLS-SRTP for transport, SCTP DataChannels for streams). ICE/STUN tries direct UDP first; fallback uses relayed DataChannel traffic through `wss://p2p.anoma.ly/ws` (configurable with `--relay` / `--url`; optional TURN via `--turn`). The relay is blind: it forwards opaque SDP/signaling and encrypted payloads and cannot read terminal or desktop content.
- **Host identity pinning:** Native clients pin the host's Ed25519 `host_pub` (from pairing) and dial the carrier endpoint with their own `device_seed`, so the host sees `conn.remote_key` as the device key. Browser raw channels are protected by an additional application-layer handshake (below) that binds `host_pub` and `device_pub` inside Ed25519 signatures, because WebRTC DTLS keys are not pinned to the host identity.
- **LAN HTTP is static-only:** `zuko host --port` serves the PWA files and two unauthenticated read-only endpoints (`/api/ping`, `/api/info` with `host_id`, version, transport). There is no HTTP session, pairing, or control API. Treat the LAN server as a static file host; use HTTPS (the production PWA at `https://zuko.adonm.dev/app/`) for browser `crypto.subtle`.

## Pairing and device authorization

- **Single-use pairing tokens:** `zuko host` / `zuko share` mint 16-byte random tokens encoded as 22 canonical base64url characters, stored only in memory in the host's 8-slot `TokenTable` with a 300-second TTL and consumed on successful enrollment. They are never written to disk.
- **Device enrollment:** A successful `zuko-pair/1` enrollment appends the device's Ed25519 public key to `~/.config/zuko/devices` (`pub_hex\tname\tadded_secs`). Native offers on `ep_main` must come from an authorized device key or are rejected with `PolicyDenied`; browser sessions must present an enrolled `device_pub` in `ClientAuth`.
- **Mutual auth on raw channels:** The client signs `"zuko-auth-c1" || host_pub || device_pub || c_nonce || c_eph_pub || kind` (163-byte `ClientAuth`); the host verifies, checks the device allowlist and channel kind, and replies with a 129-byte `ServerAuthOk` signed by `host_seed` over `"zuko-auth-s1" || host_pub || device_pub || h_nonce || h_eph_pub || c_nonce || c_eph_pub || kind`. Both derive an AES-256-GCM session key with X25519 ECDH + HKDF-SHA256 (`salt = "zuko-session-v1"`, `info = "key" || host_pub || device_pub || h_nonce || c_nonce || kind`). Rejections return `0xA3 || reason`.
- **AEAD framing:** Each post-auth frame is `u64 BE counter || AES-256-GCM ciphertext+tag`, nonce `[0x5A,0x4B,0x55,dir] || u64be(counter)` (`dir=0` host→client, `1` client→host), empty AAD, strict in-order counters (replay/reorder rejected), max plaintext 200,000 bytes. Pre-auth handshakes time out after 15 seconds.
- **Lockout:** 8 failed pairing/auth attempts trigger a global 30-second lockout on new pairing/auth offers; a successful pair/auth resets the failure counter.

## Input, paste, and view-only safeguards

- **Paste sanitization:** PWA paste and `zuko send` strip `ESC`, C0 controls except `\t`/`\n`/`\r`, `DEL`, C1 controls, and Unicode BiDi override/isolate code points (`U+061C`, `U+200E`, `U+200F`, `U+202A–U+202E`, `U+2066–U+2069`). `zuko send --raw` bypasses the filter intentionally.
- **Ownership:** Only the current owner's terminal input and resize are applied; other viewers are read-only until they are promoted or send `TAKEOVER`.
- **`--view-only`:** Drops terminal input frames and rejects RPC `send` (`host is view-only`). `--no-desktop` separately disables desktop auth kind and streams.
- **Durable browser storage:** The device seed and saved host list are mirrored between `localStorage` and `IndexedDB` (with `navigator.storage.persist()` requested) and auto-reconnect on reload until explicitly disconnected; clearing site data forgets the browser identity and requires re-pairing. The PWA requires a secure context so `crypto.subtle` is available.

## Revocation and key rotation

- List long-lived pairs: `zuko pairs` (or `zuko pairs --devices` / `--hosts` / `--json`).
- Revoke one device or forget a saved host: `zuko pairs rm <name-or-key-prefix>` (or `zuko rm ...`, optionally scoped with `--devices` or `--hosts`). Removing an authorized device immediately disconnects its active terminal/desktop channels on the running host.
- Rotate the host identity and invalidate every authorized device and saved host: `zuko reset --yes`. This writes a new `identity.key` and empties `hosts`/`devices`. Restart a running `zuko host` to load the new key. Because `host_pub` changes, browser saved-host records must be removed and re-paired.
- The browser's device seed can be reset by clearing site data; the old device entry on the host should then be removed with `zuko rm`.

## Migration note

Version `0.13.0` uses new host/device keys and saved-host records. Re-pair once with a fresh 22-character code or link.
