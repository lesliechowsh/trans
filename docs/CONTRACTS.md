# SonicDrop 2.0 — Engineering Contract

SonicDrop transfers clipboard text, images, files, and multi-file ZIP bundles between
a phone and a computer using **truly-inaudible ultrasound** (speaker → microphone) or
**high-speed animated QR** (screen → camera). It is a single offline-capable PWA with
zero servers and zero CDN runtime dependencies.

## Product & Architecture Rules

- **Zero network payload path**: Payload bytes never leave the two nearby devices. All
  WASM codecs (`@vpalmisano/ggwave`, `zxing-wasm`, `raptorq`) are self-hosted and
  precached in Workbox (`dist/sw.js`).
- **Mature wheels, no hand-rolled crypto/codecs**:
  - Acoustic PHY: `@vpalmisano/ggwave` (`0.4.3-2`, C++ Emscripten WASM, non-coherent FSK + RS ECC)
  - Optical RX: `zxing-wasm/reader` (`3.1.8`, C++ ZXing-C++ WASM in Web Worker, + native `BarcodeDetector` fast-path)
  - Optical TX: `uqr` (`0.1.3`, zero-dep QR matrix generator) + `base45-ts` (`1.0.3`, RFC 9285 Alphanumeric Mode)
  - Fountain link layer: `raptorq` (`1.7.24`, RFC 6330 Rust WASM, single `.wasm` asset)
  - Compression & bundling: `brotli-wasm` (`3.0.1`, Q6/Q9 general lossless + streaming bomb guard), `jpegxl` (`8.5.0`, `jpegxl/jpeg` effort 3 bit-exact lossless JPEG recompression), `fflate` (`0.8.3`, ZIP bundling & backwards-compatible raw deflate/inflate)
  - E2E encryption: native WebCrypto (`crypto.subtle` PBKDF2-SHA256 + AES-256-GCM)
  - Hashing & framing: `@noble/hashes` (SHA-256), `crc-32` (IEEE 802.3), `fft.js` (Welch PSD & live spectrum)
- **Strict TypeScript (`strict: true`, zero `any`)**: Everything under `src/core/**` is pure,
  DOM-free TypeScript runnable in browsers, Web Workers, and Node/Vitest.

---

## 1. Unified Extensible Core Decision Engine (`src/core/decision/`) & v3 Pipeline (`src/core/pipeline/`)

- **Single-source pure decision engine (`src/core/decision/`)**:
  - `formats.ts`: Pure zero-DOM `classifyFormat` with strict precedence **Magic Bytes > MIME > Extension > PayloadKind > Fallback** across 16 categories (`text`, `code`, `svg`, `jpeg`, `png`, `webp`, `gif`, `heic`, `bmp`, `pdf`, `office`, `archive`, `audio`, `video`, `wasm`, `binary`). `svg` is classified as compressible vector (`isRasterImage: false`) so it is never lossily rasterized.
  - `rules.ts` & `engine.ts`: Priority-ordered pluggable rule contracts (`CompressionRule`, `LossyPolicyRule`, `TransportRule`), immutable `DecisionEngine.extend(...)` for custom extensions, and `decideTransfer(input)` producing `{ format, compression, lossyPolicy, transport, trace }` shared identically by `packPayload`, `SendView.tsx`, and `engine.ts`.

All payloads pass through one shared pipeline before entering either physical transport:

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
7+H..N-32  B      Body bytes (raw / deflated / [16B salt][12B iv][ciphertext+16B tag])
N-32..N    32     Raw 32-byte SHA-256 digest of unencrypted raw payload
```

### Safety & Security Guards

- **Lossless-by-default & explicit lossy consent (`SendView.tsx`, `store.ts`)**: `settings.autoCompress` defaults to `false`; `<= 4 MiB` images always default to lossless original (`img-mode-original`, with transparent bit-exact `jxl-jpeg` wire compression for JPEGs); opt-in lossy (`img-mode-fast`) shows an explicit quality-reduction warning, and `> 4 MiB` images keep `btn-send` disabled until the user explicitly confirms via `btn-confirm-lossy`.
- **Decompression bomb guards (`compress.ts`, `wasm-codecs.ts`)**: `safeInflate` (4 KiB `fflate.Inflate` slices), `safeDecompressBrotli` (4 KiB `DecompressStream` slices), and `decompressJxlJpeg` all throw `DecompressionLimitError` if output exceeds `MAX_DECOMPRESSED_BYTES` (`16 MiB`).
- **ZIP bomb & path-traversal guard (`bundle.ts`)**: `safeFileName` strips `..`/`.` segments, leading slashes, Windows drive prefixes, NUL/control bytes, and forbidden punctuation; `unbundleFiles` caps both declared and actual extracted bytes at `16 MiB` and file count at `1000` (`BundleLimitError`).
- **Passphrase encryption (`crypto.ts`)**: `inspectEnvelope(bytes)` reveals `needsPassphrase` and public metadata without decrypting; `unpackPayload` throws `PassphraseRequiredError` when missing and `WrongPassphraseError` on bad passphrase or tampered ciphertext/tag.
- **Transport advisor (`advisor.ts`)**:
  - `<= 120 B` compressed → recommends `acoustic` (hands-free sweet spot)
  - `121..512 B` compressed → recommends `optical` (`acousticAllowed: true`)
  - `> 512 B` compressed → recommends `optical` (`acousticAllowed: false`, hard cap `512 B`)

---

## 2. Parameterized-MTU RFC 6330 Fountain Link Layer (`src/core/fountain/`)

- **Single `.wasm` loading (`raptorq.ts`)**: `ensureRaptorQ()` loads `raptorq/raptorq_bg.wasm?url` via `init()` in browsers/Workers and reads `raptorq/raptorq_bg.wasm` via `initSync()` in Node/Vitest. Hot-path decoders guard with synchronous `assertRaptorQReady()`.
- **Per-transport aligned MTU (`alignFountainMtu`)**: Every MTU is validated in `[64, 1312]` and aligned down to an 8-byte multiple (`FOUNTAIN_MTU_PRESETS`: `ultrasonic: 64`, `opticalRobust: 320`, `opticalBalanced: 640`, `opticalTurbo: 1096`, `default: 1312`).
- **Standard v2 Packet (Optical QR & general)**: 20-byte big-endian header (`"SD"`, ver `2`, type `1=manifest | 2=symbol`, `msgId` u32, `transferLength` u32, `mtu` u16, `payloadLen` u16, IEEE CRC32) + payload (`<= 1317 B`). `FountainMessage.fromEnvelope(bytes, { mtu })` wraps v3 envelopes; `FountainAssembler` supports out-of-order, duplicates, symbols-before-manifest, `MAX_ACTIVE_MESSAGES = 8`, and SHA-256 verification.
- **Compact Tier-2 Ultrasonic Droplets**: 6-byte header (`msgId` u16, `transferLength` u16, version `0x10`, `mtuDiv8` u8) + `(mtu + 4)` RaptorQ symbol. At `mtu = 64`, each droplet is **74 bytes exact** — carried cleanly via two fixed `64 B` ultrasonic part frames (`0x50`) with zero separate JSON manifest overhead (the reconstructed `SD3` envelope carries its own metadata and 32-byte SHA-256).

---

## 3. Truly-Inaudible Ultrasonic Transport (`src/core/acoustic/`, `src/audio/`, `src/workers/acoustic.worker.ts`)

### Five-Layer Inaudibility & Room-Reliability Spec

1. **Carrier floor ≥ 18.5 kHz**: Uses `ggwave` Mono-Tone (`MT_*`) and Dual-Tone (`DT_*`) protocols shifted via `txProtocolSetFreqStart`/`rxProtocolSetFreqStart` BEFORE `ggwave.init(params)` — never default `ULTRASOUND_*` (which starts at 15.0 kHz).
2. **Zero multi-tone IMD by default**: Default `ultra-silent` (`MT_FASTEST`, `bin=396`, `18,562.5–19,265.6 Hz`, `defaultVolume: 24`), `high-silent` (`MT_FASTEST`, `bin=410`, `19,219–19,969 Hz`), and `robust-silent` (`MT_FAST`, `bin=405`) emit **1 tone at a time** (zero intermodulation difference tones). `fast-silent` (`DT_FASTEST`, `bin=395`, `18,469–20,016 Hz`) uses 2 tones at reduced volume (`15`).
3. **Speaker-linear drive ceiling**: `clampSafeVolume` hard-caps ggwave volume to `[5, 25]`; `applyUltrasonicHighPass` enforces a strictly linear peak ceiling `<= 0.35`.
4. **Click-free burst envelope + zero-phase TX HPF + stateful RX fan-noise HPF**: `applyBurstEnvelope` locates actual non-zero burst edges (`|x| > 1e-5`) and applies a 20 ms Hann fade-in/out; `applyUltrasonicHighPass` runs a cascaded zero-phase 4th-order Butterworth HPF at `fMin - 500 Hz`. On RX, `UltrasonicRxFilter` applies a stateful streaming 4th-order Butterworth HPF at `17,500 Hz` + band-limited RMS soft AGC (capped at `15×` gain and peak `<= 0.85`) before `ggwave.decode()`, stripping >60 dB of ambient fan noise and speech.
5. **Hard CI spectral gate**: `measureAudibleLeakageDb` (4096-pt Hann Welch PSD) asserts `leakageDbc <= -70 dBc` below `17.5 kHz` across all 4 profiles.

### Fixed-Length Framing (`framing.ts`)

- `SHORT_FRAME_BYTES = 32` / `STD_FRAME_BYTES = 64` (exact empirical `kMaxLengthFixed = 64` ceiling of `@vpalmisano/ggwave@0.4.3-2`):
  - **Ultra-compact text fast-path (zero fragmentation)**: `SHORT_TEXT_MAGIC = 0x55` (`32 B`, up to `25 B`) and `STD_TEXT_MAGIC = 0x56` (`64 B`, up to `57 B`) carry plain unencrypted short text/URLs/OTPs in a single unfragmented burst.
  - **Zero-fragmentation multi-chunk + XOR parity**: `CHUNK_FRAME_MAGIC = 0x43` (`52 B` data/frame) + `PARITY_FRAME_MAGIC = 0x58` (interleaved pairwise & full-block XOR parity) via `encodeAcousticChunks` / `AcousticChunkAssembler` carry `58..512 B` payloads with immediate single-chunk erasure recovery and zero 2-part cliff.
  - **4-byte (`1.024 s`) silent half-duplex ACK**: `ACK_FRAME_MAGIC = 0x41`, `ACK_FRAME_BYTES = 4` (`[0x41, tagHi, tagLo, crc8]`) carrying `computeAcousticAckTag(payload)` (16-bit folded CRC32). Receiver emits one silent ACK burst (`<= -70 dBc` below `17.5 kHz`) after verified receipt; non-iOS senders with pre-granted mic permission listen in a 2.0 s inter-round quiet gap (1-slot ACK-only RX worker, zero prompts) and stop automatically with confirmed delivery on match.
  - Legacy single (`0x53`/`0x54`), fountain (`0x52`), and transparent 2-part (`0x50`) frames remain supported for backwards compatibility.
- Always enables `GGWAVE_OPERATING_MODE_USE_DSS`, copies Embind views immediately, and feeds RX in `>= 4096`-sample chunks so both `44.1 kHz` and `48 kHz` hardware decode cleanly.
- `MicCapture` disables AEC/NS/AGC and pauses during `SoundPlayer` playback; `diagnoseUltrasonicHardware` checks mic high-frequency response and suggests Optical mode if OS low-pass filtering (e.g. iOS Safari VPIO / macOS Voice Isolation) is detected.

---

## 4. High-Speed Optical Transport (`src/core/optical/`, `src/optical/`, `src/workers/optical-rx.worker.ts`)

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

## 5. Verification Gates (`bun run verify`)

All 10 automated gates run via `bun run verify` (see [`AGENTS.md`](../AGENTS.md) for engineering discipline & non-automatable invariants):

1. `bun run typecheck`: `tsc --noEmit -p tsconfig.json`
2. `bun run lint`: `eslint . --max-warnings=0`
3. `bun run test:coverage`: Vitest + `fast-check` with `istanbul` per-file thresholds (`src/core/**/*.ts`: lines ≥ 90%, statements ≥ 90%, functions ≥ 90%, branches ≥ 85%)
4. `bun run build`: Vite + `vite-plugin-pwa` (strips unused `zxing-wasm` CDN string in both main & worker pipelines via `stripZxingCdnPlugin`)
5. `bun run artifacts`: `scripts/check-artifacts.mjs` (manifest, icons, hard-enforced `sw.js` `raptorq_bg*.wasm` + `zxing_reader*.wasm` + `brotli_wasm_bg*.wasm` + `jpeg*.mjs` + `pcm-tap.worklet.js` precache with zero duplicate URLs, size budgets, zero third-party CDN origins, `src/vendor/**/*.js` native ESM export + zero dangling `sourceMappingURL`, root MIT `LICENSE`, and zero-PII/home-path privacy scan across tracked files, `git log --all`, and local git config)
6. `bun run e2e:dev`: `scripts/e2e-dev.sh` + `scripts/e2e-dev.mjs` via `ego-browser` against live `HTTPS=1 vite` (`dev:https` ultrasonic TX, static & high-entropy multi-frame fountain QR, AES-256-GCM passphrase flow, acoustic/optical loopbacks, zero console/page/HTTP≥400 errors, zero Vite server log errors, `.verify/e2e-dev.png`)
7. `bun run e2e`: `scripts/e2e-browser.sh` + `scripts/e2e-browser.mjs` via `ego-browser` against production `vite preview` (verifies `acoustic-loopback` with `leakageDbc <= -70`, `optical-loopback`, ultrasonic & multi-frame fountain QR TX, 2-tab Send/Receive flow, mobile `390×844` zero horizontal overflow, real CDP offline cold-reload + offline optical loopback via `pwa-offline-reload`, zero console/page/HTTP≥400 errors, `.verify/e2e.png`)
8. `bun run mutation`: `scripts/mutation-check.mjs` + `scripts/mutants.mjs` (30 semantic mutants across acoustic, optical, pipeline, decision engine, and fountain invariants must all be KILLED; whitespace control mutant must SURVIVE)
9. `bun run selftest:verifier`: proves mutation harness distinguishes weak vs strong tests
10. `shipping`: `scripts/check-shipping-build.mjs` rebuilds without `VITE_E2E` and asserts zero `__sonicdrop` references in `dist/assets/*.js`
