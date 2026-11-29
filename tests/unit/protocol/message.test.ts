import { describe, expect, it } from "vitest";
import {
  FLAG_MANIFEST,
  OutgoingMessage,
  PROTOCOL,
  parsePacket,
  sha256Hex,
  utf8Decode,
  utf8Encode,
} from "../../../src/core/protocol";
import { patternBytes, toHex } from "./helpers";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ABC_SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const HELLO_WORLD_SHA =
  "a281e84c7f61393db702630c2a6807e871cd3b6896c9e56e22982d125696575c";

function dataPackets(msg: OutgoingMessage): Uint8Array[] {
  return msg.packets().slice(1);
}

function reassemble(msg: OutgoingMessage): Uint8Array {
  const out = new Uint8Array(msg.manifest.size);
  let offset = 0;
  for (const packet of dataPackets(msg)) {
    const parsed = parsePacket(packet);
    if (!parsed) throw new Error("data packet failed to parse");
    out.set(parsed.payload, offset);
    offset += parsed.payload.length;
  }
  expect(offset).toBe(out.length);
  return out;
}

function manifestObject(msg: OutgoingMessage): Record<string, unknown> {
  const parsed = parsePacket(msg.packets()[0]!);
  if (!parsed) throw new Error("manifest packet failed to parse");
  return JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>;
}

describe("sha256Hex", () => {
  it("matches known SHA-256 vectors", () => {
    expect(sha256Hex(utf8Encode(""))).toBe(EMPTY_SHA);
    expect(sha256Hex(utf8Encode("abc"))).toBe(ABC_SHA);
    expect(sha256Hex(utf8Encode("Hello, 世界"))).toBe(HELLO_WORLD_SHA);
  });

  it("is lowercase hex of exactly 64 characters", () => {
    const hex = sha256Hex(patternBytes(1000, 1));
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("utf8 helpers", () => {
  it("roundtrips multi-byte text", () => {
    for (const text of ["", "abc", "你好，世界", "🎧🔊", "mixed 中文 and ascii"]) {
      expect(utf8Decode(utf8Encode(text))).toBe(text);
    }
  });

  it("counts UTF-8 bytes (not code units)", () => {
    expect(utf8Encode("你").length).toBe(3);
    expect(utf8Encode("🎧").length).toBe(4);
    expect(utf8Encode("é").length).toBe(2);
    expect(utf8Encode("Hello, 世界").length).toBe(13);
  });
});

describe("OutgoingMessage.fromText", () => {
  it("sends short text inline with an exact manifest", async () => {
    const msg = await OutgoingMessage.fromText("hi", { msgId: 7, createdAt: 123 });
    expect(msg.manifest).toEqual({
      v: 1,
      msgId: 7,
      kind: "text",
      name: "clipboard.txt",
      mime: "text/plain",
      size: 2,
      chunks: 0,
      sha256: sha256Hex(utf8Encode("hi")),
      createdAt: 123,
      text: "hi",
    });

    const packets = msg.packets();
    expect(packets.length).toBe(1);
    const parsed = parsePacket(packets[0]!);
    expect(parsed).not.toBeNull();
    expect(parsed!.msgId).toBe(7);
    expect(parsed!.seq).toBe(0);
    expect(parsed!.total).toBe(0);
    expect(parsed!.flags).toBe(FLAG_MANIFEST);
    expect(utf8Decode(parsed!.payload)).toBe(JSON.stringify(msg.manifest));
    expect(manifestObject(msg)).toEqual(msg.manifest);
    expect(parsed!.payload.length).toBeLessThanOrEqual(PROTOCOL.maxPayload);
  });

  it("respects a custom name", async () => {
    const msg = await OutgoingMessage.fromText("x", { name: "notes.txt", msgId: 1 });
    expect(msg.manifest.name).toBe("notes.txt");
  });

  it("keeps multi-byte text inline when its UTF-8 size is <= 1000", async () => {
    const text = "Hello, 世界";
    const msg = await OutgoingMessage.fromText(text, { msgId: 8, createdAt: 1 });
    expect(msg.manifest.text).toBe(text);
    expect(msg.manifest.size).toBe(utf8Encode(text).length);
    expect(msg.manifest.chunks).toBe(0);
    expect(msg.manifest.sha256).toBe(HELLO_WORLD_SHA);
  });

  it("uses the inline threshold on UTF-8 bytes, not characters", async () => {
    const atLimit = "é".repeat(500); // 1000 UTF-8 bytes
    expect(utf8Encode(atLimit).length).toBe(1000);
    const inline = await OutgoingMessage.fromText(atLimit, { msgId: 9 });
    expect(inline.manifest.chunks).toBe(0);
    expect(inline.manifest.text).toBe(atLimit);
    expect(inline.packets().length).toBe(1);

    const overLimit = "é".repeat(501); // 1002 UTF-8 bytes
    const chunked = await OutgoingMessage.fromText(overLimit, { msgId: 10 });
    expect(chunked.manifest.chunks).toBe(1);
    expect(chunked.manifest.text).toBeUndefined();
    expect("text" in chunked.manifest).toBe(false);
    expect(chunked.packets().length).toBe(2);
    expect(utf8Decode(reassemble(chunked))).toBe(overLimit);
  });

  it("chunks text whose JSON escaping would overflow the inline manifest", async () => {
    // 561 quote characters are only 561 UTF-8 bytes, but JSON.stringify doubles
    // them to 1122 bytes and the manifest also carries name/mime/sha fields.
    // Inline must fall back to chunking rather than throwing.
    const text = '"'.repeat(561);
    const msg = await OutgoingMessage.fromText(text, { msgId: 14, createdAt: 5 });
    expect(msg.manifest.size).toBe(561);
    expect(msg.manifest.chunks).toBe(1);
    expect(msg.manifest.text).toBeUndefined();
    expect("text" in msg.manifest).toBe(false);
    expect(msg.packets().length).toBe(2);
    expect(utf8Decode(reassemble(msg))).toBe(text);

    // Control characters escape to six bytes each; 187 of them overflow too.
    const controls = "\u0001".repeat(187);
    const escaped = await OutgoingMessage.fromText(controls, { msgId: 15, createdAt: 5 });
    expect(escaped.manifest.chunks).toBe(1);
    expect(utf8Decode(reassemble(escaped))).toBe(controls);
  });

  it("treats exactly 1000 and 1001 ASCII bytes as inline/chunked", async () => {
    const atLimit = "a".repeat(1000);
    const inline = await OutgoingMessage.fromText(atLimit, { msgId: 11, createdAt: 5 });
    expect(inline.manifest.size).toBe(1000);
    expect(inline.manifest.chunks).toBe(0);
    expect(inline.manifest.text).toBe(atLimit);

    const overLimit = "a".repeat(1001);
    const chunked = await OutgoingMessage.fromText(overLimit, { msgId: 12, createdAt: 5 });
    expect(chunked.manifest.size).toBe(1001);
    expect(chunked.manifest.chunks).toBe(1);
    expect(chunked.manifest.text).toBeUndefined();
    expect(utf8Decode(reassemble(chunked))).toBe(overLimit);
  });

  it("handles empty text as an inline message with the empty hash", async () => {
    const msg = await OutgoingMessage.fromText("", { msgId: 13, createdAt: 0 });
    expect(msg.manifest.size).toBe(0);
    expect(msg.manifest.chunks).toBe(0);
    expect(msg.manifest.text).toBe("");
    expect(msg.manifest.sha256).toBe(EMPTY_SHA);
    expect(msg.packets().length).toBe(1);
  });

  it("chunks and reassembles long multi-byte text", async () => {
    const text = "声传测试：剪贴板内容 🎧🔊 ".repeat(120);
    const bytes = utf8Encode(text);
    expect(bytes.length).toBeGreaterThan(1000);

    const msg = await OutgoingMessage.fromText(text, { msgId: 14, createdAt: 99 });
    expect(msg.manifest.kind).toBe("text");
    expect(msg.manifest.size).toBe(bytes.length);
    expect(msg.manifest.chunks).toBe(Math.ceil(bytes.length / 1317));
    expect(msg.manifest.text).toBeUndefined();
    expect(msg.packets().length).toBe(1 + msg.manifest.chunks);
    expect(parsePacket(msg.packets()[0]!)!.payload.length).toBeLessThanOrEqual(
      PROTOCOL.maxPayload,
    );
    expect(reassemble(msg)).toEqual(bytes);
    expect(utf8Decode(reassemble(msg))).toBe(text);
  });

  it("accepts exactly 4 MiB of text and rejects one byte more", async () => {
    const atMax = "a".repeat(PROTOCOL.maxMessageBytes);
    const msg = await OutgoingMessage.fromText(atMax, { msgId: 0x77777777, createdAt: 0 });
    expect(msg.manifest.size).toBe(4 * 1024 * 1024);
    expect(msg.manifest.chunks).toBe(3185);
    expect(msg.packets().length).toBe(3186);
    expect(parsePacket(msg.packets()[0]!)!.payload.length).toBeLessThanOrEqual(
      PROTOCOL.maxPayload,
    );

    const huge = "a".repeat(PROTOCOL.maxMessageBytes + 1);
    await expect(OutgoingMessage.fromText(huge, { msgId: 15 })).rejects.toThrow(RangeError);
  }, 30_000);
});

describe("OutgoingMessage.fromBytes", () => {
  it("handles sizes 0, 1, 1316, 1317, 1318 and 2 MiB exactly", async () => {
    const sizes = [0, 1, 1316, 1317, 1318, 2 * 1024 * 1024];
    for (const size of sizes) {
      const data = patternBytes(size, size + 1);
      const msg = await OutgoingMessage.fromBytes(
        "file",
        data,
        {
          name: "payload.bin",
          mime: "application/octet-stream",
          msgId: 0x01020304,
          createdAt: 42,
        },
      );

      const expectedChunks = size === 0 ? 0 : Math.ceil(size / PROTOCOL.maxPayload);
      expect(msg.manifest, `size=${size}`).toEqual({
        v: 1,
        msgId: 0x01020304,
        kind: "file",
        name: "payload.bin",
        mime: "application/octet-stream",
        size,
        chunks: expectedChunks,
        sha256: sha256Hex(data),
        createdAt: 42,
      });
      expect("text" in msg.manifest).toBe(false);
      expect(msg.packets().length).toBe(1 + expectedChunks);

      const packets = msg.packets();
      const manifest = parsePacket(packets[0]!);
      expect(manifest).not.toBeNull();
      expect(manifest!.flags).toBe(FLAG_MANIFEST);
      expect(manifest!.seq).toBe(0);
      expect(manifest!.total).toBe(0);
      expect(manifest!.payload.length).toBeLessThanOrEqual(PROTOCOL.maxPayload);

      for (let seq = 0; seq < expectedChunks; seq++) {
        const chunk = parsePacket(packets[seq + 1]!);
        expect(chunk).not.toBeNull();
        expect(chunk!.flags).toBe(0);
        expect(chunk!.msgId).toBe(0x01020304);
        expect(chunk!.seq).toBe(seq);
        expect(chunk!.total).toBe(expectedChunks);
        const expectedLength =
          seq === expectedChunks - 1 ? size - seq * PROTOCOL.maxPayload : PROTOCOL.maxPayload;
        expect(chunk!.payload.length, `size=${size} seq=${seq}`).toBe(expectedLength);
      }

      expect(reassemble(msg)).toEqual(data);
    }
  }, 30_000);

  it("accepts exactly 4 MiB and rejects 4 MiB + 1", async () => {
    const max = new Uint8Array(PROTOCOL.maxMessageBytes);
    const msg = await OutgoingMessage.fromBytes(
      "file",
      max,
      { name: "max.bin", mime: "application/octet-stream", msgId: 16, createdAt: 0 },
    );
    expect(msg.manifest.size).toBe(4 * 1024 * 1024);
    expect(msg.manifest.chunks).toBe(3185);
    expect(msg.packets().length).toBe(3186);
    expect(parsePacket(msg.packets()[1]!)?.payload.length).toBe(1317);
    expect(parsePacket(msg.packets()[3185]!)?.payload.length).toBe(
      PROTOCOL.maxMessageBytes - 3184 * 1317,
    );

    const tooBig = new Uint8Array(PROTOCOL.maxMessageBytes + 1);
    await expect(
      OutgoingMessage.fromBytes("file", tooBig, {
        name: "too-big.bin",
        mime: "application/octet-stream",
        msgId: 17,
      }),
    ).rejects.toThrow(RangeError);
  }, 30_000);

  it("supports images and preserves arbitrary bytes", async () => {
    const data = new Uint8Array(256);
    for (let i = 0; i < 256; i++) data[i] = i;
    const msg = await OutgoingMessage.fromBytes("image", data, {
      name: "pic.png",
      mime: "image/png",
      msgId: 18,
      createdAt: 1,
    });
    expect(msg.manifest.kind).toBe("image");
    expect(msg.manifest.mime).toBe("image/png");
    expect(reassemble(msg)).toEqual(data);
  });

  it("rejects invalid kind, data and meta at runtime", async () => {
    const meta = { name: "x", mime: "application/octet-stream", msgId: 1 };
    await expect(
      OutgoingMessage.fromBytes("audio" as "file", new Uint8Array(1), meta),
    ).rejects.toThrow(TypeError);
    await expect(
      OutgoingMessage.fromBytes("file", [1, 2] as unknown as Uint8Array, meta),
    ).rejects.toThrow(TypeError);
    await expect(
      OutgoingMessage.fromBytes("file", new Uint8Array(1), {
        name: 5 as unknown as string,
        mime: "x",
        msgId: 1,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      OutgoingMessage.fromBytes("file", new Uint8Array(1), {
        name: "x",
        mime: null as unknown as string,
        msgId: 1,
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      OutgoingMessage.fromBytes("file", new Uint8Array(1), null as unknown as {
        name: string;
        mime: string;
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      OutgoingMessage.fromText("x", { name: 5 as unknown as string }),
    ).rejects.toThrow(TypeError);
  });

  it("rejects a manifest whose JSON payload would exceed 1317 bytes", async () => {
    await expect(
      OutgoingMessage.fromBytes("file", new Uint8Array(1), {
        name: "n".repeat(2000),
        mime: "application/octet-stream",
        msgId: 19,
      }),
    ).rejects.toThrow(/manifest payload/);
  });
});

describe("OutgoingMessage determinism and defaults", () => {
  it("produces identical packets for identical explicit options", async () => {
    const opts = { msgId: 0xabcdef, createdAt: 1_234_567_890 };
    const a = await OutgoingMessage.fromText("deterministic 文本", opts);
    const b = await OutgoingMessage.fromText("deterministic 文本", opts);
    expect(a.packets().map(toHex)).toEqual(b.packets().map(toHex));

    const data = patternBytes(5000, 3);
    const meta = {
      name: "x.bin",
      mime: "application/octet-stream",
      msgId: 0xabcdef,
      createdAt: 1_234_567_890,
    };
    const c = await OutgoingMessage.fromBytes("file", data, meta);
    const d = await OutgoingMessage.fromBytes("file", data, meta);
    expect(c.packets().map(toHex)).toEqual(d.packets().map(toHex));
  });

  it("defaults msgId to a random non-zero u32 and createdAt to now", async () => {
    const nowBefore = Date.now();
    const messages = await Promise.all(
      Array.from({ length: 32 }, () => OutgoingMessage.fromText("x")),
    );
    const nowAfter = Date.now();
    for (const msg of messages) {
      expect(Number.isInteger(msg.manifest.msgId)).toBe(true);
      expect(msg.manifest.msgId).toBeGreaterThanOrEqual(1);
      expect(msg.manifest.msgId).toBeLessThanOrEqual(0xffffffff);
      expect(msg.manifest.createdAt).toBeGreaterThanOrEqual(nowBefore);
      expect(msg.manifest.createdAt).toBeLessThanOrEqual(nowAfter);
    }
  });

  it("validates explicit msgId and createdAt overrides", async () => {
    for (const msgId of [0, -1, 1.5, 0x1_0000_0000]) {
      await expect(
        OutgoingMessage.fromText("x", { msgId }),
        `msgId=${msgId}`,
      ).rejects.toThrow(RangeError);
    }
    for (const createdAt of [-1, 1.5]) {
      await expect(
        OutgoingMessage.fromText("x", { createdAt }),
        `createdAt=${createdAt}`,
      ).rejects.toThrow(RangeError);
    }
  });
});

describe("OutgoingMessage.schedule", () => {
  async function messageWithChunks(chunks: number): Promise<OutgoingMessage> {
    const size = chunks === 0 ? 0 : (chunks - 1) * 1317 + 17;
    return OutgoingMessage.fromBytes("file", new Uint8Array(size), {
      name: "schedule.bin",
      mime: "application/octet-stream",
      msgId: 0x51515151,
      createdAt: 7,
    });
  }

  function flagsOf(packet: Uint8Array): number {
    const parsed = parsePacket(packet);
    if (!parsed) throw new Error("packet failed to parse");
    return parsed.flags;
  }

  it("starts with the manifest and carries every packet exactly once", async () => {
    for (const chunks of [0, 1, 2, 23, 24, 25, 48, 49, 60]) {
      const msg = await messageWithChunks(chunks);
      expect(msg.manifest.chunks).toBe(chunks);
      const scheduled = msg.schedule();
      const logical = msg.packets();

      expect(flagsOf(scheduled[0]!), `chunks=${chunks}`).toBe(FLAG_MANIFEST);
      expect(toHex(scheduled[0]!)).toBe(toHex(logical[0]!));

      const expectedLength = 1 + chunks + Math.floor((chunks - 1) / 24);
      expect(scheduled.length, `chunks=${chunks}`).toBe(chunks === 0 ? 1 : expectedLength);

      const dataSeqs = scheduled
        .filter((packet) => flagsOf(packet) === 0)
        .map((packet) => parsePacket(packet)!.seq);
      expect(dataSeqs.sort((a, b) => a - b)).toEqual(Array.from({ length: chunks }, (_, i) => i));

      expect(new Set(scheduled.map(toHex))).toEqual(new Set(logical.map(toHex)));

      const manifestCount = scheduled.filter((packet) => flagsOf(packet) === FLAG_MANIFEST).length;
      expect(manifestCount).toBe(chunks === 0 ? 1 : Math.ceil(chunks / 24));
    }
  });

  it("keeps at most repeatManifestEvery data packets between manifests, including the loop boundary", async () => {
    const msg = await messageWithChunks(60);
    const scheduled = msg.schedule();
    let dataSinceManifest = 0;
    for (const packet of scheduled) {
      if (flagsOf(packet) === FLAG_MANIFEST) {
        expect(dataSinceManifest).toBeLessThanOrEqual(24);
        dataSinceManifest = 0;
      } else {
        dataSinceManifest++;
      }
    }
    // The next cycle starts with a manifest; the trailing gap must also be legal.
    expect(dataSinceManifest).toBeLessThanOrEqual(24);
  });

  it("supports a custom repeat interval, including 1", async () => {
    const msg = await messageWithChunks(12);
    const everyFive = msg.schedule({ repeatManifestEvery: 5 });
    expect(everyFive.length).toBe(1 + 12 + Math.floor(11 / 5));
    let dataSinceManifest = 0;
    for (const packet of everyFive) {
      if (flagsOf(packet) === FLAG_MANIFEST) {
        expect(dataSinceManifest).toBeLessThanOrEqual(5);
        dataSinceManifest = 0;
      } else {
        dataSinceManifest++;
      }
    }
    expect(dataSinceManifest).toBeLessThanOrEqual(5);

    const everyOne = msg.schedule({ repeatManifestEvery: 1 });
    expect(everyOne.length).toBe(1 + 12 + 11);
    for (let i = 0; i < everyOne.length; i += 2) {
      expect(flagsOf(everyOne[i]!)).toBe(FLAG_MANIFEST);
    }
  });

  it("returns just the manifest for a message with no chunks", async () => {
    const msg = await messageWithChunks(0);
    const scheduled = msg.schedule();
    expect(scheduled.length).toBe(1);
    expect(flagsOf(scheduled[0]!)).toBe(FLAG_MANIFEST);
  });

  it("rejects invalid repeat intervals", async () => {
    const msg = await messageWithChunks(2);
    for (const every of [0, -1, 1.5, 65536, Number.NaN]) {
      expect(() => msg.schedule({ repeatManifestEvery: every }), `every=${every}`).toThrow(
        RangeError,
      );
    }
  });
});
