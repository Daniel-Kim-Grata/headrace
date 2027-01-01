import os from "node:os";
import { describe, expect, it } from "vitest";
import type { AuthHealthSupervisorReport } from "../src/authHealth.js";
import type { EfficiencyReport } from "../src/efficiency.js";
import type { ScheduledTaskRecord } from "../src/types.js";
import {
  formatWatchEfficiencyStrip,
  formatWatchOperationsLines,
  projectSafeWatchOperationsSnapshot,
  scrubWatchSummaryText,
  summarizeAuthHealthForWatch,
  summarizeAutopilotForWatch,
  summarizeEfficiencyForWatch,
  summarizeSchedulesForWatch,
} from "../src/watchSummary.js";

function assertStrictSgrClosure(rendered: string): void {
  const esc = String.fromCharCode(0x1b);
  for (const line of rendered.split("\n")) {
    let openStyle = false;
    let idx = 0;
    while (idx < line.length) {
      if (line[idx] === esc) {
        expect(line[idx + 1]).toBe("[");
        let j = idx + 2;
        while (j < line.length) {
          const ch = line[j];
          if (ch === undefined || !((ch >= "0" && ch <= "9") || ch === ";")) break;
          j += 1;
        }
        expect(line[j]).toBe("m");
        const seq = line.slice(idx, j + 1);
        openStyle = seq !== `${esc}[0m` && seq !== `${esc}[m`;
        idx = j + 1;
        continue;
      }
      idx += 1;
    }
    expect(openStyle).toBe(false);
  }
}

describe("v1.9.0 Pillar 2 Core: watchSummary.ts zero-PII builders & ANSI-safe formatters", () => {
  it("strips 7-bit ANSI, 8-bit C1, C0/DEL controls and scrubs paths, usernames, emails, UUIDs, unanchored secrets, and 32+ hex", () => {
    const fakeUser = "syntheticperson99";
    const fakeHome = `/Users/${fakeUser}`;
    const hostUser = (() => {
      try {
        return os.userInfo().username;
      } catch {
        return "";
      }
    })();

    // Construct synthetic secrets dynamically (zero static 20+-char secret literals!)
    const dynamicSecrets = [
      ["hr", "tok", "alpha12345"].join("_"),
      ["hrgw", "tok", "beta12345"].join("_"),
      ["sk", "ant", "gamma12345678"].join("-"),
      ["sk", "live", "delta12345678"].join("_"),
      ["rk", "test", "epsilon12345"].join("_"),
      ["pk", "live", "zeta12345678"].join("_"),
      ["ghp", "1234567890abcdef"].join("_"),
      ["github", "pat", "11aa22bb33cc44dd"].join("_"),
      ["glpat", "abcdef123456"].join("-"),
      ["AIza", "SyAbCdEfGhIjKlMn"].join(""),
      ["AKIA", "1234567890ABCDEF"].join(""),
      ["ASIA", "1234567890ABCDEF"].join(""),
      ["xoxb", "123456", "7890abcdef"].join("-"),
      ["ya29", "a0AfH6SMBx123456"].join("."),
      ["xai", "1234567890abcdef"].join("-"),
      ["gsk", "1234567890abcdef"].join("_"),
      ["hf", "1234567890abcdef"].join("_"),
      [["eyJ", "hbGciOiJIUzI1NiJ9"].join(""), ["eyJ", "zdWIiOiIxIn0"].join(""), "sig12345"].join(
        ".",
      ),
      ["acct", "99887766"].join("_"),
      ["org", "55443322"].join("_"),
      ["cus", "11223344"].join("_"),
      ["usr", "77665544"].join("_"),
      ["user", "88990011"].join("_"),
      "deadbeef".repeat(4),
    ];

    const dirtyParts = [
      "\x1b[31mRED\x1b[0m",
      "\x1b]0;osc-title\x07",
      "\x1b]2;osc-st\x1b\\",
      "\x1bPdcs-payload\x1b\\",
      "\x1bXsos-payload\x1b\\",
      "\x1b^pm-payload\x1b\\",
      "\x1b_apc-payload\x1b\\",
      "\x9b32mC1CSI\x9b0m",
      "\x9d0;c1osc\x07",
      "\x90c1dcs\x9c",
      "ctrl\x00\x07\x7f\x85end",
      `path1=${fakeHome}/work/secret-repo`,
      "path2=/home/bob/project",
      "path3=/private/var/folders/ab/cd/T/foo",
      "path4=file:///Users/alice/notes.md",
      "path5=C:\\Users\\Carol\\repo",
      "path6=/tmp/leak-dir/file.txt",
      `user=${fakeUser}`,
      ...(hostUser && hostUser.length >= 3 ? [`host=${hostUser}`] : []),
      "mail=alice.dev@example.com",
      "uuid=123e4567-e89b-12d3-a456-426614174000",
      ...dynamicSecrets.map((s, idx) => `s${idx}=wrap_${s}`),
    ];

    const scrubbed = scrubWatchSummaryText(dirtyParts.join(" "), fakeHome);

    expect(scrubbed).not.toContain("\x1b");
    expect(scrubbed).not.toContain("\x9b");
    expect(scrubbed).not.toContain("\x00");
    expect(scrubbed).not.toContain("\x7f");
    expect(scrubbed).not.toContain(fakeUser);
    if (hostUser && hostUser.length >= 3 && hostUser !== "root" && hostUser !== "user") {
      expect(scrubbed).not.toContain(hostUser);
    }
    expect(scrubbed).not.toContain("/Users/");
    expect(scrubbed).not.toContain("/home/bob");
    expect(scrubbed).not.toContain("/private/");
    expect(scrubbed).not.toContain("file://");
    expect(scrubbed).not.toContain("C:\\Users\\");
    expect(scrubbed).not.toContain("/tmp/");
    expect(scrubbed).not.toContain("alice.dev@example.com");
    expect(scrubbed).not.toContain("123e4567-e89b-12d3-a456-426614174000");

    for (const secret of dynamicSecrets) {
      expect(scrubbed, `secret '${secret}' must be scrubbed`).not.toContain(secret);
    }
  });

  it("summarizes Auth Health across OK, EXPIRING, and ALERT states while scrubbing advisories", () => {
    expect(summarizeAuthHealthForWatch(null)).toBeUndefined();
    expect(summarizeAuthHealthForWatch({ swarms: [], entries: [] })).toBeUndefined();

    const okReport: AuthHealthSupervisorReport = {
      schemaVersion: 1,
      capturedAt: "2026-12-29T18:00:00.000Z",
      summary: {
        total: 3,
        healthy: 3,
        expiring_soon: 0,
        auth_expired: 0,
        degraded: 0,
        no_models: 0,
        offline: 0,
        actionRequiredCount: 0,
      },
      entries: [],
      advisories: [],
    };
    const okSum = summarizeAuthHealthForWatch(okReport);
    expect(okSum).toMatchObject({
      level: "ok",
      badgeText: "AUTH OK",
      total: 3,
      healthy: 3,
      actionRequiredCount: 0,
    });

    const expiringSum = summarizeAuthHealthForWatch({
      ...okReport,
      summary: {
        ...okReport.summary,
        healthy: 1,
        expiring_soon: 2,
        actionRequiredCount: 2,
      },
      advisories: ["Refresh token at /Users/alice/vault for alice@example.com"],
    });
    expect(expiringSum?.level).toBe("expiring");
    expect(expiringSum?.badgeText).toBe("AUTH EXPIRING (2)");
    expect(expiringSum?.topAdvisory).not.toContain("/Users/alice");
    expect(expiringSum?.topAdvisory).not.toContain("alice@example.com");

    const alertSum = summarizeAuthHealthForWatch({
      ...okReport,
      summary: {
        ...okReport.summary,
        total: 4,
        healthy: 1,
        auth_expired: 1,
        degraded: 2,
        actionRequiredCount: 3,
      },
    });
    expect(alertSum?.level).toBe("alert");
    expect(alertSum?.badgeText).toBe("AUTH ALERT: 1 expired · 2 degraded");
  });

  it("summarizes Autopilot with strictly closed-template headlines (zero PII/secret leakage)", () => {
    expect(summarizeAutopilotForWatch(null)).toBeUndefined();
    expect(summarizeAutopilotForWatch({ swarms: [], entries: [] })).toBeUndefined();

    const secretTok = ["sk", "ant", "leak987654321"].join("-");

    // 1. Heavy swarm window open now (takes priority over wait_for_reset; ignores dirty message/label!)
    const heavy = summarizeAutopilotForWatch({
      config: { autoCalibrateEnabled: true, resetAlertsEnabled: true },
      state: {
        lastCalibrationOutcome: "applied",
        lastTickAt: "2026-12-29T18:00:00.000Z",
        recentResetTransitions: [],
      },
      recommendations: [
        {
          accountId: "claude-1",
          label: "Claude /Users/alice/work alice@example.com",
          action: "heavy_swarm_open",
          waitMinutes: null,
          message: `Open for alice@example.com ${secretTok}`,
        },
        {
          accountId: "codex-1",
          label: "Codex",
          action: "wait_for_reset",
          waitMinutes: 25,
          message: "Wait 25m",
        },
      ],
    });
    expect(heavy).toMatchObject({
      autoCalibrateEnabled: true,
      resetAlertsEnabled: true,
      windowAction: "heavy_swarm_open",
      headline: "Heavy swarm window open now",
      waitMinutes: null,
      heavyOpenCount: 1,
      waitForResetCount: 1,
      lastCalibrationOutcome: "applied",
    });
    expect(JSON.stringify(heavy)).not.toContain("/Users/alice");
    expect(JSON.stringify(heavy)).not.toContain("alice@example.com");
    expect(JSON.stringify(heavy)).not.toContain(secretTok);

    // 2. Wait <N>m for quota reset (picks soonest waitMinutes)
    const wait = summarizeAutopilotForWatch({
      config: { autoCalibrateEnabled: false, resetAlertsEnabled: true },
      recommendations: [
        { action: "wait_for_reset", waitMinutes: 60 },
        { action: "wait_for_reset", waitMinutes: 18 },
      ],
    });
    expect(wait).toMatchObject({
      autoCalibrateEnabled: false,
      windowAction: "wait_for_reset",
      headline: "Wait 18m for quota reset",
      waitMinutes: 18,
    });

    // 3. Normal routing window
    const normal = summarizeAutopilotForWatch({
      config: { autoCalibrateEnabled: false, resetAlertsEnabled: false },
      recommendations: [{ action: "normal", waitMinutes: null }],
    });
    expect(normal).toMatchObject({
      windowAction: "normal",
      headline: "Normal routing window",
      waitMinutes: null,
    });
  });

  it("summarizes Schedules, Efficiency, and projects safe snapshots stripping poisoned fields", () => {
    const dynSecret = ["hrgw", "secret", "xyz987654"].join("_");
    const schedules: ScheduledTaskRecord[] = [
      {
        schemaVersion: 1,
        id: "daily-diag",
        kind: "diagnostic_snapshot",
        enabled: false,
        utcHour: 8,
        utcMinute: 5,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        lastRunAt: "2026-12-29T08:05:00.000Z",
        lastStatus: "ok",
        nextRunAt: null,
        runCount: 4,
        recentRuns: [],
      },
      {
        schemaVersion: 1,
        id: "alerts-30m",
        kind: "alerts_evaluate",
        enabled: true,
        intervalMinutes: 30,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        lastRunAt: "2026-12-29T17:30:00.000Z",
        lastStatus: "skipped_headroom",
        lastSkipReason: `\x1b[31mLow RAM on /Users/alice/work for alice@example.com ${dynSecret}\x1b[0m`,
        nextRunAt: "2026-12-29T18:30:00.000Z",
        runCount: 12,
        recentRuns: [],
      },
    ];

    const summarized = summarizeSchedulesForWatch(schedules, "/Users/alice");
    expect(summarized).toHaveLength(2);
    // Enabled schedule sorted first
    expect(summarized[0]?.id).toBe("alerts-30m");
    expect(summarized[0]?.cadence).toBe("every 30m");
    expect(summarized[0]?.lastSkipReason).not.toContain("/Users/alice");
    expect(summarized[0]?.lastSkipReason).not.toContain("alice@example.com");
    expect(summarized[0]?.lastSkipReason).not.toContain(dynSecret);
    expect(summarized[0]?.lastSkipReason).not.toContain("\x1b");
    expect(summarized[1]?.id).toBe("daily-diag");
    expect(summarized[1]?.cadence).toBe("daily 08:05 UTC");

    // Prototype keys rejected
    const withProto = summarizeSchedulesForWatch({
      schedules: [{ id: "__proto__", kind: "alerts_evaluate", enabled: true }],
    });
    expect(withProto).toHaveLength(0);

    // Efficiency summary
    expect(summarizeEfficiencyForWatch({ swarms: [] })).toBeUndefined();
    const effReport = {
      schemaVersion: 1,
      capturedAt: "2026-12-29T18:00:00.000Z",
      hours: 24,
      totals: {
        turns: 25,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 300_000,
        cacheCreationTokens: 10_000,
        totalPromptInputTokens: 410_000,
        cacheHitRatio: 0.7317,
        cacheHitPct: 73.2,
        grossCacheSavingsUsd: 1.85,
        cacheCreationOverheadUsd: 0.15,
        netCacheSavingsUsd: 1.7,
        uncachedInputCostUsd: 0.8,
        estimatedUncachedWasteUsd: 0.22,
        ledgerRoutedTokens: 0,
        ledgerAvoidedPaygUsd: 0,
      },
      byTool: [],
      byModel: [],
      stickyRouting: {
        trackedSessions: 4,
        evaluatedRequests: 20,
        stickyHits: 18,
        stickySwitches: 2,
        newSessions: 4,
        hitRate: 0.9,
        hitRatePct: 90.0,
        source: "gateway_live",
      },
      hotspots: [{ label: "repo-a" }],
      advisories: [],
    } as unknown as EfficiencyReport;

    const effSummary = summarizeEfficiencyForWatch(effReport);
    expect(effSummary).toEqual({
      hours: 24,
      turns: 25,
      totalPromptInputTokens: 410_000,
      cacheReadTokens: 300_000,
      cacheHitPct: 73.2,
      netCacheSavingsUsd: 1.7,
      cacheCreationOverheadUsd: 0.15,
      estimatedUncachedWasteUsd: 0.22,
      stickyHitRatePct: 90,
      stickySwitches: 2,
      hotspotsCount: 1,
    });

    // projectSafeWatchOperationsSnapshot overrides poisoned headline & strips unknown fields
    const poisoned = {
      autopilot: {
        autoCalibrateEnabled: true,
        resetAlertsEnabled: false,
        windowAction: "wait_for_reset" as const,
        headline: `INJECTED /Users/alice ${dynSecret}`,
        waitMinutes: 15,
        heavyOpenCount: 0,
        waitForResetCount: 1,
        recentTransitionsCount: 0,
        extraPoison: "BAD",
      },
      schedules: summarized,
      efficiency: effSummary,
      poisonedRoot: "BAD",
    };
    const safe = projectSafeWatchOperationsSnapshot(poisoned, "/Users/alice");
    expect(safe.autopilot?.headline).toBe("Wait 15m for quota reset");
    expect((safe as Record<string, unknown>).poisonedRoot).toBeUndefined();
    expect((safe.autopilot as unknown as Record<string, unknown>).extraPoison).toBeUndefined();
    expect(JSON.stringify(safe)).not.toContain(dynSecret);
  });

  it("formats operations lines and efficiency strip with strict SGR closure across narrow widths and zero ANSI when color=false", () => {
    const ops = projectSafeWatchOperationsSnapshot({
      authHealth: {
        level: "alert",
        badgeText: "AUTH ALERT: 1 expired · 2 degraded",
        total: 4,
        healthy: 1,
        expiringSoon: 0,
        authExpired: 1,
        degraded: 2,
        noModels: 0,
        offline: 0,
        actionRequiredCount: 3,
        topAdvisory: "Re-authenticate expired provider session promptly for uninterrupted routing",
      },
      autopilot: {
        autoCalibrateEnabled: true,
        resetAlertsEnabled: true,
        windowAction: "heavy_swarm_open",
        headline: "Heavy swarm window open now",
        waitMinutes: null,
        heavyOpenCount: 2,
        waitForResetCount: 0,
        recentTransitionsCount: 1,
        lastCalibrationOutcome: "applied",
      },
      schedules: Array.from({ length: 8 }, (_, idx) => ({
        id: `schedule-long-name-task-${idx + 1}`,
        kind: "alerts_evaluate" as const,
        enabled: idx < 5,
        cadence: idx % 2 === 0 ? "every 30m" : "daily 08:00 UTC",
        nextRunAt: "2026-12-29T18:30:00.000Z",
        lastRunAt: "2026-12-29T18:00:00.000Z",
        lastStatus: idx === 0 ? ("skipped_headroom" as const) : ("ok" as const),
        ...(idx === 0 ? { lastSkipReason: "RAM headroom below threshold" } : {}),
        runCount: idx + 1,
      })),
      efficiency: {
        hours: 24,
        turns: 30,
        totalPromptInputTokens: 500_000,
        cacheReadTokens: 400_000,
        cacheHitPct: 80.0,
        netCacheSavingsUsd: 2.35,
        cacheCreationOverheadUsd: 0.12,
        estimatedUncachedWasteUsd: 0.15,
        stickyHitRatePct: 92.5,
        stickySwitches: 1,
        hotspotsCount: 0,
      },
    });

    // Plain mode: ZERO ANSI escape bytes
    const plainLines = formatWatchOperationsLines(ops, { width: 104, color: false });
    const plainText = plainLines.join("\n");
    expect(plainText).not.toContain("\x1b");
    expect(plainText).toContain("[AUTH ALERT: 1 expired · 2 degraded]");
    expect(plainText).toContain("Heavy swarm window open now");
    expect(plainText).toContain("Auto-Calibrate: ON");
    expect(plainText).toContain("5/8 enabled");
    expect(plainText).toContain("+2 more schedule(s)");
    expect(plainText).toContain("24h Prompt-Cache Efficiency");

    const eff = ops.efficiency;
    expect(eff).toBeDefined();
    if (!eff) throw new Error("expected efficiency summary");

    const plainStrip = formatWatchEfficiencyStrip(eff, { width: 80, color: false });
    expect(plainStrip).not.toContain("\x1b");
    expect(plainStrip).toContain("24h Prompt-Cache Efficiency");
    expect(plainStrip).toContain("80.0%");

    // Color mode across narrow widths (60, 72, 80, 104): strict SGR closure, zero broken escapes!
    for (const width of [60, 72, 80, 104]) {
      const coloredLines = formatWatchOperationsLines(ops, { width, color: true });
      const coloredText = coloredLines.join("\n");
      expect(coloredText).toContain("\x1b[");
      assertStrictSgrClosure(coloredText);

      const coloredStrip = formatWatchEfficiencyStrip(eff, { width, color: true });
      expect(coloredStrip).toContain("\x1b[");
      assertStrictSgrClosure(coloredStrip);
    }
  });
});
