import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  COMPACT_DROPLET_HEADER_BYTES,
  FOUNTAIN_HEADER_SIZE,
  FOUNTAIN_MTU,
  FOUNTAIN_MTU_PRESETS,
  CompactFountainAssembler,
  FountainAssembler,
  FountainMessage,
  MIN_FOUNTAIN_MTU,
  alignFountainMtu,
  buildFountainPacket,
  createCompactDroplets,
  ensureRaptorQ,
  packetMeta,
  parseCompactDroplet,
  parseFountainPacket,
} from "../../../src/core/fountain";
import { packPayload, unpackPayload } from "../../../src/core/pipeline";
import { utf8Encode } from "../../../src/core/protocol";

function dataOf(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
}

function ingestAll(
  message: FountainMessage,
  skip: (index: number) => boolean = () => false,
  assembler: FountainAssembler = new FountainAssembler(),
) {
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

beforeAll(async () => {
  await ensureRaptorQ();
});

describe("RFC 6330 fountain link layer (parameterized MTU)", () => {
  it("aligns and validates per-transport MTUs cleanly", () => {
    expect(alignFountainMtu(64)).toBe(64);
    expect(alignFountainMtu(320)).toBe(320);
    expect(alignFountainMtu(640)).toBe(640);
    expect(alignFountainMtu(1100)).toBe(1096);
    expect(alignFountainMtu(1312)).toBe(1312);
    expect(FOUNTAIN_MTU_PRESETS.ultrasonic).toBe(64);
    expect(FOUNTAIN_MTU_PRESETS.opticalRobust).toBe(320);
    expect(FOUNTAIN_MTU_PRESETS.opticalBalanced).toBe(640);
    expect(FOUNTAIN_MTU_PRESETS.opticalTurbo).toBe(1096);

    expect(() => alignFountainMtu(63)).toThrow(RangeError);
    expect(() => alignFountainMtu(FOUNTAIN_MTU + 1)).toThrow(RangeError);
    expect(() => alignFountainMtu(64.5)).toThrow(RangeError);
  });

  it("round-trips a fountain packet and rejects corruption", () => {
    const payload = dataOf(68);
    const packet = buildFountainPacket({
      msgId: 42,
      type: "symbol",
      transferLength: 5000,
      mtu: 64,
      payload,
    });
    const parsed = parseFountainPacket(packet);
    expect(parsed?.type).toBe("symbol");
    expect(parsed?.msgId).toBe(42);
    expect(parsed?.transferLength).toBe(5000);
    expect(parsed?.mtu).toBe(64);
    expect(Array.from(parsed!.payload)).toEqual(Array.from(payload));

    const corrupt = packet.slice();
    corrupt[corrupt.length - 1]! ^= 0xff;
    expect(parseFountainPacket(corrupt)).toBeNull();
  });

  it("round-trips across parameterized MTUs 64, 320, 640, 1100, and 1312 with packet loss", async () => {
    const cases: Array<{ mtu: number; expectedMtu: number; size: number }> = [
      { mtu: 64, expectedMtu: 64, size: 700 },
      { mtu: 320, expectedMtu: 320, size: 2400 },
      { mtu: 640, expectedMtu: 640, size: 4800 },
      { mtu: 1100, expectedMtu: 1096, size: 7000 },
      { mtu: 1312, expectedMtu: 1312, size: 5000 },
    ];

    for (const tc of cases) {
      const data = dataOf(tc.size);
      const message = await FountainMessage.fromBytes("file", data, {
        name: `mtu-${tc.mtu}.bin`,
        mime: "application/octet-stream",
        msgId: 1000 + tc.mtu,
        createdAt: 1,
        mtu: tc.mtu,
      });

      expect(message.mtu).toBe(tc.expectedMtu);
      expect(message.manifest.fountain?.mtu).toBe(tc.expectedMtu);
      expect(message.manifest.fountain?.sourceSymbols).toBe(Math.ceil(tc.size / tc.expectedMtu));

      // Verify every symbol packet carries exact (mtu + 4) payload bytes.
      const packets = message.packets();
      for (let i = 1; i < packets.length; i++) {
        expect(packets[i]!.length).toBe(FOUNTAIN_HEADER_SIZE + tc.expectedMtu + 4);
      }

      // Drop first 3 symbol packets and recover from repair symbols.
      const { complete } = ingestAll(message, (index) => index >= 1 && index <= 3);
      expect(complete?.kind, `mtu=${tc.mtu}`).toBe("complete");
      if (complete?.kind === "complete") {
        expect(complete.message.data).toEqual(data);
        expect(complete.message.manifest.sha256).toBe(message.manifest.sha256);
      }
    }
  });

  it("round-trips a packed v3 envelope via FountainMessage.fromEnvelope", async () => {
    const packed = await packPayload(
      {
        kind: "bundle",
        files: [
          { name: "hello.txt", data: utf8Encode("Hello over RaptorQ! ".repeat(40)) },
          { name: "data.json", data: utf8Encode('{"ok":true,"n":42}') },
        ],
      },
      { passphrase: "qr-secret" },
    );

    const msg = await FountainMessage.fromEnvelope(packed.bytes, {
      mtu: 320,
      msgId: 7777,
      createdAt: 42,
      repairSymbols: 12,
    });
    expect(msg.mtu).toBe(320);

    // Deliver symbols in reverse order before manifest.
    const [manifest, ...symbols] = msg.packets();
    const assembler = new FountainAssembler({ expectedMtu: 320 });
    for (const sym of symbols.reverse()) assembler.ingest(sym);
    const ev = assembler.ingest(manifest!);
    expect(ev?.kind).toBe("complete");
    if (ev?.kind === "complete") {
      const unpacked = await unpackPayload(ev.message.data, { passphrase: "qr-secret" });
      expect(unpacked.metadata.kind).toBe("bundle");
      expect(unpacked.files).toHaveLength(2);
      expect(unpacked.sha256).toBe(packed.sha256);
    }
  });

  it("sends short text inline by default and supports forced fountain mode (inline: false)", async () => {
    const inlineMsg = await FountainMessage.fromText("剪贴板 SonicDrop 🎧", {
      msgId: 7,
      createdAt: 1,
    });
    expect(inlineMsg.manifest.v).toBe(2);
    expect(inlineMsg.manifest.text).toBe("剪贴板 SonicDrop 🎧");
    expect(inlineMsg.mtu).toBe(0);
    expect(inlineMsg.packets()).toHaveLength(1);

    const { complete } = ingestAll(inlineMsg);
    expect(complete?.kind).toBe("complete");
    if (complete?.kind === "complete") {
      expect(new TextDecoder().decode(complete.message.data)).toBe("剪贴板 SonicDrop 🎧");
    }

    // Force fountain symbols at mtu=64 even for short text.
    const fountainText = await FountainMessage.fromText("short text", {
      msgId: 70,
      createdAt: 1,
      mtu: 64,
      inline: false,
    });
    expect(fountainText.manifest.text).toBeUndefined();
    expect(fountainText.mtu).toBe(64);
    expect(fountainText.packets().length).toBeGreaterThan(2);
    const res = ingestAll(fountainText);
    expect(res.complete?.kind).toBe("complete");
    if (res.complete?.kind === "complete") {
      expect(new TextDecoder().decode(res.complete.message.data)).toBe("short text");
    }
  });

  it("decodes symbols that arrive before the manifest and completes empty files", async () => {
    const data = dataOf(4000);
    const message = await FountainMessage.fromBytes("image", data, {
      name: "photo.jpg",
      mime: "image/jpeg",
      msgId: 99,
      createdAt: 1,
      mtu: 640,
    });
    const [manifest, ...symbols] = message.packets();
    const assembler = new FountainAssembler();
    for (const symbol of symbols) assembler.ingest(symbol);
    const event = assembler.ingest(manifest!);
    expect(event?.kind).toBe("complete");
    if (event?.kind === "complete") expect(event.message.data).toEqual(data);

    const emptyMsg = await FountainMessage.fromBytes("file", new Uint8Array(0), {
      name: "empty.bin",
      mime: "application/octet-stream",
      msgId: 5,
      createdAt: 1,
    });
    const emptyRes = ingestAll(emptyMsg);
    expect(emptyRes.complete?.kind).toBe("complete");
    if (emptyRes.complete?.kind === "complete") expect(emptyRes.complete.message.data).toHaveLength(0);
  });

  it("repeats the manifest at least every four symbols", async () => {
    const message = await FountainMessage.fromBytes("file", dataOf(10_000), {
      name: "big.bin",
      mime: "application/octet-stream",
      msgId: 808,
      createdAt: 1,
      mtu: 640,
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

describe("fountain packet, manifest, and assembler option validation", () => {
  it("rejects malformed headers, lengths, CRCs, non-zero padding, and non-8-byte-aligned MTUs", () => {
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
    expect(parseFountainPacket(mut((b) => (b[14] = 0xff)))).toBeNull();
    const padded = new Uint8Array(packet.length + 1);
    padded.set(packet);
    padded[packet.length] = 7;
    expect(parseFountainPacket(padded)).toBeNull();
    expect(parseFountainPacket(new Uint8Array(10))).toBeNull();
    expect(parseFountainPacket(mut((b) => (b[16] ^= 0xff)))).toBeNull();

    // Non-8-byte-aligned MTU (e.g. 70) is rejected by FountainAssembler.
    const unaligned = buildFountainPacket({
      msgId: 55,
      type: "symbol",
      transferLength: 500,
      mtu: 70,
      payload: new Uint8Array(74),
    });
    expect(new FountainAssembler().ingest(unaligned)?.kind).toBe("error");
  });

  it("enforces FountainAssembler maxMtu, expectedMtu, and maxMessageBytes options", async () => {
    expect(() => new FountainAssembler({ maxMtu: 320, expectedMtu: 640 })).toThrow(RangeError);
    expect(() => new FountainAssembler({ maxMessageBytes: 0 })).toThrow(RangeError);

    const msg640 = await FountainMessage.fromBytes("file", dataOf(1500), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 61,
      mtu: 640,
    });

    // Reject when mtu > maxMtu.
    const smallAssembler = new FountainAssembler({ maxMtu: 320 });
    expect(smallAssembler.ingest(msg640.packets()[0]!)?.kind).toBe("error");
    expect(smallAssembler.ingest(msg640.packets()[1]!)?.kind).toBe("error");

    // Reject when mtu !== expectedMtu.
    const exactAssembler = new FountainAssembler({ expectedMtu: 64 });
    expect(exactAssembler.ingest(msg640.packets()[1]!)?.kind).toBe("error");
  });

  it("validates every manifest invariant", async () => {
    const msg = await FountainMessage.fromText("manifest test", { msgId: 2, createdAt: 1 });
    const good = msg.manifest;
    const feed = (
      patch: Record<string, unknown>,
      headerPatch: { transferLength?: number; mtu?: number } = {},
    ) => {
      const manifest = { ...good, ...patch } as Record<string, unknown>;
      const bytes = buildFountainPacket({
        msgId: good.msgId,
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

    const bad = buildFountainPacket({
      msgId: 2,
      type: "manifest",
      transferLength: 4,
      mtu: 0,
      payload: utf8Encode("not json"),
    });
    expect(new FountainAssembler().ingest(bad)?.kind).toBe("error");
  });

  it("reports bad-packet for inconsistent symbol parameters and recovers after hash mismatch", async () => {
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
    expect(assembler.ingest(new Uint8Array([1, 2, 3]))?.kind).toBe("error");

    // Hash mismatch recovery.
    const msg2 = await FountainMessage.fromBytes("file", dataOf(2000), {
      name: "y.bin",
      mime: "application/octet-stream",
      msgId: 4,
      createdAt: 1,
      mtu: 320,
    });
    const [, ...symbols] = msg2.packets();
    const lie = { ...msg2.manifest, sha256: "0".repeat(64) };
    const badManifest = buildFountainPacket({
      msgId: 4,
      type: "manifest",
      transferLength: lie.fountain!.transferLength,
      mtu: lie.fountain!.mtu,
      payload: utf8Encode(JSON.stringify(lie)),
    });
    const a2 = new FountainAssembler();
    for (const s of symbols) a2.ingest(s);
    const errEv = a2.ingest(badManifest);
    expect(errEv?.kind).toBe("error");
    expect(errEv?.kind === "error" && errEv.reason).toBe("hash-mismatch");

    let complete = null;
    for (const p of msg2.packets()) {
      const next = a2.ingest(p);
      if (next?.kind === "complete") complete = next;
    }
    expect(complete?.kind).toBe("complete");
  });

  it("emits duplicate for completed messages, reports K progress, handles inline fallback and guards", async () => {
    const msg = await FountainMessage.fromText("hi", { msgId: 5, createdAt: 1 });
    const assembler = new FountainAssembler();
    expect(assembler.ingest(msg.packets()[0]!)?.kind).toBe("complete");
    expect(assembler.ingest(msg.packets()[0]!)?.kind).toBe("duplicate");

    const fileMsg = await FountainMessage.fromBytes("file", dataOf(5000), {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 6,
      createdAt: 1,
      mtu: 640,
    });
    const K = fileMsg.manifest.fountain!.sourceSymbols;
    expect(K).toBe(Math.ceil(5000 / 640));
    const a2 = new FountainAssembler();
    const [manifest, first] = fileMsg.packets();
    a2.ingest(manifest!);
    const progress = a2.ingest(first!);
    expect(progress?.kind).toBe("progress");
    if (progress?.kind === "progress") {
      expect(progress.total).toBe(K);
      expect(progress.received).toBe(1);
    }

    // Inline JSON escaping overflow falls back to fountain symbols.
    const escapedText = "\u0000".repeat(300);
    const fallbackMsg = await FountainMessage.fromText(escapedText, { msgId: 7, createdAt: 1 });
    expect(fallbackMsg.manifest.text).toBeUndefined();
    expect(fallbackMsg.manifest.fountain!.symbols).toBeGreaterThan(0);
    const res = ingestAll(fallbackMsg);
    expect(res.complete?.kind).toBe("complete");

    // Constructor & schedule bounds.
    await expect(
      FountainMessage.fromBytes("file", new Uint8Array(1), { name: "x", mime: "x", msgId: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(FountainMessage.fromText("x", { createdAt: -1 })).rejects.toThrow(RangeError);
    await expect(
      FountainMessage.fromBytes("file", new Uint8Array(10), {
        name: "x",
        mime: "x",
        repairSymbols: -1,
      }),
    ).rejects.toThrow(RangeError);
    expect(() => msg.schedule({ repeatManifestEvery: 0 })).toThrow(RangeError);

    // reset drops partial state.
    expect(a2.active).toBe(1);
    a2.reset();
    expect(a2.active).toBe(0);
  });

  it("packetMeta distinguishes v1, v2 and garbage", async () => {
    const v1 = new Uint8Array(24);
    v1[0] = 0x53;
    v1[1] = 0x44;
    v1[2] = 1;
    v1[7] = 9;
    v1[9] = 3;
    v1[11] = 7;
    expect(packetMeta(v1)).toMatchObject({ version: 1, msgId: 9, seq: 3, total: 7 });

    const v2msg = await FountainMessage.fromText("x", { msgId: 10, createdAt: 1 });
    expect(packetMeta(v2msg.packets()[0]!)).toMatchObject({ version: 2, msgId: 10 });
    expect(packetMeta(new Uint8Array(5))).toBeNull();
    expect(packetMeta(new Uint8Array(20).fill(1))).toBeNull();
    const unsupported = v1.slice();
    unsupported[2] = 9;
    expect(packetMeta(unsupported)).toBeNull();
  });
});

describe("compact ultrasonic Tier-2 droplets (mtu=64, 74 B exact)", () => {
  it("round-trips a packed v3 envelope with exact 74-byte droplets and loss recovery", async () => {
    const packed = await packPayload({
      kind: "text",
      text: "Ultrasonic Tier-2 RaptorQ droplet test! ".repeat(15),
    });

    const batch = await createCompactDroplets(packed.bytes, { mtu: 64, msgId: 0x1234 });
    expect(batch.mtu).toBe(64);
    expect(batch.transferLength).toBe(packed.bytes.length);
    expect(batch.droplets.length).toBeGreaterThan(batch.sourceSymbols);

    // Every droplet at mtu=64 is 6 B header + 68 B RaptorQ symbol = 74 B exact.
    for (const droplet of batch.droplets) {
      expect(droplet.length).toBe(COMPACT_DROPLET_HEADER_BYTES + MIN_FOUNTAIN_MTU + 4);
      expect(droplet.length).toBe(74);
    }

    // Drop the first 2 droplets and deliver the rest out of order.
    const assembler = new CompactFountainAssembler();
    const remaining = batch.droplets.slice(2).reverse();
    let completeData: Uint8Array | null = null;
    for (const d of remaining) {
      const ev = assembler.ingest(d);
      if (ev.kind === "complete") {
        completeData = ev.data;
        break;
      }
    }
    expect(completeData).toEqual(packed.bytes);
    const decoded = await unpackPayload(completeData!);
    expect(decoded.sha256).toBe(packed.sha256);

    // Duplicate droplet after completion emits duplicate.
    expect(assembler.ingest(batch.droplets[0]!).kind).toBe("duplicate");
  });

  it("validates compact droplet creation, parsing, mismatch, eviction, and reset", async () => {
    await expect(createCompactDroplets(new Uint8Array(0))).rejects.toThrow(RangeError);
    await expect(createCompactDroplets(new Uint8Array(70_000))).rejects.toThrow(RangeError);
    await expect(createCompactDroplets(new Uint8Array(10), { msgId: 0 })).rejects.toThrow(
      RangeError,
    );

    expect(parseCompactDroplet(new Uint8Array(10))).toBeNull();

    const batch = await createCompactDroplets(dataOf(200), { mtu: 64, msgId: 7 });
    const sample = batch.droplets[0]!;
    const badMsgId = sample.slice();
    badMsgId[0] = 0;
    badMsgId[1] = 0;
    expect(parseCompactDroplet(badMsgId)).toBeNull();

    const badLen = sample.slice();
    badLen[2] = 0;
    badLen[3] = 0;
    expect(parseCompactDroplet(badLen)).toBeNull();

    const badVer = sample.slice();
    badVer[4] = 0x20;
    expect(parseCompactDroplet(badVer)).toBeNull();

    const badMtu = sample.slice();
    badMtu[5] = 2; // 16 < 64
    expect(parseCompactDroplet(badMtu)).toBeNull();

    const wrongSize = new Uint8Array(sample.length + 2);
    wrongSize.set(sample);
    expect(parseCompactDroplet(wrongSize)).toBeNull();

    const assembler = new CompactFountainAssembler();
    expect(assembler.ingest(new Uint8Array(5)).kind).toBe("error");

    // Header mismatch on existing msgId is rejected.
    expect(assembler.ingest(sample).kind).toBe("progress");
    const mismatch = sample.slice();
    mismatch[3] = 0xff; // different transferLength
    expect(assembler.ingest(mismatch).kind).toBe("error");

    // Eviction caps active messages at 8.
    for (let id = 100; id < 115; id++) {
      const b = await createCompactDroplets(dataOf(300), { mtu: 64, msgId: id });
      assembler.ingest(b.droplets[0]!);
    }
    expect(assembler.active).toBeLessThanOrEqual(8);
    assembler.reset();
    expect(assembler.active).toBe(0);
  });
});

describe("property tests (fast-check)", () => {
  it("buildFountainPacket and parseFountainPacket are strict inverses", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 0xffffffff }),
        fc.constantFrom<"manifest" | "symbol">("manifest", "symbol"),
        fc.integer({ min: 0, max: 100_000 }),
        fc.constantFrom(64, 320, 640, 1096, 1312),
        fc.uint8Array({ maxLength: 256 }),
        (msgId, type, transferLength, mtu, payload) => {
          const raw = buildFountainPacket({ msgId, type, transferLength, mtu, payload });
          const parsed = parseFountainPacket(raw);
          expect(parsed).not.toBeNull();
          expect(parsed!.msgId).toBe(msgId);
          expect(parsed!.type).toBe(type);
          expect(parsed!.transferLength).toBe(transferLength);
          expect(parsed!.mtu).toBe(mtu);
          expect(parsed!.payload).toEqual(payload);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("parameterized-MTU fountain round-trips arbitrary payloads across 64/320/640/1100", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(64, 320, 640, 1100),
        fc.uint8Array({ minLength: 1, maxLength: 1200 }),
        async (mtu, payload) => {
          const msg = await FountainMessage.fromBytes("file", payload, {
            name: "prop.bin",
            mime: "application/octet-stream",
            mtu,
          });
          const { complete } = ingestAll(msg);
          expect(complete?.kind).toBe("complete");
          if (complete?.kind === "complete") {
            expect(complete.message.data).toEqual(payload);
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});
