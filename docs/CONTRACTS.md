# SonicDrop — Engineering Contract (v1)

SonicDrop transfers clipboard text, images and files between a phone and a computer
using **sound** (speaker → microphone) or **light** (animated QR codes → camera). It is a
single installable PWA that runs in both places — no native app. Everything below is a
hard interface contract so modules can be built in parallel and tested in isolation.

## Product rules

- No network is used for the payload path. The two transports are sound and light (QR).
  Both must support clipboard text, files and images, and share the same link layer.
- Clipboard support is a first-class feature: read clipboard on send, auto-copy on receive.
- Runs in modern Chrome/Edge/Safari on phone + desktop. Mic requires a secure context
  (`localhost` is fine; LAN use requires HTTPS — dev script provides `@vitejs/plugin-mkcert`
  style setup later).
- Use existing libraries; do not re-implement FFT, Reed–Solomon, CRC32, SHA-256, PWA,
  UI framework. (FFT: `fft.js`; RS: `reedsolomon.ts`; CRC: `crc-32`; SHA-256:
  `@noble/hashes`; UI: React; PWA: `vite-plugin-pwa`.)
- TypeScript strict. Core (`src/core/**`) must be pure TS with **no DOM APIs** so it runs
  in Node tests and in a Web Worker.

## Physical layer (PHY) constants — authoritative

```
FS              = 48000            // Hz
N_FFT           = 2048
CP              = 1024             // cyclic prefix samples (21.3 ms; echo + filter group delay)
SYM             = 3072             // N_FFT + CP
// Two bands, identical in every other parameter (bin offset only):
BAND standard   = 683..811         // 16_008–19_008 Hz, default
BAND compat     = 512..640         // 12_000–15_000 Hz, for 16 kHz-cutoff devices
BINS            = 129 subcarriers per band
PILOT_POSITIONS = p where p % 8 === 0, p in 0..128 → 17 pilots
DATA_POSITIONS  = remaining 112 positions
BITS_PER_BIN    = 2                // QPSK
BYTES_PER_SYMBOL= 112 * 2 / 8 = 28
DATA_SYMBOLS    = 64               // per frame
CODED_BYTES     = 64 * 28 = 1792
RS_BLOCKS       = 7, RS(255, 191)  // 64 parity bytes each, corrects 32 byte errors
RS_CODED_BYTES  = 7 * 255 = 1785   // + 7 zero pad bytes to reach 1792
PHY_CAPACITY    = 7 * 191 = 1337   // protocol bytes carried by one frame
CHIRP_SAMPLES   = 2400             // 50 ms Hann sweep across the selected band
// Chirp carries 0.125% of frame energy: enough for acquisition at 8 dB (12/12
// seeds), low enough that the sweep is much quieter than the data hiss.
GAP_SAMPLES     = 240              // 5 ms silence between chirp and training
SILENCE_PRE     = 480              // 10 ms leading silence
SILENCE_POST    = 480              // 10 ms trailing silence
TRAINING_SYMBOLS= 2                // identical, all 129 bins BPSK (PRNG ±1)
FRAME_SAMPLES   = 480 + 2400 + 240 + 2*3072 + 64*3072 + 480 = 206352  // 4.299 s
```

One frame carries 1337 protocol bytes in 4.299 s ≈ **2.5 kbps** net. The long CP is
deliberate: it is the difference between decoding and silent frame loss in a real room
with a 15 ms reflection plus the speaker/mic filter group delay, and the trading cost is
throughput (clipboard text is tiny; images/files should use the optical channel).

- QPSK Gray mapping (decide and document bit order; must match encode/decode):
  `00→(+1,+1)`, `01→(−1,+1)`, `11→(−1,−1)`, `10→(+1,−1)` before normalization by √2.
- Data bits are MSB-first within each byte.
- **Interleaving**: after RS coding, a fixed pseudo-random permutation spreads the 1792
  bytes over all 64 symbols × 112 data subcarriers, so notch/impulse damage hits
  scattered bytes across all RS blocks. Encode and decode use the same seeded permutation.
- Pilots in data symbols carry a known pseudo-random QPSK sequence (seeded per symbol
  index), used for residual phase tracking.
- Transmit waveform is peak-normalized to 0.95 with short fade in/out (≤ 5 ms).

### PHY public API (`src/core/modem/index.ts`)

```ts
export interface FrameInfo { samples: Float32Array; durationSec: number }
export type BandId = 'standard' | 'compat';
export const PHY_BANDS: Record<BandId, { id: BandId; label: string; binFirst: number; binLast: number }>;
export const DEFAULT_BAND_ID: BandId; // 'standard'

export const MODEM: {
  sampleRate: number; frameSamples: number; phyCapacity: number;
  frameDurationSec: number; testedSnrDb: number; defaultBand: BandId;
};

/** Modulate exactly one frame. payload.length <= PHY_CAPACITY, zero-padded. */
export function encodeFrame(payload: Uint8Array, band?: BandId): Float32Array;

/** Streaming receiver. Scans pushed PCM, emits RS-decoded payloads (1337 bytes). */
export class PacketReceiver {
  constructor(opts: {
    onPacket: (payload: Uint8Array) => void;
    onFrameError?: (reason: string) => void;
    band?: BandId; // default 'standard'
  });
  readonly band: BandId;
  push(samples: Float32Array): void;
  reset(): void;
  readonly stats: { framesSeen: number; framesDecoded: number; framesFailed: number; bufferedSamples: number };
}

/** Offline convenience: decode all complete frames found in a buffer. */
export function decodeFrames(samples: Float32Array): Uint8Array[];
```

Robustness requirements (must be proven by deterministic tests):
- Ideal channel: 100% of frames decode, payload byte-identical.
- AWGN at in-band SNR 15 dB and 10 dB: 100% of seeded frames decode.
- AWGN at 8 dB: single-frame success is >=85% (asserted over 20 seeds; measured ~95% over 60); a two-packet
  message must still clear the integration floor of 70% over 20 seeds.
- Between 8 and 7 dB the link degrades sharply (measured 12/20 frames at 7.5 dB);
  at 7 dB and below it is at/below the QPSK + RS(255,191) waterfall (0/20). This is
  a documented physical code-rate limit, not a sync bug: failures must be dropped,
  never emitted corrupt. Real speaker→mic SNR is typically >15 dB.
- Arbitrary start offset (e.g. 1234 samples of leading noise), amplitude 0.1, and
  clock drift ±100 ppm over a frame: still decodes.
- Pure noise input: emits **zero** packets (negative control).
- A frame with a corrupted RS block (too many errors) is dropped, not emitted.
- Hardware band edge: the band is 16–19 kHz because typical phone/laptop DACs and
  mics low-pass near 20 kHz. Probe result (fixed 1,337-byte frame): 16–22 kHz
  decoded with a 22 kHz low-pass but **0 packets at 20.5 kHz**; 16–19 kHz decodes
  with a 19 kHz low-pass. This is why the band is not placed above 20 kHz:
  "inaudible" and "reliable on typical hardware" cannot both be guaranteed there.
- Real-room echo: 15 ms reflection at −10 dB together with 100 ppm clock drift,
  band-limiting and lead-in noise must decode (the CP=1024 regression test).
- Device rolloff: a causal 4th-order 18 kHz speaker + 18 kHz mic low-pass must decode
  in the standard band.
- Compatibility band: a 15 kHz-order-8 cliff (the transition band of a "16 kHz cutoff"
  device) must decode in `compat` and must yield zero frames in `standard`. The compat
  band also round-trips on a clean channel and never decodes a frame from the other
  band. The receiver worker listens on **both** bands simultaneously, so a sender's
  band choice never needs to match the receiver's settings.

Audibility is not a binary: 16–19 kHz is inaudible to many adults but clearly
audible to young/sensitive ears. The sender therefore plays a 1–1.5 kHz confirmation
tone and requires an explicit "I heard it" before starting a long transmission.

### FEC public API (`src/core/fec/index.ts`)

```ts
export function rsEncode(data: Uint8Array): Uint8Array;   // 1337 → 1785
export function rsDecode(coded: Uint8Array): Uint8Array;  // 1785 → 1337, throws on unrecoverable
export function interleave(bytes: Uint8Array): Uint8Array;   // 1792 → 1792
export function deinterleave(bytes: Uint8Array): Uint8Array; // 1792 → 1792
export function bitsToBytes(bits: Uint8Array): Uint8Array;
export function bytesToBits(bytes: Uint8Array): Uint8Array;
```

## Link layer (protocol) — RFC 6330 fountain (v2, current)

Both transports carry the same link-layer packets: one packet per PHY frame (sound) or
per QR code (light). Version 2 replaces the ad-hoc repeated-chunk scheme with an
**RFC 6330 RaptorQ fountain code** (`raptorq` npm package, the Rust reference
implementation compiled to WebAssembly and embedded as base64). The sender emits
source symbols plus repair symbols; the receiver needs **any K distinct encoding
symbols** to reconstruct the message, so a deterministic bad frequency bin, a dropped QR
frame, or a noisy second can no longer pin a transfer at "only received part".

### Packet layout (20-byte header + payload)

```
off  size field
0    2    magic 0x53 0x44 ("SD")
2    1    version = 2
3    1    type: 1 = manifest packet, 2 = fountain symbol
4    4    msgId            u32 big-endian (random non-zero)
8    4    transferLength   u32 big-endian (content byte length)
12   2    mtu              u16 big-endian (RaptorQ symbol size; 0 for manifest)
14   2    payloadLen       u16 big-endian
16   4    crc32            big-endian over bytes [0..16) followed by payload
20   ...  payload
```

`20 + payloadLen <= 1337`. PHY zero-pads; parser accepts and verifies padding.
CRC32 = standard IEEE 802.3 (as produced by `crc-32`), `>>> 0`, big-endian.

- `FOUNTAIN_MTU = 1313` (= 1337 − 20 header − 4-byte RaptorQ payload ID).
- RaptorQ encoding packets are `mtu + 4` bytes and fit the 1337-byte PHY/QR slot.
- Repair overhead is `max(8, min(512, K))` symbols, i.e. about 100% for small
  messages. K = ceil(transferLength / 1312).
- Sender schedule: manifest, then every symbol in ESI order, with the manifest repeated
  every 4 symbols; playback loops the whole schedule.
- Inline text ≤ 1000 UTF-8 bytes, and empty payloads, are carried entirely in the
  manifest (`symbols = 0`); the receiver completes without decoding symbols.

### Manifest payload (UTF-8 JSON)

```ts
export interface Manifest {
  v: 2;
  msgId: number;                 // matches header
  kind: 'text' | 'file' | 'image';
  name: string;                  // display filename; e.g. "clipboard.txt"
  mime: string;                  // e.g. "text/plain", "image/png"
  size: number;                  // content byte length
  chunks: number;                // == fountain.symbols (encoding symbols sent)
  sha256: string;                // lowercase hex of content bytes
  createdAt: number;             // epoch ms
  text?: string;                 // only when kind='text' and inline (size <= 1000)
  fountain: {
    transferLength: number;      // content byte length handed to RaptorQ (== size)
    mtu: number;                 // 1313 for non-inline; 0 for inline/empty
    symbols: number;             // source + repair symbols in one cycle
    sourceSymbols: number;       // K; enough distinct symbols reconstructs
  };
}
```

- Max one message size: 4 MiB (hard limit; UI warns beyond 512 KiB).
- Manifest and symbol headers must agree on `msgId`, `transferLength` and `mtu`; any
  mismatch is rejected.
- Symbols may arrive before the manifest: the decoder is created from the symbol
  header alone and the manifest is merged later.

### Protocol public API (`src/core/fountain/index.ts`)

```ts
export const FOUNTAIN_MTU = 1313;

export function buildFountainPacket(p: {
  msgId: number; type: 'manifest' | 'symbol';
  transferLength: number; mtu: number; payload: Uint8Array;
}): Uint8Array;
export function parseFountainPacket(bytes: Uint8Array): {
  msgId: number; type: 'manifest' | 'symbol';
  transferLength: number; mtu: number; payload: Uint8Array;
} | null;

export class FountainMessage {
  static async fromText(text: string, opts?: { name?: string; msgId?: number; createdAt?: number }): Promise<FountainMessage>;
  static async fromBytes(kind: 'file' | 'image', data: Uint8Array,
                         meta: { name: string; mime: string; msgId?: number; createdAt?: number }): Promise<FountainMessage>;
  readonly manifest: Manifest;
  packets(): Uint8Array[];                       // manifest first, then symbols
  schedule(opts?: { repeatManifestEvery?: number }): Uint8Array[]; // default 4
}

export class FountainAssembler {
  ingest(packetBytes: Uint8Array): IngestEvent | null;
  reset(): void;
  readonly active: number;
}
export function packetMeta(bytes: Uint8Array): { version; msgId; seq; total } | null;

export function sha256Hex(data: Uint8Array): string;
export function utf8Encode(s: string): Uint8Array;
export function utf8Decode(b: Uint8Array): string;
```

`IngestEvent` is unchanged (`manifest | progress | complete | duplicate | error`).
Assembler requirements (proven by tests):
- Out-of-order symbols, duplicates, and symbols-before-manifest are handled.
- Emits `complete` only after the decoded length equals `size` and SHA-256 matches.
  A hash mismatch frees the decoder and discards symbols; the next cycle can retry.
- Progress reports `total = sourceSymbols`, not the number of encoding symbols, so a
  progress bar reaches 100% when the message is reconstructable.
- Rejects malformed packets, oversized messages, CRC failures and inconsistent
  manifest/symbol headers.
- Text inline verification: SHA-256 over UTF-8 bytes.

### Legacy v1 (receive-only compatibility)

Version 1 packets (magic/version at bytes 0–2, `seq`/`total` at 8–11, chunk payloads of
1317 bytes) are still parsed by `src/core/protocol` for older builds and by the v1 unit
tests. New messages are always sent as v2. The v1 format is frozen: manifest
`v = 1`, no `fountain` field, manifest repeated every 24 chunks.

## Optical ("light code") transport — authoritative

The same link-layer packets, manifest and assembler are carried over animated QR codes;
only the physical carrier changes.

### Pure codec (`src/core/optical/index.ts`)

```ts
/** "SD1." + base64url(packet), no padding. Fits QR v40-L for a 1337-byte packet. */
export function encodePacketToQrText(packet: Uint8Array): string;
/** Strict inverse: returns null for wrong prefix, bad characters, or empty payload. */
export function decodeQrTextToPacket(text: string): Uint8Array | null;
export function toBase64Url(bytes: Uint8Array): string;
export function fromBase64Url(s: string): Uint8Array;
```

The protocol header's magic/CRC still gate acceptance downstream (defence in depth).

### Rendering and scanning

- Render with `qrcode` (`toCanvas`), error correction level `L`, margin 2, auto version.
  The QR is redrawn every animation tick with the next scheduled packet.
- Playback loops `FountainMessage.schedule()`, so the manifest repeats within every cycle.
- Default 6 fps, user-selectable 3–12 fps; show seq/total and a cycle counter.
- Scan with **jsQR** on a downscaled (≤960 px) `<video>` frame (~12 fps), environment-facing
  camera. jsQR was chosen after measurement: it decodes full 1337-byte (v31) QR frames down
  to ~725 px under blur/noise, where ZXing's JS detector failed erratically. Every success goes through
  `decodeQrTextToPacket → FountainAssembler.ingest`; duplicates are harmless and any K
  of the scheduled symbols reconstruct the message.
- Display the last scan, received/total progress, and camera-permission errors.
- Frame text is ASCII base64url, so both encoders/decoders are lossless.

### Optical loopback (code-based verification, no camera needed)

Render each packet of a small test message to an offscreen canvas, apply a mild simulated
camera blur/noise, decode it with **jsQR**, feed a `FountainAssembler`, and verify SHA-256. Exposed as
`window.__sonicdrop.runLightLoopback()` and the UI button `btn-light-loopback`; result
text must contain `PASS`/`FAIL` in `light-loopback-result`.

### UI test IDs

`mode-light`, `light-send`, `light-receive`, `light-fps`, `qr-canvas`, `camera-video`,
`btn-light-loopback`, `light-loopback-result`, `light-progress`, `light-last-scan`.

## Channel simulator (`src/core/channel/index.ts`) — test infrastructure

Used by unit tests, property tests, and the in-app loopback self-test.

```ts
export interface ChannelOptions {
  snrDb?: number;                    // in-band signal-to-noise ratio
  gain?: number;                     // linear amplitude, default 1
  resampleRatio?: number;            // output/input samples, e.g. 1 + 100e-6
  bandpass?: [number, number] | null;// brickwall-ish with 200 Hz skirt, default null
  lowpass?: { hz: number; order?: number } | null; // causal Butterworth device rolloff
  band?: [number, number];           // band used for SNR calibration, default [16000,19000]
  echoes?: { delayMs: number; gain: number }[];
  clip?: number;                     // clip threshold, default 1
  seed?: number;                     // deterministic PRNG seed
}
export function makePrng(seed: number): () => number;      // uniform [0,1)
export function gaussian(prng: () => number): number;      // N(0,1)
export function impair(samples: Float32Array, opts: ChannelOptions): Float32Array;
export function inBandPower(samples: Float32Array, band?: [number, number]): number;
```

- Deterministic: same input + options + seed ⇒ identical output (tested).
- `snrDb` is defined over `band` (default 16_000–19_000 Hz; compat tests pass 12_000–15_000),
  noise added across full 0–24 kHz.
- Resampling is high quality enough to preserve EVM at 1±200 ppm.
- Degenerate inputs: `inBandPower` returns 0 for length < 2; `impair` returns an empty
  array for empty input (never NaN), including with resampling/bandpass/lowpass/AWGN.

## App / audio layer

- `src/audio/player.ts` — `SoundPlayer` class: `play(frames: Float32Array[], opts)`,
  `stop()`, `pause()`, `resume()`, `onProgress`, `onEnded`; decode-free (AudioBuffer),
  prevents clicks, creates AudioContext lazily on user gesture.
- `src/audio/capture.ts` — `MicCapture` class: `start()`, `stop()`, posts Float32Array
  blocks from an AudioWorklet (`public/pcm-tap.worklet.js`), disables echo cancellation /
  noise suppression / AGC, requests 48 kHz.
- `src/workers/demod.worker.ts` — owns a `PacketReceiver`, receives PCM, posts packets.
- `src/app/engine.ts` — in-browser end-to-end self-test (`runLoopback` / `runLightLoopback`):
  encode → `impair()` → decode → assemble → verify SHA-256; returns a structured report.
- `src/app/receive-service.ts` — always-on sound receiver living outside React: starts
  when mic permission is already granted, survives tab/mode switches, pauses while this
  device plays sound. `startSoundReceive`/`startLightReceive` accept `{ signal?: AbortSignal }`
  so an unmounted panel cancels a pending permission request and releases any stream.
- UI must expose these stable test IDs (ego-browser depends on them):
  `[data-testid=app-title]`, `mode-send`, `mode-receive`, `send-textarea`,
  `btn-send-text`, `btn-paste-clipboard`, `btn-listen`, `btn-stop`,
  `btn-loopback`, `loopback-result`, `receive-progress`, `incoming-message`,
  `history-list`, `settings-button`, `install-banner`, `auto-receive-bar`.
- Loopback test ID `loopback-result` must end up containing `PASS` on success and
  `FAIL` on failure, with details in `data-details` or child text.

## Verification system (must be code-based, no LLM judgment)

Scaffolding to be built by the verification agent:

- Toolchain is **Bun only** (`bun install`, `bun x vitest`, `bun run …`). No npm, no Node
  scripts, no Playwright. Browser E2E uses **ego-browser / ego lite** (see the ego-browser
  skill) driven by a checked-in script.
- `bun run verify` runs, in order: typecheck → lint → unit + property tests with coverage
  thresholds → production build → PWA artifact checks → ego-browser E2E → mutation testing
  → verifier self-test. It prints a readable summary and exits non-zero on any failure
  (including an empty gate selection). `--fast` skips E2E and mutation, not artifacts.
- Mutation harness (`scripts/mutation-check.mjs`) copies the repo's `src` to a temp dir,
  applies predefined semantic mutants (e.g. remove CRC check, flip QPSK mapping, off-by-one
  chunk index, invert hash comparison), runs targeted vitest files, and requires every
  functional mutant to be **killed**. A no-op (comment/blank) control mutant must
  **survive** to prove the harness is not reporting spurious failures.
- `--self-test` proves the harness itself works: it runs against a tiny weak fixture
  (assert-true test) and asserts the harness reports the mutant as SURVIVED, and against a
  strong fixture and asserts KILLED. Exit non-zero if the harness cannot distinguish.
- Coverage thresholds: `src/core/**` lines ≥ 90%, branches ≥ 85%, functions ≥ 90%
  (set conservatively after measuring, never below these).
- E2E must run with **no real microphone/speaker dependency** (loopback mode); it verifies
  the real modem/protocol code compiled into the browser bundle. `scripts/e2e-browser.sh`
  builds, serves the app on 127.0.0.1:4173, drives `ego-browser nodejs`, and asserts the
  loopback self-test reaches `PASS`.
- Coverage must use the **istanbul** provider — V8 coverage is not available under Bun.
- App exposes `window.__sonicdrop = { runLoopback(): Promise<LoopbackReport>, getState(): unknown }`
  for browser-level verification.

## File ownership (parallel work)

| Area | Owner | Paths |
|---|---|---|
| FEC + OFDM modem + sync | Agent MODEM | `src/core/fec/**`, `src/core/modem/**`, `tests/unit/fec/**`, `tests/unit/modem/**` |
| Protocol + assembler + QR text codec | Agent PROTO | `src/core/protocol/**`, `src/core/optical/**`, `tests/unit/protocol/**`, `tests/unit/optical/**` |
| UI + audio I/O + camera/QR UI + PWA | Agent UI | `src/app/**`, `src/audio/**`, `src/workers/**`, `public/**`, `index.html`, `tests/unit/app/**` |
| Verification harness + E2E | Agent VERIFY | `scripts/**`, `tests/e2e/**`, `tests/meta/**`, `playwright.config.ts` |
| Config, contracts, integration, channel sim | Lead | root configs, `docs/**`, `src/core/channel/**`, `src/app/engine.ts` |

- Do **not** edit `package.json`, lockfile, or files owned by another agent.
- Do not install packages. Everything needed is installed.
- No `any` unless unavoidable; no TODO stubs in exported code paths.
- Run your own tests before reporting. Report: files, test command + result, measured
  performance/robustness numbers, known risks.

## Test/verification expectations

- Unit tests use **Vitest** + **fast-check** property tests for core.
- Deterministic seeds only for statistical PHY tests; no wall-clock-dependent assertions.
- Negative controls are mandatory for every decoder/validator (garbage in ⇒ rejected).
- Every public API above has round-trip tests.
- Pure functions must be tested in Node (no jsdom) for speed.
