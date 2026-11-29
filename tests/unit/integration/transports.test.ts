import { describe, expect, it } from "vitest";
import { OutgoingMessage, IncomingAssembler, type IncomingMessage } from "../../../src/core/protocol";
import { encodeFrame, PacketReceiver } from "../../../src/core/modem";
import { encodePacketToQrText, decodeQrTextToPacket } from "../../../src/core/optical";
import { impair, inBandPower, makePrng, gaussian } from "../../../src/core/channel";

function concatFrames(frames: Float32Array[]): Float32Array {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}

/** Feed PCM in awkward chunk sizes to exercise the streaming receiver. */
function decodeAll(pcm: Float32Array, chunkSizes = [1, 7, 511, 1024, 4096, 333]) {
  const packets: Uint8Array[] = [];
  const receiver = new PacketReceiver({ onPacket: (p) => packets.push(p) });
  let at = 0;
  let i = 0;
  while (at < pcm.length) {
    const size = Math.min(chunkSizes[i % chunkSizes.length]!, pcm.length - at);
    receiver.push(pcm.subarray(at, at + size));
    at += size;
    i++;
  }
  return packets;
}

async function transmitOverSound(data: Uint8Array, kind: "file" | "image", snrDb: number) {
  const msg = await OutgoingMessage.fromBytes(kind, data, {
    name: "payload.bin",
    mime: "application/octet-stream",
  });
  const schedule = msg.schedule({ repeatManifestEvery: 24 });
  const frames = schedule.map((packet) => encodeFrame(packet));
  const clean = concatFrames(frames);
  const pcm = impair(clean, {
    snrDb,
    resampleRatio: 1 + 100e-6,
    gain: 0.85,
    bandpass: [15_000, 20_000],
    seed: 1234,
  });
  const packets = decodeAll(pcm);
  return { msg, packets, durationSec: pcm.length / 48000 };
}

describe("end-to-end transports (real modem + real protocol)", () => {
  it("transfers a 6 KiB file over a noisy, drifting sound channel", async () => {
    const data = new Uint8Array(6 * 1024);
    const prng = makePrng(7);
    for (let i = 0; i < data.length; i++) data[i] = Math.floor(prng() * 256);

    const { msg, packets, durationSec } = await transmitOverSound(data, "file", 15);
    expect(packets.length).toBeGreaterThanOrEqual(msg.packets().length);

    const assembler = new IncomingAssembler();
    let complete: IncomingMessage | null = null;
    for (const p of packets) {
      const ev = assembler.ingest(p);
      if (ev?.kind === "complete") complete = ev.message;
    }

    expect(complete).not.toBeNull();
    expect(complete!.manifest.kind).toBe("file");
    expect(complete!.manifest.size).toBe(data.length);
    expect(Array.from(complete!.data)).toEqual(Array.from(data));
    expect(durationSec).toBeLessThan(60);
  });

  it("transfers a Chinese clipboard message over sound", async () => {
    const text = "声传测试：剪贴板内容 🎧🔊 这是通过声音传输的一段中文。".repeat(3);
    const msg = await OutgoingMessage.fromText(text, { name: "clipboard.txt" });
    const pcm = concatFrames(msg.schedule().map((p) => encodeFrame(p)));

    const assembler = new IncomingAssembler();
    let got: IncomingMessage | null = null;
    for (const p of decodeAll(pcm)) {
      const ev = assembler.ingest(p);
      if (ev?.kind === "complete") got = ev.message;
    }
    expect(got).not.toBeNull();
    expect(new TextDecoder().decode(got!.data)).toBe(text);
  });

  it("transfers the same packets over the optical text carrier", async () => {
    const text = "光码传输：clipboard / 文件 / 图片";
    const msg = await OutgoingMessage.fromText(text);
    const assembler = new IncomingAssembler();
    let got: IncomingMessage | null = null;

    for (const packet of msg.schedule({ repeatManifestEvery: 1 })) {
      const qrText = encodePacketToQrText(packet);
      expect(qrText.startsWith("SD1.")).toBe(true);
      expect(qrText.length).toBeLessThan(2953); // fits QR v40-L
      const decoded = decodeQrTextToPacket(qrText);
      expect(decoded).not.toBeNull();
      const ev = assembler.ingest(decoded!);
      if (ev?.kind === "complete") got = ev.message;
    }
    expect(got).not.toBeNull();
    expect(new TextDecoder().decode(got!.data)).toBe(text);
  });

  it("never reports a message from pure noise (negative control)", async () => {
    const prng = makePrng(99);
    const noise = new Float32Array(48000 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = gaussian(prng) * 0.05;

    const packets = decodeAll(noise);
    expect(packets.length).toBe(0);
    expect(inBandPower(noise)).toBeGreaterThan(0);
  });

  it("survives a low-SNR channel at a rate consistent with the PHY waterfall", async () => {
    const data = new Uint8Array(1024);
    const prng = makePrng(42);
    for (let i = 0; i < data.length; i++) data[i] = Math.floor(prng() * 256);

    let successes = 0;
    const seeds = 20;
    for (let seed = 1; seed <= seeds; seed++) {
      const msg = await OutgoingMessage.fromBytes("file", data, {
        name: "small.bin",
        mime: "application/octet-stream",
        msgId: seed,
        createdAt: 0,
      });
      const pcm = impair(concatFrames(msg.packets().map((p) => encodeFrame(p))), {
        snrDb: 8,
        seed,
      });
      const assembler = new IncomingAssembler();
      let done = false;
      for (const p of decodeAll(pcm)) {
        if (assembler.ingest(p)?.kind === "complete") done = true;
      }
      if (done) successes++;
    }
    // Two packets per message; modem tests measure 100% single-frame success at
    // 8 dB, so a 70% message-success floor is deterministic yet honest (see
    // docs/CONTRACTS.md). It guards against a sync/RS regression, not noise luck.
    expect(successes).toBeGreaterThanOrEqual(14);
  }, 120_000);
});
