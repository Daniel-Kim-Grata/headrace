import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HeadraceStore,
  HiveMemoryStore,
  QuotaReservationBook,
  type SpilloverLedgerEntry,
  auditSpilloverLedger,
  auditStoreLedger,
  buildSpilloverLedgerEntry,
  computeAccountSpilloverUrgency,
  computeBurstHeadroomScore,
  consolidateHiveMemory,
  createDemoPool,
  routeTask,
} from "../src/index.js";

const NOW = Date.parse("2026-12-18T18:00:00.000Z");
const tempHomes: string[] = [];

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

  it.each([
    ["daily", 0, 86_400_000],
    ["weekly", Number.NaN, 7 * 86_400_000],
  ] as const)(
    "uses the %s reset duration for invalid quota telemetry",
    (kind, duration, expected) => {
      const account = createDemoPool(NOW)[0];
      if (!account) throw new Error("Missing demo account");
      account.quota.windows = [
        {
          kind,
          remainingFraction: 0.1,
          windowDurationMs: duration,
          resetsAt: new Date(NOW - 1_000).toISOString(),
        },
      ];

      const reservations = new QuotaReservationBook();
      reservations.reserve(account.id, { [kind]: 0.25 }, 60_000, NOW);
      const view = reservations.applyToAccount(account, NOW);
      expect(view.quota.windows[0]).toMatchObject({
        resetsAt: new Date(NOW + expected).toISOString(),
        remainingFraction: 0.75,
      });
    },
  );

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
    const unsafeTokenCount = Number.MAX_SAFE_INTEGER + 1;
    const tampered: SpilloverLedgerEntry[] = [
      base,
      { ...base, timestamp: "not-a-timestamp" },
      { ...base, timestamp: new Date(NOW - 30_000).toISOString() }, // regressed > 5s skew
      { ...base, promptTokens: 100, completionTokens: 200, totalTokens: 999 }, // sum mismatch
      { ...base, spilloverUrgency: 1.5 }, // out of [0, 1]
      { ...paygBase, estimatedAvoidedPaygUsd: 0.42, rescuedSpillover: true }, // PAYG avoided + rescued
      { ...base, accountId: "ghost-account" }, // unknown account
      { ...base, provider: "google" }, // metadata mismatch vs pool
      {
        ...base,
        timestamp: new Date(NOW + 60_000).toISOString(),
        promptTokens: unsafeTokenCount,
        completionTokens: 0,
        totalTokens: unsafeTokenCount,
      },
      paygBase,
    ];

    const auditOptions = {
      accounts: pool,
      allowedClockSkewMs: 5_000,
      nowMs: NOW + 5_000,
    };
    const badReport = auditSpilloverLedger(tampered, auditOptions);
    expect(badReport.valid).toBe(false);
    expect(badReport.checkedCount).toBe(tampered.length);
    expect(badReport.summary).toEqual(cleanReport.summary);
    const kinds = new Set(badReport.anomalies.map((a) => a.kind));
    expect(kinds.has("invalid_timestamp")).toBe(true);
    expect(kinds.has("non_monotonic_timestamp")).toBe(true);
    expect(badReport.anomalies.filter((a) => a.kind === "non_monotonic_timestamp")).toHaveLength(1);
    expect(kinds.has("token_sum_mismatch")).toBe(true);
    expect(kinds.has("negative_or_non_finite_metric")).toBe(true);
    expect(kinds.has("urgency_out_of_range")).toBe(true);
    expect(kinds.has("payg_avoided_usd_nonzero")).toBe(true);
    expect(kinds.has("invalid_rescued_billing_kind")).toBe(true);
    expect(kinds.has("unknown_account")).toBe(true);
    expect(kinds.has("account_metadata_mismatch")).toBe(true);

    const cappedReport = auditSpilloverLedger(tampered, { ...auditOptions, maxAnomalies: 1 });
    expect(cappedReport.truncatedAnomalies).toBe(true);
    expect(cappedReport.summary).toEqual(cleanReport.summary);
  });

  it("enforces exact IEEE-754 BURST_HARD_FLOOR boundaries, rolled-over window urgency, sticky yielding, and strict raw-file auditStoreLedger", () => {
    const pool = createDemoPool(NOW);
    const acc = pool[0];
    if (!acc) throw new Error("Missing demo account");

    // 1. Exact IEEE-754 drift boundaries for light (0.05-0.03), medium (0.10-0.08), heavy (0.20-0.18)
    for (const [rem, weight] of [
      [0.05, "light"],
      [0.1, "medium"],
      [0.2, "heavy"],
    ] as const) {
      const book = new QuotaReservationBook();
      acc.quota = {
        capturedAt: new Date(NOW).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: rem,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
          },
        ],
      };
      book.reserveForTaskWeight(acc.id, weight, 60_000, NOW);
      const hr = computeBurstHeadroomScore(acc, weight, NOW, undefined, book);
      expect(hr.exhausted).toBe(true);
      expect(hr.burstRemaining).toBe(0.02);
    }

    // 2. Rolled-over window (resetsAt <= nowMs) reflects post-reset reservations in urgency too
    const rolledBook = new QuotaReservationBook();
    const resetAtMs = NOW - 5_000;
    acc.quota = {
      capturedAt: new Date(NOW - 60_000).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.1,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(resetAtMs).toISOString(),
        },
      ],
    };
    // Pre-reset reservation ignored; post-reset reservation (0.98) exhausts rolled-over window
    rolledBook.reserve(acc.id, { burst_5h: 0.5 }, 60_000, resetAtMs - 1_000);
    expect(
      computeAccountSpilloverUrgency(acc, NOW, undefined, rolledBook).metrics[0]?.remainingFraction,
    ).toBe(1);
    rolledBook.reserve(acc.id, { burst_5h: 0.98 }, 60_000, resetAtMs + 1_000);
    const rolledUrg = computeAccountSpilloverUrgency(acc, NOW, undefined, rolledBook);
    expect(rolledUrg.metrics[0]?.remainingFraction).toBe(0.02);
    expect(rolledUrg.metrics[0]?.riskLevel).toBe("exhausted");

    // 3. Sticky affinity yields once active reservations push burst below stickyBurstFloor (0.12)
    const stickyBook = new QuotaReservationBook();
    acc.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.15,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
      ],
    };
    stickyBook.reserveForTaskWeight(acc.id, "medium", 60_000, NOW); // 0.15 - 0.08 = 0.07 < 0.12
    const stickyDec = routeTask(
      [acc],
      {
        promptSummary: "Sticky check",
        taskClass: "backend_implementation",
        stickyAccountId: acc.id,
      },
      { nowMs: NOW, quotaReservations: stickyBook },
    );
    expect(stickyDec.selected?.breakdown.cacheAffinity).toBe(0);

    // 4. auditStoreLedger catches corrupt JSON, oversized lines, non-object JSON, missing accountId,
    // and enforces maxAnomalies truncation
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-audit-store-"));
    tempHomes.push(home);
    const store = new HeadraceStore(home);
    store.initDirs();
    fs.writeFileSync(
      store.ledgerPath,
      `${[
        "NOT_JSON_AT_ALL",
        JSON.stringify([1, 2, 3]),
        JSON.stringify({ totalTokens: 10 }),
        "x".repeat(300_000),
      ].join("\n")}\n`,
      { mode: 0o600 },
    );
    const fullAudit = auditStoreLedger(store, { maxAnomalies: 2, nowMs: NOW });
    expect(fullAudit.valid).toBe(false);
    expect(fullAudit.anomalyCount).toBe(4);
    expect(fullAudit.anomalies).toHaveLength(2);
    expect(fullAudit.truncatedAnomalies).toBe(true);

    // 5. Schema validation rejects string "false" rescuedSpillover, missing modelId/taskClass/accountLabel,
    // and invalid billingKind/provider without inflating rescued totals!
    const schemaHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-audit-schema-"));
    tempHomes.push(schemaHome);
    const schemaStore = new HeadraceStore(schemaHome);
    schemaStore.initDirs();
    fs.writeFileSync(
      schemaStore.ledgerPath,
      `${JSON.stringify({
        timestamp: "2026-12-18T18:00:00.000Z",
        accountId: acc.id,
        provider: acc.provider,
        billingKind: acc.billingKind,
        promptTokens: 1000,
        completionTokens: 500,
        totalTokens: 1500,
        spilloverUrgency: 0.5,
        paceRatio: 1.0,
        rescuedSpillover: "false",
        estimatedAvoidedPaygUsd: 1.25,
      })}\n`,
      { mode: 0o600 },
    );
    const schemaReport = auditStoreLedger(schemaStore, { accounts: pool, nowMs: NOW });
    expect(schemaReport.valid).toBe(false);
    expect(schemaReport.anomalies.some((a) => a.kind === "malformed_entry")).toBe(true);
    expect(schemaReport.summary.entryCount).toBe(0);
    expect(schemaReport.summary.estimatedAvoidedPaygUsd).toBe(0);
    expect(schemaReport.summary.rescuedRequestCount).toBe(0);
    expect(schemaReport.summary.estimatedRescuedSpilloverUsd).toBe(0);

    // Sub-0.00005 fraction is ignored instead of inflating activeCount with a 0-fraction entry
    const tinyBook = new QuotaReservationBook();
    tinyBook.reserve(acc.id, { burst_5h: 0.00001 }, 60_000, NOW);
    expect(tinyBook.activeCount(acc.id, NOW)).toBe(0);
  });

  it("accounts for active quotaReservations in consolidateHiveMemory burst and weekly spillover eligibility", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cons-res-unit-"));
    tempHomes.push(home);
    const hiveStore = new HiveMemoryStore(home);
    const seedWorkspace = async (workspaceId: string) => {
      for (const idx of [1, 2]) {
        await hiveStore.post(
          {
            workspaceId,
            scope: "blackboard",
            kind: "fact",
            title: `${workspaceId} fact ${idx}`,
            summary: `Detail ${idx} for ${workspaceId}.`,
            relatedFiles: ["packages/core/src/consolidation.ts"],
            trustTier: "private",
            verificationStatus: "verified",
            provenance: { origin: "agent", modelFamily: "openai" },
          },
          NOW,
        );
      }
    };
    await seedWorkspace("ws-fallback");
    await seedWorkspace("ws-skip-burst");
    await seedWorkspace("ws-skip-weekly");

    const pool = createDemoPool(NOW);
    const accA = structuredClone(pool[0]);
    const accB = structuredClone(pool[1]);
    if (!accA || !accB) throw new Error("Expected at least two demo accounts");
    accA.health = "healthy";
    accB.health = "healthy";
    accA.cooldownUntil = undefined;
    accB.cooldownUntil = undefined;
    accA.billingKind = "subscription";
    accB.billingKind = "subscription";
    accA.maxConcurrency = 4;
    accB.maxConcurrency = 4;
    accA.allowedTrustTiers = ["public", "private"];
    accB.allowedTrustTiers = ["public", "private"];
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
          remainingFraction: 0.98,
          windowDurationMs: 7 * 24 * 3_600_000,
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
          remainingFraction: 0.7,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.5,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 60 * 3_600_000).toISOString(),
        },
      ],
    };

    const calledAccounts: string[] = [];
    const completer = async (accountId: string) => {
      calledAccounts.push(accountId);
      return {
        ok: true as const,
        content: JSON.stringify({
          memories: [
            {
              kind: "verified_pattern",
              title: `Pattern from ${accountId}`,
              summary: "Distilled memory.",
              relatedFiles: ["packages/core/src/consolidation.ts"],
              tags: ["test"],
            },
          ],
        }),
        promptTokens: 50,
        completionTokens: 25,
      };
    };

    // 1. Burst reservation on accA (0.09 - 0.08 = 0.01 <= 0.02) shifts consolidation to accB
    const burstBook = new QuotaReservationBook();
    burstBook.reserveForTaskWeight(accA.id, "medium", 60_000, NOW);
    const fallbackReport = await consolidateHiveMemory({
      workspaceId: "ws-fallback",
      hiveStore,
      mode: "spillover",
      accounts: [accA, accB],
      quotaReservations: burstBook,
      completer,
      nowMs: NOW,
    });
    expect(fallbackReport.llmConsolidationRan).toBe(true);
    expect(fallbackReport.spilloverAccountId).toBe(accB.id);
    expect(calledAccounts).toEqual([accB.id]);

    // 2. When sole eligible account accA has burst exhausted by reservation, LLM distillation skips cleanly
    const skipBurstReport = await consolidateHiveMemory({
      workspaceId: "ws-skip-burst",
      hiveStore,
      mode: "spillover",
      accounts: [accA],
      quotaReservations: burstBook,
      completer,
      nowMs: NOW,
    });
    expect(skipBurstReport.llmConsolidationRan).toBe(false);
    expect(skipBurstReport.spilloverAccountId).toBeUndefined();
    expect(calledAccounts).toEqual([accB.id]);

    // 3. Weekly reservation pushing effective paceRatio below minSpilloverPaceRatio (1.25x -> 1.00x < 1.15x) skips LLM distillation
    const weeklyAcc = structuredClone(accA);
    weeklyAcc.quota.windows = [
      {
        kind: "burst_5h",
        remainingFraction: 0.9,
        windowDurationMs: 5 * 3_600_000,
        resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
      },
      {
        kind: "weekly",
        remainingFraction: 0.5,
        windowDurationMs: 100 * 3_600_000,
        resetsAt: new Date(NOW + 40 * 3_600_000).toISOString(),
      },
    ];
    const weeklyBook = new QuotaReservationBook();
    weeklyBook.reserve(weeklyAcc.id, { weekly: 0.1 }, 60_000, NOW);
    const skipWeeklyReport = await consolidateHiveMemory({
      workspaceId: "ws-skip-weekly",
      hiveStore,
      mode: "spillover",
      accounts: [weeklyAcc],
      quotaReservations: weeklyBook,
      completer,
      nowMs: NOW,
    });
    expect(skipWeeklyReport.llmConsolidationRan).toBe(false);
    expect(skipWeeklyReport.spilloverAccountId).toBeUndefined();
    expect(calledAccounts).toEqual([accB.id]);
  });
});
