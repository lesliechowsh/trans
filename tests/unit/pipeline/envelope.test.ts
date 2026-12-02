import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ENVELOPE_FIXED_HEADER_BYTES,
  ENVELOPE_MAGIC_0,
  ENVELOPE_MAGIC_1,
  ENVELOPE_MAGIC_2,
  ENVELOPE_MIN_BYTES,
  ENVELOPE_VERSION,
  EnvelopeError,
  EnvelopeIntegrityError,
  decodeEnvelope,
  encodeEnvelope,
  inspectEnvelope,
  isEnvelopeV3,
} from "../../../src/core/pipeline/envelope";
import {
  bytesToHex,
  constantTimeEqual,
  sha256Bytes,
  sha256Hex,
  utf8Decode,
  utf8DecodeStrict,
  utf8Encode,
} from "../../../src/core/protocol";
import type { CompressionCodec, PayloadKind } from "../../../src/core/protocol/types";

describe("protocol/codec helpers", () => {
  it("encodes/decodes UTF-8, hashes SHA-256, and compares bytes in constant time", () => {
    const raw = utf8Encode("SonicDrop 🔊");
    expect(utf8Decode(raw)).toBe("SonicDrop 🔊");
    expect(utf8DecodeStrict(raw)).toBe("SonicDrop 🔊");
    expect(() => utf8DecodeStrict(new Uint8Array([0xff, 0xfe]))).toThrow();

    const digest = sha256Bytes(raw);
    expect(digest.length).toBe(32);
    expect(bytesToHex(digest)).toBe(sha256Hex(raw));

    expect(constantTimeEqual(digest, digest.slice())).toBe(true);
    const flipped = digest.slice();
    flipped[15]! ^= 1;
    expect(constantTimeEqual(digest, flipped)).toBe(false);
    expect(constantTimeEqual(digest, new Uint8Array(31))).toBe(false);
  });
});

describe("pipeline/envelope", () => {
  it("encodes, inspects, and decodes all kinds and flags with exact binary layout", () => {
    const kinds: PayloadKind[] = ["text", "image", "file", "bundle"];
    const compressions: CompressionCodec[] = ["none", "deflate", "brotli", "jxl-jpeg"];
    const expectedCompBits = [0x00, 0x01, 0x10, 0x20];
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i]!;
      const compression = compressions[i]!;
      const body = new Uint8Array([1, 2, 3, i]);
      const digest = sha256Bytes(body);
      const wire = encodeEnvelope({
        kind,
        compression,
        encrypted: i >= 2,
        header: {
          n: i === 0 ? undefined : `item-${i}.bin`,
          m: i === 1 ? undefined : "application/octet-stream",
          c: kind === "bundle" ? 3 : undefined,
          o: body.length,
          t: 1_700_000_000_000 + i,
        },
        body,
        sha256: digest,
      });

      expect(isEnvelopeV3(wire)).toBe(true);
      expect(wire[0]).toBe(ENVELOPE_MAGIC_0);
      expect(wire[1]).toBe(ENVELOPE_MAGIC_1);
      expect(wire[2]).toBe(ENVELOPE_MAGIC_2);
      expect(wire[3]).toBe(ENVELOPE_VERSION);

      const expectedFlags = expectedCompBits[i]! | (i >= 2 ? 0x02 : 0) | (i << 2);
      expect(wire[4]).toBe(expectedFlags);

      const decoded = decodeEnvelope(wire);
      expect(decoded.version).toBe(1);
      expect(decoded.kind).toBe(kind);
      expect(decoded.compression).toBe(compression);
      expect(decoded.encrypted).toBe(i >= 2);
      expect(decoded.needsPassphrase).toBe(i >= 2);
      expect(decoded.body).toEqual(body);
      expect(decoded.sha256).toEqual(digest);
      expect(decoded.header.o).toBe(body.length);
      expect(decoded.header.t).toBe(1_700_000_000_000 + i);
      if (kind === "bundle") expect(decoded.header.c).toBe(3);

      const info = inspectEnvelope(wire);
      expect(info.needsPassphrase).toBe(i >= 2);
      expect(info.sha256).toBe(bytesToHex(digest));
      expect(info.metadata.kind).toBe(kind);
      expect(info.metadata.compressedBytes).toBe(wire.length);
    }
  });

  it("validates encodeEnvelope inputs strictly", () => {
    const validSha = new Uint8Array(32);
    expect(() =>
      encodeEnvelope({
        kind: "text",
        compression: "none",
        encrypted: false,
        header: { o: 0, t: 0 },
        body: new Uint8Array(0),
        sha256: new Uint8Array(31),
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeEnvelope({
        kind: "text",
        compression: "none",
        encrypted: false,
        header: { o: -1, t: 0 },
        body: new Uint8Array(0),
        sha256: validSha,
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeEnvelope({
        kind: "text",
        compression: "none",
        encrypted: false,
        header: { o: 0, t: -5 },
        body: new Uint8Array(0),
        sha256: validSha,
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeEnvelope({
        kind: "bundle",
        compression: "none",
        encrypted: false,
        header: { o: 0, t: 0, c: 0 },
        body: new Uint8Array(0),
        sha256: validSha,
      }),
    ).toThrow(RangeError);

    expect(() =>
      encodeEnvelope({
        kind: "text",
        compression: "none",
        encrypted: false,
        header: { o: 0, t: 0, n: "x".repeat(70_000) },
        body: new Uint8Array(0),
        sha256: validSha,
      }),
    ).toThrow(RangeError);
  });

  it("rejects every malformed envelope binary and header mutation", () => {
    const base = encodeEnvelope({
      kind: "file",
      compression: "none",
      encrypted: false,
      header: { n: "a.bin", m: "application/octet-stream", o: 2, t: 10 },
      body: new Uint8Array([1, 2]),
      sha256: sha256Bytes(new Uint8Array([1, 2])),
    });

    const mutate = (fn: (b: Uint8Array) => void): Uint8Array => {
      const copy = base.slice();
      fn(copy);
      return copy;
    };

    expect(isEnvelopeV3(new Uint8Array(ENVELOPE_MIN_BYTES - 1))).toBe(false);
    expect(() => decodeEnvelope(new Uint8Array(ENVELOPE_MIN_BYTES - 1))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[0] = 0x00)))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[3] = 0x02)))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[4] = 0x40)))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[4] = 0x80)))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[4] = 0x11)))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(mutate((b) => (b[4] = 0x30)))).toThrow(EnvelopeError);
    // Header length larger than remaining buffer.
    expect(() =>
      decodeEnvelope(
        mutate((b) => {
          b[5] = 0xff;
          b[6] = 0xff;
        }),
      ),
    ).toThrow(EnvelopeError);

    const craftHeader = (rawHeader: string | Uint8Array): Uint8Array => {
      const hBytes = typeof rawHeader === "string" ? utf8Encode(rawHeader) : rawHeader;
      const out = new Uint8Array(ENVELOPE_FIXED_HEADER_BYTES + hBytes.length + 32);
      out[0] = ENVELOPE_MAGIC_0;
      out[1] = ENVELOPE_MAGIC_1;
      out[2] = ENVELOPE_MAGIC_2;
      out[3] = ENVELOPE_VERSION;
      out[4] = 0;
      out[5] = (hBytes.length >>> 8) & 0xff;
      out[6] = hBytes.length & 0xff;
      out.set(hBytes, ENVELOPE_FIXED_HEADER_BYTES);
      return out;
    };

    expect(() => decodeEnvelope(craftHeader("not json"))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader(new Uint8Array([0xff, 0xfe])))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader("[]"))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader("null"))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader('{"t":1}'))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader('{"o":1}'))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader('{"o":1,"t":1,"n":123}'))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader('{"o":1,"t":1,"m":false}'))).toThrow(EnvelopeError);
    expect(() => decodeEnvelope(craftHeader('{"o":1,"t":1,"c":0}'))).toThrow(EnvelopeError);

    const integrity = new EnvelopeIntegrityError();
    expect(integrity).toBeInstanceOf(EnvelopeError);
    expect(integrity.name).toBe("EnvelopeIntegrityError");
  });

  it("property: arbitrary envelopes round-trip cleanly", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<PayloadKind>("text", "image", "file", "bundle"),
        fc.constantFrom<CompressionCodec>("none", "deflate", "brotli", "jxl-jpeg"),
        fc.boolean(),
        fc.uint8Array({ maxLength: 512 }),
        fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
        (kind, compression, encrypted, body, name) => {
          const digest = sha256Bytes(body);
          const wire = encodeEnvelope({
            kind,
            compression,
            encrypted,
            header: { n: name, o: body.length, t: 12345 },
            body,
            sha256: digest,
          });
          const decoded = decodeEnvelope(wire);
          expect(decoded.kind).toBe(kind);
          expect(decoded.compression).toBe(compression);
          expect(decoded.encrypted).toBe(encrypted);
          expect(decoded.header.n).toBe(name);
          expect(decoded.body).toEqual(body);
          expect(decoded.sha256).toEqual(digest);
        },
      ),
      { numRuns: 60 },
    );
  });
});
