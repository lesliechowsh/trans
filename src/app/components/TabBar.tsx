import { useRef, type KeyboardEvent } from "react";
import { QrCode, Send, Ear, type LucideIcon } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";
import type { AppMode } from "../types";

interface TabDef {
  id: AppMode;
  label: string;
  hint: string;
  testId: string;
  icon: LucideIcon;
}

const TABS: TabDef[] = [
  { id: "receive", label: "接收", hint: "常驻聆听", testId: "mode-receive", icon: Ear },
  { id: "send", label: "发送", hint: "声音 / 文件", testId: "mode-send", icon: Send },
  { id: "light", label: "光码", hint: "屏幕 ↔ 相机", testId: "mode-light", icon: QrCode },
];

export function TabBar() {
  const mode = useAppStore((state) => state.mode);
  const setMode = useAppStore((state) => state.setMode);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // A tablist is expected to support arrow-key navigation. Without this a
  // screen reader announces "tab" but the arrows do nothing.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const current = TABS.findIndex((tab) => tab.id === mode);
    if (current === -1) return;
    let next = current;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (current + 1) % TABS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (current - 1 + TABS.length) % TABS.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = TABS.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const target = TABS[next]!;
    setMode(target.id);
    tabRefs.current[next]?.focus();
  };

  return (
    <nav
      role="tablist"
      aria-label="传输模式"
      onKeyDown={onKeyDown}
      className="safe-bottom fixed inset-x-0 bottom-0 z-30 border-t border-white/8 bg-[#07111f]/85 px-3 pt-2 backdrop-blur-xl md:relative md:inset-auto md:mx-auto md:mt-6 md:max-w-lg md:rounded-2xl md:border md:border-white/10 md:bg-transparent md:p-1.5 md:backdrop-blur-none"
    >
      <div className="mx-auto flex w-full max-w-md items-stretch gap-1 md:max-w-none">
        {TABS.map((tab) => {
          const active = mode === tab.id;
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              // Roving tabindex: only the selected tab is in the tab order,
              // arrows move between them (handled on the tablist).
              tabIndex={active ? 0 : -1}
              ref={(node) => {
                tabRefs.current[TABS.indexOf(tab)] = node;
              }}
              data-testid={tab.testId}
              onClick={() => setMode(tab.id)}
              className={clsx(
                "group relative flex flex-1 flex-col items-center justify-center gap-0.5 rounded-xl px-2 py-2 text-[11px] font-medium transition-colors md:flex-row md:gap-2 md:py-2.5 md:text-sm",
                active
                  ? "bg-sonic/12 text-sonic-soft md:bg-sonic/10"
                  : "text-muted hover:bg-white/5 hover:text-ink",
              )}
            >
              {active ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-5 -top-[9px] h-[2px] rounded-full bg-sonic md:inset-y-2 md:left-2 md:right-auto md:w-[2px]"
                />
              ) : null}
              <Icon className="h-5 w-5 md:h-4 md:w-4" aria-hidden="true" />
              <span className="flex flex-col items-center md:flex-row md:items-baseline md:gap-1.5">
                <span>{tab.label}</span>
                <span className="hidden text-[10px] font-normal text-muted/70 lg:inline">
                  {tab.hint}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
