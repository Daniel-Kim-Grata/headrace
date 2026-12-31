import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  AuthBroker,
  DRILL_SCENARIO_IDS,
  type DrillScenarioDescriptor,
  HeadraceStore,
  QuotaTrajectoryTracker,
  type ResilienceDrillReport,
  createDemoPool,
  listDrillScenarios,
  runResilienceDrill,
  saveGuardrailsConfig,
  saveNotificationsConfig,
  saveUserRoutingProfile,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatDrillScenariosText, runDrillCommand } from "../src/drillCommand.js";

const NOW_MS = Date.parse("2026-12-30T16:00:00.000Z");

// Dynamically assembled synthetic secrets (never static 20+-char secret literals).
const SYNTH_GATEWAY_TOKEN = ["hrgw", "drillCliAuthTok", "9876543210"].join("_");
const SYNTH_CUSTOM_TOKEN = ["DrillCustomBearerTok", "Alpha", "9911"].join("-");
const SYNTH_ADMIN_TOKEN = ["hrgw", "drillAdminSecret", "5544332211"].join("_");
const SYNTH_SK_PROJ = ["sk", "proj", "DrillLeakCanary", "ABCDEF123456"].join("-");
const SYNTH_GHP = ["ghp", "DrillFakeToken", "0123456789abc"].join("_");
const SYNTH_GLPAT = ["glpat", "DrillFakeLab", "9988776655"].join("-");
const SYNTH_AIZA = ["AIza", "SyDrillCanary", "9876543210xyz"].join("");
const SYNTH_AKIA = ["AKIA", "DRILLFAKEKEY", "12345678"].join("");
const SYNTH_WEBHOOK_SECRET_PATH = [
  "services",
  "T000DRILL",
  "B000DRILL",
  "WebhookSecretCanary99",
].join("/");
const SYNTH_WEBHOOK_URL = `https://hooks.slack.com/${SYNTH_WEBHOOK_SECRET_PATH}`;
const SYNTH_EMAIL = ["operator", "drill-canary.example.com"].join("@");

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v21-drill-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCapturingIo(signal?: AbortSignal) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
      ...(signal ? { signal } : {}),
    },
  };
}

function makeHealthyMultiProviderPool(nowMs = NOW_MS): AccountRecord[] {
  const iso = new Date(nowMs).toISOString();
  const reset5h = new Date(nowMs + 4 * 3_600_000).toISOString();
  const reset7d = new Date(nowMs + 5 * 24 * 3_600_000).toISOString();
  return [
    {
      id: "claude-primary",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso,
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.88,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: reset5h,
          },
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: reset7d,
          },
        ],
      },
    },
    {
      id: "codex-backup",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.4", "gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso,
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: reset5h,
          },
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: reset7d,
          },
        ],
      },
    },
    {
      id: "gemini-backup",
      label: "Gemini Ultra #1",
      provider: "google",
      planName: "google-ai-ultra",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso,
        source: "mock",
        windows: [
          {
            kind: "daily",
            remainingFraction: 0.92,
            windowDurationMs: 24 * 3_600_000,
            resetsAt: reset5h,
          },
        ],
      },
    },
    {
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "local-free",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen2.5-coder:32b"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.96,
      quota: {
        capturedAt: iso,
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

function hasDisallowedAnsiOrControl(text: string): boolean {
  return text.includes("\u001b") || text.includes("\u009b");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.1.0 Pillar 2 CLI: headrace drill (packages/cli/src/drillCommand.ts)", () => {
  it("prints usage for --help and formats drill scenarios offline in text and --json modes", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();

    // 1. --help
    const helpCap = makeCapturingIo();
    const helpCode = await runDrillCommand({
      positionals: [],
      flags: { help: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: helpCap.io,
      deps: { watchEnv: { HOME: tmpRoot } },
    });
    expect(helpCode).toBe(0);
    const helpText = helpCap.out.join("\n");
    expect(helpText).toContain("headrace drill [run]");
    expect(helpText).toContain("headrace drill scenarios");
    expect(helpText).toContain("--traffic-class");

    // 2. Offline `drill scenarios --json`
    const jsonCap = makeCapturingIo();
    const jsonCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: { json: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: jsonCap.io,
      deps: { watchEnv: { HOME: tmpRoot } },
    });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonCap.out.join("\n")) as {
      schemaVersion: number;
      scenarios: DrillScenarioDescriptor[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.scenarios.map((s) => s.id)).toEqual([...DRILL_SCENARIO_IDS]);

    // 3. Offline `drill scenarios` human text
    const textCap = makeCapturingIo();
    const textCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: {},
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: textCap.io,
      deps: { watchEnv: { HOME: tmpRoot } },
    });
    expect(textCode).toBe(0);
    const textOut = textCap.out.join("\n");
    expect(textOut).toContain("Headrace Failover Chaos & Readiness Drill Scenarios");
    for (const id of DRILL_SCENARIO_IDS) {
      expect(textOut).toContain(id);
    }
    expect(hasDisallowedAnsiOrControl(textOut)).toBe(false);
    expect(textOut).not.toContain(tmpRoot);

    // Direct formatter sanity check
    expect(formatDrillScenariosText(listDrillScenarios(), tmpRoot)).toContain(
      "host_memory_pressure",
    );
  });

  it("fetches drill scenarios and runs drills via mocked loopback gateway with Bearer auth, redirect:error, timeout signal, and zero admin header", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(tokenFile, `${SYNTH_GATEWAY_TOKEN}\n`, { mode: 0o600 });
    const store = new HeadraceStore(home);
    store.initDirs();

    const sampleReport = runResilienceDrill({
      accounts: makeHealthyMultiProviderPool(),
      request: {
        scenario: "provider_outage",
        targetProvider: "anthropic",
        targetAccountId: "claude-primary",
        profile: "regulated-zdr",
        preset: "quality_first",
        weight: "heavy",
        trustTier: "regulated",
        trafficClass: "interactive",
      },
      nowMs: NOW_MS,
      homeDir: tmpRoot,
    });

    const calls: Array<{
      url: string;
      method?: string;
      headers?: Record<string, string>;
      redirect?: RequestRedirect;
      signal?: AbortSignal | null;
      body?: string;
    }> = [];

    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({
        url,
        method: init?.method,
        headers: init?.headers as Record<string, string> | undefined,
        redirect: init?.redirect,
        signal: init?.signal,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.endsWith("/api/drill/scenarios")) {
        return new Response(JSON.stringify({ schemaVersion: 1, scenarios: listDrillScenarios() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/drill")) {
        return new Response(JSON.stringify(sampleReport), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }) as typeof fetch;

    const envWithAdmin = {
      HOME: tmpRoot,
      HEADRACE_ADMIN_TOKEN: SYNTH_ADMIN_TOKEN,
    };

    // 1. `drill scenarios --gateway ... --auth-token-file ... --json`
    const scCap = makeCapturingIo();
    const scCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: {
        json: true,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": tokenFile,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: scCap.io,
      deps: { fetch: mockFetch, watchEnv: envWithAdmin },
    });
    expect(scCode).toBe(0);
    expect(calls[0]?.url).toBe("http://127.0.0.1:7842/api/drill/scenarios");
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.headers?.authorization).toBe(`Bearer ${SYNTH_GATEWAY_TOKEN}`);
    expect(calls[0]?.headers?.["x-headrace-admin-token"]).toBeUndefined();
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.signal).toBeDefined();
    const scJson = JSON.parse(scCap.out.join("\n")) as {
      schemaVersion: number;
      scenarios: DrillScenarioDescriptor[];
    };
    expect(scJson.scenarios.length).toBe(DRILL_SCENARIO_IDS.length);

    // 2. `drill run` with all drill flags -> verifies strict allowlisted JSON POST body & JSON output
    const runCap = makeCapturingIo();
    const runCode = await runDrillCommand({
      positionals: ["run"],
      flags: {
        scenario: "provider_outage",
        provider: "anthropic",
        account: "claude-primary",
        profile: "regulated-zdr",
        preset: "quality_first",
        weight: "heavy",
        trust: "regulated",
        "traffic-class": "interactive",
        json: true,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": tokenFile,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: runCap.io,
      deps: { fetch: mockFetch, watchEnv: envWithAdmin },
    });
    expect(runCode).toBe(0);
    expect(calls[1]?.url).toBe("http://127.0.0.1:7842/api/drill");
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.headers?.authorization).toBe(`Bearer ${SYNTH_GATEWAY_TOKEN}`);
    expect(calls[1]?.headers?.["x-headrace-admin-token"]).toBeUndefined();
    expect(calls[1]?.headers?.["content-type"]).toBe("application/json");
    expect(calls[1]?.redirect).toBe("error");
    expect(calls[1]?.signal).toBeDefined();
    expect(JSON.parse(calls[1]?.body ?? "{}")).toEqual({
      scenario: "provider_outage",
      targetProvider: "anthropic",
      targetAccountId: "claude-primary",
      profile: "regulated-zdr",
      preset: "quality_first",
      weight: "heavy",
      trustTier: "regulated",
      trafficClass: "interactive",
    });

    const parsedReport = JSON.parse(runCap.out.join("\n")) as ResilienceDrillReport;
    expect(parsedReport.schemaVersion).toBe(1);
    expect(parsedReport.scenario).toBe("provider_outage");
    expect(parsedReport.overallScore).toBe(sampleReport.overallScore);
    expect(parsedReport.grade).toBe(sampleReport.grade);

    // 3. Default `drill` (no positional) also accepts `{ report: ... }` envelope and renders text
    const wrappedFetch: typeof fetch = (async () =>
      new Response(JSON.stringify({ report: sampleReport }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const textCap = makeCapturingIo();
    const textCode = await runDrillCommand({
      positionals: [],
      flags: {
        gateway: "http://localhost:7842",
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: textCap.io,
      deps: { fetch: wrappedFetch, watchEnv: { HOME: tmpRoot } },
    });
    expect(textCode).toBe(0);
    const reportText = textCap.out.join("\n");
    expect(reportText).toContain("Headrace Failover Chaos & Readiness Drill");
    expect(reportText).toContain("Resilience Score:");
    expect(reportText).toContain("Score Breakdown:");
    expect(reportText).toContain("Scenario Results:");
    expect(hasDisallowedAnsiOrControl(reportText)).toBe(false);
  });

  it("falls back cleanly to offline local execution when loopback gateway is unreachable, hydrating pool, guardrails, safe notifications, profiles, and headroom without mutating disk", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();

    const pool = makeHealthyMultiProviderPool();
    const poolBeforeJson = JSON.stringify(pool);
    store.savePool(pool);

    await saveGuardrailsConfig(store, {
      enabled: true,
      defaultReserveFloorPct: 15,
      softDailyUsd: 50,
      hardDailyUsd: 100,
    });

    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "slack-crit",
            enabled: true,
            channel: "webhook",
            events: [
              "auth_expired",
              "quota_exhausted",
              "low_quota_critical",
              "guardrail_hard_budget",
              "low_quota_warning",
            ],
            minSeverity: "warning",
            cooldownMinutes: 15,
            webhookUrl: SYNTH_WEBHOOK_URL,
            webhookFormat: "slack_text",
          },
        ],
      },
      { nowMs: NOW_MS, homeDir: tmpRoot },
    );

    await saveUserRoutingProfile(
      store,
      {
        id: "custom-ops",
        description: "Ops failover drill profile",
        preset: "balanced",
        weight: "medium",
        trustTier: "private",
        trafficClass: "interactive",
      },
      NOW_MS,
      tmpRoot,
    );

    const poolRawBefore = fs.readFileSync(store.poolPath, "utf8");
    const notifRawBefore = fs.readFileSync(store.notificationsPath, "utf8");
    const guardrailsRawBefore = fs.readFileSync(store.guardrailsPath, "utf8");

    const unreachableFetch: typeof fetch = (async () => {
      const err = new TypeError("fetch failed");
      (err as Error & { cause?: { code: string } }).cause = { code: "ECONNREFUSED" };
      throw err;
    }) as typeof fetch;

    let helperHydrated = false;
    const headroomCalls: number[] = [];

    // 1. `drill run` fallback via unreachable loopback gateway
    const cap = makeCapturingIo();
    const code = await runDrillCommand({
      positionals: ["run"],
      flags: {
        scenario: "all",
        profile: "custom-ops",
        json: true,
        gateway: "http://127.0.0.1:7842",
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: cap.io,
      helpers: {
        loadHydratedPoolContext: (s, atMs) => {
          helperHydrated = true;
          const loaded = s.loadPool();
          const authBroker = new AuthBroker({ lockDir: s.locksDir });
          const trajectoryTracker = new QuotaTrajectoryTracker();
          trajectoryTracker.recordPool(loaded, atMs);
          return {
            pool: loaded,
            authBroker,
            trajectoryTracker,
            customModels: s.loadCustomModels(),
          };
        },
      },
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: tmpRoot },
        fetch: unreachableFetch,
        probeHostHeadroom: (_targetPath, atMs) => {
          headroomCalls.push(atMs ?? 0);
          return {
            admitted: true,
            reasons: [],
            snapshot: {
              cpuCount: 8,
              loadAvg1m: 1.2,
              totalMemMb: 32_768,
              freeMemMb: 16_384,
              memoryFreePercent: 50,
              swapUsedPercent: 5,
              freeDiskGb: 120,
            },
          };
        },
      },
    });

    expect(code).toBe(0);
    expect(helperHydrated).toBe(false);
    expect(headroomCalls).toEqual([NOW_MS]);

    const rawOut = cap.out.join("\n");
    // Raw webhook secret URL must NEVER appear in drill output!
    expect(rawOut).not.toContain(SYNTH_WEBHOOK_URL);
    expect(rawOut).not.toContain(SYNTH_WEBHOOK_SECRET_PATH);
    expect(rawOut).not.toContain(tmpRoot);

    const report = JSON.parse(rawOut) as ResilienceDrillReport;
    expect(report.schemaVersion).toBe(1);
    expect(report.scenario).toBe("all");
    expect(report.profile).toBe("custom-ops");
    expect(report.scenarios.length).toBe(6);
    expect(report.poolSummary.guardrailsEnabled).toBe(true);
    expect(report.poolSummary.headroomAdmitted).toBe(true);
    expect(report.notificationCoverage.enabled).toBe(true);
    expect(report.notificationCoverage.coveragePct).toBe(100);
    expect(report.overallScore).toBeGreaterThanOrEqual(80);

    // Zero disk or pool mutations!
    expect(JSON.stringify(pool)).toBe(poolBeforeJson);
    expect(fs.readFileSync(store.poolPath, "utf8")).toBe(poolRawBefore);
    expect(fs.readFileSync(store.notificationsPath, "utf8")).toBe(notifRawBefore);
    expect(fs.readFileSync(store.guardrailsPath, "utf8")).toBe(guardrailsRawBefore);

    // 2. `drill scenarios` fallback when loopback gateway unreachable
    const scCap = makeCapturingIo();
    const scCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: { gateway: "http://127.0.0.1:7842", json: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: scCap.io,
      deps: { watchEnv: { HOME: tmpRoot }, fetch: unreachableFetch },
    });
    expect(scCode).toBe(0);
    const scParsed = JSON.parse(scCap.out.join("\n")) as { scenarios: DrillScenarioDescriptor[] };
    expect(scParsed.scenarios.map((s) => s.id)).toEqual([...DRILL_SCENARIO_IDS]);

    // 3. Direct offline mode with empty pool (no helpers, no mocked fetch, real probeHostHeadroom)
    const emptyHome = path.join(tmpRoot, "empty-home");
    const emptyStore = new HeadraceStore(emptyHome);
    emptyStore.initDirs();
    const emptyCap = makeCapturingIo();
    const emptyCode = await runDrillCommand({
      positionals: [],
      flags: { json: true, home: emptyHome },
      store: emptyStore,
      nowMs: NOW_MS,
      io: emptyCap.io,
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: tmpRoot } },
    });
    expect(emptyCode).toBe(0);
    const emptyReport = JSON.parse(emptyCap.out.join("\n")) as ResilienceDrillReport;
    expect(emptyReport.overallScore).toBe(0);
    expect(emptyReport.grade).toBe("F");
    expect(emptyReport.spofs.some((s) => s.kind === "empty_pool")).toBe(true);

    // 4. Gateway-first WITHOUT explicit --gateway (uses default loopback / plist-dir and falls back offline on ECONNREFUSED)
    const seenUrls: string[] = [];
    const defaultUnreachableFetch: typeof fetch = (async (input: string | URL | Request) => {
      seenUrls.push(typeof input === "string" ? input : input.toString());
      const err = new Error("connect ECONNREFUSED 127.0.0.1:7842");
      (err as Error & { code?: string }).code = "ECONNREFUSED";
      throw err;
    }) as typeof fetch;

    const autoFallbackCap = makeCapturingIo();
    const autoFallbackCode = await runDrillCommand({
      positionals: [],
      flags: { scenario: "zdr_strict_fallback" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: autoFallbackCap.io,
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: tmpRoot },
        fetch: defaultUnreachableFetch,
        probeHostHeadroom: () => ({ admitted: true, reasons: [] }),
      },
    });
    expect(autoFallbackCode).toBe(0);
    expect(seenUrls.length).toBe(1);
    expect(seenUrls[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/drill$/);
    const autoText = autoFallbackCap.out.join("\n");
    expect(autoText).toContain("scenario: zdr_strict_fallback");
    expect(autoText).toContain("TaskClass Matrix (zdr_strict_fallback):");
    expect(hasDisallowedAnsiOrControl(autoText)).toBe(false);
    expect(autoText).not.toContain(tmpRoot);

    // 5. `--plist-dir` discovery resolves loopback port from plist and hits custom port
    const plistDir = path.join(tmpRoot, "plists");
    fs.mkdirSync(plistDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(plistDir, "com.headrace.gateway.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        "<key>ProgramArguments</key><array>",
        "<string>/usr/local/bin/node</string>",
        "<string>headrace</string><string>serve</string>",
        "<string>--host</string><string>127.0.0.1</string>",
        "<string>--port</string><string>9123</string>",
        "</array>",
        "</dict></plist>",
      ].join("\n"),
      "utf8",
    );
    const plistSeenUrls: string[] = [];
    const plistFetch: typeof fetch = (async (input: string | URL | Request) => {
      plistSeenUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ schemaVersion: 1, scenarios: listDrillScenarios() }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const plistCap = makeCapturingIo();
    const plistCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: { "plist-dir": plistDir, json: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: plistCap.io,
      deps: { fetch: plistFetch, watchEnv: { HOME: tmpRoot } },
    });
    expect(plistCode).toBe(0);
    expect(plistSeenUrls).toEqual(["http://127.0.0.1:9123/api/drill/scenarios"]);

    // 6. Constrained headroom signal surfaces in offline `host_memory_pressure` drill
    const pressureCap = makeCapturingIo();
    const pressureCode = await runDrillCommand({
      positionals: ["run"],
      flags: { scenario: "host_memory_pressure", json: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: pressureCap.io,
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: tmpRoot },
        probeHostHeadroom: () => ({
          admitted: false,
          reasons: ["memoryFreePercent 6.0% < min 15%"],
          snapshot: { memoryFreePercent: 6, swapUsedPercent: 92 },
        }),
      },
    });
    expect(pressureCode).toBe(0);
    const pressureReport = JSON.parse(pressureCap.out.join("\n")) as ResilienceDrillReport;
    expect(pressureReport.scenario).toBe("host_memory_pressure");
    expect(pressureReport.poolSummary.headroomAdmitted).toBe(false);
    expect(pressureReport.advisories.some((a) => a.includes("Host headroom gate"))).toBe(true);
  });

  it("refuses non-loopback --gateway with --auth-token-file BEFORE reading disk, never sends env tokens to non-loopback, and never falls back offline for non-loopback failures", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW_MS));

    // 1. Pre-read refusal for standard remote domain
    const readTokenSpy = vi.fn(() => "should-never-be-read");
    const fetchSpy = vi.fn(
      async () => new Response("{}", { status: 200 }),
    ) as unknown as typeof fetch;

    const nonLoopbackUrls = [
      "https://remote.example.com",
      "http://127.0.0.1.evil.com:7842",
      "https://192.168.1.40:7842",
    ];
    for (const remoteUrl of nonLoopbackUrls) {
      const cap = makeCapturingIo();
      const code = await runDrillCommand({
        positionals: ["run"],
        flags: {
          gateway: remoteUrl,
          "auth-token-file": path.join(tmpRoot, "nonexistent-secret.token"),
        },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        helpers: { readGatewayTokenFile: readTokenSpy },
        deps: { fetch: fetchSpy, watchEnv: { HOME: tmpRoot } },
      });
      expect(code, `expected pre-read refusal for ${remoteUrl}`).toBe(1);
      expect(readTokenSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      const errOut = cap.err.join("\n");
      expect(errOut).toContain("non-loopback");
      expect(errOut).not.toContain(tmpRoot);
    }

    // 2. Non-loopback without --auth-token-file: NEVER attaches HEADRACE_GATEWAY_TOKEN from env,
    //    and NEVER falls back to local machine pool when remote is unreachable!
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: RequestRedirect | undefined;
    const remoteUnreachableFetch: typeof fetch = (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      capturedHeaders = init?.headers as Record<string, string> | undefined;
      capturedRedirect = init?.redirect;
      const err = new TypeError("fetch failed");
      (err as Error & { cause?: { code: string } }).cause = { code: "ECONNREFUSED" };
      throw err;
    }) as typeof fetch;

    const remoteFailCap = makeCapturingIo();
    const remoteFailCode = await runDrillCommand({
      positionals: ["run"],
      flags: {
        gateway: "https://remote.example.com",
        json: true,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: remoteFailCap.io,
      deps: {
        fetch: remoteUnreachableFetch,
        watchEnv: {
          HOME: tmpRoot,
          HEADRACE_GATEWAY_TOKEN: SYNTH_GATEWAY_TOKEN,
          HEADRACE_ADMIN_TOKEN: SYNTH_ADMIN_TOKEN,
        },
      },
    });
    expect(remoteFailCode).toBe(1);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedHeaders?.["x-headrace-admin-token"]).toBeUndefined();
    expect(capturedRedirect).toBe("error");
    expect(remoteFailCap.out).toEqual([]);
    expect(remoteFailCap.err.join("\n")).not.toContain(SYNTH_GATEWAY_TOKEN);
    expect(remoteFailCap.err.join("\n")).not.toContain(SYNTH_ADMIN_TOKEN);
  });

  it("fails closed on HTTP errors, redirect errors, oversized (>8 MiB) payloads, invalid payloads, and caller aborts while scrubbing secrets/paths BEFORE truncation", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeHealthyMultiProviderPool());

    // 1. Pre-truncation scrubbing on HTTP 500 long raw body (> 240 chars) containing secrets/paths/ANSI
    const longRawBody = `${"A".repeat(225)} ${SYNTH_GATEWAY_TOKEN} ${SYNTH_SK_PROJ} ${SYNTH_GHP} ${SYNTH_GLPAT} ${SYNTH_AIZA} ${SYNTH_AKIA} ${SYNTH_EMAIL} \u001b[31m${tmpRoot}/vault\u001b[0m`;
    const err500Cap = makeCapturingIo();
    const err500Code = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: err500Cap.io,
      deps: {
        watchEnv: { HOME: tmpRoot, HEADRACE_GATEWAY_TOKEN: SYNTH_GATEWAY_TOKEN },
        fetch: (async () =>
          new Response(longRawBody, {
            status: 500,
            headers: { "content-type": "text/plain" },
          })) as typeof fetch,
      },
    });
    expect(err500Code).toBe(1);
    expect(err500Cap.out).toEqual([]);
    const err500Text = err500Cap.err.join("\n");
    for (const canary of [
      SYNTH_GATEWAY_TOKEN,
      SYNTH_SK_PROJ,
      SYNTH_GHP,
      SYNTH_GLPAT,
      SYNTH_AIZA,
      SYNTH_AKIA,
      SYNTH_EMAIL,
      tmpRoot,
    ]) {
      expect(err500Text).not.toContain(canary);
    }
    expect(hasDisallowedAnsiOrControl(err500Text)).toBe(false);

    // 2. HTTP 401 MUST fail closed (NO offline fallback!)
    const err401Cap = makeCapturingIo();
    const err401Code = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: err401Cap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () =>
          new Response(JSON.stringify({ error: `Unauthorized token ${SYNTH_CUSTOM_TOKEN}` }), {
            status: 401,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
      helpers: {
        readGatewayTokenFile: () => SYNTH_CUSTOM_TOKEN,
      },
    });
    expect(err401Code).toBe(1);
    expect(err401Cap.out).toEqual([]);
    expect(err401Cap.err.join("\n")).toContain("Unauthorized");

    // 3. Redirect error (`redirect: "error"`) MUST fail closed (NO offline fallback!)
    const redirectCap = makeCapturingIo();
    const redirectCode = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: redirectCap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () => {
          const err = new TypeError("fetch failed");
          (err as Error & { cause?: Error }).cause = new Error("unexpected redirect");
          throw err;
        }) as typeof fetch,
      },
    });
    expect(redirectCode).toBe(1);
    expect(redirectCap.out).toEqual([]);

    // 4. Oversized gateway response (> 8 MiB) MUST fail closed (NO offline fallback!)
    const hugeCap = makeCapturingIo();
    const hugeCode = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: hugeCap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () =>
          new Response("x".repeat(8 * 1024 * 1024 + 128), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(hugeCode).toBe(1);
    expect(hugeCap.err.join("\n")).toContain("limit");

    // 5. Invalid JSON / schema on HTTP 200 MUST fail closed
    const badReportCap = makeCapturingIo();
    const badReportCode = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: badReportCap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () =>
          new Response(JSON.stringify({ schemaVersion: 99, junk: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(badReportCode).toBe(1);
    expect(badReportCap.err.join("\n")).toContain("invalid resilience drill report");

    const badScenariosCap = makeCapturingIo();
    const badScenariosCode = await runDrillCommand({
      positionals: ["scenarios"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: badScenariosCap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () =>
          new Response(JSON.stringify({ scenarios: [{ id: "evil_unknown" }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(badScenariosCode).toBe(1);
    expect(badScenariosCap.err.join("\n")).toContain("invalid drill scenarios");

    // 6. Caller AbortSignal already aborted MUST fail closed (NO offline fallback!)
    const abortController = new AbortController();
    abortController.abort(new Error("user cancelled"));
    const abortCap = makeCapturingIo(abortController.signal);
    const abortCode = await runDrillCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:7842" },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: abortCap.io,
      deps: {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          throw err;
        }) as typeof fetch,
      },
    });
    expect(abortCode).toBe(1);
    expect(abortCap.out).toEqual([]);
  });

  it("re-scrubs leaked runtime tokens, secrets, PII, host paths, and ANSI codes from mocked gateway drill responses", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const tokenFile = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(tokenFile, `${SYNTH_CUSTOM_TOKEN}\n`, { mode: 0o600 });
    const store = new HeadraceStore(home);
    store.initDirs();

    const baseReport = runResilienceDrill({
      accounts: makeHealthyMultiProviderPool(),
      request: { scenario: "provider_outage", targetProvider: "anthropic" },
      nowMs: NOW_MS,
      homeDir: tmpRoot,
    });

    const poisonedReport: ResilienceDrillReport = {
      ...baseReport,
      advisories: [
        `Leaked ${SYNTH_CUSTOM_TOKEN} and ${SYNTH_SK_PROJ} and ${SYNTH_EMAIL} at ${tmpRoot}/secret.json \u001b[31mRED\u001b[0m`,
      ],
      recommendedCommands: ["headrace doctor", "rm -rf /"],
    };

    const mockFetch: typeof fetch = (async () =>
      new Response(JSON.stringify(poisonedReport), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const jsonCap = makeCapturingIo();
    const jsonCode = await runDrillCommand({
      positionals: ["run"],
      flags: {
        scenario: "provider_outage",
        provider: "anthropic",
        json: true,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": tokenFile,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: jsonCap.io,
      deps: { fetch: mockFetch, watchEnv: { HOME: tmpRoot } },
    });
    expect(jsonCode).toBe(0);
    const outText = jsonCap.out.join("\n");
    for (const canary of [SYNTH_CUSTOM_TOKEN, SYNTH_SK_PROJ, SYNTH_EMAIL, tmpRoot, "rm -rf /"]) {
      expect(outText).not.toContain(canary);
    }
    expect(hasDisallowedAnsiOrControl(outText)).toBe(false);

    const parsed = JSON.parse(outText) as ResilienceDrillReport;
    expect(parsed.recommendedCommands).toEqual(["headrace doctor"]);
  });

  it("rejects invalid subcommands, extra positionals, unknown/malformed flags, invalid scenarios/parameters, and invalid gateway URLs without leaking secrets or host paths", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeHealthyMultiProviderPool());

    const invalidCases: Array<{
      label: string;
      positionals: string[];
      flags: Record<string, string | boolean>;
    }> = [
      { label: "unknown subcommand", positionals: ["explode"], flags: {} },
      { label: "empty subcommand", positionals: [""], flags: {} },
      { label: "extra positional on run", positionals: ["run", "extra"], flags: {} },
      { label: "extra positional on scenarios", positionals: ["scenarios", "extra"], flags: {} },
      { label: "unknown flag", positionals: [], flags: { "bogus-flag": true } },
      { label: "unknown flag with secret", positionals: [], flags: { [SYNTH_SK_PROJ]: true } },
      {
        label: "unknown flag with host path",
        positionals: [],
        flags: { [`${tmpRoot}/secret`]: true },
      },
      { label: "non-boolean --json", positionals: [], flags: { json: "yes" } },
      { label: "non-boolean --help", positionals: [], flags: { help: "no" } },
      { label: "boolean --scenario", positionals: [], flags: { scenario: true } },
      { label: "empty --provider", positionals: [], flags: { provider: "   " } },
      { label: "empty --gateway", positionals: [], flags: { gateway: "" } },
      { label: "empty --auth-token-file", positionals: [], flags: { "auth-token-file": " " } },
      {
        label: "run-only flag on scenarios",
        positionals: ["scenarios"],
        flags: { scenario: "all" },
      },
      {
        label: "provider flag on scenarios",
        positionals: ["scenarios"],
        flags: { provider: "openai" },
      },
      {
        label: "traffic-class flag on scenarios",
        positionals: ["scenarios"],
        flags: { "traffic-class": "swarm" },
      },
      { label: "invalid scenario", positionals: ["run"], flags: { scenario: "meteor_strike" } },
      { label: "invalid provider", positionals: ["run"], flags: { provider: "mars_ai" } },
      { label: "account with email", positionals: ["run"], flags: { account: SYNTH_EMAIL } },
      {
        label: "account with host path",
        positionals: ["run"],
        flags: { account: `${tmpRoot}/acct` },
      },
      { label: "account with secret", positionals: ["run"], flags: { account: SYNTH_SK_PROJ } },
      {
        label: "profile path traversal",
        positionals: ["run"],
        flags: { profile: "../etc/passwd" },
      },
      { label: "invalid preset", positionals: ["run"], flags: { preset: "turbo_burn" } },
      { label: "invalid weight", positionals: ["run"], flags: { weight: "colossal" } },
      { label: "invalid trust", positionals: ["run"], flags: { trust: "top_secret" } },
      {
        label: "invalid traffic-class",
        positionals: ["run"],
        flags: { "traffic-class": "realtime_gaming" },
      },
      {
        label: "invalid gateway scheme",
        positionals: ["run"],
        flags: { gateway: "javascript:alert(1)" },
      },
      {
        label: "file gateway scheme",
        positionals: ["run"],
        flags: { gateway: "file:///etc/passwd" },
      },
      {
        label: "nonexistent user profile offline",
        positionals: ["run"],
        flags: { profile: "missing-profile-404" },
      },
    ];

    for (const tc of invalidCases) {
      const cap = makeCapturingIo();
      const code = await runDrillCommand({
        positionals: tc.positionals,
        flags: tc.flags,
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        deps: { nowMs: () => NOW_MS, watchEnv: { HOME: tmpRoot } },
      });
      expect(code, `expected exit 1 for case '${tc.label}'`).toBe(1);
      const errText = cap.err.join("\n");
      expect(errText.length, `expected non-empty stderr for '${tc.label}'`).toBeGreaterThan(0);
      expect(errText).not.toContain(SYNTH_SK_PROJ);
      expect(errText).not.toContain(SYNTH_EMAIL);
      expect(errText).not.toContain(tmpRoot);
      expect(hasDisallowedAnsiOrControl(errText)).toBe(false);
    }
  });

  it("never calls helpers.loadHydratedPoolContext or fabricates demo accounts on an empty offline store, and reconciles expired cooldowns on non-empty pools", async () => {
    const tmpRoot = makeTempDir();
    const emptyHome = path.join(tmpRoot, "empty-offline-home");
    const emptyStore = new HeadraceStore(emptyHome);
    emptyStore.initDirs();

    const demoPoolStub = vi.fn((s: HeadraceStore, atMs: number) => {
      const demo = createDemoPool(atMs);
      const authBroker = new AuthBroker({ lockDir: s.locksDir });
      const trajectoryTracker = new QuotaTrajectoryTracker();
      trajectoryTracker.recordPool(demo, atMs);
      return {
        pool: demo,
        authBroker,
        trajectoryTracker,
        customModels: s.loadCustomModels(),
      };
    });

    const emptyCap = makeCapturingIo();
    const emptyCode = await runDrillCommand({
      positionals: [],
      flags: { json: true, home: emptyHome },
      store: emptyStore,
      nowMs: NOW_MS,
      io: emptyCap.io,
      helpers: {
        loadHydratedPoolContext: demoPoolStub,
      },
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: tmpRoot },
        probeHostHeadroom: () => ({ admitted: true, reasons: [] }),
      },
    });

    expect(emptyCode).toBe(0);
    expect(demoPoolStub).not.toHaveBeenCalled();
    expect(fs.existsSync(emptyStore.poolPath)).toBe(false);

    const emptyReport = JSON.parse(emptyCap.out.join("\n")) as ResilienceDrillReport;
    expect(emptyReport.poolSummary.totalAccounts).toBe(0);
    expect(emptyReport.overallScore).toBe(0);
    expect(emptyReport.grade).toBe("F");
    expect(emptyReport.spofs.some((s) => s.kind === "empty_pool")).toBe(true);

    // Non-empty pool: offline hydration reconciles elapsed cooldowns via authBroker.reconcileClock
    const clockHome = path.join(tmpRoot, "clock-reconcile-home");
    const clockStore = new HeadraceStore(clockHome);
    clockStore.initDirs();
    const throttledPool = makeHealthyMultiProviderPool(NOW_MS).map((acc) =>
      acc.id === "claude-primary"
        ? {
            ...acc,
            health: "throttled_burst" as const,
            cooldownUntil: new Date(NOW_MS - 60_000).toISOString(),
          }
        : acc,
    );
    clockStore.savePool(throttledPool);

    const clockCap = makeCapturingIo();
    const clockCode = await runDrillCommand({
      positionals: ["run"],
      flags: { scenario: "provider_outage", json: true, home: clockHome },
      store: clockStore,
      nowMs: NOW_MS,
      io: clockCap.io,
      helpers: {
        loadHydratedPoolContext: demoPoolStub,
      },
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: tmpRoot },
        probeHostHeadroom: () => ({ admitted: true, reasons: [] }),
      },
    });
    expect(clockCode).toBe(0);
    expect(demoPoolStub).not.toHaveBeenCalled();
    const clockReport = JSON.parse(clockCap.out.join("\n")) as ResilienceDrillReport;
    expect(clockReport.poolSummary.totalAccounts).toBe(4);
    expect(clockReport.poolSummary.activeAccounts).toBe(4);
  });
});
