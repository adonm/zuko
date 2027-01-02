---
title: "Getting started"
description: "Install zuko, start a host, and pair your browser PWA or CLI over WebRTC."
---

## Install

### Installer script (Linux x86_64/arm64, macOS arm64)

```sh
curl -fsSL https://zuko.adonm.dev/install.sh | sh
```

The installer downloads the matching drop-in tarball from [GitHub Releases](https://github.com/adonm/zuko/releases), verifies `SHA256SUMS.txt`, unpacks `zuko` and `web/` to `~/.local/share/zuko` (`$XDG_DATA_HOME/zuko` or `ZUKO_HOME`), and symlinks `~/.local/bin/zuko` (`ZUKO_BIN_DIR`).

Pin a release with `ZUKO_VERSION`:

```sh
ZUKO_VERSION=v0.13.1 ZUKO_BIN_DIR="$HOME/bin" \
  curl -fsSL https://zuko.adonm.dev/install.sh | sh
```

### Drop-in tarball

Download `zuko-<tag>-<target>.tar.gz` (`linux-x86_64`, `linux-arm64`, or `macos-arm64`) from [GitHub Releases](https://github.com/adonm/zuko/releases):

```sh
tar -xzf zuko-<tag>-<target>.tar.gz
./zuko --version
```

### Build from source

Requires Blood `0.0.28` (`blood`), a C compiler (`clang`, used for FFI static archives), and `lld`/`wasm-ld` only if rebuilding `web/zuko_vt.wasm`:

```sh
git clone https://github.com/adonm/zuko.git
cd zuko
blood pkg fetch
blood build zuko.main --release -o zuko
```

## Run the host

```sh
# Public blood-p2p relay + LAN static PWA server on :7654
zuko host

# Direct / LAN only: no public relay URLs and no automatic STUN (add --turn if needed)
zuko host --local --port 7654
```

On startup `zuko host` loads or creates `~/.config/zuko/identity.key`, binds two `blood-p2p` endpoints, starts the loopback control socket, serves the static PWA on port 7654, and prints its host key, relay, an initial single-use pairing code/link, and a terminal QR code.

PWA assets are resolved from `--web-dir`, then `./web`, then `$XDG_DATA_HOME/zuko/web`, then `~/.local/share/zuko/web`.

## Pair a device

Every pairing code is 22 base64url characters (128-bit), single-use, and valid for about 5 minutes. `zuko host` prints one at startup; mint more while the host is running with:

```sh
zuko share
```

This prints the pair URL and QR to the terminal (the bare URL goes to stdout; the code, instructions, and QR go to stderr). The default link is `https://zuko.adonm.dev/app/#<22-char-code>`; override the PWA base with `zuko share --url https://example.com/app/`.

- **Phone / desktop browser:** Open the link or scan the QR. The Web PWA consumes the `#<code>` (or `#pair=<code>`) fragment on load, scrubs it from the URL bar with `history.replaceState`, pairs, and connects automatically. You can also paste the code or full link into the landing page. The browser needs a secure context (`https://` or `http://localhost`/`127.0.0.1`) for `crypto.subtle`.
- **CLI client:** Pair and save the host from another machine:

```sh
zuko pair 'https://zuko.adonm.dev/app/#<22-char-code>' --as home
# or just the code:
zuko <22-char-code> --as home
```

Then reconnect later by name or with the interactive picker:

```sh
zuko home      # direct connect
zuko           # interactive picker (TTY) or saved-host list
```

CLI pairing enrolls the client's device public key on the host (`~/.config/zuko/devices`). Later native connections are accepted only when that device key is authorized. Browser pairing likewise enrolls the browser's persistent device key; desktop sessions reuse it.

## Migration from 0.2.x

Version `0.13.0` replaced the OpenTunnel WebSocket transport with `blood-p2p` WebRTC. Saved hosts and authorized devices from older releases are not interoperable; re-pair each device once with a fresh 22-character code or link from `zuko host` / `zuko share`.

## Troubleshooting

- Run `zuko doctor` (or `zuko doctor --json`) to check the identity key, the `session_auth` crypto self-test, the configured relay, whether a local host is running, container detection, and desktop tool availability.
- If the browser reports a missing `crypto.subtle`, open the PWA over `https://` (or `http://localhost`).
- If pairing says the code is expired, run `zuko share` again on the host; codes are single-use and expire after about 5 minutes.
