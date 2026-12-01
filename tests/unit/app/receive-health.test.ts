import { describe, expect, it } from "vitest";
import { deriveReceiveHealth, receiveHealthLabel, type ReceiveHealthInput } from "../../../src/app/receive-health";

const NOW = 1_700_000_000_000;

function input(overrides: Partial<ReceiveHealthInput> = {}): ReceiveHealthInput {
  return {
    listening: true,
    starting: false,
    error: null,
    hidden: false,
    level: 0.1,
    lastAudioAt: NOW - 200,
    lastLoudAt: NOW - 200,
    lastFrameAt: NOW - 200,
    lastPacketAt: NOW - 200,
    framesSeen: 3,
    framesDecoded: 3,
    ...overrides,
  };
}

describe("deriveReceiveHealth", () => {
  it("reports off / starting / error / background first", () => {
    expect(deriveReceiveHealth(input({ listening: false }), NOW).state).toBe("off");
    expect(deriveReceiveHealth(input({ listening: false, starting: true }), NOW).state).toBe(
      "starting",
    );
    expect(deriveReceiveHealth(input({ error: "no mic" }), NOW).state).toBe("error");
    expect(deriveReceiveHealth(input({ hidden: true }), NOW).state).toBe("background");
  });

  it("distinguishes no audio blocks from a quiet room", () => {
    expect(deriveReceiveHealth(input({ lastAudioAt: 0 }), NOW).state).toBe("no-audio");
    expect(deriveReceiveHealth(input({ lastAudioAt: NOW - 2600 }), NOW).state).toBe("no-audio");
    const quiet = deriveReceiveHealth(
      input({
        level: 0,
        lastLoudAt: NOW - 6000,
        lastFrameAt: 0,
        lastPacketAt: 0,
        framesSeen: 0,
        framesDecoded: 0,
      }),
      NOW,
    );
    expect(quiet.state).toBe("silent");
    expect(receiveHealthLabel(quiet)).toContain("环境较安静");
  });

  it("reports receiving only for a recent decoded packet", () => {
    expect(deriveReceiveHealth(input({ lastPacketAt: NOW - 1000 }), NOW).state).toBe("receiving");
    expect(deriveReceiveHealth(input({ lastPacketAt: NOW - 5000 }), NOW).state).not.toBe(
      "receiving",
    );
  });

  it("reports chirp-without-decode and sound-without-frame", () => {
    expect(
      deriveReceiveHealth(
        input({ framesSeen: 4, framesDecoded: 0, lastFrameAt: NOW - 1000, lastPacketAt: 0 }),
        NOW,
      ).state,
    ).toBe("decode-failing");
    expect(
      deriveReceiveHealth(
        input({
          framesSeen: 0,
          framesDecoded: 0,
          lastFrameAt: NOW - 7000,
          lastPacketAt: 0,
          level: 0.5,
        }),
        NOW,
      ).state,
    ).toBe("signal-no-frame");
  });

  it("falls back to listening when the graph is alive but nothing is arriving", () => {
    expect(
      deriveReceiveHealth(
        input({ framesSeen: 0, framesDecoded: 0, lastFrameAt: 0, lastPacketAt: 0, level: 0.01, lastLoudAt: NOW - 500 }),
        NOW,
      ).state,
    ).toBe("listening");
  });

  it("exposes ages for the UI", () => {
    const health = deriveReceiveHealth(
      input({
        lastAudioAt: NOW - 100,
        lastFrameAt: NOW - 3000,
        lastPacketAt: NOW - 5000,
      }),
      NOW,
    );
    expect(health.lastAudioAgeMs).toBe(100);
    expect(health.lastFrameAgeMs).toBe(3000);
    expect(health.lastPacketAgeMs).toBe(5000);
  });
});
