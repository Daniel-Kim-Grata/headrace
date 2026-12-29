import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_THRESHOLDS,
  MAX_ALERT_HISTORY,
  QuotaAlertEngine,
  acknowledgeAlertInState,
  acknowledgeAllAlertsInState,
  assertSafeAlertId,
  evaluateRunwayAlerts,
  formatAlertsTable,
  loadAlertStateFromStore,
  projectSafeAlert,
  projectSafeAlertRecord,
  projectSafeAlertState,
  projectSafeAlertsPayload,
  resolveAlertStatePath,
  resolveAlertThresholds,
  saveAlertStateToStore,
} from "../src/alerts.js";
import { computePoolRunwayReport } from "../src/runway.js";
import { HeadraceStore } from "../src/store.js";
import type {
  AccountHealthState,
  AccountRecord,
  AccountRunwayForecast,
  PoolRunwayReport,
  QuotaWindowRunway,
  RunwayPaceStatus,
} from "../src/types.js";

const BASE_NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v11-alerts-core-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeWindow(
  overrides: Partial<QuotaWindowRunway> & { kind: QuotaWindowRunway["kind"] },
  nowMs = BASE_NOW,
): QuotaWindowRunway {
  const remainingFraction = overrides.remainingFraction ?? 0.5;
  const hoursUntilReset = overrides.hoursUntilReset ?? 24;
  return {
    kind: overrides.kind,
    ...(overrides.poolId ? { poolId: overrides.poolId } : {}),
    remainingFraction,
    remainingPercent: Math.round(remainingFraction * 100),
    resetsAt: overrides.resetsAt ?? new Date(nowMs + hoursUntilReset * HOUR_MS).toISOString(),
    hoursUntilReset,
    windowDurationHours: overrides.windowDurationHours ?? (overrides.kind === "burst_5h" ? 5 : 168),
    burnRateFractionPerHour: overrides.burnRateFractionPerHour ?? 0.02,
    burnRateSource: overrides.burnRateSource ?? "trajectory",
    projectedHoursToExhaustion: overrides.projectedHoursToExhaustion ?? null,
    projectedRemainingAtReset: overrides.projectedRemainingAtReset ?? remainingFraction,
    paceRatio: overrides.paceRatio ?? 1,
    paceStatus: overrides.paceStatus ?? "on_pace",
  };
}

function makeEntry(
  overrides: Partial<AccountRunwayForecast> & {
    accountId: string;
    label: string;
    provider: AccountRunwayForecast["provider"];
  },
): AccountRunwayForecast {
  const windows = overrides.windows ?? [];
  const primary = windows[0];
  return {
    accountId: overrides.accountId,
    label: overrides.label,
    provider: overrides.provider,
    ...(overrides.poolId ? { poolId: overrides.poolId } : {}),
    ...(overrides.poolLabel ? { poolLabel: overrides.poolLabel } : {}),
    billingKind: overrides.billingKind ?? "subscription",
    health: overrides.health ?? "healthy",
    ...(overrides.primaryWindowKind
      ? { primaryWindowKind: overrides.primaryWindowKind }
      : primary
        ? { primaryWindowKind: primary.kind }
        : {}),
    remainingFraction:
      overrides.remainingFraction !== undefined
        ? overrides.remainingFraction
        : (primary?.remainingFraction ?? null),
    hoursUntilReset:
      overrides.hoursUntilReset !== undefined
        ? overrides.hoursUntilReset
        : (primary?.hoursUntilReset ?? null),
    projectedHoursToExhaustion:
      overrides.projectedHoursToExhaustion !== undefined
        ? overrides.projectedHoursToExhaustion
        : (primary?.projectedHoursToExhaustion ?? null),
    projectedRemainingAtReset:
      overrides.projectedRemainingAtReset !== undefined
        ? overrides.projectedRemainingAtReset
        : (primary?.projectedRemainingAtReset ?? null),
    burnRateFractionPerHour:
      overrides.burnRateFractionPerHour ?? primary?.burnRateFractionPerHour ?? 0,
    paceStatus: overrides.paceStatus ?? primary?.paceStatus ?? "on_pace",
    recentUsage: overrides.recentUsage ?? {
      windowHours: 24,
      turns: 10,
      totalTokens: 100_000,
      estimatedCostUsd: 1.2,
      tokensPerHour: 4_166,
      usdPerHour: 0.05,
    },
    windows,
    recommendedAction: overrides.recommendedAction ?? "",
    ...(overrides.shiftTargets ? { shiftTargets: overrides.shiftTargets } : {}),
  };
}

function makeReport(entries: AccountRunwayForecast[], nowMs = BASE_NOW): PoolRunwayReport {
  return {
    capturedAt: new Date(nowMs).toISOString(),
    windowHours: 24,
    entries,
    summary: {
      surplusExpiringCount: entries.filter((e) => e.paceStatus === "surplus_expiring").length,
      onPaceCount: entries.filter((e) => e.paceStatus === "on_pace").length,
      burningFastCount: entries.filter((e) => e.paceStatus === "burning_fast").length,
      exhaustedCount: entries.filter((e) => e.paceStatus === "exhausted").length,
      topAction: null,
    },
  };
}

describe("v1.1.0 Pillar 2 — Core Quota Alerting & Threshold Engine", () => {
  it("validates default thresholds, env overrides, alias overrides, and rejects invalid configs", () => {
    expect(DEFAULT_ALERT_THRESHOLDS).toEqual({
      warnRemainingPercent: 20,
      criticalRemainingPercent: 5,
      surplusHoursThreshold: 18,
      surplusMinRemainingPercent: 25,
      reemitCooldownMs: 3_600_000,
    });

    const fromEnv = resolveAlertThresholds(undefined, {
      HEADRACE_ALERT_WARN_PERCENT: "25",
      HEADRACE_ALERT_CRITICAL_PERCENT: "8",
      HEADRACE_ALERT_SURPLUS_HOURS: "12",
      HEADRACE_ALERT_SURPLUS_MIN_PERCENT: "30",
      HEADRACE_ALERT_REEMIT_COOLDOWN_MS: "600000",
    });
    expect(fromEnv).toEqual({
      warnRemainingPercent: 25,
      criticalRemainingPercent: 8,
      surplusHoursThreshold: 12,
      surplusMinRemainingPercent: 30,
      reemitCooldownMs: 600_000,
    });

    const fromAliases = resolveAlertThresholds({
      warnPercent: 30,
      criticalPercent: 10,
      surplusHours: 24,
    });
    expect(fromAliases.warnRemainingPercent).toBe(30);
    expect(fromAliases.criticalRemainingPercent).toBe(10);
    expect(fromAliases.surplusHoursThreshold).toBe(24);

    expect(() =>
      resolveAlertThresholds({ warnRemainingPercent: 10, criticalRemainingPercent: 10 }),
    ).toThrow(/strictly less/i);
    expect(() =>
      resolveAlertThresholds({ warnRemainingPercent: 10, criticalRemainingPercent: 15 }),
    ).toThrow(/strictly less/i);
    expect(() => resolveAlertThresholds({ warnRemainingPercent: 0 })).toThrow(/between 1 and 99/i);
    expect(() => resolveAlertThresholds({ surplusHoursThreshold: 200 })).toThrow(/1 and 168/i);
    expect(() => resolveAlertThresholds({ reemitCooldownMs: -1 })).toThrow(/reemitCooldownMs/i);
  });

  it("validates alert IDs strictly against traversal and prototype pollution", () => {
    expect(assertSafeAlertId("alrt_0123abcd4567")).toBe("alrt_0123abcd4567");
    for (const bad of [
      "",
      " ",
      "..",
      "../etc/passwd",
      "a/b",
      "__proto__",
      "constructor",
      "bad\nid",
    ]) {
      expect(() => assertSafeAlertId(bad)).toThrow();
    }
  });

  it("detects all 5 alert kinds including burning_fast <2h runway critical and ignores disabled/api_payg/windowless local_free", () => {
    const report = makeReport([
      makeEntry({
        accountId: "claude-warn",
        label: "Claude Warn",
        provider: "anthropic",
        windows: [makeWindow({ kind: "weekly", remainingFraction: 0.18, hoursUntilReset: 48 })],
      }),
      makeEntry({
        accountId: "claude-crit-pct",
        label: "Claude Crit Pct",
        provider: "anthropic",
        windows: [makeWindow({ kind: "weekly", remainingFraction: 0.04, hoursUntilReset: 48 })],
      }),
      makeEntry({
        accountId: "codex-burn-fast",
        label: "Codex Burn Fast",
        provider: "openai",
        windows: [
          makeWindow({
            kind: "burst_5h",
            remainingFraction: 0.3,
            hoursUntilReset: 4,
            projectedHoursToExhaustion: 1.2,
            paceStatus: "burning_fast",
          }),
        ],
      }),
      makeEntry({
        accountId: "claude-exhausted",
        label: "Claude Exhausted",
        provider: "anthropic",
        health: "throttled_burst",
        windows: [
          makeWindow({
            kind: "burst_5h",
            remainingFraction: 0.01,
            hoursUntilReset: 2,
            paceStatus: "exhausted",
          }),
        ],
      }),
      makeEntry({
        accountId: "gemini-surplus",
        label: "Gemini Surplus",
        provider: "google",
        windows: [
          makeWindow({
            kind: "weekly",
            remainingFraction: 0.72,
            hoursUntilReset: 12,
            projectedRemainingAtReset: 0.65,
            paceStatus: "surplus_expiring",
          }),
        ],
      }),
      // Ignored accounts:
      makeEntry({
        accountId: "disabled-sub",
        label: "Disabled Sub",
        provider: "anthropic",
        health: "disabled",
        windows: [makeWindow({ kind: "weekly", remainingFraction: 0.01, paceStatus: "exhausted" })],
      }),
      makeEntry({
        accountId: "openrouter-payg",
        label: "OpenRouter PAYG",
        provider: "openrouter",
        billingKind: "api_payg",
        windows: [
          makeWindow({ kind: "credits", remainingFraction: 0.01, paceStatus: "exhausted" }),
        ],
      }),
      makeEntry({
        accountId: "ollama-local",
        label: "Ollama Local",
        provider: "local",
        billingKind: "local_free",
        windows: [],
      }),
    ]);

    const res = evaluateRunwayAlerts(report, null, DEFAULT_ALERT_THRESHOLDS, BASE_NOW);
    const byAcc = new Map(res.activeAlerts.map((a) => [a.accountId, a]));

    expect(byAcc.get("claude-warn")?.kind).toBe("low_quota_warning");
    expect(byAcc.get("claude-warn")?.severity).toBe("warning");
    expect(byAcc.get("claude-crit-pct")?.kind).toBe("low_quota_critical");
    expect(byAcc.get("claude-crit-pct")?.severity).toBe("critical");
    expect(byAcc.get("codex-burn-fast")?.kind).toBe("low_quota_critical");
    expect(byAcc.get("codex-burn-fast")?.severity).toBe("critical");
    expect(byAcc.get("claude-exhausted")?.kind).toBe("quota_exhausted");
    expect(byAcc.get("claude-exhausted")?.severity).toBe("critical");
    expect(byAcc.get("gemini-surplus")?.kind).toBe("surplus_expiring");
    expect(byAcc.get("gemini-surplus")?.severity).toBe("info");
    expect(byAcc.get("gemini-surplus")?.message).toContain("Use it before you lose it");
    expect(byAcc.get("gemini-surplus")?.message).toContain("headrace/drain_first");

    expect(byAcc.has("disabled-sub")).toBe(false);
    expect(byAcc.has("openrouter-payg")).toBe(false);
    expect(byAcc.has("ollama-local")).toBe(false);
    expect(res.notifyTransitions).toHaveLength(5);

    // Now test reset_recovered when claude-exhausted rolls over to 100% healthy!
    const recoveredReport = makeReport(
      [
        makeEntry({
          accountId: "claude-exhausted",
          label: "Claude Exhausted",
          provider: "anthropic",
          health: "healthy",
          windows: [
            makeWindow(
              {
                kind: "burst_5h",
                remainingFraction: 1,
                hoursUntilReset: 5,
                paceStatus: "on_pace",
              },
              BASE_NOW + 3 * HOUR_MS,
            ),
          ],
        }),
      ],
      BASE_NOW + 3 * HOUR_MS,
    );
    const recRes = evaluateRunwayAlerts(
      recoveredReport,
      res.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 3 * HOUR_MS,
    );
    const recAlert = recRes.activeAlerts.find((a) => a.accountId === "claude-exhausted");
    expect(recAlert?.kind).toBe("reset_recovered");
    expect(recAlert?.severity).toBe("info");
    expect(recRes.notifyTransitions.some((t) => t.type === "alert_recovered")).toBe(true);
    expect(
      recRes.state.history.some((h) => h.kind === "quota_exhausted" && h.status === "resolved"),
    ).toBe(true);
  });

  it("tracks dual-pool Antigravity (gemini vs 3p) alerts completely independently", () => {
    const accounts: AccountRecord[] = [
      {
        id: "antigravity-host",
        label: "Antigravity (Host)",
        provider: "antigravity",
        planName: "Ultra",
        billingKind: "subscription",
        adapterKind: "agy_cli",
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
        },
        models: ["gemini-4-neon-high", "claude-4-6-sonnet"],
        maxConcurrency: 4,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: new Date(BASE_NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.85,
              windowDurationMs: 7 * 24 * HOUR_MS,
              resetsAt: new Date(BASE_NOW + 10 * HOUR_MS).toISOString(),
            },
            {
              kind: "burst_5h",
              poolId: "3p",
              remainingFraction: 0.01,
              windowDurationMs: 5 * HOUR_MS,
              resetsAt: new Date(BASE_NOW + 3 * HOUR_MS).toISOString(),
            },
          ],
        },
      },
    ];

    const runway = computePoolRunwayReport({ accounts, nowMs: BASE_NOW });
    const res = evaluateRunwayAlerts(runway, null, DEFAULT_ALERT_THRESHOLDS, BASE_NOW, {
      accounts,
    });

    expect(res.activeAlerts).toHaveLength(2);
    const geminiAlert = res.activeAlerts.find((a) => a.poolId === "gemini");
    const thirdPartyAlert = res.activeAlerts.find((a) => a.poolId === "3p");

    expect(geminiAlert?.episodeKey).toBe("antigravity-host:gemini:weekly");
    expect(geminiAlert?.kind).toBe("surplus_expiring");
    expect(thirdPartyAlert?.episodeKey).toBe("antigravity-host:3p:burst_5h");
    expect(thirdPartyAlert?.kind).toBe("quota_exhausted");
  });

  it("deduplicates repeat 5-min ticks and escalates across prior acknowledgments (warn -> critical -> exhausted)", () => {
    const resetsAt = new Date(BASE_NOW + 48 * HOUR_MS).toISOString();
    const tick = (
      pct: number,
      paceStatus: RunwayPaceStatus,
      health: AccountHealthState = "healthy",
      offsetMin = 0,
    ) =>
      makeReport(
        [
          makeEntry({
            accountId: "claude-1",
            label: "Claude Max #1",
            provider: "anthropic",
            health,
            windows: [
              makeWindow(
                {
                  kind: "weekly",
                  remainingFraction: pct / 100,
                  resetsAt,
                  hoursUntilReset: 48 - offsetMin / 60,
                  paceStatus,
                },
                BASE_NOW + offsetMin * 60_000,
              ),
            ],
          }),
        ],
        BASE_NOW + offsetMin * 60_000,
      );

    // 1. Trigger warning at 18%
    const r1 = evaluateRunwayAlerts(
      tick(18, "on_pace", "healthy", 0),
      null,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW,
    );
    expect(r1.activeAlerts).toHaveLength(1);
    expect(r1.activeAlerts[0]?.kind).toBe("low_quota_warning");
    expect(r1.notifyTransitions).toHaveLength(1);
    const warnId = r1.activeAlerts[0]?.id ?? "";

    // 2. Repeat 5-min tick at 16%: deduplicated, zero notifications, occurrenceCount = 2
    const r2 = evaluateRunwayAlerts(
      tick(16, "on_pace", "healthy", 5),
      r1.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 5 * 60_000,
    );
    expect(r2.activeAlerts).toHaveLength(1);
    expect(r2.activeAlerts[0]?.id).toBe(warnId);
    expect(r2.activeAlerts[0]?.occurrenceCount).toBe(2);
    expect(r2.transitions).toHaveLength(0);
    expect(r2.notifyTransitions).toHaveLength(0);

    // 3. Operator acknowledges warning; another 5-min tick at 12% preserves ack & emits 0 notifications
    const acked = acknowledgeAlertInState(r2.state, warnId, BASE_NOW + 6 * 60_000);
    expect(acked.changed).toBe(true);
    expect(acked.alert?.status).toBe("acknowledged");

    const r3 = evaluateRunwayAlerts(
      tick(12, "on_pace", "healthy", 10),
      acked.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 10 * 60_000,
    );
    expect(r3.activeAlerts[0]?.id).toBe(warnId);
    expect(r3.activeAlerts[0]?.status).toBe("acknowledged");
    expect(r3.notifyTransitions).toHaveLength(0);

    // 4. Escalation to critical (4%): supersedes acked warning & re-notifies!
    const r4 = evaluateRunwayAlerts(
      tick(4, "burning_fast", "healthy", 15),
      r3.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 15 * 60_000,
    );
    expect(r4.activeAlerts).toHaveLength(1);
    const critAlert = r4.activeAlerts[0];
    expect(critAlert?.kind).toBe("low_quota_critical");
    expect(critAlert?.status).toBe("active");
    expect(critAlert?.id).not.toBe(warnId);
    expect(r4.notifyTransitions).toHaveLength(1);
    expect(r4.notifyTransitions[0]?.type).toBe("alert_escalated");
    expect(r4.notifyTransitions[0]?.previousAlertId).toBe(warnId);
    expect(r4.state.history.find((h) => h.id === warnId)?.supersededById).toBe(critAlert?.id);

    // 5. Ack critical, then escalate to exhausted (0%): supersedes acked critical & re-notifies!
    const ackedCrit = acknowledgeAlertInState(
      r4.state,
      critAlert?.id ?? "",
      BASE_NOW + 16 * 60_000,
    );
    const r5 = evaluateRunwayAlerts(
      tick(0, "exhausted", "throttled_weekly", 20),
      ackedCrit.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 20 * 60_000,
    );
    expect(r5.activeAlerts).toHaveLength(1);
    expect(r5.activeAlerts[0]?.kind).toBe("quota_exhausted");
    expect(r5.activeAlerts[0]?.status).toBe("active");
    expect(r5.notifyTransitions).toHaveLength(1);
    expect(r5.notifyTransitions[0]?.type).toBe("alert_escalated");
    expect(r5.notifyTransitions[0]?.previousKind).toBe("low_quota_critical");
  });

  it("emits non-notifying transition events on partial shortage de-escalation (critical -> warning and exhausted -> warning)", () => {
    const resetsAt = new Date(BASE_NOW + 24 * HOUR_MS).toISOString();

    // 1. Trigger low_quota_critical via burning_fast (<2h runway) at 12% remaining
    const critReport = makeReport(
      [
        makeEntry({
          accountId: "claude-deesc",
          label: "Claude De-escalate",
          provider: "anthropic",
          health: "healthy",
          windows: [
            makeWindow({
              kind: "weekly",
              remainingFraction: 0.12,
              resetsAt,
              hoursUntilReset: 24,
              projectedHoursToExhaustion: 1.2,
              paceStatus: "burning_fast",
            }),
          ],
        }),
      ],
      BASE_NOW,
    );
    const rCrit = evaluateRunwayAlerts(critReport, null, DEFAULT_ALERT_THRESHOLDS, BASE_NOW);
    expect(rCrit.activeAlerts).toHaveLength(1);
    const critId = rCrit.activeAlerts[0]?.id ?? "";
    expect(rCrit.activeAlerts[0]?.kind).toBe("low_quota_critical");
    expect(rCrit.notifyTransitions).toHaveLength(1);

    // 2. Burn rate slows down -> partial de-escalation to low_quota_warning at 12% remaining
    const warnTime = BASE_NOW + 10 * 60_000;
    const warnReport = makeReport(
      [
        makeEntry({
          accountId: "claude-deesc",
          label: "Claude De-escalate",
          provider: "anthropic",
          health: "healthy",
          windows: [
            makeWindow(
              {
                kind: "weekly",
                remainingFraction: 0.12,
                resetsAt,
                hoursUntilReset: 23.8,
                projectedHoursToExhaustion: 12,
                paceStatus: "on_pace",
              },
              warnTime,
            ),
          ],
        }),
      ],
      warnTime,
    );
    const rWarn = evaluateRunwayAlerts(warnReport, rCrit.state, DEFAULT_ALERT_THRESHOLDS, warnTime);
    expect(rWarn.activeAlerts).toHaveLength(1);
    const downgradedWarn = rWarn.activeAlerts[0];
    expect(downgradedWarn?.kind).toBe("low_quota_warning");
    expect(downgradedWarn?.status).toBe("active");
    expect(downgradedWarn?.id).not.toBe(critId);
    expect(rWarn.notifyTransitions).toHaveLength(0);
    expect(rWarn.transitions).toHaveLength(2);
    expect(rWarn.transitions[0]).toMatchObject({
      type: "alert_resolved",
      previousAlertId: critId,
      previousKind: "low_quota_critical",
      shouldNotify: false,
    });
    expect(rWarn.transitions[0]?.alert.id).toBe(critId);
    expect(rWarn.transitions[0]?.alert.status).toBe("resolved");
    expect(rWarn.transitions[0]?.alert.supersededById).toBe(downgradedWarn?.id);
    expect(rWarn.transitions[1]).toMatchObject({
      type: "alert_triggered",
      previousAlertId: critId,
      previousKind: "low_quota_critical",
      shouldNotify: false,
    });
    expect(rWarn.transitions[1]?.alert.id).toBe(downgradedWarn?.id);
    expect(rWarn.state.history.find((h) => h.id === critId)?.supersededById).toBe(
      downgradedWarn?.id,
    );
    // Stale critical ID cannot be acked, while the newly emitted warning ID can
    expect(acknowledgeAlertInState(rWarn.state, critId, warnTime + 1000).found).toBe(false);
    expect(
      acknowledgeAlertInState(rWarn.state, downgradedWarn?.id ?? "", warnTime + 1000).changed,
    ).toBe(true);

    // 3. quota_exhausted -> low_quota_warning (preserving prior acknowledgment within same window)
    const exhTime = BASE_NOW + 20 * 60_000;
    const exhReport = makeReport(
      [
        makeEntry({
          accountId: "claude-deesc",
          label: "Claude De-escalate",
          provider: "anthropic",
          health: "throttled_weekly",
          windows: [
            makeWindow(
              {
                kind: "weekly",
                remainingFraction: 0.01,
                resetsAt,
                hoursUntilReset: 23.6,
                paceStatus: "exhausted",
              },
              exhTime,
            ),
          ],
        }),
      ],
      exhTime,
    );
    const rExh = evaluateRunwayAlerts(exhReport, rWarn.state, DEFAULT_ALERT_THRESHOLDS, exhTime);
    const exhId = rExh.activeAlerts[0]?.id ?? "";
    expect(rExh.activeAlerts[0]?.kind).toBe("quota_exhausted");
    const ackedExh = acknowledgeAlertInState(rExh.state, exhId, exhTime + 60_000);
    expect(ackedExh.changed).toBe(true);

    const deescExhTime = BASE_NOW + 30 * 60_000;
    const deescExhReport = makeReport(
      [
        makeEntry({
          accountId: "claude-deesc",
          label: "Claude De-escalate",
          provider: "anthropic",
          health: "healthy",
          windows: [
            makeWindow(
              {
                kind: "weekly",
                remainingFraction: 0.14,
                resetsAt,
                hoursUntilReset: 23.5,
                paceStatus: "on_pace",
              },
              deescExhTime,
            ),
          ],
        }),
      ],
      deescExhTime,
    );
    const rDeescExh = evaluateRunwayAlerts(
      deescExhReport,
      ackedExh.state,
      DEFAULT_ALERT_THRESHOLDS,
      deescExhTime,
    );
    expect(rDeescExh.activeAlerts).toHaveLength(1);
    const warnFromExh = rDeescExh.activeAlerts[0];
    expect(warnFromExh?.kind).toBe("low_quota_warning");
    expect(warnFromExh?.id).not.toBe(exhId);
    expect(warnFromExh?.status).toBe("acknowledged");
    expect(warnFromExh?.acknowledgedAt).toBe(ackedExh.alert?.acknowledgedAt);
    expect(rDeescExh.notifyTransitions).toHaveLength(0);
    expect(rDeescExh.transitions).toHaveLength(2);
    expect(rDeescExh.transitions[0]).toMatchObject({
      type: "alert_resolved",
      previousAlertId: exhId,
      previousKind: "quota_exhausted",
      shouldNotify: false,
    });
    expect(rDeescExh.transitions[1]).toMatchObject({
      type: "alert_triggered",
      previousAlertId: exhId,
      previousKind: "quota_exhausted",
      shouldNotify: false,
    });
    expect(rDeescExh.transitions[1]?.alert.id).toBe(warnFromExh?.id);
  });

  it("fires surplus_expiring once per resetsAt window and re-fires on the next rolled-over window", () => {
    const firstReset = new Date(BASE_NOW + 12 * HOUR_MS).toISOString();
    const secondReset = new Date(BASE_NOW + 180 * HOUR_MS).toISOString();

    const makeSurplus = (resetsAt: string, hoursUntilReset: number, nowMs: number) =>
      makeReport(
        [
          makeEntry({
            accountId: "codex-pro",
            label: "Codex Pro",
            provider: "openai",
            windows: [
              makeWindow(
                {
                  kind: "weekly",
                  remainingFraction: 0.6,
                  resetsAt,
                  hoursUntilReset,
                  projectedRemainingAtReset: 0.55,
                  paceStatus: "surplus_expiring",
                },
                nowMs,
              ),
            ],
          }),
        ],
        nowMs,
      );

    // First detection in window 1 -> fires once
    const s1 = evaluateRunwayAlerts(
      makeSurplus(firstReset, 12, BASE_NOW),
      null,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW,
    );
    expect(s1.notifyTransitions).toHaveLength(1);
    expect(s1.activeAlerts[0]?.kind).toBe("surplus_expiring");

    // Repeated tick 30 minutes later in SAME window -> deduplicated, 0 notifications
    const s2 = evaluateRunwayAlerts(
      makeSurplus(firstReset, 11.5, BASE_NOW + 30 * 60_000),
      s1.state,
      DEFAULT_ALERT_THRESHOLDS,
      BASE_NOW + 30 * 60_000,
    );
    expect(s2.notifyTransitions).toHaveLength(0);
    expect(s2.activeAlerts).toHaveLength(1);
    expect(s2.activeAlerts[0]?.occurrenceCount).toBe(2);

    // Next week's expiring window (new resetsAt) -> fires once again!
    const nextWeekNow = BASE_NOW + 168 * HOUR_MS;
    const s3 = evaluateRunwayAlerts(
      makeSurplus(secondReset, 12, nextWeekNow),
      s2.state,
      DEFAULT_ALERT_THRESHOLDS,
      nextWeekNow,
    );
    expect(s3.notifyTransitions).toHaveLength(1);
    expect(s3.activeAlerts).toHaveLength(1);
    expect(s3.activeAlerts[0]?.resetsAt).toBe(secondReset);
  });

  it("persists state atomically at 0600, preserves acks across reload, bounds history to 200, and scrubs PII/secrets/paths", () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    const dirtyReport = makeReport([
      makeEntry({
        accountId: "claude-dirty",
        label: "alice@example.com sk-ant-api03-1234567890abcdefghijklmnop /Users/alice/secret",
        provider: "anthropic",
        recommendedAction:
          "Inspect /Users/alice/.claude/auth.json for sk-proj-99998888777766665555",
        windows: [makeWindow({ kind: "weekly", remainingFraction: 0.12, hoursUntilReset: 24 })],
      }),
    ]);

    const engine1 = new QuotaAlertEngine({ store });
    const res1 = engine1.evaluate(dirtyReport, { nowMs: BASE_NOW });
    expect(res1.activeAlerts).toHaveLength(1);
    const firstAlert = res1.activeAlerts[0];
    expect(firstAlert).toBeDefined();
    if (!firstAlert) return;
    const alertId = firstAlert.id;

    // Check strict PII/secret/path scrubbing in memory AND on disk
    const projected = projectSafeAlert(projectSafeAlertRecord(firstAlert, home), home);
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain("sk-proj-9999");
    expect(serialized).not.toContain("/Users/alice");

    const filePath = resolveAlertStatePath(store);
    expect(fs.existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }

    // Acknowledge and simulate daemon restart (fresh QuotaAlertEngine from store)
    const ackRes = engine1.acknowledge(alertId, BASE_NOW + 60_000);
    expect(ackRes.changed).toBe(true);

    const engine2 = new QuotaAlertEngine({ store });
    const res2 = engine2.evaluate(dirtyReport, { nowMs: BASE_NOW + 5 * 60_000 });
    expect(res2.activeAlerts).toHaveLength(1);
    expect(res2.activeAlerts[0]?.id).toBe(alertId);
    expect(res2.activeAlerts[0]?.status).toBe("acknowledged");
    expect(res2.notifyTransitions).toHaveLength(0);

    // Verify bounded history cap (200) on save/load & safe state projection
    const loaded = loadAlertStateFromStore(store);
    const baseHistAlert = res2.activeAlerts[0];
    expect(baseHistAlert).toBeDefined();
    if (!baseHistAlert) return;
    const bigHistory = Array.from({ length: 240 }, (_, i) => ({
      ...baseHistAlert,
      id: `alrt_hist_${i}`,
      status: "resolved" as const,
      resolvedAt: new Date(BASE_NOW + i * 1000).toISOString(),
    }));
    saveAlertStateToStore(store, { ...loaded, history: bigHistory });
    const reloaded = projectSafeAlertState(loadAlertStateFromStore(store), home);
    expect(reloaded.history).toHaveLength(MAX_ALERT_HISTORY);
    expect(reloaded.history[0]?.id).toBe("alrt_hist_40");

    // Verify ackAll + payload filters + table formatting
    const ackAllRes = acknowledgeAllAlertsInState(res1.state, BASE_NOW + 120_000);
    expect(ackAllRes.acknowledgedCount).toBe(1);
    const payload = projectSafeAlertsPayload(ackAllRes.state, { status: "acknowledged" });
    expect(payload.alerts).toHaveLength(1);
    const table = formatAlertsTable(payload, { homeDir: home });
    expect(table).toContain(alertId);
    expect(table).toContain("WARNING");
    expect(table).not.toContain("alice@example.com");
  });
});
