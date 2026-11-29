# Review checklist (used by the independent review agents)

SonicDrop is verified by code first. This checklist is for the human/agent review pass,
which is *supplementary* to `bun run verify` — never a substitute for it.

## Contract compliance

- [ ] `docs/CONTRACTS.md` exported APIs match the implementation exactly (names, types,
      event shapes, lengths, endianness).
- [ ] PHY constants unchanged: 48 kHz, 2048 FFT, CP 1024, bins 683–811, 17 pilots,
      112 data bins, 28 B/symbol, 64 data symbols, frame = 206 352 samples,
      RS(255,191) × 7, PHY capacity 1337.
- [ ] Protocol header exactly 20 bytes; CRC32 over header[0..16) + payload, big-endian;
      payloadLen ≤ 1317; transferLength ≤ 4 MiB.
- [ ] Optical text `SD1.` + unpadded base64url, strict decode.
- [ ] UI test IDs listed in the contract exist and behave as documented.

## Correctness / robustness

- [ ] No silent data corruption: SHA-256 verified before a message is surfaced.
- [ ] Decoder negative controls: noise/garbage never yields a "complete" message.
- [ ] Off-by-one and boundary checks at 1317 / 1337 / 4 MiB / 65535 chunks.
- [ ] Duplicate and out-of-order packets never corrupt reassembly; memory is bounded.
- [ ] Streaming receiver handles arbitrary AudioWorklet chunk sizes and late starts.
- [ ] Clock drift, gain, bandpass, echo, clipping, and leading silence still decode.
- [ ] Resources are released: AudioContext, MediaStream tracks, camera tracks / canvas, timers,
      object URLs, workers.

## Security / privacy

- [ ] No payload leaves the device; no analytics/network calls in the app.
- [ ] Received text is treated as untrusted: never injected as HTML (`dangerouslySetInnerHTML`).
- [ ] File names sanitized for download; MIME types handled safely; object URLs revoked.
- [ ] Size limits enforced before allocating (zip-bomb style memory attacks).
- [ ] Broadcast nature (anyone in earshot/line of sight) is disclosed in the UI.
- [ ] Clipboard writes only on user gesture or explicit opt-in; failures handled.

## UX / product

- [ ] Clipboard flow is ≤ 2 taps on phone; errors explain what to do.
- [ ] Works on a 375 px viewport and at 1440 px; no horizontal scroll.
- [ ] Permission-denied states for mic/camera are actionable.
- [ ] Progress, ETA, packet/cycle counters are honest; stop/start is reliable.
- [ ] Both transports reachable in ≤ 1 tap from the main screen.
- [ ] PWA installable (manifest + service worker + icons) and works offline after build.
- [ ] Chinese copy is clear, consistent, and free of placeholder text.

## Verification quality

- [ ] Unit tests assert behavior, not snapshots of implementation details.
- [ ] PHY statistical tests use fixed seeds and documented margins; no flakes.
- [ ] Mutation harness kills every functional mutant; no-op control survives.
- [ ] E2E runs the real compiled modem/QR stack in a real browser, not mocks.
- [ ] Coverage thresholds actually enforced (istanbul, not silently skipped).
- [ ] `bun run verify` is green from a clean checkout.

## Code quality

- [ ] No `any` escape hatches hiding type errors; no dead code or TODO stubs.
- [ ] Hot paths (demodulation, chunking) avoid per-sample allocation.
- [ ] Reused, well-tested libraries for FFT, RS, CRC, SHA-256, QR, PWA.
- [ ] Naming and comments explain DSP math and protocol invariants.
