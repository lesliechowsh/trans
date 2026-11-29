import { describe, expect, it } from "vitest";
import {
  FLAG_MANIFEST,
  IncomingAssembler,
  MAX_CHUNKS,
  OutgoingMessage,
  PROTOCOL,
  buildPacket,
  parsePacket,
  sha256Hex,
  utf8Decode,
  utf8Encode,
  type IngestEvent,
} from "../../../src/core/protocol";
import {
  patternBytes,
  rawManifestPacket,
  rawManifestPacketFromText,
  zeroPadToFrame,
} from "./helpers";

const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function feed(assembler: IncomingAssembler, packets: Uint8Array[]): IngestEvent[] {
  const events: IngestEvent[] = [];
  for (const packet of packets) {
    const event = assembler.ingest(packet);
    if (event !== null) events.push(event);
  }
  return events;
}

interface TestFile {
  data: Uint8Array;
  msg: OutgoingMessage;
}

async function makeFile(size: number, msgId: number, seed = 1): Promise<TestFile> {
  const data = patternBytes(size, seed);
  const msg = await OutgoingMessage.fromBytes("file", data, {
    name: "data.bin",
    mime: "application/octet-stream",
    msgId,
    createdAt: 123,
  });
  return { data, msg };
}

function completeOf(event: IngestEvent | undefined) {
  if (!event || event.kind !== "complete") {
    throw new Error(`expected complete, got ${event?.kind ?? "null"}`);
  }
  return event;
}

describe("IncomingAssembler: happy paths", () => {
  it("reassembles in perfect order with manifest and progress events", async () => {
    const { data, msg } = await makeFile(3000, 0x11111111);
    expect(msg.manifest.chunks).toBe(3);
    const assembler = new IncomingAssembler();
    const events = feed(assembler, msg.packets());

    expect(events.map((event) => event.kind)).toEqual([
      "manifest",
      "progress",
      "progress",
      "complete",
    ]);
    expect(events[0]).toEqual({ kind: "manifest", manifest: msg.manifest });
    expect(events[1]).toEqual({ kind: "progress", msgId: 0x11111111, received: 1, total: 3 });
    expect(events[2]).toEqual({ kind: "progress", msgId: 0x11111111, received: 2, total: 3 });

    const complete = completeOf(events[3]);
    expect(complete.message.manifest).toEqual(msg.manifest);
    expect(complete.message.data).toEqual(data);
    expect(assembler.active).toBe(0);
    expect(assembler.missing(0x11111111)).toEqual([]);
  });

  it("reassembles fully reversed order (manifest last, all data buffered first)", async () => {
    const { data, msg } = await makeFile(3000, 0x12121212);
    const assembler = new IncomingAssembler();
    const reversed = [...msg.packets()].reverse();

    for (let i = 0; i < reversed.length - 1; i++) {
      expect(assembler.ingest(reversed[i]!)).toBeNull();
      expect(assembler.active).toBe(1);
    }
    expect(assembler.missing(0x12121212)).toEqual([]);
    const event = assembler.ingest(reversed[reversed.length - 1]!);
    const complete = completeOf(event ?? undefined);
    expect(complete.message.data).toEqual(data);
    expect(assembler.active).toBe(0);
  });

  it("merges data that arrived before a mid-stream manifest", async () => {
    const { data, msg } = await makeFile(3000, 0x13131313);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const assembler = new IncomingAssembler();

    expect(assembler.ingest(d1)).toBeNull();
    expect(assembler.missing(0x13131313)).toEqual([0, 2]);
    expect(assembler.ingest(manifest)).toEqual({
      kind: "manifest",
      manifest: msg.manifest,
    });
    expect(assembler.ingest(d0)).toEqual({
      kind: "progress",
      msgId: 0x13131313,
      received: 2,
      total: 3,
    });
    const complete = completeOf(assembler.ingest(d2) ?? undefined);
    expect(complete.message.data).toEqual(data);
  });

  it("reports a missing trailing chunk before completing", async () => {
    const { data, msg } = await makeFile(3000, 0x14141414);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const assembler = new IncomingAssembler();
    expect(feed(assembler, [d0, d1, manifest]).map((event) => event.kind)).toEqual([
      "manifest",
    ]);
    expect(assembler.missing(0x14141414)).toEqual([2]);
    const complete = completeOf(assembler.ingest(d2) ?? undefined);
    expect(complete.message.data).toEqual(data);
  });

  it("ignores duplicate chunks and duplicate manifests", async () => {
    const { data, msg } = await makeFile(3000, 0x15151515);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const assembler = new IncomingAssembler();

    expect(assembler.ingest(manifest)?.kind).toBe("manifest");
    expect(assembler.ingest(manifest)).toBeNull();
    expect(assembler.ingest(d0)).toEqual({
      kind: "progress",
      msgId: 0x15151515,
      received: 1,
      total: 3,
    });
    expect(assembler.ingest(d0)).toEqual({ kind: "duplicate", msgId: 0x15151515, seq: 0 });
    expect(assembler.ingest(d1)).toEqual({
      kind: "progress",
      msgId: 0x15151515,
      received: 2,
      total: 3,
    });
    expect(assembler.ingest(d1)).toEqual({ kind: "duplicate", msgId: 0x15151515, seq: 1 });
    const complete = completeOf(assembler.ingest(d2) ?? undefined);
    expect(complete.message.data).toEqual(data);
  });

  it("reports duplicate data chunks that arrive before the manifest", async () => {
    const { msg } = await makeFile(3000, 0x16161616);
    const [, d0] = msg.packets() as [Uint8Array, Uint8Array];
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(d0)).toBeNull();
    expect(assembler.ingest(d0)).toEqual({ kind: "duplicate", msgId: 0x16161616, seq: 0 });
    expect(assembler.active).toBe(1);
  });

  it("assembles multiple interleaved messages independently", async () => {
    const a = await makeFile(1500, 0xaaaa0001, 10);
    const b = await makeFile(3000, 0xbbbb0002, 20);
    const [aM, a0, a1] = a.msg.packets() as [Uint8Array, Uint8Array, Uint8Array];
    const [bM, b0, b1, b2] = b.msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const assembler = new IncomingAssembler();

    expect(assembler.ingest(aM)?.kind).toBe("manifest");
    expect(assembler.ingest(bM)?.kind).toBe("manifest");
    expect(assembler.active).toBe(2);
    expect(assembler.ingest(a0)?.kind).toBe("progress");
    expect(assembler.ingest(b0)?.kind).toBe("progress");
    const aComplete = completeOf(assembler.ingest(a1) ?? undefined);
    expect(aComplete.message.data).toEqual(a.data);
    expect(assembler.active).toBe(1);
    expect(assembler.ingest(b1)?.kind).toBe("progress");
    const bComplete = completeOf(assembler.ingest(b2) ?? undefined);
    expect(bComplete.message.data).toEqual(b.data);
    expect(assembler.active).toBe(0);
    expect(assembler.missing(0xaaaa0001)).toEqual([]);
    expect(assembler.missing(0xbbbb0002)).toEqual([]);
  });

  it("assembles frames that are zero-padded to the PHY capacity", async () => {
    const { data, msg } = await makeFile(3000, 0x17171717);
    const assembler = new IncomingAssembler();
    const events = feed(assembler, msg.packets().map((packet) => zeroPadToFrame(packet)));
    const complete = completeOf(events[events.length - 1]);
    expect(complete.message.data).toEqual(data);
    expect(assembler.active).toBe(0);
  });

  it("orders missing() ascending regardless of arrival order", async () => {
    const { msg } = await makeFile(1317 * 6, 0x18181818);
    const packets = msg.packets();
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(packets[3]!)).toBeNull();
    expect(assembler.ingest(packets[1]!)).toBeNull();
    expect(assembler.missing(0x18181818)).toEqual([1, 3, 4, 5]);
    expect(assembler.missing(0x99999999)).toEqual([]);
  });
});

describe("IncomingAssembler: hash verification", () => {
  it("emits hash-mismatch, keeps the manifest, and completes on retransmission", async () => {
    const { data, msg } = await makeFile(3000, 0x21212121);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const parsed = parsePacket(d1);
    expect(parsed).not.toBeNull();
    const badPayload = parsed!.payload.slice();
    badPayload[0] = badPayload[0]! ^ 0xff;
    const badD1 = buildPacket({
      msgId: parsed!.msgId,
      seq: parsed!.seq,
      total: parsed!.total,
      flags: parsed!.flags,
      payload: badPayload,
    });
    // The corrupted packet is structurally valid: only the hash can catch it.
    expect(parsePacket(badD1)).not.toBeNull();

    const assembler = new IncomingAssembler();
    const events = feed(assembler, [manifest, d0, badD1, d2]);
    expect(events.map((event) => event.kind)).toEqual([
      "manifest",
      "progress",
      "progress",
      "error",
    ]);
    expect(events[3]).toEqual({
      kind: "error",
      msgId: 0x21212121,
      reason: "hash-mismatch",
    });
    expect(assembler.active).toBe(1);
    expect(assembler.missing(0x21212121)).toEqual([0, 1, 2]);

    // Manifest is retained; retransmitted chunks complete the message.
    const recovery = feed(assembler, [d0, d1, d2]);
    expect(recovery.map((event) => event.kind)).toEqual(["progress", "progress", "complete"]);
    const complete = completeOf(recovery[2]);
    expect(complete.message.data).toEqual(data);
    expect(assembler.active).toBe(0);
  });

  it("accepts a repeated manifest after a hash failure without resetting the manifest", async () => {
    const { msg } = await makeFile(3000, 0x22222222);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const parsed = parsePacket(d2);
    const badPayload = parsed!.payload.slice();
    badPayload[badPayload.length - 1] = badPayload[badPayload.length - 1]! ^ 0x01;
    const badD2 = buildPacket({
      msgId: parsed!.msgId,
      seq: parsed!.seq,
      total: parsed!.total,
      flags: parsed!.flags,
      payload: badPayload,
    });

    const assembler = new IncomingAssembler();
    feed(assembler, [manifest, d0, d1, badD2]);
    expect(assembler.active).toBe(1);
    expect(assembler.ingest(manifest)).toBeNull();
    // The hash failure cleared every chunk, so the whole retransmission is needed.
    const recovery = feed(assembler, [d0, d1, d2]);
    const complete = completeOf(recovery[recovery.length - 1]);
    expect(sha256Hex(complete.message.data)).toBe(msg.manifest.sha256);
    expect(complete.message.data.length).toBe(msg.manifest.size);
    expect(assembler.active).toBe(0);
  });

  it("suppresses a second complete for the same message (playback looping)", async () => {
    const { msg } = await makeFile(3000, 0x23232323);
    const assembler = new IncomingAssembler();
    const first = feed(assembler, msg.packets());
    expect(first[first.length - 1]!.kind).toBe("complete");
    expect(assembler.active).toBe(0);

    // The sender loops: manifests become no-ops, data chunks become duplicates.
    expect(assembler.ingest(msg.packets()[0]!)).toBeNull();
    expect(assembler.ingest(msg.packets()[1]!)).toEqual({
      kind: "duplicate",
      msgId: 0x23232323,
      seq: 0,
    });
    expect(assembler.active).toBe(0);
  });
});

describe("IncomingAssembler: inline text and empty files", () => {
  it("completes inline text immediately and verifies its UTF-8 hash", async () => {
    const text = "你好，世界 🎧";
    const msg = await OutgoingMessage.fromText(text, { msgId: 0x31313131, createdAt: 5 });
    expect(msg.manifest.chunks).toBe(0);
    const assembler = new IncomingAssembler();
    const event = assembler.ingest(msg.packets()[0]!);
    const complete = completeOf(event ?? undefined);
    expect(complete.message.manifest).toEqual(msg.manifest);
    expect(complete.message.data).toEqual(utf8Encode(text));
    expect(sha256Hex(complete.message.data)).toBe(msg.manifest.sha256);
    expect(assembler.active).toBe(0);
    expect(assembler.ingest(msg.packets()[0]!)).toBeNull();
  });

  it("recovers when an inline manifest has a wrong hash and is retransmitted correctly", async () => {
    const msg = await OutgoingMessage.fromText("hello", { msgId: 0x32323232, createdAt: 5 });
    const parsed = parsePacket(msg.packets()[0]!)!;
    const obj = JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>;
    obj["sha256"] = "0".repeat(64);
    const badManifest = rawManifestPacket(obj, 0x32323232);

    const assembler = new IncomingAssembler();
    expect(assembler.ingest(badManifest)).toEqual({
      kind: "error",
      msgId: 0x32323232,
      reason: "hash-mismatch",
    });
    expect(assembler.active).toBe(0);

    const complete = completeOf(assembler.ingest(msg.packets()[0]!) ?? undefined);
    expect(utf8Decode(complete.message.data)).toBe("hello");
  });

  it("completes an empty file from its manifest with the empty hash", async () => {
    const msg = await OutgoingMessage.fromBytes("file", new Uint8Array(0), {
      name: "empty.bin",
      mime: "application/octet-stream",
      msgId: 0x33333333,
      createdAt: 0,
    });
    expect(msg.manifest.sha256).toBe(EMPTY_SHA);
    const assembler = new IncomingAssembler();
    const complete = completeOf(assembler.ingest(msg.packets()[0]!) ?? undefined);
    expect(complete.message.data.length).toBe(0);
    expect(complete.message.manifest.size).toBe(0);
    expect(assembler.active).toBe(0);
  });

  it("rejects an empty-file manifest with a wrong hash", async () => {
    const msg = await OutgoingMessage.fromBytes("file", new Uint8Array(0), {
      name: "empty.bin",
      mime: "application/octet-stream",
      msgId: 0x34343434,
      createdAt: 0,
    });
    const parsed = parsePacket(msg.packets()[0]!)!;
    const obj = JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>;
    obj["sha256"] = "f".repeat(64);
    const event = new IncomingAssembler().ingest(rawManifestPacket(obj, 0x34343434));
    expect(event).toEqual({ kind: "error", msgId: 0x34343434, reason: "hash-mismatch" });
  });

  it("verifies chunked text bytes and decodes back to the original", async () => {
    const text = "声传测试：剪贴板内容 🎧🔊 ".repeat(120);
    const msg = await OutgoingMessage.fromText(text, { msgId: 0x35353535, createdAt: 1 });
    expect(msg.manifest.chunks).toBeGreaterThan(1);
    expect(msg.manifest.text).toBeUndefined();
    const assembler = new IncomingAssembler();
    const events = feed(assembler, msg.packets());
    const complete = completeOf(events[events.length - 1]);
    expect(complete.message.manifest.kind).toBe("text");
    expect(utf8Decode(complete.message.data)).toBe(text);
  });
});

describe("IncomingAssembler: manifest validation", () => {
  async function baseChunkedManifest(): Promise<{
    base: Record<string, unknown>;
    msgId: number;
  }> {
    const msg = await OutgoingMessage.fromBytes("file", patternBytes(1500, 7), {
      name: "base.bin",
      mime: "application/octet-stream",
      msgId: 0x41414141,
      createdAt: 100,
    });
    const parsed = parsePacket(msg.packets()[0]!)!;
    return { base: JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>, msgId: 0x41414141 };
  }

  it("rejects malformed and inconsistent manifests", async () => {
    const { base, msgId } = await baseChunkedManifest();
    expect(base["chunks"]).toBe(2);

    const longText = "a".repeat(1001);
    const wrongTextBytes = "中文";
    const cases: Array<{
      name: string;
      obj: Record<string, unknown>;
      reason: "invalid-manifest" | "too-large";
    }> = [
      { name: "version", obj: { ...base, v: 2 }, reason: "invalid-manifest" },
      { name: "msgId mismatch", obj: { ...base, msgId: msgId + 1 }, reason: "invalid-manifest" },
      { name: "kind", obj: { ...base, kind: "video" }, reason: "invalid-manifest" },
      { name: "name type", obj: { ...base, name: 42 }, reason: "invalid-manifest" },
      { name: "mime type", obj: { ...base, mime: null }, reason: "invalid-manifest" },
      { name: "negative size", obj: { ...base, size: -1 }, reason: "invalid-manifest" },
      {
        name: "size too large",
        obj: { ...base, size: PROTOCOL.maxMessageBytes + 1 },
        reason: "too-large",
      },
      { name: "chunks mismatch", obj: { ...base, chunks: 1 }, reason: "invalid-manifest" },
      { name: "chunks too large", obj: { ...base, chunks: MAX_CHUNKS + 1 }, reason: "too-large" },
      { name: "sha format", obj: { ...base, sha256: "abc" }, reason: "invalid-manifest" },
      {
        name: "sha uppercase",
        obj: { ...base, sha256: "A".repeat(64) },
        reason: "invalid-manifest",
      },
      { name: "createdAt", obj: { ...base, createdAt: -1 }, reason: "invalid-manifest" },
      {
        name: "text on file",
        obj: { ...base, text: "hello" },
        reason: "invalid-manifest",
      },
      {
        name: "text inline too large",
        obj: {
          ...base,
          kind: "text",
          size: 1001,
          chunks: 0,
          text: longText,
          sha256: sha256Hex(utf8Encode(longText)),
        },
        reason: "invalid-manifest",
      },
      {
        name: "text size mismatch",
        obj: {
          ...base,
          kind: "text",
          size: 3,
          chunks: 0,
          text: wrongTextBytes,
          sha256: sha256Hex(utf8Encode(wrongTextBytes)),
        },
        reason: "invalid-manifest",
      },
      {
        name: "missing text for inline text",
        obj: {
          ...base,
          kind: "text",
          size: 0,
          chunks: 0,
          sha256: EMPTY_SHA,
        },
        reason: "invalid-manifest",
      },
      {
        name: "missing sha",
        obj: { ...base, sha256: undefined },
        reason: "invalid-manifest",
      },
      {
        name: "missing chunks",
        obj: { ...base, chunks: undefined },
        reason: "invalid-manifest",
      },
    ];

    for (const testCase of cases) {
      const assembler = new IncomingAssembler();
      const event = assembler.ingest(rawManifestPacket(testCase.obj, msgId));
      expect(event, testCase.name).toEqual({
        kind: "error",
        msgId,
        reason: testCase.reason,
      });
      expect(assembler.active, testCase.name).toBe(0);
    }
  });

  it("rejects non-JSON and non-object manifest payloads", async () => {
    const payloads = ["", "not json", "{", "[]", "null", "42", '"string"'];
    for (const payload of payloads) {
      const assembler = new IncomingAssembler();
      expect(
        assembler.ingest(rawManifestPacketFromText(payload, 0x42424242)),
        payload,
      ).toEqual({ kind: "error", msgId: 0x42424242, reason: "invalid-manifest" });
    }
  });

  it("rejects a valid manifest packet with a non-zero total field", async () => {
    const { base, msgId } = await baseChunkedManifest();
    const packet = buildPacket({
      msgId,
      seq: 0,
      total: 1,
      flags: FLAG_MANIFEST,
      payload: utf8Encode(JSON.stringify(base)),
    });
    expect(new IncomingAssembler().ingest(packet)).toEqual({
      kind: "error",
      msgId,
      reason: "bad-packet",
    });
  });
});

describe("IncomingAssembler: limits and bad packets", () => {
  it("rejects oversized manifests and chunk counts with too-large", async () => {
    const { base, msgId } = await (async () => {
      const msg = await OutgoingMessage.fromBytes("file", patternBytes(1500, 8), {
        name: "x.bin",
        mime: "application/octet-stream",
        msgId: 0x51515151,
        createdAt: 0,
      });
      const parsed = parsePacket(msg.packets()[0]!)!;
      return { base: JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>, msgId: 0x51515151 };
    })();

    for (const obj of [
      { ...base, size: PROTOCOL.maxMessageBytes + 1 },
      { ...base, chunks: MAX_CHUNKS + 1 },
    ]) {
      const event = new IncomingAssembler().ingest(rawManifestPacket(obj, msgId));
      expect(event).toEqual({ kind: "error", msgId, reason: "too-large" });
    }
  });

  it("rejects a data packet declaring more chunks than can fit in 4 MiB", () => {
    const packet = buildPacket({
      msgId: 0x52525252,
      seq: 0,
      total: MAX_CHUNKS + 1,
      flags: 0,
      payload: new Uint8Array(1317),
    });
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(packet)).toEqual({
      kind: "error",
      msgId: 0x52525252,
      reason: "too-large",
    });
    expect(assembler.active).toBe(0);
  });

  it("rejects structurally invalid data packets", () => {
    const mk = (seq: number, total: number, length: number) =>
      buildPacket({
        msgId: 0x53535353,
        seq,
        total,
        flags: 0,
        payload: new Uint8Array(length),
      });

    const cases: Array<{ name: string; packet: Uint8Array }> = [
      { name: "total zero", packet: mk(0, 0, 0) },
      { name: "seq equals total", packet: mk(1, 1, 10) },
      { name: "non-last short", packet: mk(0, 3, 10) },
      { name: "last empty", packet: mk(1, 2, 0) },
    ];
    for (const testCase of cases) {
      const assembler = new IncomingAssembler();
      expect(assembler.ingest(testCase.packet), testCase.name).toEqual({
        kind: "error",
        msgId: 0x53535353,
        reason: "bad-packet",
      });
      expect(assembler.active, testCase.name).toBe(0);
    }
  });

  it("rejects data inconsistent with the manifest without disturbing good chunks", async () => {
    const { data, msg } = await makeFile(3000, 0x54545454);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(manifest)?.kind).toBe("manifest");

    const wrongTotal = buildPacket({
      msgId: 0x54545454,
      seq: 0,
      total: 2,
      flags: 0,
      payload: new Uint8Array(1317),
    });
    expect(assembler.ingest(wrongTotal)).toEqual({
      kind: "error",
      msgId: 0x54545454,
      reason: "bad-packet",
    });

    const seqOutOfRange = buildPacket({
      msgId: 0x54545454,
      seq: 3,
      total: 3,
      flags: 0,
      payload: new Uint8Array(1317),
    });
    expect(assembler.ingest(seqOutOfRange)).toEqual({
      kind: "error",
      msgId: 0x54545454,
      reason: "bad-packet",
    });

    const shortMiddle = buildPacket({
      msgId: 0x54545454,
      seq: 1,
      total: 3,
      flags: 0,
      payload: new Uint8Array(100),
    });
    expect(assembler.ingest(shortMiddle)).toEqual({
      kind: "error",
      msgId: 0x54545454,
      reason: "bad-packet",
    });

    const wrongLastLength = buildPacket({
      msgId: 0x54545454,
      seq: 2,
      total: 3,
      flags: 0,
      payload: new Uint8Array(1316),
    });
    expect(assembler.ingest(wrongLastLength)).toEqual({
      kind: "error",
      msgId: 0x54545454,
      reason: "bad-packet",
    });
    expect(assembler.missing(0x54545454)).toEqual([0, 1, 2]);
    expect(assembler.active).toBe(1);

    const events = feed(assembler, [d0, d1, d2]);
    const complete = completeOf(events[events.length - 1]);
    expect(complete.message.data).toEqual(data);
  });

  it("rejects packets that fail the protocol parser with msgId null", async () => {
    const { msg } = await makeFile(3000, 0x55555555);
    const valid = msg.packets()[1]!;

    const corruptCrc = valid.slice();
    corruptCrc[corruptCrc.length - 1] = corruptCrc[corruptCrc.length - 1]! ^ 0x01;

    const badMagic = valid.slice();
    badMagic[0] = 0x00;

    const badVersion = valid.slice();
    badVersion[2] = 9;

    const badReserved = valid.slice();
    badReserved[14] = 1;

    const badFlags = valid.slice();
    badFlags[3] = 2;

    const dirtyPadding = zeroPadToFrame(valid);
    dirtyPadding[dirtyPadding.length - 1] = 1;

    const badPackets = [
      new Uint8Array(0),
      new Uint8Array(19),
      patternBytes(50, 2),
      corruptCrc,
      badMagic,
      badVersion,
      badReserved,
      badFlags,
      dirtyPadding,
      new Uint8Array(1338),
    ];

    for (const packet of badPackets) {
      const assembler = new IncomingAssembler();
      expect(assembler.ingest(packet)).toEqual({
        kind: "error",
        msgId: null,
        reason: "bad-packet",
      });
      expect(assembler.active).toBe(0);
    }
  });
});

describe("IncomingAssembler: bounded state and strict manifests", () => {
  it("does not leak pending data when an inline manifest completes the same msgId", async () => {
    const msgId = 0x71717171;
    const pending = buildPacket({
      msgId,
      seq: 0,
      total: 5,
      flags: 0,
      payload: patternBytes(PROTOCOL.maxPayload, 3),
    });
    const inline = await OutgoingMessage.fromText("hi", { msgId });
    const assembler = new IncomingAssembler();

    expect(assembler.ingest(pending)).toBeNull();
    expect(assembler.active).toBe(1);
    expect(assembler.ingest(inline.packets()[0]!)).toEqual({
      kind: "error",
      msgId,
      reason: "bad-packet",
    });
    expect(assembler.active).toBe(0);
  });

  it("rejects a data-before-manifest chunk count that contradicts the manifest", async () => {
    const msgId = 0x72727272;
    const pending = buildPacket({
      msgId,
      seq: 0,
      total: 4,
      flags: 0,
      payload: patternBytes(PROTOCOL.maxPayload, 4),
    });
    const { msg } = await makeFile(3000, msgId); // 3 chunks
    const assembler = new IncomingAssembler();

    expect(assembler.ingest(pending)).toBeNull();
    expect(assembler.ingest(msg.packets()[0]!)).toEqual({
      kind: "error",
      msgId,
      reason: "bad-packet",
    });
    expect(assembler.active).toBe(0);
  });

  it("caps concurrent buffered msgIds", () => {
    const assembler = new IncomingAssembler();
    for (let i = 0; i < 40; i++) {
      const packet = buildPacket({
        msgId: 0x80000000 + i,
        seq: 0,
        total: 2,
        flags: 0,
        payload: patternBytes(PROTOCOL.maxPayload, i),
      });
      expect(assembler.ingest(packet)).toBeNull();
      expect(assembler.active).toBeLessThanOrEqual(8);
    }
    expect(assembler.active).toBe(8);
  });

  it("rejects a manifest whose JSON bytes are not valid UTF-8", async () => {
    const msgId = 0x73737373;
    const inline = await OutgoingMessage.fromText("ZZZ", { msgId });
    const packet = inline.packets()[0]!;
    const parsed = parsePacket(packet)!;
    const payload = parsed.payload.slice();
    const zIndex = payload.lastIndexOf(0x5a); // 'Z' in the trailing text value
    expect(zIndex).toBeGreaterThan(0);
    payload[zIndex] = 0xff;
    const invalid = buildPacket({
      msgId,
      seq: 0,
      total: 0,
      flags: FLAG_MANIFEST,
      payload,
    });

    const assembler = new IncomingAssembler();
    expect(assembler.ingest(invalid)).toEqual({
      kind: "error",
      msgId,
      reason: "invalid-manifest",
    });
    expect(assembler.active).toBe(0);
  });
});

describe("IncomingAssembler: state management", () => {
  it("rejects a conflicting manifest but keeps the original state usable", async () => {
    const { data, msg } = await makeFile(3000, 0x61616161);
    const [manifest, d0, d1, d2] = msg.packets() as [
      Uint8Array,
      Uint8Array,
      Uint8Array,
      Uint8Array,
    ];
    const parsed = parsePacket(manifest)!;
    const obj = JSON.parse(utf8Decode(parsed.payload)) as Record<string, unknown>;
    const conflicting = rawManifestPacket({ ...obj, name: "other.bin" }, 0x61616161);

    const assembler = new IncomingAssembler();
    expect(assembler.ingest(manifest)?.kind).toBe("manifest");
    expect(assembler.ingest(conflicting)).toEqual({
      kind: "error",
      msgId: 0x61616161,
      reason: "invalid-manifest",
    });
    expect(assembler.active).toBe(1);

    const events = feed(assembler, [d0, d1, d2]);
    const complete = completeOf(events[events.length - 1]);
    expect(complete.message.data).toEqual(data);

    // A completed message ignores identical manifests and rejects different ones.
    expect(assembler.ingest(manifest)).toBeNull();
    expect(assembler.ingest(conflicting)).toEqual({
      kind: "error",
      msgId: 0x61616161,
      reason: "invalid-manifest",
    });
  });

  it("clears all state on reset, including completed-message suppression", async () => {
    const { msg } = await makeFile(3000, 0x62626262);
    const assembler = new IncomingAssembler();
    feed(assembler, [msg.packets()[0]!, msg.packets()[1]!]);
    expect(assembler.active).toBe(1);
    expect(assembler.missing(0x62626262).length).toBeGreaterThan(0);

    assembler.reset();
    expect(assembler.active).toBe(0);
    expect(assembler.missing(0x62626262)).toEqual([]);

    const first = feed(assembler, msg.packets());
    expect(first[first.length - 1]!.kind).toBe("complete");

    assembler.reset();
    const second = feed(assembler, msg.packets());
    expect(second[second.length - 1]!.kind).toBe("complete");
  });

  it("counts pending (manifest-less) messages as active", async () => {
    const a = await makeFile(3000, 0x63636363, 1);
    const b = await makeFile(3000, 0x64646464, 2);
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(a.msg.packets()[1]!)).toBeNull();
    expect(assembler.active).toBe(1);
    expect(assembler.ingest(a.msg.packets()[1]!)).toEqual({
      kind: "duplicate",
      msgId: 0x63636363,
      seq: 0,
    });
    expect(assembler.active).toBe(1);
    expect(assembler.ingest(b.msg.packets()[1]!)).toBeNull();
    expect(assembler.active).toBe(2);
    expect(assembler.ingest(a.msg.packets()[0]!)?.kind).toBe("manifest");
    expect(assembler.active).toBe(2);
  });

  it("rejects inconsistent chunk totals within pending data", async () => {
    const { msg } = await makeFile(3000, 0x65656565);
    const assembler = new IncomingAssembler();
    expect(assembler.ingest(msg.packets()[1]!)).toBeNull();
    const conflictingTotal = buildPacket({
      msgId: 0x65656565,
      seq: 1,
      total: 5,
      flags: 0,
      payload: new Uint8Array(1317),
    });
    expect(assembler.ingest(conflictingTotal)).toEqual({
      kind: "error",
      msgId: 0x65656565,
      reason: "bad-packet",
    });
    // The original pending state survives.
    expect(assembler.missing(0x65656565)).toEqual([1, 2]);
  });
});
