import os from "node:os";
import { describe, expect, it } from "vitest";
import {
  type AccountRecord,
  type LocalTelemetrySnapshot,
  type RecoverableStalledSession,
  SessionsValidationError,
  type UnifiedSessionsReport,
  assertSafeSessionFilter,
  assertSafeUnifiedSessionId,
  buildUnifiedSessionsReport,
  formatSessionDetail,
  formatSessionsTable,
  projectSafeUnifiedSessionsReport,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

function makePool(): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Code (Default)",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: "/Users/alice/.claude",
      useHostHome: true,
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.5,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1-sib",
      label: "Claude Code (Max1 Sibling)",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.99,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Code (Account 2)",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max2",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: "/Users/alice/.claude-account2",
      useHostHome: false,
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.96,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 4 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(NOW + 3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-host",
      label: "Codex (Host)",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-codex1",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      configDir: "/Users/alice/.codex",
      useHostHome: true,
      models: ["gpt-5.3-codex", "gpt-5.4"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 5 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "antigravity-host",
      label: "Antigravity (Host)",
      provider: "antigravity",
      planName: "google-ai-ultra",
      planGroup: "antigravity:sub-agy1",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "3P", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 5 * DAY_MS),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.62,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 5 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "gemini-cli-host",
      label: "Gemini CLI (Host)",
      provider: "google",
      planName: "gemini-code-assist",
      planGroup: "google:sub-gem1",
      billingKind: "subscription",
      adapterKind: "gemini_cli",
      useHostHome: true,
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "daily",
            remainingFraction: 0.4,
            windowDurationMs: DAY_MS,
            resetsAt: iso(NOW + 20 * HOUR_MS),
          },
        ],
      },
    },
  ];
}

function makeRichTelemetry(): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Code (Default)",
        installed: true,
        authenticated: true,
        planGroup: "anthropic:sub-max1",
        configDir: "/Users/alice/.claude",
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            sessionId: "claude-dup-1",
            pid: 1111,
            cwd: "/Users/alice/projects/headrace",
            model: "claude-opus-4-6",
            status: "active",
            startedAt: iso(NOW - 30 * MINUTE_MS),
            updatedAt: iso(NOW - 2 * MINUTE_MS),
            source: "claude_sessions",
          },
        ],
        usage: [],
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-2",
        label: "Claude Code (Account 2)",
        installed: true,
        authenticated: true,
        planGroup: "anthropic:sub-max2",
        configDir: "/Users/alice/.claude-account2",
        models: ["claude-sonnet-4-6"],
        windows: [],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Account 2)",
            sessionId: "claude-p2-active",
            pid: 2222,
            cwd: "file:///Users/alice/projects/payments/.worktrees/feat-v2",
            model: "claude-sonnet-4-6",
            status: "active",
            startedAt: iso(NOW - 2 * HOUR_MS),
            updatedAt: iso(NOW - 75 * MINUTE_MS),
            source: "claude_sessions",
          },
        ],
        usage: [],
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-host",
        label: "Codex (Host)",
        installed: true,
        authenticated: true,
        planGroup: "openai:sub-codex1",
        configDir: "/Users/alice/.codex",
        models: ["gpt-5.3-codex"],
        windows: [],
        activeSessions: [
          {
            provider: "openai",
            accountLabel: "Codex (Host)",
            sessionId: "codex-active-1",
            cwd: "C:\\Users\\alice\\repos\\billing",
            model: "gpt-5.3-codex",
            status: "running",
            updatedAt: iso(NOW - 2 * MINUTE_MS),
            source: "codex_rollout",
          },
        ],
        usage: [],
        advisories: [],
      },
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "antigravity-host",
        label: "Antigravity (Host)",
        installed: true,
        authenticated: true,
        planGroup: "antigravity:sub-agy1",
        models: ["gemini-4-neon-high"],
        windows: [],
        activeSessions: [
          {
            provider: "antigravity",
            accountLabel: "Antigravity (Host)",
            sessionId: "agy-brain-1",
            cwd: "/Users/alice/.gemini/antigravity/scratch/headrace",
            model: "gemini-4-neon-high",
            status: "idle",
            updatedAt: iso(NOW - 3 * MINUTE_MS),
            source: "antigravity_brain",
          },
        ],
        usage: [],
        advisories: [],
      },
      {
        provider: "google",
        adapterKind: "gemini_cli",
        accountId: "gemini-cli-host",
        label: "Gemini CLI (Host)",
        installed: true,
        authenticated: true,
        planGroup: "google:sub-gem1",
        models: ["gemini-2.5-pro"],
        windows: [],
        activeSessions: [
          {
            provider: "google",
            accountLabel: "Gemini CLI (Host)",
            sessionId: "gemini-sess-1",
            cwd: "/Users/alice",
            model: "gemini-2.5-pro",
            status: "active",
            updatedAt: iso(NOW - 3 * DAY_MS),
            source: "gemini_cli",
          },
        ],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Default)",
        sessionId: "claude-dup-1",
        pid: 1111,
        cwd: "/Users/alice/projects/headrace",
        model: "claude-opus-4-6",
        status: "active",
        startedAt: iso(NOW - 30 * MINUTE_MS),
        updatedAt: iso(NOW - 2 * MINUTE_MS),
        source: "claude_sessions",
      },
      {
        provider: "anthropic",
        accountLabel: "Claude Code (Account 2)",
        sessionId: "claude-p2-active",
        pid: 2222,
        cwd: "file:///Users/alice/projects/payments/.worktrees/feat-v2",
        model: "claude-sonnet-4-6",
        status: "active",
        startedAt: iso(NOW - 2 * HOUR_MS),
        updatedAt: iso(NOW - 75 * MINUTE_MS),
        source: "claude_sessions",
      },
      {
        provider: "openai",
        accountLabel: "Codex (Host)",
        sessionId: "codex-active-1",
        cwd: "C:\\Users\\alice\\repos\\billing",
        model: "gpt-5.3-codex",
        status: "running",
        updatedAt: iso(NOW - 2 * MINUTE_MS),
        source: "codex_rollout",
      },
      {
        provider: "antigravity",
        accountLabel: "Antigravity (Host)",
        sessionId: "agy-brain-1",
        cwd: "/Users/alice/.gemini/antigravity/scratch/headrace",
        model: "gemini-4-neon-high",
        status: "idle",
        updatedAt: iso(NOW - 3 * MINUTE_MS),
        source: "antigravity_brain",
      },
      {
        provider: "google",
        accountLabel: "Gemini CLI (Host)",
        sessionId: "gemini-sess-1",
        cwd: "/Users/alice",
        model: "gemini-2.5-pro",
        status: "active",
        updatedAt: iso(NOW - 3 * DAY_MS),
        source: "gemini_cli",
      },
    ],
    stalledSessions: [
      {
        sessionId: "claude-dup-1",
        tool: "claude",
        cwd: "/Users/alice/projects/headrace",
        lastActivityAt: iso(NOW - 2 * MINUTE_MS),
        stopReason: "rate_limit_burst",
        resetsAt: iso(NOW + 2 * HOUR_MS),
        detail: "HTTP 429 burst for alice@example.com in /Users/alice/projects/headrace",
      },
    ],
    usageByModel: [],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 100_000,
        outputTokens: 20_000,
        totalTokens: 120_000,
        estimatedCostUsd: 1.5,
        turns: 12,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 1,
        providers: ["anthropic", "antigravity"],
        topModels: ["claude-opus-4-6", "gemini-4-neon-high"],
        byProvider: [
          { provider: "anthropic", turns: 7, totalTokens: 70_000, estimatedCostUsd: 0.9 },
          { provider: "antigravity", turns: 5, totalTokens: 50_000, estimatedCostUsd: 0.6 },
        ],
      },
      {
        repo: "billing",
        inputTokens: 40_000,
        outputTokens: 10_000,
        totalTokens: 50_000,
        estimatedCostUsd: 0.45,
        turns: 5,
        sessions: 1,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["openai"],
        topModels: ["gpt-5.3-codex"],
        byProvider: [{ provider: "openai", turns: 5, totalTokens: 50_000, estimatedCostUsd: 0.45 }],
      },
      {
        repo: "payments",
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        turns: 0,
        sessions: 0,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic"],
        topModels: [],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 1.95,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.6.0 Pillar 2 Core: Unified Multi-Harness Sessions Explorer", () => {
  it("unifies active + stalled sessions across multi-profile Claude, Codex, Antigravity & Gemini, deduplicates favoring stalled, computes idle/age/repo/usage scope, and routes handoffs strictly to alternate planGroups", () => {
    const pool = makePool();
    const telemetry = makeRichTelemetry();
    const recoverableStalled: RecoverableStalledSession[] = [
      {
        sessionId: "claude-dup-1",
        tool: "claude",
        provider: "anthropic",
        stopReason: "rate_limit_burst",
        lastActivityAt: iso(NOW - 2 * MINUTE_MS),
        resetsAt: iso(NOW + 2 * HOUR_MS),
        detail: "5h burst hit for org_secret123456 on /Users/alice/projects/headrace",
        workspaceId: "headrace",
        cwd: "/Users/alice/projects/headrace",
        sourceAccountId: "claude-max-1",
        sourceAccountLabel: "Claude Code (Default)",
        sourcePlanGroup: "anthropic:sub-max1",
      },
      {
        sessionId: "agy-stalled-only",
        tool: "antigravity",
        provider: "antigravity",
        stopReason: "rate_limit_weekly",
        lastActivityAt: iso(NOW - 20 * MINUTE_MS),
        detail: "RESOURCE_EXHAUSTED in file:///Users/alice/projects/ops/main.ts",
        workspaceId: "ops",
        cwd: "/Users/alice/projects/ops",
        sourceAccountId: "antigravity-host",
        sourceAccountLabel: "Antigravity (Host)",
        sourcePlanGroup: "antigravity:sub-agy1",
      },
    ];

    const report = buildUnifiedSessionsReport({
      telemetry,
      accounts: pool,
      recoverableStalled,
      nowMs: NOW,
      homeDir: "/Users/alice",
    });

    // 5 active inputs (1 merged with stalled claude-dup-1) + 1 stalled-only agy = 6 total!
    expect(report.schemaVersion).toBe(1);
    expect(report.summary.total).toBe(6);
    expect(report.summary.stalled).toBe(2);
    expect(report.summary.active).toBe(4);
    // Idle active sessions: claude-p2-active (75m >= 10m), agy-brain-1 (activityState === "idle"), gemini-sess-1 (3d >= 10m) = 3!
    expect(report.summary.idle).toBe(3);
    expect(report.summary.byTool).toEqual({
      claude: 2,
      codex: 1,
      antigravity: 2,
      gemini: 1,
    });
    expect(report.summary.repos).toEqual(["~home", "billing", "headrace", "ops", "payments"]);

    // Deduplicated stalled Claude session keeps active model/startedAt/profileLabel & favors stalled state!
    const dup = report.sessions.find((s) => s.sessionId === "claude-dup-1");
    expect(dup).toBeDefined();
    expect(dup?.state).toBe("stalled");
    expect(dup?.activityState).toBe("stalled");
    expect(dup?.idle).toBe(false);
    expect(dup?.model).toBe("claude-opus-4-6");
    expect(dup?.profileLabel).toBe("Claude Code (Default)");
    expect(dup?.startedAt).toBe(iso(NOW - 30 * MINUTE_MS));
    expect(dup?.repo).toBe("headrace");
    expect(dup?.ageMs).toBe(2 * MINUTE_MS);
    expect(dup?.ageHuman).toBe("2m");
    expect(dup?.usage).toEqual({
      totalTokens: 70_000,
      estimatedCostUsd: 0.9,
      scope: "repo_shared",
    });
    expect(dup?.sourceAccountId).toBe("claude-max-1");
    expect(dup?.sourcePlanGroup).toBe("anthropic:sub-max1");
    // MUST exclude claude-max-1 AND claude-max-1-sib (same planGroup!) and pick claude-max-2!
    expect(dup?.handoffTarget?.accountId).toBe("claude-max-2");
    expect(dup?.handoffTarget?.planGroup).toBe("anthropic:sub-max2");
    expect(dup?.handoffTarget?.planGroup).not.toBe(dup?.sourcePlanGroup);
    expect(dup?.handoffCommand).toBe("headrace handoff claude-dup-1");

    // Second Claude profile (active, 1h 15m old -> idle: true, zero-usage repo -> usage undefined)
    const claudeP2 = report.sessions.find((s) => s.sessionId === "claude-p2-active");
    expect(claudeP2?.state).toBe("active");
    expect(claudeP2?.idle).toBe(true);
    expect(claudeP2?.ageHuman).toBe("1h 15m");
    expect(claudeP2?.repo).toBe("payments");
    expect(claudeP2?.profileLabel).toBe("Claude Code (Account 2)");
    expect(claudeP2?.usage).toBeUndefined();
    expect(claudeP2?.sourceAccountId).toBe("claude-max-2");
    expect(claudeP2?.sourcePlanGroup).toBe("anthropic:sub-max2");
    expect(claudeP2?.handoffTarget).toBeDefined();
    expect(claudeP2?.handoffTarget?.accountId).not.toBe("claude-max-2");
    expect(claudeP2?.handoffTarget?.planGroup).not.toBe("anthropic:sub-max2");
    expect(claudeP2?.handoffCommand).toBe("headrace handoff claude-p2-active");

    // Codex active (2m, running -> not idle, single-session billing repo -> scope: "session"!)
    const codex = report.sessions.find((s) => s.sessionId === "codex-active-1");
    expect(codex?.state).toBe("active");
    expect(codex?.idle).toBe(false);
    expect(codex?.ageHuman).toBe("2m");
    expect(codex?.repo).toBe("billing");
    expect(codex?.usage).toEqual({
      totalTokens: 50_000,
      estimatedCostUsd: 0.45,
      scope: "session",
    });
    expect(codex?.handoffTarget?.accountId).not.toBe("codex-host");
    expect(codex?.handoffTarget?.planGroup).not.toBe("openai:sub-codex1");

    // Antigravity active (3m old but explicit activityState="idle" -> idle: true!)
    const agyActive = report.sessions.find((s) => s.sessionId === "agy-brain-1");
    expect(agyActive?.state).toBe("active");
    expect(agyActive?.idle).toBe(true);
    expect(agyActive?.repo).toBe("headrace");
    expect(agyActive?.usage).toEqual({
      totalTokens: 50_000,
      estimatedCostUsd: 0.6,
      scope: "repo_shared",
    });
    expect(agyActive?.handoffTarget?.planGroup).not.toBe("antigravity:sub-agy1");

    // Gemini active (3d old -> ageHuman "3d", idle: true, home dir -> "~home")
    const gemini = report.sessions.find((s) => s.sessionId === "gemini-sess-1");
    expect(gemini?.tool).toBe("gemini");
    expect(gemini?.provider).toBe("google");
    expect(gemini?.ageHuman).toBe("3d");
    expect(gemini?.idle).toBe(true);
    expect(gemini?.repo).toBe("~home");
    expect(gemini?.handoffTarget?.planGroup).not.toBe("google:sub-gem1");

    // Zero host paths, PII, pid, cwd anywhere in serialized report!
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("/Users/alice");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("org_secret123456");
    expect(serialized).not.toContain("file://");
    expect(serialized).not.toContain("C:\\\\Users");
    expect(serialized).not.toContain('"cwd"');
    expect(serialized).not.toContain('"pid"');
  });

  it("NEVER recommends an account sharing the same planGroup even when it is the only remaining account", () => {
    const sameGroupOnlyPool = makePool().filter((a) => a.planGroup === "anthropic:sub-max1");
    const report = buildUnifiedSessionsReport({
      accounts: sameGroupOnlyPool,
      telemetry: {
        capturedAt: iso(NOW),
        providers: [],
        activeSessions: [
          {
            provider: "anthropic",
            accountLabel: "Claude Code (Default)",
            sessionId: "claude-alone-1",
            cwd: "/Users/alice/projects/headrace",
            model: "claude-opus-4-6",
            status: "active",
            updatedAt: iso(NOW - MINUTE_MS),
            source: "claude_sessions",
          },
        ],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      nowMs: NOW,
      homeDir: "/Users/alice",
    });

    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]?.sourcePlanGroup).toBe("anthropic:sub-max1");
    expect(report.sessions[0]?.handoffTarget).toBeUndefined();
    expect(report.sessions[0]?.handoffCommand).toBe("headrace handoff claude-alone-1");
  });

  it("filters cleanly by status, tool, and repo", () => {
    const pool = makePool();
    const telemetry = makeRichTelemetry();

    const stalledOnly = buildUnifiedSessionsReport({
      telemetry,
      accounts: pool,
      filter: { status: "stalled" },
      nowMs: NOW,
      homeDir: "/Users/alice",
    });
    expect(stalledOnly.sessions.map((s) => s.sessionId)).toEqual(["claude-dup-1"]);
    expect(stalledOnly.summary.stalled).toBe(1);
    expect(stalledOnly.summary.active).toBe(0);

    const activeClaude = buildUnifiedSessionsReport({
      telemetry,
      accounts: pool,
      filter: { status: "active", tool: "claude" },
      nowMs: NOW,
      homeDir: "/Users/alice",
    });
    expect(activeClaude.sessions.map((s) => s.sessionId)).toEqual(["claude-p2-active"]);

    const headraceOnly = buildUnifiedSessionsReport({
      telemetry,
      accounts: pool,
      filter: { repo: "headrace" },
      nowMs: NOW,
      homeDir: "/Users/alice",
    });
    expect(headraceOnly.sessions.map((s) => s.sessionId).sort()).toEqual([
      "agy-brain-1",
      "claude-dup-1",
    ]);
  });

  it("projectSafeUnifiedSessionsReport strips cwd/pid/diskPath, host paths, emails, tokens (hr_*, hrgw_*, sk-*, JWT, 32+/64-hex), UUIDs/opaque IDs, and 7-bit/8-bit ANSI controls", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const hex64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const hex32 = "deadbeefcafebabe0123456789abcdef";
    const uuid = "550e8400-e29b-41d4-a716-446655440000";

    const hostileReport = {
      schemaVersion: 1 as const,
      capturedAt: iso(NOW),
      filter: { status: "all" as const },
      sessions: [
        {
          sessionId: "sess-clean-1",
          tool: "claude" as const,
          provider: "anthropic" as const,
          state: "stalled" as const,
          activityState: "stalled" as const,
          idle: false,
          ageMs: 120_000,
          ageHuman: "2m",
          repo: "/Users/victim/projects/secret-app",
          accountLabel: "\u001b[31mClaude\u001b[0m bob@corp.io org_987654321",
          profileLabel: "\u009b32mProfile\u009b0m acct_123456789",
          model: "claude-opus-4-6",
          lastActivityAt: iso(NOW - 120_000),
          stopReason: "rate_limit_burst" as const,
          stallDetail: [
            "\u001b]0;evil-osc\u0007",
            "\u009d0;8bit-osc\u009c",
            "Failed at file:///Users/victim/secret.ts",
            "/home/charlie/work/app.ts",
            "C:\\Users\\dave\\proj\\index.ts",
            "hr_token_abcdef123456",
            "hrgw_secret_9876543210",
            "sk-ant-api03-secretvalue1234567890",
            jwt,
            hex64,
            hex32,
            uuid,
            "acct_abc12345",
            "org_xyz98765",
            "alice@example.com",
          ].join(" "),
          handoffTarget: {
            accountId: "claude-max-2",
            accountLabel: "Max 2 alice@example.com",
            provider: "anthropic" as const,
            modelId: "claude-opus-4-6",
            reason: "Failed on /Users/victim/proj with hr_tok_999888777",
          },
          cwd: "/Users/victim/projects/secret-app",
          pid: 99999,
          diskPath: "/Users/victim/.claude/projects",
        },
      ],
      summary: {
        total: 1,
        active: 0,
        idle: 0,
        stalled: 1,
        byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
        repos: ["/Users/victim/projects/secret-app"],
      },
    } as unknown as UnifiedSessionsReport;

    const safe = projectSafeUnifiedSessionsReport(hostileReport, "/Users/victim");
    const serialized = JSON.stringify(safe);

    expect(safe.sessions[0]?.repo).toBe("secret-app");
    expect("cwd" in (safe.sessions[0] as Record<string, unknown>)).toBe(false);
    expect("pid" in (safe.sessions[0] as Record<string, unknown>)).toBe(false);
    expect("diskPath" in (safe.sessions[0] as Record<string, unknown>)).toBe(false);

    for (const forbidden of [
      "/Users/victim",
      "victim",
      "/home/charlie",
      "charlie",
      "C:\\\\Users\\\\dave",
      "dave",
      "file://",
      "bob@corp.io",
      "alice@example.com",
      "hr_token_abcdef123456",
      "hrgw_secret_9876543210",
      "hr_tok_999888777",
      "sk-ant-api03-secretvalue",
      jwt,
      hex64,
      hex32,
      uuid,
      "acct_123456789",
      "acct_abc12345",
      "org_987654321",
      "org_xyz98765",
      "\u001b",
      "\u009b",
      "\u009d",
      "evil-osc",
      "8bit-osc",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    const table = formatSessionsTable(safe);
    expect(table).toContain("STALLED");
    expect(table).toContain("secret-app");
    expect(table).not.toContain("\u001b");
    expect(table).not.toContain("\u009b");
    expect(table).not.toContain("\u009d");

    const firstSafe = safe.sessions[0];
    expect(firstSafe).toBeDefined();
    if (!firstSafe) throw new Error("expected first safe session");
    const detail = formatSessionDetail(firstSafe);
    expect(detail).toContain("Session:         sess-clean-1");
    expect(detail).toContain("Handoff Command: headrace handoff sess-clean-1");
    expect(detail).not.toContain("\u001b");
    expect(detail).not.toContain("\u009b");
    expect(detail).not.toContain("\u009d");
  });

  it("strictly validates filters and session IDs, rejecting paths, proto keys, emails, secrets, and control sequences", () => {
    expect(assertSafeSessionFilter({})).toEqual({ status: "all" });
    expect(assertSafeSessionFilter({ status: "stalled", tool: "codex", repo: "headrace" })).toEqual(
      {
        status: "stalled",
        tool: "codex",
        repo: "headrace",
      },
    );
    expect(assertSafeSessionFilter({ repo: "~home" })).toEqual({ status: "all", repo: "~home" });

    for (const badFilter of [
      { status: "bogus" },
      { status: "" },
      { status: "__proto__" },
      { tool: "cursor" },
      { tool: "constructor" },
      { tool: "" },
      { repo: "" },
      { repo: "." },
      { repo: ".." },
      { repo: "__proto__" },
      { repo: "constructor" },
      { repo: "prototype" },
      { repo: "/Users/alice/headrace" },
      { repo: "C:\\Users\\alice\\headrace" },
      { repo: "file:///etc/passwd" },
      { repo: "alice@example.com" },
      { repo: "hr_secret123456" },
      { repo: "hrgw_secret123456" },
      { repo: "sk-ant-api03-1234567890" },
      { repo: "headrace\u001b[31m" },
    ]) {
      expect(() => assertSafeSessionFilter(badFilter)).toThrow(SessionsValidationError);
    }

    expect(assertSafeUnifiedSessionId("sess-claude-1")).toBe("sess-claude-1");
    expect(assertSafeUnifiedSessionId("codex:rollout_2026.1")).toBe("codex:rollout_2026.1");
    expect(assertSafeUnifiedSessionId("550e8400-e29b-41d4-a716-446655440000")).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );

    for (const badId of [
      "",
      "   ",
      ".",
      "..",
      "foo..bar",
      "__proto__",
      "constructor",
      "prototype",
      "../etc/passwd",
      "/Users/alice/sess",
      "C:Users",
      "file:foo",
      "alice@example.com",
      "hr_secret12345678",
      "hrgw_secret12345678",
      "sk-ant-api03-1234567890123456",
      "a".repeat(64),
      `codex:${"a".repeat(64)}`,
      "codex:hr_secret12345678",
      "claude:hrgw_secret12345678",
      "claude:sk-ant-api03-1234567890123456",
      "codex:ghp_1234567890abcdef1234",
      "codex:glpat-1234567890abcdef",
      "codex:AIzaSyDummyKey1234567890",
      "acct_secret12345",
      "codex:acct_secret12345",
      "org_secret12345",
      "codex:usr_secret12345",
      "codex:user_secret12345",
      "sess\n1",
      "sess\u001b[31m",
      "a".repeat(129),
    ]) {
      expect(() => assertSafeUnifiedSessionId(badId)).toThrow(SessionsValidationError);
    }
  });

  it("scrubs bare host OS username across accountLabel/profileLabel/stallDetail while preserving redaction placeholders", () => {
    let hostUser = "";
    try {
      hostUser = os.userInfo().username?.trim() ?? "";
    } catch {
      hostUser = "";
    }
    const syntheticUser = "jdoe_owner";
    const syntheticHome = `/Users/${syntheticUser}`;
    const hostChunk = hostUser.length >= 3 ? ` ${hostUser} ${hostUser.toUpperCase()}` : "";

    const rawReport: UnifiedSessionsReport = {
      schemaVersion: 1,
      capturedAt: iso(NOW),
      filter: { status: "all" },
      sessions: [
        {
          sessionId: "sess-user-scrub-1",
          tool: "claude",
          provider: "anthropic",
          state: "stalled",
          activityState: "stalled",
          idle: false,
          ageMs: 60_000,
          ageHuman: "1m",
          repo: "headrace",
          accountLabel: `Claude (${syntheticUser})${hostChunk} [REDACTED]`,
          profileLabel: `Profile ${syntheticUser}${hostChunk} [redacted-secret] [redacted-path]`,
          lastActivityAt: iso(NOW - 60_000),
          stopReason: "rate_limit_burst",
          stallDetail: `Owner ${syntheticUser}${hostChunk} kept [REDACTED] [redacted-user] [redacted-path] and non${syntheticUser}suffix`,
        },
      ],
      summary: {
        total: 1,
        active: 0,
        idle: 0,
        stalled: 1,
        byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
        repos: ["headrace"],
      },
    };

    const safe = projectSafeUnifiedSessionsReport(rawReport, syntheticHome);
    const s = safe.sessions[0];
    expect(s).toBeDefined();
    expect(s?.accountLabel).toContain("[redacted-user]");
    expect(s?.accountLabel).toContain("[REDACTED]");
    expect(s?.profileLabel).toContain("[redacted-user]");
    expect(s?.profileLabel).toContain("[redacted-secret]");
    expect(s?.profileLabel).toContain("[redacted-path]");
    expect(s?.stallDetail).toContain("[REDACTED]");
    expect(s?.stallDetail).toContain("[redacted-user]");
    expect(s?.stallDetail).toContain("[redacted-path]");
    // Boundary-safe: substrings embedded inside a larger alphanumeric word are preserved.
    expect(s?.stallDetail).toContain(`non${syntheticUser}suffix`);

    const serialized = JSON.stringify(safe);
    expect(serialized).not.toMatch(
      new RegExp(`(?<![A-Za-z0-9])${syntheticUser}(?![A-Za-z0-9])`, "i"),
    );
    if (hostUser.length >= 3) {
      const escapedHostUser = hostUser.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(serialized).not.toMatch(
        new RegExp(`(?<![A-Za-z0-9])${escapedHostUser}(?![A-Za-z0-9])`, "i"),
      );
    }
  });

  it("never falls back to raw unsanitized handoffTarget.accountId when handoffTarget.accountLabel scrubs empty", () => {
    const syntheticUser = "jdoe_owner";
    const syntheticHome = `/Users/${syntheticUser}`;
    const hostileAccountIds = [
      "\u001b[31mhr_secret12345678\u001b[0m",
      "acct_secret99999",
      "550e8400-e29b-41d4-a716-446655440000",
      "alice@example.com",
      syntheticUser,
    ];

    for (const badAccountId of hostileAccountIds) {
      const report: UnifiedSessionsReport = {
        schemaVersion: 1,
        capturedAt: iso(NOW),
        filter: { status: "all" },
        sessions: [
          {
            sessionId: "sess-ht-empty-label",
            tool: "claude",
            provider: "anthropic",
            state: "stalled",
            activityState: "stalled",
            idle: false,
            ageMs: 60_000,
            ageHuman: "1m",
            repo: "headrace",
            accountLabel: "Claude Max",
            lastActivityAt: iso(NOW - 60_000),
            stopReason: "rate_limit_burst",
            handoffTarget: {
              accountId: badAccountId,
              accountLabel: "\u001b[31m\u001b[0m",
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              reason: "Alternate pool",
            },
          },
        ],
        summary: {
          total: 1,
          active: 0,
          idle: 0,
          stalled: 1,
          byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
          repos: ["headrace"],
        },
      };

      const safe = projectSafeUnifiedSessionsReport(report, syntheticHome);
      const ht = safe.sessions[0]?.handoffTarget;
      expect(ht?.accountId).toBe("account");
      expect(ht?.accountLabel).toBe("account");
      const serialized = JSON.stringify(safe);
      expect(serialized).not.toContain("\u001b");
      expect(serialized).not.toContain("hr_secret12345678");
      expect(serialized).not.toContain("acct_secret99999");
      expect(serialized).not.toContain("550e8400-e29b-41d4-a716-446655440000");
      expect(serialized).not.toContain("alice@example.com");
      expect(serialized).not.toContain(syntheticUser);
    }

    // Safe accountId is preserved as sanitized fallback when accountLabel is ANSI-only.
    const safeIdReport: UnifiedSessionsReport = {
      schemaVersion: 1,
      capturedAt: iso(NOW),
      filter: { status: "all" },
      sessions: [
        {
          sessionId: "sess-ht-safe-id",
          tool: "claude",
          provider: "anthropic",
          state: "stalled",
          activityState: "stalled",
          idle: false,
          ageMs: 60_000,
          ageHuman: "1m",
          repo: "headrace",
          accountLabel: "Claude Max",
          lastActivityAt: iso(NOW - 60_000),
          stopReason: "rate_limit_burst",
          handoffTarget: {
            accountId: "claude-max-2",
            accountLabel: "\u001b[31m\u001b[0m",
            provider: "anthropic",
            modelId: "claude-opus-4-6",
            reason: "Alternate pool",
          },
        },
      ],
      summary: {
        total: 1,
        active: 0,
        idle: 0,
        stalled: 1,
        byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
        repos: ["headrace"],
      },
    };
    const safeFallback = projectSafeUnifiedSessionsReport(safeIdReport, syntheticHome);
    expect(safeFallback.sessions[0]?.handoffTarget?.accountId).toBe("claude-max-2");
    expect(safeFallback.sessions[0]?.handoffTarget?.accountLabel).toBe("claude-max-2");
  });

  it("rejects secrets, hex tokens, UUIDs, opaque IDs, emails, and OS username in sourcePlanGroup, handoffTarget.planGroup, and handoffTarget.poolId", () => {
    const syntheticUser = "jdoe_owner";
    const syntheticHome = `/Users/${syntheticUser}`;
    const hex64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const uuid = "550e8400-e29b-41d4-a716-446655440000";

    const hostileIdentifiers = [
      "hr_secret12345678",
      "anthropic:hr_secret12345678",
      "hrgw_secret12345678",
      "sk-ant-api03-1234567890",
      "ghp_1234567890abcdef1234",
      "gho_1234567890abcdef1234",
      "github_pat_1234567890abcdef",
      "glpat-1234567890abcdef",
      "AIzaSyDummyKey1234567890123",
      hex64,
      uuid,
      "acct_secret12345",
      "org_secret12345",
      "usr_secret12345",
      "user_secret12345",
      "alice@example.com",
      syntheticUser,
      `anthropic:${syntheticUser}`,
    ];

    for (const hostile of hostileIdentifiers) {
      const report: UnifiedSessionsReport = {
        schemaVersion: 1,
        capturedAt: iso(NOW),
        filter: { status: "all" },
        sessions: [
          {
            sessionId: "sess-pg-audit",
            tool: "claude",
            provider: "anthropic",
            state: "stalled",
            activityState: "stalled",
            idle: false,
            ageMs: 60_000,
            ageHuman: "1m",
            repo: "headrace",
            accountLabel: "Claude Max",
            lastActivityAt: iso(NOW - 60_000),
            stopReason: "rate_limit_burst",
            sourcePlanGroup: hostile,
            handoffTarget: {
              accountId: "claude-max-2",
              accountLabel: "Claude Max 2",
              provider: "anthropic",
              modelId: "claude-opus-4-6",
              planGroup: hostile,
              poolId: hostile,
              reason: "Alternate pool",
            },
          },
        ],
        summary: {
          total: 1,
          active: 0,
          idle: 0,
          stalled: 1,
          byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
          repos: ["headrace"],
        },
      };

      const safe = projectSafeUnifiedSessionsReport(report, syntheticHome);
      const s = safe.sessions[0];
      expect(
        s?.sourcePlanGroup,
        `expected sourcePlanGroup rejected for ${hostile}`,
      ).toBeUndefined();
      expect(
        s?.handoffTarget?.planGroup,
        `expected handoffTarget.planGroup rejected for ${hostile}`,
      ).toBeUndefined();
      expect(
        s?.handoffTarget?.poolId,
        `expected handoffTarget.poolId rejected for ${hostile}`,
      ).toBeUndefined();
      expect(JSON.stringify(safe)).not.toContain(hostile);
    }
  });

  it("validates/sanitizes enum fields so ANSI-injected tool/provider/state/activityState/stopReason/handoffTarget.provider never inject terminal escapes into formatSessionDetail", () => {
    const poisonedRecord = {
      sessionId: "sess-enum-ansi-1",
      tool: "\u001b[31mclaude\u001b[0m",
      provider: "\u009b32manthropic\u009b0m",
      state: "\u001b]0;evil-state\u0007stalled",
      activityState: "\u009d0;evil-act\u009crunning",
      idle: false,
      ageMs: 90_000,
      ageHuman: "1m",
      repo: "headrace",
      accountLabel: "Claude Max",
      lastActivityAt: iso(NOW - 90_000),
      stopReason: "\u001b[31mrate_limit_burst\u001b[0m",
      handoffTarget: {
        accountId: "claude-max-2",
        accountLabel: "Claude Max 2",
        provider: "\u001b[31manthropic\u001b[0m",
        modelId: "claude-opus-4-6",
        reason: "Alternate pool",
      },
    } as unknown as UnifiedSessionsReport["sessions"][number];

    const poisonedReport: UnifiedSessionsReport = {
      schemaVersion: 1,
      capturedAt: iso(NOW),
      filter: { status: "all" },
      sessions: [poisonedRecord],
      summary: {
        total: 1,
        active: 0,
        idle: 0,
        stalled: 1,
        byTool: { claude: 1, codex: 0, antigravity: 0, gemini: 0 },
        repos: ["headrace"],
      },
    };

    const safe = projectSafeUnifiedSessionsReport(poisonedReport);
    const s = safe.sessions[0];
    expect(s).toBeDefined();
    expect(s?.tool).toBe("claude");
    expect(s?.provider).toBe("custom");
    expect(s?.state).toBe("active");
    expect(s?.activityState).toBe("active");
    expect(s?.stopReason).toBeUndefined();
    expect(s?.handoffTarget?.provider).toBe("custom");

    const detail = formatSessionDetail(poisonedRecord);
    const table = formatSessionsTable(poisonedReport);
    for (const out of [JSON.stringify(safe), detail, table]) {
      expect(out).not.toContain("\u001b");
      expect(out).not.toContain("\u009b");
      expect(out).not.toContain("\u009d");
      expect(out).not.toContain("\u009c");
      expect(out).not.toContain("\u0007");
      expect(out).not.toContain("evil-state");
      expect(out).not.toContain("evil-act");
    }

    // Also verify stalled record with ANSI-injected stopReason renders safe canonical "stalled (unknown)".
    const stalledPoisonedStop = {
      ...poisonedRecord,
      tool: "codex",
      provider: "openai",
      state: "stalled",
      activityState: "stalled",
      stopReason: "\u001b[31mFAKE_REASON\u001b[0m",
    } as unknown as UnifiedSessionsReport["sessions"][number];
    const stalledDetail = formatSessionDetail(stalledPoisonedStop);
    expect(stalledDetail).toContain("State:           stalled (unknown)");
    expect(stalledDetail).not.toContain("\u001b");
    expect(stalledDetail).not.toContain("FAKE_REASON");
  });
});
