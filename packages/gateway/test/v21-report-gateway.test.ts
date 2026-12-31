import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type AlertsSummary,
  type AuthHealthSupervisorReport,
  type CalibrationReport,
  type EfficiencyReport,
  type ExecutiveReport,
  type ExecutiveReportDrillSummary,
  type ForecastReport,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type NotificationsSummary,
  type QuotaAlertRecord,
  type RepoUsageBreakdown,
  ReportValidationError,
  type ScheduledTaskRecord,
  type TelemetryHistoryPoint,
  appendTelemetryHistoryPoint,
  buildTelemetryHistoryPoint,
  computeForecastReport,
  computeSubscriptionRoiAnalytics,
  createSchedule,
  evaluateGuardrails,
  saveGuardrailsConfig,
  saveNotificationsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthHealthPayload } from "../src/authHealthService.js";
import {
  type ReportHttpHelpers,
  type ReportService,
  type ReportServiceDeps,
  createReportService,
} from "../src/reportService.js";

const BASE_NOW = Date.parse("2026-12-30T09:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const TEST_HOME = "/Users/zoeoperator";

// Dynamically constructed synthetic secrets (zero static secret literals)
const SYNTH_HR_KEY = ["hr", "secret", "key998877"].join("_");
const SYNTH_HRGW_KEY = ["hrgw", "tok", "99887766"].join("_");
const SYNTH_SK_PROJ = ["sk", "proj", "AlphaBetaGamma998877"].join("-");
const SYNTH_SK_ANT = ["sk", "ant", "ApiKeySynth998877"].join("-");
const SYNTH_SK_LIVE = ["sk", "live", "SecretKey998877"].join("_");
const SYNTH_GHP = ["ghp", "SyntheticToken99887766"].join("_");
const SYNTH_GLPAT = ["glpat", "SyntheticGitlab998877"].join("-");
const SYNTH_AIZA = ["AIza", "SyFakeGoogleKey998877"].join("");
const SYNTH_AKIA = ["AKIA", "FAKEKEY99887766"].join("");
const SYNTH_JWT = ["eyJ", "hbGciOiJIUzI1NiJ9"].join("");
const SYNTH_ACCT = ["acct", "9988776655"].join("_");
const SYNTH_UUID = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
const SYNTH_HEX40 = "deadbeef".repeat(5);
const SYNTH_WEBHOOK_URL = [
  "https://hooks.slack.com",
  "services",
  "T00SYNTH00",
  "B00SYNTH00",
  ["SecretHookToken", "99887766"].join(""),
].join("/");
const SYNTH_PEM_BLOCK = [
  ["-----BEGIN ", "PRIVATE", " KEY-----"].join(""),
  ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj", "SyntheticBody"].join(""),
  ["-----END ", "PRIVATE", " KEY-----"].join(""),
].join("\n");
const SYNTH_EMAIL = ["zoe.private", "corp-internal.example"].join("@");
const ANSI_RED = `${String.fromCharCode(0x1b)}[31m`;
const ANSI_RESET = `${String.fromCharCode(0x1b)}[0m`;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function makeTempDir(prefix = "headrace-v21-report-gw-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAccounts(nowMs = BASE_NOW): AccountRecord[] {
  return [
    {
      id: "claude-primary",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "Claude Max 20x",
      planGroup: "anthropic-main",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.62,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 72 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-primary",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai-main",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso(nowMs),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.45,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(nowMs + 48 * HOUR_MS),
          },
        ],
      },
    },
  ];
}

function makeHistoryPoints(nowMs = BASE_NOW): TelemetryHistoryPoint[] {
  const pts: TelemetryHistoryPoint[] = [];
  for (let d = 4; d >= 0; d -= 1) {
    pts.push({
      schemaVersion: 1,
      timestamp: iso(nowMs - d * DAY_MS),
      source: "auto_sync",
      pools: [
        {
          key: "claude-primary",
          accountId: "claude-primary",
          label: "Claude Max #1",
          provider: "anthropic",
          planName: "Claude Max 20x",
          billingKind: "subscription",
          remainingPercent: 60 + d * 6,
          resetsAt: iso(nowMs + 72 * HOUR_MS),
          burnUsd24h: 16,
          turns24h: 22,
          tokens24h: 240_000,
        },
        {
          key: "codex-primary",
          accountId: "codex-primary",
          label: "Codex Pro #1",
          provider: "openai",
          planName: "ChatGPT Pro",
          billingKind: "subscription",
          remainingPercent: 45 + d * 8,
          resetsAt: iso(nowMs + 48 * HOUR_MS),
          burnUsd24h: 12,
          turns24h: 16,
          tokens24h: 180_000,
        },
      ],
      totalBurnUsd24h: 28,
      totalTurns24h: 38,
      totalTokens24h: 420_000,
      ledgerAvoidedPaygUsd: (5 - d) * 10,
      ledgerRescuedSpilloverUsd: (5 - d) * 2.5,
      activeSessions: 2,
      stalledSessions: 0,
    });
  }
  return pts;
}

function makeTelemetryFixture(nowMs = BASE_NOW): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(nowMs),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 80_000,
        outputTokens: 15_000,
        cacheReadTokens: 320_000,
        cacheCreationTokens: 20_000,
        estimatedCostUsd: 9.4,
        turns: 14,
        windowHours: 24,
      },
    ],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 80_000,
        outputTokens: 15_000,
        cacheReadTokens: 320_000,
        cacheCreationTokens: 20_000,
        totalTokens: 435_000,
        estimatedCostUsd: 9.4,
        turns: 14,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: ["claude-opus-4-6"],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 9.4,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

function makeEfficiencyFixture(nowMs = BASE_NOW): EfficiencyReport {
  return {
    schemaVersion: 1,
    capturedAt: iso(nowMs),
    hours: 24,
    totals: {
      turns: 20,
      inputTokens: 100_000,
      outputTokens: 25_000,
      cacheReadTokens: 400_000,
      cacheCreationTokens: 20_000,
      totalPromptInputTokens: 520_000,
      cacheHitPct: 76.9,
      grossCacheSavingsUsd: 5.4,
      cacheCreationOverheadUsd: 0.35,
      netCacheSavingsUsd: 5.05,
      estimatedUncachedWasteUsd: 0.9,
      ledgerRoutedTokens: 120_000,
      ledgerAvoidedPaygUsd: 3.2,
    },
    stickyRouting: {
      trackedSessions: 3,
      evaluatedRequests: 18,
      stickyHits: 17,
      stickySwitches: 1,
      hitRatePct: 94.4,
      source: "gateway_live",
      hotspots: [],
    },
    byTool: [
      {
        key: "claude",
        provider: "anthropic",
        turns: 20,
        inputTokens: 100_000,
        outputTokens: 25_000,
        cacheReadTokens: 400_000,
        cacheCreationTokens: 20_000,
        totalPromptInputTokens: 520_000,
        cacheHitPct: 76.9,
        grossCacheSavingsUsd: 5.4,
        cacheCreationOverheadUsd: 0.35,
        netCacheSavingsUsd: 5.05,
        estimatedUncachedWasteUsd: 0.9,
      },
    ],
    byModel: [
      {
        key: "claude-opus-4-6",
        provider: "anthropic",
        turns: 20,
        inputTokens: 100_000,
        outputTokens: 25_000,
        cacheReadTokens: 400_000,
        cacheCreationTokens: 20_000,
        totalPromptInputTokens: 520_000,
        cacheHitPct: 76.9,
        grossCacheSavingsUsd: 5.4,
        cacheCreationOverheadUsd: 0.35,
        netCacheSavingsUsd: 5.05,
        estimatedUncachedWasteUsd: 0.9,
      },
    ],
    hotspots: [],
    advisories: [],
  };
}

function makeCalibrationFixture(days: number, nowMs = BASE_NOW): CalibrationReport {
  return {
    schemaVersion: 1,
    generatedAt: iso(nowMs),
    minSamples: 3,
    windowDays: days,
    entries: [
      {
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        totalSamples: 6,
        arenaSamples: 2,
        swarmSamples: 2,
        ledgerSamples: 2,
        empiricalSuccessRate: 0.92,
        arenaWinRate: 0.85,
        failureRate: 0.08,
        p50LatencyMs: 2100,
        p95LatencyMs: 4300,
        priorScore: 0.88,
        calibratedScore: 0.91,
        qualityDelta: 0.03,
        eligible: true,
        alreadyApplied: false,
      },
    ],
    proposedObservations: [],
    summary: {
      totalPairs: 1,
      eligiblePairs: 1,
      proposedUpdates: 1,
      appliedOverridesCount: 0,
      arenaRunsScanned: 2,
      swarmRunsScanned: 2,
      ledgerEntriesScanned: 2,
      largestPositiveDelta: {
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        qualityDelta: 0.03,
      },
      largestNegativeDelta: null,
    },
  };
}

function makeAuthHealthFixture(nowMs = BASE_NOW): AuthHealthPayload {
  const base: AuthHealthSupervisorReport = {
    schemaVersion: 1,
    capturedAt: iso(nowMs),
    summary: {
      total: 2,
      healthy: 2,
      expiring_soon: 0,
      auth_expired: 0,
      degraded: 0,
      no_models: 0,
      offline: 0,
      actionRequiredCount: 0,
    },
    entries: [
      {
        accountId: "claude-primary",
        label: "Claude Max #1",
        provider: "anthropic",
        billingKind: "subscription",
        status: "healthy",
        effectiveHealth: "healthy",
        configuredHealth: "healthy",
        authenticated: true,
        modelCount: 2,
        reliabilityScore: 0.99,
        consecutiveFailures: 0,
        cooldownRemainingMs: 0,
        needsProactiveRefresh: false,
        tokenTtlFractionRemaining: 0.85,
        summary: "Authenticated and healthy",
        reauthCommand: "headrace auth status",
        steps: [],
      },
      {
        accountId: "codex-primary",
        label: "Codex Pro #1",
        provider: "openai",
        billingKind: "subscription",
        status: "healthy",
        effectiveHealth: "healthy",
        configuredHealth: "healthy",
        authenticated: true,
        modelCount: 1,
        reliabilityScore: 0.97,
        consecutiveFailures: 0,
        cooldownRemainingMs: 0,
        needsProactiveRefresh: false,
        tokenTtlFractionRemaining: 0.8,
        summary: "Authenticated and healthy",
        reauthCommand: "headrace auth status",
        steps: [],
      },
    ],
    advisories: [],
  };
  return {
    ...base,
    persisted: true,
    transitions: [],
    providerHealthMultipliers: { anthropic: 1, openai: 1 },
    diagnostics: [],
  };
}

function makeGuardrailsConfigFixture(): GuardrailsConfig {
  return {
    schemaVersion: 1,
    enabled: true,
    defaultReserveFloorPct: 15,
    providerReserveFloors: { anthropic: 20 },
    poolReserveFloors: {},
    softDailyUsd: 25,
    hardDailyUsd: 60,
    softMonthlyUsd: 500,
    hardMonthlyUsd: 1000,
    onBudgetExceeded: "warn",
  };
}

function makeGuardrailsEvalFixture(nowMs = BASE_NOW): GuardrailEvaluationResult {
  return {
    evaluatedAt: iso(nowMs),
    enabled: true,
    trafficClass: "interactive",
    policy: "warn",
    currentSpend: { dailyUsd: 8.5, monthlyUsd: 140 },
    breaches: [],
    protectedPools: [],
    action: "allow",
    hardBudgetExceeded: false,
    softBudgetExceeded: false,
    summary: "All guardrails within limits.",
  };
}

function makeScheduleFixture(nowMs = BASE_NOW): ScheduledTaskRecord {
  return {
    schemaVersion: 1,
    id: "nightly-alerts",
    description: "Nightly Alert Check",
    kind: "alerts_evaluate",
    enabled: true,
    intervalMinutes: 60,
    createdAt: iso(nowMs - DAY_MS),
    updatedAt: iso(nowMs - HOUR_MS),
    nextRunAt: iso(nowMs + HOUR_MS),
    lastRunAt: iso(nowMs - HOUR_MS),
    lastStatus: "ok",
    runCount: 12,
    recentRuns: [],
  };
}

function makeAlertsSummaryFixture(): { summary: AlertsSummary; alerts: QuotaAlertRecord[] } {
  return {
    summary: {
      totalActive: 1,
      unacknowledged: 1,
      critical: 0,
      warning: 1,
      info: 0,
      acknowledged: 0,
      resolvedHistory: 4,
    },
    alerts: [],
  };
}

function makeNotificationsSummaryFixture(): NotificationsSummary {
  return {
    enabled: true,
    ruleCount: 2,
    enabledRuleCount: 2,
    sent24h: 3,
    suppressed24h: 1,
    failed24h: 0,
    legacyEnvActive: false,
  };
}

function makeDrillSummaryFixture(nowMs = BASE_NOW): ExecutiveReportDrillSummary {
  return {
    resilienceScore: 91.5,
    grade: "A",
    capturedAt: iso(nowMs),
    scenarioCount: 6,
    passedScenarioCount: 6,
    failedScenarioCount: 0,
    survivalRatePct: 100,
    faultDomainCount: 2,
    providerCount: 2,
    spofCount: 0,
    spofs: [],
    coveredTaskClasses: 11,
    totalTaskClasses: 11,
    alertCoverageOk: true,
    alertCoveragePct: 100,
    scoreBreakdown: {
      survival: 50,
      redundancy: 18,
      spofFreedom: 13.5,
      readiness: 10,
    },
    topFindings: ["Cross-provider failover verified cleanly across all 11 task classes."],
  };
}

function sendJsonHelper(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    ...extraHeaders,
  });
  res.end(payload);
}

async function startTestServer(
  service: ReportService,
  mode: "pathname_url" | "url_helpers" = "pathname_url",
): Promise<{ baseUrl: string }> {
  const helpers: ReportHttpHelpers = { sendJson: sendJsonHelper };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled =
      mode === "pathname_url"
        ? await service.handleHttpRequest(req, res, url.pathname, url)
        : await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) {
      sendJsonHelper(res, 404, { error: "Unmatched route" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

function rawHttpRequest(
  baseUrl: string,
  rawPath: string,
  method = "GET",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const parsed = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: rawPath,
        method,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function snapshotDirTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "<dir>";
        walk(full);
      } else if (entry.isFile()) {
        out[rel] = fs.readFileSync(full, "utf8");
      }
    }
  };
  walk(rootDir);
  return out;
}

function makeFullWiredDeps(overrides: Partial<ReportServiceDeps> = {}): {
  deps: ReportServiceDeps;
  store: HeadraceStore;
  accounts: AccountRecord[];
} {
  const store = new HeadraceStore(makeTempDir());
  const accounts = makeAccounts();
  const historyPoints = makeHistoryPoints();

  const deps: ReportServiceDeps = {
    store,
    getAccounts: () => accounts,
    getLocalTelemetry: async () => makeTelemetryFixture(),
    forecastService: {
      getForecast: async (opts) =>
        computeForecastReport({
          days: opts?.days ?? 30,
          accounts,
          historyPoints,
          telemetry: makeTelemetryFixture(),
          nowMs: opts?.nowMs ?? BASE_NOW,
          homeDir: TEST_HOME,
        }),
    },
    historyService: {
      getHistoryReport: (opts) =>
        computeSubscriptionRoiAnalytics(historyPoints, {
          days: opts?.days ?? 30,
          nowMs: opts?.nowMs ?? BASE_NOW,
          includeSeries: false,
        }),
    },
    efficiencyService: {
      getEfficiencyReport: async () => makeEfficiencyFixture(),
    },
    calibrationService: {
      getCalibration: (opts) => makeCalibrationFixture(opts?.windowDays ?? 30),
    },
    authHealthService: {
      getHealthPayload: async () => makeAuthHealthFixture(),
    },
    guardrailsService: {
      getConfig: () => makeGuardrailsConfigFixture(),
      getCurrentSpend: () => ({ dailyUsd: 8.5, monthlyUsd: 140 }),
      evaluate: () => makeGuardrailsEvalFixture(),
    },
    alertService: {
      listAlerts: () => ({
        capturedAt: iso(BASE_NOW),
        thresholds: {
          warnRemainingPercent: 20,
          criticalRemainingPercent: 5,
          surplusHoursThreshold: 18,
          surplusMinRemainingPercent: 25,
          reemitCooldownMs: 3_600_000,
        },
        ...makeAlertsSummaryFixture(),
      }),
    },
    getSchedules: () => [makeScheduleFixture()],
    getNotificationsSummary: () => makeNotificationsSummaryFixture(),
    getDrillSummary: async () => makeDrillSummaryFixture(),
    homeDir: TEST_HOME,
    nowMs: () => BASE_NOW,
    ...overrides,
  };

  return { deps, store, accounts };
}

describe("v2.1.0 Pillar 3 Gateway Service: createReportService (/api/report)", () => {
  it("serves JSON and Markdown happy paths with exact headers, all 11 data sources, and both handleHttpRequest call signatures", async () => {
    const { deps } = makeFullWiredDeps();
    const service = createReportService(deps);

    // Test both handleHttpRequest(req, res, pathname, url) AND handleHttpRequest(req, res, url, helpers)
    for (const mode of ["pathname_url", "url_helpers"] as const) {
      const { baseUrl } = await startTestServer(service, mode);

      // 1. Default GET /api/report -> 200 JSON (days=30)
      const defaultRes = await rawHttpRequest(baseUrl, "/api/report");
      expect(defaultRes.status).toBe(200);
      expect(defaultRes.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(defaultRes.headers["cache-control"]).toBe("no-store");
      expect(defaultRes.headers["x-content-type-options"]).toBe("nosniff");

      const report = JSON.parse(defaultRes.body) as ExecutiveReport;
      expect(report.schemaVersion).toBe(1);
      expect(report.days).toBe(30);
      expect(report.generatedAt).toBe(iso(BASE_NOW));
      expect(report.dataSources).toEqual({
        hasForecast: true,
        hasHistory: true,
        hasRepoSpend: true,
        hasEfficiency: true,
        hasCalibration: true,
        hasAuthHealth: true,
        hasGuardrails: true,
        hasSchedules: true,
        hasAlerts: true,
        hasNotifications: true,
        hasDrill: true,
      });
      expect(report.subscriptions.units.length).toBeGreaterThanOrEqual(2);
      expect(report.spendAndHistory.repoSpend[0]?.repo).toBe("headrace");
      expect(report.cacheEfficiency.cacheHitPct).toBe(76.9);
      expect(report.calibration.proposedUpdates).toBe(1);
      expect(report.authHealth.summary.healthy).toBe(2);
      expect(report.operationsReadiness.guardrails.enabled).toBe(true);
      expect(report.operationsReadiness.scheduler.enabledCount).toBe(1);
      expect(report.operationsReadiness.alerts.warning).toBe(1);
      expect(report.operationsReadiness.notifications.enabledRuleCount).toBe(2);
      expect(report.resilience.resilienceScore).toBe(91.5);
      expect(report.resilience.grade).toBe("A");

      // 2. Explicit JSON + days=7 and days=90
      const res7 = await rawHttpRequest(baseUrl, "/api/report?days=7&format=json");
      expect(res7.status).toBe(200);
      expect(res7.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect((JSON.parse(res7.body) as ExecutiveReport).days).toBe(7);

      const res90 = await rawHttpRequest(baseUrl, "/api/report?format=json&days=90");
      expect(res90.status).toBe(200);
      expect((JSON.parse(res90.body) as ExecutiveReport).days).toBe(90);

      // 3. Markdown happy path (`text/markdown; charset=utf-8`)
      const mdRes = await rawHttpRequest(baseUrl, "/api/report?days=30&format=markdown");
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers["content-type"]).toBe("text/markdown; charset=utf-8");
      expect(mdRes.headers["cache-control"]).toBe("no-store");
      expect(mdRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(mdRes.body).toContain("# Headrace Executive Report");
      expect(mdRes.body).toContain("Last 30 days");
      expect(mdRes.body).toContain("## Executive Summary");
      expect(mdRes.body).toContain("## Subscriptions & Burn-Rate Forecast");
      expect(mdRes.body).toContain("## Spend, History & Repository Attribution");
      expect(mdRes.body).toContain("## Prompt Cache Efficiency & Sticky Routing");
      expect(mdRes.body).toContain("## Empirical Model Calibration");
      expect(mdRes.body).toContain("## Auth Health Supervisor");
      expect(mdRes.body).toContain("## Operations Readiness");
      expect(mdRes.body).toContain("## Failover Resilience & Chaos Drill");
      expect(mdRes.body).toContain("## Prioritized Recommendations");
      expect(mdRes.body).toContain("91.5/100");

      // 4. Unrelated paths return false (unmatched by reportService)
      for (const otherPath of ["/api/forecast", "/api/reports", "/api/report-summary"]) {
        const otherRes = await rawHttpRequest(baseUrl, otherPath);
        expect(otherRes.status).toBe(404);
        expect(JSON.parse(otherRes.body)).toEqual({ error: "Unmatched route" });
      }
    }

    // Direct buildReport(days, nowMs) & buildReport({ days, nowMs }) & bounds
    const directDefault = await service.buildReport();
    expect(directDefault.days).toBe(30);
    const direct14 = await service.buildReport(14, BASE_NOW + 60_000);
    expect(direct14.days).toBe(14);
    expect(direct14.generatedAt).toBe(iso(BASE_NOW + 60_000));
    const directObj = await service.buildReport({ days: 7, nowMs: BASE_NOW });
    expect(directObj.days).toBe(7);

    await expect(service.buildReport(6)).rejects.toThrow(ReportValidationError);
    await expect(service.buildReport(91)).rejects.toThrow(ReportValidationError);
    await expect(service.buildReport(30.5)).rejects.toThrow(ReportValidationError);
  });

  it("enforces strict days bounds (6, 7, 30, 90, 91, 30.5), strict format, bare ?, duplicate/forbidden keys, secret key masking, 405+Allow, and static 404 on /api/report/*", async () => {
    const { deps } = makeFullWiredDeps();
    const service = createReportService(deps);
    const { baseUrl } = await startTestServer(service, "pathname_url");

    // 1. Valid days boundaries: 7, 30, 90
    for (const validDays of [7, 30, 90]) {
      const okRes = await rawHttpRequest(baseUrl, `/api/report?days=${validDays}`);
      expect(okRes.status, `expected 200 for days=${validDays}`).toBe(200);
      expect((JSON.parse(okRes.body) as ExecutiveReport).days).toBe(validDays);
    }

    // 2. Invalid days, invalid format, bare ?, empty segments, malformed %, duplicates, proto/host-path/exec/unknown keys -> 400 + SAFE_HEADERS
    const badQueries = [
      "?",
      "?&days=30",
      "?days=30&",
      "?days=30&&format=json",
      "?days=%ZZ",
      "?%ZZ=1",
      "?format=%E0%A4%A",
      "?=30",
      "?%20=30",
      "?days=30%00",
      "?days=30%0a",
      "?format=json%1b[31m",
      "?days=6",
      "?days=91",
      "?days=0",
      "?days=-7",
      "?days=30.5",
      "?days=abc",
      "?days=",
      "?days",
      "?days=+30",
      "?days=30%20",
      "?days=%2030",
      "?format=md",
      "?format=JSON",
      "?format=MARKDOWN",
      "?format=html",
      "?format=yaml",
      "?format=",
      "?format",
      "?format=json%20",
      "?days=30&days=7",
      "?days=30&DAYS=7",
      "?%64ays=30&days=7",
      "?format=json&format=markdown",
      "?format=json&FORMAT=markdown",
      "?DAYS=30",
      "?FORMAT=json",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/etc",
      "?home=/Users/zoeoperator",
      "?path=/etc/passwd",
      "?homeDir=/tmp",
      "?workspacePath=/tmp",
      "?repoDir=/tmp",
      "?configDir=/tmp",
      "?headraceHome=/tmp",
      "?outPath=/tmp/report.md",
      "?scanRoots=/tmp",
      "?vaultDir=/tmp",
      "?file=/etc/passwd",
      "?filepath=/etc/passwd",
      "?command=ls",
      "?shell=/bin/sh",
      "?script=evil.sh",
      "?exec=1",
      "?args=-la",
      "?env=PATH",
      "?hook=1",
      "?hooks=1",
      "?foo=bar",
      "?refresh=1",
      "?forceRefresh=true",
    ];

    for (const q of badQueries) {
      const badRes = await rawHttpRequest(baseUrl, `/api/report${q}`);
      expect(badRes.status, `expected 400 for '/api/report${q}'`).toBe(400);
      expect(badRes.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(badRes.headers["cache-control"]).toBe("no-store");
      expect(badRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(badRes.body).not.toContain("zoeoperator");
    }

    // 3. Secret / PII / OS-username / UUID / 32-hex / sensitive query keys are masked to "supplied" in 400 responses
    const secretKeys = [
      SYNTH_HR_KEY,
      SYNTH_HRGW_KEY,
      SYNTH_SK_PROJ,
      SYNTH_SK_ANT,
      SYNTH_SK_LIVE,
      SYNTH_GHP,
      SYNTH_GLPAT,
      SYNTH_AIZA,
      SYNTH_AKIA,
      SYNTH_JWT,
      SYNTH_ACCT,
      SYNTH_UUID,
      SYNTH_HEX40,
      `prefix${SYNTH_AIZA}`,
      `prefix${SYNTH_HRGW_KEY}`,
      `prefix${SYNTH_GLPAT}`,
      "zoeoperator",
      "api_token",
      "access_token",
      "client_secret",
      "password",
      "api_key",
      "authorization",
      "bearer",
      "cookie",
      "credential",
      "private_key",
      "webhook_url",
    ];

    for (const secretKey of secretKeys) {
      const res = await rawHttpRequest(baseUrl, `/api/report?${encodeURIComponent(secretKey)}=1`);
      expect(res.status, `expected 400 for secret key '${secretKey}'`).toBe(400);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      const parsed = JSON.parse(res.body) as { error: string };
      expect(parsed.error).toContain("supplied");
      expect(parsed.error).not.toContain(secretKey);
      expect(parsed.error).not.toContain("zoeoperator");
    }

    // 4. Non-GET on /api/report -> 405 + Allow: GET + SAFE_HEADERS
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"] as const) {
      const mRes = await rawHttpRequest(baseUrl, "/api/report", method);
      expect(mRes.status, `expected 405 for ${method} /api/report`).toBe(405);
      expect(mRes.headers.allow).toBe("GET");
      expect(mRes.headers["cache-control"]).toBe("no-store");
      expect(mRes.headers["x-content-type-options"]).toBe("nosniff");
    }

    // 5. Any subpath /api/report/* -> static scrubbed 404 + SAFE_HEADERS + ZERO reflection
    const subpathCases: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/report/" },
      { method: "GET", path: "/api/report/secret" },
      { method: "POST", path: "/api/report/secret" },
      { method: "DELETE", path: "/api/report/secret?days=bad" },
      { method: "GET", path: `/api/report/${SYNTH_SK_ANT}/zoeoperator` },
      { method: "POST", path: `/api/report/${SYNTH_GHP}/nested/extra` },
    ];
    for (const tc of subpathCases) {
      const subRes = await rawHttpRequest(baseUrl, tc.path, tc.method);
      expect(subRes.status, `expected 404 for ${tc.method} ${tc.path}`).toBe(404);
      expect(subRes.headers["cache-control"]).toBe("no-store");
      expect(subRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(JSON.parse(subRes.body)).toEqual({ error: "Report endpoint not found." });
      expect(subRes.body).not.toContain("secret");
      expect(subRes.body).not.toContain(SYNTH_SK_ANT);
      expect(subRes.body).not.toContain(SYNTH_GHP);
      expect(subRes.body).not.toContain("zoeoperator");
    }
  });

  it("degrades gracefully (HTTP 200) on individual and total sub-collector failures and corrupt disk files", async () => {
    // 1. Partial failures: forecast + efficiency + authHealth + drill throw; history, calibration, guardrails, schedules, alerts, notifications succeed!
    const { deps: partialDeps } = makeFullWiredDeps({
      forecastService: {
        getForecast: async () => {
          throw new Error("forecast service offline");
        },
      },
      efficiencyService: {
        getEfficiencyReport: async () => {
          throw new Error("efficiency store corrupt");
        },
      },
      authHealthService: {
        getHealthPayload: async () => {
          throw new Error("auth supervisor unreachable");
        },
      },
      getDrillSummary: async () => {
        throw new Error("drill engine unavailable");
      },
    });
    const partialService = createReportService(partialDeps);
    const { baseUrl: partialUrl } = await startTestServer(partialService, "pathname_url");

    const partialRes = await rawHttpRequest(partialUrl, "/api/report?days=30");
    expect(partialRes.status).toBe(200);
    const partialReport = JSON.parse(partialRes.body) as ExecutiveReport;
    expect(partialReport.dataSources.hasForecast).toBe(false);
    expect(partialReport.dataSources.hasEfficiency).toBe(false);
    expect(partialReport.dataSources.hasAuthHealth).toBe(false);
    expect(partialReport.dataSources.hasDrill).toBe(false);
    // Healthy collectors still present!
    expect(partialReport.dataSources.hasHistory).toBe(true);
    expect(partialReport.dataSources.hasRepoSpend).toBe(true);
    expect(partialReport.dataSources.hasCalibration).toBe(true);
    expect(partialReport.dataSources.hasGuardrails).toBe(true);
    expect(partialReport.dataSources.hasSchedules).toBe(true);
    expect(partialReport.dataSources.hasAlerts).toBe(true);
    expect(partialReport.dataSources.hasNotifications).toBe(true);

    // 2. Total failure: EVERY collector throws! Still returns 200 JSON and 200 Markdown (never 500)
    const corruptStore = new HeadraceStore(makeTempDir("headrace-v21-report-corrupt-"));
    corruptStore.initDirs();
    fs.writeFileSync(corruptStore.guardrailsPath, "{corrupt-json", "utf8");
    fs.writeFileSync(corruptStore.schedulesPath, "{corrupt-json", "utf8");
    fs.writeFileSync(corruptStore.notificationsPath, "{corrupt-json", "utf8");
    fs.writeFileSync(corruptStore.notificationsStatePath, "{corrupt-json", "utf8");
    fs.writeFileSync(
      path.join(corruptStore.homeDir, "state", "telemetry-history.jsonl"),
      "not-valid-jsonl\n{broken",
      "utf8",
    );

    const allFailService = createReportService({
      store: corruptStore,
      getAccounts: () => {
        throw new Error("pool unavailable");
      },
      getLocalTelemetry: async () => {
        throw new Error("telemetry offline");
      },
      getRepoUsage: async () => {
        throw new Error("repo usage failed");
      },
      forecastService: {
        getForecast: async () => {
          throw new Error("forecast failed");
        },
      },
      historyService: {
        getHistoryReport: () => {
          throw new Error("history failed");
        },
      },
      efficiencyService: {
        getEfficiencyReport: async () => {
          throw new Error("efficiency failed");
        },
      },
      calibrationService: {
        getCalibration: () => {
          throw new Error("calibration failed");
        },
      },
      authHealthService: {
        getHealthPayload: async () => {
          throw new Error("auth health failed");
        },
      },
      guardrailsService: {
        getConfig: () => {
          throw new Error("guardrails config failed");
        },
        getCurrentSpend: () => {
          throw new Error("guardrails spend failed");
        },
        evaluate: () => {
          throw new Error("guardrails eval failed");
        },
      },
      alertService: {
        listAlerts: () => {
          throw new Error("alerts failed");
        },
      },
      getSchedules: () => {
        throw new Error("schedules failed");
      },
      getNotificationsSummary: () => {
        throw new Error("notifications failed");
      },
      getDrillSummary: async () => {
        throw new Error("drill failed");
      },
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });

    const { baseUrl: failUrl } = await startTestServer(allFailService, "pathname_url");
    const failJsonRes = await rawHttpRequest(failUrl, "/api/report");
    expect(failJsonRes.status).toBe(200);
    expect(failJsonRes.headers["cache-control"]).toBe("no-store");
    expect(failJsonRes.headers["x-content-type-options"]).toBe("nosniff");
    const failReport = JSON.parse(failJsonRes.body) as ExecutiveReport;
    expect(failReport.schemaVersion).toBe(1);
    expect(Object.values(failReport.dataSources).every((v) => v === false)).toBe(true);

    const failMdRes = await rawHttpRequest(failUrl, "/api/report?format=markdown");
    expect(failMdRes.status).toBe(200);
    expect(failMdRes.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(failMdRes.body).toContain("# Headrace Executive Report");

    // 3. Direct-store fallback mode (no optional services injected) handles corrupt files gracefully too
    const fallbackService = createReportService({
      store: corruptStore,
      getAccounts: () => makeAccounts(),
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });
    const fallbackReport = await fallbackService.buildReport(30, BASE_NOW);
    expect(fallbackReport.schemaVersion).toBe(1);
    expect(fallbackReport.dataSources.hasForecast).toBe(true);
    expect(fallbackReport.dataSources.hasAuthHealth).toBe(true);
  });

  it("is strictly read-only: passes refresh:false & forceRefresh:false and performs zero store, pool, or scheduler mutations", async () => {
    const storeDir = makeTempDir("headrace-v21-report-ro-");
    const store = new HeadraceStore(storeDir);
    store.initDirs();
    const accounts = makeAccounts();
    store.savePool(accounts);

    // Seed persisted state across history, guardrails, schedules, and notifications
    const historyPt = buildTelemetryHistoryPoint({
      accounts,
      telemetry: makeTelemetryFixture(),
      source: "auto_sync",
      nowMs: BASE_NOW - DAY_MS,
      homeDir: TEST_HOME,
    });
    await appendTelemetryHistoryPoint(store, historyPt);
    await saveGuardrailsConfig(store, {
      enabled: true,
      defaultReserveFloorPct: 15,
      providerReserveFloors: { anthropic: 20 },
      poolReserveFloors: {},
      softDailyUsd: 25,
      hardDailyUsd: 60,
      softMonthlyUsd: 500,
      hardMonthlyUsd: 1000,
      onBudgetExceeded: "warn",
    });
    await createSchedule(
      store,
      {
        id: "ro-check-sched",
        description: "Read-only check schedule",
        kind: "alerts_evaluate",
        enabled: true,
        intervalMinutes: 60,
      },
      { nowMs: BASE_NOW - HOUR_MS, homeDir: TEST_HOME },
    );
    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "slack-ops",
            enabled: true,
            channel: "webhook",
            events: ["auth_expired", "quota_exhausted"],
            minSeverity: "warning",
            webhookUrl: SYNTH_WEBHOOK_URL,
          },
        ],
      },
      { nowMs: BASE_NOW - HOUR_MS, homeDir: TEST_HOME },
    );

    const beforeTree = snapshotDirTree(storeDir);
    const beforeAccountsJson = JSON.stringify(accounts);

    const telemetrySpy = vi.fn(
      async (
        _atMs: number,
        _opts?: { forceRefresh?: boolean; windowHours?: number },
      ): Promise<LocalTelemetrySnapshot> => makeTelemetryFixture(),
    );
    const authHealthSpy = vi.fn(
      async (_opts?: { refresh?: boolean; nowMs?: number }): Promise<AuthHealthPayload> =>
        makeAuthHealthFixture(),
    );
    const efficiencySpy = vi.fn(
      async (_opts?: {
        hours?: number;
        refresh?: boolean;
        nowMs?: number;
      }): Promise<EfficiencyReport> => makeEfficiencyFixture(),
    );

    const service = createReportService({
      store,
      getAccounts: () => accounts,
      getLocalTelemetry: telemetrySpy,
      authHealthService: { getHealthPayload: authHealthSpy },
      efficiencyService: { getEfficiencyReport: efficiencySpy },
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });

    const { baseUrl } = await startTestServer(service, "url_helpers");
    const jsonRes = await rawHttpRequest(baseUrl, "/api/report?days=30&format=json");
    expect(jsonRes.status).toBe(200);
    const mdRes = await rawHttpRequest(baseUrl, "/api/report?days=30&format=markdown");
    expect(mdRes.status).toBe(200);

    // 1. Verify read-only call arguments: NEVER refresh: true, NEVER forceRefresh: true!
    expect(telemetrySpy).toHaveBeenCalledTimes(2);
    for (const call of telemetrySpy.mock.calls) {
      expect(call[1]?.forceRefresh).toBe(false);
    }

    expect(authHealthSpy).toHaveBeenCalledTimes(2);
    for (const call of authHealthSpy.mock.calls) {
      expect(call[0]?.refresh).toBe(false);
    }

    expect(efficiencySpy).toHaveBeenCalledTimes(2);
    for (const call of efficiencySpy.mock.calls) {
      expect(call[0]?.refresh).toBe(false);
    }

    // 2. Verify zero store / disk mutations (exact byte-for-byte snapshot match)
    const afterTree = snapshotDirTree(storeDir);
    expect(afterTree).toEqual(beforeTree);

    // 3. Verify zero in-memory pool mutations
    expect(JSON.stringify(accounts)).toBe(beforeAccountsJson);

    // 4. Verify saved raw webhook URL in notifications.json NEVER leaked into JSON or Markdown
    expect(jsonRes.body).not.toContain("SecretHookToken");
    expect(jsonRes.body).not.toContain("hooks.slack.com");
    expect(mdRes.body).not.toContain("SecretHookToken");
    expect(mdRes.body).not.toContain("hooks.slack.com");

    // 5. Also verify brand-new empty store directory stays completely empty after buildReport
    const emptyDir = makeTempDir("headrace-v21-report-empty-");
    const emptyStore = new HeadraceStore(emptyDir);
    const emptyService = createReportService({
      store: emptyStore,
      getAccounts: () => [],
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });
    const emptyReport = await emptyService.buildReport(30, BASE_NOW);
    expect(emptyReport.schemaVersion).toBe(1);
    expect(snapshotDirTree(emptyDir)).toEqual({});
  });

  it("enforces zero PII, secret, host-path, OS-username, webhook URL, multi-line PEM, and ANSI leakage in both JSON and Markdown responses", async () => {
    const toxicRepoPath = `${TEST_HOME}/projects/super-clean-repo`;
    const toxicRepoBreakdown: RepoUsageBreakdown = {
      repo: toxicRepoPath,
      inputTokens: 40_000,
      outputTokens: 10_000,
      cacheReadTokens: 120_000,
      cacheCreationTokens: 5_000,
      totalTokens: 175_000,
      estimatedCostUsd: 4.2,
      turns: 9,
      sessions: 1,
      activeSessions: 1,
      stalledSessions: 0,
      providers: ["anthropic"],
      topModels: ["claude-opus-4-6", `${TEST_HOME}/bad-model`],
      byProvider: [],
    };

    const baseAuth = makeAuthHealthFixture();
    const firstEntry = baseAuth.entries[0];
    if (!firstEntry) throw new Error("Expected auth fixture entry");
    const toxicAuth: AuthHealthPayload = {
      ...baseAuth,
      entries: [
        {
          ...firstEntry,
          accountId: "claude-primary",
          label: `Claude for ${SYNTH_EMAIL} (${TEST_HOME}/creds)`,
          summary: `${ANSI_RED}Auth check token ${SYNTH_SK_PROJ} ${SYNTH_GHP} ${SYNTH_WEBHOOK_URL}${ANSI_RESET}\n${SYNTH_PEM_BLOCK}`,
        },
      ],
      advisories: [
        `Re-auth ${TEST_HOME}/.claude/settings.json for ${SYNTH_EMAIL} (${SYNTH_AIZA})`,
        `Multi-line key leak:\n${SYNTH_PEM_BLOCK}`,
      ],
    };

    const toxicDrill: ExecutiveReportDrillSummary = {
      ...makeDrillSummaryFixture(),
      resilienceScore: 72,
      grade: "C",
      spofCount: 1,
      spofs: [
        `Single provider at ${TEST_HOME}/vault using ${SYNTH_GLPAT} and ${SYNTH_WEBHOOK_URL}`,
      ],
      topFindings: [
        `${ANSI_RED}Failover trace leaked ${SYNTH_AKIA} ${SYNTH_HRGW_KEY} ${SYNTH_UUID}${ANSI_RESET}\n${SYNTH_PEM_BLOCK}`,
      ],
    };

    const toxicForecast: ForecastReport = {
      ...computeForecastReport({
        days: 30,
        accounts: makeAccounts(),
        historyPoints: makeHistoryPoints(),
        nowMs: BASE_NOW,
        homeDir: TEST_HOME,
      }),
      recommendations: [
        {
          code: "reauth_paid",
          severity: "critical",
          title: `Rotate ${SYNTH_SK_ANT} in ${TEST_HOME}`,
          message: `Account ${SYNTH_EMAIL} failed with ${SYNTH_WEBHOOK_URL} and ${SYNTH_HEX40}`,
          commandHint: "rm -rf / # injected command must be rejected",
        },
      ],
    };

    const cleanRepoBreakdown: RepoUsageBreakdown = {
      repo: "super-clean-repo",
      inputTokens: 20_000,
      outputTokens: 5_000,
      cacheReadTokens: 60_000,
      cacheCreationTokens: 2_000,
      totalTokens: 87_000,
      estimatedCostUsd: 2.1,
      turns: 5,
      sessions: 1,
      activeSessions: 1,
      stalledSessions: 0,
      providers: ["anthropic"],
      topModels: ["claude-opus-4-6"],
      byProvider: [],
    };

    const { deps } = makeFullWiredDeps({
      getRepoUsage: () => [toxicRepoBreakdown, cleanRepoBreakdown],
      authHealthService: { getHealthPayload: async () => toxicAuth },
      forecastService: { getForecast: async () => toxicForecast },
      getDrillSummary: async () => toxicDrill,
      homeDir: TEST_HOME,
    });

    const service = createReportService(deps);
    const { baseUrl } = await startTestServer(service, "pathname_url");

    const jsonRes = await rawHttpRequest(baseUrl, "/api/report?days=30&format=json");
    expect(jsonRes.status).toBe(200);
    const mdRes = await rawHttpRequest(baseUrl, "/api/report?days=30&format=markdown");
    expect(mdRes.status).toBe(200);

    const parsed = JSON.parse(jsonRes.body) as ExecutiveReport;
    // Raw host path repo fails closed to "unknown", while valid slug "super-clean-repo" is preserved
    const repoNames = parsed.spendAndHistory.repoSpend.map((r) => r.repo);
    expect(repoNames).toContain("unknown");
    expect(repoNames).toContain("super-clean-repo");
    // Host-path model key stripped from topModels
    expect(
      parsed.spendAndHistory.repoSpend.every(
        (r) => !r.topModels.some((m) => m.includes("bad-model")),
      ),
    ).toBe(true);
    // Injected recommendation commandHint replaced with closed-set default ("headrace report" or "headrace forecast")
    expect(parsed.recommendations.every((r) => !r.commandHint.includes("rm -rf"))).toBe(true);

    const forbiddenLeaks = [
      TEST_HOME,
      "zoeoperator",
      SYNTH_EMAIL,
      SYNTH_SK_PROJ,
      SYNTH_SK_ANT,
      SYNTH_GHP,
      SYNTH_GLPAT,
      SYNTH_AIZA,
      SYNTH_AKIA,
      SYNTH_HRGW_KEY,
      SYNTH_UUID,
      SYNTH_HEX40,
      SYNTH_WEBHOOK_URL,
      "SecretHookToken",
      "hooks.slack.com",
      "SyntheticBody",
      ["-----BEGIN ", "PRIVATE", " KEY-----"].join(""),
      String.fromCharCode(0x1b),
      "rm -rf",
    ];

    for (const leak of forbiddenLeaks) {
      expect(jsonRes.body, `JSON response must not leak '${leak}'`).not.toContain(leak);
      expect(mdRes.body, `Markdown response must not leak '${leak}'`).not.toContain(leak);
    }
  });

  it("evaluates guardrails with trafficClass 'background' so an account below a 25% reserve floor reports protectedPoolCount >= 1", async () => {
    const storeDir = makeTempDir("headrace-v21-report-guardrails-floor-");
    const store = new HeadraceStore(storeDir);
    store.initDirs();

    const accounts = makeAccounts();
    const primary = accounts[0];
    if (!primary || !primary.quota.windows[0]) {
      throw new Error("Expected primary account fixture with quota window");
    }
    primary.quota.windows[0].remainingFraction = 0.12;

    const guardrailsConfig: GuardrailsConfig = {
      enabled: true,
      defaultReserveFloorPct: 25,
      providerReserveFloors: {},
      poolReserveFloors: {},
      softDailyUsd: 25,
      hardDailyUsd: 60,
      softMonthlyUsd: 500,
      hardMonthlyUsd: 1000,
      onBudgetExceeded: "warn",
    };
    await saveGuardrailsConfig(store, guardrailsConfig);

    // 1. Direct fallback evaluateGuardrails(...) path
    const fallbackService = createReportService({
      store,
      getAccounts: () => accounts,
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });
    const fallbackReport = await fallbackService.buildReport(30, BASE_NOW);
    expect(fallbackReport.dataSources.hasGuardrails).toBe(true);
    expect(fallbackReport.operationsReadiness.guardrails.enabled).toBe(true);
    expect(fallbackReport.operationsReadiness.guardrails.protectedPoolCount).toBeGreaterThanOrEqual(
      1,
    );

    // 2. Injected guardrailsService.evaluate(...) path passes trafficClass: "background"
    const evalSpy = vi.fn(
      (opts: {
        trafficClass?: "interactive" | "background";
        nowMs?: number;
        currentSpend?: { dailyUsd: number; monthlyUsd: number };
        configOverride?: GuardrailsConfig;
      }) =>
        evaluateGuardrails({
          accounts,
          config: opts.configOverride ?? guardrailsConfig,
          trafficClass: opts.trafficClass ?? "interactive",
          currentSpend: opts.currentSpend ?? { dailyUsd: 0, monthlyUsd: 0 },
          nowMs: opts.nowMs ?? BASE_NOW,
        }),
    );
    const wiredService = createReportService({
      store,
      getAccounts: () => accounts,
      guardrailsService: {
        getConfig: () => guardrailsConfig,
        getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
        evaluate: evalSpy,
      },
      homeDir: TEST_HOME,
      nowMs: () => BASE_NOW,
    });
    const wiredReport = await wiredService.buildReport(30, BASE_NOW);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(evalSpy.mock.calls[0]?.[0]?.trafficClass).toBe("background");
    expect(wiredReport.operationsReadiness.guardrails.protectedPoolCount).toBeGreaterThanOrEqual(1);
  });
});
