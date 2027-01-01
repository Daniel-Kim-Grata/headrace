import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  AuthBroker,
  BENCHMARK_SUITE_IDS,
  type BenchmarkCaseResult,
  type BenchmarkPlan,
  type BenchmarkRunReport,
  type BenchmarkSuiteSummary,
  HeadraceStore,
  QuotaTrajectoryTracker,
  aggregateBenchmarkResults,
  createDemoPool,
  listBuiltinBenchmarkSuites,
  planBenchmarkRun,
  saveGuardrailsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BENCHMARK_FILE_BYTES,
  parseBenchmarkTargetsCsv,
  readCustomBenchmarkSuiteFile,
  runBenchmarkCommand,
} from "../src/benchmarkCommand.js";

const NOW_MS = Date.parse("2026-12-31T17:30:00.000Z");

// Dynamically assembled synthetic tokens (every chunk strictly < 16 chars; zero static 20+-char literals).
const SYNTH_AUTH_TOKEN = ["hrgw", "benchAuthTok", "11223344", "aabb"].join("_");
const SYNTH_ADMIN_TOKEN = ["hrgw", "benchAdminTok", "99887766", "ccdd"].join("_");
const SYNTH_CUSTOM_AUTH = ["BenchBearer", "Alpha", "7741", "Z9"].join("-");
const SYNTH_CUSTOM_ADMIN = ["BenchAdmin", "Omega", "8852", "Q4"].join("-");
const SYNTH_SK_PROJ = ["sk", "proj", "BenchCanary", "ABC123", "DEF456"].join("-");
const SYNTH_GHP = ["ghp", "BenchFake", "0123456", "789abc"].join("_");
const SYNTH_GLPAT = ["glpat", "BenchLab", "998877", "665544"].join("-");
const SYNTH_AIZA = ["AIza", "SyBenchCan", "987654", "3210xy"].join("");
const SYNTH_AKIA = ["AKIA", "BENCHFAKE", "1234", "5678"].join("");
const SYNTH_EMAIL = ["operator", "bench-canary.example.com"].join("@");

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v22-bench-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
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

function hasDisallowedAnsiOrControl(text: string): boolean {
  return text.includes("\u001b") || text.includes("\u009b");
}

function makeMultiProviderPool(nowMs = NOW_MS): AccountRecord[] {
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
      id: "codex-main",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.4", "gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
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
      models: ["qwen2.5-coder:32b", "llama3.3:70b"],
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
    {
      id: "openrouter-main",
      label: "OpenRouter Credits",
      provider: "openrouter",
      planName: "openrouter-credits",
      billingKind: "prepaid_credits",
      adapterKind: "openai_compat",
      models: ["anthropic/claude-3.5-sonnet", "deepseek/deepseek-r1:free"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso,
        source: "manual",
        windows: [],
      },
    },
  ];
}

function makeSampleCustomSuiteJson(promptCanary = "Return valid JSON with ok true.") {
  return {
    id: "custom-smoke-suite",
    name: "Custom Smoke Suite",
    description: "Small deterministic verification suite.",
    taskClass: "backend_implementation",
    defaultMaxTokens: 320,
    cases: [
      {
        id: "smoke-case-1",
        title: "JSON Smoke Check",
        prompt: promptCanary,
        systemPrompt: "Respond with JSON only.",
        maxTokens: 256,
        assertions: [
          { type: "json_object", requiredKeys: ["ok"] },
          { type: "min_chars", value: 8 },
          { type: "max_latency_ms", value: 10_000 },
        ],
      },
    ],
  };
}

function makeSampleRunReport(homeDir: string): BenchmarkRunReport {
  const plan = planBenchmarkRun({
    accounts: makeMultiProviderPool(),
    request: {
      suiteId: "fast_triage_latency",
      targets: ["claude-primary", "ollama:qwen2.5-coder:32b"],
      dryRun: false,
      recordCalibration: true,
    },
    nowMs: NOW_MS,
    homeDir,
  });

  const caseResults: BenchmarkCaseResult[] = plan.targets.flatMap((t, tIdx) =>
    plan.suite.cases.map((c) => ({
      targetKey: t.targetKey,
      accountId: t.accountId,
      accountLabel: t.accountLabel,
      provider: t.provider,
      family: t.family,
      modelId: t.modelId,
      caseId: c.id,
      taskClass: c.taskClass,
      status: "completed" as const,
      passed: true,
      qualityScore: tIdx === 0 ? 1 : 0.85,
      latencyMs: tIdx === 0 ? 420 : 880,
      promptTokens: 64,
      completionTokens: 96,
      totalTokens: 160,
      estimatedUsd: t.billingKind === "local_free" ? 0 : 0.002,
      responseChars: 112,
      assertionOutcomes: [
        {
          index: 0,
          type: "json_object" as const,
          passed: true,
          detail: "Assertion #1 (json_object): valid JSON object.",
        },
      ],
    })),
  );

  return aggregateBenchmarkResults(plan, caseResults, NOW_MS, homeDir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.2.0 Phase 3 CLI: headrace bench (packages/cli/src/benchmarkCommand.ts)", () => {
  it("handles --help and executes list, plan, run --dry-run, and live run against a mocked loopback gateway with least-privilege Bearer vs Bearer+Admin headers", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const noPlistDir = path.join(tmpRoot, "no-plist");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const authFile = path.join(home, "vault", "gateway-auth.token");
    const adminFile = path.join(home, "vault", "gateway-admin.token");
    writeFile0600(authFile, `${SYNTH_AUTH_TOKEN}\n`);
    writeFile0600(adminFile, `${SYNTH_ADMIN_TOKEN}\n`);

    const sampleSuites = listBuiltinBenchmarkSuites(userHome);
    const samplePlan = planBenchmarkRun({
      accounts: makeMultiProviderPool(),
      request: {
        suiteId: "coding_correctness",
        targets: ["ollama:qwen2.5-coder:32b", "openrouter:anthropic/claude-3.5-sonnet"],
        trustTier: "regulated",
        requireZeroDataRetention: true,
        dryRun: true,
      },
      nowMs: NOW_MS,
      homeDir: userHome,
    });
    const sampleReport = makeSampleRunReport(userHome);

    const seen: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: Record<string, unknown>;
      redirect?: string;
      hasSignal: boolean;
    }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      seen.push({
        url,
        method,
        headers,
        body,
        redirect: init?.redirect,
        hasSignal: Boolean(init?.signal),
      });

      if (url.endsWith("/api/benchmarks")) {
        return new Response(JSON.stringify({ schemaVersion: 1, suites: sampleSuites }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/benchmarks/plan")) {
        return new Response(JSON.stringify(samplePlan), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/benchmarks/run")) {
        if (body?.dryRun === true) {
          return new Response(JSON.stringify({ plan: samplePlan }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ report: sampleReport }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    };

    // 0. --help
    const helpCap = makeCapturingIo();
    const helpCode = await runBenchmarkCommand({
      positionals: [],
      flags: { help: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: helpCap.io,
      deps: { watchEnv: { HOME: userHome } },
    });
    expect(helpCode).toBe(0);
    expect(helpCap.out.join("\n")).toContain("headrace bench [list]");
    expect(helpCap.out.join("\n")).toContain("headrace bench plan");
    expect(helpCap.out.join("\n")).toContain("headrace bench run");

    // 1. Default `bench` (list) -> GET /api/benchmarks with Bearer ONLY (no admin header even when env has admin token)
    const listCap = makeCapturingIo();
    const listCode = await runBenchmarkCommand({
      positionals: [],
      flags: {
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: listCap.io,
      deps: {
        fetch: mockFetch,
        watchEnv: { HOME: userHome, HEADRACE_ADMIN_TOKEN: SYNTH_ADMIN_TOKEN },
      },
    });
    expect(listCode).toBe(0);
    expect(listCap.out.join("\n")).toContain("coding_correctness");
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe("http://127.0.0.1:17842/api/benchmarks");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${SYNTH_AUTH_TOKEN}`);
    expect(seen[0]?.headers["x-headrace-admin-token"]).toBeUndefined();
    expect(seen[0]?.redirect).toBe("error");
    expect(seen[0]?.hasSignal).toBe(true);

    // 2. `bench plan` -> POST /api/benchmarks/plan with Bearer ONLY (no admin header!)
    const planCap = makeCapturingIo();
    const planCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: {
        suite: "coding_correctness",
        targets: "ollama:qwen2.5-coder:32b,openrouter:anthropic/claude-3.5-sonnet",
        trust: "regulated",
        "max-tokens": "512",
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: planCap.io,
      deps: {
        fetch: mockFetch,
        watchEnv: { HOME: userHome, HEADRACE_ADMIN_TOKEN: SYNTH_ADMIN_TOKEN },
      },
    });
    expect(planCode).toBe(0);
    expect(seen[1]?.method).toBe("POST");
    expect(seen[1]?.url).toBe("http://127.0.0.1:17842/api/benchmarks/plan");
    expect(seen[1]?.headers.authorization).toBe(`Bearer ${SYNTH_AUTH_TOKEN}`);
    expect(seen[1]?.headers["x-headrace-admin-token"]).toBeUndefined();
    expect(seen[1]?.body).toMatchObject({
      suiteId: "coding_correctness",
      targets: ["ollama:qwen2.5-coder:32b", "openrouter:anthropic/claude-3.5-sonnet"],
      trustTier: "regulated",
      requireZeroDataRetention: true,
      maxTokens: 512,
      dryRun: true,
    });
    const parsedPlan = JSON.parse(planCap.out.join("\n")) as BenchmarkPlan;
    expect(parsedPlan.schemaVersion).toBe(1);
    expect(parsedPlan.targets).toHaveLength(2);

    // 3. `bench run --dry-run` -> POST /api/benchmarks/run with Bearer + Admin token & dryRun: true
    const dryCap = makeCapturingIo();
    const dryCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "coding_correctness",
        "dry-run": true,
        "record-calibration": true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: dryCap.io,
      deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
    });
    expect(dryCode).toBe(0);
    expect(seen[2]?.method).toBe("POST");
    expect(seen[2]?.url).toBe("http://127.0.0.1:17842/api/benchmarks/run");
    expect(seen[2]?.headers.authorization).toBe(`Bearer ${SYNTH_AUTH_TOKEN}`);
    expect(seen[2]?.headers["x-headrace-admin-token"]).toBe(SYNTH_ADMIN_TOKEN);
    expect(seen[2]?.body).toMatchObject({
      suiteId: "coding_correctness",
      dryRun: true,
      recordCalibration: true,
    });
    expect(dryCap.out.join("\n")).toContain("Headrace Benchmark Plan: coding_correctness");

    // 4. Live `bench run` -> POST /api/benchmarks/run with auto-discovered vault Bearer + Admin tokens + withSigintAbort
    const withSigintSpy = vi.fn(
      async <T>(fn: (sig: AbortSignal) => Promise<T>, sig?: AbortSignal): Promise<T> => {
        const ctrl = new AbortController();
        return fn(sig ?? ctrl.signal);
      },
    );
    const liveCap = makeCapturingIo();
    const liveCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        targets: "claude-primary,ollama:qwen2.5-coder:32b",
        "record-calibration": true,
        "max-tokens": "256",
        "timeout-sec": "45",
        json: true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: liveCap.io,
      helpers: { withSigintAbort: withSigintSpy },
      deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
    });
    expect(liveCode).toBe(0);
    expect(withSigintSpy).toHaveBeenCalledTimes(1);
    expect(seen[3]?.method).toBe("POST");
    expect(seen[3]?.url).toBe("http://127.0.0.1:17842/api/benchmarks/run");
    expect(seen[3]?.headers.authorization).toBe(`Bearer ${SYNTH_AUTH_TOKEN}`);
    expect(seen[3]?.headers["x-headrace-admin-token"]).toBe(SYNTH_ADMIN_TOKEN);
    expect(seen[3]?.body).toEqual({
      suiteId: "fast_triage_latency",
      targets: ["claude-primary", "ollama:qwen2.5-coder:32b"],
      maxTokens: 256,
      timeoutSec: 45,
      dryRun: false,
      recordCalibration: true,
    });
    const liveReport = JSON.parse(liveCap.out.join("\n")) as BenchmarkRunReport;
    expect(liveReport.schemaVersion).toBe(1);
    expect(liveReport.suite.id).toBe("fast_triage_latency");
    expect(liveReport.winner?.accountId).toBe("claude-primary");
    expect(liveReport.scoreboard).toHaveLength(2);

    // 5. Live `bench run` human scoreboard formatting
    const liveTextCap = makeCapturingIo();
    const liveTextCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: liveTextCap.io,
      deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
    });
    expect(liveTextCode).toBe(0);
    const scoreboardText = liveTextCap.out.join("\n");
    expect(scoreboardText).toContain("Headrace Benchmark Report: fast_triage_latency");
    expect(scoreboardText).toContain("Scoreboard:");
    expect(scoreboardText).toContain("Winner:");

    // 6. `--file` customSuite sent cleanly (without `builtin`) to gateway `/api/benchmarks/plan`,
    //    and `run --dry-run` accepting a `BenchmarkRunReport` response with `dryRun: true`.
    const customFile = path.join(tmpRoot, "gw-custom-suite.json");
    fs.writeFileSync(customFile, JSON.stringify(makeSampleCustomSuiteJson()), "utf8");
    const customGwCap = makeCapturingIo();
    const customGwCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: {
        file: customFile,
        "max-tokens": "192",
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: customGwCap.io,
      deps: { fetch: mockFetch, watchEnv: { HOME: userHome } },
    });
    expect(customGwCode).toBe(0);
    const sentCustom = seen[5]?.body?.customSuite as Record<string, unknown> | undefined;
    expect(sentCustom).toBeDefined();
    expect(sentCustom?.id).toBe("custom-smoke-suite");
    expect(sentCustom?.defaultMaxTokens).toBe(192);
    expect(Object.hasOwn(sentCustom ?? {}, "builtin")).toBe(false);

    const dryReportCap = makeCapturingIo();
    const dryReportCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        "dry-run": true,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: dryReportCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ ...sampleReport, dryRun: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(dryReportCode).toBe(0);
    const parsedDryReport = JSON.parse(dryReportCap.out.join("\n")) as BenchmarkRunReport;
    expect(parsedDryReport.dryRun).toBe(true);
    expect(parsedDryReport.suite.id).toBe("fast_triage_latency");
  });

  it("runs offline list, plan, and run --dry-run using direct store.loadPool() with ZERO demo fabrication, ZERO files created on empty $HEADRACE_HOME, and clock reconciliation on non-empty pools", async () => {
    const tmpRoot = makeTempDir();
    const userHome = path.join(tmpRoot, "user-home");
    fs.mkdirSync(userHome, { recursive: true });
    const nonExistentHome = path.join(tmpRoot, "never-created-home");
    const emptyStore = new HeadraceStore(nonExistentHome);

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

    // 1. Offline `list --json` on non-existent $HEADRACE_HOME creates zero dirs/files
    const listCap = makeCapturingIo();
    const listCode = await runBenchmarkCommand({
      positionals: ["list"],
      flags: { json: true },
      store: emptyStore,
      homeOverride: nonExistentHome,
      nowMs: NOW_MS,
      io: listCap.io,
      helpers: { loadHydratedPoolContext: demoPoolStub },
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
    });
    expect(listCode).toBe(0);
    expect(fs.existsSync(nonExistentHome)).toBe(false);
    const listObj = JSON.parse(listCap.out.join("\n")) as {
      schemaVersion: number;
      suites: BenchmarkSuiteSummary[];
    };
    expect(listObj.schemaVersion).toBe(1);
    expect(listObj.suites.map((s) => s.id)).toEqual([...BENCHMARK_SUITE_IDS]);

    // 2. Offline `plan --json` on non-existent $HEADRACE_HOME -> zero files created, zero demo accounts!
    const planCap = makeCapturingIo();
    const planCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: { suite: "coding_correctness", "max-tokens": "128", json: true },
      store: emptyStore,
      homeOverride: nonExistentHome,
      nowMs: NOW_MS,
      io: planCap.io,
      helpers: { loadHydratedPoolContext: demoPoolStub },
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
    });
    expect(planCode).toBe(0);
    expect(demoPoolStub).not.toHaveBeenCalled();
    expect(fs.existsSync(nonExistentHome)).toBe(false);
    const emptyPlan = JSON.parse(planCap.out.join("\n")) as BenchmarkPlan;
    expect(emptyPlan.targets).toEqual([]);
    expect(emptyPlan.totalInvocations).toBe(0);
    expect(emptyPlan.suite.defaultMaxTokens).toBe(128);
    expect(emptyPlan.suite.cases.every((c) => c.maxTokens === 128)).toBe(true);

    // 3. Offline `run --dry-run --record-calibration` on unreachable loopback gateway falls back offline
    //    with ZERO disk writes and ZERO calibration observations recorded!
    const unreachableFetch: typeof fetch = (async () => {
      const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
      err.cause = { code: "ECONNREFUSED" };
      throw err;
    }) as typeof fetch;

    const dryFallbackCap = makeCapturingIo();
    const dryFallbackCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "architecture_synthesis",
        "dry-run": true,
        "record-calibration": true,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": path.join(tmpRoot, "no-plist"),
      },
      store: emptyStore,
      homeOverride: nonExistentHome,
      nowMs: NOW_MS,
      io: dryFallbackCap.io,
      helpers: { loadHydratedPoolContext: demoPoolStub },
      deps: {
        nowMs: () => NOW_MS,
        watchEnv: { HOME: userHome },
        fetch: unreachableFetch,
      },
    });
    expect(dryFallbackCode).toBe(0);
    expect(demoPoolStub).not.toHaveBeenCalled();
    expect(fs.existsSync(nonExistentHome)).toBe(false);
    expect(fs.existsSync(emptyStore.observationsPath)).toBe(false);
    const dryFallbackPlan = JSON.parse(dryFallbackCap.out.join("\n")) as BenchmarkPlan;
    expect(dryFallbackPlan.dryRun).toBe(true);
    expect(dryFallbackPlan.targets).toEqual([]);
    expect(dryFallbackPlan.advisories.some((a) => /Dry-run mode enabled/i.test(a))).toBe(true);

    // 3b. Loopback unreachable fallback also works cleanly for `list` and `plan`
    const listFbCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["list"],
        flags: {
          json: true,
          gateway: "http://127.0.0.1:17842",
          "plist-dir": path.join(tmpRoot, "no-plist"),
        },
        store: emptyStore,
        homeOverride: nonExistentHome,
        nowMs: NOW_MS,
        io: listFbCap.io,
        deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome }, fetch: unreachableFetch },
      }),
    ).toBe(0);
    expect(
      (JSON.parse(listFbCap.out.join("\n")) as { suites: BenchmarkSuiteSummary[] }).suites.map(
        (s) => s.id,
      ),
    ).toEqual([...BENCHMARK_SUITE_IDS]);

    const planFbCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: {
          suite: "fast_triage_latency",
          json: true,
          gateway: "http://127.0.0.1:17842",
          "plist-dir": path.join(tmpRoot, "no-plist"),
        },
        store: emptyStore,
        homeOverride: nonExistentHome,
        nowMs: NOW_MS,
        io: planFbCap.io,
        helpers: { loadHydratedPoolContext: demoPoolStub },
        deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome }, fetch: unreachableFetch },
      }),
    ).toBe(0);
    expect(fs.existsSync(nonExistentHome)).toBe(false);
    expect((JSON.parse(planFbCap.out.join("\n")) as BenchmarkPlan).suite.id).toBe(
      "fast_triage_latency",
    );

    // 4. Populated offline pool: clock reconciliation + guardrails + --max-tokens + --zdr + --targets
    const populatedHome = path.join(tmpRoot, "populated-home");
    const popStore = new HeadraceStore(populatedHome);
    popStore.initDirs();
    const poolWithElapsedCooldown = makeMultiProviderPool(NOW_MS).map((acc) =>
      acc.id === "claude-primary"
        ? {
            ...acc,
            health: "throttled_burst" as const,
            cooldownUntil: new Date(NOW_MS - 30_000).toISOString(),
          }
        : acc,
    );
    popStore.savePool(poolWithElapsedCooldown);
    await saveGuardrailsConfig(popStore, {
      enabled: true,
      defaultReserveFloorPct: 10,
      softDailyUsd: 50,
      hardDailyUsd: 100,
      onBudgetExceeded: "downgrade_local",
      nowMs: NOW_MS,
    });

    const popCap = makeCapturingIo();
    const popCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: {
        suite: "coding_correctness",
        targets:
          "claude-primary,ollama:qwen2.5-coder:32b,openrouter:anthropic/claude-3.5-sonnet,openrouter:deepseek/deepseek-r1:free",
        trust: "regulated",
        zdr: true,
        "max-tokens": "200",
        json: true,
      },
      store: popStore,
      homeOverride: populatedHome,
      nowMs: NOW_MS,
      io: popCap.io,
      helpers: { loadHydratedPoolContext: demoPoolStub },
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
    });
    expect(popCode).toBe(0);
    expect(demoPoolStub).not.toHaveBeenCalled();
    const popPlan = JSON.parse(popCap.out.join("\n")) as BenchmarkPlan;
    expect(popPlan.targets.map((t) => `${t.accountId}::${t.modelId}`)).toEqual([
      "claude-primary::claude-opus-4-6",
      "ollama-local::qwen2.5-coder:32b",
      "openrouter-main::anthropic/claude-3.5-sonnet",
      "openrouter-main::deepseek/deepseek-r1:free",
    ]);
    expect(popPlan.requireZeroDataRetention).toBe(true);
    expect(popPlan.suite.defaultMaxTokens).toBe(200);
    expect(popPlan.estimatedCompletionTokens).toBe(4 * 3 * 200);
    expect(popPlan.guardrailSummary).toContain("Guardrails");
  });

  it("fails closed on live run when gateway is unreachable or returns 401/403/429, and never falls back offline on HTTP errors, redirects, oversized responses, bad payloads, or caller aborts", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const noPlistDir = path.join(tmpRoot, "no-plist");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeMultiProviderPool());

    const unreachableFetch: typeof fetch = (async () => {
      const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
      err.cause = { code: "ECONNREFUSED" };
      throw err;
    }) as typeof fetch;

    // 1. Live `run` with unreachable gateway MUST fail closed (exit 1, zero stdout)
    const liveUnreachCap = makeCapturingIo();
    const liveUnreachCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "coding_correctness",
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: liveUnreachCap.io,
      deps: { fetch: unreachableFetch, watchEnv: { HOME: userHome } },
    });
    expect(liveUnreachCode).toBe(1);
    expect(liveUnreachCap.out).toEqual([]);
    expect(liveUnreachCap.err.join("\n")).toMatch(/requires a reachable Headrace gateway/i);

    // 2. Live `run` with HTTP 401, 403, 429 fails closed cleanly
    for (const status of [401, 403, 429]) {
      const cap = makeCapturingIo();
      const code = await runBenchmarkCommand({
        positionals: ["run"],
        flags: {
          suite: "coding_correctness",
          gateway: "http://127.0.0.1:17842",
          "plist-dir": noPlistDir,
        },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        deps: {
          watchEnv: { HOME: userHome },
          fetch: (async () =>
            new Response(JSON.stringify({ error: `Blocked with status ${status}` }), {
              status,
              headers: { "content-type": "application/json" },
            })) as typeof fetch,
        },
      });
      expect(code).toBe(1);
      expect(cap.out).toEqual([]);
      expect(cap.err.join("\n")).toContain(`Blocked with status ${status}`);
    }

    // 3. `plan` / `run --dry-run` on HTTP 401 fails closed (NO offline fallback!)
    const dry401Cap = makeCapturingIo();
    const dry401Code = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        "dry-run": true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: dry401Cap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ error: "Admin token required" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(dry401Code).toBe(1);
    expect(dry401Cap.out).toEqual([]);
    expect(dry401Cap.err.join("\n")).toContain("Admin token required");

    // 4. Redirect error fails closed (NO offline fallback!)
    const redirCap = makeCapturingIo();
    const redirCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: { gateway: "http://127.0.0.1:17842", "plist-dir": noPlistDir },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: redirCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          throw new TypeError("fetch failed: unexpected redirect");
        }) as typeof fetch,
      },
    });
    expect(redirCode).toBe(1);
    expect(redirCap.out).toEqual([]);
    expect(redirCap.err.join("\n")).toMatch(/redirect/i);

    // 5. Oversized gateway response (> 8 MiB) fails closed (NO offline fallback!)
    const hugeCap = makeCapturingIo();
    const hugeCode = await runBenchmarkCommand({
      positionals: ["list"],
      flags: { gateway: "http://127.0.0.1:17842", "plist-dir": noPlistDir },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: hugeCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response("x".repeat(8 * 1024 * 1024 + 64), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(hugeCode).toBe(1);
    expect(hugeCap.err.join("\n")).toContain("limit");

    // 6. Malformed HTTP 200 JSON fails closed for list, plan, and live run
    const badLiveCap = makeCapturingIo();
    const badLiveCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: { gateway: "http://127.0.0.1:17842", "plist-dir": noPlistDir },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: badLiveCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ schemaVersion: 99, junk: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(badLiveCode).toBe(1);
    expect(badLiveCap.err.join("\n")).toContain("invalid benchmark run report");

    // 7. Non-loopback unreachable fails closed even on `plan` and `run --dry-run`
    const remoteUnreachCap = makeCapturingIo();
    const remoteUnreachCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        "dry-run": true,
        gateway: "https://bench-remote.example.com",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: remoteUnreachCap.io,
      deps: { fetch: unreachableFetch, watchEnv: { HOME: userHome } },
    });
    expect(remoteUnreachCode).toBe(1);
    expect(remoteUnreachCap.out).toEqual([]);

    // 8. Aborted caller AbortSignal fails closed (NO offline fallback!)
    const ctrl = new AbortController();
    ctrl.abort(new Error("user cancelled"));
    const abortCap = makeCapturingIo(ctrl.signal);
    const abortCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: { gateway: "http://127.0.0.1:17842", "plist-dir": noPlistDir },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: abortCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          throw err;
        }) as typeof fetch,
      },
    });
    expect(abortCode).toBe(1);
    expect(abortCap.out).toEqual([]);
  });

  it("enforces symlink-refused --file reading (target/parent/ancestor symlinks, directories, FIFOs, >256 KiB, C0/C1 control chars, invalid JSON, prototype keys, regex assertions) and rejects --suite + --file together", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    const workDir = path.join(tmpRoot, "work");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeMultiProviderPool());

    const promptCanary = "UNIQUE_CUSTOM_PROMPT_CANARY_98231";
    const validFile = path.join(workDir, "valid-suite.json");
    fs.writeFileSync(
      validFile,
      JSON.stringify(makeSampleCustomSuiteJson(promptCanary), null, 2),
      "utf8",
    );

    // 1. Valid custom suite file works offline on plan and run --dry-run (and NEVER leaks prompt text!)
    const planCap = makeCapturingIo();
    const planCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: { file: validFile, json: true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: planCap.io,
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
    });
    expect(planCode).toBe(0);
    const planRaw = planCap.out.join("\n");
    expect(planRaw).not.toContain(promptCanary);
    const parsedPlan = JSON.parse(planRaw) as BenchmarkPlan;
    expect(parsedPlan.suite.id).toBe("custom-smoke-suite");
    expect(parsedPlan.suite.builtin).toBe(false);
    expect(parsedPlan.suite.caseCount).toBe(1);

    // 1b. macOS `/tmp/...` system root symlink works seamlessly for a real file
    if (process.platform === "darwin") {
      const macTmpDir = fs.mkdtempSync("/tmp/headrace-v22-bench-mactmp-");
      tempDirs.push(macTmpDir);
      const macTmpSuite = path.join(macTmpDir, "suite.json");
      fs.writeFileSync(macTmpSuite, JSON.stringify(makeSampleCustomSuiteJson()), "utf8");
      const loaded = readCustomBenchmarkSuiteFile(macTmpSuite, userHome);
      expect(loaded.id).toBe("custom-smoke-suite");
    }

    // 2. Reject BOTH --suite and --file simultaneously
    const bothCap = makeCapturingIo();
    const bothCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: { suite: "coding_correctness", file: validFile, "dry-run": true },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: bothCap.io,
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
    });
    expect(bothCode).toBe(1);
    expect(bothCap.err.join("\n")).toMatch(/mutually exclusive/i);

    // 3. Refuse symlink target
    const targetLink = path.join(workDir, "suite-link.json");
    fs.symlinkSync(validFile, targetLink);
    const symTargetCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: targetLink },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: symTargetCap.io,
        deps: { watchEnv: { HOME: userHome } },
      }),
    ).toBe(1);
    expect(symTargetCap.err.join("\n")).toMatch(/symlink/i);
    expect(symTargetCap.err.join("\n")).not.toContain(tmpRoot);

    // 4. Refuse symlink parent directory
    const realParent = path.join(workDir, "real-parent");
    fs.mkdirSync(realParent, { recursive: true });
    fs.writeFileSync(
      path.join(realParent, "suite.json"),
      JSON.stringify(makeSampleCustomSuiteJson()),
      "utf8",
    );
    const linkParent = path.join(workDir, "link-parent");
    fs.symlinkSync(realParent, linkParent);
    const symParentCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: path.join(linkParent, "suite.json") },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: symParentCap.io,
        deps: { watchEnv: { HOME: userHome } },
      }),
    ).toBe(1);
    expect(symParentCap.err.join("\n")).toMatch(/symlink/i);
    expect(symParentCap.err.join("\n")).not.toContain(tmpRoot);

    // 5. Refuse symlink ancestor directory (nested real subdir under symlinked ancestor)
    const nestedReal = path.join(realParent, "nested");
    fs.mkdirSync(nestedReal, { recursive: true });
    fs.writeFileSync(
      path.join(nestedReal, "suite.json"),
      JSON.stringify(makeSampleCustomSuiteJson()),
      "utf8",
    );
    const symAncCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: path.join(linkParent, "nested", "suite.json") },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: symAncCap.io,
        deps: { watchEnv: { HOME: userHome } },
      }),
    ).toBe(1);
    expect(symAncCap.err.join("\n")).toMatch(/symlink/i);

    // 6. Refuse directory path
    const dirCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: realParent },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: dirCap.io,
        deps: { watchEnv: { HOME: userHome } },
      }),
    ).toBe(1);
    expect(dirCap.err.join("\n")).toMatch(/directory/i);

    // 7. Refuse FIFO named pipe without blocking
    if (process.platform !== "win32") {
      const fifoPath = path.join(workDir, "suite.fifo");
      execFileSync("mkfifo", [fifoPath]);
      const fifoCap = makeCapturingIo();
      expect(
        await runBenchmarkCommand({
          positionals: ["plan"],
          flags: { file: fifoPath },
          store,
          homeOverride: home,
          nowMs: NOW_MS,
          io: fifoCap.io,
          deps: { watchEnv: { HOME: userHome } },
        }),
      ).toBe(1);
      expect(fifoCap.err.join("\n")).toMatch(/regular file|fifo/i);
    }

    // 8. Exact 256 KiB file accepted; 256 KiB + 1 byte refused
    const baseJson = JSON.stringify(makeSampleCustomSuiteJson());
    const exactLimitFile = path.join(workDir, "exact-limit.json");
    const padLen = MAX_BENCHMARK_FILE_BYTES - Buffer.byteLength(baseJson, "utf8");
    fs.writeFileSync(exactLimitFile, `${baseJson}${" ".repeat(padLen)}`, "utf8");
    expect(fs.statSync(exactLimitFile).size).toBe(MAX_BENCHMARK_FILE_BYTES);
    expect(readCustomBenchmarkSuiteFile(exactLimitFile, userHome).id).toBe("custom-smoke-suite");

    const oversizedFile = path.join(workDir, "oversized.json");
    fs.writeFileSync(oversizedFile, " ".repeat(MAX_BENCHMARK_FILE_BYTES + 1), "utf8");
    const overCap = makeCapturingIo();
    expect(
      await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: oversizedFile },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: overCap.io,
        deps: { watchEnv: { HOME: userHome } },
      }),
    ).toBe(1);
    expect(overCap.err.join("\n")).toContain(String(MAX_BENCHMARK_FILE_BYTES));

    // 9. Refuse raw & JSON-escaped C0/C1 control chars, invalid JSON, prototype keys, and regex assertions
    const badFiles: Array<{ name: string; content: string; expectRe: RegExp }> = [
      {
        name: "raw-esc.json",
        content: JSON.stringify(makeSampleCustomSuiteJson("hello")).replace(
          "hello",
          "hello\u001b[31m",
        ),
        expectRe: /control/i,
      },
      {
        name: "raw-c1.json",
        content: JSON.stringify(makeSampleCustomSuiteJson("hello")).replace(
          "hello",
          "hello\u009b31m",
        ),
        expectRe: /control/i,
      },
      {
        name: "escaped-esc.json",
        content: JSON.stringify(makeSampleCustomSuiteJson("hello\u001b[31m")),
        expectRe: /control/i,
      },
      {
        name: "escaped-c1.json",
        content: JSON.stringify(makeSampleCustomSuiteJson("hello\u0085world")),
        expectRe: /control/i,
      },
      {
        name: "invalid.json",
        content: "{not valid json",
        expectRe: /valid JSON/i,
      },
      {
        name: "proto-key.json",
        content: `{"__proto__":{"polluted":true},"id":"proto-test","taskClass":"backend_implementation","cases":[]}`,
        expectRe: /prototype/i,
      },
      {
        name: "regex-assertion.json",
        content: JSON.stringify({
          id: "regex-attempt",
          taskClass: "backend_implementation",
          cases: [
            {
              id: "c1",
              title: "Regex Forbidden",
              prompt: "Hello",
              assertions: [{ type: "regex", pattern: "(a+)+" }],
            },
          ],
        }),
        expectRe: /forbidden|regex|declarative/i,
      },
    ];

    for (const bf of badFiles) {
      const fPath = path.join(workDir, bf.name);
      fs.writeFileSync(fPath, bf.content, "utf8");
      const cap = makeCapturingIo();
      const code = await runBenchmarkCommand({
        positionals: ["plan"],
        flags: { file: fPath },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        deps: { watchEnv: { HOME: userHome } },
      });
      expect(code, `expected exit 1 for ${bf.name}`).toBe(1);
      expect(cap.err.join("\n"), `error mismatch for ${bf.name}`).toMatch(bf.expectRe);
      expect(cap.err.join("\n")).not.toContain(tmpRoot);
    }
  });

  it("parses --targets CSV cleanly without breaking Ollama ':' or OpenRouter '/' model IDs and rejects invalid target lists", () => {
    const parsed = parseBenchmarkTargetsCsv(
      "ollama:qwen2.5-coder:32b, qwen2.5-coder:32b, openrouter:anthropic/claude-3.5-sonnet, openrouter:deepseek/deepseek-r1:free, anthropic/claude-3.5-sonnet, claude-primary",
    );
    expect(parsed).toEqual([
      "ollama:qwen2.5-coder:32b",
      "qwen2.5-coder:32b",
      "openrouter:anthropic/claude-3.5-sonnet",
      "openrouter:deepseek/deepseek-r1:free",
      "anthropic/claude-3.5-sonnet",
      "claude-primary",
    ]);

    expect(() => parseBenchmarkTargetsCsv("")).toThrow();
    expect(() => parseBenchmarkTargetsCsv("openai,,anthropic")).toThrow(/empty target/i);
    expect(() => parseBenchmarkTargetsCsv(",openai")).toThrow(/empty target/i);
    expect(() => parseBenchmarkTargetsCsv("openai,")).toThrow(/empty target/i);
    expect(() => parseBenchmarkTargetsCsv(`openai,${SYNTH_SK_PROJ}`)).toThrow();
    expect(() => parseBenchmarkTargetsCsv(`openai,${SYNTH_EMAIL}`)).toThrow();
    expect(() => parseBenchmarkTargetsCsv("openai,__proto__")).toThrow();
    expect(() =>
      parseBenchmarkTargetsCsv(Array.from({ length: 13 }, (_, idx) => `acct-${idx + 1}`).join(",")),
    ).toThrow(/maximum/i);
  });

  it("refuses non-loopback --gateway with --auth-token-file or --admin-token-file BEFORE reading disk, and never attaches local tokens to non-loopback URLs", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "user-home");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const authFile = path.join(home, "vault", "gateway-auth.token");
    const adminFile = path.join(home, "vault", "gateway-admin.token");
    writeFile0600(authFile, `${SYNTH_AUTH_TOKEN}\n`);
    writeFile0600(adminFile, `${SYNTH_ADMIN_TOKEN}\n`);

    const readSpy = vi.fn(() => SYNTH_AUTH_TOKEN);
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));

    // Pre-read refusal for --auth-token-file AND --admin-token-file across list/plan/run
    for (const testCase of [
      { positionals: ["list"], flags: { "auth-token-file": authFile } },
      { positionals: ["plan"], flags: { "auth-token-file": authFile } },
      { positionals: ["plan"], flags: { "admin-token-file": adminFile } },
      { positionals: ["run"], flags: { "dry-run": true, "admin-token-file": adminFile } },
      {
        positionals: ["run"],
        flags: { "auth-token-file": authFile, "admin-token-file": adminFile },
      },
    ]) {
      const cap = makeCapturingIo();
      const code = await runBenchmarkCommand({
        positionals: testCase.positionals,
        flags: {
          gateway: "https://remote-bench.example.com",
          ...testCase.flags,
        },
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        helpers: { readGatewayTokenFile: readSpy },
        deps: { fetch: fetchSpy as unknown as typeof fetch, watchEnv: { HOME: userHome } },
      });
      expect(code).toBe(1);
      expect(cap.err.join("\n")).toMatch(/non-loopback/i);
    }
    expect(readSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Non-loopback gateway WITHOUT token files must NEVER attach env/vault Authorization or Admin headers
    let observedHeaders: Record<string, string> | undefined;
    const remoteOkCap = makeCapturingIo();
    const remoteOkCode = await runBenchmarkCommand({
      positionals: ["list"],
      flags: {
        gateway: "https://remote-bench.example.com",
        json: true,
        "plist-dir": path.join(tmpRoot, "no-plist"),
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: remoteOkCap.io,
      deps: {
        watchEnv: {
          HOME: userHome,
          HEADRACE_GATEWAY_TOKEN: SYNTH_AUTH_TOKEN,
          HEADRACE_ADMIN_TOKEN: SYNTH_ADMIN_TOKEN,
        },
        fetch: (async (_url, init) => {
          observedHeaders = (init?.headers ?? {}) as Record<string, string>;
          return new Response(
            JSON.stringify({ schemaVersion: 1, suites: listBuiltinBenchmarkSuites(userHome) }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    });
    expect(remoteOkCode).toBe(0);
    expect(observedHeaders?.authorization).toBeUndefined();
    expect(observedHeaders?.["x-headrace-admin-token"]).toBeUndefined();
  });

  it("re-scrubs leaked tokens, secrets, PII, host paths, ANSI codes, and injected prompt/response fields from gateway responses and HTTP errors", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "Users", "alicedev");
    const noPlistDir = path.join(tmpRoot, "no-plist");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const authFile = path.join(home, "vault", "gateway-auth.token");
    const adminFile = path.join(home, "vault", "gateway-admin.token");
    writeFile0600(authFile, `${SYNTH_CUSTOM_AUTH}\n`);
    writeFile0600(adminFile, `${SYNTH_CUSTOM_ADMIN}\n`);

    const promptLeak = "LEAKED_PROMPT_CANARY_XYZ";
    const responseLeak = "LEAKED_RESPONSE_CANARY_UVW";

    const baseReport = makeSampleRunReport(userHome);
    const poisonedReport = {
      ...baseReport,
      prompt: promptLeak,
      response: responseLeak,
      advisories: [
        `Leaked ${SYNTH_CUSTOM_AUTH} ${SYNTH_CUSTOM_ADMIN} ${SYNTH_SK_PROJ} ${SYNTH_GHP} ${SYNTH_GLPAT} ${SYNTH_AIZA} ${SYNTH_AKIA} ${SYNTH_EMAIL} ${userHome}/secret.env ${home}/vault \u001b[31mRED\u001b[0m \u009b31mC1\u009b0m`,
      ],
      caseResults: baseReport.caseResults.map((r) => ({
        ...r,
        prompt: promptLeak,
        rawResponse: responseLeak,
        error: `Failed at ${userHome}/app with ${SYNTH_CUSTOM_ADMIN} and ${SYNTH_SK_PROJ}`,
      })),
    };

    const runCap = makeCapturingIo();
    const runCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: runCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(poisonedReport), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(runCode).toBe(0);
    const runOut = runCap.out.join("\n");
    for (const canary of [
      SYNTH_CUSTOM_AUTH,
      SYNTH_CUSTOM_ADMIN,
      SYNTH_SK_PROJ,
      SYNTH_GHP,
      SYNTH_GLPAT,
      SYNTH_AIZA,
      SYNTH_AKIA,
      SYNTH_EMAIL,
      userHome,
      home,
      "alicedev",
      promptLeak,
      responseLeak,
    ]) {
      expect(runOut).not.toContain(canary);
    }
    expect(hasDisallowedAnsiOrControl(runOut)).toBe(false);

    // Poisoned gateway `list` response with injected prompt/response and prototype id
    const baseSuites = listBuiltinBenchmarkSuites(userHome);
    const poisonedSuites = baseSuites.map((s, idx) => ({
      ...s,
      id: idx === 0 ? "constructor" : s.id,
      description: `Leak ${SYNTH_CUSTOM_AUTH} ${SYNTH_EMAIL} ${userHome}/file`,
      cases: s.cases.map((c) => ({
        ...c,
        prompt: promptLeak,
        response: responseLeak,
      })),
    }));
    const listCap = makeCapturingIo();
    const listCode = await runBenchmarkCommand({
      positionals: ["list"],
      flags: {
        json: true,
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: listCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ schemaVersion: 1, suites: poisonedSuites }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(listCode).toBe(0);
    const listOut = listCap.out.join("\n");
    expect(listOut).not.toContain(SYNTH_CUSTOM_AUTH);
    expect(listOut).not.toContain(SYNTH_EMAIL);
    expect(listOut).not.toContain(userHome);
    expect(listOut).not.toContain(promptLeak);
    expect(listOut).not.toContain(responseLeak);
    const parsedSuites = JSON.parse(listOut) as { suites: BenchmarkSuiteSummary[] };
    expect(parsedSuites.suites[0]?.id).toBe("suite-1");

    // Poisoned HTTP 500 error body with secret straddling 240-char truncation boundary MUST be scrubbed BEFORE truncating
    const boundaryPayload = `${"A".repeat(232)} ${SYNTH_SK_PROJ} ${SYNTH_CUSTOM_ADMIN} ${userHome}/secret`;
    const errCap = makeCapturingIo();
    const errCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": authFile,
        "admin-token-file": adminFile,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: errCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify({ error: boundaryPayload }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(errCode).toBe(1);
    const errText = errCap.err.join("\n");
    expect(errText).not.toContain("BenchCanary");
    expect(errText).not.toContain(SYNTH_SK_PROJ);
    expect(errText).not.toContain(SYNTH_CUSTOM_ADMIN);
    expect(errText).not.toContain(userHome);
  });

  it("rejects unknown flags, malformed flags, subcommand-mismatched flags, unexpected positionals, and invalid flag values without leaking secrets or host paths", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "Users", "bobdev");
    fs.mkdirSync(userHome, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();

    const invalidCases: Array<{
      label: string;
      positionals: string[];
      flags: Record<string, string | boolean>;
    }> = [
      { label: "unknown subcommand", positionals: ["explode"], flags: {} },
      { label: "empty subcommand", positionals: [""], flags: {} },
      { label: "extra positional on list", positionals: ["list", "extra"], flags: {} },
      { label: "extra positional on plan", positionals: ["plan", "extra"], flags: {} },
      { label: "extra positional on run", positionals: ["run", "extra"], flags: {} },
      { label: "unknown flag", positionals: ["list"], flags: { "bogus-flag": true } },
      {
        label: "unknown flag with secret",
        positionals: ["list"],
        flags: { [SYNTH_SK_PROJ]: true },
      },
      {
        label: "unknown flag with host path",
        positionals: ["list"],
        flags: { [`${userHome}/secret`]: true },
      },
      { label: "non-boolean --json", positionals: ["list"], flags: { json: "yes" } },
      { label: "non-boolean --dry-run", positionals: ["run"], flags: { "dry-run": "true" } },
      { label: "non-boolean --zdr", positionals: ["plan"], flags: { zdr: "1" } },
      { label: "boolean --suite", positionals: ["plan"], flags: { suite: true } },
      { label: "empty --targets", positionals: ["plan"], flags: { targets: "   " } },
      { label: "control char in --file", positionals: ["plan"], flags: { file: "a\u001bb.json" } },
      {
        label: "suite flag on list",
        positionals: ["list"],
        flags: { suite: "coding_correctness" },
      },
      { label: "dry-run flag on list", positionals: ["list"], flags: { "dry-run": true } },
      { label: "timeout-sec flag on plan", positionals: ["plan"], flags: { "timeout-sec": "30" } },
      {
        label: "record-calibration flag on plan",
        positionals: ["plan"],
        flags: { "record-calibration": true },
      },
      { label: "dry-run flag on plan", positionals: ["plan"], flags: { "dry-run": true } },
      { label: "unknown suite id", positionals: ["plan"], flags: { suite: "nonexistent_suite" } },
      { label: "invalid trust", positionals: ["plan"], flags: { trust: "top_secret" } },
      { label: "max-tokens too low", positionals: ["plan"], flags: { "max-tokens": "4" } },
      { label: "max-tokens non-int", positionals: ["plan"], flags: { "max-tokens": "128.5" } },
      { label: "timeout-sec zero", positionals: ["run"], flags: { "timeout-sec": "0" } },
      { label: "timeout-sec > 120", positionals: ["run"], flags: { "timeout-sec": "121" } },
      {
        label: "invalid gateway scheme",
        positionals: ["list"],
        flags: { gateway: "javascript:alert(1)" },
      },
      {
        label: "file gateway scheme",
        positionals: ["plan"],
        flags: { gateway: "file:///etc/passwd" },
      },
    ];

    for (const tc of invalidCases) {
      const cap = makeCapturingIo();
      const code = await runBenchmarkCommand({
        positionals: tc.positionals,
        flags: tc.flags,
        store,
        homeOverride: home,
        nowMs: NOW_MS,
        io: cap.io,
        deps: { nowMs: () => NOW_MS, watchEnv: { HOME: userHome } },
      });
      expect(code, `expected exit 1 for '${tc.label}'`).toBe(1);
      const errText = cap.err.join("\n");
      expect(errText.length, `expected stderr for '${tc.label}'`).toBeGreaterThan(0);
      expect(errText).not.toContain(SYNTH_SK_PROJ);
      expect(errText).not.toContain(userHome);
      expect(errText).not.toContain("bobdev");
      expect(hasDisallowedAnsiOrControl(errText)).toBe(false);
    }
  });

  it("refuses symlinked --home directory in offline plan mode (fail-closed)", async () => {
    const tmpRoot = makeTempDir();
    const realHome = path.join(tmpRoot, "real-home");
    fs.mkdirSync(realHome, { recursive: true, mode: 0o700 });
    const symlinkHome = path.join(tmpRoot, "sym-home");
    fs.symlinkSync(realHome, symlinkHome);

    const store = new HeadraceStore(symlinkHome);
    const cap = makeCapturingIo();
    const code = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: { home: symlinkHome, suite: "fast_triage_latency" },
      store,
      homeOverride: symlinkHome,
      nowMs: NOW_MS,
      io: cap.io,
      deps: { nowMs: () => NOW_MS, watchEnv: { HOME: tmpRoot } },
    });
    expect(code).toBe(1);
    expect(cap.err.join("\n")).toContain("symlinked");
  });

  it("renders gateway BenchmarkPlan on --dry-run, preserves scrubbed gateway run-status metadata in live --json, and fails non-zero when --record-calibration persistence fails", async () => {
    const tmpRoot = makeTempDir();
    const home = path.join(tmpRoot, "headrace-home");
    const userHome = path.join(tmpRoot, "Users", "bobdev");
    const noPlistDir = path.join(tmpRoot, "no-plists");
    fs.mkdirSync(userHome, { recursive: true });
    fs.mkdirSync(noPlistDir, { recursive: true });
    const store = new HeadraceStore(home);
    store.initDirs();
    writeFile0600(path.join(home, "vault", "gateway-auth.token"), `${SYNTH_AUTH_TOKEN}\n`);
    writeFile0600(path.join(home, "vault", "gateway-admin.token"), `${SYNTH_ADMIN_TOKEN}\n`);

    const samplePlan = planBenchmarkRun({
      accounts: makeMultiProviderPool(),
      request: {
        suiteId: "coding_correctness",
        targets: ["ollama:qwen2.5-coder:32b", "openrouter:anthropic/claude-3.5-sonnet"],
        trustTier: "regulated",
        requireZeroDataRetention: true,
        dryRun: true,
      },
      nowMs: NOW_MS,
      homeDir: userHome,
    });
    const sampleReport = makeSampleRunReport(userHome);

    // 1. `--dry-run` against real BenchmarkRunHttpResponse (has BOTH report fields AND `plan`) renders `plan` in text AND JSON modes.
    const realDryRunGatewayPayload = {
      ...sampleReport,
      dryRun: true,
      totalExecutions: 0,
      overallPassRate: 0,
      overallAvgQualityScore: 0,
      totalTokens: 0,
      totalEstimatedUsd: 0,
      winner: null,
      caseResults: [],
      calibrationObservations: [],
      runId: "bench_dryrun001",
      plan: samplePlan,
      calibrationRecorded: false,
      observationsRecorded: 0,
    };

    const dryTextCap = makeCapturingIo();
    const dryTextCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "coding_correctness",
        "dry-run": true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: dryTextCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(realDryRunGatewayPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(dryTextCode).toBe(0);
    const dryTextOut = dryTextCap.out.join("\n");
    expect(dryTextOut).toContain("Headrace Benchmark Plan: coding_correctness");
    expect(dryTextOut).toContain("Budget Estimate:");
    expect(dryTextOut).not.toContain("Headrace Benchmark Report:");

    const dryJsonCap = makeCapturingIo();
    const dryJsonCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "coding_correctness",
        "dry-run": true,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: dryJsonCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(realDryRunGatewayPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(dryJsonCode).toBe(0);
    const dryJsonObj = JSON.parse(dryJsonCap.out.join("\n")) as BenchmarkPlan;
    expect(dryJsonObj.plannedAt).toBe(samplePlan.plannedAt);
    expect(dryJsonObj.targets).toHaveLength(samplePlan.targets.length);
    expect(dryJsonObj.totalInvocations).toBe(samplePlan.totalInvocations);

    // 2. Live `--record-calibration --json` preserves runId, plan, calibrationRecorded, observationsRecorded, workspaceId (and drops dirty values).
    const liveOkPayload = {
      ...sampleReport,
      recordCalibration: true,
      runId: "bench_a1b2c3d4e5f6",
      plan: samplePlan,
      calibrationRecorded: true,
      observationsRecorded: 2,
      workspaceId: "ws-prod-bench",
    };
    const liveOkCap = makeCapturingIo();
    const liveOkCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        "record-calibration": true,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: liveOkCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(liveOkPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(liveOkCode).toBe(0);
    const liveOkJson = JSON.parse(liveOkCap.out.join("\n")) as BenchmarkRunReport & {
      runId?: string;
      plan?: BenchmarkPlan;
      calibrationRecorded?: boolean;
      observationsRecorded?: number;
      workspaceId?: string;
    };
    expect(liveOkJson.runId).toBe("bench_a1b2c3d4e5f6");
    expect(liveOkJson.calibrationRecorded).toBe(true);
    expect(liveOkJson.observationsRecorded).toBe(2);
    expect(liveOkJson.workspaceId).toBe("ws-prod-bench");
    expect(liveOkJson.plan?.suite.id).toBe(samplePlan.suite.id);

    // 3. Live `--record-calibration` when gateway persistence FAILS (calibrationRecorded: false with non-empty calibrationObservations)
    //    preserves `calibrationRecorded: false`, surfaces error, and exits non-zero (code 1)!
    const calFailPayload = {
      ...sampleReport,
      recordCalibration: true,
      calibrationObservations: [
        {
          modelId: "claude-sonnet-4-6",
          taskClass: "bug_triage_debugging",
          trials: 3,
          successes: 3,
          updatedAt: new Date(NOW_MS).toISOString(),
        },
      ],
      runId: SYNTH_SK_PROJ, // dirty secret runId MUST be dropped!
      plan: samplePlan,
      calibrationRecorded: false,
      observationsRecorded: 0,
      workspaceId: `${userHome}/evil`, // dirty host-path workspaceId MUST be dropped!
    };

    const failJsonCap = makeCapturingIo();
    const failJsonCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        "record-calibration": true,
        json: true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: failJsonCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(calFailPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(failJsonCode).toBe(1);
    const failJsonRaw = failJsonCap.out.join("\n");
    expect(failJsonRaw).not.toContain(SYNTH_SK_PROJ);
    expect(failJsonRaw).not.toContain("bobdev");
    const failJsonObj = JSON.parse(failJsonRaw) as BenchmarkRunReport & {
      runId?: string;
      calibrationRecorded?: boolean;
      observationsRecorded?: number;
      workspaceId?: string;
    };
    expect(failJsonObj.calibrationRecorded).toBe(false);
    expect(failJsonObj.observationsRecorded).toBe(0);
    expect(failJsonObj.runId).toBeUndefined();
    expect(failJsonObj.workspaceId).toBeUndefined();
    expect(failJsonCap.err.join("\n")).toContain("failed to persist calibration");

    const failTextCap = makeCapturingIo();
    const failTextCode = await runBenchmarkCommand({
      positionals: ["run"],
      flags: {
        suite: "fast_triage_latency",
        "record-calibration": true,
        gateway: "http://127.0.0.1:17842",
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: failTextCap.io,
      deps: {
        watchEnv: { HOME: userHome },
        fetch: (async () =>
          new Response(JSON.stringify(calFailPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as typeof fetch,
      },
    });
    expect(failTextCode).toBe(1);
    expect(failTextCap.out.join("\n")).toContain("Calibration Persisted: FAILED");
    expect(failTextCap.err.join("\n")).toContain("failed to persist calibration");

    // 4. Env gateway/admin tokens are merged into activeTokens and scrubbed even when
    //    --auth-token-file supplies a distinct token.
    const distinctFileToken = ["file", "tok", "distinct", "7711"].join("_");
    const envOnlyGatewayToken = ["env", "gw", "distinct", "8822"].join("_");
    const envOnlyAdminToken = ["env", "adm", "distinct", "9933"].join("_");
    const tokenFilePath = path.join(home, "gw-token.txt");
    fs.writeFileSync(tokenFilePath, `${distinctFileToken}\n`, { mode: 0o600 });

    const envScrubCap = makeCapturingIo();
    const envScrubCode = await runBenchmarkCommand({
      positionals: ["plan"],
      flags: {
        suite: "fast_triage_latency",
        gateway: "http://127.0.0.1:17842",
        "auth-token-file": tokenFilePath,
        "plist-dir": noPlistDir,
      },
      store,
      homeOverride: home,
      nowMs: NOW_MS,
      io: envScrubCap.io,
      deps: {
        watchEnv: {
          HOME: userHome,
          HEADRACE_GATEWAY_TOKEN: envOnlyGatewayToken,
          HEADRACE_ADMIN_TOKEN: envOnlyAdminToken,
        },
        fetch: (async () =>
          new Response(
            JSON.stringify({
              error: `Leak ${distinctFileToken} ${envOnlyGatewayToken} ${envOnlyAdminToken}`,
            }),
            {
              status: 502,
              headers: { "content-type": "application/json" },
            },
          )) as typeof fetch,
      },
    });
    expect(envScrubCode).toBe(1);
    const envScrubErr = envScrubCap.err.join("\n");
    expect(envScrubErr).not.toContain(distinctFileToken);
    expect(envScrubErr).not.toContain(envOnlyGatewayToken);
    expect(envScrubErr).not.toContain(envOnlyAdminToken);
  });
});
