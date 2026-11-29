/**
 * Audible output check tone.
 *
 * The data band lives at 16–19 kHz (or 12–15 kHz in compat mode), which many
 * speakers reproduce weakly and some people cannot hear. That makes it useless
 * as a "is the sender actually audible?" signal. This tone is deliberately
 * low-frequency (1–1.5 kHz) and short, so it proves the device's output path,
 * volume and mute state before a transfer starts. It never proves the data band
 * itself is audible.
 */

/** Peak amplitude before the player's check-tone gain. */
export const CHECK_TONE_PEAK = 0.35;

interface Note {
  freq: number;
  seconds: number;
  silenceAfter: number;
}

const NOTES: readonly Note[] = [
  { freq: 1000, seconds: 0.18, silenceAfter: 0.06 },
  { freq: 1500, seconds: 0.18, silenceAfter: 0.06 },
  { freq: 1000, seconds: 0.18, silenceAfter: 0 },
];

const FADE_SECONDS = 0.01;

/** Build the preflight tone at the AudioContext's actual sample rate. */
export function buildCheckTone(sampleRate: number): Float32Array {
  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48_000;
  const total = Math.round(
    NOTES.reduce((sum, note) => sum + note.seconds + note.silenceAfter, 0) * rate,
  );
  const out = new Float32Array(total);
  const fade = Math.max(1, Math.round(FADE_SECONDS * rate));
  let at = 0;

  for (const note of NOTES) {
    const length = Math.round(note.seconds * rate);
    for (let i = 0; i < length; i++) {
      const edge = Math.min(i, length - 1 - i);
      // Raised-cosine fade in/out avoids clicks that would themselves be audible.
      const envelope = edge >= fade ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * edge) / fade);
      out[at + i] = CHECK_TONE_PEAK * envelope * Math.sin((2 * Math.PI * note.freq * i) / rate);
    }
    at += length + Math.round(note.silenceAfter * rate);
  }

  return out;
}
