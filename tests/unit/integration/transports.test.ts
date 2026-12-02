import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import {
  ACK_FRAME_BYTES,
  AcousticChunkAssembler,
  SHORT_FRAME_BYTES,
  STD_FRAME_BYTES,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  computeAcousticAckTag,
  encodeAcousticChunks,
  encodeCompactTextFrame,
  encodeFountainAcousticFrame,
  encodeSingleAcousticFrame,
  measureAudibleLeakageDb,
} from "../../../src/core/acoustic";
import { gaussian, makePrng } from "../../../src/core/channel";
import {
  CompactFountainAssembler,
  FountainAssembler,
  FountainMessage,
  createCompactDroplets,
  ensureRaptorQ,
} from "../../../src/core/fountain";
import {
  OPTICAL_DENSITIES,
  decodeOpticalText,
  encodeOpticalText,
  generateQrMatrix,
  renderQrMatrixToRgba,
} from "../../../src/core/optical";
import {
  WrongPassphraseError,
  inspectEnvelope,
  packPayload,
  safeInflate,
  smartCompress,
  unpackPayload,
} from "../../../src/core/pipeline";
import { sha256Hex, utf8Decode, utf8Encode } from "../../../src/core/protocol";

const SAMPLE_RATE = 48_000;

function concatPcm(chunks: readonly Float32Array[], gapSamples = 4_800): Float32Array {
  const total =
    chunks.reduce((sum, c) => sum + c.length, 0) + Math.max(0, chunks.length - 1) * gapSamples;
  const out = new Float32Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, offset);
    offset += chunks[i]!.length + gapSamples;
  }
  return out;
}

function deterministicBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  const prng = makePrng(seed);
  for (let i = 0; i < length; i++) out[i] = Math.floor(prng() * 256);
  return out;
}

beforeAll(async () => {
  await ensureRaptorQ();
  const wasmPath = resolve(
    process.cwd(),
    "node_modules/zxing-wasm/dist/reader/zxing_reader.wasm",
  );
  const raw = readFileSync(wasmPath);
  await prepareZXingModule({
    overrides: { wasmBinary: new Uint8Array(raw).buffer },
    fireImmediately: true,
  });
});

describe("End-to-end ultrasonic transport (pipeline + framing + ggwave + RaptorQ)", () => {
  it("transfers a <= 25 B short clipboard burst in a 32 B frame with <= -70 dBc audible leakage", async () => {
    const rawUrl = "https://sd.io/a1b2";
    const rawBytes = utf8Encode(rawUrl);
    expect(rawBytes.length).toBeLessThanOrEqual(25);

    const frame = encodeSingleAcousticFrame(rawBytes);
    expect(frame.length).toBe(SHORT_FRAME_BYTES);

    const tx = await UltrasonicTransmitter.create({
      profile: "ultra-silent",
      sampleRate: SAMPLE_RATE,
    });
    const pcm = tx.encodeRawFrame(frame);
    const leakage = measureAudibleLeakageDb(pcm, SAMPLE_RATE, 17_500);
    expect(leakage.leakageDbc).toBeLessThanOrEqual(-70);

    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["ultra-silent"],
      frameSizes: [SHORT_FRAME_BYTES],
    });
    try {
      const frames = [...rx.feed(pcm), ...rx.flush()];
      expect(frames.length).toBe(1);
      expect(frames[0]!.kind).toBe("single");
      if (frames[0]!.kind === "single") {
        expect(utf8Decode(frames[0]!.payload)).toBe(rawUrl);
      }
    } finally {
      rx.dispose();
    }
  });

  it("transfers a 28 B URL via compact-text single 64 B frame (zero fragmentation, <= -70 dBc)", async () => {
    const url = "https://sonicdrop.app/s/9x4k";
    const rawBytes = utf8Encode(url);
    expect(rawBytes.length).toBe(28);
    const { data: payload, compression } = smartCompress(rawBytes, { mime: "text/plain" });
    const compressed = compression === "deflate";

    const frame = encodeCompactTextFrame(payload, compressed);
    expect(frame.length).toBe(STD_FRAME_BYTES);

    const tx = await UltrasonicTransmitter.create({
      profile: "ultra-silent",
      sampleRate: SAMPLE_RATE,
    });
    const pcm = tx.encodeRawFrame(frame);
    const leakage = measureAudibleLeakageDb(pcm, SAMPLE_RATE, 17_500);
    expect(leakage.leakageDbc).toBeLessThanOrEqual(-70);

    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["ultra-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    try {
      const frames = [...rx.feed(pcm), ...rx.flush()];
      expect(frames.length).toBe(1);
      expect(frames[0]!.kind).toBe("compact-text");
      if (frames[0]!.kind === "compact-text") {
        const restored = frames[0]!.compressed
          ? safeInflate(frames[0]!.payload)
          : frames[0]!.payload;
        expect(utf8Decode(restored)).toBe(url);
      }
    } finally {
      rx.dispose();
    }
  });

  it("transfers a 150 B text via zero-fragmentation 64 B chunks and recovers a dropped chunk via XOR parity", async () => {
    const text =
      "SonicDrop zero-stall ultrasonic transfer: self-contained 64 B chunks with pairwise XOR parity recover dropped frames without a 2-part fragmentation cliff!";
    expect(utf8Encode(text).length).toBeGreaterThanOrEqual(150);

    const packed = await packPayload({ kind: "text", text, createdAt: 150 });
    const chunkFrames = encodeAcousticChunks(packed.bytes, 0x4242);
    expect(chunkFrames.length).toBeGreaterThanOrEqual(4);
    for (const f of chunkFrames) expect(f.length).toBe(STD_FRAME_BYTES);

    // Drop the very first data chunk; XOR parity must recover it cleanly over real ggwave PCM.
    const transmitted = chunkFrames.slice(1);
    const tx = await UltrasonicTransmitter.create({
      profile: "fast-silent",
      sampleRate: SAMPLE_RATE,
    });
    const waveforms = transmitted.map((f) => tx.encodeRawFrame(f));
    expect(measureAudibleLeakageDb(waveforms[0]!, SAMPLE_RATE, 17_500).leakageDbc).toBeLessThanOrEqual(
      -70,
    );

    const streamPcm = concatPcm(waveforms, 4_800);
    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["fast-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    const assembler = new AcousticChunkAssembler();
    let reconstructed: Uint8Array | null = null;
    try {
      for (const frame of [...rx.feed(streamPcm), ...rx.flush()]) {
        if (frame.kind !== "chunk") continue;
        const ev = assembler.ingest(frame.payload);
        if (ev?.kind === "complete") {
          reconstructed = ev.data;
          break;
        }
      }
    } finally {
      rx.dispose();
    }

    expect(reconstructed).toEqual(packed.bytes);
    const unpacked = await unpackPayload(reconstructed!);
    expect(unpacked.text).toBe(text);
    expect(unpacked.sha256).toBe(packed.sha256);
  }, 60_000);

  it("completes a full half-duplex 4-byte (1.024 s) silent acoustic ACK round-trip (<= -70 dBc)", async () => {
    const url = "https://sonicdrop.app/s/ack1";
    const rawBytes = utf8Encode(url);
    expect(rawBytes.length).toBe(28);
    const expectedTag = computeAcousticAckTag(rawBytes);

    const { data: payload, compression } = smartCompress(rawBytes, { mime: "text/plain" });
    const dataFrame = encodeCompactTextFrame(payload, compression === "deflate");

    const senderTx = await UltrasonicTransmitter.create({
      profile: "ultra-silent",
      sampleRate: SAMPLE_RATE,
    });
    const dataPcm = senderTx.encodeRawFrame(dataFrame);

    // Receiver decodes data burst, computes ACK tag, and emits a 4-byte silent ACK.
    const receiverRx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["ultra-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    let receivedTag = -1;
    try {
      const decoded = [...receiverRx.feed(dataPcm), ...receiverRx.flush()];
      expect(decoded).toHaveLength(1);
      expect(decoded[0]!.kind).toBe("compact-text");
      if (decoded[0]!.kind === "compact-text") {
        const restored = decoded[0]!.compressed
          ? safeInflate(decoded[0]!.payload)
          : decoded[0]!.payload;
        expect(utf8Decode(restored)).toBe(url);
        receivedTag = computeAcousticAckTag(restored);
      }
    } finally {
      receiverRx.dispose();
    }
    expect(receivedTag).toBe(expectedTag);

    const receiverTx = await UltrasonicTransmitter.create({
      profile: "ultra-silent",
      sampleRate: SAMPLE_RATE,
    });
    const ackPcm = receiverTx.encodeFrame({ kind: "ack", ackTag: receivedTag });
    expect(ackPcm.length / SAMPLE_RATE).toBeCloseTo(1.024, 2);
    expect(measureAudibleLeakageDb(ackPcm, SAMPLE_RATE, 17_500).leakageDbc).toBeLessThanOrEqual(
      -70,
    );

    // Sender listens in 1-slot ACK-only RX mode and confirms exact matching ackTag.
    const senderAckRx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["ultra-silent"],
      frameSizes: [ACK_FRAME_BYTES],
    });
    expect(senderAckRx.activeSlotCount).toBe(1);
    try {
      const ackFrames = [...senderAckRx.feed(ackPcm), ...senderAckRx.flush()];
      expect(ackFrames).toHaveLength(1);
      expect(ackFrames[0]).toEqual({
        kind: "ack",
        frameBytes: ACK_FRAME_BYTES,
        ackTag: expectedTag,
      });
    } finally {
      senderAckRx.dispose();
    }
  });

  it("transfers a packed v3 URL envelope (<= 110 B) in a 2×64 B ultrasonic frame pair", async () => {
    const url = "https://sd.io/ok";
    const packed = await packPayload(
      { kind: "text", text: url, createdAt: 1 },
      { compress: false },
    );
    expect(packed.bytes.length).toBeGreaterThan(25);
    expect(packed.bytes.length).toBeLessThanOrEqual(110);

    const frame = encodeSingleAcousticFrame(packed.bytes);
    expect(frame.length).toBe(STD_FRAME_BYTES * 2);

    const tx = await UltrasonicTransmitter.create({
      profile: "fast-silent",
      sampleRate: SAMPLE_RATE,
    });
    const pcm = tx.encodeRawFrame(frame);
    const leakage = measureAudibleLeakageDb(pcm, SAMPLE_RATE, 17_500);
    expect(leakage.leakageDbc).toBeLessThanOrEqual(-70);

    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["fast-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    try {
      const frames = [...rx.feed(pcm), ...rx.flush()];
      expect(frames.length).toBe(1);
      expect(frames[0]!.kind).toBe("single");
      if (frames[0]!.kind === "single") {
        const decoded = await unpackPayload(frames[0]!.payload);
        expect(decoded.text).toBe(url);
        expect(decoded.sha256).toBe(packed.sha256);
      }
    } finally {
      rx.dispose();
    }
  });

  it("transfers a multi-file ZIP bundle via 96 B compact RaptorQ droplets with packet drop", async () => {
    const packed = await packPayload({
      kind: "bundle",
      files: [
        { name: "hello.txt", data: utf8Encode("SonicDrop ultrasonic bundle! ".repeat(6)) },
        { name: "meta.json", data: utf8Encode('{"version":2,"silent":true}') },
      ],
      createdAt: 100,
    });

    const batch = await createCompactDroplets(packed.bytes, {
      mtu: 64,
      msgId: 0x2026,
      repairSymbols: 4,
    });
    expect(batch.droplets[0]!.length).toBe(74);

    // Drop the first droplet to verify fountain repair over real ultrasonic modulation.
    const transmittedDroplets = batch.droplets.slice(1);
    const tx = await UltrasonicTransmitter.create({
      profile: "fast-silent",
      sampleRate: SAMPLE_RATE,
    });
    const waveforms = transmittedDroplets.map((droplet) =>
      tx.encodeRawFrame(encodeFountainAcousticFrame(droplet)),
    );
    expect(measureAudibleLeakageDb(waveforms[0]!, SAMPLE_RATE, 17_500).leakageDbc).toBeLessThanOrEqual(
      -70,
    );

    const streamPcm = concatPcm(waveforms, 4_800);
    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["fast-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    const assembler = new CompactFountainAssembler();
    let reconstructed: Uint8Array | null = null;
    try {
      const decodedFrames = [...rx.feed(streamPcm), ...rx.flush()];
      for (const frame of decodedFrames) {
        if (frame.kind !== "fountain") continue;
        const ev = assembler.ingest(frame.payload);
        if (ev.kind === "complete") {
          reconstructed = ev.data;
          break;
        }
      }
    } finally {
      rx.dispose();
    }

    expect(reconstructed).toEqual(packed.bytes);
    const unpacked = await unpackPayload(reconstructed!);
    expect(unpacked.metadata.kind).toBe("bundle");
    expect(unpacked.files).toHaveLength(2);
    expect(unpacked.files!.map((f) => f.name)).toEqual(["hello.txt", "meta.json"]);
    expect(unpacked.sha256).toBe(packed.sha256);
  }, 60_000);

  it("round-trips an AES-256-GCM encrypted payload over ultrasonic droplets and enforces passphrase", async () => {
    const secret = "One-time recovery key: ALPHA-BRAVO-CHARLIE-9999";
    const packed = await packPayload(
      { kind: "text", text: secret, createdAt: 200 },
      { passphrase: "ultra-secret-passphrase" },
    );

    const batch = await createCompactDroplets(packed.bytes, {
      mtu: 64,
      msgId: 0x3344,
      repairSymbols: 3,
    });
    const tx = await UltrasonicTransmitter.create({
      profile: "fast-silent",
      sampleRate: SAMPLE_RATE,
    });
    const streamPcm = concatPcm(
      batch.droplets.map((d) => tx.encodeRawFrame(encodeFountainAcousticFrame(d))),
      4_800,
    );

    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["fast-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    const assembler = new CompactFountainAssembler();
    let reconstructed: Uint8Array | null = null;
    try {
      for (const frame of [...rx.feed(streamPcm), ...rx.flush()]) {
        if (frame.kind !== "fountain") continue;
        const ev = assembler.ingest(frame.payload);
        if (ev.kind === "complete") {
          reconstructed = ev.data;
          break;
        }
      }
    } finally {
      rx.dispose();
    }

    expect(reconstructed).not.toBeNull();
    const inspection = inspectEnvelope(reconstructed!);
    expect(inspection.needsPassphrase).toBe(true);
    await expect(
      unpackPayload(reconstructed!, { passphrase: "wrong-passphrase" }),
    ).rejects.toBeInstanceOf(WrongPassphraseError);

    const unlocked = await unpackPayload(reconstructed!, {
      passphrase: "ultra-secret-passphrase",
    });
    expect(unlocked.text).toBe(secret);
    expect(unlocked.sha256).toBe(packed.sha256);
  }, 60_000);

  it("never decodes a frame from pure Gaussian noise (negative control)", async () => {
    const prng = makePrng(99);
    const noise = new Float32Array(SAMPLE_RATE * 2);
    for (let i = 0; i < noise.length; i++) noise[i] = gaussian(prng) * 0.05;

    const rx = await UltrasonicReceiver.create({ sampleRate: SAMPLE_RATE });
    try {
      const frames = [...rx.feed(noise), ...rx.flush()];
      expect(frames).toHaveLength(0);
    } finally {
      rx.dispose();
    }
  });
});

describe("End-to-end optical transport (pipeline + SD2 Base45 + uqr + zxing-wasm + RaptorQ)", () => {
  it("transfers short text via SD2S static QR through real uqr -> RGBA -> zxing-wasm pixel decode", async () => {
    const text = "光码直传测试 · https://sonicdrop.local/clip · 验证码 849201";
    const packed = await packPayload({ kind: "text", text, createdAt: 300 });
    expect(packed.bytes.length).toBeLessThanOrEqual(OPTICAL_DENSITIES.robust.singleFrameMaxBytes);

    const qrText = encodeOpticalText("single", packed.bytes);
    expect(qrText.startsWith("SD2S:")).toBe(true);

    const matrix = generateQrMatrix(qrText, {
      ecc: OPTICAL_DENSITIES.robust.ecc,
      border: OPTICAL_DENSITIES.robust.border,
    });
    const rgba = renderQrMatrixToRgba(matrix, 4);

    const hits = await readBarcodes(
      {
        data: rgba.data,
        width: rgba.width,
        height: rgba.height,
        colorSpace: "srgb",
      } as ImageData,
      {
        formats: ["QRCode"],
        maxNumberOfSymbols: 1,
        tryHarder: false,
        tryRotate: false,
        tryInvert: false,
      },
    );
    expect(hits).toHaveLength(1);

    const frame = decodeOpticalText(hits[0]!.text);
    expect(frame?.kind).toBe("single");

    const unpacked = await unpackPayload(frame!.payload);
    expect(unpacked.text).toBe(text);
    expect(unpacked.sha256).toBe(packed.sha256);
  });

  it("transfers multi-KB files and ZIP bundles via SD2F fountain QR at robust (320 B) & balanced (640 B) with 25% loss + shuffle", async () => {
    const bundlePayload = await packPayload({
      kind: "bundle",
      files: [
        { name: "report.bin", data: deterministicBytes(4_096, 17) },
        { name: "notes.md", data: utf8Encode("# SonicDrop 2.0\n".repeat(120)) },
      ],
      createdAt: 400,
    });

    for (const densityId of ["robust", "balanced"] as const) {
      const preset = OPTICAL_DENSITIES[densityId];
      const msg = await FountainMessage.fromEnvelope(bundlePayload.bytes, {
        mtu: preset.mtu,
        msgId: 5000 + preset.mtu,
        createdAt: 400,
      });

      const [manifestPkt, ...symbolPkts] = msg.packets();
      // Encode every packet to SD2F Base45 text, drop 25% of symbols, and deterministically shuffle.
      const encodedSymbols = symbolPkts.map((pkt) => encodeOpticalText("fountain", pkt));
      const kept = encodedSymbols.filter((_, idx) => idx % 4 !== 1);
      const prng = makePrng(preset.mtu);
      for (let i = kept.length - 1; i > 0; i--) {
        const j = Math.floor(prng() * (i + 1));
        const tmp = kept[i]!;
        kept[i] = kept[j]!;
        kept[j] = tmp;
      }

      // Also pixel-verify the manifest frame through real uqr -> RGBA -> zxing-wasm!
      const manifestText = encodeOpticalText("fountain", manifestPkt!);
      const matrix = generateQrMatrix(manifestText, { ecc: preset.ecc, border: preset.border });
      const rgba = renderQrMatrixToRgba(matrix, 4);
      const scanned = await readBarcodes(
        {
          data: rgba.data,
          width: rgba.width,
          height: rgba.height,
          colorSpace: "srgb",
        } as ImageData,
        { formats: ["QRCode"], maxNumberOfSymbols: 1 },
      );
      expect(scanned).toHaveLength(1);
      const scannedManifest = decodeOpticalText(scanned[0]!.text);
      expect(scannedManifest?.kind).toBe("fountain");

      const assembler = new FountainAssembler({ expectedMtu: preset.mtu });
      let completedBytes: Uint8Array | null = null;
      for (const frameText of kept) {
        const parsed = decodeOpticalText(frameText);
        expect(parsed?.kind).toBe("fountain");
        const ev = assembler.ingest(parsed!.payload);
        if (ev?.kind === "complete") {
          completedBytes = ev.message.data;
          break;
        }
      }
      if (!completedBytes) {
        const ev = assembler.ingest(scannedManifest!.payload);
        if (ev?.kind === "complete") completedBytes = ev.message.data;
      }

      expect(completedBytes, `density=${densityId}`).toEqual(bundlePayload.bytes);
      const unpacked = await unpackPayload(completedBytes!);
      expect(unpacked.metadata.kind).toBe("bundle");
      expect(unpacked.files).toHaveLength(2);
      expect(unpacked.sha256).toBe(bundlePayload.sha256);
    }
  });

  it("transfers lossless Brotli-compressed ZH+EN text through real optical QR (uqr -> zxing-wasm) and ultrasonic chunks", async () => {
    const snippet =
      "声传 SonicDrop 测试：验证码 482910，会议室 B3-402，链接 https://meet.example.com/room/offline-sync-2026，请确认文档已同步并检查离线模式状态。Please verify SHA-256 checksum before saving.";
    const packed = await packPayload({ kind: "text", text: snippet, createdAt: 500 });
    const unpackedRaw = await packPayload(
      { kind: "text", text: snippet, createdAt: 500 },
      { compress: false },
    );
    expect(packed.metadata.compression).toBe("brotli");
    expect(packed.bytes.length).toBeLessThan(unpackedRaw.bytes.length);

    // 1) Optical static SD2S QR -> uqr -> RGBA -> zxing-wasm -> unpackPayload
    const qrText = encodeOpticalText("single", packed.bytes);
    expect(qrText.startsWith("SD2S:")).toBe(true);
    const matrix = generateQrMatrix(qrText, {
      ecc: OPTICAL_DENSITIES.robust.ecc,
      border: OPTICAL_DENSITIES.robust.border,
    });
    const rgba = renderQrMatrixToRgba(matrix, 4);
    const hits = await readBarcodes(
      {
        data: rgba.data,
        width: rgba.width,
        height: rgba.height,
        colorSpace: "srgb",
      } as ImageData,
      { formats: ["QRCode"], maxNumberOfSymbols: 1 },
    );
    expect(hits).toHaveLength(1);
    const parsedOptical = decodeOpticalText(hits[0]!.text);
    expect(parsedOptical?.kind).toBe("single");
    const opticalUnpacked = await unpackPayload(parsedOptical!.payload);
    expect(opticalUnpacked.text).toBe(snippet);
    expect(opticalUnpacked.sha256).toBe(packed.sha256);

    // 2) Ultrasonic 64 B chunk stream -> ggwave PCM -> AcousticChunkAssembler -> unpackPayload
    const chunkFrames = encodeAcousticChunks(packed.bytes, 0x5151);
    const tx = await UltrasonicTransmitter.create({
      profile: "fast-silent",
      sampleRate: SAMPLE_RATE,
    });
    const pcm = concatPcm(
      chunkFrames.map((f) => tx.encodeRawFrame(f)),
      4_800,
    );
    const rx = await UltrasonicReceiver.create({
      sampleRate: SAMPLE_RATE,
      profiles: ["fast-silent"],
      frameSizes: [STD_FRAME_BYTES],
    });
    const assembler = new AcousticChunkAssembler();
    let reconstructed: Uint8Array | null = null;
    try {
      for (const frame of [...rx.feed(pcm), ...rx.flush()]) {
        if (frame.kind !== "chunk") continue;
        const ev = assembler.ingest(frame.payload);
        if (ev?.kind === "complete") {
          reconstructed = ev.data;
          break;
        }
      }
    } finally {
      rx.dispose();
    }
    expect(reconstructed).toEqual(packed.bytes);
    const acousticUnpacked = await unpackPayload(reconstructed!);
    expect(acousticUnpacked.text).toBe(snippet);
    expect(acousticUnpacked.sha256).toBe(packed.sha256);
  }, 60_000);

  it("transfers a 100% bit-exact lossless JPEG (SD3 jxl-jpeg) through RaptorQ FountainMessage -> FountainAssembler -> unpackPayload", async () => {
    const jpegPath = resolve(process.cwd(), "tests/unit/pipeline/fixtures/sample.jpg");
    const rawJpeg = new Uint8Array(readFileSync(jpegPath));
    const originalSha = sha256Hex(rawJpeg);

    const packed = await packPayload({
      kind: "image",
      data: rawJpeg,
      name: "sample.jpg",
      mime: "image/jpeg",
      createdAt: 600,
    });
    expect(packed.metadata.compression).toBe("jxl-jpeg");
    expect(packed.bytes.length).toBeLessThan(rawJpeg.length);

    const preset = OPTICAL_DENSITIES.balanced;
    const msg = await FountainMessage.fromEnvelope(packed.bytes, {
      mtu: preset.mtu,
      msgId: 0x6060,
      createdAt: 600,
    });
    const packets = msg.packets();
    const assembler = new FountainAssembler({ expectedMtu: preset.mtu });
    let completed: Uint8Array | null = null;
    for (const pkt of packets) {
      const qrText = encodeOpticalText("fountain", pkt);
      const decoded = decodeOpticalText(qrText);
      expect(decoded?.kind).toBe("fountain");
      const ev = assembler.ingest(decoded!.payload);
      if (ev?.kind === "complete") {
        completed = ev.message.data;
        break;
      }
    }
    expect(completed).toEqual(packed.bytes);

    const unpacked = await unpackPayload(completed!);
    expect(unpacked.metadata.kind).toBe("image");
    expect(unpacked.metadata.compression).toBe("jxl-jpeg");
    expect(unpacked.data.length).toBe(rawJpeg.length);
    expect(sha256Hex(unpacked.data)).toBe(originalSha);
    expect(unpacked.sha256).toBe(originalSha);
  });
});
