#!/usr/bin/env bash
# Oneshot companions boot: bounded health wait + canonical circuit fast-fail.
# LaunchAgent should use KeepAlive=false so a non-zero exit does not restart-loop.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPC_REPO_DIR="${OPC_REPO_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
OPC_HEALTH_URL="${OPC_HEALTH_URL:-http://127.0.0.1:52328/api/health}"
OPC_COMPANIONS_MAX_WAIT_SECS="${OPC_COMPANIONS_MAX_WAIT_SECS:-40}"
OPC_COMPANIONS_POLL_INTERVAL_SECS="${OPC_COMPANIONS_POLL_INTERVAL_SECS:-2}"
OPC_CANONICAL_BACKOFF_FILE="${OPC_CANONICAL_BACKOFF_FILE:-${KUNLUN_LOCAL_DIR:-${OPC_REPO_DIR}/data/zoom-local}/startup-backoff.json}"
OPC_STACK_SCRIPT="${OPC_STACK_SCRIPT:-${OPC_REPO_DIR}/scripts/opc-stack.mjs}"

if [[ -z "${OPC_NODE_BIN:-}" ]]; then
  OPC_NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

if [[ -z "${OPC_CURL_BIN:-}" ]]; then
  if [[ -x /usr/bin/curl ]]; then
    OPC_CURL_BIN="/usr/bin/curl"
  else
    OPC_CURL_BIN="curl"
  fi
fi

if ! [[ "${OPC_COMPANIONS_MAX_WAIT_SECS}" =~ ^[0-9]+$ ]]; then
  printf '[opc-companions-boot] invalid OPC_COMPANIONS_MAX_WAIT_SECS=%s\n' "${OPC_COMPANIONS_MAX_WAIT_SECS}" >&2
  exit 1
fi
if ! [[ "${OPC_COMPANIONS_POLL_INTERVAL_SECS}" =~ ^[1-9][0-9]*$ ]]; then
  printf '[opc-companions-boot] invalid OPC_COMPANIONS_POLL_INTERVAL_SECS=%s (must be integer >= 1)\n' "${OPC_COMPANIONS_POLL_INTERVAL_SECS}" >&2
  exit 1
fi

log() {
  printf '[opc-companions-boot] %s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*"
}

node_runnable() {
  [[ -n "${OPC_NODE_BIN}" ]] || return 1
  if [[ -x "${OPC_NODE_BIN}" ]]; then
    return 0
  fi
  command -v "${OPC_NODE_BIN}" >/dev/null 2>&1
}

# Prints "OPEN\t<lastReason>" or "IGNORE". Parse errors and stale circuits are IGNORE.
probe_circuit() {
  local file="$1"
  if [[ ! -f "${file}" ]]; then
    printf 'IGNORE\n'
    return 0
  fi

  local out=""
  if node_runnable; then
    out="$(OPC_BACKOFF_FILE="${file}" "${OPC_NODE_BIN}" - <<'NODE'
const fs = require("fs");
const file = process.env.OPC_BACKOFF_FILE;
const WINDOW_MS = 30 * 60 * 1000;
const SKEW_MS = 60 * 1000;
function ignore() {
  process.stdout.write("IGNORE\n");
  process.exit(0);
}
let raw;
try {
  raw = fs.readFileSync(file, "utf8");
} catch (_err) {
  ignore();
}
let data;
try {
  data = JSON.parse(raw);
} catch (_err) {
  ignore();
}
if (!data || typeof data !== "object" || data.circuitOpen !== true) ignore();
let ts = data.lastFailureAt;
if (typeof ts === "string") {
  const parsed = Date.parse(ts);
  ts = Number.isFinite(parsed) ? parsed : NaN;
}
if (typeof ts !== "number" || !Number.isFinite(ts)) ignore();
const now = Date.now();
if (ts < now - WINDOW_MS || ts > now + SKEW_MS) ignore();
const reason = String(data.lastReason == null ? "" : data.lastReason)
  .replace(/[\r\n\t]/g, " ")
  .slice(0, 500);
process.stdout.write("OPEN\t" + reason + "\n");
NODE
)" || out="IGNORE"
  elif command -v python3 >/dev/null 2>&1; then
    out="$(OPC_BACKOFF_FILE="${file}" python3 - <<'PY'
import json, os, sys, time
file = os.environ.get("OPC_BACKOFF_FILE", "")
WINDOW_MS = 30 * 60 * 1000
SKEW_MS = 60 * 1000

def ignore():
    sys.stdout.write("IGNORE\n")
    raise SystemExit(0)

try:
    with open(file, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    ignore()
if not isinstance(data, dict) or data.get("circuitOpen") is not True:
    ignore()
ts = data.get("lastFailureAt")
if isinstance(ts, str):
    try:
        from datetime import datetime
        normalized = ts.replace("Z", "+00:00")
        ts = datetime.fromisoformat(normalized).timestamp() * 1000
    except Exception:
        ignore()
if isinstance(ts, bool) or not isinstance(ts, (int, float)):
    ignore()
now = time.time() * 1000
if ts < now - WINDOW_MS or ts > now + SKEW_MS:
    ignore()
reason = data.get("lastReason")
if reason is None:
    reason = ""
reason = str(reason).replace("\r", " ").replace("\n", " ").replace("\t", " ")[:500]
sys.stdout.write("OPEN\t" + reason + "\n")
PY
)" || out="IGNORE"
  else
    printf '[opc-companions-boot] warning: node/python3 unavailable; skip circuit parse\n' >&2
    printf 'IGNORE\n'
    return 0
  fi

  if [[ -z "${out}" ]]; then
    printf 'IGNORE\n'
    return 0
  fi
  printf '%s\n' "${out}"
}

fail_if_circuit_open() {
  local verdict=""
  verdict="$(probe_circuit "${OPC_CANONICAL_BACKOFF_FILE}")" || verdict="IGNORE"
  local kind="${verdict%%$'\t'*}"
  if [[ "${kind}" != "OPEN" ]]; then
    return 0
  fi
  local reason="${verdict#*$'\t'}"
  if [[ "${reason}" == "${verdict}" || -z "${reason}" ]]; then
    reason="(empty lastReason)"
  fi
  cat >&2 <<EOF
[opc-companions-boot] canonical circuit open / canonical 已触发熔断
circuitOpen=true within the last 30 minutes; refusing to wait for ${OPC_HEALTH_URL}.
lastReason: ${reason}
Recovery / 恢复建议: fix the canonical fault, run \`ops doctor\`, check OrbStack and port 15433, then clear circuitOpen in ${OPC_CANONICAL_BACKOFF_FILE} before a single retry. This boot is oneshot (KeepAlive=false) and will not loop.
EOF
  exit 1
}

launch_stack() {
  log "health ok ${OPC_HEALTH_URL}; starting companions stack"
  if [[ -n "${OPC_STACK_CMD:-}" ]]; then
    # shellcheck disable=SC2093
    exec bash -c "${OPC_STACK_CMD}"
  fi
  if ! node_runnable; then
    printf '[opc-companions-boot] node not found; set OPC_NODE_BIN\n' >&2
    exit 1
  fi
  exec "${OPC_NODE_BIN}" "${OPC_STACK_SCRIPT}" up
}

fail_timeout() {
  cat >&2 <<EOF
[opc-companions-boot] timeout after ${OPC_COMPANIONS_MAX_WAIT_SECS}s waiting for ${OPC_HEALTH_URL}
canonical health check did not become ready within ${OPC_COMPANIONS_MAX_WAIT_SECS}s (poll every ${OPC_COMPANIONS_POLL_INTERVAL_SECS}s).
排查提示: run \`ops doctor\`; check OrbStack and port 15433; confirm the canonical stack is listening before companions boot.
This LaunchAgent is oneshot (KeepAlive=false) and exits once; it will not restart-loop.
EOF
  exit 1
}

fail_if_circuit_open

start_epoch="$(date '+%s')"
while true; do
  now_epoch="$(date '+%s')"
  elapsed="$((now_epoch - start_epoch))"
  if (( elapsed >= OPC_COMPANIONS_MAX_WAIT_SECS )); then
    break
  fi

  fail_if_circuit_open

  if "${OPC_CURL_BIN}" --noproxy '127.0.0.1,localhost,::1' -fsS --max-time 2 "${OPC_HEALTH_URL}" >/dev/null 2>&1; then
    launch_stack
  fi

  now_epoch="$(date '+%s')"
  elapsed="$((now_epoch - start_epoch))"
  remaining="$((OPC_COMPANIONS_MAX_WAIT_SECS - elapsed))"
  if (( remaining <= 0 )); then
    break
  fi
  sleep_for="${OPC_COMPANIONS_POLL_INTERVAL_SECS}"
  if (( sleep_for > remaining )); then
    sleep_for="${remaining}"
  fi
  if (( sleep_for > 0 )); then
    sleep "${sleep_for}"
  fi
done

fail_timeout
