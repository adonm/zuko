#!/bin/sh
set -eu

REPO="adonm/zuko"
VERSION="${ZUKO_VERSION:-latest}"
ZUKO_HOME="${ZUKO_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/zuko}"
ZUKO_BIN_DIR="${ZUKO_BIN_DIR:-$HOME/.local/bin}"
TMP_DIR=

cleanup() {
    if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
        rm -rf "$TMP_DIR"
    fi
}
trap cleanup 0 HUP INT TERM

say() {
    printf '%s\n' "$*"
}

fail() {
    printf 'zuko installer: %s\n' "$*" >&2
    exit 1
}

need_cmd() {
    command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

detect_target() {
    os=$(uname -s)
    arch=$(uname -m)
    case "$os" in
        Linux)
            case "$arch" in
                x86_64 | amd64) printf 'linux-x86_64' ;;
                aarch64 | arm64) printf 'linux-arm64' ;;
                *) fail "unsupported Linux architecture: $arch" ;;
            esac
            ;;
        Darwin)
            case "$arch" in
                arm64 | aarch64) printf 'macos-arm64' ;;
                *) fail "unsupported macOS architecture: $arch (only Apple Silicon arm64 is published)" ;;
            esac
            ;;
        *)
            fail "unsupported OS: $os"
            ;;
    esac
}

resolve_tag() {
    if [ "$VERSION" != "latest" ]; then
        case "$VERSION" in
            v*) printf '%s' "$VERSION" ;;
            *) printf 'v%s' "$VERSION" ;;
        esac
        return
    fi
    url=$(curl -fsSL -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")
    tag=${url##*/}
    [ -n "$tag" ] && [ "$tag" != "releases" ] || fail "could not resolve latest release tag"
    printf '%s' "$tag"
}

verify_sha256() {
    file=$1
    sums=$2
    archive_name=$(basename "$file")
    expected=$(awk -v f="$archive_name" '$2 == f || $2 == ("*" f) { print $1; exit }' "$sums")
    [ -n "$expected" ] || fail "checksum for ${archive_name} not found in SHA256SUMS.txt"
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$file" | awk '{ print $1 }')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 "$file" | awk '{ print $1 }')
    else
        fail "neither sha256sum nor shasum found to verify archive"
    fi
    [ "$actual" = "$expected" ] || fail "SHA-256 mismatch for ${archive_name}"
}

need_cmd curl
need_cmd tar

TARGET=$(detect_target)
TAG=$(resolve_tag)
ARCHIVE="zuko-${TAG}-${TARGET}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/zuko-install.XXXXXX")

say "Downloading ${ARCHIVE} (${TAG})..."
curl -fsSL "${BASE_URL}/${ARCHIVE}" -o "${TMP_DIR}/${ARCHIVE}" \
    || fail "failed to download ${BASE_URL}/${ARCHIVE} (check https://github.com/${REPO}/releases)"
curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt" \
    || fail "failed to download ${BASE_URL}/SHA256SUMS.txt"

verify_sha256 "${TMP_DIR}/${ARCHIVE}" "${TMP_DIR}/SHA256SUMS.txt"

mkdir -p "${TMP_DIR}/extract"
tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}/extract"
[ -x "${TMP_DIR}/extract/zuko" ] || fail "archive did not contain executable zuko binary"

mkdir -p "$ZUKO_HOME" "$ZUKO_BIN_DIR"
rm -rf "${ZUKO_HOME}/web"
cp "${TMP_DIR}/extract/zuko" "${ZUKO_HOME}/zuko"
chmod 755 "${ZUKO_HOME}/zuko"
if [ -d "${TMP_DIR}/extract/web" ]; then
    cp -R "${TMP_DIR}/extract/web" "${ZUKO_HOME}/web"
fi
ln -sf "${ZUKO_HOME}/zuko" "${ZUKO_BIN_DIR}/zuko"

say "Installed $("${ZUKO_BIN_DIR}/zuko" --version) to ${ZUKO_BIN_DIR}/zuko (PWA assets in ${ZUKO_HOME}/web)"
case ":${PATH:-}:" in
    *":${ZUKO_BIN_DIR}:"*) ;;
    *) say "Add ${ZUKO_BIN_DIR} to your PATH to run 'zuko' directly." ;;
esac