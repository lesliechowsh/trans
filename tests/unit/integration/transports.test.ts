import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";
import { FountainAssembler, FountainMessage, ensureRaptorQ } from "../../../src/core/fountain";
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
  unpackPayload,
} from "../../../src/core/pipeline";
import { sha256Hex, utf8Encode } from "../../../src/core/protocol";

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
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

describe("End-to-end optical transport (pipeline + SD2 Base45 + uqr + zxing-wasm + RaptorQ)", () => {
  it("transfers short text via SD2S static QR through real uqr -> RGBA -> zxing-wasm pixel decode", async () => {
    const text = "光码直传测试 · https://trans.local/clip · 验证码 849201";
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
        { name: "notes.md", data: utf8Encode("# Trans 光传\n".repeat(120)) },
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
      const encodedSymbols = symbolPkts.map((pkt) => encodeOpticalText("fountain", pkt));
      const kept = encodedSymbols.filter((_, idx) => idx % 4 !== 1);
      const prng = makePrng(preset.mtu);
      for (let i = kept.length - 1; i > 0; i--) {
        const j = Math.floor(prng() * (i + 1));
        const tmp = kept[i]!;
        kept[i] = kept[j]!;
        kept[j] = tmp;
      }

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

  it("transfers lossless Brotli-compressed ZH+EN text through real optical QR (uqr -> zxing-wasm)", async () => {
    const snippet =
      "光传 Trans 测试：验证码 482910，会议室 B3-402，链接 https://meet.example.com/room/offline-sync-2026，请确认文档已同步并检查离线模式状态。Please verify SHA-256 checksum before saving.";
    const packed = await packPayload({ kind: "text", text: snippet, createdAt: 500 });
    const unpackedRaw = await packPayload(
      { kind: "text", text: snippet, createdAt: 500 },
      { compress: false },
    );
    expect(packed.metadata.compression).toBe("brotli");
    expect(packed.bytes.length).toBeLessThan(unpackedRaw.bytes.length);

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
  });

  it("round-trips an AES-256-GCM encrypted payload through optical QR and enforces passphrase", async () => {
    const secret = "One-time recovery key: ALPHA-BRAVO-CHARLIE-9999";
    const packed = await packPayload(
      { kind: "text", text: secret, createdAt: 200 },
      { passphrase: "ultra-secret-passphrase" },
    );
    const qrText = encodeOpticalText("single", packed.bytes);
    const frame = decodeOpticalText(qrText);
    expect(frame?.kind).toBe("single");

    const inspection = inspectEnvelope(frame!.payload);
    expect(inspection.needsPassphrase).toBe(true);
    await expect(
      unpackPayload(frame!.payload, { passphrase: "wrong-passphrase" }),
    ).rejects.toBeInstanceOf(WrongPassphraseError);

    const unlocked = await unpackPayload(frame!.payload, {
      passphrase: "ultra-secret-passphrase",
    });
    expect(unlocked.text).toBe(secret);
    expect(unlocked.sha256).toBe(packed.sha256);
  });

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
