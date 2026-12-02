# Trans (声传)

[简体中文](./README.md) | English

**Live App (GitHub Pages HTTPS · Installable Offline PWA)**: <https://lesliechowsh.github.io/trans/>

Transfer **clipboard text, images, files, and multi-file bundles** between phone and computer — **zero network, zero login, zero cloud servers, pure offline-first PWA**.

Two physical channels sharing one compression, encryption, and fountain-coding protocol stack:

- **Truly Inaudible Ultrasound**: Built on `@vpalmisano/ggwave` (single/dual-tone FSK + Reed–Solomon). The default profile locks carriers to **18.56–19.27 kHz single-tone (zero IMD)** with a 20 ms Hann burst envelope, zero-phase 4th-order Butterworth HPF, and linear peak ceiling, keeping **sub-17.5 kHz audible leakage ≤ −70 dBc**. Receivers run a streaming **17.5 kHz Butterworth HPF + soft AGC** to reject laptop fan noise and speech. Short text travels in a compact single frame; larger acoustic payloads (≤ 512 B compressed) use self-contained chunks + XOR parity with a **4-byte (1.024 s) silent half-duplex ACK**.
- **High-Speed Optical QR (Adaptive Fountain + Lossless Stack)**: Built on `uqr` + strict RFC 9285 **Base45** (+3.1% overhead) + self-hosted `zxing-wasm` in a Web Worker (auto-falling back from native `BarcodeDetector`). Strictly **100% bit-exact lossless by default**: general payloads use `brotli-wasm` (Q6/Q9 with streaming `DecompressStream` bomb protection), and JPEG photos use `jpegxl/jpeg` (`effort: 3`) with **100% SHA-256 bit-exact JPEG restoration**. Optional lossy image downscaling/WebP compression (up to 25 MB source images) always requires **explicit user awareness and confirmation**. Packing, compression, and RFC 6330 `raptorq` fountain coding run off-thread in `pipeline.worker.ts`, with viewport-adaptive presets (`robust` / `balanced` / `turbo`), 4-corner AR tracking, camera switching, torch, and Wake Lock.
- **Zero-Network Offline PWA & Zero-Jargon Consumer UX**: Zero third-party CDNs, zero analytics, and all WASM codecs/worklets precached locally by Workbox (verified via offline cold-reload CDP checks).

---

## Quick Start

Requires [Bun](https://bun.sh/) (`>= 1.2`).

```bash
bun install
bun run dev                # Local http://localhost:5173
bun run dev:https          # LAN HTTPS (required on phones for mic & camera)
bun run build              # Production build (zero CDN, self-hosted WASM + PWA)
bun run verify:ci          # 8 portable gates: typecheck, lint, unit+coverage, build, artifacts, mutation, self-test, shipping
bun run verify:fast        # Fast local check (skips browser E2E & mutation testing)
bun run verify             # Full 10 gates (adds dev:https & production ego-browser E2E)
bun run bench:compression  # Reproducible 17-format lossless compression & SHA-256 benchmark
```

> Microphone and camera access require a **secure context** (`localhost` or `https://`). Use `bun run dev:https` for LAN testing or host `dist/` on any HTTPS static server.

---

## How It Works

1. Open Trans on both devices (use the hosted [GitHub Pages app](https://lesliechowsh.github.io/trans/) or self-host `dist/` on HTTPS; installable as a desktop/mobile PWA for completely offline use).
2. **Send tab**: Paste clipboard text, drag-and-drop or pick images, files, or multiple files, and optionally set an encryption passphrase. The decision engine picks the optimal channel:
   - **≤ 120 B**: Recommends **Sound** (hands-free).
   - **121 B – 512 B**: Recommends **Scan / Optical** (Sound remains available).
   - **> 512 B**: Automatically uses **Optical QR** (single static frame or adaptive RaptorQ fountain stream).
3. **Receive tab**:
   - **Sound**: Grants mic access and listens silently, monitoring spectrum health to warn if OS voice isolation attenuates high frequencies.
   - **Scan**: Opens camera with real-time corner overlay, camera switcher, and torch control.
4. Encrypted payloads prompt for the passphrase in-card. Every received payload is SHA-256 verified before copy, link open, or download.

---

## Performance & Physical Limits

| Channel / Preset | Carrier / Density | Net Throughput | Best For |
|---|---|---|---|
| Ultrasound · Ultra Silent (default) | 18.56–19.27 kHz single-tone (zero IMD) | ~5.7 B/s | OTPs, short URLs, tokens (hands-free + 1 s ACK) |
| Ultrasound · High Silent | 19.22–19.97 kHz single-tone (zero IMD) | ~5.7 B/s | Younger / high-sensitivity listeners |
| Ultrasound · Fast Silent | 18.47–20.02 kHz dual-tone low-drive | ~11.4 B/s | Faster short text |
| Ultrasound · Robust Silent | 18.98–19.69 kHz double-integration | ~2.8 B/s | Noisy rooms / longer desk distance |
| Optical · Robust (≤ 1 KB) | MTU 320 B · 8 fps · Base45 | ~2.3 KB/s | Short text / low light / fast lock |
| Optical · Balanced (1–32 KB / mobile) | MTU 640 B · 12 fps · Base45 | ~6.5 KB/s | Long text, code, fast-mode images |
| Optical · Turbo (> 32 KB wide screen) | MTU 1096 B · 12 fps · Base45 | ~11.2 KB/s | Large images, files, multi-file ZIP bundles |

- **Hardware limits**: Ultrasonic compressed payloads have a hard **512 B** cap. Devices with aggressive voice-processing DSP (such as iOS Safari VPIO or macOS Voice Isolation) low-pass audio around 12–16 kHz; Trans detects this and offers a one-tap switch to Optical QR.
- **Near-field broadcast & privacy**: Sound and QR are broadcast media in physical proximity. Enable built-in **AES-256-GCM passphrase encryption** for sensitive data. Auto-copy is off by default.

---

## Architecture Overview

```
src/core/protocol    Shared contracts, UTF-8, SHA-256, constant-time equality
src/core/decision    Unified extensible pure decision engine (Magic > MIME > ext, lossless codecs, lossy consent policy, transport & density; supports `.extend()`)
src/core/pipeline    v3 SD3 envelope, brotli-wasm Q6/Q9 + bit-exact jpegxl/jpeg + fflate ZIP/deflate, bomb guards, WebCrypto AES-256-GCM
src/core/fountain    RFC 6330 RaptorQ fountain link layer (MTU 64 / 320 / 640 / 1096 / 1312)
src/core/acoustic    Inaudible @vpalmisano/ggwave engine, 4 silent profiles, Hann envelope + Butterworth HPF, <= -70 dBc verification
src/core/optical     Strict RFC 9285 Base45, SD2S/SD2F framing, uqr matrix & RGBA rasterizer
src/core/channel     Deterministic channel simulator (AWGN, clock drift, echo, filtering)
src/workers          acoustic.worker.ts, optical-rx.worker.ts, pipeline.worker.ts
src/audio            AudioWorklet MicCapture (44.1–96 kHz), SoundPlayer, spectrum diagnostics
src/optical          OpticalTransmitter, OpticalScanner, native offscreen image compression, WakeLock
src/app              React 19 + Zustand + Tailwind UI, offline PWA lifecycle, local IndexedDB history
scripts              verify / 30 semantic mutants / 17-format compression benchmark / zero-CDN & privacy gate / browser E2E
docs/CONTRACTS.md    Cross-module interface contracts
AGENTS.md            Engineering discipline & non-negotiable invariants
```

---

## Privacy, Security & Notices

- **Zero network / zero cloud**: Business code performs zero `fetch`, `XHR`, `WebSocket`, telemetry, or external CDN calls. Everything runs locally in your browser.
- **Security model & reporting**: See [SECURITY.md](./SECURITY.md).
- **Contributing**: See [CONTRIBUTING.md](./CONTRIBUTING.md).
- **Third-party licenses**: See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

## License

[MIT](./LICENSE)
