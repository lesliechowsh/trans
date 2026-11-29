import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FLAG_MANIFEST,
  FRAME_CAPACITY,
  MAX_CHUNKS,
  PROTOCOL,
  PROTOCOL_VERSION,
  buildPacket,
  parsePacket,
  utf8Encode,
} from "../../../src/core/protocol";
import { toHex, zeroPadToFrame } from "./helpers";
import { reseal } from "./seal";

/** Independently computed with Python zlib.crc32 for the same header + payload. */
const GOLDEN_PACKET_HEX =
  "534401011234567800020003000a00004407fd3b48656c6c6f2c20534421";

function goldenPayload(): Uint8Array {
  return utf8Encode("Hello, SD!");
}

function goldenPacket(): Uint8Array {
  return buildPacket({
    msgId: 0x12345678,
    seq: 2,
    total: 3,
    flags: FLAG_MANIFEST,
    payload: goldenPayload(),
  });
}

function buildValid(overrides: Partial<Parameters<typeof buildPacket>[0]> = {}): Uint8Array {
  return buildPacket({
    msgId: 0x01020304,
    seq: 1,
    total: 4,
    flags: 0,
    payload: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    ...overrides,
  });
}

describe("PROTOCOL constants", () => {
  it("matches the contract exactly", () => {
    expect(PROTOCOL).toEqual({
      maxPayload: 1317,
      maxMessageBytes: 4 * 1024 * 1024,
      headerSize: 20,
    });
    expect(FRAME_CAPACITY).toBe(1337);
    expect(FLAG_MANIFEST).toBe(0x01);
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MAX_CHUNKS).toBe(3185);
  });
});

describe("golden packet vector", () => {
  it("locks the exact bytes of a fixed packet", () => {
    const packet = goldenPacket();
    expect(packet.length).toBe(30);
    expect(toHex(packet)).toBe(GOLDEN_PACKET_HEX);
  });

  it("writes the CRC unsigned, big-endian, over header[0..16) + payload", () => {
    const packet = goldenPacket();
    expect(toHex(packet.slice(16, 20))).toBe("4407fd3b");
    expect(toHex(packet.slice(0, 16))).toBe("534401011234567800020003000a0000");
    expect(toHex(packet.slice(20))).toBe("48656c6c6f2c20534421");
  });

  it("parses the golden packet into the exact header fields", () => {
    const parsed = parsePacket(goldenPacket());
    expect(parsed).not.toBeNull();
    expect(parsed!.msgId).toBe(0x12345678);
    expect(parsed!.seq).toBe(2);
    expect(parsed!.total).toBe(3);
    expect(parsed!.flags).toBe(FLAG_MANIFEST);
    expect(toHex(parsed!.payload)).toBe("48656c6c6f2c20534421");
  });
});

describe("buildPacket", () => {
  it("accepts the maximum payload and produces exactly one frame capacity of bytes", () => {
    const payload = new Uint8Array(1317).fill(0xa5);
    const packet = buildPacket({ msgId: 1, seq: 0, total: 1, flags: 0, payload });
    expect(packet.length).toBe(1337);
    const parsed = parsePacket(packet);
    expect(parsed).not.toBeNull();
    expect(parsed!.payload.length).toBe(1317);
    expect(parsed!.payload[0]).toBe(0xa5);
  });

  it("accepts an empty payload and boundary header values", () => {
    const packet = buildPacket({
      msgId: 0xffffffff,
      seq: 0xffff,
      total: 0xffff,
      flags: 0,
      payload: new Uint8Array(0),
    });
    expect(packet.length).toBe(20);
    const parsed = parsePacket(packet);
    expect(parsed).not.toBeNull();
    expect(parsed!.msgId).toBe(0xffffffff);
    expect(parsed!.seq).toBe(0xffff);
    expect(parsed!.total).toBe(0xffff);
    expect(parsed!.payload.length).toBe(0);
  });

  it("rejects payloads larger than 1317 bytes", () => {
    expect(() =>
      buildPacket({
        msgId: 1,
        seq: 0,
        total: 1,
        flags: 0,
        payload: new Uint8Array(1318),
      }),
    ).toThrow(RangeError);
  });

  it("rejects out-of-range header fields", () => {
    const invalid = [
      { msgId: -1 },
      { msgId: 0x1_0000_0000 },
      { msgId: 1.5 },
      { seq: -1 },
      { seq: 0x1_0000 },
      { total: -1 },
      { total: 0x1_0000 },
      { flags: -1 },
      { flags: 0x100 },
      { flags: 1.5 },
    ];
    for (const overrides of invalid) {
      expect(() => buildValid(overrides), JSON.stringify(overrides)).toThrow(RangeError);
    }
  });

  it("encodes any u8 flags, leaving reserved-bit rejection to the parser", () => {
    for (const flags of [2, 4, 0x80, 0xff]) {
      const packet = buildValid({ flags });
      expect(packet[3]).toBe(flags);
      expect(parsePacket(packet), `flags=${flags}`).toBeNull();
    }
  });

  it("rejects a non-Uint8Array payload at runtime", () => {
    expect(() =>
      buildPacket({
        msgId: 1,
        seq: 0,
        total: 1,
        flags: 0,
        payload: [1, 2, 3] as unknown as Uint8Array,
      }),
    ).toThrow(TypeError);
  });
});

describe("parsePacket rejection", () => {
  it("rejects empty, too-short and oversized buffers", () => {
    expect(parsePacket(new Uint8Array(0))).toBeNull();
    expect(parsePacket(new Uint8Array(19))).toBeNull();
    expect(parsePacket(new Uint8Array(1338))).toBeNull();
    expect(parsePacket(new Uint8Array(2000))).toBeNull();
  });

  it("rejects every truncation of a valid packet", () => {
    const packet = buildValid();
    for (let length = 0; length < packet.length; length++) {
      expect(parsePacket(packet.slice(0, length)), `length=${length}`).toBeNull();
    }
  });

  it("rejects bad magic", () => {
    for (const [index, value] of [
      [0, 0x00],
      [0, 0x54],
      [1, 0x00],
      [1, 0x45],
    ] as const) {
      const packet = buildValid();
      packet[index] = value;
      expect(parsePacket(packet), `byte ${index}`).toBeNull();
    }
  });

  it("rejects bad version", () => {
    for (const version of [0, 2, 0xff]) {
      const packet = buildValid();
      packet[2] = version;
      expect(parsePacket(packet), `version=${version}`).toBeNull();
    }
  });

  it("rejects unknown flag bits", () => {
    for (const flags of [0x02, 0x04, 0x80, 0xff]) {
      const packet = buildValid();
      packet[3] = flags;
      expect(parsePacket(packet), `flags=${flags}`).toBeNull();
    }
  });

  it("rejects non-zero reserved header bytes", () => {
    for (const [index, value] of [
      [14, 1],
      [15, 1],
      [14, 0xff],
    ] as const) {
      const packet = buildValid();
      packet[index] = value;
      expect(parsePacket(packet), `byte ${index}=${value}`).toBeNull();
    }
  });

  it("rejects an out-of-range payload length", () => {
    const tooLarge = new Uint8Array(1337);
    tooLarge.set(buildValid().subarray(0, 20));
    tooLarge[12] = 0x05;
    tooLarge[13] = 0x26; // 1318
    expect(parsePacket(tooLarge)).toBeNull();

    // Declared length larger than the buffer.
    const packet = buildValid();
    packet[12] = 0x00;
    packet[13] = 0x05; // declares 5 bytes, only 4 present + nothing following
    expect(parsePacket(packet)).toBeNull();

    // Declared length smaller than the payload -> CRC covers fewer bytes.
    const shorter = buildValid();
    shorter[13] = 0x03;
    expect(parsePacket(shorter)).toBeNull();
  });

  it("rejects semantic header errors even when the CRC is valid", () => {
    // Reseal so only the semantic check can reject these packets. Without this,
    // mutating a CRC-covered field would pass for the wrong reason (CRC gate).
    expect(parsePacket(reseal(buildValid()))).not.toBeNull();

    const mutations: Array<[number, number, string]> = [
      [0, 0x00, "magic byte 0"],
      [1, 0x45, "magic byte 1"],
      [2, 0xff, "version"],
      [3, 0x02, "flag bit 1"],
      [3, 0x80, "flag bit 7"],
      [14, 0xff, "reserved low"],
      [15, 0x01, "reserved high"],
    ];
    for (const [index, value, label] of mutations) {
      const packet = buildValid();
      packet[index] = value;
      expect(parsePacket(reseal(packet)), label).toBeNull();
    }
  });

  it("rejects a payload longer than the protocol slot even with a valid CRC", () => {
    const oversized = new Uint8Array(20 + 1318);
    oversized.set(buildValid().subarray(0, 20));
    oversized[12] = 0x05;
    oversized[13] = 0x26; // 1318
    expect(parsePacket(reseal(oversized))).toBeNull();
  });

  it("rejects CRC corruption", () => {
    for (let index = 16; index < 20; index++) {
      const packet = buildValid();
      packet[index] = packet[index]! ^ 0x01;
      expect(parsePacket(packet), `crc byte ${index}`).toBeNull();
    }
    const payloadCorrupt = buildValid();
    payloadCorrupt[payloadCorrupt.length - 1] = payloadCorrupt[payloadCorrupt.length - 1]! ^ 0x01;
    expect(parsePacket(payloadCorrupt)).toBeNull();
  });

  it("accepts zero padding up to the frame capacity but rejects non-zero trailing bytes", () => {
    const packet = buildValid();
    const padded = zeroPadToFrame(packet);
    const parsed = parsePacket(padded);
    expect(parsed).not.toBeNull();
    expect(parsed!.payload).toEqual(packet.slice(20));

    const dirty = zeroPadToFrame(packet);
    dirty[dirty.length - 1] = 0x01;
    expect(parsePacket(dirty)).toBeNull();

    const extraByte = new Uint8Array(packet.length + 1);
    extraByte.set(packet);
    extraByte[extraByte.length - 1] = 0x7f;
    expect(parsePacket(extraByte)).toBeNull();
  });
});

describe("packet properties", () => {
  it("build -> parse roundtrips arbitrary valid fields and payloads", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0xffffffff }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.constantFrom(0, FLAG_MANIFEST),
        fc.uint8Array({ minLength: 0, maxLength: PROTOCOL.maxPayload }),
        (msgId, seq, total, flags, payload) => {
          const packet = buildPacket({ msgId, seq, total, flags, payload });
          expect(packet.length).toBe(PROTOCOL.headerSize + payload.length);
          const parsed = parsePacket(packet);
          expect(parsed).not.toBeNull();
          expect(parsed!.msgId).toBe(msgId);
          expect(parsed!.seq).toBe(seq);
          expect(parsed!.total).toBe(total);
          expect(parsed!.flags).toBe(flags);
          expect(parsed!.payload).toEqual(payload);
        },
      ),
      { numRuns: 120 },
    );
  });

  it("build -> zero-pad -> parse roundtrips (PHY frame path)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 0xffffffff }),
        fc.integer({ min: 0, max: 0xffff }),
        fc.uint8Array({ minLength: 0, maxLength: 200 }),
        (msgId, seq, payload) => {
          const packet = buildPacket({
            msgId,
            seq,
            total: 1,
            flags: 0,
            payload,
          });
          const parsed = parsePacket(zeroPadToFrame(packet));
          expect(parsed).not.toBeNull();
          expect(parsed!.msgId).toBe(msgId);
          expect(parsed!.seq).toBe(seq);
          expect(parsed!.payload).toEqual(payload);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("rejects any single-byte corruption inside the packet (CRC catches it)", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        fc.nat(),
        fc.constantFrom(1, 2, 4, 8, 16, 32, 64, 128, 255),
        (payload, rawIndex, mask) => {
          const packet = buildValid({ payload });
          const index = rawIndex % packet.length;
          packet[index] = packet[index]! ^ mask;
          expect(parsePacket(packet), `flip byte ${index} with ${mask}`).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("rejects random garbage (negative control)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 200 }), (bytes) => {
        expect(parsePacket(bytes)).toBeNull();
      }),
      { numRuns: 300 },
    );
  });
});
