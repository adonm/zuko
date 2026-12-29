# Security

> **Pre-alpha notice:** Blood's `std.crypto`, `pkg/tls`, and `pkg/http` are unaudited pre-alpha packages. Do not rely on them for high-risk production deployments without independent review.

## Transport & blind-TLS relay

- **OpenTunnel mode:** `zuko host` generates a local P-256 keypair and PKCS#10 CSR, stores its identity under `~/.local/share/opentunnel/<profile>/`, and terminates TLS 1.3 locally via Blood's sans-I/O `pkg/tls` over the OpenTunnel WebSocket bridge. The relay forwards opaque TLS ciphertext and cannot read terminal or desktop payloads.
- **Direct LAN mode:** Serves plain HTTP/WS on `:7654` for fast local access on trusted networks. Use OpenTunnel (HTTPS/WSS) whenever traversing untrusted networks.

## Pairing & authentication

- **Host-scoped tokens:** Each client derives a 16-byte token scoped to the target `host_id` using SHA-256 (`client_key` + `host_id`), so credentials from one host cannot be replayed against another.
- **Salted one-time codes:** `zuko share` generates a memorable `<adjective>-<noun>-<hex>` code and writes only a salted SHA-256 digest, expiry timestamp (default 300 s), and use count (default 1) to `pending_shares`.
- **Single-use, purpose-bound WebSocket tickets:** Clients authenticate via `POST /api/ticket` and receive a random 30-second, single-use ticket scoped to either `"terminal"` or `"desktop"` (max 128 active tickets). A terminal ticket cannot open `/ws/desktop`, and tickets are invalidated immediately on upgrade.
- **Strict same-origin checks:** Browser WebSocket upgrades verify that the `Origin` header matches the `Host` header, blocking cross-site WebSocket hijacking (CSWSH).
- **CSP headers:** Static PWA responses enforce `Content-Security-Policy: default-src 'self'; connect-src 'self' https: wss: ws:; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'` and `X-Content-Type-Options: nosniff`.

## Input & paste sanitization

Both the Web PWA clipboard paste path and `zuko send` (unless `--raw` is explicitly passed) strip:

- `ESC` (`0x1B`) and other C0/C1 control characters (preserving `\t`, `\n`, `\r`)
- `DEL` (`0x7F`)
- Unicode BiDi override/isolate code points (Trojan-Source protection)

## Revocation & key rotation

- Revoke a single client: `zuko rm <client-name>`
- Rotate the host secret and invalidate every authorized client and pending share: `zuko reset --yes`