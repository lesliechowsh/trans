import CRC32 from "crc-32";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ACK_FRAME_BYTES,
  ACK_FRAME_MAGIC,
  AcousticChunkAssembler,
  AcousticPartReassembler,
  CHUNK_DATA_BYTES,
  CHUNK_FRAME_MAGIC,
  COMPACT_TEXT_MAX_BYTES,
  COMPACT_TEXT_SHORT_MAX,
  MAX_CHUNK_PAYLOAD_BYTES,
  MAX_FRAME_PARTS,
  PARITY_FRAME_MAGIC,
  PART_FRAME_MAGIC,
  PART_MAX_CHUNK,
  SHORT_FRAME_BYTES,
  SHORT_MAX_PAYLOAD,
  SHORT_SINGLE_MAGIC,
  SHORT_TEXT_MAGIC,
  STD_FOUNTAIN_DIRECT_MAX,
  STD_FOUNTAIN_MAGIC,
  STD_FOUNTAIN_MAX_PAYLOAD,
  STD_FRAME_BYTES,
  STD_SINGLE_DIRECT_MAX,
  STD_SINGLE_MAGIC,
  STD_SINGLE_MAX_PAYLOAD,
  STD_TEXT_MAGIC,
  computeAcousticAckTag,
  decodeAcousticAckFrame,
  decodeAcousticFrame,
  decodeAcousticPartFrame,
  encodeAcousticAckFrame,
  encodeAcousticChunks,
  encodeAcousticFrame,
  encodeCompactTextFrame,
  encodeFountainAcousticFrame,
  encodeSingleAcousticFrame,
  splitAcousticWireFrames,
} from "../../../src/core/acoustic/framing";

function sealCrc(frame: Uint8Array): Uint8Array {
  const out = frame.slice();
  const crc = CRC32.buf(out.subarray(0, out.length - 4)) >>> 0;
  out[out.length - 4] = (crc >>> 24) & 0xff;
  out[out.length - 3] = (crc >>> 16) & 0xff;
  out[out.length - 2] = (crc >>> 8) & 0xff;
  out[out.length - 1] = crc & 0xff;
  return out;
}

describe("acoustic/framing", () => {
  it("packs 1..25 B into 32 B, 26..57 B into 64 B, and 58..110 B into 2×64 B part frames", () => {
    const shortPayload = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xff]);
    const shortFrame = encodeSingleAcousticFrame(shortPayload, 0x05);
    expect(shortFrame.length).toBe(SHORT_FRAME_BYTES);
    expect(shortFrame[0]).toBe(SHORT_SINGLE_MAGIC);
    expect(splitAcousticWireFrames(shortFrame)).toHaveLength(1);

    expect(decodeAcousticFrame(shortFrame)).toEqual({
      kind: "single",
      frameBytes: SHORT_FRAME_BYTES,
      flags: 0x05,
      payload: shortPayload,
    });

    const directStdPayload = new Uint8Array(40).map((_, i) => (i * 19 + 3) & 0xff);
    const directStdFrame = encodeAcousticFrame({ kind: "single", payload: directStdPayload });
    expect(directStdFrame.length).toBe(STD_FRAME_BYTES);
    expect(directStdFrame[0]).toBe(STD_SINGLE_MAGIC);
    expect(splitAcousticWireFrames(directStdFrame)).toHaveLength(1);

    expect(decodeAcousticFrame(directStdFrame)).toEqual({
      kind: "single",
      frameBytes: STD_FRAME_BYTES,
      flags: 0,
      payload: directStdPayload,
    });

    const multiPartPayload = new Uint8Array(89).map((_, i) => (i * 29 + 7) & 0xff);
    const multiPartFrame = encodeSingleAcousticFrame(multiPartPayload, 0xa5);
    expect(multiPartFrame.length).toBe(STD_FRAME_BYTES * 2);
    expect(multiPartFrame[0]).toBe(PART_FRAME_MAGIC);
    expect(multiPartFrame[STD_FRAME_BYTES]).toBe(PART_FRAME_MAGIC);
    expect(splitAcousticWireFrames(multiPartFrame)).toHaveLength(2);

    expect(decodeAcousticFrame(multiPartFrame)).toEqual({
      kind: "single",
      frameBytes: STD_FRAME_BYTES,
      flags: 0xa5,
      payload: multiPartPayload,
    });
  });

  it("encodes and decodes ultra-compact single-frame text bursts (32 B & 64 B, zero fragmentation)", () => {
    const shortText = new TextEncoder().encode("https://sd.io/a1");
    const f32 = encodeAcousticFrame({ kind: "compact-text", payload: shortText, compressed: false });
    expect(f32.length).toBe(SHORT_FRAME_BYTES);
    expect(f32[0]).toBe(SHORT_TEXT_MAGIC);
    expect(decodeAcousticFrame(f32)).toEqual({
      kind: "compact-text",
      frameBytes: SHORT_FRAME_BYTES,
      compressed: false,
      payload: shortText,
    });

    const medText = new Uint8Array(48).map((_, i) => (i * 13 + 7) & 0xff);
    const f64 = encodeCompactTextFrame(medText, true);
    expect(f64.length).toBe(STD_FRAME_BYTES);
    expect(f64[0]).toBe(STD_TEXT_MAGIC);
    expect(decodeAcousticFrame(f64)).toEqual({
      kind: "compact-text",
      frameBytes: STD_FRAME_BYTES,
      compressed: true,
      payload: medText,
    });

    expect(() => encodeCompactTextFrame(new Uint8Array(0), false)).toThrow(RangeError);
    expect(() => encodeCompactTextFrame(new Uint8Array(COMPACT_TEXT_MAX_BYTES + 1), false)).toThrow(
      RangeError,
    );

    // Reject reserved flag bits or out-of-range lengths on compact text frames
    for (const [size, magic, flags, len] of [
      [SHORT_FRAME_BYTES, SHORT_TEXT_MAGIC, 0x02, 5],
      [SHORT_FRAME_BYTES, SHORT_TEXT_MAGIC, 0x00, 0],
      [SHORT_FRAME_BYTES, SHORT_TEXT_MAGIC, 0x00, COMPACT_TEXT_SHORT_MAX + 1],
      [STD_FRAME_BYTES, STD_TEXT_MAGIC, 0x04, 30],
      [STD_FRAME_BYTES, STD_TEXT_MAGIC, 0x00, 0],
      [STD_FRAME_BYTES, STD_TEXT_MAGIC, 0x00, COMPACT_TEXT_MAX_BYTES + 1],
    ] as const) {
      const f = new Uint8Array(size);
      f[0] = magic;
      f[1] = flags;
      f[2] = len;
      expect(decodeAcousticFrame(sealCrc(f))).toBeNull();
    }
  });

  it("encodes zero-fragmentation 64 B chunks + XOR parity and recovers dropped/out-of-order chunks via peeling", () => {
    expect(() => encodeAcousticChunks(new Uint8Array(0))).toThrow(RangeError);
    expect(() => encodeAcousticChunks(new Uint8Array(MAX_CHUNK_PAYLOAD_BYTES + 1))).toThrow(RangeError);

    // N = 1 chunk: emits 1 data frame, completes immediately
    const tiny = new Uint8Array(30).map((_, i) => i + 1);
    const oneChunk = encodeAcousticChunks(tiny, 0x1234);
    expect(oneChunk).toHaveLength(1);
    expect(oneChunk[0]!.length).toBe(STD_FRAME_BYTES);
    expect(oneChunk[0]![0]).toBe(CHUNK_FRAME_MAGIC);
    expect(decodeAcousticFrame(oneChunk[0]!)).toEqual({
      kind: "chunk",
      frameBytes: STD_FRAME_BYTES,
      payload: oneChunk[0],
    });
    expect(encodeAcousticFrame({ kind: "chunk", payload: oneChunk[0]! })).toEqual(oneChunk[0]);

    const asm = new AcousticChunkAssembler(2);
    expect(asm.ingest(oneChunk[0]!)).toEqual({ kind: "complete", msgId: 0x1234, data: tiny });
    expect(asm.activeMessageCount).toBe(0);

    // N = 2 chunks: [c0, c1, p(0^1)] -> drop c0, recover via c1 + p(0^1)
    const twoPayload = new Uint8Array(80).map((_, i) => (i * 17 + 3) & 0xff);
    const twoSchedule = encodeAcousticChunks(twoPayload);
    expect(twoSchedule).toHaveLength(3);
    expect(twoSchedule[2]![0]).toBe(PARITY_FRAME_MAGIC);
    expect(asm.ingest(twoSchedule[1]!)).toMatchObject({ kind: "progress", received: 1, total: 2 });
    // Duplicate data chunk stays at received=1
    expect(asm.ingest(twoSchedule[1]!)).toMatchObject({ kind: "progress", received: 1, total: 2 });
    const twoDone = asm.ingest(twoSchedule[2]!);
    expect(twoDone).toMatchObject({ kind: "complete", data: twoPayload });

    // N = 3 chunks: [c0, c1, p(0^1), c2, p(0^1^2)] -> cascading peeling recovery when BOTH c0 AND c2 drop!
    const threePayload = new Uint8Array(140).map((_, i) => (i * 23 + 9) & 0xff);
    const threeSchedule = encodeAcousticChunks(threePayload, 0x7777);
    expect(threeSchedule).toHaveLength(5);
    // Feed full parity first (2 missing -> stored), then duplicate parity, then c1, then p(0^1) -> cascades c0 then c2!
    expect(asm.ingest(threeSchedule[4]!)).toEqual({ kind: "progress", msgId: 0x7777, received: 0, total: 3 });
    expect(asm.ingest(threeSchedule[4]!)).toEqual({ kind: "progress", msgId: 0x7777, received: 0, total: 3 });
    expect(asm.ingest(threeSchedule[1]!)).toEqual({ kind: "progress", msgId: 0x7777, received: 1, total: 3 });
    expect(asm.ingest(threeSchedule[2]!)).toEqual({ kind: "complete", msgId: 0x7777, data: threePayload });

    // Already-satisfied parity frame is pruned cleanly without completing prematurely (N=4)
    const fourPayload = new Uint8Array(190).map((_, i) => (i * 11 + 2) & 0xff);
    const fourSchedule = encodeAcousticChunks(fourPayload, 0x8888);
    expect(fourSchedule).toHaveLength(7);
    expect(asm.ingest(fourSchedule[0]!)).toEqual({ kind: "progress", msgId: 0x8888, received: 1, total: 4 });
    expect(asm.ingest(fourSchedule[1]!)).toEqual({ kind: "progress", msgId: 0x8888, received: 2, total: 4 });
    // Pairwise parity for {0,1} has 0 missing chunks -> pruned cleanly
    expect(asm.ingest(fourSchedule[2]!)).toEqual({ kind: "progress", msgId: 0x8888, received: 2, total: 4 });
    // Drop c2, supply c3 + p(2^3) -> completes!
    expect(asm.ingest(fourSchedule[4]!)).toEqual({ kind: "progress", msgId: 0x8888, received: 3, total: 4 });
    expect(asm.ingest(fourSchedule[5]!)).toEqual({ kind: "complete", msgId: 0x8888, data: fourPayload });

    // Bounded maxMessages=2 LRU eviction & reset
    for (let m = 0; m < 4; m++) {
      const s = encodeAcousticChunks(new Uint8Array(80).fill(m + 1), 0x1000 + m);
      expect(asm.ingest(s[0]!)).toMatchObject({ kind: "progress", received: 1, total: 2 });
    }
    expect(asm.activeMessageCount).toBe(2);
    asm.reset();
    expect(asm.activeMessageCount).toBe(0);
  });

  it("rejects malformed chunk and parity headers cleanly", () => {
    const asm = new AcousticChunkAssembler();
    expect(asm.ingest(new Uint8Array(32))).toBeNull();
    expect(() => encodeAcousticFrame({ kind: "chunk", payload: new Uint8Array(64) })).toThrow(RangeError);

    // Non-chunk valid frame rejected by chunk assembler
    expect(asm.ingest(encodeSingleAcousticFrame(new Uint8Array(30).fill(1)))).toBeNull();

    // Corrupt CRC on chunk frame
    const validChunk = encodeAcousticChunks(new Uint8Array(80).fill(0x5a))[0]!;
    const badCrc = validChunk.slice();
    badCrc[10] = badCrc[10]! ^ 0xff;
    expect(asm.ingest(badCrc)).toBeNull();
    expect(decodeAcousticFrame(badCrc)).toBeNull();

    // Invalid header fields with valid CRC
    const badCases: Array<(f: Uint8Array) => void> = [
      (f) => { f[0] = CHUNK_FRAME_MAGIC; f[4] = 0; f[7] = 10; }, // total=0
      (f) => { f[0] = CHUNK_FRAME_MAGIC; f[4] = 17; f[7] = 10; }, // total=17 (>16)
      (f) => { f[0] = CHUNK_FRAME_MAGIC; f[4] = 2; f[6] = 0; f[7] = 10; }, // totalLen < minTotalLen
      (f) => { f[0] = CHUNK_FRAME_MAGIC; f[4] = 2; f[3] = 2; f[5] = CHUNK_DATA_BYTES; f[7] = 80; }, // idx >= total
      (f) => { f[0] = CHUNK_FRAME_MAGIC; f[4] = 2; f[3] = 0; f[5] = 10; f[7] = 80; }, // wrong dataLen
      (f) => { f[0] = PARITY_FRAME_MAGIC; f[4] = 1; f[3] = 0x01; f[7] = 10; }, // parity total<2
      (f) => { f[0] = PARITY_FRAME_MAGIC; f[4] = 2; f[3] = 0x05; f[7] = 80; }, // mask bit out of range
      (f) => { f[0] = PARITY_FRAME_MAGIC; f[4] = 2; f[3] = 0x01; f[7] = 80; }, // popcount < 2
    ];
    for (const mutate of badCases) {
      const f = new Uint8Array(STD_FRAME_BYTES);
      mutate(f);
      const sealed = sealCrc(f);
      expect(decodeAcousticFrame(sealed)).toBeNull();
      expect(asm.ingest(sealed)).toBeNull();
    }
  });

  it("wraps direct (<= 58 B) and 2-part (59..110 B, e.g. 74 B compact & 88 B v2) fountain droplets", () => {
    const directDroplet = new Uint8Array(48).map((_, i) => (i * 13 + 1) & 0xff);
    const directFrame = encodeAcousticFrame({ kind: "fountain", payload: directDroplet });
    expect(directFrame.length).toBe(STD_FRAME_BYTES);
    expect(directFrame[0]).toBe(STD_FOUNTAIN_MAGIC);
    expect(decodeAcousticFrame(directFrame)).toEqual({
      kind: "fountain",
      frameBytes: STD_FRAME_BYTES,
      payload: directDroplet,
    });

    const droplet88 = new Uint8Array(88).map((_, i) => (i * 31 + 11) & 0xff);
    const frame = encodeAcousticFrame({ kind: "fountain", payload: droplet88 });
    expect(frame.length).toBe(STD_FRAME_BYTES * 2);
    expect(frame[0]).toBe(PART_FRAME_MAGIC);

    expect(decodeAcousticFrame(frame)).toEqual({
      kind: "fountain",
      frameBytes: STD_FRAME_BYTES,
      payload: droplet88,
    });
  });

  it("reassembles out-of-order and duplicate 64 B fragments and bounds pending groups", () => {
    const payload = new Uint8Array(74).map((_, i) => (i * 7 + 5) & 0xff);
    const parts = splitAcousticWireFrames(encodeFountainAcousticFrame(payload));
    expect(parts).toHaveLength(2);

    const reassembler = new AcousticPartReassembler(2);
    expect(reassembler.ingest(parts[1]!)).toBeNull();
    expect(reassembler.pendingGroupCount).toBe(1);
    expect(reassembler.ingest(parts[1]!)).toBeNull();
    expect(reassembler.pendingGroupCount).toBe(1);

    const completed = reassembler.ingest(parts[0]!);
    expect(completed).toEqual({
      kind: "fountain",
      frameBytes: STD_FRAME_BYTES,
      payload,
    });
    expect(reassembler.pendingGroupCount).toBe(0);

    expect(reassembler.ingest(encodeSingleAcousticFrame(new Uint8Array([1, 2, 3])))).toBeNull();

    for (let g = 0; g < 4; g++) {
      const p = new Uint8Array(70).fill(g + 1);
      const wireParts = splitAcousticWireFrames(encodeSingleAcousticFrame(p, g));
      expect(reassembler.ingest(wireParts[0]!)).toBeNull();
    }
    expect(reassembler.pendingGroupCount).toBe(2);
    reassembler.reset();
    expect(reassembler.pendingGroupCount).toBe(0);
  });

  it("throws RangeError on out-of-range payloads, invalid flags, or bad split lengths", () => {
    expect(() => encodeSingleAcousticFrame(new Uint8Array(0))).toThrow(RangeError);
    expect(() => encodeSingleAcousticFrame(new Uint8Array(STD_SINGLE_MAX_PAYLOAD + 1))).toThrow(
      RangeError,
    );
    expect(() => encodeSingleAcousticFrame(new Uint8Array([1]), -1)).toThrow(RangeError);
    expect(() => encodeSingleAcousticFrame(new Uint8Array([1]), 256)).toThrow(RangeError);
    expect(() => encodeSingleAcousticFrame(new Uint8Array([1]), 1.5)).toThrow(RangeError);

    expect(() => encodeFountainAcousticFrame(new Uint8Array(0))).toThrow(RangeError);
    expect(() =>
      encodeFountainAcousticFrame(new Uint8Array(STD_FOUNTAIN_MAX_PAYLOAD + 1)),
    ).toThrow(RangeError);

    expect(() => splitAcousticWireFrames(new Uint8Array(50))).toThrow(RangeError);
    expect(() => splitAcousticWireFrames(new Uint8Array(STD_FRAME_BYTES * (MAX_FRAME_PARTS + 1)))).toThrow(
      RangeError,
    );
  });

  it("rejects wrong lengths, CRC corruption, unknown magic, and invalid part/length fields", () => {
    expect(decodeAcousticFrame(new Uint8Array(0))).toBeNull();
    expect(decodeAcousticFrame(new Uint8Array(16))).toBeNull();
    expect(decodeAcousticFrame(new Uint8Array(80))).toBeNull();
    expect(decodeAcousticFrame(new Uint8Array(STD_FRAME_BYTES * (MAX_FRAME_PARTS + 1)))).toBeNull();

    const valid = encodeSingleAcousticFrame(new Uint8Array([1, 2, 3]));
    const corrupt = valid.slice();
    corrupt[4] = corrupt[4]! ^ 0x01;
    expect(decodeAcousticFrame(corrupt)).toBeNull();

    const validMulti = encodeSingleAcousticFrame(new Uint8Array(75).fill(0x33));
    const corruptMulti = validMulti.slice();
    corruptMulti[STD_FRAME_BYTES + 6] = corruptMulti[STD_FRAME_BYTES + 6]! ^ 0x01;
    expect(decodeAcousticFrame(corruptMulti)).toBeNull();
    expect(decodeAcousticPartFrame(corruptMulti.subarray(STD_FRAME_BYTES))).toBeNull();

    const partsA = splitAcousticWireFrames(encodeSingleAcousticFrame(new Uint8Array(70).fill(0x11), 1));
    const partsB = splitAcousticWireFrames(encodeSingleAcousticFrame(new Uint8Array(70).fill(0x22), 2));
    const mixed = new Uint8Array(STD_FRAME_BYTES * 2);
    mixed.set(partsA[0]!, 0);
    mixed.set(partsB[1]!, STD_FRAME_BYTES);
    expect(decodeAcousticFrame(mixed)).toBeNull();

    for (const [meta, chunkLen] of [
      [0x01, 10],
      [0x03, 10],
      [0x22, 10],
      [0x02, 0],
      [0x02, PART_MAX_CHUNK + 1],
    ] as const) {
      const f = new Uint8Array(STD_FRAME_BYTES);
      f[0] = PART_FRAME_MAGIC;
      f[1] = meta;
      f[4] = chunkLen;
      expect(decodeAcousticPartFrame(sealCrc(f))).toBeNull();
    }

    const badMagic = new Uint8Array(SHORT_FRAME_BYTES);
    badMagic[0] = 0x00;
    badMagic[2] = 3;
    expect(decodeAcousticFrame(sealCrc(badMagic))).toBeNull();

    const stdMagicInShort = new Uint8Array(SHORT_FRAME_BYTES);
    stdMagicInShort[0] = STD_SINGLE_MAGIC;
    stdMagicInShort[2] = 3;
    expect(decodeAcousticFrame(sealCrc(stdMagicInShort))).toBeNull();

    for (const badLen of [0, SHORT_MAX_PAYLOAD + 1]) {
      const f = new Uint8Array(SHORT_FRAME_BYTES);
      f[0] = SHORT_SINGLE_MAGIC;
      f[2] = badLen;
      expect(decodeAcousticFrame(sealCrc(f))).toBeNull();
    }
    for (const badLen of [0, STD_SINGLE_DIRECT_MAX + 1]) {
      const f = new Uint8Array(STD_FRAME_BYTES);
      f[0] = STD_SINGLE_MAGIC;
      f[2] = badLen;
      expect(decodeAcousticFrame(sealCrc(f))).toBeNull();
    }
    for (const badLen of [0, STD_FOUNTAIN_DIRECT_MAX + 1]) {
      const f = new Uint8Array(STD_FRAME_BYTES);
      f[0] = STD_FOUNTAIN_MAGIC;
      f[1] = badLen;
      expect(decodeAcousticFrame(sealCrc(f))).toBeNull();
    }
  });

  it("encodes, validates, and decodes 4-byte silent half-duplex ACK frames", () => {
    const tagA = computeAcousticAckTag(new TextEncoder().encode("https://sonicdrop.app/r/1"));
    const tagB = computeAcousticAckTag(new TextEncoder().encode("https://sonicdrop.app/r/2"));
    expect(tagA).toBeGreaterThanOrEqual(0);
    expect(tagA).toBeLessThanOrEqual(0xffff);
    expect(tagA).toBe(computeAcousticAckTag(new TextEncoder().encode("https://sonicdrop.app/r/1")));
    expect(tagA).not.toBe(tagB);

    const wire = encodeAcousticFrame({ kind: "ack", ackTag: tagA });
    expect(wire.length).toBe(ACK_FRAME_BYTES);
    expect(wire[0]).toBe(ACK_FRAME_MAGIC);
    expect(splitAcousticWireFrames(wire)).toEqual([wire]);

    expect(decodeAcousticAckFrame(wire)).toEqual({
      kind: "ack",
      frameBytes: ACK_FRAME_BYTES,
      ackTag: tagA,
    });
    expect(decodeAcousticFrame(wire)).toEqual({
      kind: "ack",
      frameBytes: ACK_FRAME_BYTES,
      ackTag: tagA,
    });

    // Reject out-of-range / non-integer ACK tags
    expect(() => encodeAcousticAckFrame(-1)).toThrow(RangeError);
    expect(() => encodeAcousticAckFrame(0x10000)).toThrow(RangeError);
    expect(() => encodeAcousticAckFrame(12.5)).toThrow(RangeError);

    // Reject wrong length, wrong magic, and every single-bit flip (CRC8 guard)
    expect(decodeAcousticAckFrame(new Uint8Array(3))).toBeNull();
    expect(decodeAcousticAckFrame(new Uint8Array(5))).toBeNull();
    const wrongMagic = wire.slice();
    wrongMagic[0] = 0x42;
    expect(decodeAcousticAckFrame(wrongMagic)).toBeNull();
    expect(decodeAcousticFrame(wrongMagic)).toBeNull();

    for (let byteIdx = 0; byteIdx < wire.length; byteIdx++) {
      for (let bit = 0; bit < 8; bit++) {
        const flipped = wire.slice();
        flipped[byteIdx] = flipped[byteIdx]! ^ (1 << bit);
        expect(decodeAcousticAckFrame(flipped)).toBeNull();
        expect(decodeAcousticFrame(flipped)).toBeNull();
      }
    }

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff }), (ackTag) => {
        const encoded = encodeAcousticAckFrame(ackTag);
        expect(encoded.length).toBe(ACK_FRAME_BYTES);
        expect(decodeAcousticFrame(encoded)).toEqual({
          kind: "ack",
          frameBytes: ACK_FRAME_BYTES,
          ackTag,
        });
      }),
      { numRuns: 100 },
    );
  });

  it("satisfies lossless round-trip property across arbitrary single, fountain, compact-text, and chunk+XOR payloads", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: STD_SINGLE_MAX_PAYLOAD }),
        fc.integer({ min: 0, max: 255 }),
        (payload, flags) => {
          const encoded = encodeSingleAcousticFrame(payload, flags);
          const decoded = decodeAcousticFrame(encoded);
          expect(decoded).not.toBeNull();
          expect(decoded?.kind).toBe("single");
          if (decoded?.kind === "single") {
            expect(decoded.flags).toBe(flags);
            expect(decoded.payload).toEqual(payload);
          }
        },
      ),
      { numRuns: 80 },
    );

    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: STD_FOUNTAIN_MAX_PAYLOAD }),
        (packet) => {
          const encoded = encodeFountainAcousticFrame(packet);
          const decoded = decodeAcousticFrame(encoded);
          expect(decoded).not.toBeNull();
          expect(decoded?.kind).toBe("fountain");
          if (decoded?.kind === "fountain") {
            expect(decoded.payload).toEqual(packet);
          }
        },
      ),
      { numRuns: 80 },
    );

    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: COMPACT_TEXT_MAX_BYTES }),
        fc.boolean(),
        (payload, compressed) => {
          const encoded = encodeCompactTextFrame(payload, compressed);
          const decoded = decodeAcousticFrame(encoded);
          expect(decoded?.kind).toBe("compact-text");
          if (decoded?.kind === "compact-text") {
            expect(decoded.compressed).toBe(compressed);
            expect(decoded.payload).toEqual(payload);
          }
        },
      ),
      { numRuns: 80 },
    );

    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: CHUNK_DATA_BYTES + 1, maxLength: 512 }),
        fc.integer({ min: 0, max: 65535 }),
        (payload, dropSeed) => {
          const schedule = encodeAcousticChunks(payload);
          const dropIdx = dropSeed % schedule.length;
          const assembler = new AcousticChunkAssembler();
          let result: Uint8Array | null = null;
          for (let i = 0; i < schedule.length; i++) {
            if (i === dropIdx) continue;
            const ev = assembler.ingest(schedule[i]!);
            if (ev?.kind === "complete") {
              result = ev.data;
              break;
            }
          }
          expect(result).toEqual(payload);
        },
      ),
      { numRuns: 60 },
    );
  });
});
