import { describe, expect, it } from "vitest";
import {
  ACK_FRAME_BYTES,
  ALL_ACOUSTIC_PROFILE_IDS,
  AcousticChunkAssembler,
  DEFAULT_LINEAR_CEILING,
  SHORT_FRAME_BYTES,
  STD_FRAME_BYTES,
  UltrasonicReceiver,
  UltrasonicTransmitter,
  computeAcousticAckTag,
  encodeAcousticChunks,
  measureAudibleLeakageDb,
  measureBoundaryDiscontinuity,
} from "../../../src/core/acoustic";
import { gaussian, impair, makePrng } from "../../../src/core/channel";

/**
 * Hard CI Inaudibility & Acoustic Channel Gate.
 *
 * Every silent profile MUST prove:
 * 1. Digital out-of-band spectral energy below 17.5 kHz is <= -70 dBc relative to
 *    ultrasonic in-band energy (eliminating the -26 dB broadband splatter of legacy OFDM).
 * 2. Linear peak ceiling <= 0.35 (preventing micro-speaker nonlinear IMD difference tones).
 * 3. Smooth Hann onset/offset edges (zero boundary clicks).
 * 4. Full encode -> impaired acoustic channel (AWGN + gain + clock drift) -> decode round-trip.
 */
describe("acoustic/inaudibility CI gate", () => {
  it("enforces <= -70 dBc audible leakage, linear ceiling, and click-free edges across all 4 silent profiles", async () => {
    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000 });
    const payload = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0xff, 0x80, 0x21]);

    for (const profileId of ALL_ACOUSTIC_PROFILE_IDS) {
      const pcm = tx.encodeFrame({ kind: "single", payload, flags: 1 }, { profile: profileId });

      // 1. Strict linear peak ceiling (prevents speaker/amp IMD)
      let peak = 0;
      for (let i = 0; i < pcm.length; i++) {
        const a = Math.abs(pcm[i]!);
        if (a > peak) peak = a;
      }
      expect(peak, `${profileId} peak amplitude`).toBeGreaterThan(0.05);
      expect(peak, `${profileId} linear ceiling`).toBeLessThanOrEqual(DEFAULT_LINEAR_CEILING + 1e-4);

      // 2. Hard spectral leakage gate: energy < 17.5 kHz <= -70 dBc
      const leakage = measureAudibleLeakageDb(pcm, 48_000, 17_500, 18_000, 21_000);
      expect(leakage.leakageDbc, `${profileId} leakage <17.5kHz`).toBeLessThanOrEqual(-70);

      // 3. Smooth onset/offset boundaries (no click transients)
      const boundary = measureBoundaryDiscontinuity(pcm, 48_000);
      expect(boundary.onsetJump, `${profileId} onsetJump`).toBeLessThan(1e-3);
      expect(boundary.offsetJump, `${profileId} offsetJump`).toBeLessThan(1e-3);
      expect(boundary.edgeEnvelopeRatio, `${profileId} edgeEnvelopeRatio`).toBeLessThan(0.05);
    }
  });

  it("round-trips all 4 silent profiles through simulated AWGN + gain + clock-drift acoustic channel", async () => {
    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000 });
    const shortPayload = new Uint8Array(18).map((_, i) => (i * 17 + 5) & 0xff);
    shortPayload[0] = 0x00;
    shortPayload[1] = 0xff;

    for (const profileId of ALL_ACOUSTIC_PROFILE_IDS) {
      const rx = await UltrasonicReceiver.create({
        sampleRate: 48_000,
        profiles: [profileId],
        frameSizes: [SHORT_FRAME_BYTES],
      });
      try {
        const clean = tx.encodeFrame({ kind: "single", payload: shortPayload, flags: 7 }, { profile: profileId });
        const impaired = impair(clean, {
          snrDb: 20,
          gain: 0.6,
          resampleRatio: 1 + 80e-6, // 80 ppm realistic phone/laptop crystal drift
          band: [18_000, 20_500],
          seed: 42,
        });
        const decoded = [...rx.feed(new Float32Array(2048)), ...rx.feed(impaired), ...rx.flush()];
        expect(decoded.length, `${profileId} decoded count`).toBeGreaterThanOrEqual(1);
        expect(decoded[0]).toEqual({
          kind: "single",
          frameBytes: SHORT_FRAME_BYTES,
          flags: 7,
          payload: shortPayload,
        });
      } finally {
        rx.dispose();
      }
    }
  });

  it("auto-decodes default multi-profile receiver on 2×64 B RaptorQ fountain droplets (88 B mtu=64 packet) over impaired channel", async () => {
    const tx = await UltrasonicTransmitter.create({ sampleRate: 48_000, profile: "fast-silent" });
    const rx = await UltrasonicReceiver.create({ sampleRate: 48_000 });
    try {
      const fountainPacket = new Uint8Array(88).map((_, i) => (i * 23 + 9) & 0xff);
      const clean = tx.encodeFrame({ kind: "fountain", payload: fountainPacket });
      const leakage = measureAudibleLeakageDb(clean, 48_000, 17_500, 18_000, 21_000);
      expect(leakage.leakageDbc).toBeLessThanOrEqual(-70);

      const impaired = impair(clean, {
        snrDb: 22,
        gain: 0.55,
        band: [18_000, 20_500],
        seed: 99,
      });
      const decoded = [...rx.feed(new Float32Array(2048)), ...rx.feed(impaired), ...rx.flush()];
      expect(decoded.length).toBeGreaterThanOrEqual(1);
      expect(decoded[0]).toEqual({
        kind: "fountain",
        frameBytes: STD_FRAME_BYTES,
        payload: fountainPacket,
      });
    } finally {
      rx.dispose();
    }
  });

  it("decodes weak compact-text & XOR-protected multi-chunk bursts under heavy computer fan noise (+30 dB low-freq + hiss)", async () => {
    const sr = 48_000;
    const tx = await UltrasonicTransmitter.create({ sampleRate: sr, profile: "ultra-silent" });
    const rx = await UltrasonicReceiver.create({
      sampleRate: sr,
      profiles: ["ultra-silent"],
      frameSizes: [STD_FRAME_BYTES, SHORT_FRAME_BYTES],
    });
    const prng = makePrng(2026);

    function addComputerFanNoise(clean: Float32Array, signalGain: number): Float32Array {
      const out = new Float32Array(clean.length);
      let hissState = 0;
      for (let i = 0; i < clean.length; i++) {
        // Multi-harmonic laptop fan + AC hum (60..3200 Hz, ~0.22 RMS -> >30 dB louder than 0.006 signal!)
        const fanRumble =
          0.18 * Math.sin((2 * Math.PI * 115 * i) / sr) +
          0.14 * Math.sin((2 * Math.PI * 230 * i) / sr) +
          0.10 * Math.sin((2 * Math.PI * 690 * i) / sr) +
          0.08 * Math.sin((2 * Math.PI * 2_400 * i) / sr);
        // Low-pass filtered airflow hiss (~0..4 kHz)
        hissState = 0.72 * hissState + 0.28 * gaussian(prng) * 0.06;
        // Faint ultrasonic room noise floor
        const ultraFloor = gaussian(prng) * 0.00025;
        out[i] = clean[i]! * signalGain + fanRumble + hissState + ultraFloor;
      }
      return out;
    }

    try {
      // 1. Compact single-frame text fast-path (28 B URL -> single 64 B frame, zero fragmentation)
      const urlBytes = new TextEncoder().encode("https://sonicdrop.app/r/8492");
      const compactClean = tx.encodeFrame({
        kind: "compact-text",
        payload: urlBytes,
        compressed: false,
      });
      const compactLeak = measureAudibleLeakageDb(compactClean, sr, 17_500, 18_000, 21_000);
      expect(compactLeak.leakageDbc).toBeLessThanOrEqual(-70);

      const noisyCompact = addComputerFanNoise(compactClean, 0.03); // weak ~0.006 peak signal!
      const compactDecoded = [
        ...rx.feed(new Float32Array(2048)),
        ...rx.feed(noisyCompact),
        ...rx.flush(),
      ];
      expect(compactDecoded).toContainEqual({
        kind: "compact-text",
        frameBytes: STD_FRAME_BYTES,
        compressed: false,
        payload: urlBytes,
      });

      // 2. Zero-fragmentation multi-chunk + XOR parity (140 B payload, drop chunk #0 -> recovered via XOR!)
      const longPayload = new Uint8Array(140).map((_, i) => (i * 19 + 11) & 0xff);
      const schedule = encodeAcousticChunks(longPayload, 0x4242);
      const droppedSchedule = schedule.slice(1); // drop chunk #0 completely!

      const partsPcm = droppedSchedule.map((frame64) =>
        tx.encodeFrame({ kind: "chunk", payload: frame64 }),
      );
      const gap = 4_800;
      const totalLen = partsPcm.reduce((sum, p) => sum + p.length, 0) + gap * (partsPcm.length - 1);
      const joined = new Float32Array(totalLen);
      let off = 0;
      for (const p of partsPcm) {
        joined.set(p, off);
        off += p.length + gap;
      }

      const noisyStream = addComputerFanNoise(joined, 0.03);
      const rxFrames = [...rx.feed(noisyStream), ...rx.flush()];
      const assembler = new AcousticChunkAssembler();
      let recovered: Uint8Array | null = null;
      for (const f of rxFrames) {
        if (f.kind !== "chunk") continue;
        const ev = assembler.ingest(f.payload);
        if (ev?.kind === "complete") {
          recovered = ev.data;
          break;
        }
      }
      expect(recovered).toEqual(longPayload);

      // 3. 4-byte (1.024 s) silent half-duplex ACK passes <= -70 dBc AND decodes through +30 dB fan noise!
      const ackTag = computeAcousticAckTag(urlBytes);
      const ackClean = tx.encodeFrame({ kind: "ack", ackTag });
      const ackLeak = measureAudibleLeakageDb(ackClean, sr, 17_500, 18_000, 21_000);
      expect(ackLeak.leakageDbc).toBeLessThanOrEqual(-70);
      const ackBoundary = measureBoundaryDiscontinuity(ackClean, sr);
      expect(ackBoundary.onsetJump).toBeLessThan(1e-3);
      expect(ackBoundary.offsetJump).toBeLessThan(1e-3);

      const ackRx = await UltrasonicReceiver.create({
        sampleRate: sr,
        profiles: ["ultra-silent"],
        frameSizes: [ACK_FRAME_BYTES],
      });
      try {
        const noisyAck = addComputerFanNoise(ackClean, 0.03);
        const ackDecoded = [
          ...ackRx.feed(new Float32Array(2048)),
          ...ackRx.feed(noisyAck),
          ...ackRx.flush(),
        ];
        expect(ackDecoded).toContainEqual({
          kind: "ack",
          frameBytes: ACK_FRAME_BYTES,
          ackTag,
        });
      } finally {
        ackRx.dispose();
      }
    } finally {
      rx.dispose();
    }
  });
});
