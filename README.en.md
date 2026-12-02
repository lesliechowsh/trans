# Trans (光传)

[简体中文](./README.md) | English

**Live App (GitHub Pages HTTPS · Installable Offline PWA)**: <https://lesliechowsh.github.io/trans/>

Transfer **clipboard text, images, files, and multi-file bundles** between phone and computer — **zero network, zero login, zero cloud servers, pure offline-first optical QR PWA**.

> Why optical-only? Cross-platform testing and acoustic research showed browser ultrasound cannot be made reliable across mobile OS pipelines (iOS Safari forces VPIO voice filtering above 14–16 kHz, smartphone speakers drop sharply past 16 kHz, and Android/macOS voice processing strips ultrasonic bands). Focusing 100% on visual QR makes every transfer silent, cross-device reliable, and ~1,000× faster.

## Highlights

- **High-Speed Adaptive Optical QR**: Built on `uqr` + strict RFC 9285 **Base45** (+3.1% Alphanumeric QR overhead) + self-hosted `zxing-wasm` in a Web Worker (auto-falling back from native `BarcodeDetector`). Short payloads render a single flicker-free static QR (`SD2S:`); larger files stream RFC 6330 `raptorq` fountain frames (`SD2F:`) resilient to dropped/out-of-order frames, with viewport-adaptive presets (`robust` / `balanced` / `turbo`), 4-corner AR tracking, multi-camera switching, torch, and Wake Lock.
- **100% Bit-Exact Lossless Default & Explicit Lossy Opt-In**:
  - Text, code, SVG, and compressible binaries use `brotli-wasm` (`Q6` `<= 1 KiB`, `Q9` `> 1 KiB`, streaming `DecompressStream` bomb protection).
  - Original JPEG photos use `jpegxl/jpeg` (`effort: 3`) with **100% SHA-256 bit-exact JPEG restoration** (pixels & EXIF untouched).
  - Images `<= 4 MB` default strictly to lossless original bytes; opt-in lossy resizing/WebP compression (up to 25 MB source images, required above 4 MB) always demands **explicit user awareness and confirmation**.
  - Packing, compression, and RaptorQ encoding run off the main thread in `pipeline.worker.ts`.
- **Zero-Network Offline PWA & Zero-Jargon Consumer UX**: Zero business `fetch`/`XHR`/`WebSocket`, zero third-party CDNs, and all WASM/codec assets precached locally by Workbox (verified via offline cold-reload CDP checks).

---

## Quick Start

Requires [Bun](https://bun.sh/) (`>= 1.2`).

```bash
bun install
bun run dev                # Local http://localhost:5173
bun run dev:https          # LAN HTTPS (required on phones for camera access)
bun run build              # Production build (zero CDN, self-hosted WASM + PWA)
bun run verify:ci          # 8 portable gates: typecheck, lint, unit+coverage, build, artifacts, mutation, self-test, shipping
bun run verify:fast        # Fast local check (skips browser E2E & mutation testing)
bun run verify             # Full 10 gates (adds dev:https & production ego-browser E2E)
bun run bench:compression  # Reproducible 17-format lossless compression & SHA-256 benchmark
```

> Camera access requires a **secure context** (`localhost` or `https://`). Open the live hosted app at <https://lesliechowsh.github.io/trans/> or use `bun run dev:https` for LAN testing.

---

## Adaptive Density Tiers

| Preset | Payload / Screen | RaptorQ MTU · FPS · Encoding | Net Throughput | Best For |
|---|---|---|---|---|
| Robust | `≤ 1 KB` | `320 B` · `8 fps` · Base45 | ~2.3 KB/s | OTPs, links, low light, instant lock |
| Balanced | `1–32 KB` or mobile `< 500 px` | `640 B` · `12 fps` · Base45 | ~6.5 KB/s | Long text, code, fast-mode images |
| Turbo | `> 32 KB` on screens `>= 500 px` | `1096 B` · `12 fps` · Base45 | ~11.2 KB/s | Original photos, large files, ZIP bundles |

- **Line-of-sight privacy**: Anyone with camera line-of-sight to your display can capture the QR stream. Enable built-in **AES-256-GCM passphrase encryption** for sensitive data. Auto-copy is off by default.

---

## Architecture Overview

```
src/core/protocol    Shared contracts, UTF-8, SHA-256, constant-time equality
src/core/decision    Unified extensible pure decision engine (Magic > MIME > ext, lossless codecs, lossy consent policy, adaptive optical density; supports `.extend()`)
src/core/pipeline    v3 SD3 envelope, brotli-wasm Q6/Q9 + bit-exact jpegxl/jpeg + fflate ZIP/deflate, bomb guards, WebCrypto AES-256-GCM
src/core/fountain    RFC 6330 RaptorQ fountain link layer (MTU 320 / 640 / 1096 / 1312)
src/core/optical     High-speed optical QR engine (strict RFC 9285 Base45, SD2S/SD2F framing, uqr matrix & RGBA rasterizer)
src/workers          optical-rx.worker.ts & pipeline.worker.ts
src/optical          OpticalTransmitter, OpticalScanner, native offscreen image compression, WakeLock
src/app              React 19 + Zustand + Tailwind 2-tab UI, offline PWA lifecycle, local IndexedDB history
scripts              verify / 22 semantic mutants / 17-format compression benchmark / zero-CDN & privacy gate / browser E2E
docs/CONTRACTS.md    Cross-module interface contracts
AGENTS.md            Engineering discipline & non-negotiable invariants
```

---

## Privacy, Security & Notices

- **Zero network / zero cloud**: Application logic performs zero outbound `fetch`, `XHR`, `WebSocket`, telemetry, or external CDN calls.
- **Security model & reporting**: See [SECURITY.md](./SECURITY.md).
- **Contributing**: See [CONTRIBUTING.md](./CONTRIBUTING.md).
- **Third-party licenses**: See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## License

[MIT](./LICENSE)
