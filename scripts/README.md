# SonicDrop verification scripts

All verification is **code-based**: deterministic commands, real tests, real
mutations — no LLM judgment and no Playwright. The toolchain is **Bun only**;
the browser E2E uses **ego-browser** (ego lite) through a checked-in driver.

## Quick start

```bash
bun install
bun run verify            # full gate
bun run verify:fast       # typecheck + lint + unit/coverage + build
bun run e2e               # browser E2E against dist/ (build first)
bun run mutation          # mutation testing
bun run selftest:verifier # prove the mutation harness can distinguish weak/strong tests
```

## `scripts/verify.mjs`

Runs gates sequentially and stops at the first failure:

| Gate | Command | Timeout |
|---|---|---|
| `typecheck` | `bun run typecheck` | 120 s |
| `lint` | `bun run lint` | 180 s |
| `unit` | `bun x vitest run --coverage` | 300 s |
| `build` | `bun run build` | 300 s |
| `e2e` | `bash scripts/e2e-browser.sh` | 480 s |
| `mutation` | `bun scripts/mutation-check.mjs` | 300 s |
| `self-test` | `bun scripts/mutation-check.mjs --self-test` | 120 s |

```bash
bun scripts/verify.mjs
bun scripts/verify.mjs --fast
bun scripts/verify.mjs --only=unit
bun scripts/verify.mjs --skip=build,e2e
bun scripts/verify.mjs --verbose --no-color
```

- `--fast` skips `e2e`, `mutation` and `self-test` (exactly those three).
- `--only=a,b` runs only the named gates; `--skip=a,b` removes gates. Both accept
  comma-separated lists and may be repeated. `--skip` wins over `--only`.
- Output is a live per-gate status line plus a summary table. On failure the first
  failing gate's captured output is printed (last 160 lines); the complete output is
  in `.verify/logs/<gate>.log`.
- `.verify/report.json` contains statuses, durations, exit codes, timeouts and log
  paths for every gate, including skipped ones (with the reason).
- Exit codes: `0` pass, `1` failure, `2` bad arguments/preconditions, `130` interrupted.
- `verify.mjs` never invokes itself. No gate calls `verify`.

## `scripts/mutation-check.mjs`

Real mutation testing: the harness copies the project to an isolated sandbox,
applies semantic mutants there, runs **targeted** Vitest files with `--bail=1`,
and verifies the sandbox is restored (the real tree is never touched).

### Safety

- Real mutant runs execute in `.verify/mutation-sandbox`: `src`, `tests`, and the
  Vitest/TS configs are copied, `node_modules` is symlinked, and every mutation
  (including the control) is applied only to the copy. The real working tree is
  never mutated, so parallel developers cannot be clobbered and a crash cannot
  leave mutated source behind.
- The engine still implements in-place backup/restore, used by the self-test
  fixtures and as a fallback if the sandbox cannot be created:
  - The original bytes of every touched file are written to a backup directory
    **before** mutation, with SHA-256 and mode in `manifest.json`.
  - Restore happens in a `finally` block and on `SIGINT`/`SIGTERM`/`SIGHUP`.
  - Every touched file is re-hashed after restore; any mismatch fails the run.
  - If the process is SIGKILLed, the next run finds the backup manifest and
    restores the original bytes if the file still contains the mutant. If another
    process changed the file in between, it refuses to clobber it and reports a
    conflict.
- A baseline (unmutated) run must pass for each distinct test set before a mutant
  can be classified KILLED. A broken test suite is reported as INVALID, not as
  coverage.
- The harness always runs an extra **control mutant** (append whitespace). It must
  SURVIVE; if it is killed, the harness fails because the result would be a false
  positive.
- Mutants run one at a time; no background servers or shared state are used.

### Classification and exit codes

- `KILLED` — targeted tests exit non-zero with the mutant applied.
- `SURVIVED` — tests still pass; a functional survivor fails the run.
- `PENDING` — source file or test files are not present yet.
- `INVALID` — a mutant's `find` no longer matches exactly once, a test baseline
  fails, or the source/test runner cannot start.

Exit codes: `0` all ready mutants killed + control survived; `1` survivor,
invalid mutant, control killed or harness error; `2` wiring is incomplete
(pending mutants and/or nothing runnable). Use `--allow-pending` to treat
absence of wiring as success during scaffolding. `--timeout=<ms>` changes the
per-mutant timeout (default 90 s).

Output: readable per-mutant lines, summary counts, surviving-mutant test tails,
and `.verify/mutation.json`.

### Mutant policy (`scripts/mutants.mjs`)

Each entry is:

```js
{
  id: "protocol-crc-validation-bypassed",
  file: "src/core/protocol/packet.ts",
  find: "if (storedCrc !== computedCrc) return null;", // exact once, or RegExp
  replace: "if (storedCrc !== computedCrc) { /* ... */ }",
  tests: ["tests/unit/protocol/**/*.test.ts"],
  description: "parsePacket accepts a corrupted packet",
}
```

Rules:

1. **Only add a mutant the current source actually contains.** Exact strings are
   preferred; a `RegExp` without `g`/`y` is accepted but must match exactly once.
2. Tests must assert the real contract (round trip, corruption rejection, negative
   control), not implementation details or tautologies.
3. List only the smallest test set that should kill the mutant; keep the whole run
   under ~3 minutes. Globs are expanded by the harness and must match at least one
   file. `fallbackTests` is optional and is used only when `tests` matches nothing
   (e.g. integration transports until dedicated FEC/modem unit tests land).
4. The mutant must be semantically meaningful (behaviour change), and should
   preserve syntax/types so the kill comes from a failed assertion rather than a
   parse error.
5. Do not modify test files, configs, or `package.json` to make a mutant die.

The current suite targets: CRC validation bypass, CRC endianness, chunk sequence
numbering, payload capacity enforcement, QPSK bit mapping, FEC interleave
inversion, assembler hash comparison, and sound-loopback verification.

To debug one mutant temporarily, narrow its `tests` glob or use
`--timeout=...`; remember to restore the intended test set afterwards. Never edit
a source file while mutation testing is running.

## Verifier self-test (`--self-test`)

`tests/meta/fixtures/` contains two tiny standalone projects. Each has a plain
`bun check.mjs` script (no Vitest):

- `weak/` only asserts that the module loads, so an `add()` → subtraction mutant
  must be reported **SURVIVED**.
- `strong/` asserts real addition behaviour, so the same mutant must be reported
  **KILLED**.
- A whitespace-only control mutant is run in both and must survive.

The self-test also checks the fixture bytes were restored, writes
`.verify/selftest.json`, and exits non-zero if the harness cannot distinguish the
fixtures. It does not depend on the app source.

## `scripts/e2e-browser.sh` + `scripts/e2e-browser.mjs`

The build is produced by `verify.mjs`; running the E2E directly requires
`bun run build` first. The wrapper:

1. Reuses an already-healthy server at `http://127.0.0.1:4173/` when possible.
2. Otherwise starts `bun run preview -- --port 4173 --strictPort --bypass-lock`
   in the background, waits up to 60 s for HTTP 200, and always kills it on exit
   (`trap`). `--bypass-lock` keeps verification working when another agent runs a
   preview for the same project on a different port; the server still binds
   127.0.0.1:4173. Logs go to `.verify/e2e-server.log`.
3. Runs `scripts/e2e-browser.mjs` through `ego-browser nodejs` (imported via a
   `file://` URL). Only the documented TaskSpace/Page API is used: `goto`,
   `waitForSelector`, `waitForFunction`, `click`, `fill`, `evaluate`,
   `screenshot`.

Checks:

- `app-load`: document title and `[data-testid=app-title]` are non-empty.
- `sonicdrop-api`: `window.__sonicdrop.runLoopback/getState` exist.
- `sound-loopback`: click `btn-loopback`, wait for `loopback-result` to contain
  `PASS` (generous 120 s timeout; a real modem in the browser can take a while).
- `light-loopback`: click `mode-light`, then `btn-light-loopback`, wait for
  `light-loopback-result` to contain `PASS`.
- `text-send-progress`: fill `send-textarea`, click `btn-send-text`, wait for
  `btn-stop` or numeric progress, then click stop.
- `clipboard-paste`: best effort; grants clipboard permission via CDP and skips
  (not fails) if the browser or permission policy blocks it.
- Screenshot always saved to `.verify/e2e.png`; failure DOM to
  `.verify/e2e-failure.html`; structured `E2E_RESULT {...}` is printed.

No microphone, speaker, camera or network is used. The app URL is fixed at
`http://127.0.0.1:4173/` (matching the driver). Exit codes: `0` pass, `1` browser
check failure, `2` precondition failure.

## `scripts/check-artifacts.mjs`

Standalone post-build check (after `bun run build`):

```bash
bun scripts/check-artifacts.mjs
```

Verifies `dist/index.html`, PWA service worker (`sw.js`), the web app manifest
and its 192/512 icons, the `pcm-tap.worklet.js` worklet, and bundle budgets:
3 MiB per JS/CSS file (warn at 1.5 MiB) and 6 MiB total, matching the VitePWA
precache ceiling. Writes `.verify/artifacts.json`.

## Files

```
scripts/
  verify.mjs              gate orchestrator + report
  mutation-check.mjs      mutation CLI + verifier self-test
  mutants.mjs             semantic mutant definitions
  lib/exec.mjs            child-process capture/timeout/process-group kill
  lib/mutation-engine.mjs in-place mutate/backup/restore/baseline engine
  e2e-browser.sh          preview server + ego-browser wrapper
  e2e-browser.mjs         ego-browser page script
  check-artifacts.mjs     PWA/bundle artifact check
  README.md               this file
tests/meta/fixtures/      weak/strong mutation self-test fixtures
tests/e2e/                reserved for browser E2E assets
```
