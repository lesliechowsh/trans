import { QrCode, ScanLine, Zap } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";
import { LightReceive } from "./LightReceive";
import { LightSend } from "./LightSend";
import { LoopbackSelfTest } from "./LoopbackSelfTest";

export function LightPanel() {
  const lightMode = useAppStore((state) => state.lightMode);
  const setLightMode = useAppStore((state) => state.setLightMode);

  return (
    <section className="flex flex-col gap-4" aria-labelledby="light-heading">
      <div className="glass rounded-3xl p-4 md:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2
              id="light-heading"
              className="flex items-center gap-2 text-lg font-semibold text-ink"
            >
              <QrCode className="h-5 w-5 text-sonic" aria-hidden="true" />
              光码传输
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              把同一套数据包编码成动画二维码，用屏幕与摄像头传输，适合大文件与嘈杂环境。
            </p>
          </div>
          <span className="chip shrink-0">
            <Zap className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
            约 1.3 KB / 帧
          </span>
        </div>

        <div
          role="tablist"
          aria-label="光码传输方向"
          className="mt-4 grid grid-cols-2 gap-1 rounded-2xl border border-white/8 bg-black/25 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={lightMode === "send"}
            data-testid="light-send"
            onClick={() => setLightMode("send")}
            className={clsx(
              "flex items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors",
              lightMode === "send"
                ? "bg-sonic/12 text-sonic-soft"
                : "text-muted hover:bg-white/5 hover:text-ink",
            )}
          >
            <QrCode className="h-4 w-4" aria-hidden="true" />
            光码发送
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={lightMode === "receive"}
            data-testid="light-receive"
            onClick={() => setLightMode("receive")}
            className={clsx(
              "flex items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors",
              lightMode === "receive"
                ? "bg-sonic/12 text-sonic-soft"
                : "text-muted hover:bg-white/5 hover:text-ink",
            )}
          >
            <ScanLine className="h-4 w-4" aria-hidden="true" />
            光码接收
          </button>
        </div>
      </div>

      {lightMode === "send" ? <LightSend /> : <LightReceive />}

      <div className="glass rounded-3xl p-4 md:p-5">
        <LoopbackSelfTest
          transport="light"
          buttonTestId="btn-light-loopback"
          resultTestId="light-loopback-result"
          description="在本机逐帧渲染二维码并用 jsQR 解码，验证光码链路；不调用摄像头。"
        />
      </div>
    </section>
  );
}
