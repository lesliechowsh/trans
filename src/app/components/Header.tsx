import { Settings, ShieldCheck, Waves } from "lucide-react";

export function Header({ onOpenSettings }: { onOpenSettings: () => void }) {
  return (
    <header className="relative z-20 mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-4 pt-5 md:pt-8">
      <div className="flex min-w-0 items-center gap-3">
        <div className="sonic-gradient flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl text-[#04141a] shadow-[0_14px_34px_-14px_rgba(62,233,214,0.8)]">
          <Waves className="h-6 w-6" strokeWidth={2.4} aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <h1
            data-testid="app-title"
            className="truncate text-xl font-semibold tracking-tight text-ink md:text-2xl"
          >
            声传 <span className="sonic-gradient bg-clip-text text-transparent">SonicDrop</span>
          </h1>
          <p className="mt-0.5 truncate text-xs text-muted md:text-[13px]">
            用声音与光，在手机与电脑之间传文件
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <span className="chip hidden lg:inline-flex">
          <ShieldCheck className="h-3.5 w-3.5 text-sonic" aria-hidden="true" />
          端到端 · 无网络
        </span>
        <button
          type="button"
          data-testid="settings-button"
          onClick={onOpenSettings}
          aria-label="设置与关于"
          className="btn-secondary h-10 w-10 rounded-xl p-0"
        >
          <Settings className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
