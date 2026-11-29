import { describe, expect, it } from "vitest";
import {
  FOUNTAIN_MTU,
  FountainAssembler,
  FountainMessage,
  buildFountainPacket,
  parseFountainPacket,
} from "../../../src/core/fountain";

/**
 * Rejection paths. Every one of these is reachable from the wire: the packet
 * arrives CRC-valid, so the manifest body itself has to be distrusted. Table
 * driven so adding a field is cheap.
 */

const base = {
  v: 2,
  msgId: 1234,
  kind: "file" as const,
  name: "x.bin",
  mime: "application/octet-stream",
  size: 4000,
  chunks: 4,
  sha256: "a".repeat(64),
  createdAt: 1,
  fountain: { transferLength: 4000, mtu: FOUNTAIN_MTU, symbols: 4, sourceSymbols: 4 },
};

function manifestPacket(patch: (body: Record<string, unknown>) => void): Uint8Array {
  const body = structuredClone(base) as unknown as Record<string, unknown>;
  patch(body);
  return buildFountainPacket({
    msgId: base.msgId,
    type: "manifest",
    transferLength: base.fountain.transferLength,
    mtu: base.fountain.mtu,
    payload: new TextEncoder().encode(JSON.stringify(body)),
  });
}

describe("manifest rejection", () => {
  const cases: Array<[string, (body: Record<string, unknown>) => void]> = [
    ["missing name", (b) => delete b["name"]],
    ["missing mime", (b) => delete b["mime"]],
    ["bad createdAt", (b) => (b["createdAt"] = -1)],
    ["bad size", (b) => (b["size"] = -5)],
    ["bad mtu type", (b) => ((b["fountain"] as Record<string, unknown>)["mtu"] = 1.5)],
    ["mtu too large", (b) => ((b["fountain"] as Record<string, unknown>)["mtu"] = 99_999)],
    ["symbols negative", (b) => ((b["fountain"] as Record<string, unknown>)["symbols"] = -1)],
    ["sourceSymbols exceeds symbols", (b) => {
      (b["fountain"] as Record<string, unknown>)["sourceSymbols"] = 99;
      (b["fountain"] as Record<string, unknown>)["symbols"] = 4;
    }],
    ["chunks disagree with symbols", (b) => (b["chunks"] = 9)],
    ["transferLength disagrees with size", (b) => {
      (b["fountain"] as Record<string, unknown>)["transferLength"] = 123;
    }],
    ["text but wrong kind", (b) => {
      b["text"] = "hi";
      b["size"] = 2;
      b["kind"] = "file";
    }],
    ["text length disagrees with size", (b) => {
      b["text"] = "hello";
      b["size"] = 99;
      b["kind"] = "text";
    }],
    ["text with non-zero fountain fields", (b) => {
      b["text"] = "hi";
      b["size"] = 2;
      b["kind"] = "text";
      (b["fountain"] as Record<string, unknown>)["transferLength"] = 2;
      (b["fountain"] as Record<string, unknown>)["symbols"] = 3;
      (b["fountain"] as Record<string, unknown>)["sourceSymbols"] = 1;
      (b["fountain"] as Record<string, unknown>)["mtu"] = 8;
    }],
    ["empty with non-zero symbols", (b) => {
      b["size"] = 0;
      (b["fountain"] as Record<string, unknown>)["transferLength"] = 0;
      (b["fountain"] as Record<string, unknown>)["symbols"] = 2;
      (b["fountain"] as Record<string, unknown>)["sourceSymbols"] = 0;
    }],
  ];

  for (const [label, patch] of cases) {
    it(`rejects a manifest with ${label}`, () => {
      const event = new FountainAssembler().ingest(manifestPacket(patch));
      expect(event?.kind).toBe("error");
    });
  }

  it("rejects a manifest body that is not JSON", () => {
    const packet = buildFountainPacket({
      msgId: 99,
      type: "manifest",
      transferLength: 4000,
      mtu: FOUNTAIN_MTU,
      payload: new TextEncoder().encode("not json at all"),
    });
    expect(new FountainAssembler().ingest(packet)?.kind).toBe("error");
  });

  it("rejects a manifest whose msgId disagrees with the header", () => {
    const packet = manifestPacket((b) => (b["msgId"] = 4321));
    expect(new FountainAssembler().ingest(packet)?.kind).toBe("error");
  });
});

describe("packet builder range checks", () => {
  it("refuses an oversized payload", () => {
    expect(() =>
      buildFountainPacket({
        msgId: 1,
        type: "symbol",
        transferLength: 4000,
        mtu: FOUNTAIN_MTU,
        payload: new Uint8Array(2000),
      }),
    ).toThrow(/payload/);
  });

  it("refuses an invalid msgId", () => {
    for (const msgId of [0, -1, 1.5, 0x100000000]) {
      expect(() =>
        buildFountainPacket({
          msgId,
          type: "symbol",
          transferLength: 4000,
          mtu: FOUNTAIN_MTU,
          payload: new Uint8Array(1316),
        }),
      ).toThrow(/msgId/);
    }
  });

  it("refuses an invalid transferLength", () => {
    expect(() =>
      buildFountainPacket({
        msgId: 1,
        type: "symbol",
        transferLength: -1,
        mtu: FOUNTAIN_MTU,
        payload: new Uint8Array(1316),
      }),
    ).toThrow(/transferLength/);
  });

  it("refuses an mtu that does not fit a u16", () => {
    expect(() =>
      buildFountainPacket({
        msgId: 1,
        type: "symbol",
        transferLength: 4000,
        mtu: 70_000,
        payload: new Uint8Array(1316),
      }),
    ).toThrow(/mtu/);
  });
});

describe("parser rejection", () => {
  it("rejects a non-Uint8Array", () => {
    expect(parseFountainPacket("SD" as unknown as Uint8Array)).toBeNull();
  });

  it("rejects a truncated packet whose payload overruns the buffer", () => {
    const full = buildFountainPacket({
      msgId: 7,
      type: "symbol",
      transferLength: 4000,
      mtu: FOUNTAIN_MTU,
      payload: new Uint8Array(1316),
    });
    // Claim the full payload length but hand over a short buffer.
    expect(parseFountainPacket(full.slice(0, full.length - 100))).toBeNull();
  });
});

describe("sender-side range checks", () => {
  it("refuses a non-string text body", async () => {
    await expect(FountainMessage.fromText(42 as unknown as string)).rejects.toThrow(TypeError);
  });

  it("refuses text above the message ceiling", async () => {
    const huge = "x".repeat(4 * 1024 * 1024 + 1);
    await expect(FountainMessage.fromText(huge)).rejects.toThrow(/max/);
  });

  it("refuses a non-Uint8Array body", async () => {
    await expect(
      FountainMessage.fromBytes("file", "nope" as unknown as Uint8Array, {
        name: "x",
        mime: "text/plain",
      }),
    ).rejects.toThrow(TypeError);
  });

  it("refuses a body above the message ceiling", async () => {
    await expect(
      FountainMessage.fromBytes("file", new Uint8Array(4 * 1024 * 1024 + 1), {
        name: "x",
        mime: "text/plain",
      }),
    ).rejects.toThrow(/max/);
  });
});

describe("assembler state transitions", () => {
  it("rejects a symbol whose transferLength is out of range", () => {
    for (const transferLength of [0, 4 * 1024 * 1024 + 1]) {
      const packet = buildFountainPacket({
        msgId: 31,
        type: "symbol",
        transferLength,
        mtu: FOUNTAIN_MTU,
        payload: new Uint8Array(1316),
      });
      expect(new FountainAssembler().ingest(packet)?.kind).toBe("error");
    }
  });

  it("evicts the oldest completed entry once the cache is full", async () => {
    // Completing many messages must not grow the completed cache forever; each
    // completion here is an inline text message (no wasm involved).
    const assembler = new FountainAssembler();
    for (let i = 1; i <= 1100; i++) {
      const message = await FountainMessage.fromText(`m${i}`, { msgId: i });
      expect(assembler.ingest(message.schedule()[0]!)?.kind).toBe("complete");
    }
    // The earliest ids must have been evicted: replaying one is no longer a
    // duplicate, it is treated as a fresh message.
    const replay = await FountainMessage.fromText("m1", { msgId: 1 });
    const event = assembler.ingest(replay.schedule()[0]!);
    expect(event?.kind).toBe("complete");
  });

  it("reports an error when a manifest arrives without usable state", async () => {
    const message = await FountainMessage.fromBytes("file", new Uint8Array(4000), {
      name: "z.bin",
      mime: "application/octet-stream",
    });
    const raw = message.schedule()[0]!;
    const parsed = parseFountainPacket(raw)!;
    // Corrupt the transferLength in the header while keeping the body intact so
    // stateFor refuses: the two must agree.
    const body = JSON.parse(new TextDecoder().decode(parsed.payload)) as Record<string, unknown>;
    const forged = buildFountainPacket({
      msgId: parsed.msgId,
      type: "manifest",
      transferLength: 0,
      mtu: parsed.mtu,
      payload: new TextEncoder().encode(JSON.stringify(body)),
    });
    expect(new FountainAssembler().ingest(forged)?.kind).toBe("error");
  });
});
