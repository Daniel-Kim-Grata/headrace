import { execFile as nodeExecFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AdapterRegistry, MockProviderAdapter, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  type HostCapabilities,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  type SwarmRunRecord,
  createDemoPool,
} from "@headrace/core";
import { startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CliRuntimeDeps,
  type DaemonExecFileFn,
  LAUNCH_AGENT_FILENAME,
  LAUNCH_AGENT_LABEL,
  generateLaunchAgentPlist,
  getDaemonStatus,
  parseArgs,
  readDaemonPlistConfig,
  resolveStableNodeExecPath,
  runCli,
} from "../src/index.js";

const execFileAsync = promisify(nodeExecFile);
const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v09-cli-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  options?: { signal?: AbortSignal; deps?: CliRuntimeDeps },
): Promise<{ code: number; out: string; err: string; outLines: string[] }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
      signal: options?.signal,
    },
    options?.deps,
  );
  return { code, out: outLines.join("\n"), err: errLines.join("\n"), outLines };
}

function makeRichTelemetrySnapshot(nowMs: number): LocalTelemetrySnapshot {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return {
    capturedAt: new Date(nowMs).toISOString(),
    providers: [
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        installed: true,
        authenticated: true,
        planTier: "ultra",
        models: ["gemini-2.5-pro", "claude-sonnet-4-6", "gpt-5.4"],
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.88,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(3 * 3_600_000),
          },
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.76,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(4 * 86_400_000),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.25,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(90 * 60_000),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.54,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(4 * 86_400_000),
          },
        ],
        activeSessions: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            sessionId: "agy-conv-101",
            model: "gemini-2.5-pro",
            status: "active",
            updatedAt: iso(-30_000),
            source: "antigravity_brain",
          },
        ],
        usage: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            model: "gemini-2.5-pro",
            inputTokens: 42_000,
            outputTokens: 8_500,
            thinkingTokens: 3_000,
            estimatedCostUsd: 0.245,
            turns: 11,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        planTier: "max_20x",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(45 * 60_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.62,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(2 * 86_400_000),
          },
        ],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max #1",
            sessionId: "claude-sess-77",
            pid: 4242,
            cwd: "/workspace/headrace",
            model: "claude-opus-4-6",
            status: "active",
            updatedAt: iso(-15_000),
            source: "claude_pid",
          },
        ],
        usage: [
          {
            provider: "anthropic",
            accountLabel: "Claude Max #1",
            model: "claude-opus-4-6",
            inputTokens: 120_000,
            outputTokens: 18_000,
            cacheReadTokens: 80_000,
            estimatedCostUsd: 1.42,
            turns: 19,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: ["Hit 429 burst limit for user@example.com org_secret123456"],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-promax",
        label: "Codex ProMax",
        installed: true,
        authenticated: true,
        planTier: "pro",
        models: ["gpt-5.4", "gpt-5.3-codex"],
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.91,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.84,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(3 * 86_400_000),
          },
        ],
        activeSessions: [
          {
            provider: "openai",
            accountLabel: "Codex ProMax",
            sessionId: "codex-thread-88",
            model: "gpt-5.4",
            status: "active",
            updatedAt: iso(-45_000),
            source: "codex_rollout",
          },
        ],
        usage: [
          {
            provider: "openai",
            accountLabel: "Codex ProMax",
            model: "gpt-5.4",
            inputTokens: 60_000,
            outputTokens: 14_000,
            estimatedCostUsd: 0.68,
            turns: 9,
            windowHours: 24,
          },
        ],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "google",
        adapterKind: "gemini_cli",
        accountId: "gemini-cli-host",
        label: "Gemini CLI",
        installed: true,
        authenticated: true,
        planTier: "ai-pro",
        models: ["gemini-2.5-pro", "gemini-2.5-flash"],
        windows: [
          {
            kind: "daily",
            remainingFraction: 0.95,
            windowDurationMs: 86_400_000,
            resetsAt: iso(16 * 3_600_000),
          },
        ],
        activeSessions: [],
        usage: [],
        useHostHome: true,
        advisories: [],
      },
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-local",
        label: "Ollama (Local)",
        installed: true,
        authenticated: true,
        planTier: "local-free",
        models: ["qwen2.5-coder:32b", "llama3.3:70b"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        sessionId: "claude-sess-77",
        pid: 4242,
        cwd: "/workspace/headrace",
        model: "claude-opus-4-6",
        status: "active",
        updatedAt: iso(-15_000),
        source: "claude_pid",
      },
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        sessionId: "agy-conv-101",
        model: "gemini-2.5-pro",
        status: "active",
        updatedAt: iso(-30_000),
        source: "antigravity_brain",
      },
      {
        provider: "openai",
        accountLabel: "Codex ProMax",
        sessionId: "codex-thread-88",
        model: "gpt-5.4",
        status: "active",
        updatedAt: iso(-45_000),
        source: "codex_rollout",
      },
    ],
    stalledSessions: [
      {
        sessionId: "claude-sess-77",
        tool: "claude",
        cwd: "/workspace/headrace",
        lastActivityAt: iso(-120_000),
        stopReason: "rate_limit_burst",
        resetsAt: iso(45 * 60_000),
        detail: "HTTP 429 burst window reached",
        recommendedAccountId: "codex-promax",
        recommendedModelId: "gpt-5.4",
      },
    ],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 120_000,
        outputTokens: 18_000,
        cacheReadTokens: 80_000,
        estimatedCostUsd: 1.42,
        turns: 19,
        windowHours: 24,
      },
      {
        provider: "openai",
        accountLabel: "Codex ProMax",
        model: "gpt-5.4",
        inputTokens: 60_000,
        outputTokens: 14_000,
        estimatedCostUsd: 0.68,
        turns: 9,
        windowHours: 24,
      },
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        model: "gemini-2.5-pro",
        inputTokens: 42_000,
        outputTokens: 8_500,
        thinkingTokens: 3_000,
        estimatedCostUsd: 0.245,
        turns: 11,
        windowHours: 24,
      },
    ],
    totalEstimatedCostUsd: 2.345,
    ollamaModels: [
      { name: "qwen2.5-coder:32b", parameterSize: "32B", sizeBytes: 19 * 1024 ** 3 },
      { name: "llama3.3:70b", parameterSize: "70B", sizeBytes: 42 * 1024 ** 3 },
    ],
    ollamaLoadedModels: [
      {
        name: "qwen2.5-coder:32b",
        sizeBytes: 19 * 1024 ** 3,
        sizeVramBytes: 18.4 * 1024 ** 3,
        expiresAt: iso(15 * 60_000),
      },
    ],
    advisories: [
      "[Claude Max #1] Hit 429 burst limit for user@example.com org_secret123456 550e8400-e29b-41d4-a716-446655440000",
    ],
  };
}

function makeThreeFamilyPool(nowMs: number): AccountRecord[] {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return [
    {
      id: "acct-openai",
      label: "OpenAI Sub",
      provider: "openai",
      planName: "pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.4", "gpt-5.3-codex"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(2 * 86_400_000),
          },
        ],
      },
    },
    {
      id: "acct-anthropic",
      label: "Anthropic Max",
      provider: "anthropic",
      planName: "max",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.85,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
          {
            kind: "weekly",
            remainingFraction: 0.75,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(3 * 86_400_000),
          },
        ],
      },
    },
    {
      id: "acct-google",
      label: "Antigravity Dual Pool",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      adapterKind: "mock",
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-2.5-pro", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.8,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(4 * 3_600_000),
          },
        ],
      },
    },
  ];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.9.0 CLI orchestrator: flags, providers/adapters, help, and pool add", () => {
  it("parses all v0.9 flags cleanly and prints complete help", async () => {
    const parsed = parseArgs([
      "sync-local",
      "--apply",
      "--dry-run",
      "--watch",
      "15",
      "--ollama-url",
      "http://127.0.0.1:11434",
      "--hours",
      "48",
      "--cross-family=false",
      "--plist-dir",
      "/tmp/plists",
      "--lines",
      "80",
      "--json",
    ]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.flags).toMatchObject({
      apply: true,
      "dry-run": true,
      watch: "15",
      "ollama-url": "http://127.0.0.1:11434",
      hours: "48",
      "cross-family": false,
      "plist-dir": "/tmp/plists",
      lines: "80",
      json: true,
    });

    const helpRes = await execCli(["help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain("headrace discover");
    expect(helpRes.out).toContain("headrace sync-local");
    expect(helpRes.out).toContain("headrace usage");
    expect(helpRes.out).toContain("headrace swarm run");
    expect(helpRes.out).toContain("headrace infra");
    expect(helpRes.out).toContain("headrace daemon");
    expect(helpRes.out).toContain("antigravity");
    expect(helpRes.out).toContain("agy_cli");
    expect(helpRes.out).toContain("ollama");
  });

  it("supports pool add for antigravity/agy_cli and local/ollama with strict URL validation", async () => {
    const home = makeTempDir();

    const agyRes = await execCli([
      "pool",
      "add",
      "--id",
      "agy-primary",
      "--provider",
      "antigravity",
      "--models",
      "gemini-2.5-pro,claude-sonnet-4-6",
      "--home",
      home,
      "--json",
    ]);
    expect(agyRes.code).toBe(0);
    const agyAdded = (JSON.parse(agyRes.out) as { added: AccountRecord }).added;
    expect(agyAdded.provider).toBe("antigravity");
    expect(agyAdded.adapterKind).toBe("agy_cli");
    expect(agyAdded.billingKind).toBe("subscription");
    expect(agyAdded.quotaPools?.gemini).toBeDefined();
    expect(agyAdded.quotaPools?.["3p"]).toBeDefined();

    const ollamaRes = await execCli([
      "pool",
      "add",
      "--id",
      "ollama-box",
      "--provider",
      "local",
      "--models",
      "qwen2.5-coder:32b",
      "--home",
      home,
      "--json",
    ]);
    expect(ollamaRes.code).toBe(0);
    const ollamaAdded = (JSON.parse(ollamaRes.out) as { added: AccountRecord }).added;
    expect(ollamaAdded.provider).toBe("local");
    expect(ollamaAdded.adapterKind).toBe("ollama");
    expect(ollamaAdded.billingKind).toBe("local_free");
    expect(ollamaAdded.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(ollamaAdded.zeroDataRetention).toBe(true);

    // Reject non-loopback HTTP Ollama base URL
    const badOllama = await execCli([
      "pool",
      "add",
      "--id",
      "ollama-bad",
      "--provider",
      "local",
      "--adapter",
      "ollama",
      "--base-url",
      "http://192.168.1.99:11434",
      "--models",
      "llama3.3:70b",
      "--home",
      home,
    ]);
    expect(badOllama.code).toBe(1);
    expect(badOllama.err).toMatch(/loopback|https/i);
  });
});

describe("v0.9.0 CLI: discover and sync-local (--apply, --dry-run, --watch)", () => {
  it("renders dual-pool Antigravity + Claude + Codex + Gemini + Ollama table and scrubs PII without mutating pool.json", async () => {
    const home = makeTempDir();
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const snapshot = makeRichTelemetrySnapshot(nowMs);
    let capturedOllamaUrl: string | undefined;

    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async (opts) => {
        capturedOllamaUrl = opts?.ollamaBaseUrl;
        return snapshot;
      },
    };

    const res = await execCli(
      ["discover", "--ollama-url", "http://127.0.0.1:11434", "--home", home],
      { deps },
    );
    expect(res.code).toBe(0);
    expect(capturedOllamaUrl).toBe("http://127.0.0.1:11434");
    expect(res.out).toContain("antigravity-host");
    expect(res.out).toContain("gemini:");
    expect(res.out).toContain("3p:");
    expect(res.out).toContain("claude-max-1");
    expect(res.out).toContain("codex-promax");
    expect(res.out).toContain("ollama-local");
    expect(res.out).toContain("2 installed, 1 VRAM");
    expect(res.out).toContain("Active Local Sessions (3)");
    // Strictly scrub PII/opaque IDs/UUIDs from advisories!
    expect(res.out).not.toContain("user@example.com");
    expect(res.out).not.toContain("org_secret123456");
    expect(res.out).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    // Read-only by default: pool.json must NOT be written
    expect(fs.existsSync(path.join(home, "pool.json"))).toBe(false);
  });

  it("applies syncLocalTelemetryToPool with --apply, honors --dry-run, and runs clean --watch loop respecting AbortSignal", async () => {
    const home = makeTempDir();
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const snapshot = makeRichTelemetrySnapshot(nowMs);
    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => snapshot,
    };

    // --apply --dry-run does NOT mutate pool.json
    const dryRes = await execCli(["sync-local", "--apply", "--dry-run", "--home", home, "--json"], {
      deps,
    });
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.out) as {
      applied: boolean;
      dryRun: boolean;
      preview: { wouldAdd: string[]; quotaWindows: number };
    };
    expect(dryJson.applied).toBe(false);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.preview.wouldAdd).toContain("antigravity-host");
    expect(dryJson.preview.quotaWindows).toBe(9);
    expect(fs.existsSync(path.join(home, "pool.json"))).toBe(false);

    // --apply persists all 5 discovered accounts and refreshes quota windows
    const applyRes = await execCli(["discover", "--apply", "--home", home, "--json"], { deps });
    expect(applyRes.code).toBe(0);
    const applyJson = JSON.parse(applyRes.out) as {
      applied: boolean;
      refreshedWindows: number;
      syncResult: {
        addedAccountIds: string[];
        updatedAccountIds: string[];
        totalPoolAccounts: number;
      };
    };
    expect(applyJson.applied).toBe(true);
    expect(applyJson.syncResult.addedAccountIds).toEqual(
      expect.arrayContaining([
        "antigravity-host",
        "claude-max-1",
        "codex-promax",
        "gemini-cli-host",
        "ollama-local",
      ]),
    );
    expect(applyJson.syncResult.totalPoolAccounts).toBe(5);
    expect(applyJson.refreshedWindows).toBe(9);

    // Second --apply updates existing accounts without duplicating
    const secondApply = await execCli(["sync-local", "--apply", "--home", home], { deps });
    expect(secondApply.code).toBe(0);
    expect(secondApply.out).toContain("+0 added, ~5 updated");

    // --watch loop runs 3 ticks and stops cleanly on AbortSignal without executing a 4th tick
    const abort = new AbortController();
    let sleepCalls = 0;
    const watchRes = await execCli(
      ["sync-local", "--apply", "--watch", "5", "--home", home, "--json"],
      {
        signal: abort.signal,
        deps: {
          ...deps,
          sleep: async (ms) => {
            expect(ms).toBe(5_000);
            sleepCalls += 1;
            if (sleepCalls >= 3) {
              abort.abort();
            }
          },
        },
      },
    );
    expect(watchRes.code).toBe(0);
    expect(watchRes.outLines).toHaveLength(3);
    const tick1 = JSON.parse(watchRes.outLines[0] ?? "{}") as { tick: number; applied: boolean };
    const tick3 = JSON.parse(watchRes.outLines[2] ?? "{}") as { tick: number; applied: boolean };
    expect(tick1.tick).toBe(1);
    expect(tick1.applied).toBe(true);
    expect(tick3.tick).toBe(3);

    // Operator disabled state is strictly preserved across discover --apply
    expect((await execCli(["pool", "disable", "codex-promax", "--home", home])).code).toBe(0);
    expect((await execCli(["discover", "--apply", "--home", home, "--json"], { deps })).code).toBe(
      0,
    );
    const reloaded = new HeadraceStore(home).loadPool().find((a) => a.id === "codex-promax");
    expect(reloaded?.health).toBe("disabled");

    // Reject non-loopback --ollama-url and invalid --watch
    const badUrl = await execCli([
      "discover",
      "--ollama-url",
      "http://10.0.0.2:11434",
      "--home",
      home,
    ]);
    expect(badUrl.code).toBe(1);
    const badWatch = await execCli(["sync-local", "--watch", "0", "--home", home]);
    expect(badWatch.code).toBe(1);
  });
});

describe("v0.9.0 CLI: usage live subscription & burn dashboard", () => {
  it("renders dual-pool ASCII quota bars, 429 cooldowns, token/USD burn, spillover ledger, and live sessions radar", async () => {
    const home = makeTempDir();
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    // Persist a throttled account into pool + AuthBroker state so usage surfaces hydrated cooldowns too
    const seededPool = makeThreeFamilyPool(nowMs);
    store.savePool(seededPool);
    const seededBroker = new AuthBroker({ lockDir: store.locksDir });
    const openaiAcc = seededPool.find((a) => a.id === "acct-openai");
    if (openaiAcc) {
      seededBroker.recordError(
        openaiAcc,
        {
          accountId: openaiAcc.id,
          provider: openaiAcc.provider,
          httpStatus: 429,
          retryAfterSec: 600,
          message: "Burst cooldown active",
        },
        nowMs,
      );
      await seededBroker.saveToStore(store, seededPool, undefined, nowMs);
    }
    store.appendLedgerEntry({
      timestamp: new Date(nowMs - 300_000).toISOString(),
      accountId: "codex-promax",
      accountLabel: "Codex ProMax",
      provider: "openai",
      billingKind: "subscription",
      modelId: "gpt-5.4",
      taskClass: "backend_implementation",
      promptTokens: 8_000,
      completionTokens: 2_000,
      totalTokens: 10_000,
      spilloverUrgency: 0.82,
      paceRatio: 1.4,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.125,
    });

    let requestedHours: number | undefined;
    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async (opts) => {
        requestedHours = opts?.windowHours;
        return makeRichTelemetrySnapshot(nowMs);
      },
    };

    const human = await execCli(["usage", "--hours", "48", "--home", home], { deps });
    expect(human.code).toBe(0);
    expect(requestedHours).toBe(48);
    expect(human.out).toContain("1. LIVE QUOTA POOLS & RESET COUNTDOWNS");
    expect(human.out).toContain("Antigravity (Host) · Gemini");
    expect(human.out).toContain("Antigravity (Host) · 3P");
    expect(human.out).toMatch(/5h \[█+░*\]\s+88%/);
    expect(human.out).toMatch(/5h \[█+░*\]\s+25%/);
    expect(human.out).toContain("COOLDOWN 45m · 429_rate_limit");
    expect(human.out).toMatch(/COOLDOWN \d+m · throttled_burst/);
    expect(human.out).toContain("ONLINE  · 2 model(s), 1 in VRAM");
    expect(human.out).toContain("2. TOKEN & USD-EQUIVALENT BURN (last 48h) & SPILLOVER SAVINGS");
    expect(human.out).toContain("claude-opus-4-6");
    expect(human.out).toContain("rescued $0.1250");
    expect(human.out).toContain("3. ACTIVE LIVE SESSIONS RADAR");
    expect(human.out).toContain("PID 4242");
    expect(human.out).toContain("[ollama VRAM] qwen2.5-coder:32b");
    expect(human.out).toContain("[stalled claude]");

    // Provider filter (--provider antigravity --json)
    const filtered = await execCli(
      ["usage", "--provider", "antigravity", "--home", home, "--json"],
      { deps },
    );
    expect(filtered.code).toBe(0);
    const json = JSON.parse(filtered.out) as {
      providerFilter: string;
      quotaPools: Array<{ provider: string; poolId?: string }>;
      usageByModel: Array<{ provider: string }>;
      activeSessions: Array<{ provider: string }>;
      spilloverLedger: { rescuedRequestCount: number };
    };
    expect(json.providerFilter).toBe("antigravity");
    expect(
      json.quotaPools.filter((q) => q.accountId === "antigravity-host").map((q) => q.poolId),
    ).toEqual(["gemini", "3p"]);
    expect(json.quotaPools.every((q) => q.provider === "antigravity")).toBe(true);
    expect(json.usageByModel.every((u) => u.provider === "antigravity")).toBe(true);
    expect(json.activeSessions.every((s) => s.provider === "antigravity")).toBe(true);
    expect(json.spilloverLedger.rescuedRequestCount).toBe(1);

    // Invalid provider / hours fail closed
    expect((await execCli(["usage", "--provider", "bogus", "--home", home], { deps })).code).toBe(
      1,
    );
    expect((await execCli(["usage", "--hours", "0", "--home", home], { deps })).code).toBe(1);
  });
});

describe("v0.9.0 CLI: swarm run/list/show/cancel (local + failover + abort + gateway)", () => {
  it("runs fanout/dag/pipeline dry-runs, live local fanout with failover streaming, and list/show/cancel", async () => {
    const home = makeTempDir();
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const store = new HeadraceStore(home);
    store.savePool(makeThreeFamilyPool(nowMs));

    // 1. Fanout dry-run with explicit --models and --cross-family
    const dryFanout = await execCli([
      "swarm",
      "run",
      "Compare caching strategies",
      "--mode",
      "fanout",
      "--models",
      "gpt-5.4,claude-sonnet-4-6,gemini-2.5-pro",
      "--cross-family",
      "--dry-run",
      "--home",
      home,
      "--json",
    ]);
    expect(dryFanout.code).toBe(0);
    const dryJson = JSON.parse(dryFanout.out) as {
      dryRun: boolean;
      dryRunPlan: {
        topology: string;
        workers: Array<{ modelId?: string; family?: string }>;
        modelFamilies: string[];
      };
    };
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.dryRunPlan.topology).toBe("fanout");
    expect(dryJson.dryRunPlan.workers).toHaveLength(3);
    expect(new Set(dryJson.dryRunPlan.modelFamilies).size).toBe(3);

    // 2. DAG dry-run with --pack and --preset
    const dryDag = await execCli([
      "swarm",
      "run",
      "Build full-stack checkout",
      "--mode",
      "dag",
      "--pack",
      "web-human-qa",
      "--preset",
      "drain_first",
      "--parallel",
      "2",
      "--dry-run",
      "--home",
      home,
    ]);
    expect(dryDag.code).toBe(0);
    expect(dryDag.out).toContain("SWARM DRY-RUN PLAN (dag");

    // 3. Live local fanout with custom adapter that triggers a 429 failover on attempt 1
    let firstAccountFailed = false;
    const fakeAdapter: ProviderAdapter = {
      name: "mock",
      supports: () => true,
      async complete(account, request) {
        if (!firstAccountFailed && account.id === "acct-openai") {
          firstAccountFailed = true;
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: request.model,
              httpStatus: 429,
              retryAfterSec: 120,
              message: "Rate limit burst exceeded",
            },
          };
        }
        return {
          ok: true,
          response: {
            accountId: account.id,
            provider: account.provider,
            modelId: request.model,
            content: `Analysis from ${account.id}/${request.model}`,
            usage: { promptTokens: 120, completionTokens: 80, totalTokens: 200 },
            latencyMs: 12,
          },
        };
      },
      async completeStream(account, request, callbacks, signal) {
        const res = await this.complete(account, request, signal);
        if (res.ok) {
          callbacks.onDelta(res.response.content);
          callbacks.onDone?.(res.response);
        }
        return res;
      },
      async probeQuota() {
        return {
          ok: true,
          quota: { capturedAt: new Date(nowMs).toISOString(), source: "mock", windows: [] },
        };
      },
    };
    const adapters = new AdapterRegistry([fakeAdapter]);

    const liveRes = await execCli(
      [
        "swarm",
        "run",
        "Audit auth middleware",
        "--mode",
        "fanout",
        "--parallel",
        "2",
        "--cross-family",
        "--home",
        home,
      ],
      { deps: { adapters, nowMs: () => nowMs } },
    );
    expect(liveRes.code).toBe(0);
    expect(liveRes.out).toContain("[route]");
    expect(liveRes.out).toContain("[failover]");
    expect(liveRes.out).toContain("[done]");
    expect(liveRes.out).toContain("[judge]");
    expect(liveRes.out).toContain("COMPLETED");

    // 4. swarm list & swarm show inspect the persisted run
    const listRes = await execCli(["swarm", "list", "--home", home, "--json"]);
    expect(listRes.code).toBe(0);
    const listJson = JSON.parse(listRes.out) as { swarms: SwarmRunRecord[] };
    expect(listJson.swarms.length).toBeGreaterThanOrEqual(1);
    const runId = listJson.swarms[0]?.swarmId ?? "";
    expect(runId).toBeTruthy();

    const showRes = await execCli(["swarm", "show", runId, "--home", home]);
    expect(showRes.code).toBe(0);
    expect(showRes.out).toContain(`SWARM ${runId}`);

    // 5. swarm cancel on a completed run fails; on an active local persisted run marks cancelled
    const cancelDone = await execCli(["swarm", "cancel", runId, "--home", home]);
    expect(cancelDone.code).toBe(1);
    expect(cancelDone.err).toContain("already finished");

    const firstSwarm = listJson.swarms[0];
    if (!firstSwarm) throw new Error("expected persisted swarm record");
    const runningRecord: SwarmRunRecord = {
      ...firstSwarm,
      swarmId: "swarm-active-local",
      status: "running",
      completedAt: undefined,
      results: firstSwarm.results.map((r) => ({ ...r, status: "running" })),
    };
    store.saveSwarmRun(runningRecord);
    const cancelActive = await execCli([
      "swarm",
      "cancel",
      "swarm-active-local",
      "--home",
      home,
      "--json",
    ]);
    expect(cancelActive.code).toBe(0);
    expect(JSON.parse(cancelActive.out).status).toBe("cancelled");
    expect(store.loadSwarmRun("swarm-active-local")?.status).toBe("cancelled");

    // 6. AbortSignal cancels live swarm cleanly
    const abort = new AbortController();
    abort.abort();
    const abortedRun = await execCli(
      ["swarm", "run", "Should cancel immediately", "--mode", "pipeline", "--home", home, "--json"],
      { signal: abort.signal, deps: { adapters } },
    );
    expect(abortedRun.code).toBe(1);
    expect(JSON.parse(abortedRun.out).record.status).toBe("cancelled");

    // 7. Invalid flag bounds rejected cleanly
    expect((await execCli(["swarm", "run", "Bad", "--parallel", "9", "--home", home])).code).toBe(
      1,
    );
    expect((await execCli(["swarm", "run", "Bad", "--mode", "invalid", "--home", home])).code).toBe(
      1,
    );
    expect((await execCli(["swarm", "show", "../escape", "--home", home])).code).toBe(1);
  });

  it("delegates swarm run (async SSE), list, show, and cancel to a --gateway with bearer auth", async () => {
    const home = makeTempDir();
    const tokenFile = path.join(home, "gw.token");
    const secretToken = "a".repeat(64);
    fs.writeFileSync(tokenFile, `${secretToken}\n`, { mode: 0o600 });

    const cancelledIds: string[] = [];
    const swarmRecord: SwarmRunRecord = {
      schemaVersion: 1,
      swarmId: "swarm-gw-1",
      goal: "Gateway orchestrated review",
      topology: "fanout",
      status: "completed",
      preset: "balanced",
      createdAt: "2026-12-29T18:00:00.000Z",
      updatedAt: "2026-12-29T18:00:02.000Z",
      completedAt: "2026-12-29T18:00:02.000Z",
      spec: { goal: "Gateway orchestrated review", topology: "fanout", workers: [] },
      results: [
        {
          workerId: "w1",
          role: "researcher",
          title: "Worker 1",
          status: "completed",
          accountId: "codex-promax",
          modelId: "gpt-5.4",
          family: "openai",
          attempts: 1,
          durationMs: 420,
          output: "Gateway result",
        },
      ],
      events: [],
      summary: "Unified gateway synthesis complete.",
    };

    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${secretToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/swarms") {
        let body = "";
        req.on("data", (chunk) => {
          body += String(chunk);
        });
        req.on("end", () => {
          const isAbortGoal = body.includes("ABORT_SSE");
          res.writeHead(202, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              swarmId: isAbortGoal ? "swarm-gw-abort" : "swarm-gw-1",
              status: "running",
            }),
          );
        });
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swarm-gw-1/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            timestamp: "2026-12-29T18:00:00.100Z",
            swarmId: "swarm-gw-1",
            kind: "worker_routed",
            workerId: "w1",
            accountId: "codex-promax",
            modelId: "gpt-5.4",
            message: "Routed w1",
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            timestamp: "2026-12-29T18:00:01.000Z",
            swarmId: "swarm-gw-1",
            kind: "worker_completed",
            workerId: "w1",
            accountId: "codex-promax",
            modelId: "gpt-5.4",
            message: "Completed w1",
            data: { durationMs: 420 },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            timestamp: "2026-12-29T18:00:02.000Z",
            swarmId: "swarm-gw-1",
            kind: "swarm_completed",
            message: "Swarm finished",
          })}\n\n`,
        );
        res.end();
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarms: [swarmRecord] }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swarm-gw-1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(swarmRecord));
        return;
      }
      if (req.method === "GET" && req.url === "/api/swarms/swarm-gw-abort/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            timestamp: "2026-12-29T18:00:00.100Z",
            swarmId: "swarm-gw-abort",
            kind: "worker_routed",
            workerId: "w-abort",
            accountId: "codex-promax",
            modelId: "gpt-5.4",
            message: "Routed w-abort",
          })}\n\n`,
        );
        req.on("close", () => res.end());
        return;
      }
      if (req.method === "POST" && req.url === "/api/swarms/swarm-gw-abort/cancel") {
        cancelledIds.push("swarm-gw-abort");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarmId: "swarm-gw-abort", cancelled: true }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/swarms/swarm-gw-1/cancel") {
        cancelledIds.push("swarm-gw-1");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ swarmId: "swarm-gw-1", cancelled: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");
    const gwUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const runRes = await execCli([
        "swarm",
        "run",
        "Gateway orchestrated review",
        "--mode",
        "fanout",
        "--gateway",
        gwUrl,
        "--auth-token-file",
        tokenFile,
      ]);
      expect(runRes.code).toBe(0);
      expect(runRes.out).toContain("[route] w1 -> codex-promax/gpt-5.4");
      expect(runRes.out).toContain("[done] w1 via codex-promax/gpt-5.4 (420ms)");
      expect(runRes.out).toContain("Unified gateway synthesis complete.");
      expect(runRes.out).not.toContain(secretToken);

      const listRes = await execCli([
        "swarm",
        "list",
        "--gateway",
        gwUrl,
        "--auth-token-file",
        tokenFile,
        "--json",
      ]);
      expect(listRes.code).toBe(0);
      expect(JSON.parse(listRes.out).swarms).toHaveLength(1);

      const showRes = await execCli([
        "swarm",
        "show",
        "swarm-gw-1",
        "--gateway",
        gwUrl,
        "--auth-token-file",
        tokenFile,
        "--json",
      ]);
      expect(showRes.code).toBe(0);
      expect(JSON.parse(showRes.out).swarmId).toBe("swarm-gw-1");

      const cancelRes = await execCli([
        "swarm",
        "cancel",
        "swarm-gw-1",
        "--gateway",
        gwUrl,
        "--auth-token-file",
        tokenFile,
        "--json",
      ]);
      expect(cancelRes.code).toBe(0);
      expect(cancelledIds).toEqual(["swarm-gw-1"]);

      // Aborting a live SSE gateway swarm triggers POST /api/swarms/:id/cancel
      const sseAbort = new AbortController();
      const abortOut: string[] = [];
      const abortErr: string[] = [];
      const abortCode = await runCli(
        [
          "swarm",
          "run",
          "ABORT_SSE gateway test",
          "--mode",
          "fanout",
          "--gateway",
          gwUrl,
          "--auth-token-file",
          tokenFile,
        ],
        {
          stdout: (line) => {
            abortOut.push(line);
            if (line.includes("w-abort")) sseAbort.abort();
          },
          stderr: (line) => abortErr.push(line),
          signal: sseAbort.signal,
        },
      );
      expect(abortCode).toBe(1);
      expect(cancelledIds).toContain("swarm-gw-abort");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("v0.9.0 CLI: infra matrix", () => {
  it("prints scannable matrix across CLIs, agswitch, work-radar, agent-sync, LaunchAgent, and host headroom", async () => {
    const mockInfra: HostInfraHealthSnapshot = {
      capturedAt: "2026-12-29T18:00:00.000Z",
      overallStatus: "warn",
      checks: [
        { name: "cli:agy", category: "cli", status: "ok", summary: "agy available (v1.4.2)" },
        { name: "cli:claude", category: "cli", status: "ok", summary: "claude available (2.1.0)" },
        { name: "cli:codex", category: "cli", status: "ok", summary: "codex available (0.9.0)" },
        {
          name: "cli:gemini",
          category: "cli",
          status: "missing",
          summary: "gemini CLI not installed",
        },
        { name: "cli:ollama", category: "cli", status: "ok", summary: "ollama available (0.6.1)" },
        {
          name: "agswitch",
          category: "account_switch",
          status: "ok",
          summary: "Active agswitch profile: work (secret@example.com)",
        },
        {
          name: "work-radar",
          category: "worktrees",
          status: "warn",
          summary: "2 worktree(s) need attention",
        },
        {
          name: "agent-sync",
          category: "sync",
          status: "ok",
          summary: "agent-sync doctor: 6 OK, 0 warn, 0 fail.",
        },
        {
          name: "launchd:com.headrace.gateway",
          category: "daemon",
          status: "ok",
          summary: "LaunchAgent com.headrace.gateway running (PID 9123).",
        },
        {
          name: "host-headroom",
          category: "resources",
          status: "ok",
          summary:
            "RAM 18432/36864 MB free (50.0% used), disk 120.5 GB free (62% used), swap 256/2048 MB",
        },
      ],
      hostHeadroom: {
        platform: "darwin",
        arch: "arm64",
        cpuCount: 12,
        loadAvg1m: 2.4,
        totalMemoryMb: 36864,
        freeMemoryMb: 18432,
        usedMemoryPercent: 50,
        diskTotalGb: 500,
        diskAvailableGb: 120.5,
        diskUsedPercent: 62,
        swapUsedMb: 256,
        swapTotalMb: 2048,
      },
    };

    const deps: CliRuntimeDeps = {
      collectHostInfraHealth: async () => mockInfra,
    };

    const human = await execCli(["infra"], { deps });
    expect(human.code).toBe(0);
    expect(human.out).toContain("OVERALL: WARN");
    expect(human.out).toContain("[ OK ] cli:agy");
    expect(human.out).toContain("[MISS] cli:gemini");
    expect(human.out).toContain("[WARN] work-radar");
    expect(human.out).toContain("launchd:com.headrace.gateway");
    expect(human.out).toContain("RAM 18432/36864 MB free");
    expect(human.out).not.toContain("secret@example.com");

    const jsonRes = await execCli(["infra", "--json"], { deps });
    expect(jsonRes.code).toBe(0);
    expect(JSON.parse(jsonRes.out).overallStatus).toBe("warn");
  });
});

describe("v0.9.0 CLI: daemon LaunchAgent lifecycle (isolated --plist-dir, never touching live LaunchAgents)", () => {
  it("installs valid XML plist validated by real plutil on macOS, creates separate 0600 tokens without embedding secrets, and manages status/start/stop/restart/logs/uninstall", async () => {
    const home = makeTempDir("headrace-daemon-home-");
    const plistDir = makeTempDir("headrace-daemon-plists-");
    const plistPath = path.join(plistDir, LAUNCH_AGENT_FILENAME);

    // Ephemeral local /health server to test daemon status reachability with auth token!
    let seenAuthHeader: string | undefined;
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/health") {
        seenAuthHeader = req.headers.authorization;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            service: "headrace-gateway",
            status: "ok",
            version: "0.9.0",
            accounts: 4,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
    const healthAddr = healthServer.address();
    if (!healthAddr || typeof healthAddr === "string") throw new Error("expected tcp address");
    const port = healthAddr.port;

    const launchctlCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    let serviceLoaded = false;

    const mockExecFile: DaemonExecFileFn = async (cmd, args) => {
      launchctlCalls.push({ cmd, args });
      if (cmd === "plutil") {
        // Run REAL plutil -lint -s on macOS so we verify genuine Apple plist validity!
        if (os.platform() === "darwin") {
          const res = await execFileAsync("plutil", [...args], { encoding: "utf8" });
          return { stdout: res.stdout, stderr: res.stderr };
        }
        return { stdout: "", stderr: "" };
      }
      if (cmd === "launchctl") {
        const action = args[0];
        if (action === "bootout") {
          if (!serviceLoaded) {
            throw new Error("Boot-out failed: 3: No such process");
          }
          serviceLoaded = false;
          return { stdout: "", stderr: "" };
        }
        if (action === "bootstrap") {
          serviceLoaded = true;
          return { stdout: "", stderr: "" };
        }
        if (action === "kickstart") {
          if (!serviceLoaded) throw new Error("Service not loaded");
          return { stdout: "", stderr: "" };
        }
        if (action === "print") {
          if (!serviceLoaded) throw new Error("Could not find service");
          return {
            stdout: [
              `gui/501/${LAUNCH_AGENT_LABEL} = {`,
              "  active count = 1",
              "  state = running",
              "  pid = 77889",
              "  last exit code = 0",
              "}",
            ].join("\n"),
            stderr: "",
          };
        }
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const deps: CliRuntimeDeps = {
      daemon: {
        execFile: mockExecFile,
        platform: "darwin",
        uid: 501,
        launchPath: "/Users/danielkim/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      },
    };

    try {
      // 1. Install with --require-auth
      const installRes = await execCli(
        [
          "daemon",
          "install",
          "--port",
          String(port),
          "--host",
          "127.0.0.1",
          "--require-auth",
          "--probe-interval",
          "180",
          "--home",
          home,
          "--plist-dir",
          plistDir,
          "--json",
        ],
        { deps },
      );
      expect(installRes.code).toBe(0);
      const installJson = JSON.parse(installRes.out) as {
        plistPath: string;
        validatedWithPlutil: boolean;
        loaded: boolean;
        requireAuth: boolean;
        authTokenPath: string;
        adminTokenPath: string;
        authTokenCreated: boolean;
        adminTokenCreated: boolean;
      };
      expect(installJson.plistPath).toBe(plistPath);
      expect(installJson.validatedWithPlutil).toBe(true);
      expect(installJson.loaded).toBe(true);
      expect(installJson.requireAuth).toBe(true);
      expect(installJson.authTokenCreated).toBe(true);
      expect(installJson.adminTokenCreated).toBe(true);

      // Verify both 0600 token files exist, are distinct, and are NEVER leaked in plist or stdout
      const authStat = fs.statSync(installJson.authTokenPath);
      const adminStat = fs.statSync(installJson.adminTokenPath);
      expect(authStat.mode & 0o777).toBe(0o600);
      expect(adminStat.mode & 0o777).toBe(0o600);
      const authSecret = fs.readFileSync(installJson.authTokenPath, "utf8").trim();
      const adminSecret = fs.readFileSync(installJson.adminTokenPath, "utf8").trim();
      expect(authSecret.length).toBeGreaterThanOrEqual(64);
      expect(adminSecret.length).toBeGreaterThanOrEqual(64);
      expect(authSecret).not.toBe(adminSecret);

      const plistXml = fs.readFileSync(plistPath, "utf8");
      expect(plistXml).toContain(`<string>${LAUNCH_AGENT_LABEL}</string>`);
      expect(plistXml).toContain(`<string>${path.resolve(resolveStableNodeExecPath())}</string>`);
      expect(plistXml).toContain("dist/bin.js");
      expect(plistXml).toContain(
        "/Users/danielkim/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      );
      expect(plistXml).toContain("<key>HEADRACE_HOME</key>");
      expect(plistXml).toContain(path.join(path.resolve(home), "logs", "gateway.log"));
      expect(plistXml).toContain("<key>RunAtLoad</key>\n    <true/>");
      expect(plistXml).toContain("<key>SuccessfulExit</key>\n      <false/>");
      expect(plistXml).toContain("<key>ProcessType</key>\n    <string>Interactive</string>");
      expect(plistXml).toContain("<key>LimitLoadToSessionType</key>\n    <string>Aqua</string>");
      expect(plistXml).toContain("<string>--auth-token-file</string>");
      expect(plistXml).toContain("<string>--admin-token-file</string>");
      // NEVER embed raw secrets inside plist or CLI output!
      expect(plistXml).not.toContain(authSecret);
      expect(plistXml).not.toContain(adminSecret);
      expect(installRes.out).not.toContain(authSecret);
      expect(installRes.out).not.toContain(adminSecret);

      // Verify bootout + bootstrap sequence
      expect(launchctlCalls.some((c) => c.cmd === "plutil" && c.args[0] === "-lint")).toBe(true);
      expect(
        launchctlCalls.some(
          (c) =>
            c.cmd === "launchctl" &&
            c.args[0] === "bootout" &&
            c.args[1] === `gui/501/${LAUNCH_AGENT_LABEL}`,
        ),
      ).toBe(true);
      expect(
        launchctlCalls.some(
          (c) =>
            c.cmd === "launchctl" &&
            c.args[0] === "bootstrap" &&
            c.args[1] === "gui/501" &&
            c.args[2] === plistPath,
        ),
      ).toBe(true);

      // Re-installing preserves existing tokens (does not overwrite!)
      const reinstall = await execCli(
        [
          "daemon",
          "install",
          "--port",
          String(port),
          "--require-auth",
          "--home",
          home,
          "--plist-dir",
          plistDir,
          "--json",
        ],
        { deps },
      );
      expect(reinstall.code).toBe(0);
      expect(JSON.parse(reinstall.out).authTokenCreated).toBe(false);
      expect(JSON.parse(reinstall.out).adminTokenCreated).toBe(false);
      expect(fs.readFileSync(installJson.authTokenPath, "utf8").trim()).toBe(authSecret);

      // 2. Status parses plist port, calls launchctl print, and checks authenticated /health!
      const statusRes = await execCli(
        ["daemon", "status", "--home", home, "--plist-dir", plistDir, "--json"],
        { deps },
      );
      expect(statusRes.code).toBe(0);
      const statusJson = JSON.parse(statusRes.out) as {
        plistInstalled: boolean;
        loaded: boolean;
        running: boolean;
        pid: number;
        port: number;
        cockpitUrl: string;
        healthReachable: boolean;
        gatewayVersion: string;
        requireAuth: boolean;
        authTokenPath?: string;
        adminTokenPath?: string;
      };
      expect(statusJson.plistInstalled).toBe(true);
      expect(statusJson.loaded).toBe(true);
      expect(statusJson.running).toBe(true);
      expect(statusJson.pid).toBe(77889);
      expect(statusJson.port).toBe(port);
      expect(statusJson.cockpitUrl).toBe(`http://127.0.0.1:${port}/`);
      expect(statusJson.healthReachable).toBe(true);
      expect(statusJson.gatewayVersion).toBe("0.9.0");
      expect(statusJson.requireAuth).toBe(true);
      expect(statusJson.authTokenPath).toBe(installJson.authTokenPath);
      expect(statusJson.adminTokenPath).toBe(installJson.adminTokenPath);
      expect(statusRes.out).not.toContain(authSecret);
      expect(statusRes.out).not.toContain(adminSecret);
      expect(seenAuthHeader).toBe(`Bearer ${authSecret}`);

      // Human `daemon status` surfaces Cockpit URL and token file paths without ever printing raw token values
      const statusHuman = await execCli(
        ["daemon", "status", "--home", home, "--plist-dir", plistDir],
        { deps },
      );
      expect(statusHuman.code).toBe(0);
      expect(statusHuman.out).toContain(`Cockpit:  http://127.0.0.1:${port}/`);
      expect(statusHuman.out).toContain(installJson.authTokenPath);
      expect(statusHuman.out).toContain(installJson.adminTokenPath);
      expect(statusHuman.out).not.toContain(authSecret);
      expect(statusHuman.out).not.toContain(adminSecret);

      // `headrace connect mcp --home <home>` auto-detects vault/gateway-auth.token without --require-auth
      const connectMcp = await execCli(["connect", "mcp", "--home", home], { deps });
      expect(connectMcp.code).toBe(0);
      expect(connectMcp.out).toContain('"Authorization": "Bearer ${HEADRACE_GATEWAY_TOKEN}"');
      expect(connectMcp.out).toContain(installJson.authTokenPath);
      expect(connectMcp.out).not.toContain(authSecret);
      expect(connectMcp.out).not.toContain(adminSecret);

      // 3. Restart, stop, start lifecycle
      expect(
        (await execCli(["daemon", "restart", "--home", home, "--plist-dir", plistDir], { deps }))
          .code,
      ).toBe(0);
      expect(
        (await execCli(["daemon", "stop", "--home", home, "--plist-dir", plistDir], { deps })).code,
      ).toBe(0);
      expect(serviceLoaded).toBe(false);
      expect(
        (await execCli(["daemon", "start", "--home", home, "--plist-dir", plistDir], { deps }))
          .code,
      ).toBe(0);
      expect(serviceLoaded).toBe(true);

      // 4. Logs tailing & secret redaction
      const logPath = path.join(home, "logs", "gateway.log");
      fs.writeFileSync(
        logPath,
        [
          "line 1 boot",
          "line 2 ready",
          "line 3 leaked sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
          "line 4 healthy",
        ].join("\n"),
        "utf8",
      );
      const logsRes = await execCli(["daemon", "logs", "--lines", "2", "--home", home]);
      expect(logsRes.code).toBe(0);
      expect(logsRes.outLines).toHaveLength(2);
      expect(logsRes.out).not.toContain("sk-proj-abcdefghijklmnopqrstuvwxyz1234567890");
      expect(logsRes.out).toContain("line 4 healthy");

      // 5. Uninstall removes plist and unloads LaunchAgent
      const uninstallRes = await execCli(
        ["daemon", "uninstall", "--home", home, "--plist-dir", plistDir, "--json"],
        { deps },
      );
      expect(uninstallRes.code).toBe(0);
      expect(JSON.parse(uninstallRes.out).plistRemoved).toBe(true);
      expect(fs.existsSync(plistPath)).toBe(false);
      expect(serviceLoaded).toBe(false);

      // Start after uninstall fails cleanly
      const startMissing = await execCli(
        ["daemon", "start", "--home", home, "--plist-dir", plistDir],
        { deps },
      );
      expect(startMissing.code).toBe(1);
      expect(startMissing.err).toContain("headrace daemon install");
    } finally {
      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    }
  });

  it("rejects control characters in plist XML generation and skips launchctl on non-macOS", async () => {
    expect(() =>
      generateLaunchAgentPlist({
        nodePath: "/usr/local/bin/node",
        binPath: "/opt/headrace/dist/bin.js",
        headraceHome: "/tmp/bad\nhome",
        port: 7842,
        host: "127.0.0.1",
        probeIntervalSec: 300,
        logPath: "/tmp/gateway.log",
      }),
    ).toThrow(/control characters/i);

    const home = makeTempDir();
    const plistDir = makeTempDir();
    let execCalled = false;
    const linuxInstall = await execCli(
      ["daemon", "install", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          daemon: {
            platform: "linux",
            execFile: async () => {
              execCalled = true;
              return { stdout: "", stderr: "" };
            },
          },
        },
      },
    );
    expect(linuxInstall.code).toBe(0);
    expect(execCalled).toBe(false);
    const parsed = JSON.parse(linuxInstall.out) as {
      loaded: boolean;
      validatedWithPlutil: boolean;
    };
    expect(parsed.loaded).toBe(false);
    expect(parsed.validatedWithPlutil).toBe(false);

    // plutil lint failure aborts install before calling launchctl bootstrap
    let bootstrapCalled = false;
    const plutilFail = await execCli(
      ["daemon", "install", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          daemon: {
            platform: "darwin",
            uid: 501,
            execFile: async (cmd, args) => {
              if (cmd === "plutil") throw new Error("syntax error on line 4");
              if (cmd === "launchctl" && args[0] === "bootstrap") bootstrapCalled = true;
              return { stdout: "", stderr: "" };
            },
          },
        },
      },
    );
    expect(plutilFail.code).toBe(1);
    expect(plutilFail.err).toContain("plutil validation");
    expect(bootstrapCalled).toBe(false);
  });
});

describe("v0.9.0 CLI: upgraded doctor", () => {
  it("reports agy CLI, live Ollama reachability, global headrace binary on PATH, and LaunchAgent status", async () => {
    const home = makeTempDir();
    const plistDir = makeTempDir();

    const mockCaps: HostCapabilities = {
      platform: "darwin",
      arch: "arm64",
      nodeVersion: process.version,
      runtimes: {
        docker: true,
        colima: false,
        podman: false,
        firecracker: false,
        tart: false,
        xcodeSimctl: true,
        androidAdb: false,
        playwright: true,
        ffmpeg: true,
        blender: false,
      },
      clis: {
        codex: true,
        claude: true,
        gemini: true,
        agy: true,
        ollama: true,
      },
      supportedTiers: ["tier0_worktree", "tier1_container", "tier3_browser_vm"],
    };

    const deps: CliRuntimeDeps = {
      probeHostCapabilities: async () => mockCaps,
      discoverOllama: async () => ({
        reachable: true,
        baseUrl: "http://127.0.0.1:11434",
        apiBaseUrl: "http://127.0.0.1:11434/v1",
        models: [{ name: "qwen2.5-coder:32b" }, { name: "llama3.3:70b" }],
        loadedModels: [{ name: "qwen2.5-coder:32b" }],
      }),
      findGlobalBinary: () => ({ found: true, path: "/Users/danielkim/.local/bin/headrace" }),
      daemon: {
        platform: "darwin",
        uid: 501,
        execFile: async () => ({
          stdout: "state = running\npid = 44556\nlast exit code = 0\n",
          stderr: "",
        }),
        fetch: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ service: "headrace-gateway", status: "ok", version: "0.9.0" }),
        }),
      },
    };

    const human = await execCli(["doctor", "--home", home, "--plist-dir", plistDir], { deps });
    expect(human.code).toBe(0);
    expect(human.out).toContain("✓ agy");
    expect(human.out).toContain(
      "Ollama Daemon: ✓ ONLINE at http://127.0.0.1:11434 (2 model(s), 1 in VRAM)",
    );
    expect(human.out).toContain(
      "Global CLI:    ✓ headrace on PATH (/Users/danielkim/.local/bin/headrace)",
    );
    expect(human.out).toContain(
      "LaunchAgent:   ✓ com.headrace.gateway running (PID 44556), gateway healthy",
    );

    const jsonRes = await execCli(["doctor", "--home", home, "--plist-dir", plistDir, "--json"], {
      deps,
    });
    expect(jsonRes.code).toBe(0);
    const json = JSON.parse(jsonRes.out) as {
      clis: { agy: boolean; ollama: boolean };
      ollama: { reachable: boolean; installedModels: number; loadedModels: number };
      globalBinary: { found: boolean; path?: string };
      launchAgent: { running: boolean; pid?: number; healthReachable: boolean };
      headroom: { cpuCount: number };
    };
    expect(json.clis.agy).toBe(true);
    expect(json.ollama.reachable).toBe(true);
    expect(json.ollama.installedModels).toBe(2);
    expect(json.ollama.loadedModels).toBe(1);
    expect(json.globalBinary).toEqual({
      found: true,
      path: "/Users/danielkim/.local/bin/headrace",
    });
    expect(json.launchAgent.running).toBe(true);
    expect(json.launchAgent.pid).toBe(44556);
    expect(json.launchAgent.healthReachable).toBe(true);
    expect(json.headroom.cpuCount).toBeGreaterThanOrEqual(1);
  });

  it("hardens daemon host/token handling, integrates real swarm --gateway with auth+admin tokens, --cwd, --models, and list counts, and scrubs CLI --json outputs", async () => {
    const tmpDir = makeTempDir("headrace-v09-cli-hardening-");
    const home = path.join(tmpDir, "home");
    const plistDir = path.join(tmpDir, "LaunchAgents");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    fs.mkdirSync(plistDir, { recursive: true });

    // 1. Daemon host validation & non-loopback protections (Security #4)
    const noopExec: DaemonExecFileFn = async () => ({ stdout: "", stderr: "" });
    for (const badHost of [
      "attacker.example.com/steal#",
      "-badhost",
      "user@attacker.example.com",
      "127.0.0.1:9999",
      "example.com?foo=bar",
    ]) {
      const badRes = await execCli(
        [
          "daemon",
          "install",
          "--host",
          badHost,
          "--require-auth",
          "--home",
          home,
          "--plist-dir",
          plistDir,
        ],
        { deps: { daemon: { execFile: noopExec, platform: "linux" } } },
      );
      expect(badRes.code).toBe(1);
      expect(badRes.err).toMatch(/Invalid daemon host/i);
    }

    // Non-loopback host without --require-auth MUST be rejected
    const noAuthBind = await execCli(
      ["daemon", "install", "--host", "0.0.0.0", "--home", home, "--plist-dir", plistDir],
      { deps: { daemon: { execFile: noopExec, platform: "linux" } } },
    );
    expect(noAuthBind.code).toBe(1);
    expect(noAuthBind.err).toMatch(/--require-auth/i);

    // Non-loopback daemon status probe MUST NEVER send Authorization: Bearer over plaintext HTTP!
    const vaultTokenPath = path.join(home, "vault", "gateway-auth.token");
    const secretToken = "a".repeat(64);
    fs.writeFileSync(vaultTokenPath, `${secretToken}\n`, { mode: 0o600 });
    let capturedHeaders: Record<string, string> | undefined;
    const statusNonLoop = await execCli(
      [
        "daemon",
        "status",
        "--host",
        "remote.example.com",
        "--port",
        "7842",
        "--home",
        home,
        "--plist-dir",
        plistDir,
        "--json",
      ],
      {
        deps: {
          daemon: {
            execFile: noopExec,
            platform: "linux",
            fetch: async (_url, init) => {
              capturedHeaders = init?.headers;
              return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ service: "headrace-gateway", status: "ok" }),
              };
            },
          },
        },
      },
    );
    expect(statusNonLoop.code).toBe(0);
    expect(capturedHeaders?.authorization).toBeUndefined();

    // Plist authTokenFile pointing outside $HEADRACE_HOME/vault MUST NOT be read!
    const outsideToken = path.join(tmpDir, "outside.token");
    const outsideSecret = "b".repeat(64);
    fs.writeFileSync(outsideToken, `${outsideSecret}\n`, { mode: 0o600 });
    fs.unlinkSync(vaultTokenPath);
    const evilPlist = generateLaunchAgentPlist({
      nodePath: process.execPath,
      binPath: "/tmp/bin.js",
      headraceHome: home,
      port: 7842,
      host: "127.0.0.1",
      probeIntervalSec: 300,
      logPath: path.join(home, "logs", "gateway.log"),
      authTokenFile: outsideToken,
    });
    fs.writeFileSync(path.join(plistDir, LAUNCH_AGENT_FILENAME), evilPlist, { mode: 0o644 });
    capturedHeaders = undefined;
    const statusOutsideTok = await execCli(
      ["daemon", "status", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          daemon: {
            execFile: noopExec,
            platform: "linux",
            fetch: async (_url, init) => {
              capturedHeaders = init?.headers;
              return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({ service: "headrace-gateway", status: "ok" }),
              };
            },
          },
        },
      },
    );
    expect(statusOutsideTok.code).toBe(0);
    expect(capturedHeaders?.authorization).toBeUndefined();

    // 2. Real startGateway() integration test with BOTH authToken and adminToken!
    const gwHome = path.join(tmpDir, "gw-home");
    const store = new HeadraceStore(gwHome);
    store.initDirs();
    const demoAccounts = createDemoPool(Date.now()).map((a) => ({
      ...a,
      adapterKind: "mock" as const,
    }));
    store.savePool(demoAccounts);

    const authToken = "i".repeat(48);
    const adminToken = "a".repeat(48);
    const authFile = path.join(tmpDir, "auth.tok");
    const adminFile = path.join(tmpDir, "admin.tok");
    fs.writeFileSync(authFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: gwHome,
      authToken,
      adminToken,
      adapters: new AdapterRegistry([new MockProviderAdapter({ allowAll: true })]),
    });

    try {
      const targetModel = demoAccounts[0]?.models[0] ?? "gpt-5.3-codex";
      const repoDir = path.join(tmpDir, "sample-repo");
      fs.mkdirSync(repoDir, { recursive: true });

      // Live swarm run with --gateway, --cwd, --models, --auth-token-file, --admin-token-file
      const runRes = await execCli([
        "swarm",
        "run",
        "Audit gateway contract end to end",
        "--mode",
        "fanout",
        "--models",
        targetModel,
        "--cwd",
        repoDir,
        "--gateway",
        gw.url,
        "--auth-token-file",
        authFile,
        "--admin-token-file",
        adminFile,
        "--json",
      ]);
      expect(runRes.code).toBe(0);
      const runJson = JSON.parse(runRes.out) as {
        swarmId: string;
        record: { status: string; results: Array<{ modelId?: string; status: string }> };
      };
      expect(runJson.record.status).toBe("completed");
      expect(runJson.record.results).toHaveLength(1);
      expect(runJson.record.results[0]?.modelId).toBe(targetModel);

      // `swarm list --gateway` displays accurate (done/total), NEVER (0/0)!
      const listRes = await execCli([
        "swarm",
        "list",
        "--gateway",
        gw.url,
        "--auth-token-file",
        authFile,
      ]);
      expect(listRes.code).toBe(0);
      expect(listRes.out).toContain("(1/1)");
      expect(listRes.out).not.toContain("(0/0)");

      // `swarm show --gateway` and `swarm cancel --gateway` with admin token succeed cleanly
      const showRes = await execCli([
        "swarm",
        "show",
        runJson.swarmId,
        "--gateway",
        gw.url,
        "--auth-token-file",
        authFile,
        "--json",
      ]);
      expect(showRes.code).toBe(0);
      expect(JSON.parse(showRes.out).swarmId).toBe(runJson.swarmId);

      const cancelRes = await execCli([
        "swarm",
        "cancel",
        runJson.swarmId,
        "--gateway",
        gw.url,
        "--auth-token-file",
        authFile,
        "--admin-token-file",
        adminFile,
        "--json",
      ]);
      expect(cancelRes.code).toBe(0);
    } finally {
      await gw.close();
    }

    // 3. CLI --json outputs scrub sensitive emails/secrets from advisories & infra summaries
    const infraJsonRes = await execCli(["infra", "--json"], {
      deps: {
        collectHostInfraHealth: async () => ({
          capturedAt: "2026-12-29T18:00:00.000Z",
          overallStatus: "warn",
          checks: [
            {
              name: "agent-sync",
              category: "sync",
              status: "warn",
              summary:
                "failed for admin@secret-domain.io token sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
            },
          ],
        }),
      },
    });
    expect(infraJsonRes.code).toBe(0);
    expect(infraJsonRes.out).not.toContain("admin@secret-domain.io");
    expect(infraJsonRes.out).not.toContain("sk-ant-api03-");

    const usageJsonRes = await execCli(["usage", "--home", home, "--json"], {
      deps: {
        collectLocalTelemetry: async () => ({
          capturedAt: "2026-12-29T18:00:00.000Z",
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: ["Warning for dev@private.io org_999888777"],
        }),
      },
    });
    expect(usageJsonRes.code).toBe(0);
    expect(usageJsonRes.out).not.toContain("dev@private.io");
    expect(usageJsonRes.out).not.toContain("org_999888777");

    // 4. `headrace usage` attaches 429 cooldown badge ONLY to the exhausted pool on dual-pool accounts
    const dualPoolUsageRes = await execCli(["usage", "--home", home, "--json"], {
      deps: {
        nowMs: () => Date.parse("2026-12-29T18:00:00.000Z"),
        collectLocalTelemetry: async () => ({
          capturedAt: "2026-12-29T18:00:00.000Z",
          providers: [
            {
              provider: "antigravity",
              adapterKind: "agy_cli",
              accountId: "antigravity-host",
              label: "Antigravity (Host)",
              installed: true,
              authenticated: true,
              models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
              quotaPools: {
                gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
                "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
              },
              windows: [
                {
                  kind: "burst_5h",
                  poolId: "gemini",
                  remainingFraction: 0,
                  windowDurationMs: 5 * 3_600_000,
                  resetsAt: "2026-12-29T20:00:00.000Z",
                },
                {
                  kind: "weekly",
                  poolId: "gemini",
                  remainingFraction: 0.7,
                  windowDurationMs: 7 * 24 * 3_600_000,
                  resetsAt: "2027-01-03T18:00:00.000Z",
                },
                {
                  kind: "burst_5h",
                  poolId: "3p",
                  remainingFraction: 1,
                  windowDurationMs: 5 * 3_600_000,
                  resetsAt: "2026-12-29T23:00:00.000Z",
                },
                {
                  kind: "weekly",
                  poolId: "3p",
                  remainingFraction: 0.95,
                  windowDurationMs: 7 * 24 * 3_600_000,
                  resetsAt: "2027-01-03T18:00:00.000Z",
                },
              ],
              activeSessions: [],
              usage: [],
              useHostHome: true,
              advisories: [],
            },
          ],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        }),
      },
    });
    expect(dualPoolUsageRes.code).toBe(0);
    const dualUsageJson = JSON.parse(dualPoolUsageRes.out) as {
      quotaPools: Array<{
        poolId?: string;
        cooldownRemainingMs?: number;
        cooldownReason?: string;
      }>;
    };
    const geminiRow = dualUsageJson.quotaPools.find((r) => r.poolId === "gemini");
    const threePRow = dualUsageJson.quotaPools.find((r) => r.poolId === "3p");
    expect(geminiRow?.cooldownReason).toBe("429_rate_limit");
    expect(geminiRow?.cooldownRemainingMs).toBeGreaterThan(0);
    expect(threePRow?.cooldownReason).toBeUndefined();
    expect(threePRow?.cooldownRemainingMs).toBeUndefined();

    // 5. Persisted dual-pool accounts not returned by live telemetry reuse the same per-pool cooldown logic
    const persistedHome = makeTempDir("headrace-v09-persisted-dual-");
    const persistedStore = new HeadraceStore(persistedHome);
    const usageNowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const baseAccount = createDemoPool(usageNowMs)[2];
    if (!baseAccount) throw new Error("missing demo account");
    persistedStore.savePool([
      {
        ...baseAccount,
        id: "antigravity-persisted-partial",
        label: "Antigravity (Persisted Partial)",
        provider: "antigravity",
        adapterKind: "agy_cli",
        health: "healthy",
        cooldownUntil: "2026-12-29T19:00:00.000Z", // Must NOT bleed onto healthy 3p pool
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        quota: {
          capturedAt: "2026-12-29T18:00:00.000Z",
          source: "cli_rpc",
          windows: [
            {
              kind: "burst_5h",
              poolId: "gemini",
              remainingFraction: 0,
              windowDurationMs: 5 * 3_600_000,
              resetsAt: "2026-12-29T20:00:00.000Z",
            },
            {
              kind: "weekly",
              poolId: "gemini",
              remainingFraction: 0.7,
              windowDurationMs: 7 * 24 * 3_600_000,
              resetsAt: "2027-01-03T18:00:00.000Z",
            },
            {
              kind: "burst_5h",
              poolId: "3p",
              remainingFraction: 1,
              windowDurationMs: 5 * 3_600_000,
              resetsAt: "2026-12-29T23:00:00.000Z",
            },
          ],
        },
      },
      {
        ...baseAccount,
        id: "antigravity-persisted-throttled",
        label: "Antigravity (Persisted Throttled)",
        provider: "antigravity",
        adapterKind: "agy_cli",
        health: "throttled_weekly",
        cooldownUntil: "2026-12-29T19:30:00.000Z",
        quotaPools: {
          gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
          "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
        },
        quota: {
          capturedAt: "2026-12-29T18:00:00.000Z",
          source: "cli_rpc",
          windows: [
            {
              kind: "burst_5h",
              poolId: "gemini",
              remainingFraction: 0.5,
              windowDurationMs: 5 * 3_600_000,
              resetsAt: "2026-12-29T21:00:00.000Z",
            },
            {
              kind: "burst_5h",
              poolId: "3p",
              remainingFraction: 0.8,
              windowDurationMs: 5 * 3_600_000,
              resetsAt: "2026-12-29T21:00:00.000Z",
            },
          ],
        },
      },
    ]);

    const persistedDualRes = await execCli(["usage", "--home", persistedHome, "--json"], {
      deps: {
        nowMs: () => usageNowMs,
        collectLocalTelemetry: async () => ({
          capturedAt: "2026-12-29T18:00:00.000Z",
          providers: [],
          activeSessions: [],
          stalledSessions: [],
          usageByModel: [],
          totalEstimatedCostUsd: 0,
          ollamaModels: [],
          ollamaLoadedModels: [],
          advisories: [],
        }),
      },
    });
    expect(persistedDualRes.code).toBe(0);
    const persistedJson = JSON.parse(persistedDualRes.out) as {
      quotaPools: Array<{
        accountId: string;
        poolId?: string;
        cooldownRemainingMs?: number;
        cooldownReason?: string;
      }>;
    };
    const partialGemini = persistedJson.quotaPools.find(
      (r) => r.accountId === "antigravity-persisted-partial" && r.poolId === "gemini",
    );
    const partial3p = persistedJson.quotaPools.find(
      (r) => r.accountId === "antigravity-persisted-partial" && r.poolId === "3p",
    );
    expect(partialGemini?.cooldownReason).toBe("429_rate_limit");
    expect(partialGemini?.cooldownRemainingMs).toBe(2 * 3_600_000);
    expect(partial3p?.cooldownReason).toBeUndefined();
    expect(partial3p?.cooldownRemainingMs).toBeUndefined();

    const throttledGemini = persistedJson.quotaPools.find(
      (r) => r.accountId === "antigravity-persisted-throttled" && r.poolId === "gemini",
    );
    const throttled3p = persistedJson.quotaPools.find(
      (r) => r.accountId === "antigravity-persisted-throttled" && r.poolId === "3p",
    );
    expect(throttledGemini?.cooldownReason).toBe("throttled_weekly");
    expect(throttledGemini?.cooldownRemainingMs).toBe(90 * 60_000);
    expect(throttled3p?.cooldownReason).toBe("throttled_weekly");
    expect(throttled3p?.cooldownRemainingMs).toBe(90 * 60_000);
  });

  it("renders wide ACCOUNT (24) in discover and wide MODEL (34) in usage without truncating long IDs or slugs", async () => {
    const home = makeTempDir("headrace-v091-wide-cols-");
    const nowMs = Date.parse("2026-12-29T18:00:00.000Z");
    const wideSnapshot: LocalTelemetrySnapshot = {
      capturedAt: new Date(nowMs).toISOString(),
      providers: [
        {
          provider: "anthropic",
          adapterKind: "claude_cli",
          accountId: "claude-code-account2",
          label: "Claude Code (Account 2)",
          installed: true,
          authenticated: true,
          planTier: "max_20x",
          planGroup: "anthropic:sub-222222222222",
          models: ["claude-opus-4-6"],
          windows: [],
          activeSessions: [],
          usage: [],
          useHostHome: false,
          advisories: [],
        },
        {
          provider: "anthropic",
          adapterKind: "claude_cli",
          accountId: "claude-code-account1",
          label: "Claude Code (Account 1)",
          installed: true,
          authenticated: true,
          planTier: "max_20x",
          planGroup: "anthropic:sub-111111111111",
          models: ["claude-opus-4-6"],
          windows: [],
          activeSessions: [],
          usage: [],
          useHostHome: false,
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [
        {
          provider: "antigravity",
          accountLabel: "Antigravity (Host)",
          model: "gemini-4-hydrogen-tiered-high",
          inputTokens: 50_000,
          outputTokens: 6_000,
          estimatedCostUsd: 0.42,
          turns: 7,
          windowHours: 24,
        },
      ],
      totalEstimatedCostUsd: 0.42,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };
    const deps: CliRuntimeDeps = {
      nowMs: () => nowMs,
      collectLocalTelemetry: async () => wideSnapshot,
    };

    const discoverRes = await execCli(["discover", "--home", home], { deps });
    expect(discoverRes.code).toBe(0);
    expect(discoverRes.out).toContain("claude-code-account2    ");
    expect(discoverRes.out).toContain("claude-code-account1    ");

    const usageRes = await execCli(["usage", "--home", home], { deps });
    expect(usageRes.code).toBe(0);
    expect(usageRes.out).toContain("gemini-4-hydrogen-tiered-high     ");
  });

  it("omits stale vault token paths in open-loopback daemon status (with or without plist) and supports autoSync plist/status", async () => {
    const tmpDir = makeTempDir("headrace-v10-daemon-hygiene-");
    const home = path.join(tmpDir, "home");
    const plistDir = path.join(tmpDir, "LaunchAgents");
    fs.mkdirSync(path.join(home, "vault"), { recursive: true });
    fs.mkdirSync(plistDir, { recursive: true });

    const authTokenPath = path.join(home, "vault", "gateway-auth.token");
    const adminTokenPath = path.join(home, "vault", "gateway-admin.token");
    const authSecret = "c".repeat(64);
    const adminSecret = "d".repeat(64);
    fs.writeFileSync(authTokenPath, `${authSecret}\n`, { mode: 0o600 });
    fs.writeFileSync(adminTokenPath, `${adminSecret}\n`, { mode: 0o600 });

    const noopExec: DaemonExecFileFn = async () => ({ stdout: "", stderr: "" });
    let healthBody: Record<string, unknown> = {
      service: "headrace-gateway",
      status: "ok",
      version: "1.0.0",
      accounts: 3,
      autoSync: {
        enabled: true,
        intervalMs: 300_000,
        running: false,
        lastRunAt: "2026-12-29T18:00:00.000Z",
        lastSuccessAt: "2026-12-29T18:00:00.000Z",
        lastError: null,
        runsTotal: 7,
        lastAddedCount: 1,
        lastUpdatedCount: 2,
      },
    };
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(healthBody),
    });

    // Case A: No plist installed + vault tokens exist on disk + requireAuth=false
    const noPlistStatus = await getDaemonStatus(
      { headraceHome: home, plistDir, requireAuth: false },
      { execFile: noopExec, fetch: mockFetch, platform: "linux" },
    );
    expect(noPlistStatus.plistInstalled).toBe(false);
    expect(noPlistStatus.requireAuth).toBe(false);
    expect(noPlistStatus.authTokenPath).toBeUndefined();
    expect(noPlistStatus.adminTokenPath).toBeUndefined();
    expect(noPlistStatus.autoSync).toMatchObject({
      enabled: true,
      intervalMs: 300_000,
      runsTotal: 7,
      lastSuccessAt: "2026-12-29T18:00:00.000Z",
    });

    const noPlistCli = await execCli(
      ["daemon", "status", "--home", home, "--plist-dir", plistDir],
      {
        deps: { daemon: { execFile: noopExec, fetch: mockFetch, platform: "linux" } },
      },
    );
    expect(noPlistCli.code).toBe(0);
    expect(noPlistCli.out).toContain("Auth:     open loopback");
    expect(noPlistCli.out).not.toContain("Token:");
    expect(noPlistCli.out).not.toContain("Admin:");
    expect(noPlistCli.out).not.toContain(authTokenPath);
    expect(noPlistCli.out).not.toContain(adminTokenPath);
    expect(noPlistCli.out).toContain(
      "AutoSync: ✓ enabled (every 300s · 7 runs · last ok 2026-12-29T18:00:00.000Z)",
    );

    // Case B: Open-loopback plist installed (without --require-auth) + --autosync-interval 120
    const openInstall = await execCli(
      [
        "daemon",
        "install",
        "--port",
        "7849",
        "--autosync-interval",
        "120",
        "--home",
        home,
        "--plist-dir",
        plistDir,
        "--json",
      ],
      { deps: { daemon: { execFile: noopExec, platform: "linux" } } },
    );
    expect(openInstall.code).toBe(0);
    const openInstallJson = JSON.parse(openInstall.out) as {
      autoSyncIntervalMs: number;
      plistPath: string;
      requireAuth: boolean;
    };
    expect(openInstallJson.autoSyncIntervalMs).toBe(120_000);
    expect(openInstallJson.requireAuth).toBe(false);
    const openPlistXml = fs.readFileSync(openInstallJson.plistPath, "utf8");
    expect(openPlistXml).toContain("<key>HEADRACE_AUTOSYNC_INTERVAL_MS</key>");
    expect(openPlistXml).toContain("<string>120000</string>");

    // readDaemonPlistConfig returns parsed plist metadata cleanly
    const plistCfg = readDaemonPlistConfig(plistDir);
    expect(plistCfg).toMatchObject({
      exists: true,
      host: "127.0.0.1",
      port: 7849,
      logPath: path.join(path.resolve(home), "logs", "gateway.log"),
    });
    expect(plistCfg.authTokenFile).toBeUndefined();

    // Open-loopback plist status still omits stale vault token paths
    const withOpenPlistStatus = await getDaemonStatus(
      { headraceHome: home, plistDir },
      { execFile: noopExec, fetch: mockFetch, platform: "linux" },
    );
    expect(withOpenPlistStatus.plistInstalled).toBe(true);
    expect(withOpenPlistStatus.requireAuth).toBe(false);
    expect(withOpenPlistStatus.authTokenPath).toBeUndefined();
    expect(withOpenPlistStatus.adminTokenPath).toBeUndefined();

    const withOpenPlistCli = await execCli(
      ["daemon", "status", "--home", home, "--plist-dir", plistDir],
      { deps: { daemon: { execFile: noopExec, fetch: mockFetch, platform: "linux" } } },
    );
    expect(withOpenPlistCli.code).toBe(0);
    expect(withOpenPlistCli.out).toContain("Auth:     open loopback");
    expect(withOpenPlistCli.out).not.toContain("Token:");
    expect(withOpenPlistCli.out).not.toContain("Admin:");

    // Disabled and error AutoSync formatting
    healthBody = {
      service: "headrace-gateway",
      status: "ok",
      version: "1.0.0",
      autoSync: {
        enabled: false,
        intervalMs: 0,
        running: false,
        lastRunAt: null,
        lastSuccessAt: null,
        lastError: null,
        runsTotal: 0,
      },
    };
    const disabledAutoSync = await execCli(
      ["daemon", "status", "--home", home, "--plist-dir", plistDir],
      { deps: { daemon: { execFile: noopExec, fetch: mockFetch, platform: "linux" } } },
    );
    expect(disabledAutoSync.out).toContain("AutoSync: disabled");

    healthBody = {
      service: "headrace-gateway",
      status: "ok",
      version: "1.0.0",
      autoSync: {
        enabled: true,
        intervalMs: 60_000,
        running: false,
        lastRunAt: "2026-12-29T18:01:00.000Z",
        lastSuccessAt: null,
        lastError: `sync failed for user@example.com with ${authSecret}`,
        runsTotal: 2,
      },
    };
    const errAutoSync = await execCli(
      ["daemon", "status", "--home", home, "--plist-dir", plistDir],
      { deps: { daemon: { execFile: noopExec, fetch: mockFetch, platform: "linux" } } },
    );
    expect(errAutoSync.out).toContain("AutoSync: ! error (");
    expect(errAutoSync.out).not.toContain("user@example.com");
    expect(errAutoSync.out).not.toContain(authSecret);

    // Invalid --autosync-interval rejected cleanly
    const badAutoSync = await execCli(
      [
        "daemon",
        "install",
        "--autosync-interval",
        "999999",
        "--home",
        home,
        "--plist-dir",
        plistDir,
      ],
      { deps: { daemon: { execFile: noopExec, platform: "linux" } } },
    );
    expect(badAutoSync.code).toBe(1);
  });

  it("retries launchctl bootstrap up to 3 attempts on transient Bootstrap failed: 5 / Input/output error after bootout", async () => {
    const tmpDir = makeTempDir("headrace-v11-daemon-bootstrap-retry-");
    const home = path.join(tmpDir, "home");
    const plistDir = path.join(tmpDir, "LaunchAgents");
    fs.mkdirSync(plistDir, { recursive: true });

    // 1. Succeeds on 3rd attempt after 2 transient Bootstrap failed: 5 / Input/output error failures
    let bootstrapAttempts = 0;
    const sleeps: number[] = [];
    const retryOk = await execCli(
      ["daemon", "install", "--require-auth", "--home", home, "--plist-dir", plistDir, "--json"],
      {
        deps: {
          daemon: {
            platform: "darwin",
            uid: 501,
            sleepMs: async (ms) => {
              sleeps.push(ms);
            },
            execFile: async (cmd, args) => {
              if (cmd === "plutil") return { stdout: "", stderr: "" };
              if (cmd === "launchctl" && args[0] === "bootout") return { stdout: "", stderr: "" };
              if (cmd === "launchctl" && args[0] === "bootstrap") {
                bootstrapAttempts += 1;
                if (bootstrapAttempts === 1) {
                  const err = new Error("Command failed: launchctl bootstrap") as Error & {
                    stderr?: string;
                  };
                  err.stderr = "Bootstrap failed: 5: Input/output error";
                  throw err;
                }
                if (bootstrapAttempts === 2) {
                  throw new Error("Input/output error");
                }
                return { stdout: "", stderr: "" };
              }
              return { stdout: "", stderr: "" };
            },
          },
        },
      },
    );
    expect(retryOk.code).toBe(0);
    expect(bootstrapAttempts).toBe(3);
    expect(sleeps).toEqual([350, 700]);
    expect((JSON.parse(retryOk.out) as { loaded: boolean }).loaded).toBe(true);

    // 2. Exhausting all 3 transient attempts fails cleanly after 2 backoffs
    let exhaustedAttempts = 0;
    const exhaustedSleeps: number[] = [];
    const retryExhausted = await execCli(
      ["daemon", "install", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          daemon: {
            platform: "darwin",
            uid: 501,
            sleepMs: async (ms) => {
              exhaustedSleeps.push(ms);
            },
            execFile: async (cmd, args) => {
              if (cmd === "launchctl" && args[0] === "bootstrap") {
                exhaustedAttempts += 1;
                const err = new Error("launchctl bootstrap failed") as Error & { stderr?: string };
                err.stderr = "Bootstrap failed: 5: Input/output error";
                throw err;
              }
              return { stdout: "", stderr: "" };
            },
          },
        },
      },
    );
    expect(retryExhausted.code).toBe(1);
    expect(exhaustedAttempts).toBe(3);
    expect(exhaustedSleeps).toEqual([350, 700]);

    // 3. Non-transient bootstrap failure fails fast on attempt 1 without sleeping
    let nonTransientAttempts = 0;
    const nonTransientSleeps: number[] = [];
    const nonTransientFail = await execCli(
      ["daemon", "install", "--home", home, "--plist-dir", plistDir],
      {
        deps: {
          daemon: {
            platform: "darwin",
            uid: 501,
            sleepMs: async (ms) => {
              nonTransientSleeps.push(ms);
            },
            execFile: async (cmd, args) => {
              if (cmd === "launchctl" && args[0] === "bootstrap") {
                nonTransientAttempts += 1;
                const err = new Error("Operation not permitted") as Error & { stderr?: string };
                err.stderr = "Bootstrap failed: 1: Operation not permitted";
                throw err;
              }
              return { stdout: "", stderr: "" };
            },
          },
        },
      },
    );
    expect(nonTransientFail.code).toBe(1);
    expect(nonTransientAttempts).toBe(1);
    expect(nonTransientSleeps).toEqual([]);
  });
});
