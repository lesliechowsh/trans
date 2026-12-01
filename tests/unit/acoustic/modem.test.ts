import type { GGWaveModule, GGWaveParameters, GGWaveProtocolIdMap } from "@vpalmisano/ggwave";
import { describe, expect, it, vi } from "vitest";
import {
  ACK_FRAME_BYTES,
  MIN_RX_CHUNK_SAMPLES,
  SHORT_FRAME_BYTES,
  STD_FRAME_BYTES,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  computeAcousticAckTag,
  encodeSingleAcousticFrame,
  type DecodedAcousticFrame,
} from "../../../src/core/acoustic";

function createMockGGWave(options: {
  initReturns?: number[];
  decodeSequence?: Uint8Array[];
} = {}): {
  mod: GGWaveModule;
  calls: string[];
  freed: number[];
} {
  const calls: string[] = [];
  const freed: number[] = [];
  let nextId = 0;
  let initIdx = 0;
  let decodeIdx = 0;

  const protocolKeys = [
    "GGWAVE_PROTOCOL_AUDIBLE_NORMAL",
    "GGWAVE_PROTOCOL_AUDIBLE_FAST",
    "GGWAVE_PROTOCOL_AUDIBLE_FASTEST",
    "GGWAVE_PROTOCOL_ULTRASOUND_NORMAL",
    "GGWAVE_PROTOCOL_ULTRASOUND_FAST",
    "GGWAVE_PROTOCOL_ULTRASOUND_FASTEST",
    "GGWAVE_PROTOCOL_DT_NORMAL",
    "GGWAVE_PROTOCOL_DT_FAST",
    "GGWAVE_PROTOCOL_DT_FASTEST",
    "GGWAVE_PROTOCOL_MT_NORMAL",
    "GGWAVE_PROTOCOL_MT_FAST",
    "GGWAVE_PROTOCOL_MT_FASTEST",
    "GGWAVE_PROTOCOL_CUSTOM_0",
    "GGWAVE_PROTOCOL_CUSTOM_1",
    "GGWAVE_PROTOCOL_CUSTOM_2",
    "GGWAVE_PROTOCOL_CUSTOM_3",
    "GGWAVE_PROTOCOL_CUSTOM_4",
    "GGWAVE_PROTOCOL_CUSTOM_5",
    "GGWAVE_PROTOCOL_CUSTOM_6",
    "GGWAVE_PROTOCOL_CUSTOM_7",
    "GGWAVE_PROTOCOL_CUSTOM_8",
    "GGWAVE_PROTOCOL_CUSTOM_9",
  ] as const;

  const protocolId = Object.fromEntries(
    protocolKeys.map((k, idx) => [k, { value: idx }]),
  ) as GGWaveProtocolIdMap;

  const sampleFormat = {
    GGWAVE_SAMPLE_FORMAT_UNDEFINED: { value: 0 },
    GGWAVE_SAMPLE_FORMAT_U8: { value: 1 },
    GGWAVE_SAMPLE_FORMAT_I8: { value: 2 },
    GGWAVE_SAMPLE_FORMAT_U16: { value: 3 },
    GGWAVE_SAMPLE_FORMAT_I16: { value: 4 },
    GGWAVE_SAMPLE_FORMAT_F32: { value: 5 },
  };

  const mod: GGWaveModule = {
    ProtocolId: protocolId,
    SampleFormat: sampleFormat,
    GGWAVE_OPERATING_MODE_RX: 2,
    GGWAVE_OPERATING_MODE_TX: 4,
    GGWAVE_OPERATING_MODE_RX_AND_TX: 6,
    GGWAVE_OPERATING_MODE_TX_ONLY_TONES: 8,
    GGWAVE_OPERATING_MODE_USE_DSS: 16,
    getDefaultParameters(): GGWaveParameters {
      return {
        payloadLength: -1,
        sampleRateInp: 48_000,
        sampleRateOut: 48_000,
        sampleRate: 48_000,
        samplesPerFrame: 1024,
        soundMarkerThreshold: 3,
        sampleFormatInp: sampleFormat.GGWAVE_SAMPLE_FORMAT_F32,
        sampleFormatOut: sampleFormat.GGWAVE_SAMPLE_FORMAT_F32,
        operatingMode: 6,
      };
    },
    init(params) {
      calls.push(`init:${params.payloadLength}:mode=${params.operatingMode}`);
      if (options.initReturns && initIdx < options.initReturns.length) {
        return options.initReturns[initIdx++]!;
      }
      return nextId++;
    },
    free(id) {
      freed.push(id);
      calls.push(`free:${id}`);
    },
    encode(_id, _data, _pid, _vol) {
      calls.push("encode");
      const pcm = new Float32Array(4096);
      for (let i = 0; i < pcm.length; i++) {
        pcm[i] = 0.15 * Math.sin((2 * Math.PI * 19_200 * i) / 48_000);
      }
      return new Uint8Array(pcm.buffer);
    },
    decode(_id, _wf) {
      if (options.decodeSequence && decodeIdx < options.decodeSequence.length) {
        return options.decodeSequence[decodeIdx++]!;
      }
      return new Uint8Array(0);
    },
    disableLog() {},
    enableLog() {},
    rxToggleProtocol(_pid, state) {
      if (state === 1) calls.push("rxToggle:1");
    },
    txToggleProtocol(_pid, state) {
      if (state === 1) calls.push("txToggle:1");
    },
    rxProtocolSetFreqStart(_pid, bin) {
      calls.push(`rxFreq:${bin}`);
    },
    txProtocolSetFreqStart(_pid, bin) {
      calls.push(`txFreq:${bin}`);
    },
    rxDurationFrames() {
      return 0;
    },
  };

  return { mod, calls, freed };
}

describe("acoustic/modem", () => {
  it("validates sample rate bounds and raw frame length bounds", async () => {
    const { mod } = createMockGGWave();
    await expect(UltrasonicTransmitter.create({ sampleRate: 32_000, ggwave: mod })).rejects.toThrow(
      RangeError,
    );
    await expect(
      UltrasonicTransmitter.create({ sampleRate: 192_000, ggwave: mod }),
    ).rejects.toThrow(RangeError);
    await expect(
      UltrasonicReceiver.create({ sampleRate: Number.NaN, ggwave: mod }),
    ).rejects.toThrow(RangeError);

    const tx = await UltrasonicTransmitter.create({ ggwave: mod });
    expect(() => tx.encodeRawFrame(new Uint8Array(0))).toThrow(RangeError);
    expect(() => tx.encodeRawFrame(new Uint8Array(STD_FRAME_BYTES + 1))).toThrow(RangeError);
    expect(() => tx.encodeRawFrame(new Uint8Array(STD_FRAME_BYTES * 3))).toThrow(RangeError);
  });

  it("configures protocol freqStart BEFORE init, enables USE_DSS, and always frees TX instance", async () => {
    const { mod, calls, freed } = createMockGGWave();
    const tx = await UltrasonicTransmitter.create({ ggwave: mod, profile: "ultra-silent" });
    const burst = tx.encodeBurst({ kind: "single", payload: new Uint8Array([1, 2, 3]) }, 2, 0.25);
    expect(burst.length).toBeGreaterThan(4096 * 2);

    const freqIdx = calls.indexOf("txFreq:396");
    const initIdx = calls.findIndex((c) => c.startsWith("init:32:mode="));
    expect(freqIdx).toBeGreaterThanOrEqual(0);
    expect(initIdx).toBeGreaterThan(freqIdx);
    // operatingMode = TX(4) | USE_DSS(16) = 20
    expect(calls[initIdx]).toBe("init:32:mode=20");
    expect(freed).toEqual([0]);

    // repeats = 1 returns single frame directly
    const single = tx.encodeBurst({ kind: "single", payload: new Uint8Array([4, 5]) }, 1);
    expect(single.length).toBe(4096);
  });

  it("throws cleanly if ggwave instance pool is exhausted on TX or RX and frees partial RX slots", async () => {
    const txMock = createMockGGWave({ initReturns: [-1] });
    const tx = await UltrasonicTransmitter.create({ ggwave: txMock.mod });
    expect(() => tx.encodeFrame({ kind: "single", payload: new Uint8Array([1]) })).toThrow(
      /实例槽位已满/,
    );

    const rxMock = createMockGGWave({ initReturns: [0, -1] });
    await expect(UltrasonicReceiver.create({ ggwave: rxMock.mod })).rejects.toThrow(/初始化失败/);
    // Partially allocated slot 0 must be freed cleanly on init failure
    expect(rxMock.freed).toEqual([0]);
  });

  it("caps default RX slots to 3 (preserving slot #4 for TX), buffers chunks, deduplicates & ignores invalid frames", async () => {
    const frameA = encodeSingleAcousticFrame(new Uint8Array([0x41, 0x42, 0x43]), 1);
    const frameB = encodeSingleAcousticFrame(new Uint8Array([0x41, 0x42, 0x44]), 1);
    const frameLong = encodeSingleAcousticFrame(new Uint8Array(30).fill(0x55), 2);
    const corrupt = new Uint8Array(SHORT_FRAME_BYTES).fill(0xaa);

    // 1 slot so decodeSequence maps 1:1 per 4096-sample chunk:
    // chunk 0 -> frameA (emitted)
    // chunk 1 -> frameA within 0.5s dedup window (suppressed!)
    // chunk 2 -> frameB same length, different byte (emitted!)
    // chunk 3 -> frameLong different length (emitted!)
    // chunk 4..9 -> empty (advances clock past 0.5s = 24000 samples)
    // chunk 10 -> corrupt (rejected by CRC)
    // chunk 11 -> frameLong again after >0.5s (emitted again!)
    const seq: Uint8Array[] = [
      frameA,
      frameA,
      frameB,
      frameLong,
      new Uint8Array(0),
      new Uint8Array(0),
      new Uint8Array(0),
      new Uint8Array(0),
      new Uint8Array(0),
      new Uint8Array(0),
      corrupt,
      frameLong,
    ];
    const { mod, freed } = createMockGGWave({ decodeSequence: seq });
    const onFrame = vi.fn();
    const rx = await UltrasonicReceiver.create({
      ggwave: mod,
      profiles: ["ultra-silent"],
      frameSizes: [SHORT_FRAME_BYTES],
      onFrame,
    });
    expect(rx.activeSlotCount).toBe(1);

    // Empty feed returns nothing
    expect(rx.feed(new Float32Array(0))).toEqual([]);

    // Feed sub-chunk pieces that assemble into 12 chunks of 4096 samples
    const total = new Float32Array(MIN_RX_CHUNK_SAMPLES * 12);
    const decoded: DecodedAcousticFrame[] = [];
    for (let off = 0; off < total.length; off += 1024) {
      decoded.push(...rx.feed(total.subarray(off, off + 1024)));
    }
    expect(decoded.length).toBe(4);
    expect(onFrame).toHaveBeenCalledTimes(4);
    const first = decoded[0];
    const second = decoded[1];
    expect(first?.kind).toBe("single");
    expect(second?.kind).toBe("single");
    if (first?.kind === "single") expect(first.payload).toEqual(new Uint8Array([0x41, 0x42, 0x43]));
    if (second?.kind === "single") expect(second.payload).toEqual(new Uint8Array([0x41, 0x42, 0x44]));
    expect(decoded[2]?.frameBytes).toBe(STD_FRAME_BYTES);
    expect(decoded[3]?.frameBytes).toBe(STD_FRAME_BYTES);

    // Flush and dispose are safe & idempotent
    expect(rx.flush()).toEqual([]);
    rx.dispose();
    rx.dispose();
    expect(freed).toEqual([0]);
    expect(rx.feed(new Float32Array(4096))).toEqual([]);
    expect(rx.flush()).toEqual([]);
  });

  it("allocates <= 3 slots by default with 64 B primary, 32 B primary, and 64 B high-silent", async () => {
    const allMock = createMockGGWave();
    const rxAll = await UltrasonicReceiver.create({ ggwave: allMock.mod });
    expect(rxAll.activeSlotCount).toBe(3);
    const initCalls = allMock.calls.filter((c) => c.startsWith("init:"));
    expect(initCalls).toEqual([
      `init:${STD_FRAME_BYTES}:mode=18`,
      `init:${SHORT_FRAME_BYTES}:mode=18`,
      `init:${STD_FRAME_BYTES}:mode=18`,
    ]);
    rxAll.dispose();
    expect(allMock.freed.length).toBe(3);

    const highMock = createMockGGWave();
    const rxHigh = await UltrasonicReceiver.create({
      ggwave: highMock.mod,
      profiles: ["high-silent"],
      frameSizes: [STD_FRAME_BYTES, SHORT_FRAME_BYTES],
    });
    expect(rxHigh.activeSlotCount).toBe(2);
    rxHigh.dispose();
  });

  it("decodes a 2×64 B high-silent (19.2 kHz) multi-part frame on the default multi-profile receiver", async () => {
    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000, profile: "high-silent" });
    const rx = await UltrasonicReceiver.create({ sampleRate: 48_000 });
    try {
      const payload = new Uint8Array(64).map((_, i) => (i * 11 + 3) & 0xff);
      const pcm = tx.encodeFrame({ kind: "single", payload, flags: 2 });
      const out = [...rx.feed(new Float32Array(2048)), ...rx.feed(pcm), ...rx.flush()];
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out[0]).toEqual({
        kind: "single",
        frameBytes: STD_FRAME_BYTES,
        flags: 2,
        payload,
      });
    } finally {
      rx.dispose();
    }
  });

  it("round-trips real @vpalmisano/ggwave frames at both 48 kHz and 44.1 kHz", async () => {
    for (const sr of [48_000, 44_100]) {
      const tx = await UltrasonicTransmitter.create({ sampleRate: sr, profile: "ultra-silent" });
      const rx = await UltrasonicReceiver.create({
        sampleRate: sr,
        profiles: ["ultra-silent"],
        frameSizes: [SHORT_FRAME_BYTES],
        rxFilter: sr === 48_000,
      });
      try {
        const payload = new Uint8Array([0x00, 0x53, 0x7f, 0x80, 0xfe, 0xff, 0x42]);
        const pcm = tx.encodeFrame({ kind: "single", payload, flags: 3 });
        const out = [...rx.feed(new Float32Array(2048)), ...rx.feed(pcm), ...rx.flush()];
        expect(out.length).toBeGreaterThanOrEqual(1);
        expect(out[0]).toEqual({
          kind: "single",
          frameBytes: SHORT_FRAME_BYTES,
          flags: 3,
          payload,
        });
      } finally {
        rx.dispose();
      }
    }
  });

  it("allocates a single lightweight slot for 4-byte silent ACK listening and round-trips real ggwave ACKs", async () => {
    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000, profile: "ultra-silent" });
    const rx = await UltrasonicReceiver.create({
      sampleRate: 48_000,
      profiles: ["ultra-silent"],
      frameSizes: [ACK_FRAME_BYTES],
    });
    try {
      expect(rx.activeSlotCount).toBe(1);
      const ackTag = computeAcousticAckTag(new TextEncoder().encode("https://sonicdrop.app/ack"));
      const pcm = tx.encodeFrame({ kind: "ack", ackTag });
      // 4 B + 4 B ECC = 8 B -> 2 * 8 * 3 * 1024 / 48000 = 1.024 s
      expect(pcm.length / 48_000).toBeCloseTo(1.024, 2);

      const out = [...rx.feed(new Float32Array(2048)), ...rx.feed(pcm), ...rx.flush()];
      expect(out).toContainEqual({
        kind: "ack",
        frameBytes: ACK_FRAME_BYTES,
        ackTag,
      });
    } finally {
      rx.dispose();
    }
  });
});
