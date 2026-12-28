import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { benchmark } from "../../../examples/routing-replay.mjs";

describe("offline routing comparison", () => {
  const result = benchmark();
  const scenario = (name: string) => {
    const found = result.scenarios.find((s) => s.name === name);
    if (!found) throw new Error(`Missing ${name}`);
    return found.runs;
  };

  it("replays identical synthetic demand without carrying over balances or cursor state", () => {
    expect(benchmark()).toEqual(result);
    for (const s of result.scenarios) {
      expect(s.runs.map((r) => r.policy)).toEqual(["headrace", "rr-A", "rr-B"]);
      const arrivals = s.batches.flatMap((b) => Array(b.count).fill(b.hour));
      for (const { tasks } of s.runs) {
        expect(tasks.map((t) => t.hour)).toEqual(arrivals);
      }
    }
  });

  it("accounts for every unit and every attempt, including failed and exhausted tasks", () => {
    for (const s of result.scenarios) {
      for (const { resets, tasks, summary } of s.runs) {
        const served = tasks.filter((t) => t.servedBy !== null);
        expect(summary.served).toBe(served.length);
        expect(summary.unserved).toBe(tasks.length - served.length);
        expect(summary.attempts).toBe(tasks.flatMap((t) => t.attempted).length);
        expect(summary.failovers).toBe(served.filter((t) => t.attempted.length === 2).length);
        for (const t of tasks) {
          expect(t.attempted.length).toBeLessThanOrEqual(2);
          expect(new Set(t.attempted).size).toBe(t.attempted.length);
          const batch = s.batches.find((b) => b.hour === t.hour);
          const successes = t.attempted.filter((a) => !batch?.down?.includes(a));
          expect(successes).toEqual(t.servedBy === null ? [] : [t.servedBy]);
          if (t.servedBy) expect(t.attempted.at(-1)).toBe(t.servedBy);
        }
        // There is exactly one daily reset per account. Count successes on either side
        // independently, including arrivals at the exact reset in the new window.
        expect(resets).toHaveLength(result.accounts.length);
        let remaining = 0;
        result.accounts.forEach((account, i) => {
          const hour = s.resetHours[i];
          assert(hour !== undefined);
          const used = served.filter((t) => t.servedBy === account);
          const before = used.filter((t) => t.hour < hour).length;
          const after = used.length - before;
          expect(before).toBeLessThanOrEqual(result.capacityPerAccount);
          expect(after).toBeLessThanOrEqual(result.capacityPerAccount);
          expect(resets).toContainEqual({
            account,
            hour,
            expired: result.capacityPerAccount - before,
          });
          remaining += result.capacityPerAccount - after;
        });
        expect(summary.remaining).toBe(remaining);
        expect(summary.expired + remaining + summary.served).toBe(40);
      }
    }
  });

  it("rotates the baseline in account order and skips depleted accounts", () => {
    const [headrace, a, b] = scenario("staggered");
    assert(headrace && a && b);
    expect(a.tasks.slice(0, 4).map((t) => t.servedBy)).toEqual(["A", "B", "A", "B"]);
    expect(b.tasks.slice(0, 4).map((t) => t.servedBy)).toEqual(["B", "A", "B", "A"]);
    expect(headrace.summary).toMatchObject({ served: 36, expired: 3, remaining: 1 });
    for (const run of [a, b]) {
      expect(run.summary).toMatchObject({ served: 34, expired: 6, remaining: 0 });
      expect(run.tasks.slice(20, 26).map((t) => t.attempted)).toEqual([
        ["A"],
        ["A"],
        ["A"],
        ["A"],
        [],
        [],
      ]);
    }
  });

  it("agrees under simultaneous resets and reports the cost of later pinned work", () => {
    for (const r of scenario("synchronized")) {
      expect(r.summary).toEqual({
        served: 28,
        unserved: 2,
        attempts: 28,
        failovers: 0,
        expired: 12,
        remaining: 0,
      });
    }
    const pinned = scenario("pinned");
    expect(pinned.map((r) => r.summary.served)).toEqual([10, 14, 14]);
    for (const r of pinned) {
      expect(r.tasks.slice(8).flatMap((t) => t.attempted)).not.toContain("B");
    }
  });

  it("counts only recoveries on another account as successful failovers", () => {
    const runs = scenario("outage");
    expect(runs.map((r) => r.summary.failovers)).toEqual([8, 7, 6]);
    for (const r of runs) {
      expect(r.summary).toMatchObject({ served: 8, unserved: 2, expired: 16, remaining: 16 });
      for (const task of r.tasks.filter((t) => t.hour === 1)) {
        expect(task.servedBy).toBeNull();
        expect(task.attempted).toHaveLength(2);
      }
    }
  });
});
