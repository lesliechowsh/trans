import { Inbox, Send } from "lucide-react";
import clsx from "clsx";
import { useAppStore } from "../store";
import type { AppTab } from "../types";

const TABS: ReadonlyArray<{ id: AppTab; label: string; icon: typeof Send }> = [
  { id: "receive", label: "接收", icon: Inbox },
  { id: "send", label: "发送", icon: Send },
];

export function TabBar() {
  const tab = useAppStore((state) => state.tab);
  const setTab = useAppStore((state) => state.setTab);
  const incomingCount = useAppStore((state) => state.incoming.length);

  return (
    <nav
      aria-label="模式切换"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-white/8 bg-[#07111f]/90 backdrop-blur-xl safe-bottom md:static md:mx-auto md:mt-5 md:max-w-3xl md:border-none md:bg-transparent md:px-4 md:pb-0 md:backdrop-blur-none"
    >
      <div
        role="tablist"
        aria-label="接收与发送"
        className="mx-auto grid max-w-xs grid-cols-2 gap-1.5 px-3 pt-2 md:mx-auto md:w-full md:max-w-xs md:rounded-2xl md:border md:border-white/10 md:bg-[#0b1b30]/80 md:p-1.5"
      >
        {TABS.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`tab-${item.id}`}
              onClick={() => setTab(item.id)}
              className={clsx(
                "relative flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition",
                active
                  ? "bg-gradient-to-r from-beacon/25 to-sonic/25 text-ink ring-1 ring-sonic/45 shadow-[0_8px_24px_-12px_rgba(62,233,214,0.65)]"
                  : "text-muted hover:bg-white/5 hover:text-ink",
              )}
            >
              <Icon
                className={clsx("h-4 w-4", active ? "text-sonic" : "text-muted")}
                aria-hidden="true"
              />
              <span>{item.label}</span>
              {item.id === "receive" && incomingCount > 0 ? (
                <span className="ml-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-sonic/20 px-1.5 text-[10px] font-semibold tabular text-sonic-soft">
                  {incomingCount}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
