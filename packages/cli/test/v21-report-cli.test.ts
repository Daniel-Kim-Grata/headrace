import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthBroker,
  type ExecutiveReport,
  type ExecutiveReportDrillSummary,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  QuotaTrajectoryTracker,
  appendTelemetryHistoryPoint,
  buildExecutiveReport,
  buildTelemetryHistoryPoint,
  createDemoPool,
  createSchedule,
  saveAlertStateToStore,
  saveGuardrailsConfig,
  upsertNotificationRule,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";
import {
  type OfflineReportDrillContext,
  type ReportCommandIo,
  type ReportOutputMetadata,
  runReportCommand,
  writeReportOutputAtomic,
} from "../src/reportCommand.js";

const NOW = Date.parse("2026-12-30T10:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode });
  fs.chmodSync(filePath, mode);
}

function createCapturingIo(signal?: AbortSignal): {
  io: ReportCommandIo;
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      ...(signal ? { signal } : {}),
    },
  };
}

function makeTelemetryFixture(userHome: string): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 120_000,
        outputTokens: 25_000,
        cacheReadTokens: 700_000,
        cacheCreationTokens: 40_000,
        estimatedCostUsd: 16.5,
        turns: 18,
        windowHours: 24,
      },
    ],
    usageByRepo: [
      {
        repo: "alpha-service",
        turns: 14,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 600_000,
        cacheCreationTokens: 30_000,
        totalTokens: 750_000,
        estimatedCostUsd: 13.5,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
      },
      {
        repo: path.join(userHome, "workspace", "secret-host-path"),
        turns: 4,
        sessions: 1,
        activeSessions: 0,
        stalledSessions: 0,
        inputTokens: 20_000,
        outputTokens: 5_000,
        cacheReadTokens: 100_000,
        cacheCreationTokens: 10_000,
        totalTokens: 135_000,
        estimatedCostUsd: 3.0,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
      },
    ],
    totalEstimatedCostUsd: 16.5,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.1.0 Pillar 3 CLI — headrace report", () => {
  it("fetches JSON and Markdown reports from a loopback gateway with Bearer auth only, maps md -> markdown, and writes --output --json metadata", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-gw-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const authToken = ["hrgw", "reportGwAuth", "1122334455667788"].join("_");
    const adminToken = ["hrgw", "reportGwAdmin", "9988776655443322"].join("_");
    const authTokenFile = path.join(home, "vault", "gateway-auth.token");
    const adminTokenFile = path.join(home, "vault", "gateway-admin.token");
    writeFileMkdir(authTokenFile, `${authToken}\n`, 0o600);
    writeFileMkdir(adminTokenFile, `${adminToken}\n`, 0o600);

    const sampleReport = buildExecutiveReport({
      days: 14,
      nowMs: NOW,
      homeDir: userHome,
      accounts: createDemoPool(NOW),
      telemetry: makeTelemetryFixture(userHome),
    });

    const seenRequests: Array<{
      url: string;
      headers: Record<string, string>;
      redirect?: string;
      hasSignal: boolean;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenRequests.push({
        url,
        headers,
        redirect: init?.redirect,
        hasSignal: Boolean(init?.signal),
      });
      if (url.includes("format=json")) {
        return new Response(JSON.stringify(sampleReport), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        [
          "# Headrace Executive Report",
          "",
          "- **Window:** Last 30 days",
          "- **Overall Health:** Healthy",
          "",
          "## Executive Summary",
        ].join("\n"),
        {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        },
      );
    };

    // 1. Default format (`md` -> HTTP `format=markdown`, default `days=30`) via loopback gateway
    const mdCap = createCapturingIo();
    const mdCode = await runReportCommand({
      positionals: [],
      flags: {
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authTokenFile,
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: mdCap.io,
      deps: {
        fetch: mockFetch,
        watchEnv: { HOME: userHome, HEADRACE_ADMIN_TOKEN: adminToken },
      },
    });
    expect(mdCode).toBe(0);
    expect(mdCap.out.join("\n")).toContain("# Headrace Executive Report");
    expect(seenRequests[0]?.url).toBe("http://127.0.0.1:17842/api/report?days=30&format=markdown");
    expect(seenRequests[0]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(seenRequests[0]?.headers["x-headrace-admin-token"]).toBeUndefined();
    expect(seenRequests[0]?.redirect).toBe("error");
    expect(seenRequests[0]?.hasSignal).toBe(true);

    // 2. JSON fetch (`--days 14 --format json`) via 3-arg overload `runReportCommand(args, flags, helpers)`
    const jsonCap = createCapturingIo();
    const jsonCode = await runReportCommand(
      [],
      {
        days: "14",
        format: "json",
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authTokenFile,
        home,
      },
      {
        store,
        io: jsonCap.io,
        nowMs: NOW,
        deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
      },
    );
    expect(jsonCode).toBe(0);
    expect(seenRequests[1]?.url).toBe("http://127.0.0.1:17842/api/report?days=14&format=json");
    const parsedJson = JSON.parse(jsonCap.out.join("\n")) as ExecutiveReport;
    expect(parsedJson.schemaVersion).toBe(1);
    expect(parsedJson.days).toBe(14);
    expect(parsedJson.subscriptions.units.length).toBeGreaterThan(0);

    // 3. Gateway Markdown written to `--output` with `--json` metadata (`source: "gateway"`)
    const gwOutFile = path.join(outDir, "gateway-report.md");
    const outCap = createCapturingIo();
    const outCode = await runReportCommand({
      positionals: [],
      flags: {
        days: "30",
        format: "md",
        output: gwOutFile,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authTokenFile,
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: outCap.io,
      deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
    });
    expect(outCode).toBe(0);
    expect(fs.statSync(gwOutFile).mode & 0o777).toBe(0o600);
    const meta = JSON.parse(outCap.out.join("\n")) as ReportOutputMetadata;
    const writtenContent = fs.readFileSync(gwOutFile, "utf8");
    expect(meta).toEqual({
      written: path.resolve(gwOutFile),
      format: "markdown",
      days: 30,
      source: "gateway",
      bytes: Buffer.byteLength(writtenContent, "utf8"),
    });
    expect(writtenContent).toContain("# Headrace Executive Report");

    // 4. Malformed gateway JSON fails closed
    const badJsonCap = createCapturingIo();
    const badJsonCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "http://127.0.0.1:17842", format: "json" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: badJsonCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ schemaVersion: 99 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(badJsonCode).toBe(1);
    expect(badJsonCap.err.join("\n")).toContain("invalid executive report JSON payload");

    // 5. Oversized gateway response (> 8 MiB) rejected cleanly (never falls back offline)
    const hugeCap = createCapturingIo();
    const hugeCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "http://127.0.0.1:17842", format: "md" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: hugeCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response("x".repeat(8 * 1024 * 1024 + 128), {
            status: 200,
            headers: { "content-type": "text/markdown" },
          })) as typeof fetch,
      },
    });
    expect(hugeCode).toBe(1);
    expect(hugeCap.err.join("\n")).toContain("limit");

    // 6. Loopback unreachable (ECONNREFUSED) falls back cleanly to offline local synthesis (`source: "local"`)
    store.savePool(createDemoPool(NOW));
    const fallbackOut = path.join(outDir, "fallback-report.md");
    const fallbackCap = createCapturingIo();
    const fallbackCode = await runReportCommand({
      positionals: [],
      flags: { output: fallbackOut, json: true, gateway: "http://127.0.0.1:17842" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: fallbackCap.io,
      deps: {
        nowMs: () => NOW,
        watchEnv: { HOME: userHome },
        collectLocalTelemetry: async () => makeTelemetryFixture(userHome),
        fetch: (async () => {
          const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
          err.cause = { code: "ECONNREFUSED" };
          throw err;
        }) as typeof fetch,
      },
    });
    expect(fallbackCode).toBe(0);
    const fallbackMeta = JSON.parse(fallbackCap.out.join("\n")) as ReportOutputMetadata;
    expect(fallbackMeta.source).toBe("local");
    expect(fs.readFileSync(fallbackOut, "utf8")).toContain("# Headrace Executive Report");

    // 7. Redirect rejection and HTTP 401 fail CLOSED (NEVER fall back to offline)
    const redirectCap = createCapturingIo();
    const redirectCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "http://127.0.0.1:17842" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: redirectCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          throw new TypeError("fetch failed: unexpected redirect");
        }) as typeof fetch,
      },
    });
    expect(redirectCode).toBe(1);
    expect(redirectCap.err.join("\n")).toMatch(/redirect/i);

    const authFailCap = createCapturingIo();
    const authFailCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "http://127.0.0.1:17842" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: authFailCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(authFailCode).toBe(1);
    expect(authFailCap.err.join("\n")).toContain("Unauthorized");

    // 8. Auto-discovered loopback vault token when --auth-token-file is omitted
    let autoAuthHeader: string | undefined;
    const autoCap = createCapturingIo();
    const autoCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "http://127.0.0.1:17842", format: "json" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: autoCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async (_url, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          autoAuthHeader = hdrs.authorization;
          return new Response(JSON.stringify(sampleReport), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
      },
    });
    expect(autoCode).toBe(0);
    expect(autoAuthHeader).toBe(`Bearer ${authToken}`);
  });

  it("synthesizes local stores offline (pool, history, guardrails, schedules, alerts, notifications counts, telemetry, and optional runOfflineDrillSummary) with zero webhook/PII leaks", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-offline-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "Users", "alicedev");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const accounts = createDemoPool(NOW);
    store.savePool(accounts);

    // Seed telemetry history points
    for (let d = 3; d >= 0; d -= 1) {
      const pt = buildTelemetryHistoryPoint({
        accounts,
        telemetry: makeTelemetryFixture(userHome),
        source: "auto_sync",
        nowMs: NOW - d * DAY_MS,
        homeDir: userHome,
      });
      await appendTelemetryHistoryPoint(store, pt);
    }

    // Seed guardrails
    await saveGuardrailsConfig(store, {
      enabled: true,
      defaultReserveFloorPct: 15,
      softDailyUsd: 50,
      hardDailyUsd: 100,
      onBudgetExceeded: "downgrade_local",
      nowMs: NOW,
    });

    // Seed a schedule
    await createSchedule(
      store,
      {
        id: "nightly-alerts",
        kind: "alerts_evaluate",
        enabled: true,
        intervalMinutes: 60,
        description: "Evaluate quota alerts hourly",
      },
      { nowMs: NOW, homeDir: userHome },
    );

    // Seed alerts state
    saveAlertStateToStore(store, {
      schemaVersion: 1,
      updatedAt: iso(NOW),
      thresholds: {
        warnRemainingPercent: 20,
        criticalRemainingPercent: 5,
        surplusHoursThreshold: 18,
        surplusMinRemainingPercent: 25,
        reemitCooldownMs: HOUR_MS,
      },
      alerts: [
        {
          id: "alert-warn-1",
          episodeKey: "claude-primary:default:weekly",
          kind: "low_quota_warning",
          severity: "warning",
          status: "active",
          accountId: "claude-primary",
          accountLabel: "Claude Max",
          provider: "anthropic",
          windowKind: "weekly",
          remainingPercent: 18,
          hoursUntilReset: 20,
          projectedHoursToExhaustion: 6,
          projectedRemainingAtResetPercent: 0,
          paceStatus: "burning_fast",
          title: "Low weekly quota",
          message: "Remaining quota dropped below 20%",
          recommendedAction: "Shift background tasks",
          firstTriggeredAt: iso(NOW - HOUR_MS),
          lastSeenAt: iso(NOW),
          occurrenceCount: 1,
        },
      ],
      history: [],
      surplusEmittedByKey: {},
    });

    // Seed notification rule with a synthetic secret webhook URL — MUST NEVER leak into report or drill ctx!
    const secretWebhookToken = ["T000AAA", "B000BBB", "WebhookSecretToken987654"].join("/");
    const webhookUrl = `https://hooks.slack.com/services/${secretWebhookToken}`;
    await upsertNotificationRule(
      store,
      {
        id: "ops-slack",
        enabled: true,
        channel: "webhook",
        events: ["low_quota_critical", "auth_expired"],
        minSeverity: "warning",
        webhookUrl,
        webhookFormat: "slack_text",
      },
      { allowHosts: ["hooks.slack.com"], nowMs: NOW, homeDir: userHome },
    );

    let capturedDrillCtx: OfflineReportDrillContext | undefined;
    const drillSummary: ExecutiveReportDrillSummary = {
      resilienceScore: 84.5,
      grade: "B",
      capturedAt: iso(NOW),
      scenarioCount: 6,
      passedScenarioCount: 5,
      failedScenarioCount: 1,
      survivalRatePct: 83.3,
      faultDomainCount: 3,
      providerCount: 3,
      spofCount: 1,
      spofs: ["Single ZDR-capable account for regulated tasks"],
      coveredTaskClasses: 10,
      totalTaskClasses: 11,
      alertCoverageOk: true,
      alertCoveragePct: 100,
      scoreBreakdown: {
        survival: 41.7,
        redundancy: 18,
        spofFreedom: 11,
        readiness: 13.8,
      },
      topFindings: ["Add a second ZDR account for failover parity."],
    };

    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      collectLocalTelemetry: async () => makeTelemetryFixture(userHome),
    };

    // 1. Offline JSON report with drill helper
    const jsonCap = createCapturingIo();
    const jsonCode = await runReportCommand({
      positionals: [],
      flags: { days: "7", json: true },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: jsonCap.io,
      helpers: {
        runOfflineDrillSummary: (ctx) => {
          capturedDrillCtx = ctx;
          return drillSummary;
        },
      },
      deps,
    });
    expect(jsonCode).toBe(0);
    const jsonRaw = jsonCap.out.join("\n");
    const report = JSON.parse(jsonRaw) as ExecutiveReport;
    expect(report.schemaVersion).toBe(1);
    expect(report.days).toBe(7);
    expect(report.dataSources.hasForecast).toBe(true);
    expect(report.dataSources.hasHistory).toBe(true);
    expect(report.dataSources.hasRepoSpend).toBe(true);
    expect(report.dataSources.hasGuardrails).toBe(true);
    expect(report.dataSources.hasSchedules).toBe(true);
    expect(report.dataSources.hasAlerts).toBe(true);
    expect(report.dataSources.hasNotifications).toBe(true);
    expect(report.dataSources.hasDrill).toBe(true);
    expect(report.spendAndHistory.repoSpend[0]?.repo).toBe("alpha-service");
    expect(report.spendAndHistory.repoSpend.some((r) => r.repo === "unknown")).toBe(true);
    expect(jsonRaw).not.toContain("secret-host-path");
    expect(report.operationsReadiness.guardrails.enabled).toBe(true);
    expect(report.operationsReadiness.scheduler.enabledCount).toBe(1);
    expect(report.operationsReadiness.alerts.warning).toBe(1);
    expect(report.operationsReadiness.notifications.ruleCount).toBe(1);
    expect(report.resilience.resilienceScore).toBe(84.5);
    expect(report.resilience.grade).toBe("B");
    expect(report.executiveSummary.resilienceScore).toBe(84.5);
    expect(report.executiveSummary.resilienceGrade).toBe("B");

    // Verify drill context received SafeNotificationsConfig ONLY (zero raw webhook URL!)
    expect(capturedDrillCtx?.accounts.length).toBe(accounts.length);
    expect(capturedDrillCtx?.notificationsConfig).toBeDefined();
    expect(JSON.stringify(capturedDrillCtx?.notificationsConfig)).not.toContain(secretWebhookToken);
    expect(JSON.stringify(capturedDrillCtx?.notificationsConfig)).not.toContain(webhookUrl);

    // Zero PII / host path / raw webhook URL leaks in JSON output
    expect(jsonRaw).not.toContain(secretWebhookToken);
    expect(jsonRaw).not.toContain("hooks.slack.com");
    expect(jsonRaw).not.toContain(userHome);
    expect(jsonRaw).not.toContain(home);
    expect(jsonRaw).not.toContain("alicedev");

    // 2. Offline Markdown report (default 30d, default md) + resilient degradation if drill helper throws
    const mdCap = createCapturingIo();
    const mdCode = await runReportCommand(
      [],
      { home },
      {
        store,
        io: mdCap.io,
        nowMs: NOW,
        deps,
        runOfflineDrillSummary: () => {
          throw new Error("Simulated drill failure");
        },
      },
    );
    expect(mdCode).toBe(0);
    const mdText = mdCap.out.join("\n");
    expect(mdText).toContain("# Headrace Executive Report");
    expect(mdText).toContain("Last 30 days");
    expect(mdText).toContain("alpha-service");
    expect(mdText).not.toContain(secretWebhookToken);
    expect(mdText).not.toContain("hooks.slack.com");
    expect(mdText).not.toContain(userHome);
    expect(mdText).not.toContain("alicedev");
    expect(mdText).not.toContain("\u001b");
    expect(mdText).not.toContain("\u009b");

    // 3. Clean empty store offline succeeds with exit 0
    const emptyHome = path.join(tmpRoot, "empty-home");
    const emptyStore = new HeadraceStore(emptyHome);
    const emptyCap = createCapturingIo();
    const emptyCode = await runReportCommand({
      positionals: [],
      flags: { days: "90", json: true },
      store: emptyStore,
      homeOverride: emptyHome,
      nowMs: NOW,
      io: emptyCap.io,
      deps: {
        nowMs: () => NOW,
        watchEnv: { HOME: userHome },
        collectLocalTelemetry: async () => ({
          capturedAt: iso(NOW),
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          usageByRepo: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        }),
      },
    });
    expect(emptyCode).toBe(0);
    const emptyReport = JSON.parse(emptyCap.out.join("\n")) as ExecutiveReport;
    expect(emptyReport.days).toBe(90);
    expect(emptyReport.subscriptions.units).toEqual([]);
  });

  it("writes --output / --out atomically with 0600 perms (including macOS /tmp and temp dirs) and refuses symlinks (target, parent, ancestor), directories, FIFOs, and control chars", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-atomic-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      collectLocalTelemetry: async () => makeTelemetryFixture(userHome),
    };

    // 1. Direct writeReportOutputAtomic rejects empty paths & control characters
    expect(() => writeReportOutputAtomic("", "data")).toThrow(/non-empty/i);
    expect(() => writeReportOutputAtomic("   ", "data")).toThrow(/non-empty/i);
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\u0000.md"), "data")).toThrow(
      /control characters/i,
    );
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\n.md"), "data")).toThrow(
      /control characters/i,
    );
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\u001b.md"), "data")).toThrow(
      /control characters/i,
    );
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\u007f.md"), "data")).toThrow(
      /control characters/i,
    );
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\u0085.md"), "data")).toThrow(
      /control characters/i,
    );
    expect(() => writeReportOutputAtomic(path.join(outDir, "bad\u009b.md"), "data")).toThrow(
      /control characters/i,
    );

    // 2. Atomic write via --output creates 0600 file and replaces existing 0644 file with 0600
    const mdOut = path.join(outDir, "exec-report.md");
    fs.writeFileSync(mdOut, "OLD CONTENT", { mode: 0o644 });
    fs.chmodSync(mdOut, 0o644);
    const outCap = createCapturingIo();
    const outCode = await runReportCommand({
      positionals: [],
      flags: { output: mdOut },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: outCap.io,
      deps,
    });
    expect(outCode).toBe(0);
    expect(fs.statSync(mdOut).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(mdOut, "utf8")).toContain("# Headrace Executive Report");

    // 3. Refuse symlink target without modifying underlying real file
    const realTarget = path.join(outDir, "real-target.md");
    fs.writeFileSync(realTarget, "PRESERVED", "utf8");
    const targetLink = path.join(outDir, "target-link.md");
    fs.symlinkSync(realTarget, targetLink);
    const symTargetCap = createCapturingIo();
    const symTargetCode = await runReportCommand({
      positionals: [],
      flags: { output: targetLink },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: symTargetCap.io,
      deps,
    });
    expect(symTargetCode).toBe(1);
    expect(symTargetCap.err.join("\n")).toMatch(/symlink/i);
    expect(fs.readFileSync(realTarget, "utf8")).toBe("PRESERVED");

    // 4. Refuse symlink parent directory
    const realParent = path.join(outDir, "real-parent");
    fs.mkdirSync(realParent, { recursive: true });
    const linkParent = path.join(outDir, "link-parent");
    fs.symlinkSync(realParent, linkParent);
    const symParentCap = createCapturingIo();
    const symParentCode = await runReportCommand({
      positionals: [],
      flags: { output: path.join(linkParent, "report.md") },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: symParentCap.io,
      deps,
    });
    expect(symParentCode).toBe(1);
    expect(symParentCap.err.join("\n")).toMatch(/symlink/i);

    // 5. Refuse symlink ancestor directory (nested real subdir under symlinked ancestor)
    const nestedReal = path.join(realParent, "nested");
    fs.mkdirSync(nestedReal, { recursive: true });
    const symAncestorCap = createCapturingIo();
    const symAncestorCode = await runReportCommand({
      positionals: [],
      flags: { output: path.join(linkParent, "nested", "report.md") },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: symAncestorCap.io,
      deps,
    });
    expect(symAncestorCode).toBe(1);
    expect(symAncestorCap.err.join("\n")).toMatch(/symlink/i);

    // 6. Refuse directory target & missing parent dir
    const dirCap = createCapturingIo();
    expect(
      await runReportCommand({
        positionals: [],
        flags: { output: realParent },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: dirCap.io,
        deps,
      }),
    ).toBe(1);
    expect(dirCap.err.join("\n")).toMatch(/directory/i);

    const missingCap = createCapturingIo();
    expect(
      await runReportCommand({
        positionals: [],
        flags: { output: path.join(outDir, "does-not-exist", "report.md") },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: missingCap.io,
        deps,
      }),
    ).toBe(1);
    expect(missingCap.err.join("\n")).toMatch(/does not exist/i);

    // 7. Refuse FIFO target
    if (process.platform !== "win32") {
      const fifoPath = path.join(outDir, "report.fifo");
      execFileSync("mkfifo", [fifoPath]);
      const fifoCap = createCapturingIo();
      const fifoCode = await runReportCommand({
        positionals: [],
        flags: { output: fifoPath },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: fifoCap.io,
        deps,
      });
      expect(fifoCode).toBe(1);
      expect(fifoCap.err.join("\n")).toMatch(/FIFO|non-regular/i);
    }

    // 8. On macOS, permit direct `/tmp/<file>` write (OS root symlink) while refusing custom symlink under `/tmp`
    if (process.platform === "darwin") {
      const suffix = `${process.pid}-${randomUUID()}`;
      const directTmpFile = `/tmp/headrace-v21-report-${suffix}.md`;
      const tmpSymDir = `/tmp/headrace-v21-symdir-${suffix}`;
      const tmpSymFile = `/tmp/headrace-v21-symfile-${suffix}.md`;
      try {
        const tmpCap = createCapturingIo();
        const tmpCode = await runReportCommand({
          positionals: [],
          flags: { output: directTmpFile },
          store,
          homeOverride: home,
          nowMs: NOW,
          io: tmpCap.io,
          deps,
        });
        expect(tmpCode).toBe(0);
        expect(fs.statSync(directTmpFile).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(directTmpFile, "utf8")).toContain("# Headrace Executive Report");

        fs.symlinkSync(realParent, tmpSymDir);
        expect(() => writeReportOutputAtomic(path.join(tmpSymDir, "r.md"), "x")).toThrow(
          /symlink/i,
        );

        fs.symlinkSync(realTarget, tmpSymFile);
        expect(() => writeReportOutputAtomic(tmpSymFile, "x")).toThrow(/symlink/i);
        expect(fs.readFileSync(realTarget, "utf8")).toBe("PRESERVED");
      } finally {
        fs.rmSync(directTmpFile, { force: true });
        fs.rmSync(tmpSymDir, { force: true });
        fs.rmSync(tmpSymFile, { force: true });
      }
    }

    // Verify ZERO leftover `.headrace-report.tmp.*` files
    expect(fs.readdirSync(outDir).filter((f) => f.includes(".headrace-report.tmp."))).toHaveLength(
      0,
    );
  });

  it("enforces --output/--out conflict, --format md + --json conflict vs --output --json metadata, --help, and invalid --days / flags", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-flags-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      collectLocalTelemetry: async () => makeTelemetryFixture(userHome),
    };

    // 1. --help
    const helpCap = createCapturingIo();
    expect(await runReportCommand([], { help: true }, { store, io: helpCap.io, deps })).toBe(0);
    expect(helpCap.out.join("\n")).toContain("headrace report");

    // 2. Reject mutually exclusive --output + --out
    const conflictOutCap = createCapturingIo();
    expect(
      await runReportCommand({
        positionals: [],
        flags: {
          output: path.join(outDir, "a.md"),
          out: path.join(outDir, "b.md"),
        },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: conflictOutCap.io,
        deps,
      }),
    ).toBe(1);
    expect(conflictOutCap.err.join("\n")).toMatch(/mutually exclusive/i);

    // 3. Reject --format md + --json and --format markdown + --json without --output
    for (const fmt of ["md", "markdown"]) {
      const cap = createCapturingIo();
      expect(
        await runReportCommand({
          positionals: [],
          flags: { format: fmt, json: true },
          store,
          homeOverride: home,
          nowMs: NOW,
          io: cap.io,
          deps,
        }),
      ).toBe(1);
      expect(cap.err.join("\n")).toMatch(/Cannot combine/i);
    }

    // 4. --output + --json (default md format) writes Markdown and emits JSON metadata
    const mdMetaPath = path.join(outDir, "meta-default.md");
    const mdMetaCap = createCapturingIo();
    expect(
      await runReportCommand({
        positionals: [],
        flags: { output: mdMetaPath, json: true, days: "14" },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: mdMetaCap.io,
        deps,
      }),
    ).toBe(0);
    const mdMeta = JSON.parse(mdMetaCap.out.join("\n")) as ReportOutputMetadata;
    const mdDisk = fs.readFileSync(mdMetaPath, "utf8");
    expect(mdMeta).toEqual({
      written: path.resolve(mdMetaPath),
      format: "markdown",
      days: 14,
      source: "local",
      bytes: Buffer.byteLength(mdDisk, "utf8"),
    });
    expect(mdDisk).toContain("# Headrace Executive Report");

    // 5. --format json + --out + --json writes JSON report and emits JSON metadata
    const jsonMetaPath = path.join(outDir, "meta-report.json");
    const jsonMetaCap = createCapturingIo();
    expect(
      await runReportCommand({
        positionals: [],
        flags: { format: "json", out: jsonMetaPath, json: true, days: "7" },
        store,
        homeOverride: home,
        nowMs: NOW,
        io: jsonMetaCap.io,
        deps,
      }),
    ).toBe(0);
    const jsonMeta = JSON.parse(jsonMetaCap.out.join("\n")) as ReportOutputMetadata;
    const jsonDisk = fs.readFileSync(jsonMetaPath, "utf8");
    expect(jsonMeta).toEqual({
      written: path.resolve(jsonMetaPath),
      format: "json",
      days: 7,
      source: "local",
      bytes: Buffer.byteLength(jsonDisk, "utf8"),
    });
    expect((JSON.parse(jsonDisk) as ExecutiveReport).days).toBe(7);

    // 6. Invalid --days, unknown flags, extra positionals, bad format, non-boolean --json
    const invalidCases: Array<{
      positionals?: string[];
      flags: Record<string, string | boolean>;
    }> = [
      { flags: { days: "6" } },
      { flags: { days: "91" } },
      { flags: { days: "0" } },
      { flags: { days: "-5" } },
      { flags: { days: "30.5" } },
      { flags: { days: "abc" } },
      { flags: { days: true } },
      { flags: { format: "yaml" } },
      { flags: { format: "pdf" } },
      { flags: { json: "yes" } },
      { flags: { output: "" } },
      { flags: { out: true } },
      { flags: { output: path.join(outDir, "bad\u001b.md") } },
      { flags: { unknownFlag: true } },
      { positionals: ["unexpected"], flags: {} },
      { flags: { gateway: "javascript:alert(1)" } },
      { flags: { gateway: "file:///etc/passwd" } },
    ];

    for (const tc of invalidCases) {
      const cap = createCapturingIo();
      const code = await runReportCommand({
        positionals: tc.positionals ?? [],
        flags: tc.flags,
        store,
        homeOverride: home,
        nowMs: NOW,
        io: cap.io,
        deps,
      });
      expect(code, `expected exit 1 for ${JSON.stringify(tc)}`).toBe(1);
      expect(cap.err.join("\n").length).toBeGreaterThan(0);
    }
  });

  it("enforces pre-read non-loopback token refusal, strips auth headers on non-loopback, scrubs errors before truncating, and blocks all PII/secret/PEM/ANSI leaks", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-sec-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "Users", "bobowner");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const customAuthToken = ["custom", "gw", "bearer", "secret", "998877665544"].join("-");
    const tokenFile = path.join(home, "vault", "gateway-auth.token");
    writeFileMkdir(tokenFile, `${customAuthToken}\n`, 0o600);

    // 1. Pre-read non-loopback refusal: NEVER reads token file or calls fetch!
    let tokenReaderCalled = false;
    let fetchCalled = false;
    const preReadCap = createCapturingIo();
    const preReadCode = await runReportCommand({
      positionals: [],
      flags: {
        gateway: "https://remote.example.com",
        "auth-token-file": path.join(tmpRoot, "missing-token.txt"),
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: preReadCap.io,
      helpers: {
        readGatewayTokenFile: () => {
          tokenReaderCalled = true;
          return "should-never-be-read";
        },
      },
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          fetchCalled = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(preReadCode).toBe(1);
    expect(tokenReaderCalled).toBe(false);
    expect(fetchCalled).toBe(false);
    expect(preReadCap.err.join("\n")).toContain("non-loopback");
    expect(preReadCap.err.join("\n")).not.toContain(tmpRoot);

    // 2. Non-loopback without --auth-token-file: NEVER attaches env/vault token, enforces redirect:"error",
    //    and scrubs secrets/paths/ANSI BEFORE truncating long raw error bodies!
    const tailSecret = ["hrgw", "LongTailSecretLeak", "9876543210"].join("_");
    const longRawErr = `${"A".repeat(220)} ${tailSecret} \u001b[31m${userHome}/vault\u001b[0m`;
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: string | undefined;
    const remoteCap = createCapturingIo();
    const remoteCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "https://remote.example.com" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: remoteCap.io,
      deps: {
        watchEnv: { HOME: userHome, HEADRACE_GATEWAY_TOKEN: customAuthToken },
        fetch: (async (_url, init) => {
          capturedHeaders = init?.headers as Record<string, string> | undefined;
          capturedRedirect = init?.redirect;
          return new Response(longRawErr, {
            status: 500,
            headers: { "content-type": "text/plain" },
          });
        }) as typeof fetch,
      },
    });
    expect(remoteCode).toBe(1);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedRedirect).toBe("error");
    const remoteErr = remoteCap.err.join("\n");
    expect(remoteErr).not.toContain(tailSecret);
    expect(remoteErr).not.toContain(customAuthToken);
    expect(remoteErr).not.toContain(userHome);
    expect(remoteErr).not.toContain("bobowner");
    expect(remoteErr).not.toContain("\u001b");

    // 3. Non-loopback unreachable MUST fail closed (never silently fall back offline)
    const remoteUnreachCap = createCapturingIo();
    const remoteUnreachCode = await runReportCommand({
      positionals: [],
      flags: { gateway: "https://remote.example.com" },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: remoteUnreachCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
          err.cause = { code: "ECONNREFUSED" };
          throw err;
        }) as typeof fetch,
      },
    });
    expect(remoteUnreachCode).toBe(1);

    // 4. Hostile gateway Markdown response containing tokens, multi-line PEM, webhook URLs,
    //    paths, emails, UUIDs, OS username, and 7-bit/8-bit ANSI sequences -> ALL scrubbed!
    const hrLeak = ["hr", "mdSecret", "1234567890abcdef"].join("_");
    const ghpLeak = ["ghp", "SyntheticLeakToken1234567890"].join("_");
    const ghPatLeak = ["github", "pat", "11SyntheticPat", "9876543210"].join("_");
    const glpatLeak = ["glpat", "SyntheticGitlab123456"].join("-");
    const skAntLeak = ["sk", "ant", "SyntheticAnthropic987654321"].join("-");
    const skProjLeak = ["sk", "proj", "SyntheticOpenAiKey987654321"].join("-");
    const googleKeyLeak = ["AIza", "SyntheticGoogleKey", "1234567890"].join("");
    const awsLeak = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const pemBody = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw", "SyntheticKeyBodyLine"].join("");
    const pemFooter = ["-----END ", "PRIVATE KEY-----"].join("");
    const webhookLeak = [
      "https://hooks.slack.com/services/",
      "T111111/B222222/SecretHookValue99",
    ].join("");
    const osUser = os.userInfo().username;

    const hostileMd = [
      "# Headrace Executive Report",
      "",
      `| Secrets | ${customAuthToken} ${hrLeak} ${ghpLeak} ${ghPatLeak} ${glpatLeak} ${skAntLeak} ${skProjLeak} ${googleKeyLeak} ${awsLeak} |`,
      `| Webhook | ${webhookLeak} |`,
      "| Contact | alice.ops@example.com 550e8400-e29b-41d4-a716-446655440000 |",
      `| Paths | ${path.join(userHome, ".claude.json")} file://${userHome}/secret.txt |`,
      "| ANSI | \u001b[31mRED_TEXT\u001b[0m \u001b]0;osc-title\u0007 \u009b32mC1_TEXT\u009b0m \u009d0;c1-osc\u009c |",
      pemHeader,
      pemBody,
      pemFooter,
      ...(osUser && osUser.length >= 3 ? [`| HostUser | owner=${osUser} |`] : []),
    ].join("\n");

    const mdScrubCap = createCapturingIo();
    const mdScrubCode = await runReportCommand({
      positionals: [],
      flags: {
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": tokenFile,
        format: "md",
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: mdScrubCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(hostileMd, {
            status: 200,
            headers: { "content-type": "text/markdown" },
          })) as typeof fetch,
      },
    });
    expect(mdScrubCode).toBe(0);
    const scrubbedOut = mdScrubCap.out.join("\n");
    expect(scrubbedOut).toContain("# Headrace Executive Report");
    expect(scrubbedOut).toContain("RED_TEXT");
    expect(scrubbedOut).toContain("C1_TEXT");
    for (const forbidden of [
      customAuthToken,
      hrLeak,
      ghpLeak,
      ghPatLeak,
      glpatLeak,
      skAntLeak,
      skProjLeak,
      googleKeyLeak,
      awsLeak,
      pemBody,
      "SecretHookValue99",
      "alice.ops@example.com",
      "550e8400-e29b-41d4-a716-446655440000",
      userHome,
      "bobowner",
      "\u001b",
      "\u009b",
      "\u009d",
      "\u0007",
      "\u009c",
    ]) {
      expect(scrubbedOut).not.toContain(forbidden);
    }
    if (osUser && osUser.length >= 3 && !["root", "user", "node"].includes(osUser.toLowerCase())) {
      expect(scrubbedOut.toLowerCase()).not.toContain(osUser.toLowerCase());
    }

    // 4. Hostile gateway JSON echoing custom Bearer token & webhook URL -> scrubbed via projection
    const taintedReport = buildExecutiveReport({
      days: 30,
      nowMs: NOW,
      homeDir: userHome,
      accounts: createDemoPool(NOW),
    });
    taintedReport.executiveSummary.headline = `Headline ${customAuthToken} ${webhookLeak} ${userHome}/secret`;
    const jsonScrubCap = createCapturingIo();
    const jsonScrubCode = await runReportCommand({
      positionals: [],
      flags: {
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": tokenFile,
        format: "json",
      },
      store,
      homeOverride: home,
      nowMs: NOW,
      io: jsonScrubCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(taintedReport), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(jsonScrubCode).toBe(0);
    const jsonScrubbed = jsonScrubCap.out.join("\n");
    expect(jsonScrubbed).not.toContain(customAuthToken);
    expect(jsonScrubbed).not.toContain("SecretHookValue99");
    expect(jsonScrubbed).not.toContain(userHome);
    expect(jsonScrubbed).not.toContain("bobowner");
  });

  it("offline synthesis on an empty store reports 0 billing units and $0 subscription cost even when helpers.loadHydratedPoolContext is provided", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-empty-offline-");
    const emptyHome = path.join(tmpRoot, "empty-headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const emptyStore = new HeadraceStore(emptyHome);
    const cap = createCapturingIo();

    let loadHydratedCalled = false;
    const code = await runReportCommand({
      positionals: [],
      flags: { json: true },
      store: emptyStore,
      homeOverride: emptyHome,
      nowMs: NOW,
      io: cap.io,
      helpers: {
        loadHydratedPoolContext: (s, ts) => {
          loadHydratedCalled = true;
          const pool = createDemoPool(ts);
          const authBroker = new AuthBroker({ lockDir: s.locksDir });
          const trajectoryTracker = new QuotaTrajectoryTracker();
          trajectoryTracker.recordPool(pool, ts);
          return { pool, authBroker, trajectoryTracker, customModels: {} };
        },
      },
      deps: {
        nowMs: () => NOW,
        watchEnv: { HOME: userHome },
        collectLocalTelemetry: async () => ({
          capturedAt: iso(NOW),
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          usageByRepo: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        }),
      },
    });

    expect(code).toBe(0);
    expect(loadHydratedCalled).toBe(false);
    const report = JSON.parse(cap.out.join("\n")) as ExecutiveReport;
    expect(report.executiveSummary.totalBillingUnits).toBe(0);
    expect(report.executiveSummary.monthlySubscriptionCostUsd).toBe(0);
    expect(report.subscriptions.totals.billingUnitCount).toBe(0);
    expect(report.subscriptions.totals.monthlySubscriptionCostUsd).toBe(0);
    expect(report.subscriptions.units).toEqual([]);
    expect(fs.existsSync(emptyHome)).toBe(false);
  });

  it("runCli offline report wires host headroom, profiles, and buildExecutiveDrillSummary parity", async () => {
    const tmpRoot = makeTempDir("headrace-v21-rpt-cli-drill-parity-");
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    let headroomProbed = false;
    const cap = createCapturingIo();
    const code = await runCli(
      [
        "report",
        "--format",
        "json",
        "--home",
        home,
        "--gateway",
        "http://127.0.0.1:17842",
        "--plist-dir",
        path.join(tmpRoot, "plists"),
      ],
      cap.io,
      {
        nowMs: () => NOW,
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
          err.cause = { code: "ECONNREFUSED" };
          throw err;
        }) as typeof fetch,
        probeHostHeadroom: () => {
          headroomProbed = true;
          return {
            admitted: false,
            reasons: ["Host memory pressure high (free 4%)"],
            snapshot: {
              cpuCount: 8,
              loadAvg1m: 7.5,
              totalMemMb: 16384,
              freeMemMb: 655,
              memoryFreePercent: 4,
              swapTotalMb: 8192,
              swapUsedMb: 7900,
              swapUsedPercent: 96,
              freeDiskGb: 12,
            },
          };
        },
        collectLocalTelemetry: async () => ({
          capturedAt: iso(NOW),
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          usageByRepo: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        }),
      },
    );

    expect(code).toBe(0);
    expect(headroomProbed).toBe(true);
    const report = JSON.parse(cap.out.join("\n")) as ExecutiveReport;
    expect(report.dataSources.hasDrill).toBe(true);
    expect(report.resilience.available).toBe(true);
    expect(report.resilience.scenarioCount).toBeGreaterThanOrEqual(6);
    expect(report.resilience.topFindings.length).toBeGreaterThan(0);
  });
});
