import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BASE45_ALPHABET,
  OPTICAL_FOUNTAIN_PREFIX,
  OPTICAL_SINGLE_PREFIX,
  decodeOpticalText,
  encodeOpticalText,
  fromBase45,
  toBase45,
} from "../../../src/core/optical";

function patternBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (state >>> 24) & 0xff;
  }
  return out;
}

function allByteValues(): Uint8Array {
  const bytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) bytes[i] = i;
  return bytes;
}

describe("toBase45 / fromBase45 (strict RFC 9285)", () => {
  it("matches official RFC 9285 test vectors", () => {
    const enc = new TextEncoder();
    expect(toBase45(new Uint8Array(0))).toBe("");
    expect(toBase45(enc.encode("AB"))).toBe("BB8");
    expect(toBase45(enc.encode("Hello!!"))).toBe("%69 VD92EX0");
    expect(toBase45(enc.encode("base-45"))).toBe("UJCLQE7W581");
    expect(toBase45(enc.encode("ietf!"))).toBe("QED8WEX0");

    expect(fromBase45("")).toEqual(new Uint8Array(0));
    expect(fromBase45("BB8")).toEqual(enc.encode("AB"));
    expect(fromBase45("%69 VD92EX0")).toEqual(enc.encode("Hello!!"));
    expect(fromBase45("UJCLQE7W581")).toEqual(enc.encode("base-45"));
    expect(fromBase45("QED8WEX0")).toEqual(enc.encode("ietf!"));
  });

  it("handles canonical upper bounds (0xFF -> U5, 0xFFFF -> FGW)", () => {
    expect(toBase45(new Uint8Array([0xff]))).toBe("U5");
    expect(fromBase45("U5")).toEqual(new Uint8Array([0xff]));
    expect(toBase45(new Uint8Array([0xff, 0xff]))).toBe("FGW");
    expect(fromBase45("FGW")).toEqual(new Uint8Array([0xff, 0xff]));
  });

  it("rejects non-canonical overflow triplets and trailing pairs", () => {
    // 65536 = 16 + 16*45 + 32*2025 -> "GGW" (overflows u16 by 1)
    // 91124 -> "ZZZ" (base45-ts silently wraps without our canonical guard)
    // 256 = 31 + 5*45 -> "V5" (overflows u8 by 1)
    // 2024 -> "ZZ"
    const overflows = ["ZZZ", "GGW", "V5", "ZZ", "BB8ZZZ", "BB8V5", ":::"];
    for (const value of overflows) {
      expect(() => fromBase45(value), `expected overflow rejection for ${value}`).toThrow(
        /non-canonical/,
      );
    }
  });

  it("rejects invalid lengths, out-of-alphabet chars, and wrong runtime types", () => {
    expect(() => toBase45(null as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => fromBase45(123 as unknown as string)).toThrow(TypeError);

    const invalid = ["A", "AAAA", "abc", "a!", "BB8\n", "BB8=", "éé"];
    for (const value of invalid) {
      expect(() => fromBase45(value), `expected throw for ${value}`).toThrow();
    }
  });

  it("roundtrips all 256 byte values and uses strictly QR Alphanumeric characters", () => {
    const bytes = allByteValues();
    const encoded = toBase45(bytes);
    for (const ch of encoded) {
      expect(BASE45_ALPHABET.includes(ch)).toBe(true);
    }
    expect(fromBase45(encoded)).toEqual(bytes);
  });

  it("roundtrips arbitrary byte arrays (property test)", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 512 }), (bytes) => {
        const encoded = toBase45(bytes);
        expect(fromBase45(encoded)).toEqual(bytes);
      }),
      { numRuns: 200 },
    );
  });
});

describe("SD2 optical framing (encodeOpticalText / decodeOpticalText)", () => {
  it("encodes and decodes single-frame static QR payloads with CRC32", () => {
    const payload = new TextEncoder().encode("Hello SonicDrop static fast-path!");
    const text = encodeOpticalText("single", payload);
    expect(text.startsWith(OPTICAL_SINGLE_PREFIX)).toBe(true);
    expect(text).toMatch(/^[0-9A-Z $%*+\-./:]+$/);

    const decoded = decodeOpticalText(text);
    expect(decoded).toEqual({ kind: "single", payload });
  });

  it("detects 1-bit payload or CRC corruption on SD2S: single frames", () => {
    const payload = patternBytes(64, 42);
    const text = encodeOpticalText("single", payload);
    const bodyBytes = fromBase45(text.slice(OPTICAL_SINGLE_PREFIX.length));

    // Flip a payload bit
    const badPayload = bodyBytes.slice();
    badPayload[0] = badPayload[0]! ^ 0x01;
    expect(decodeOpticalText(OPTICAL_SINGLE_PREFIX + toBase45(badPayload))).toBeNull();

    // Flip a trailing CRC bit
    const badCrc = bodyBytes.slice();
    badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0x80;
    expect(decodeOpticalText(OPTICAL_SINGLE_PREFIX + toBase45(badCrc))).toBeNull();
  });

  it("encodes and decodes fountain droplet frames (SD2F:)", () => {
    const packet = patternBytes(640, 77);
    const text = encodeOpticalText("fountain", packet);
    expect(text.startsWith(OPTICAL_FOUNTAIN_PREFIX)).toBe(true);
    expect(text).toMatch(/^[0-9A-Z $%*+\-./:]+$/);

    const decoded = decodeOpticalText(text);
    expect(decoded).toEqual({ kind: "fountain", payload: packet });
  });

  it("throws on invalid runtime types or empty payloads", () => {
    expect(() => encodeOpticalText("single", "nope" as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => encodeOpticalText("fountain", new Uint8Array(0))).toThrow(RangeError);
    expect(() => encodeOpticalText("single", new Uint8Array(0))).toThrow(RangeError);
  });

  it("returns null cleanly for foreign QRs, malformed frames, and truncated SD2S bodies", () => {
    const fourBytes = toBase45(new Uint8Array([1, 2, 3, 4]));
    const invalid = [
      "",
      "BB8",
      "QED8WEX0",
      "UJCLQE7W581",
      "https://example.com/hello",
      "SD1.SGVsbG8",
      "sd2s:BB8",
      "SD2X:BB8",
      OPTICAL_SINGLE_PREFIX,
      OPTICAL_FOUNTAIN_PREFIX,
      OPTICAL_SINGLE_PREFIX + "ZZZ",
      OPTICAL_FOUNTAIN_PREFIX + "ZZZ",
      OPTICAL_FOUNTAIN_PREFIX + "lowercase",
      OPTICAL_FOUNTAIN_PREFIX + "A",
      // 4 bytes total -> <= SINGLE_CRC_BYTES (0 payload bytes), must be rejected
      OPTICAL_SINGLE_PREFIX + fourBytes,
      null as unknown as string,
      42 as unknown as string,
    ];
    for (const sample of invalid) {
      expect(decodeOpticalText(sample), String(sample)).toBeNull();
    }
  });

  it("roundtrips arbitrary non-empty payloads in both single and fountain modes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"single" | "fountain">("single", "fountain"),
        fc.uint8Array({ minLength: 1, maxLength: 400 }),
        (kind, payload) => {
          const text = encodeOpticalText(kind, payload);
          const decoded = decodeOpticalText(text);
          expect(decoded).toEqual({ kind, payload });
        },
      ),
      { numRuns: 200 },
    );
  });
});
