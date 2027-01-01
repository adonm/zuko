#!/usr/bin/env bash
# Isolated end-to-end tests for native CLI and real Chromium WebRTC against ./zuko.
# Never touches ~/.config/zuko. Verifies Gamescope PID and capture child cleanup.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
Z="${ZUKO_BIN:-${REPO_ROOT}/zuko}"
[[ "${Z}" = /* ]] || Z="${REPO_ROOT}/${Z}"
[[ -x "${Z}" ]] || { echo "zuko binary not found at ${Z} (build with: blood build zuko.main --release -o zuko)" >&2; exit 1; }

BASE="$(mktemp -d "${TMPDIR:-/tmp}/zuko-e2e.XXXXXX")"
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do
    [[ -n "${p}" ]] && kill -TERM "${p}" 2>/dev/null || true
  done
  sleep 1
  for p in "${PIDS[@]:-}"; do
    [[ -n "${p}" ]] && kill -KILL "${p}" 2>/dev/null || true
  done
  rm -rf "${BASE}"
}
trap cleanup EXIT

GS_BEFORE="$(host-spawn -no-pty sh -c 'pgrep -x gamescope-wl || pgrep -x gamescope' 2>/dev/null || pgrep -x gamescope 2>/dev/null || true)"

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}

start_host() {
  local cfg="$1" log="$2" port="$3" backend="$4"
  shift 4
  mkdir -p "${cfg}"
  ZUKO_CONFIG_DIR="${cfg}" "${Z}" host --port "${port}" --desktop-backend "${backend}" --web-dir "${REPO_ROOT}/web" "$@" >"${log}" 2>&1 &
  local pid=$!
  PIDS+=("${pid}")
  for _ in $(seq 1 100); do
    if grep -q "pairing code:" "${log}" 2>/dev/null; then break; fi
    sleep 0.2
  done
  grep -q "pairing code:" "${log}" || { echo "host failed to start:"; cat "${log}"; exit 1; }
}

echo "== 1. Native pairing, RPC send/capture, interactive PTY, auth rejection =="
NPORT="$(free_port)"
HCFG="${BASE}/hostcfg"
CCFG="${BASE}/clientcfg"
BADCFG="${BASE}/badcfg"
mkdir -p "${CCFG}" "${BADCFG}"
start_host "${HCFG}" "${BASE}/host.log" "${NPORT}" test --label e2e-native
HOST_PID="${PIDS[-1]}"
TOKEN="$(grep 'pairing code:' "${BASE}/host.log" | head -n1 | awk '{print $3}' | tr -d '[:space:]')"
HOST_PUB="$(grep 'host key:' "${BASE}/host.log" | head -n1 | awk '{print $3}' | tr -d '[:space:]')"

SHARE_OUT="$(ZUKO_CONFIG_DIR="${HCFG}" "${Z}" share 2>"${BASE}/share.err")"
grep -q "Pairing code:" "${BASE}/share.err"
ZUKO_CONFIG_DIR="${CCFG}" "${Z}" pair "${TOKEN}" --as home --no-connect
ZUKO_CONFIG_DIR="${CCFG}" "${Z}" send home --enter "echo ZUKO_RPC_SENTINEL_991"
ZUKO_CONFIG_DIR="${CCFG}" "${Z}" capture home --lines 40 >"${BASE}/cap.txt"
grep -q "ZUKO_RPC_SENTINEL_991" "${BASE}/cap.txt"
echo "native RPC send/capture OK"

python3 - "${Z}" "${CCFG}" <<'PY'
import os, pty, select, subprocess, sys, time
z, cfg = sys.argv[1], sys.argv[2]
env = dict(os.environ, ZUKO_CONFIG_DIR=cfg, TERM="xterm-256color")
m, s = pty.openpty()
p = subprocess.Popen([z, "connect", "home"], stdin=s, stdout=s, stderr=s, env=env, close_fds=True)
os.close(s)
buf = b""
marker = b"ZUKO_PTY_ATTACH_OK"
t0 = time.time()
sent = False
ok = False
try:
    while time.time() - t0 < 30:
        if select.select([m], [], [], 0.2)[0]:
            try:
                d = os.read(m, 65536)
            except OSError:
                break
            if not d:
                break
            buf += d
        if not sent and time.time() - t0 > 4.0:
            os.write(m, b"echo " + marker + b"\r")
            sent = True
        if (b"\n" + marker + b"\r") in buf or (b"\r" + marker + b"\r") in buf:
            ok = True
            break
    if not ok:
        raise SystemExit("interactive PTY marker not seen; tail=" + repr(buf[-600:]))
    os.write(m, b"\x03\x03\x03")
    deadline = time.time() + 5
    while time.time() < deadline and p.poll() is None:
        time.sleep(0.05)
    if p.poll() != 130:
        raise SystemExit(f"expected exit 130 after Ctrl-C x3, got {p.poll()}")
finally:
    if p.poll() is None:
        p.kill()
        p.wait()
    os.close(m)
print("interactive PTY attach + Ctrl-C x3 exit 130 OK")
PY

python3 -c 'import secrets,sys; open(sys.argv[1]+"/identity.key","w").write(secrets.token_hex(32))' "${BADCFG}"
printf 'bad\t%s\twss://p2p.anoma.ly/ws\t0\n' "${HOST_PUB}" > "${BADCFG}/hosts"
if ZUKO_CONFIG_DIR="${BADCFG}" timeout 30 "${Z}" send bad --enter "echo NOPE" >"${BASE}/bad.out" 2>"${BASE}/bad.err"; then
  echo "unauthorized device unexpectedly succeeded" >&2
  exit 1
fi
echo "unauthorized device rejected OK"

kill -TERM "${HOST_PID}"
for _ in $(seq 1 40); do
  if ! kill -0 "${HOST_PID}" 2>/dev/null; then break; fi
  sleep 0.1
done
if kill -0 "${HOST_PID}" 2>/dev/null; then echo "host did not exit on SIGTERM" >&2; exit 1; fi

echo "== 2. Browser WebRTC E2E (test-pattern desktop) =="
WPORT1="$(free_port)"
start_host "${BASE}/wcfg1" "${BASE}/w1.log" "${WPORT1}" test --label e2e-web-test
WTOKEN1="$(grep 'pairing code:' "${BASE}/w1.log" | head -n1 | awk '{print $3}' | tr -d '[:space:]')"
curl -fsS "http://127.0.0.1:${WPORT1}/api/ping" >/dev/null
node "${REPO_ROOT}/scripts/e2e_browser.mjs" test "http://127.0.0.1:${WPORT1}/" "${WTOKEN1}"

echo "== 3. Browser WebRTC E2E (live gamescope desktop, if available) =="
if host-spawn -no-pty sh -c 'pgrep -x gamescope-wl || pgrep -x gamescope' >/dev/null 2>&1 || pgrep -x gamescope >/dev/null 2>&1; then
  WPORT2="$(free_port)"
  start_host "${BASE}/wcfg2" "${BASE}/w2.log" "${WPORT2}" gamescope --label e2e-web-gs
  WTOKEN2="$(grep 'pairing code:' "${BASE}/w2.log" | head -n1 | awk '{print $3}' | tr -d '[:space:]')"
  # Pair by opening the full hash link (same format as QR / startup pair link).
  node "${REPO_ROOT}/scripts/e2e_browser.mjs" gamescope "http://127.0.0.1:${WPORT2}" "${WTOKEN2}" hash
else
  echo "gamescope not running; skipping live gamescope browser pass"
fi

GS_AFTER="$(host-spawn -no-pty sh -c 'pgrep -x gamescope-wl || pgrep -x gamescope' 2>/dev/null || pgrep -x gamescope 2>/dev/null || true)"
[[ "${GS_BEFORE}" == "${GS_AFTER}" ]] || { echo "Gamescope PID changed: ${GS_BEFORE} -> ${GS_AFTER}" >&2; exit 1; }
sleep 1
if host-spawn -no-pty sh -c 'pgrep -x gst-launch-1.0 || pgrep -x ffmpeg' >/dev/null 2>&1; then
  echo "leftover capture processes found on host:" >&2
  host-spawn -no-pty ps -eo pid,comm,args 2>/dev/null | grep -E '[g]st-launch|[f]fmpeg' >&2 || true
  exit 1
fi
echo "ALL_E2E_PASS"