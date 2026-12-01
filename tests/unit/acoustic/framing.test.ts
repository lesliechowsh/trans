import CRC32 from "crc-32";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AcousticPartReassembler,
  MAX_FRAME_PARTS,
  PART_FRAME_MAGIC,
  PART_MAX_CHUNK,
  SHORT_FRAME_BYTES,
  SHORT_MAX_PAYLOAD,
  SHORT_SINGLE_MAGIC,
  STD_FOUNTAIN_DIRECT_MAX,
  STD_FOUNTAIN_MAGIC,
  STD_FOUNTAIN_MAX_PAYLOAD,
  STD_FRAME_BYTES,
  STD_SINGLE_DIRECT_MAX,
  STD_SINGLE_MAGIC,
  STD_SINGLE_MAX_PAYLOAD,
  decodeAcousticFrame,
  decodeAcousticPartFrame,
  encodeAcousticFrame,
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
    // Out-of-order: part 1 first, then duplicate part 1, then part 0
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

    // Non-part frame ignored
    expect(reassembler.ingest(encodeSingleAcousticFrame(new Uint8Array([1, 2, 3])))).toBeNull();

    // Eviction when exceeding maxGroups=2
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

    // Corrupt a single bit on a single wire frame
    const valid = encodeSingleAcousticFrame(new Uint8Array([1, 2, 3]));
    const corrupt = valid.slice();
    corrupt[4] = corrupt[4]! ^ 0x01;
    expect(decodeAcousticFrame(corrupt)).toBeNull();

    // Corrupt a single bit in a 2-part concatenated frame
    const validMulti = encodeSingleAcousticFrame(new Uint8Array(75).fill(0x33));
    const corruptMulti = validMulti.slice();
    corruptMulti[STD_FRAME_BYTES + 6] = corruptMulti[STD_FRAME_BYTES + 6]! ^ 0x01;
    expect(decodeAcousticFrame(corruptMulti)).toBeNull();
    expect(decodeAcousticPartFrame(corruptMulti.subarray(STD_FRAME_BYTES))).toBeNull();

    // Mismatched groups inside a 128 B buffer must not complete
    const partsA = splitAcousticWireFrames(encodeSingleAcousticFrame(new Uint8Array(70).fill(0x11), 1));
    const partsB = splitAcousticWireFrames(encodeSingleAcousticFrame(new Uint8Array(70).fill(0x22), 2));
    const mixed = new Uint8Array(STD_FRAME_BYTES * 2);
    mixed.set(partsA[0]!, 0);
    mixed.set(partsB[1]!, STD_FRAME_BYTES);
    expect(decodeAcousticFrame(mixed)).toBeNull();

    // Invalid part frame headers with valid CRC
    for (const [meta, chunkLen] of [
      [0x01, 10], // partCount=1 (< 2)
      [0x03, 10], // partCount=3 (> MAX_FRAME_PARTS)
      [0x22, 10], // partIndex=2 (>= partCount=2)
      [0x02, 0], // chunkLen=0
      [0x02, PART_MAX_CHUNK + 1], // chunkLen > 55
    ] as const) {
      const f = new Uint8Array(STD_FRAME_BYTES);
      f[0] = PART_FRAME_MAGIC;
      f[1] = meta;
      f[4] = chunkLen;
      expect(decodeAcousticPartFrame(sealCrc(f))).toBeNull();
    }

    // Unknown magic with valid CRC
    const badMagic = new Uint8Array(SHORT_FRAME_BYTES);
    badMagic[0] = 0x00;
    badMagic[2] = 3;
    expect(decodeAcousticFrame(sealCrc(badMagic))).toBeNull();

    // Mismatched magic/length combinations with valid CRC
    const stdMagicInShort = new Uint8Array(SHORT_FRAME_BYTES);
    stdMagicInShort[0] = STD_SINGLE_MAGIC;
    stdMagicInShort[2] = 3;
    expect(decodeAcousticFrame(sealCrc(stdMagicInShort))).toBeNull();

    // Invalid len=0 or len>directMax for each magic with valid CRC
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

  it("satisfies lossless round-trip property across arbitrary binary single & fountain payloads", () => {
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
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: STD_FOUNTAIN_MAX_PAYLOAD }),
        (packet) => {
          const encoded = encodeFountainAcousticFrame(packet);
          const decoded = decodeAcousticFrame(encoded);
          expect(decoded).not.toBeNull();
          expect(decoded?.kind).toBe("fountain");
          expect(decoded?.payload).toEqual(packet);
        },
      ),
      { numRuns: 100 },
    );
  });
});
