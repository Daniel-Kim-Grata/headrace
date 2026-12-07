import type { AccountRecord } from "./types.js";

interface WaiterEntry {
  pacingMs: number;
  resolve: (waitedMs: number) => void;
  reject: (err: Error) => void;
  enqueuedAt: number;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface AccountPacerQueue {
  nextAllowedAt: number;
  waiters: WaiterEntry[];
  timer: ReturnType<typeof setTimeout> | null;
}

function monotonicNow(): number {
  return performance.now();
}

export interface RequestPacerOptions {
  /** Monotonic clock source in ms (default performance.now). */
  nowMs?: () => number;
}

/**
 * Enforces per-account minimum request spacing (`minPacingMs`) using a monotonic
 * clock and a per-account FIFO waiter queue so aborted callers never consume or
 * leak future pacing slots.
 */
export class RequestPacer {
  private readonly queues = new Map<string, AccountPacerQueue>();
  private readonly nowFn: () => number;

  constructor(options: RequestPacerOptions = {}) {
    this.nowFn = options.nowMs ?? monotonicNow;
  }

  private getQueue(accountId: string): AccountPacerQueue {
    let q = this.queues.get(accountId);
    if (!q) {
      q = { nextAllowedAt: 0, waiters: [], timer: null };
      this.queues.set(accountId, q);
    }
    return q;
  }

  private schedulePump(accountId: string, q: AccountPacerQueue): void {
    if (q.timer !== null || q.waiters.length === 0) return;
    const now = this.nowFn();
    const delay = Math.max(0, Math.min(Math.ceil(q.nextAllowedAt - now), 2_147_483_647));
    q.timer = setTimeout(() => {
      q.timer = null;
      this.pump(accountId, q);
    }, delay);
  }

  private pump(accountId: string, q: AccountPacerQueue): void {
    while (q.waiters.length > 0) {
      const now = this.nowFn();
      if (q.nextAllowedAt > now) {
        this.schedulePump(accountId, q);
        return;
      }
      const next = q.waiters.shift();
      if (!next) return;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      q.nextAllowedAt = now + next.pacingMs;
      next.resolve(Math.max(0, Math.round(now - next.enqueuedAt)));
    }
  }

  /**
   * Returns how many milliseconds remain until the next request slot on `account`.
   */
  getWaitMs(account: Pick<AccountRecord, "id" | "minPacingMs">, nowMs = this.nowFn()): number {
    const pacingMs = account.minPacingMs ?? 0;
    if (!Number.isFinite(pacingMs) || pacingMs <= 0) return 0;
    const q = this.queues.get(account.id);
    if (!q) return 0;
    const queuedDelay = q.waiters.reduce((sum, w) => sum + w.pacingMs, 0);
    return Math.ceil(Math.max(0, q.nextAllowedAt - nowMs) + queuedDelay);
  }

  /**
   * Synchronously reserves the next available pacing slot for `account` and returns wait ms.
   */
  reserveSlot(account: Pick<AccountRecord, "id" | "minPacingMs">, nowMs = this.nowFn()): number {
    const pacingMs = account.minPacingMs ?? 0;
    if (!Number.isFinite(pacingMs) || pacingMs <= 0) return 0;
    const q = this.getQueue(account.id);
    const earliest = Math.max(nowMs, q.nextAllowedAt);
    const waitMs = Math.max(0, Math.round(earliest - nowMs));
    q.nextAllowedAt = earliest + pacingMs;
    return waitMs;
  }

  /**
   * Waits for the next pacing slot using a monotonic FIFO queue.
   * If `signal` aborts while queued, the waiter is removed cleanly without
   * advancing `nextAllowedAt` (zero phantom delay leakage).
   */
  async waitForSlot(
    account: Pick<AccountRecord, "id" | "minPacingMs">,
    signal?: AbortSignal,
  ): Promise<number> {
    if (signal?.aborted) {
      throw new Error("Aborted while waiting for pacing slot.");
    }
    const pacingMs = account.minPacingMs ?? 0;
    if (!Number.isFinite(pacingMs) || pacingMs <= 0) return 0;

    const q = this.getQueue(account.id);
    const now = this.nowFn();
    if (q.waiters.length === 0 && q.nextAllowedAt <= now) {
      q.nextAllowedAt = now + pacingMs;
      return 0;
    }

    return new Promise<number>((resolve, reject) => {
      const entry: WaiterEntry = {
        pacingMs,
        resolve,
        reject,
        enqueuedAt: now,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const idx = q.waiters.indexOf(entry);
          if (idx >= 0) {
            q.waiters.splice(idx, 1);
            if (q.waiters.length === 0 && q.timer !== null) {
              clearTimeout(q.timer);
              q.timer = null;
            }
          }
          reject(new Error("Aborted while waiting for pacing slot."));
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      q.waiters.push(entry);
      this.schedulePump(account.id, q);
    });
  }

  private clearQueue(q: AccountPacerQueue): void {
    if (q.timer !== null) {
      clearTimeout(q.timer);
      q.timer = null;
    }
    const pending = q.waiters.splice(0);
    for (const waiter of pending) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(new Error("RequestPacer reset while waiting for pacing slot."));
    }
  }

  reset(accountId?: string): void {
    if (accountId) {
      const q = this.queues.get(accountId);
      if (q) {
        this.queues.delete(accountId);
        this.clearQueue(q);
      }
      return;
    }
    const all = [...this.queues.values()];
    this.queues.clear();
    for (const q of all) {
      this.clearQueue(q);
    }
  }
}
