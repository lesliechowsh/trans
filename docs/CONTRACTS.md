# 光传 Trans — Engineering Contract

Trans (光传) transfers clipboard text, images, files, and multi-file ZIP bundles between a phone and a computer using **high-speed static and RFC 6330 fountain QR codes** (screen → camera). It is a pure offline-capable PWA with zero servers and zero CDN runtime dependencies.

## Product & Architecture Rules

- **Zero network payload path**: Payload bytes never leave the two nearby devices. All WASM codecs (`zxing-wasm`, `raptorq`, `brotli-wasm`, `jpegxl`) are self-hosted and precached in Workbox (`dist/sw.js`).
- **Mature wheels, no hand-rolled crypto/codecs**:
  - Optical RX: `zxing-wasm/reader` (`3.1.8`, C++ ZXing-C++ WASM in Web Worker, + native `BarcodeDetector` fast-path)
  - Optical TX: `uqr` (`0.1.3`, zero-dep QR matrix generator) + `base45-ts` (`1.0.3`, RFC 9285 Alphanumeric Mode)
  - Fountain link layer: `raptorq` (`1.7.24`, RFC 6330 Rust WASM, single `.wasm` asset)
  - Compression & bundling: `brotli-wasm` (`3.0.1`, Q6/Q9 general lossless + streaming bomb guard), `jpegxl` (`8.5.0`, `jpegxl/jpeg` effort 3 bit-exact lossless JPEG recompression), `fflate` (`0.8.3`, ZIP bundling & backwards-compatible raw deflate/inflate)
  - E2E encryption: native WebCrypto (`crypto.subtle` PBKDF2-SHA256 + AES-256-GCM)
  - Hashing & framing: `@noble/hashes` (SHA-256), `crc-32` (IEEE 802.3)
- **Strict TypeScript (`strict: true`, zero `any`)**: Everything under `src/core/**` is pure, DOM-free TypeScript runnable in browsers, Web Workers, and Node/Vitest.

---

## 1. Unified Extensible Core Decision Engine (`src/core/decision/`) & v3 Pipeline (`src/core/pipeline/`)

- **Single-source pure decision engine (`src/core/decision/`)**:
  - `formats.ts`: Pure zero-DOM `classifyFormat` with strict precedence **Magic Bytes > MIME > Extension > PayloadKind > Fallback** across 16 categories (`text`, `code`, `svg`, `jpeg`, `png`, `webp`, `gif`, `heic`, `bmp`, `pdf`, `office`, `archive`, `audio`, `video`, `wasm`, `binary`). `svg` is classified as compressible vector (`isRasterImage: false`) so it is never lossily rasterized.
  - `rules.ts` & `engine.ts`: Priority-ordered pluggable rule contracts (`CompressionRule`, `LossyPolicyRule`, `TransportRule`), immutable `DecisionEngine.extend(...)` for custom extensions, and `decideTransfer(input)` producing `{ format, compression, lossyPolicy, transport, trace }` shared identically by `packPayload`, `SendView.tsx`, and `engine.ts`.

All payloads pass through one shared pipeline before entering optical framing:

```
raw input (text | image | file | bundle)
  → optional ZIP bundling (bundleFiles, path-traversal sanitization)
  → 100% bit-exact smart lossless compression:
      • JPEG magic/MIME → jpegxl/jpeg (effort 3, bit-exact SHA-256 restore, adopted if < 95%)
      • compressible payloads → brotli-wasm (Q6 <= 1 KiB, Q9 > 1 KiB, fallback fflate, adopted if < 95%)
      • incompressible containers (PNG/WebP/HEIC/ZIP/7z/Office/PDF/AV) → skipped
  → optional E2E encryption (PBKDF2-SHA256 100k iters + 16B salt + 12B IV + AES-256-GCM)
  → compact "SD3" binary envelope + trailing 32-byte SHA-256 of unencrypted raw payload
```

### Wire Layout (`envelope.ts`)

```
Offset     Size   Field
0..3       3      Magic "SD3" (0x53 0x44 0x33)
3          1      Version = 0x01
4          1      Flags:
                    bit 0 (0x01): fflate deflate compressed
                    bit 1 (0x02): AES-256-GCM encrypted
                    bits 2..3   : kind (0=text, 1=image, 2=file, 3=bundle)
                    bit 4 (0x10): brotli-wasm compressed
                    bit 5 (0x20): jpegxl/jpeg bit-exact lossless JPEG recompressed
                    bits 6..7   : reserved (must be 0; at most one compression bit may be set)
5..7       2      headerLen (u16 big-endian)
7..7+H     H      UTF-8 JSON metadata { n?: name, m?: mime, c?: fileCount, o: originalBytes, t: createdAt }
7+H..N-32  B      Body bytes (raw / compressed / [16B salt][12B iv][ciphertext+16B tag])
N-32..N    32     Raw 32-byte SHA-256 digest of unencrypted raw payload
```

### Safety & Security Guards

- **Lossless-by-default & explicit lossy consent (`SendView.tsx`, `store.ts`)**: `settings.autoCompress` defaults to `false`; `<= 4 MiB` raster images always default to lossless original (`img-mode-original`, with transparent bit-exact `jxl-jpeg` wire compression for JPEGs); opt-in lossy (`img-mode-fast`) shows an explicit quality-reduction warning, and `> 4 MiB` raster images keep `btn-send` disabled until the user explicitly confirms via `btn-confirm-lossy`.
- **Decompression bomb guards (`compress.ts`, `wasm-codecs.ts`)**: `safeInflate` (4 KiB `fflate.Inflate` slices), `safeDecompressBrotli` (4 KiB `DecompressStream` slices), and `decompressJxlJpeg` all throw `DecompressionLimitError` if output exceeds `MAX_DECOMPRESSED_BYTES` (`16 MiB`).
- **ZIP bomb & path-traversal guard (`bundle.ts`)**: `safeFileName` strips `..`/`.` segments, leading slashes, Windows drive prefixes, NUL/control bytes, and forbidden punctuation; `unbundleFiles` caps both declared and actual extracted bytes at `16 MiB` and file count at `1000` (`BundleLimitError`).
- **Passphrase encryption (`crypto.ts`)**: `inspectEnvelope(bytes)` reveals `needsPassphrase` and public metadata without decrypting; `unpackPayload` throws `PassphraseRequiredError` when missing and `WrongPassphraseError` on bad passphrase or tampered ciphertext/tag.
- **Optical advisor (`advisor.ts`)**: Selects adaptive density via `recommendOpticalDensity` and switches cleanly between `static-qr` (`<= preset.singleFrameMaxBytes`) and `fountain-qr`.

---

## 2. Parameterized-MTU RFC 6330 Fountain Link Layer (`src/core/fountain/`)

- **Single `.wasm` loading (`raptorq.ts`)**: `ensureRaptorQ()` loads `raptorq/raptorq_bg.wasm?url` via `init()` in browsers/Workers and reads `raptorq/raptorq_bg.wasm` via `initSync()` in Node/Vitest. Hot-path decoders guard with synchronous `assertRaptorQReady()`.
- **Per-preset aligned MTU (`alignFountainMtu`)**: Every MTU is validated in `[64, 1312]` and aligned down to an 8-byte multiple (`FOUNTAIN_MTU_PRESETS`: `opticalRobust: 320`, `opticalBalanced: 640`, `opticalTurbo: 1096`, `default: 1312`).
- **Standard v2 Packet**: 20-byte big-endian header (`"SD"`, ver `2`, type `1=manifest | 2=symbol`, `msgId` u32, `transferLength` u32, `mtu` u16, `payloadLen` u16, IEEE CRC32) + payload (`<= 1317 B`). `FountainMessage.fromEnvelope(bytes, { mtu })` wraps v3 envelopes; `FountainAssembler` supports out-of-order, duplicates, symbols-before-manifest, `MAX_ACTIVE_MESSAGES = 8`, and SHA-256 verification.

---

## 3. High-Speed Optical Transport (`src/core/optical/`, `src/optical/`, `src/workers/optical-rx.worker.ts`)

- **Strict RFC 9285 Base45 (`base45.ts`)**: Maps 1:1 to QR Alphanumeric Mode (8.25 bits/byte, +3.1% overhead vs +33.3% for base64url) with canonical round-trip validation rejecting `base45-ts` overflow sequences (`"ZZZ"`).
- **SD2 Wire Framing (`framing.ts`)**:
  - `"SD2S:" + base45(envelope || crc32_be)`: Single-frame static QR fast-path (non-flashing crisp QR for short payloads up to `singleFrameMaxBytes`).
  - `"SD2F:" + base45(fountainPacket)`: Multi-frame RaptorQ fountain droplet.
- **Adaptive Density Presets (`presets.ts`)**:
  - `robust` (`<= 1 KiB`): `mtu = 320`, `8 fps`, `ecc = "L"`, `border = 4`, `singleFrameMaxBytes = 340`
  - `balanced` (`1–32 KiB`, or `> 32 KiB` on phone viewports `< 500 px`): `mtu = 640`, `12 fps`, `ecc = "L"`, `border = 4`, `singleFrameMaxBytes = 680` (`~6.5 KB/s` net)
  - `turbo` (`> 32 KiB` on wide screens `>= 500 px`): `mtu = 1096`, `12 fps`, `ecc = "L"`, `border = 4`, `singleFrameMaxBytes = 1140` (`~11.2 KB/s` net)
- **Off-Main-Thread Pipeline & Native Image Compression (`src/workers/pipeline.worker.ts`, `src/optical/image-compress.ts`, `src/optical/pipeline-client.ts`)**:
  - `compressImageFast` accepts source images up to `25 MiB` (`MAX_IMAGE_SOURCE_BYTES`) and adaptively transcodes via `createImageBitmap` + `OffscreenCanvas.convertToBlob` (`image/webp` with automatic `image/jpeg` fallback, step-down `maxEdge: 1440 → 1080`, `q: 0.78 → 0.62 → 0.48`) targeting `<= 80 KiB` (`FAST_IMAGE_TARGET_BYTES`), never exceeding original size.
  - `packPayloadOffThread`, `unpackPayloadOffThread`, `buildOpticalFramesOffThread`, and `compressImageOffThread` execute in `pipeline.worker.ts` with `Transferable` buffers and fall back directly when `Worker` is unavailable.
- **Zero-jank TX & RX (`src/optical/`)**:
  - TX (`OpticalTransmitter`): synchronous `uqr` matrix + single batched `Path2D` canvas draw (`#000000` on `#FFFFFF`), static mode renders once with zero `rAF` churn; never rendered before user starts sending.
  - RX (`OpticalScanner`): `video.requestVideoFrameCallback` → native `BarcodeDetector` fast-path with automatic fallback to `optical-rx.worker.ts` (`zxing-wasm/reader`, self-hosted `.wasm` via `?url`) both when unsupported and after 20 consecutive native miss frames, emitting live AR `QuadPosition` corners.
  - Pro camera controls (`camera.ts`, multi-lens switching, capability-gated torch/zoom, continuous focus) + `WakeLockManager` (`wakelock.ts`).

---

## 4. Verification Gates (`bun run verify`)

All 10 automated gates run via `bun run verify` (see [`AGENTS.md`](../AGENTS.md) for engineering discipline & non-automatable invariants):

1. `bun run typecheck`: `tsc --noEmit -p tsconfig.json`
2. `bun run lint`: `eslint . --max-warnings=0`
3. `bun run test:coverage`: Vitest + `fast-check` with `istanbul` per-file thresholds (`src/core/**/*.ts`: lines ≥ 90%, statements ≥ 90%, functions ≥ 90%, branches ≥ 85%)
4. `bun run build`: Vite + `vite-plugin-pwa` (strips unused `zxing-wasm` CDN string in both main & worker pipelines via `stripZxingCdnPlugin`)
5. `bun run artifacts`: `scripts/check-artifacts.mjs` (manifest, icons, hard-enforced `sw.js` `raptorq_bg*.wasm` + `zxing_reader*.wasm` + `brotli_wasm_bg*.wasm` + `jpeg*.mjs` precache with zero duplicate URLs, size budgets, zero third-party CDN origins, `src/vendor/**/*.js` native ESM export + zero dangling `sourceMappingURL`, root MIT `LICENSE`, and zero-PII/home-path privacy scan across tracked files, `git log --all`, and local git config)
6. `bun run e2e:dev`: `scripts/e2e-dev.sh` + `scripts/e2e-dev.mjs` via `ego-browser` against live `HTTPS=1 vite` (`dev:https` static & high-entropy multi-frame fountain QR, AES-256-GCM passphrase flow, optical loopback, zero console/page/HTTP≥400 errors, zero Vite server log errors, `.verify/e2e-dev.png`)
7. `bun run e2e`: `scripts/e2e-browser.sh` + `scripts/e2e-browser.mjs` via `ego-browser` against production `vite preview` (verifies `optical-loopback`, static & multi-frame fountain QR TX, 2-tab Send/Receive flow, mobile `390×844` zero horizontal overflow, real CDP offline cold-reload + offline optical loopback via `pwa-offline-reload`, zero console/page/HTTP≥400 errors, `.verify/e2e.png`)
8. `bun run mutation`: `scripts/mutation-check.mjs` + `scripts/mutants.mjs` (22 semantic mutants across optical, pipeline, decision engine, and fountain invariants must all be KILLED; whitespace control mutant must SURVIVE)
9. `bun run selftest:verifier`: proves mutation harness distinguishes weak vs strong tests
10. `shipping`: `scripts/check-shipping-build.mjs` rebuilds without `VITE_E2E` and asserts zero `__sonicdrop` references in `dist/assets/*.js`
