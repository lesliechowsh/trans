import { describe, expect, it } from "vitest";
import {
  FOUNTAIN_MTU,
  FountainAssembler,
  FountainMessage,
  buildFountainPacket,
  packetMeta,
  parseFountainPacket,
} from "../../../src/core/fountain";
import { encodePacketToQrText, decodeQrTextToPacket } from "../../../src/core/optical";
import { buildPacket, utf8Encode } from "../../../src/core/protocol";
import { encodeFrame } from "../../../src/core/modem";

function dataOf(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
}

function ingestAll(message: FountainMessage, skip: (index: number) => boolean = () => false) {
  const assembler = new FountainAssembler();
  const packets = message.packets();
  let complete = null as ReturnType<FountainAssembler["ingest"]> | null;
  for (let i = 0; i < packets.length; i++) {
    if (skip(i)) continue;
    const event = assembler.ingest(packets[i]!);
    if (event?.kind === "complete") {
      complete = event;
      break;
    }
  }
  return { complete, assembler, packets };
}

describe("RFC 6330 fountain link layer", () => {
  it("round-trips a fountain packet and rejects corruption", () => {
    const payload = dataOf(64);
    const packet = buildFountainPacket({
      msgId: 42,
      type: "symbol",
      transferLength: 5000,
      mtu: FOUNTAIN_MTU,
      payload,
    });
    const parsed = parseFountainPacket(packet);
    expect(parsed?.type).toBe("symbol");
    expect(parsed?.msgId).toBe(42);
    expect(parsed?.transferLength).toBe(5000);
    expect(Array.from(parsed!.payload)).toEqual(Array.from(payload));

    const corrupt = packet.slice();
    corrupt[corrupt.length - 1]! ^= 0xff;
    expect(parseFountainPacket(corrupt)).toBeNull();
  });

  it("sends short text inline in the manifest", async () => {
    const message = await FountainMessage.fromText("剪贴板 SonicDrop 🎧", {
      msgId: 7,
      createdAt: 1,
    });
    expect(message.manifest.v).toBe(2);
    expect(message.manifest.text).toBe("剪贴板 SonicDrop 🎧");
    expect(message.packets()).toHaveLength(1);

    const { complete } = ingestAll(message);
    expect(complete?.kind).toBe("complete");
    if (complete?.kind === "complete") {
      expect(new TextDecoder().decode(complete.message.data)).toBe("剪贴板 SonicDrop 🎧");
    }
  });

  it("recovers a 5 KiB file after three symbol packets are lost", async () => {
    const data = dataOf(5000);
    const message = await FountainMessage.fromBytes("file", data, {
      name: "payload.bin",
      mime: "application/octet-stream",
      msgId: 1234,
      createdAt: 1,
    });
    expect(message.manifest.fountain?.symbols).toBeGreaterThan(4);

    const { complete } = ingestAll(message, (index) => index >= 1 && index <= 3);
    expect(complete?.kind).toBe("complete");
    if (complete?.kind === "complete") {
      expect(complete.message.data).toEqual(data);
      expect(complete.message.manifest.sha256).toBe(message.manifest.sha256);
    }
  });

  it("decodes symbols that arrive before the manifest", async () => {
    const data = dataOf(4000);
    const message = await FountainMessage.fromBytes("image", data, {
      name: "photo.jpg",
      mime: "image/jpeg",
      msgId: 99,
      createdAt: 1,
    });
    const [manifest, ...symbols] = message.packets();
    const assembler = new FountainAssembler();
    // Feed every symbol first; the decoder is created from the symbol header
    // (transferLength + mtu), independent of the manifest.
    for (const symbol of symbols) assembler.ingest(symbol);
    const event = assembler.ingest(manifest!);
    expect(event?.kind).toBe("complete");
    if (event?.kind === "complete") expect(event.message.data).toEqual(data);
  });

  it("completes an empty file from its manifest alone", async () => {
    const message = await FountainMessage.fromBytes("file", new Uint8Array(0), {
      name: "empty.bin",
      mime: "application/octet-stream",
      msgId: 5,
      createdAt: 1,
    });
    const { complete } = ingestAll(message);
    expect(complete?.kind).toBe("complete");
    if (complete?.kind === "complete") expect(complete.message.data).toHaveLength(0);
  });

  it("fits every symbol in a QR code and survives the QR text carrier", async () => {
    const data = dataOf(3000);
    const message = await FountainMessage.fromBytes("file", data, {
      name: "qr.bin",
      mime: "application/octet-stream",
      msgId: 321,
      createdAt: 1,
    });
    for (const packet of message.packets()) {
      const text = encodePacketToQrText(packet);
      expect(text.length).toBeLessThan(2953);
      expect(decodeQrTextToPacket(text)).toEqual(packet);
    }
  });

  it("repeats the manifest at least every four symbols", async () => {
    const message = await FountainMessage.fromBytes("file", dataOf(20_000), {
      name: "big.bin",
      mime: "application/octet-stream",
      msgId: 808,
      createdAt: 1,
    });
    const schedule = message.schedule();
    const manifest = message.packets()[0]!;
    let gap = 0;
    for (const packet of schedule) {
      if (packet === manifest) {
        expect(gap).toBeLessThanOrEqual(4);
        gap = 0;
      } else {
        gap += 1;
      }
    }
  });
});

describe("fountain packet and manifest validation", () => {
  it("rejects malformed headers, lengths, CRCs and padding", () => {
    const payload = dataOf(32);
    const packet = buildFountainPacket({
      msgId: 1,
      type: "symbol",
      transferLength: 3200,
      mtu: FOUNTAIN_MTU,
      payload,
    });
    const mut = (fn: (bytes: Uint8Array) => void): Uint8Array => {
      const copy = packet.slice();
      fn(copy);
      return copy;
    };
    expect(parseFountainPacket(mut((b) => (b[0] = 0)))).toBeNull();
    expect(parseFountainPacket(mut((b) => (b[2] = 1)))).toBeNull();
    expect(parseFountainPacket(mut((b) => (b[3] = 9)))).toBeNull();
    expect(parseFountainPacket(mut((b) => (b[4] = b[5] = b[6] = b[7] = 0)))).toBeNull();
    // Declared length longer than the frame, and nonzero padding beyond payload.
    expect(parseFountainPacket(mut((b) => (b[14] = 0xff)))).toBeNull();
    const padded = new Uint8Array(packet.length + 1);
    padded.set(packet);
    padded[packet.length] = 7;
    expect(parseFountainPacket(padded)).toBeNull();
    expect(parseFountainPacket(new Uint8Array(10))).toBeNull();
    expect(parseFountainPacket(mut((b) => (b[16] ^= 0xff)))).toBeNull();
  });

  it("validates every manifest invariant", async () => {
    const msg = await FountainMessage.fromText("manifest test", { msgId: 2, createdAt: 1 });
    const good = msg.manifest;
    const feed = (patch: Record<string, unknown>, headerPatch: { transferLength?: number; mtu?: number } = {}) => {
      const manifest = { ...good, ...patch } as Record<string, unknown>;
      const bytes = buildFountainPacket({
        msgId: headerPatch.mtu === undefined ? good.msgId : good.msgId,
        type: "manifest",
        transferLength: headerPatch.transferLength ?? good.fountain!.transferLength,
        mtu: headerPatch.mtu ?? good.fountain!.mtu,
        payload: utf8Encode(JSON.stringify(manifest)),
      });
      return new FountainAssembler().ingest(bytes);
    };
    expect(feed({ v: 1 })?.kind).toBe("error");
    expect(feed({ msgId: 999 })?.kind).toBe("error");
    expect(feed({ kind: "audio" })?.kind).toBe("error");
    expect(feed({ size: -1 })?.kind).toBe("error");
    expect(feed({ sha256: "nope" })?.kind).toBe("error");
    expect(feed({ fountain: undefined })?.kind).toBe("error");
    expect(feed({ chunks: 7 })?.kind).toBe("error");
    expect(feed({}, { transferLength: 4 })?.kind).toBe("error");
    // Corrupted JSON with a valid CRC.
    const bad = buildFountainPacket({
      msgId: 2,
      type: "manifest",
      transferLength: 4,
      mtu: 0,
      payload: utf8Encode("not json"),
    });
    expect(new FountainAssembler().ingest(bad)?.kind).toBe("error");
  });

  it("reports bad-packet for inconsistent symbol parameters", async () => {
    const msg = await FountainMessage.fromBytes("file", dataOf(3000), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 3,
      createdAt: 1,
    });
    const [manifest, symbol] = msg.packets();
    const assembler = new FountainAssembler();
    assembler.ingest(manifest!);
    const wrongLength = buildFountainPacket({
      msgId: 3,
      type: "symbol",
      transferLength: 9999,
      mtu: FOUNTAIN_MTU,
      payload: symbol!.slice(20),
    });
    expect(assembler.ingest(wrongLength)?.kind).toBe("error");
    const zeroMtu = buildFountainPacket({
      msgId: 4,
      type: "symbol",
      transferLength: 3000,
      mtu: 0,
      payload: symbol!.slice(20),
    });
    expect(assembler.ingest(zeroMtu)?.kind).toBe("error");
    expect(assembler.ingest(new Uint8Array([1, 2, 3]))?.kind).toBe("error");
  });

  it("rejects a hash mismatch, then recovers on the next cycle", async () => {
    const msg = await FountainMessage.fromBytes("file", dataOf(4000), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 4,
      createdAt: 1,
    });
    const [, ...symbols] = msg.packets();
    const lie = { ...msg.manifest, sha256: "0".repeat(64) };
    const badManifest = buildFountainPacket({
      msgId: 4,
      type: "manifest",
      transferLength: lie.fountain!.transferLength,
      mtu: lie.fountain!.mtu,
      payload: utf8Encode(JSON.stringify(lie)),
    });
    const assembler = new FountainAssembler();
    for (const symbol of symbols) assembler.ingest(symbol);
    const event = assembler.ingest(badManifest);
    expect(event?.kind).toBe("error");
    expect(event?.kind === "error" && event.reason).toBe("hash-mismatch");
    // The decoder was reset; a fresh cycle with the true manifest completes.
    let complete = null;
    for (const packet of msg.packets()) {
      const next = assembler.ingest(packet);
      if (next?.kind === "complete") complete = next;
    }
    expect(complete?.kind).toBe("complete");
  });

  it("emits duplicate for a message that already completed", async () => {
    const msg = await FountainMessage.fromText("hi", { msgId: 5, createdAt: 1 });
    const assembler = new FountainAssembler();
    expect(assembler.ingest(msg.packets()[0]!)?.kind).toBe("complete");
    expect(assembler.ingest(msg.packets()[0]!)?.kind).toBe("duplicate");
  });

  it("reports progress against K source symbols, not all sent symbols", async () => {
    const msg = await FountainMessage.fromBytes("file", dataOf(5000), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 6,
      createdAt: 1,
    });
    const K = msg.manifest.fountain!.sourceSymbols;
    expect(K).toBe(Math.ceil(5000 / FOUNTAIN_MTU));
    expect(msg.manifest.fountain!.symbols).toBeGreaterThan(K);
    const assembler = new FountainAssembler();
    const [manifest, first] = msg.packets();
    assembler.ingest(manifest!);
    const progress = assembler.ingest(first!);
    expect(progress?.kind).toBe("progress");
    if (progress?.kind === "progress") {
      expect(progress.total).toBe(K);
      expect(progress.received).toBe(1);
    }
  });

  it("falls back to fountain symbols when inline JSON would not fit", async () => {
    const text = "\u0000".repeat(300);
    const msg = await FountainMessage.fromText(text, { msgId: 7, createdAt: 1 });
    expect(msg.manifest.text).toBeUndefined();
    expect(msg.manifest.fountain!.symbols).toBeGreaterThan(0);
    const { complete } = ingestAll(msg);
    expect(complete?.kind).toBe("complete");
    if (complete?.kind === "complete") {
      expect(new TextDecoder().decode(complete.message.data)).toBe(text);
    }
  });

  it("guards constructor options and schedule bounds", async () => {
    await expect(
      FountainMessage.fromBytes("file", new Uint8Array(1), {
        name: "x",
        mime: "x",
        msgId: 0,
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      FountainMessage.fromText("x", { createdAt: -1 }),
    ).rejects.toThrow(RangeError);
    const msg = await FountainMessage.fromText("x", { msgId: 8, createdAt: 1 });
    expect(() => msg.schedule({ repeatManifestEvery: 0 })).toThrow(RangeError);
  });

  it("packetMeta distinguishes v1, v2 and garbage", async () => {
    const v1 = buildPacket({ msgId: 9, seq: 3, total: 7, flags: 0, payload: dataOf(4) });
    expect(packetMeta(v1)).toMatchObject({ version: 1, msgId: 9, seq: 3, total: 7 });
    const v2msg = await FountainMessage.fromText("x", { msgId: 10, createdAt: 1 });
    expect(packetMeta(v2msg.packets()[0]!)).toMatchObject({ version: 2, msgId: 10 });
    expect(packetMeta(new Uint8Array(5))).toBeNull();
    expect(packetMeta(new Uint8Array(20).fill(1))).toBeNull();
    const unsupported = v1.slice();
    unsupported[2] = 9;
    expect(packetMeta(unsupported)).toBeNull();
  });

  it("reset drops partial state", async () => {
    const msg = await FountainMessage.fromBytes("file", dataOf(2000), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 11,
      createdAt: 1,
    });
    const assembler = new FountainAssembler();
    assembler.ingest(msg.packets()[0]!);
    assembler.ingest(msg.packets()[1]!);
    expect(assembler.active).toBe(1);
    assembler.reset();
    expect(assembler.active).toBe(0);
  });

  it("a completed message is still transferable in the compat band", async () => {
    const msg = await FountainMessage.fromText("频段兼容", { msgId: 12, createdAt: 1 });
    const packet = msg.packets()[0]!;
    const frame = encodeFrame(packet, "compat");
    expect(frame.length).toBe(206_352);
  });
});
