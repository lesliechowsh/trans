import { useMemo } from "react";
import clsx from "clsx";

export function Waveform({
  active,
  level = 0,
  bars = 28,
  className,
}: {
  active: boolean;
  level?: number;
  bars?: number;
  className?: string;
}) {
  const shape = useMemo(
    () =>
      Array.from({ length: bars }, (_, index) => {
        const base = 0.28 + Math.abs(Math.sin((index + 1) * 1.37)) * 0.62;
        const emphasis = level > 0 ? 0.45 + level * 0.55 * Math.abs(Math.cos(index * 0.9)) : 1;
        return {
          height: `${Math.round(Math.min(1, base * emphasis) * 100)}%`,
          delay: `${((index * 7) % 13) * 0.08}s`,
        };
      }),
    [bars, level],
  );

  return (
    <div
      className={clsx("waveform", className)}
      data-active={active ? "true" : "false"}
      aria-hidden="true"
    >
      {shape.map((bar, index) => (
        <span
          key={index}
          className="wave-bar"
          style={{ height: bar.height, animationDelay: bar.delay }}
        />
      ))}
    </div>
  );
}
