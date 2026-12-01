/**
 * Screen Wake Lock manager with automatic re-acquire on `visibilitychange`.
 *
 * Supported on Chrome, Android, and iOS Safari 16.4+ (installed PWA bug fixed
 * in iOS 18.4). Gracefully no-ops where unavailable.
 */

export class WakeLockManager {
  private sentinel: WakeLockSentinel | null = null;
  private desired = false;
  private listening = false;

  get supported(): boolean {
    return typeof navigator !== "undefined" && "wakeLock" in navigator;
  }

  get active(): boolean {
    return this.sentinel !== null && !this.sentinel.released;
  }

  async acquire(): Promise<boolean> {
    this.desired = true;
    this.attachVisibilityListener();
    return this.requestLock();
  }

  async release(): Promise<void> {
    this.desired = false;
    this.detachVisibilityListener();
    const current = this.sentinel;
    this.sentinel = null;
    if (!current || current.released) return;
    try {
      await current.release();
    } catch {
      /* ignore release failures */
    }
  }

  private async requestLock(): Promise<boolean> {
    if (!this.desired || !this.supported) return false;
    if (this.sentinel && !this.sentinel.released) return true;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!this.desired) {
        await sentinel.release().catch(() => undefined);
        return false;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener(
        "release",
        () => {
          if (this.sentinel === sentinel) {
            this.sentinel = null;
          }
        },
        { once: true },
      );
      return true;
    } catch {
      return false;
    }
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.desired && typeof document !== "undefined" && document.visibilityState === "visible") {
      void this.requestLock();
    }
  };

  private attachVisibilityListener(): void {
    if (this.listening || typeof document === "undefined") return;
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.listening = true;
  }

  private detachVisibilityListener(): void {
    if (!this.listening || typeof document === "undefined") return;
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.listening = false;
  }
}
