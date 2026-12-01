import { useEffect, useRef } from "react";
import type { UltrasonicSpectrumSnapshot } from "../types";

export function UltrasonicSpectrum({
  snapshot,
  active,
}: {
  snapshot: UltrasonicSpectrumSnapshot | null;
  active: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    // Subtle frequency guide grid (18, 19, 20, 21, 22 kHz)
    ctx.strokeStyle = "rgba(143, 176, 204, 0.12)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const x = Math.round((width * i) / 4) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 6);
      ctx.lineTo(x, height - 18);
      ctx.stroke();
    }

    // Labels along the bottom
    ctx.fillStyle = "rgba(143, 176, 204, 0.65)";
    ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    const labels = ["18k", "19k", "20k", "21k", "22k"];
    labels.forEach((label, idx) => {
      const x = idx === 0 ? 4 : idx === labels.length - 1 ? width - 26 : (width * idx) / 4 - 10;
      ctx.fillText(label, x, height - 4);
    });

    const plotBottom = height - 20;
    const plotHeight = plotBottom - 8;

    if (!active || !snapshot || snapshot.binsDb.length === 0) {
      // Idle flat baseline
      ctx.strokeStyle = "rgba(62, 233, 214, 0.2)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(4, plotBottom - 2);
      ctx.lineTo(width - 4, plotBottom - 2);
      ctx.stroke();
      return;
    }

    const bins = snapshot.binsDb;
    const barCount = Math.min(64, bins.length);
    const step = bins.length / barCount;
    const barGap = 2;
    const barWidth = Math.max(2, (width - 8 - barGap * (barCount - 1)) / barCount);

    const gradient = ctx.createLinearGradient(0, 8, 0, plotBottom);
    gradient.addColorStop(0, "#8bf8ec");
    gradient.addColorStop(0.55, "#3ee9d6");
    gradient.addColorStop(1, "#5aa9ff");
    ctx.fillStyle = gradient;

    for (let i = 0; i < barCount; i++) {
      const start = Math.floor(i * step);
      const end = Math.max(start + 1, Math.floor((i + 1) * step));
      let peak = -140;
      for (let b = start; b < end && b < bins.length; b++) {
        if (bins[b]! > peak) peak = bins[b]!;
      }
      // Map [-120 dBFS, -25 dBFS] -> [0.04, 1.0]
      const normalized = Math.max(0.04, Math.min(1, (peak + 120) / 95));
      const barH = normalized * plotHeight;
      const x = 4 + i * (barWidth + barGap);
      const y = plotBottom - barH;
      ctx.fillRect(x, y, barWidth, barH);
    }

    // Highlight noise-floor line
    const floorNorm = Math.max(0, Math.min(1, (snapshot.noiseFloorDb + 120) / 95));
    const floorY = plotBottom - floorNorm * plotHeight;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(4, floorY);
    ctx.lineTo(width - 4, floorY);
    ctx.stroke();
    ctx.setLineDash([]);
  }, [snapshot, active]);

  return (
    <div className="rounded-2xl border border-white/8 bg-[#050e1a]/70 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular text-muted">
        <span className="font-medium text-ink/85">18–22 kHz 超声波实时频谱</span>
        <div className="flex flex-wrap items-center gap-3">
          <span>
            峰值{" "}
            <strong className="text-sonic-soft">
              {active && snapshot && snapshot.peakFreqHz > 0
                ? `${(snapshot.peakFreqHz / 1000).toFixed(2)} kHz`
                : "—"}
            </strong>
          </span>
          <span>
            SNR{" "}
            <strong className="text-ink">
              {active && snapshot ? `${snapshot.snrDb.toFixed(1)} dB` : "—"}
            </strong>
          </span>
          <span>
            底噪{" "}
            <strong className="text-muted">
              {active && snapshot ? `${Math.round(snapshot.noiseFloorDb)} dBFS` : "—"}
            </strong>
          </span>
        </div>
      </div>

      <canvas
        ref={canvasRef}
        width={480}
        height={112}
        data-testid="ultrasonic-spectrum"
        aria-label="18 至 22 kHz 超声波实时频谱图"
        className="block h-28 w-full rounded-xl bg-[#040a14]"
      />
    </div>
  );
}
