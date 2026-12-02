#!/usr/bin/env bash
# SonicDrop browser E2E wrapper.
#
# Serves the freshly built production output on a private loopback port (never
# reuses someone else's 4173 server), then drives scripts/e2e-browser.mjs through
# ego-browser — the only browser automation tool for this project.
#
# The build is produced by scripts/verify.mjs before this script runs. Running
# this script directly requires `bun run build` first.
#
# `dist` is built with VITE_E2E=1 by the build gate so `window.__sonicdrop`
# exists for the suite. A user-facing build leaves that hook out entirely.
#
# Exit codes: 0 pass, 1 browser check failure, 2 environment/precondition failure.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 2

HOST="127.0.0.1"
# Ask the OS for a free ephemeral port so parallel runs never collide and a
# stale dev server on 4173 can never be mistaken for the fresh build.
PORT="$(bun -e 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() { return new Response("ok"); } }); console.log(s.port); s.stop(true);' 2>/dev/null)" || PORT=""
if [[ -z "$PORT" ]]; then
  echo "E2E FAIL: could not allocate a loopback port." >&2
  exit 2
fi
BASE_URL="http://${HOST}:${PORT}/"
VERIFY_DIR="$ROOT/.verify"
SERVER_LOG="$VERIFY_DIR/e2e-server.log"
SCREENSHOT="$VERIFY_DIR/e2e.png"
SERVER_PID=""
SERVER_LISTEN_PID=""
OWNS_SERVER=0
EXIT_CODE=0

mkdir -p "$VERIFY_DIR"

healthy() {
  curl -fsS --max-time 1 -o /dev/null "$BASE_URL" 2>/dev/null
}

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if [[ "$OWNS_SERVER" -eq 1 && -n "$SERVER_PID" ]]; then
    # `bun run preview` spawns Vite under node. Kill the wrapper's children, the
    # wrapper, and the actual port listener; otherwise the listener survives and
    # the next run inherits a stale server.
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
    echo "E2E server stopped (wrapper pid $SERVER_PID${SERVER_LISTEN_PID:+, listener pid $SERVER_LISTEN_PID})."
  fi
  if [[ "$code" -eq 0 && "$EXIT_CODE" -ne 0 ]]; then
    code="$EXIT_CODE"
  fi
  exit "$code"
}
trap cleanup EXIT INT TERM

if ! command -v ego-browser >/dev/null 2>&1; then
  echo "E2E FAIL: ego-browser is not installed or not on PATH." >&2
  EXIT_CODE=2
  exit 2
fi

if [[ ! -f "$ROOT/dist/index.html" ]]; then
  echo "E2E FAIL: dist/index.html is missing. Run 'bun run build' first (verify does this)." >&2
  EXIT_CODE=2
  exit 2
fi

echo "E2E: starting preview server at $BASE_URL"
: > "$SERVER_LOG"
# --bypass-lock lets verification start its own preview while another agent
# runs a preview for the same project on a different port. Vite's command lock
# is advisory; both servers only read the static build.
bun run preview -- --port "$PORT" --strictPort --bypass-lock >>"$SERVER_LOG" 2>&1 &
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
  echo "E2E FAIL: preview server did not become healthy at $BASE_URL" >&2
  if [[ -s "$SERVER_LOG" ]]; then
    echo "--- preview log (tail) ---" >&2
    tail -n 40 "$SERVER_LOG" >&2
  fi
  EXIT_CODE=2
  exit 2
fi
echo "E2E: preview healthy (pid $SERVER_PID)"
# Vite is normally a child of `bun run`; remember the actual listener so the
# trap can stop it even if the wrapper exits first.
SERVER_LISTEN_PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"

ENTRY_URL="$(bun -e 'import { pathToFileURL } from "node:url"; console.log(JSON.stringify(pathToFileURL(process.cwd() + "/scripts/e2e-browser.mjs").href))')" || {
  echo "E2E FAIL: could not resolve the ego-browser entry module." >&2
  EXIT_CODE=2
  exit 2
}

echo "E2E: driving ego-browser (127.0.0.1:$PORT)"
export SONICDROP_E2E_URL="$BASE_URL"
URL_JSON="$(bun -e 'console.log(JSON.stringify(process.argv[1]))' "$BASE_URL")" || {
  echo "E2E FAIL: could not encode the base URL." >&2
  EXIT_CODE=2
  exit 2
}
printf 'globalThis.__SONICDROP_E2E_URL = %s;\nawait import(%s);\n' "$URL_JSON" "$ENTRY_URL" | ego-browser nodejs
BROWSER_CODE=$?

if [[ "$BROWSER_CODE" -ne 0 ]]; then
  EXIT_CODE=1
  echo "E2E FAIL: browser checks failed (exit $BROWSER_CODE)." >&2
  [[ -f "$SERVER_LOG" ]] && echo "E2E: server log: $SERVER_LOG" >&2
  exit 1
fi

if [[ ! -s "$SCREENSHOT" ]]; then
  EXIT_CODE=1
  echo "E2E FAIL: screenshot was not written to $SCREENSHOT" >&2
  exit 1
fi

echo "E2E PASS: optical loopback PASS, text send progress observed, offline PWA verified, screenshot: $SCREENSHOT"
EXIT_CODE=0
exit 0
