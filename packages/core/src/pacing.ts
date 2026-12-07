import type { AccountRecord } from "./types.js";

/**
 * Enforces per-account minimum request spacing (`minPacingMs`) across concurrent
 * requests so automated loops stay polite and predictable on subscription plans.
 */
export class RequestPacer {
  private readonly nextAllowedAt = new Map<string, number>();

  /**
   * Returns how many milliseconds remain until the next request slot on `account`.
   */
  getWaitMs(account: Pick<AccountRecord, "id" | "minPacingMs">, nowMs = Date.now()): number {
    const pacingMs = account.minPacingMs ?? 0;
    if (!Number.isFinite(pacingMs) || pacingMs <= 0) return 0;
    const allowedAt = this.nextAllowedAt.get(account.id) ?? 0;
    return Math.max(0, allowedAt - nowMs);
  }

  /**
   * Atomically reserves the next available pacing slot for `account` and returns
   * the delay in ms the caller should wait before dispatching upstream.
   */
  reserveSlot(account: Pick<AccountRecord, "id" | "minPacingMs">, nowMs = Date.now()): number {
    const pacingMs = account.minPacingMs ?? 0;
    if (!Number.isFinite(pacingMs) || pacingMs <= 0) return 0;

    const earliest = Math.max(nowMs, this.nextAllowedAt.get(account.id) ?? 0);
    const waitMs = earliest - nowMs;
    this.nextAllowedAt.set(account.id, earliest + pacingMs);
    return waitMs;
  }

  /**
   * Reserves a pacing slot and sleeps until it opens, honoring AbortSignal cancellation.
   */
  async waitForSlot(
    account: Pick<AccountRecord, "id" | "minPacingMs">,
    signal?: AbortSignal,
    nowMs = Date.now(),
  ): Promise<number> {
    if (signal?.aborted) {
      throw new Error("Aborted while waiting for pacing slot.");
    }
    const waitMs = this.reserveSlot(account, nowMs);
    if (waitMs <= 0) return 0;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, waitMs);

      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("Aborted while waiting for pacing slot."));
      };

      signal?.addEventListener("abort", onAbort, { once: true });
    });

    return waitMs;
  }

  reset(accountId?: string): void {
    if (accountId) {
      this.nextAllowedAt.delete(accountId);
    } else {
      this.nextAllowedAt.clear();
    }
  }
}
