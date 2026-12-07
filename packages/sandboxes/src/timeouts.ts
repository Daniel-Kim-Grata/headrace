/** Longest sandbox timeout accepted (7 days); well below Node's setTimeout limit (~24.8 days). */
export const MAX_SANDBOX_TIMEOUT_SEC = 7 * 24 * 60 * 60;

/**
 * Converts a caller-supplied `timeoutSec` to milliseconds, rejecting values that would make
 * Node fire the timer immediately (0, negative, NaN, or beyond setTimeout's range) and so
 * report a spurious `timed_out` verdict.
 */
export function resolveSandboxTimeoutMs(
  timeoutSec: number | undefined,
  defaultSec: number,
): number {
  const sec = timeoutSec ?? defaultSec;
  if (
    typeof sec !== "number" ||
    !Number.isFinite(sec) ||
    sec < 0.001 || // below 1 ms rounds to setTimeout(0)
    sec > MAX_SANDBOX_TIMEOUT_SEC
  ) {
    throw new Error(
      `Invalid sandbox timeoutSec: ${String(timeoutSec)} (must be >= 0.001 and <= ${MAX_SANDBOX_TIMEOUT_SEC}).`,
    );
  }
  return Math.round(sec * 1000);
}
