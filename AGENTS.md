# AGENTS.md — SonicDrop 2.0 Engineering Discipline

This file codifies **non-automatable engineering judgment and architectural invariants** for agents working in this repository. Rules that can be enforced mechanically live in code (`scripts/verify.mjs` and its 10 gates) — do not duplicate linter/formatter basics here.

---

## 1. What Lives in Code vs. What Lives Here

Every change must pass **`bun run verify`** (10 automated gates, zero skips):

| # | Gate | Command / Script | Enforced Invariant |
|---|---|---|---|
| 1 | `typecheck` | `bun run typecheck` | `tsc --noEmit -p tsconfig.json` (`strict: true`, zero `any`) |
| 2 | `lint` | `bun run lint` | `eslint . --max-warnings=0` |
| 3 | `unit` | `bun run test:coverage` | Vitest + `fast-check`, Istanbul `perFile` ≥ `90/90/90/85` on `src/core/**/*.ts` |
| 4 | `build` | `VITE_E2E=1 bun run build` | Vite + `vite-plugin-pwa` production bundle |
| 5 | `artifacts` | `bun run artifacts` | PWA manifest/icons, hard-enforced `sw.js` WASM + codec + worklet precache (`raptorq_bg`, `zxing_reader`, `brotli_wasm_bg`, `jpegxl/jpeg`, `pcm-tap.worklet.js`, zero duplicate URLs), size budgets, zero CDN origins, `src/vendor/**/*.js` ESM export + zero dangling `sourceMappingURL`, root MIT `LICENSE`, and zero-PII/home-path privacy scan across tracked files, `git log --all`, and local git config |
| 6 | `dev-e2e` | `bun run e2e:dev` | Live `dev:https` (`HTTPS=1 vite`) browser flows via `ego-browser`: zero-jargon consumer UI & no pre-send placeholder QR, ultrasonic TX, static & multi-frame high-entropy fountain QR, password encryption, loopbacks (`leakageDbc <= -70`), zero console/page/HTTP≥400 errors, zero Vite server log errors, `.verify/e2e-dev.png` |
| 7 | `e2e` | `bun run e2e` | Production `vite preview` via `ego-browser`: zero-jargon consumer UI & no pre-send placeholder QR, acoustic (`leakageDbc <= -70`) & optical loopbacks, ultrasonic & multi-frame fountain QR TX, CDP network/error checks, mobile `390×844` zero horizontal overflow, real CDP offline cold-reload PWA verification (`pwa-offline-reload`), `.verify/e2e.png` |
| 8 | `mutation` | `bun run mutation` | All 30 semantic mutants in `scripts/mutants.mjs` KILLED; whitespace control SURVIVES |
| 9 | `self-test` | `bun run selftest:verifier` | Proves mutation harness distinguishes weak vs. strong test fixtures |
| 10 | `shipping` | `scripts/check-shipping-build.mjs` | Rebuilds without `VITE_E2E` and asserts zero `__sonicdrop` in `dist/assets/*.js` |

**Discipline:** Never rely on LLM memory for what can be enforced in code. Whenever a real bug escapes into `dev`, `build`, or runtime, add a targeted unit test, mutant, artifact check, or E2E assertion before closing the fix.

---

## 2. Zero-Human-Intervention Verification

- Never declare a task complete or instruct the user to run a command (especially `bun run dev:https`, `bun run dev`, or `bun run preview`) unless that **exact mode** has been exercised end-to-end via `bun run verify` (`dev-e2e` for Vite dev HTTPS + `e2e` for production preview).
- For any UI or layout change, inspect the captured screenshots (`.verify/e2e-dev.png` and `.verify/e2e.png`) rather than assuming DOM assertions imply visual quality.
- Always test multi-frame Fountain QR with **high-entropy incompressible payloads (≥ 1500 B)** — repeated strings compress below the single-frame static QR threshold (`680 B`) and silently bypass RaptorQ!

---

## 3. Wheel-First Architecture & Vite Dev/Build Gotchas

- **Prefer mature offline WASM/ESM libraries** (`@vpalmisano/ggwave`, `zxing-wasm`, `uqr`, `base45-ts`, `brotli-wasm`, `jpegxl`, `fflate`, `raptorq`) and native platform APIs (`createImageBitmap` + `OffscreenCanvas.convertToBlob` in `src/workers/pipeline.worker.ts` for opt-in lossy image compression); never hand-roll DSP modems, FEC, or QR codecs.
- **Unified, extensible core decision engine (`src/core/decision/`)**: Format classification (`classifyFormat`: magic bytes > MIME > extension > kind), compression codec selection, lossless-by-default / explicit-lossy policy, and pre-pack/post-pack transport + optical density selection MUST go through `defaultDecisionEngine` / `decideTransfer` (immutable `.extend(...)` rule plugins with priority ordering) rather than duplicated ad-hoc `if/else` trees in UI or pipeline code.
- **Evidence-based lossless compression stack (`bun run bench:compression`)**: Default wire compression is 100% bit-exact lossless — `brotli-wasm` (`Q6` `<= 1 KiB`, `Q9` `> 1 KiB`, streaming `DecompressStream` bomb guard) for general payloads, `jpegxl/jpeg` (`effort: 3`) for 100% bit-exact SHA-256 lossless JPEG recompression (`SD3` flag `0x20`), and `fflate` for ZIP bundling & backwards-compatible deflate decode (`SD3` flag `0x01`).
- **Off-main-thread pipeline & adaptive optical density**: Heavy payload packing/unpacking, RaptorQ fountain scheduling, and opt-in image compression run inside `src/workers/pipeline.worker.ts` with `Transferable` buffers; optical density auto-scales via `recommendOpticalDensity(payloadBytes, viewportWidthPx)` (`robust` 320 B @ 8 fps → `balanced` 640 B @ 12 fps → `turbo` 1096 B @ 12 fps on wide screens).
- **Zero third-party CDNs & deduplicated offline PWA precache**: Both `plugins` and `worker.plugins` in `vite.config.ts` MUST run `stripZxingCdnPlugin()`. Keep `includeManifestIcons: false` and `workbox.globPatterns` including `.mjs` + `.wasm` without duplicating entries in `includeAssets`; `scripts/check-artifacts.mjs` hard-fails on duplicate precache URLs or missing `raptorq_bg*.wasm` / `zxing_reader*.wasm` / `brotli_wasm_bg*.wasm` / `jpeg*.mjs` / `pcm-tap.worklet.js`, and `scripts/e2e-browser.mjs` verifies a true CDP offline cold-reload + offline optical loopback.
- **Open-source privacy hygiene**: Root `LICENSE` (MIT) must stay present, and `scripts/check-artifacts.mjs` enforces zero personal handles or local home-directory paths across all tracked files, `git log --all`, and local git config.
- **Vendor module split**:
  - `src/vendor/*.js` MUST be native ESM (`export default` / `export `) with **no dangling `//# sourceMappingURL=`** (Vite dev throws transform/sourcemap errors on UMD or missing `.map` files; enforced by `check-artifacts.mjs`).
  - `public/vendor/*.js` stays UMD for Web Worker `importScripts`.
- **Vite `optimizeDeps` rule**:
  - UMD/CJS packages with inlined WASM (`@vpalmisano/ggwave`) go in `optimizeDeps.include` so esbuild wraps them into valid ESM for Vite dev.
  - Native ESM packages that load `.wasm` via `?url` or `new URL(..., import.meta.url)` (`zxing-wasm`, `raptorq`, `brotli-wasm`, `jpegxl`) go in `optimizeDeps.exclude` so Vite does not break relative WASM asset paths.

---

## 4. Acoustic Inaudibility & Reliability Non-Negotiables

- **Carrier floor ≥ 18.5 kHz** (default `ultra-silent`: `18.56–19.27 kHz`, `bin = 396`, `MT_FASTEST` single-tone zero-IMD for optimal real-room tweeter/mic SNR while staying strictly inaudible). Never use default `ggwave` `ULTRASOUND_*` protocols (they start at `15.0 kHz`).
- **Speaker-linear drive & shaping**:
  - `ggwave` drive volume hard-capped to `[5, 25]` (`clampSafeVolume`, default `24` for single-tone `ultra-silent`).
  - 20 ms Hann fade-in/out anchored to actual non-zero burst edges (`applyBurstEnvelope`).
  - Zero-phase 4th-order Butterworth HPF (`fMin - 500 Hz`) + strictly linear peak ceiling `<= 0.35` (`applyUltrasonicHighPass`).
  - Hard CI spectral gate: digital leakage below `17.5 kHz` MUST remain **`<= -70 dBc`** across all 4 profiles (`measureAudibleLeakageDb`).
- **RX fan-noise & speech immunity**: `UltrasonicReceiver` runs a stateful streaming 4th-order Butterworth HPF at `17.5 kHz` + gentle band-limited RMS soft AGC (`UltrasonicRxFilter`) before `ggwave.decode()` so ambient laptop fans/speech cannot drown out weak room signals.
- **Zero-stall acoustic framing & half-duplex silent ACK**:
  - Plain short text (`<= 57 B` compressed) travels in **1 single unfragmented frame** (`SHORT_TEXT_MAGIC = 0x55` `32 B` or `STD_TEXT_MAGIC = 0x56` `64 B`).
  - Larger acoustic payloads (`58..512 B`, `ACOUSTIC_HARD_CAP_BYTES = 512`) travel via self-contained `64 B` indexed chunks + XOR parity (`CHUNK_FRAME_MAGIC = 0x43`, `PARITY_FRAME_MAGIC = 0x58`, `AcousticChunkAssembler`) with zero 2-part fragmentation cliff.
  - **4-byte (`1.024 s`) silent half-duplex ACK**: Receiver emits a 4-byte CRC8-protected ACK (`ACK_FRAME_MAGIC = 0x41`, `ACK_FRAME_BYTES = 4`, `<= -70 dBc` below `17.5 kHz`) carrying the 16-bit `computeAcousticAckTag` upon verified receipt; non-iOS senders with mic permission already granted listen silently in a 2.0 s inter-round quiet gap (zero permission popups) and transition to confirmed delivery (`send-acknowledged`) on match.
- **NEVER reintroduce audible preflight tones or UI beeps**.
- **`@vpalmisano/ggwave@0.4.3-2` WASM invariants**:
  - Fixed-length hard ceiling is **`64 B`** (`STD_FRAME_BYTES = 64`; `65..96 B` trap in WASM).
  - Instance pool ceiling is `kMaxInstances = 4` (keep default RX to 3 slots so slot #4 remains free for loopback TX).
  - Always set `GGWAVE_OPERATING_MODE_USE_DSS`, copy Embind views immediately before WASM heap mutation, and feed RX in `>= 4096`-sample chunks for `44.1 kHz` hardware support.

---

## 5. Consumer-First Minimalism & Zero-Jargon UX

- **No technical jargon or tuning knobs in consumer UI**: Never surface `kHz`, `dBc`, `Base45`, `RaptorQ`, `ZXing`, `WASM`, `AES-256-GCM`, `SHA-256`, `dBFS`, `SNR`, `fps`, `QR v`, frequency/volume/density pickers, or spectrum graphs on the main Send/Receive screens (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`). Diagnostics live strictly inside the collapsed `advanced-diagnostics` disclosure in Settings.
- **No pre-send placeholder QR**: Never render `[data-testid=qr-canvas]` on the Send tab before the user actively starts sending (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`).
- **Always show sending content preview**: Active Acoustic and Optical sending cards MUST display `[data-testid=sending-preview]` with the current payload summary so the user can always see what is being transmitted (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`).
- **Lossless-by-default & explicit lossy consent (NEVER silently alter user intent)**: `settings.autoCompress` MUST default to `false`. Selecting any image `<= 4 MB` defaults strictly to lossless original (`img-mode-original`, sending exact raw bytes); switching to lossy fast mode (`img-mode-fast`) requires an explicit user tap and displays a visible lossy warning (`lossy-notice`). Selecting an image `> 4 MB` (up to `25 MB`) MUST keep `btn-send` disabled until the user explicitly confirms lossy conversion via `btn-confirm-lossy`.

---

## 6. Strict Quality & Honest Reporting

- **Never relax an assertion, lint rule, coverage threshold, or mutant to make a check pass.**
- Report only **actually measured** results with exact conditions (commit/working tree, OS, Bun version, exact command) and explicitly state what the measurement does **not** cover (e.g., physical speaker→mic over-air acoustics or physical smartphone camera scanning).

---

## 7. Staged Git Commits ("持续阶段性提交")

- Commit at each **verified milestone** (`bun run verify` green): keep commits atomic, focused, and cleanly described so history is easy to audit or bisect.
- Do not accumulate large uncommitted diffs spanning unrelated phases.
- **Never `git push` to a remote** unless explicitly requested by the user.
