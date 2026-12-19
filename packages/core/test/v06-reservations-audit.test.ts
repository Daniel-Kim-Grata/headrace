import { describe, expect, it } from "vitest";
import {
  QuotaReservationBook,
  type SpilloverLedgerEntry,
  auditSpilloverLedger,
  buildSpilloverLedgerEntry,
  createDemoPool,
  routeTask,
} from "../src/index.js";

const NOW = Date.parse("2026-12-18T18:00:00.000Z");

describe("v0.6.0 pre-dispatch QuotaReservationBook and independent ledger auditor", () => {
  it("prevents concurrent thundering herd on a near-empty burst window without mutating accounts", () => {
    const pool = createDemoPool(NOW);
    const accA = pool[0];
    const accB = pool[1];
    if (!accA || !accB) throw new Error("Expected at least two demo accounts");

    // Configure two identical subscription accounts supporting the same model, with accA slightly
    // more urgent (resets sooner) yet only 9% burst remaining.
    const model = "gpt-5.3-codex";
    accA.models = [model];
    accB.models = [model];
    accA.maxConcurrency = 4;
    accB.maxConcurrency = 4;
    accA.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.09,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.9,
          windowDurationMs: 7 * 86_400_000,
          resetsAt: new Date(NOW + 12 * 3_600_000).toISOString(),
        },
      ],
    };
    accB.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.65,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.5,
          windowDurationMs: 7 * 86_400_000,
          resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
        },
      ],
    };

    const reservations = new QuotaReservationBook();
    const first = routeTask(
      [accA, accB],
      {
        promptSummary: "Concurrent turn 1",
        taskClass: "backend_implementation",
        preset: "drain_first",
        weight: "medium",
        preferredModel: model,
        requireModel: true,
      },
      { nowMs: NOW, quotaReservations: reservations },
    );
    expect(first.selected?.accountId).toBe(accA.id);

    // Reserve medium task weight (8% burst) synchronously on accA -> leaves 1% (<= 2% hard floor)
    const handle = reservations.reserveForTaskWeight(accA.id, "medium", 60_000, NOW);
    expect(reservations.activeCount(accA.id, NOW)).toBe(1);
    // Source account object must NEVER be mutated
    expect(accA.quota.windows[0]?.remainingFraction).toBe(0.09);

    // Second concurrent request arrives immediately: accA is now disqualified as burst_exhausted
    // with an explicit in-flight reservation note, so traffic routes cleanly to accB!
    const second = routeTask(
      [accA, accB],
      {
        promptSummary: "Concurrent turn 2",
        taskClass: "backend_implementation",
        preset: "drain_first",
        weight: "medium",
        preferredModel: model,
        requireModel: true,
      },
      { nowMs: NOW + 10, quotaReservations: reservations },
    );
    expect(second.selected?.accountId).toBe(accB.id);
    const disqA = second.disqualified.find((d) => d.accountId === accA.id);
    expect(disqA?.reasonCode).toBe("burst_exhausted");
    expect(disqA?.detail).toContain("reserved in-flight");

    // Releasing the reservation restores accA immediately; double-release is idempotent.
    expect(reservations.release(handle.id)).toBe(true);
    expect(reservations.release(handle.id)).toBe(false);
    expect(reservations.activeCount(undefined, NOW + 20)).toBe(0);

    const third = routeTask(
      [accA, accB],
      {
        promptSummary: "Post-release turn",
        taskClass: "backend_implementation",
        preset: "drain_first",
        weight: "medium",
        preferredModel: model,
        requireModel: true,
      },
      { nowMs: NOW + 20, quotaReservations: reservations },
    );
    expect(third.selected?.accountId).toBe(accA.id);
  });

  it("sweeps expired reservations and scopes rolled-over window deductions to post-reset reservations", () => {
    const reservations = new QuotaReservationBook();
    const pool = createDemoPool(NOW);
    const acc = pool[0];
    if (!acc) throw new Error("Missing demo account");

    const resetAtMs = NOW + 10_000;
    acc.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.2,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(resetAtMs).toISOString(),
        },
      ],
    };

    // Pre-reset reservation created at NOW (TTL 60s)
    reservations.reserve(acc.id, { burst_5h: 0.15 }, 60_000, NOW);
    expect(reservations.getReservedFraction(acc.id, "burst_5h", NOW + 1_000)).toBe(0.15);

    // After window reset at NOW + 15s, pre-reset reservation does NOT penalize the fresh window,
    // while a post-reset reservation DOES deduct from the fresh 1.0 window.
    reservations.reserve(acc.id, { burst_5h: 0.25 }, 60_000, resetAtMs + 1_000);
    const view = reservations.applyToAccount(acc, resetAtMs + 5_000);
    expect(view.quota.windows[0]?.remainingFraction).toBe(0.75);

    // After TTL expires, both reservations auto-sweep to 0.
    expect(reservations.sweepExpired(resetAtMs + 70_000)).toBe(2);
    expect(reservations.activeCount(undefined, resetAtMs + 70_000)).toBe(0);
    expect(reservations.snapshot(resetAtMs + 70_000)).toEqual({});
  });

  it("audits clean and tampered Spillover Ledger streams independently", () => {
    const pool = createDemoPool(NOW);
    const subAcc = pool.find((a) => a.billingKind === "subscription");
    const paygAcc = pool.find((a) => a.billingKind === "api_payg");
    if (!subAcc || !paygAcc) throw new Error("Expected subscription and PAYG demo accounts");

    const validEntries: SpilloverLedgerEntry[] = [
      buildSpilloverLedgerEntry({
        account: subAcc,
        modelId: subAcc.models[0] ?? "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: 1000,
        completionTokens: 500,
        nowMs: NOW,
      }),
      buildSpilloverLedgerEntry({
        account: paygAcc,
        modelId: paygAcc.models[0] ?? "gpt-5.3-codex",
        taskClass: "bug_triage_debugging",
        promptTokens: 800,
        completionTokens: 200,
        nowMs: NOW + 2_000,
      }),
    ];

    const cleanReport = auditSpilloverLedger(validEntries, { accounts: pool, nowMs: NOW + 5_000 });
    expect(cleanReport.valid).toBe(true);
    expect(cleanReport.checkedCount).toBe(2);
    expect(cleanReport.anomalyCount).toBe(0);
    expect(cleanReport.summary.totalTokens).toBe(2500);

    // Deliberately inject anomalies across every invariant category
    const base = validEntries[0];
    const paygBase = validEntries[1];
    if (!base || !paygBase) throw new Error("Expected base entries");
    const tampered: SpilloverLedgerEntry[] = [
      base,
      { ...base, timestamp: "not-a-timestamp" },
      { ...base, timestamp: new Date(NOW - 30_000).toISOString() }, // regressed > 5s skew
      { ...base, promptTokens: 100, completionTokens: 200, totalTokens: 999 }, // sum mismatch
      { ...base, spilloverUrgency: 1.5 }, // out of [0, 1]
      { ...paygBase, estimatedAvoidedPaygUsd: 0.42, rescuedSpillover: true }, // PAYG avoided + rescued
      { ...base, accountId: "ghost-account" }, // unknown account
      { ...base, provider: "google" }, // metadata mismatch vs pool
    ];

    const badReport = auditSpilloverLedger(tampered, {
      accounts: pool,
      allowedClockSkewMs: 5_000,
      nowMs: NOW + 10_000,
    });
    expect(badReport.valid).toBe(false);
    const kinds = new Set(badReport.anomalies.map((a) => a.kind));
    expect(kinds.has("invalid_timestamp")).toBe(true);
    expect(kinds.has("non_monotonic_timestamp")).toBe(true);
    expect(kinds.has("token_sum_mismatch")).toBe(true);
    expect(kinds.has("urgency_out_of_range")).toBe(true);
    expect(kinds.has("payg_avoided_usd_nonzero")).toBe(true);
    expect(kinds.has("invalid_rescued_billing_kind")).toBe(true);
    expect(kinds.has("unknown_account")).toBe(true);
    expect(kinds.has("account_metadata_mismatch")).toBe(true);
  });
});
