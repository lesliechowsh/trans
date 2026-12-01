import { beforeAll, describe, expect, it } from "vitest";
import {
  FOUNTAIN_MTU,
  FountainAssembler,
  FountainMessage,
  buildFountainPacket,
  ensureRaptorQ,
  parseFountainPacket,
} from "../../../src/core/fountain";

beforeAll(async () => {
  await ensureRaptorQ();
});

/**
 * Regression tests for the integrity and framing holes found in review.
 * Each one fails on the pre-fix code, so they are the proof that the fix is
 * load-bearing rather than cosmetic.
 */

function dataOf(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
}

describe("inline text integrity", () => {
  it("rejects an inline manifest whose sha256 does not match the text", async () => {
    const message = await FountainMessage.fromText("transfer 99 dollars to account 7");
    const raw = message.schedule()[0]!;
    const packet = parseFountainPacket(raw)!;
    const manifest = JSON.parse(new TextDecoder().decode(packet.payload)) as Record<string, unknown>;
    expect(manifest["text"]).toBeTypeOf("string");

    manifest["sha256"] = "0".repeat(64);
    const forged = buildFountainPacket({
      msgId: packet.msgId,
      type: "manifest",
      transferLength: packet.transferLength,
      mtu: packet.mtu,
      payload: new TextEncoder().encode(JSON.stringify(manifest)),
    });

    const event = new FountainAssembler().ingest(forged);
    expect(event?.kind).toBe("error");
    if (event?.kind === "error") expect(event.reason).toBe("hash-mismatch");
  });

  it("still accepts an honest inline message", async () => {
    const message = await FountainMessage.fromText("hello inline");
    const event = new FountainAssembler().ingest(message.schedule()[0]!);
    expect(event?.kind).toBe("complete");
  });

  it("rejects an empty payload with a forged sha256", async () => {
    const message = await FountainMessage.fromBytes("file", new Uint8Array(0), {
      name: "empty.bin",
      mime: "application/octet-stream",
    });
    const raw = message.schedule()[0]!;
    const packet = parseFountainPacket(raw)!;
    const manifest = JSON.parse(new TextDecoder().decode(packet.payload)) as Record<string, unknown>;
    manifest["sha256"] = "f".repeat(64);
    const forged = buildFountainPacket({
      msgId: packet.msgId,
      type: "manifest",
      transferLength: packet.transferLength,
      mtu: packet.mtu,
      payload: new TextEncoder().encode(JSON.stringify(manifest)),
    });
    expect(new FountainAssembler().ingest(forged)?.kind).toBe("error");
  });
});

describe("symbol framing validation", () => {
  it("rejects an mtu below the raptorq alignment instead of trapping wasm", async () => {
    for (const mtu of [1, 8, 63]) {
      const packet = buildFountainPacket({
        msgId: 500 + mtu,
        type: "symbol",
        transferLength: 3000,
        mtu,
        payload: new Uint8Array(mtu + 4),
      });
      const event = new FountainAssembler().ingest(packet);
      expect(event?.kind, `mtu=${mtu}`).toBe("error");
    }
  });

  it("rejects a payload whose length disagrees with mtu", () => {
    const packet = buildFountainPacket({
      msgId: 909,
      type: "symbol",
      transferLength: 3000,
      mtu: FOUNTAIN_MTU,
      payload: new Uint8Array(40),
    });
    expect(new FountainAssembler().ingest(packet)?.kind).toBe("error");
  });

  it("keeps working after a rejected packet", async () => {
    const assembler = new FountainAssembler();
    assembler.ingest(
      buildFountainPacket({
        msgId: 77,
        type: "symbol",
        transferLength: 3000,
        mtu: 8,
        payload: new Uint8Array(12),
      }),
    );
    const message = await FountainMessage.fromBytes("file", dataOf(3000), {
      name: "f.bin",
      mime: "application/octet-stream",
    });
    let complete = false;
    for (const packet of message.packets()) {
      if (assembler.ingest(packet)?.kind === "complete") {
        complete = true;
        break;
      }
    }
    expect(complete).toBe(true);
  });
});

describe("source symbol count", () => {
  it("completes with exactly the advertised K symbols", async () => {
    // 1313 used to round to 1312 inside raptorq, so the advertised K was one
    // short and the progress bar could sit at 100% while incomplete.
    for (const size of [1313, 52513, 102400, 1024 * 1024]) {
      const message = await FountainMessage.fromBytes("file", dataOf(size), {
        name: "k.bin",
        mime: "application/octet-stream",
      });
      const [manifest, ...symbols] = message.packets();
      const k = message.manifest.fountain!.sourceSymbols;
      const assembler = new FountainAssembler();
      assembler.ingest(manifest!);
      let event: ReturnType<FountainAssembler["ingest"]> = null;
      for (let i = 0; i < k; i++) event = assembler.ingest(symbols[i]!);
      expect(event?.kind, `size=${size} K=${k}`).toBe("complete");
    }
  });
});

describe("bounded receive state", () => {
  it("caps live messages so a scanning attacker cannot grow memory without bound", () => {
    const assembler = new FountainAssembler();
    for (let i = 1; i <= 40; i++) {
      assembler.ingest(
        buildFountainPacket({
          msgId: i * 7919,
          type: "symbol",
          transferLength: 3000,
          mtu: FOUNTAIN_MTU,
          payload: new Uint8Array(FOUNTAIN_MTU + 4),
        }),
      );
    }
    expect(assembler.active).toBeLessThanOrEqual(8);
  });
});

describe("manifest consistency with the symbol header", () => {  it("rejects a manifest whose transferLength disagrees with its header", async () => {
    const message = await FountainMessage.fromBytes("file", dataOf(4000), {
      name: "m.bin",
      mime: "application/octet-stream",
    });
    const manifest = message.manifest;
    const packet = buildFountainPacket({
      msgId: manifest.msgId,
      type: "manifest",
      // Header claims a different length than the manifest body.
      transferLength: manifest.fountain!.transferLength + 1,
      mtu: manifest.fountain!.mtu,
      payload: new TextEncoder().encode(JSON.stringify(manifest)),
    });
    const event = new FountainAssembler().ingest(packet);
    expect(event?.kind).toBe("error");
    if (event?.kind === "error") expect(event.reason).toBe("invalid-manifest");
  });

  it("rejects a manifest whose mtu disagrees with its header", async () => {
    const message = await FountainMessage.fromBytes("file", dataOf(4000), {
      name: "m.bin",
      mime: "application/octet-stream",
    });
    const manifest = message.manifest;
    const packet = buildFountainPacket({
      msgId: manifest.msgId,
      type: "manifest",
      transferLength: manifest.fountain!.transferLength,
      mtu: manifest.fountain!.mtu - 8,
      payload: new TextEncoder().encode(JSON.stringify(manifest)),
    });
    expect(new FountainAssembler().ingest(packet)?.kind).toBe("error");
  });
});

describe("completion ordering", () => {
  it("holds buffered data until the manifest arrives, then completes", async () => {    const message = await FountainMessage.fromBytes("file", dataOf(4000), {
      name: "o.bin",
      mime: "application/octet-stream",
    });
    const [manifest, ...symbols] = message.packets();
    const assembler = new FountainAssembler();
    // Symbols first: nothing may surface without the manifest, because only the
    // manifest carries the digest to verify against.
    for (const symbol of symbols) {
      const event = assembler.ingest(symbol);
      expect(event?.kind).not.toBe("complete");
    }
    const event = assembler.ingest(manifest!);
    expect(event?.kind).toBe("complete");
  });
});

describe("decoder construction failures", () => {
  it("reports an error instead of throwing when raptorq rejects the geometry", () => {
    // A geometry raptorq refuses must become an event, not an exception that
    // escapes into worker.onmessage / the camera loop.
    const packet = buildFountainPacket({
      msgId: 4242,
      type: "symbol",
      transferLength: 4000,
      mtu: 64,
      payload: new Uint8Array(68),
    });
    const assembler = new FountainAssembler();
    const outcome = (() => {
      try {
        return { threw: false, event: assembler.ingest(packet) };
      } catch {
        return { threw: true, event: null };
      }
    })();
    expect(outcome.threw).toBe(false);
    const kind = outcome.event?.kind;
    expect(kind === undefined || kind === "error" || kind === "progress").toBe(true);
  });

  it("reports an error when the manifest length disagrees with the decoded data", async () => {
    // A manifest claiming a different size than the symbols carry must be
    // rejected at completion rather than surfacing a short buffer.
    const message = await FountainMessage.fromBytes("file", dataOf(4000), {
      name: "s.bin",
      mime: "application/octet-stream",
    });
    const [manifest, ...symbols] = message.packets();
    const parsed = parseFountainPacket(manifest!)!;
    const body = JSON.parse(new TextDecoder().decode(parsed.payload)) as Record<string, unknown>;
    const fountain = body["fountain"] as Record<string, unknown>;
    body["size"] = (fountain["transferLength"] as number) + 100;
    const lying = buildFountainPacket({
      msgId: parsed.msgId,
      type: "manifest",
      transferLength: parsed.transferLength,
      mtu: parsed.mtu,
      payload: new TextEncoder().encode(JSON.stringify(body)),
    });
    const assembler = new FountainAssembler();
    for (const symbol of symbols) assembler.ingest(symbol);
    const event = assembler.ingest(lying);
    expect(event?.kind).toBe("error");
  });
});
