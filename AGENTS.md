# AGENTS.md — 光传 Trans Engineering Discipline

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
| 5 | `artifacts` | `bun run artifacts` | PWA manifest/icons, hard-enforced `sw.js` WASM + codec precache (`raptorq_bg`, `zxing_reader`, `brotli_wasm_bg`, `jpeg*.mjs`, zero duplicate URLs), size budgets, zero CDN origins, `src/vendor/**/*.js` ESM export + zero dangling `sourceMappingURL`, root MIT `LICENSE`, and zero-PII/home-path privacy scan across tracked files, `git log --all`, and local git config |
| 6 | `dev-e2e` | `bun run e2e:dev` | Live `dev:https` (`HTTPS=1 vite`) browser flows via `ego-browser`: zero-jargon consumer UI, no pre-send placeholder QR, static & multi-frame high-entropy fountain QR, password encryption, optical loopback, zero console/page/HTTP≥400 errors, zero Vite server log errors, `.verify/e2e-dev.png` |
| 7 | `e2e` | `bun run e2e` | Production `vite preview` via `ego-browser`: zero-jargon consumer UI, no pre-send placeholder QR, optical loopback, static & multi-frame fountain QR TX, CDP network/error checks, mobile `390×844` zero horizontal overflow, real CDP offline cold-reload PWA verification (`pwa-offline-reload`), `.verify/e2e.png` |
| 8 | `mutation` | `bun run mutation` | All 22 semantic mutants in `scripts/mutants.mjs` KILLED; whitespace control SURVIVES |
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

- **Prefer mature offline WASM/ESM libraries** (`zxing-wasm`, `uqr`, `base45-ts`, `brotli-wasm`, `jpegxl`, `fflate`, `raptorq`) and native platform APIs (`createImageBitmap` + `OffscreenCanvas.convertToBlob` in `src/workers/pipeline.worker.ts` for opt-in lossy image compression); never hand-roll FEC or QR codecs.
- **Unified, extensible core decision engine (`src/core/decision/`)**: Format classification (`classifyFormat`: magic bytes > MIME > extension > kind), compression codec selection, lossless-by-default / explicit-lossy policy, and pre-pack/post-pack optical framing + density selection MUST go through `defaultDecisionEngine` / `decideTransfer` (immutable `.extend(...)` rule plugins with priority ordering) rather than duplicated ad-hoc `if/else` trees in UI or pipeline code.
- **Evidence-based lossless compression stack (`bun run bench:compression`)**: Default wire compression is 100% bit-exact lossless — `brotli-wasm` (`Q6` `<= 1 KiB`, `Q9` `> 1 KiB`, streaming `DecompressStream` bomb guard) for general payloads, `jpegxl/jpeg` (`effort: 3`) for 100% bit-exact SHA-256 lossless JPEG recompression (`SD3` flag `0x20`), and `fflate` for ZIP bundling & backwards-compatible deflate decode (`SD3` flag `0x01`).
- **Off-main-thread pipeline & adaptive optical density**: Heavy payload packing/unpacking, RaptorQ fountain scheduling, and opt-in image compression run inside `src/workers/pipeline.worker.ts` with `Transferable` buffers; optical density auto-scales via `recommendOpticalDensity(payloadBytes, viewportWidthPx)` (`robust` 320 B @ 8 fps → `balanced` 640 B @ 12 fps → `turbo` 1096 B @ 12 fps on wide screens).
- **Zero third-party CDNs & deduplicated offline PWA precache**: Both `plugins` and `worker.plugins` in `vite.config.ts` MUST run `stripZxingCdnPlugin()`. Keep `includeManifestIcons: false` and `workbox.globPatterns` including `.mjs` + `.wasm` without duplicating entries in `includeAssets`; `scripts/check-artifacts.mjs` hard-fails on duplicate precache URLs or missing `raptorq_bg*.wasm` / `zxing_reader*.wasm` / `brotli_wasm_bg*.wasm` / `jpeg*.mjs`, and `scripts/e2e-browser.mjs` verifies a true CDP offline cold-reload + offline optical loopback.
- **Subpath-safe PWA assets**: `vite.config.ts` normalizes `VITE_BASE_PATH` for GitHub Pages (`/trans/`) and keeps manifest icon paths relative so icons and SW precache work at any mount path.
- **Open-source privacy hygiene**: Root `LICENSE` (MIT) must stay present, and `scripts/check-artifacts.mjs` enforces zero personal handles or local home-directory paths across all tracked files, `git log --all`, and local git config.
- **Vite `optimizeDeps` rule**:
  - Native ESM packages that load `.wasm` via `?url` or `new URL(..., import.meta.url)` (`zxing-wasm`, `raptorq`, `brotli-wasm`, `jpegxl`) go in `optimizeDeps.exclude` so Vite does not break relative WASM asset paths.

---

## 4. Consumer-First Minimalism & Zero-Jargon UX

- **No technical jargon or tuning knobs in consumer UI**: Never surface `kHz`, `dBc`, `Base45`, `RaptorQ`, `ZXing`, `WASM`, `AES-256-GCM`, `SHA-256`, `dBFS`, `SNR`, `fps`, `QR v`, density pickers, or low-level telemetry on the main Send/Receive screens (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`). Diagnostics live strictly inside the collapsed `advanced-diagnostics` disclosure in Settings.
- **No pre-send placeholder QR**: Never render `[data-testid=qr-canvas]` on the Send tab before the user actively starts sending (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`).
- **Always show sending content preview**: Active sending cards MUST display `[data-testid=sending-preview]` with the current payload summary so the user can always see what is being transmitted (enforced mechanically by `e2e-dev.mjs` and `e2e-browser.mjs`).
- **Lossless-by-default & explicit lossy consent (NEVER silently alter user intent)**: `settings.autoCompress` MUST default to `false`. Selecting any raster image `<= 4 MB` defaults strictly to lossless original (`img-mode-original`, sending exact raw bytes); switching to lossy fast mode (`img-mode-fast`) requires an explicit user tap and displays a visible lossy warning (`lossy-notice`). Selecting a raster image `> 4 MB` (up to `25 MB`) MUST keep `btn-send` disabled until the user explicitly confirms lossy conversion via `btn-confirm-lossy`. Vector `.svg` images never run through lossy rasterization.

---

## 5. Strict Quality & Honest Reporting

- **Never relax an assertion, lint rule, coverage threshold, or mutant to make a check pass.**
- Report only **actually measured** results with exact conditions (commit/working tree, OS, Bun version, exact command) and explicitly state what the measurement does **not** cover (e.g., physical smartphone camera scanning of another display).

---

## 6. Staged Git Commits ("持续阶段性提交")

- Commit at each **verified milestone** (`bun run verify` green): keep commits atomic, focused, and cleanly described so history is easy to audit or bisect.
