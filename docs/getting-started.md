# Getting started

## Install

### Installer script (Linux x86_64/arm64, macOS arm64)

```sh
curl -fsSL https://zuko.adonm.dev/install.sh | sh
```

The installer downloads the matching drop-in tarball from [GitHub Releases](https://github.com/adonm/zuko/releases), verifies `SHA256SUMS.txt`, unpacks `zuko` and `web/` to `~/.local/share/zuko`, and symlinks `~/.local/bin/zuko`.

Pin a release or install path with environment variables:

```sh
ZUKO_VERSION=v0.2.0 ZUKO_BIN_DIR="$HOME/bin" \
  curl -fsSL https://zuko.adonm.dev/install.sh | sh
```

### Drop-in tarball

Download `zuko-<tag>-<target>.tar.gz` (`linux-x86_64`, `linux-arm64`, or `macos-arm64`) from [GitHub Releases](https://github.com/adonm/zuko/releases):

```sh
tar -xzf zuko-<tag>-<target>.tar.gz
./zuko --version
```

### Build from source

Requires Blood `0.0.28` (`blood`) and `clang` (`lld` / `wasm-ld` only if rebuilding `web/zuko_vt.wasm`):

```sh
git clone https://github.com/adonm/zuko.git
cd zuko
blood pkg fetch
blood build zuko.main --release -o zuko
```

## Run the host

```sh
# Public HTTPS/WSS via OpenTunnel + direct LAN (:7654)
zuko host

# Local network / loopback only (no OpenTunnel)
zuko host --local --port 7654
```

`zuko host` looks for PWA assets in `--web-dir`, then `./web`, then `$XDG_DATA_HOME/zuko/web` (default `~/.local/share/zuko/web`).

## Pair a device

On the host, generate a one-time pairing code (`<adjective>-<noun>-<hex>`), URL, and Unicode QR code:

```sh
zuko share
```

- **Phone / browser:** Scan the QR code. The Web PWA consumes the `#pair=<code>` fragment, scrubs it from the URL, derives a host-scoped token, and connects automatically.
- **CLI client:** Claim and save the host on another machine:

```sh
zuko claim 'https://zuko.<id>.opentunnel.xyz/#pair=<code-here>' --as home
```

Reconnect later by name or with the interactive picker:

```sh
zuko home      # direct connect
zuko           # interactive fuzzy picker (TTY) or host list
```

## Automatic LAN fast-path

When `zuko host` runs over OpenTunnel, it also advertises its direct LAN URL (`http://<lan-ip>:7654`) in `/api/info`:

- The **CLI** probes `/api/ping` on the LAN address first and switches transparently when reachable.
- The **Web PWA** shows a one-tap **LAN / Remote** button that transfers the session token without re-pairing.