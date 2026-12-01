#!/usr/bin/env bash
# SonicDrop live Vite `dev:https` browser E2E wrapper.
#
# Boots the real HTTPS Vite dev server (`HTTPS=1 vite`) on a free ephemeral
# loopback port, drives every interactive dev-mode path through ego-browser
# (ultrasonic send, static QR, high-entropy multi-frame RaptorQ fountain QR,
# AES-256-GCM passphrase encryption, acoustic & optical loopbacks, receive
# modes), and asserts zero runtime/network errors AND zero Vite dev-server log
# errors/warnings (e.g. missing source maps, ESM/UMD errors, ENOENT).
#
# Exit codes: 0 pass, 1 check/server-log failure, 2 environment/precondition failure.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

HOST="127.0.0.1"
PORT="$(bun -e 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { return new Response("ok"); } }); console.log(s.port); s.stop(true);' 2>/dev/null)" || PORT=""
if [[ -z "$PORT" ]]; then
  echo "DEV-E2E FAIL: could not allocate a loopback port." >&2
  exit 2
fi
BASE_URL="https://${HOST}:${PORT}/"
VERIFY_DIR="$ROOT/.verify"
SERVER_LOG="$VERIFY_DIR/e2e-dev-server.log"
SCREENSHOT="$VERIFY_DIR/e2e-dev.png"
SERVER_PID=""
SERVER_LISTEN_PID=""
OWNS_SERVER=0
EXIT_CODE=0

mkdir -p "$VERIFY_DIR"

healthy() {
  curl -ksS --max-time 2 -o /dev/null "$BASE_URL" 2>/dev/null
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if [[ "$OWNS_SERVER" -eq 1 && -n "$SERVER_PID" ]]; then
    pkill -TERM -P "$SERVER_PID" 2>/dev/null || true
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    if [[ -n "$SERVER_LISTEN_PID" ]]; then
      kill -TERM "$SERVER_LISTEN_PID" 2>/dev/null || true
    fi
    for _ in $(seq 1 30); do
      kill -0 "$SERVER_PID" 2>/dev/null || break
      if [[ -n "$SERVER_LISTEN_PID" ]]; then
        kill -0 "$SERVER_LISTEN_PID" 2>/dev/null || break
      fi
      sleep 0.1
    done
    pkill -KILL -P "$SERVER_PID" 2>/dev/null || true
    kill -KILL "$SERVER_PID" 2>/dev/null || true
    if [[ -n "$SERVER_LISTEN_PID" ]]; then
      kill -KILL "$SERVER_LISTEN_PID" 2>/dev/null || true
    fi
    wait "$SERVER_PID" 2>/dev/null || true
    echo "DEV-E2E server stopped (wrapper pid $SERVER_PID${SERVER_LISTEN_PID:+, listener pid $SERVER_LISTEN_PID})."
  fi
  if [[ "$code" -eq 0 && "$EXIT_CODE" -ne 0 ]]; then
    code="$EXIT_CODE"
  fi
  exit "$code"
}
trap cleanup EXIT INT TERM

if ! command -v ego-browser >/dev/null 2>&1; then
  echo "DEV-E2E FAIL: ego-browser is not installed or not on PATH." >&2
  EXIT_CODE=2
  exit 2
fi

echo "DEV-E2E: starting Vite dev:https server at $BASE_URL"
: > "$SERVER_LOG"
HTTPS=1 bun x vite --host "$HOST" --port "$PORT" --strictPort --bypass-lock >>"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
OWNS_SERVER=1

ready=0
for _ in $(seq 1 120); do
  if healthy; then
    ready=1
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done

if [[ "$ready" -ne 1 ]]; then
  echo "DEV-E2E FAIL: Vite dev:https server did not become healthy at $BASE_URL" >&2
  if [[ -s "$SERVER_LOG" ]]; then
    echo "--- dev server log (tail) ---" >&2
    tail -n 60 "$SERVER_LOG" >&2
  fi
  EXIT_CODE=2
  exit 2
fi
echo "DEV-E2E: dev:https healthy (pid $SERVER_PID)"
SERVER_LISTEN_PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"

ENTRY_URL="$(bun -e 'import { pathToFileURL } from "node:url"; console.log(JSON.stringify(pathToFileURL(process.cwd() + "/scripts/e2e-dev.mjs").href))')" || {
  echo "DEV-E2E FAIL: could not resolve the ego-browser entry module." >&2
  EXIT_CODE=2
  exit 2
}

echo "DEV-E2E: driving ego-browser ($BASE_URL)"
export SONICDROP_E2E_URL="$BASE_URL"
URL_JSON="$(bun -e 'console.log(JSON.stringify(process.argv[1]))' "$BASE_URL")" || {
  echo "DEV-E2E FAIL: could not encode the base URL." >&2
  EXIT_CODE=2
  exit 2
}
printf 'globalThis.__SONICDROP_E2E_URL = %s;\nawait import(%s);\n' "$URL_JSON" "$ENTRY_URL" | ego-browser nodejs
BROWSER_CODE=$?

if [[ "$BROWSER_CODE" -ne 0 ]]; then
  EXIT_CODE=1
  echo "DEV-E2E FAIL: browser checks failed (exit $BROWSER_CODE)." >&2
  if [[ -s "$SERVER_LOG" ]]; then
    echo "--- dev server log ---" >&2
    tail -n 60 "$SERVER_LOG" >&2
  fi
  exit 1
fi

if [[ ! -s "$SCREENSHOT" ]]; then
  EXIT_CODE=1
  echo "DEV-E2E FAIL: screenshot was not written to $SCREENSHOT" >&2
  exit 1
fi

# Strictly inspect Vite dev-server stdout/stderr for transform/sourcemap/server errors.
LOG_MATCHES="$(grep -E "Failed to load source map|ENOENT|Pre-transform error|SyntaxError|Internal server error|Error:" "$SERVER_LOG" || true)"
if [[ -n "$LOG_MATCHES" ]]; then
  EXIT_CODE=1
  echo "DEV-E2E FAIL: Vite dev-server log contains errors/warnings:" >&2
  echo "$LOG_MATCHES" >&2
  exit 1
fi

echo "DEV-E2E PASS: all dev:https interactive flows, loopbacks, zero console/network/server errors verified; screenshot: $SCREENSHOT"
EXIT_CODE=0
exit 0
