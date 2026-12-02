# Contributing to SonicDrop

Thank you for your interest in contributing to SonicDrop!

## Development Setup

SonicDrop uses [Bun](https://bun.sh/) (`>= 1.2`) and TypeScript (`strict: true`, zero `any`).

```bash
bun install
bun run dev          # Local dev server (http://localhost:5173)
bun run dev:https    # Self-signed HTTPS dev server (needed for phone mic/camera testing)
```

## Verification Gates

Before opening a pull request, run the portable CI suite locally:

```bash
bun run verify:ci
```

`verify:ci` runs 8 sequential gates:
1. `typecheck` — `tsc --noEmit -p tsconfig.json`
2. `lint` — `eslint . --max-warnings=0`
3. `unit` — Vitest + `fast-check` with Istanbul `perFile` coverage `>= 90/90/90/85` across `src/core/**/*.ts`
4. `build` — Vite + `vite-plugin-pwa` production build
5. `artifacts` — Workbox WASM/codec/worklet precache verification, size budgets, zero CDN check, and git privacy check
6. `mutation` — Semantic mutant suite (all mutants must be KILLED; whitespace control must SURVIVE)
7. `self-test` — Mutation harness self-test
8. `shipping` — Rebuilds without `VITE_E2E` and confirms debug hooks are excluded

If your change affects compression or file handling, also run:

```bash
bun run bench:compression
```

If `ego-browser` is installed in your environment, `bun run verify` runs all 10 gates including `dev-e2e` and `e2e`.

## Architectural Invariants

1. **Pure DOM-free core (`src/core/`)**: Keep protocol, fountain coding, acoustic DSP, optical framing, pipeline, and decision logic free of DOM/Node-specific APIs so they run identically in browsers, Web Workers, and Vitest.
2. **Single-source extensible decision engine (`src/core/decision/`)**: Add new format classifications, lossless codec rules, or transport rules via `DecisionEngine.extend(...)` rather than duplicating `if/else` trees across UI and pipeline code.
3. **100% lossless default & explicit lossy consent**: Never silently transcode or downscale user payloads. Any lossy operation must require explicit user confirmation.
4. **Zero-jargon consumer UI**: Main Send/Receive screens must remain accessible to non-technical users without exposed RF/codec jargon or pre-send placeholder QR codes.
5. **Zero third-party CDNs & honest gates**: All WASM assets must remain self-hosted (`optimizeDeps.exclude` for native ESM `.wasm` loaders, `include` for UMD/inlined-WASM packages). Never relax assertions, lint rules, coverage thresholds, or mutants to make a check pass.

See [AGENTS.md](./AGENTS.md) and [docs/CONTRACTS.md](./docs/CONTRACTS.md) for detailed module contracts.
