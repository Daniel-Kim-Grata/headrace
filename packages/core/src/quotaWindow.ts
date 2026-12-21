import type { QuotaWindow, QuotaWindowKind } from "./types.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_DURATION_BY_KIND: Record<QuotaWindowKind, number> = {
  burst_5h: 5 * HOUR_MS,
  daily: DAY_MS,
  weekly: 7 * DAY_MS,
  monthly: 30 * DAY_MS,
  credits: 30 * DAY_MS,
};

export function getQuotaWindowDurationMs(window: QuotaWindow): number {
  if (Number.isFinite(window.windowDurationMs) && window.windowDurationMs > 0) {
    return window.windowDurationMs;
  }
  return Object.hasOwn(DEFAULT_DURATION_BY_KIND, window.kind)
    ? DEFAULT_DURATION_BY_KIND[window.kind]
    : 5 * HOUR_MS;
}
