import fc from "fast-check";
import QRCode from "qrcode";
import { describe, expect, it } from "vitest";
import {
  decodeQrTextToPacket,
  encodePacketToQrText,
  fromBase64Url,
  toBase64Url,
} from "../../../src/core/optical";
import { patternBytes, toHex } from "../protocol/helpers";

function bufferBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function allByteValues(): Uint8Array {
  const bytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) bytes[i] = i;
  return bytes;
}

describe("toBase64Url / fromBase64Url", () => {
  it("encodes known vectors", () => {
    expect(toBase64Url(new Uint8Array(0))).toBe("");
    expect(toBase64Url(new Uint8Array([0]))).toBe("AA");
    expect(toBase64Url(new Uint8Array([0, 0]))).toBe("AAA");
    expect(toBase64Url(new Uint8Array([255]))).toBe("_w");
    expect(toBase64Url(new Uint8Array([255, 255]))).toBe("__8");
    expect(toBase64Url(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
    expect(toBase64Url(new TextEncoder().encode("Hello, SD!"))).toBe("SGVsbG8sIFNEIQ");
  });

  it("roundtrips every byte value and matches the Buffer oracle", () => {
    const bytes = allByteValues();
    const encoded = toBase64Url(bytes);
    expect(encoded).toBe(bufferBase64Url(bytes));
    expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
    expect(encoded).not.toContain("=");
    expect(fromBase64Url(encoded)).toEqual(bytes);
  });

  it("roundtrips edge lengths 0, 1, 2, 3, 4, 5, 6 and 1337", () => {
    for (const length of [0, 1, 2, 3, 4, 5, 6, 1337]) {
      const bytes = patternBytes(length, length + 17);
      const encoded = toBase64Url(bytes);
      expect(encoded, `length=${length}`).toBe(bufferBase64Url(bytes));
      expect(fromBase64Url(encoded), `length=${length}`).toEqual(bytes);
    }
  });

  it("decodes correctly with the Buffer oracle for random inputs", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 400 }), (bytes) => {
        const encoded = toBase64Url(bytes);
        expect(encoded).toBe(bufferBase64Url(bytes));
        expect(fromBase64Url(encoded)).toEqual(bytes);
        expect(fromBase64Url(bufferBase64Url(bytes))).toEqual(bytes);
      }),
      { numRuns: 200 },
    );
  });

  it("rejects non-string and non-Uint8Array inputs at runtime", () => {
    expect(() => fromBase64Url(42 as unknown as string)).toThrow(TypeError);
    expect(() => toBase64Url(null as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => encodePacketToQrText("SD1.abc" as unknown as Uint8Array)).toThrow(TypeError);
  });

  it("throws for invalid characters, padding and impossible lengths", () => {
    const invalid = ["A", "AAAAA", "abc=", "a b", "a!", "ab\n", "é", "AA=", "===="];
    for (const value of invalid) {
      expect(() => fromBase64Url(value), value).toThrow();
    }
  });

  it("rejects non-canonical trailing bits", () => {
    // "AA" is canonical (low 4 bits of the final character are zero); "AB" is not.
    expect(fromBase64Url("AA")).toEqual(new Uint8Array([0]));
    expect(() => fromBase64Url("AB")).toThrow(/non-canonical/);
    // 3 characters: the final character must have its low 2 bits clear.
    expect(fromBase64Url("AAA")).toEqual(new Uint8Array([0, 0]));
    expect(() => fromBase64Url("AAB")).toThrow(/non-canonical/);
  });
});

describe("QR text codec", () => {
  it("encodes the documented prefix and roundtrips", () => {
    const bytes = new TextEncoder().encode("Hello, SD!");
    const text = encodePacketToQrText(bytes);
    expect(text).toBe("SD1.SGVsbG8sIFNEIQ");
    expect(decodeQrTextToPacket(text)).toEqual(bytes);
  });

  it("roundtrips every byte value", () => {
    const bytes = allByteValues();
    expect(decodeQrTextToPacket(encodePacketToQrText(bytes))).toEqual(bytes);
  });

  it("encodes empty input as the bare prefix, which the strict decoder rejects", () => {
    const text = encodePacketToQrText(new Uint8Array(0));
    expect(text).toBe("SD1.");
    expect(decodeQrTextToPacket(text)).toBeNull();
  });

  it("roundtrips lengths 1 and 1337 and encodes as unpadded base64url", () => {
    for (const length of [1, 1337]) {
      const bytes = patternBytes(length, 99);
      const text = encodePacketToQrText(bytes);
      expect(text.startsWith("SD1.")).toBe(true);
      expect(text.slice(4)).toBe(bufferBase64Url(bytes));
      expect(text).not.toContain("=");
      expect(text).toMatch(/^SD1\.[A-Za-z0-9_-]+$/);
      expect(decodeQrTextToPacket(text)).toEqual(bytes);
    }
  });

  it("fits the max-size packet in a QR version 40-L symbol", () => {
    const bytes = patternBytes(1337, 123);
    const text = encodePacketToQrText(bytes);
    expect(text.length).toBe(1787); // 4 + ceil(1337/3)*4 - padding = 4 + 1783
    expect(text.length).toBeLessThan(2953); // v40-L byte-mode capacity

    const qr = QRCode.create(text, { errorCorrectionLevel: "L" });
    expect(qr.version).toBeGreaterThan(0);
    expect(qr.version).toBeLessThanOrEqual(40);
    expect(decodeQrTextToPacket(text)).toEqual(bytes);
  });

  it("rejects wrong prefixes, bad characters, impossible lengths and empty payloads", () => {
    const invalid = [
      "",
      "SD1.",
      "SD2.SGVsbG8",
      "sd1.SGVsbG8",
      "SD1x.SGVsbG8",
      " SD1.SGVsbG8",
      "SD1.SGVsbG8=",
      "SD1.SGVs bG8",
      "SD1.SGVsbG8\n",
      "SD1.!",
      "SD1.é",
      "SD1.a",
      "SD1.AB",
      "SD1.SD1.SGVsbG8",
      "SD1.====",
      null as unknown as string,
    ];
    for (const value of invalid) {
      expect(decodeQrTextToPacket(value), String(value)).toBeNull();
    }
  });

  it("accepts a short but structurally valid payload (packet validation is downstream)", () => {
    // "aQ" is canonical base64url for the single byte 0x69.
    expect(decodeQrTextToPacket("SD1.aQ")).toEqual(new Uint8Array([0x69]));
    expect(toHex(decodeQrTextToPacket("SD1.aQ")!)).toBe("69");
    // "ab" decodes to the same leading byte but leaves non-zero trailing bits.
    expect(decodeQrTextToPacket("SD1.ab")).toBeNull();
  });

  it("roundtrips arbitrary non-empty byte arrays through QR text", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 400 }), (bytes) => {
        const text = encodePacketToQrText(bytes);
        expect(text.startsWith("SD1.")).toBe(true);
        expect(decodeQrTextToPacket(text)).toEqual(bytes);
      }),
      { numRuns: 200 },
    );
  });
});
