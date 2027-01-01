#!/usr/bin/env bash
# Reproducibly builds web/vendor/p2p.js from pinned upstream blood-p2p TypeScript SDK sources.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT="${P2P_VENDOR_OUT:-${1:-${REPO_ROOT}/web/vendor/p2p.js}}"
if [[ "${OUT}" != /* ]]; then OUT="${REPO_ROOT}/${OUT}"; fi

UPSTREAM_REV="d51a0550c44b0141b16b22d80f9f172b19ed51e4"
UPSTREAM_BASE="https://raw.githubusercontent.com/anomalyco/blood-p2p/${UPSTREAM_REV}/sdk/ts/src"
LOCAL_SRC_DEFAULT="/tmp/opencode/research/blood-p2p/sdk/ts/src"
SRC_DIR="${P2P_SRC_DIR:-${LOCAL_SRC_DEFAULT}}"
TMP=""
cleanup() { if [[ -n "${TMP}" && -d "${TMP}" ]]; then rm -rf "${TMP}"; fi; }
trap cleanup EXIT

if [[ ! -f "${SRC_DIR}/browser.ts" ]]; then
  echo "local SDK source not found at ${SRC_DIR}; fetching pinned rev ${UPSTREAM_REV}..." >&2
  TMP="$(mktemp -d)"
  SRC_DIR="${TMP}/src"
  mkdir -p "${SRC_DIR}"
  for f in browser.ts signal.ts pair-token.ts types.ts; do
    curl -fsSL "${UPSTREAM_BASE}/${f}" -o "${SRC_DIR}/${f}"
  done
fi

WORK="$(mktemp -d)"
trap 'cleanup; rm -rf "${WORK}"' EXIT

ENTRY_DIR="${WORK}/entry"
mkdir -p "${ENTRY_DIR}"
# Copy sources next to entry so relative imports work regardless of source dir layout.
cp "${SRC_DIR}/browser.ts" "${SRC_DIR}/signal.ts" "${SRC_DIR}/pair-token.ts" "${SRC_DIR}/types.ts" "${ENTRY_DIR}/"

cat > "${ENTRY_DIR}/entry.ts" <<'EOF'
export {
  bindBrowser,
  BrowserEndpoint,
  BrowserConn,
  DEFAULT_ICE_SERVERS,
  DATA_CHANNEL_LABEL,
} from "./browser.ts"
export { SignalClient, identityFromSeed, verifyEd25519 } from "./signal.ts"
export {
  TokenPairJoiner,
  TokenPairError,
  deriveTokenLookupKey,
  encodePairToken,
  parsePairToken,
  generatePairToken,
  TOKEN_PAIR_PROTOCOL,
} from "./pair-token.ts"
export {
  DEFAULT_RELAY_URL,
  DEFAULT_STUN_ADDR,
  toHex,
  fromHex,
  ConnClosedError,
  CloseReason,
} from "./types.ts"
EOF

BUN_BIN=""
if [[ -x "/home/bazzite/.local/share/mise/installs/bun/1.4.5/bin/bun" ]]; then
  BUN_BIN="/home/bazzite/.local/share/mise/installs/bun/1.4.5/bin/bun"
elif command -v bun >/dev/null 2>&1; then
  BUN_BIN="$(command -v bun)"
elif command -v mise >/dev/null 2>&1; then
  BUN_BIN="mise x bun@1.4.5 -- bun"
else
  echo "bun not found (need bun 1.4.5 or mise)" >&2
  exit 1
fi

mkdir -p "$(dirname "${OUT}")"
# shellcheck disable=SC2086
${BUN_BIN} build "${ENTRY_DIR}/entry.ts" --target=browser --format=esm --minify --outfile="${OUT}"
SIZE="$(wc -c < "${OUT}" | tr -d ' ')"
echo "built ${OUT} (${SIZE} bytes)"
