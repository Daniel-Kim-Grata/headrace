import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  HandoffSessionNotFoundError,
  HeadraceStore,
  HiveMemoryStore,
  computePlanGroupFailoverExclusions,
  discoverRecoverableStalledSessions,
  extractTranscriptDigest,
  planSessionHandoff,
  projectSafeRecoverableSession,
  projectSafeSessionHandoffPlan,
  scanAntigravityStalledSessions,
  stripCliWrapperTags,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, lines: unknown[], mtimeMs?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`;
  fs.writeFileSync(filePath, text, "utf8");
  if (mtimeMs !== undefined) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(overrides?: {
  claude1ConfigDir?: string;
  claude1SiblingConfigDir?: string;
  claude2ConfigDir?: string;
  codexConfigDir?: string;
  claude2Throttled?: boolean;
  emptyOllama?: boolean;
}): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      ...(overrides?.claude1ConfigDir ? { configDir: overrides.claude1ConfigDir } : {}),
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(12 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1-sibling",
      label: "Claude Max #1 (Worktree Dir)",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      ...(overrides?.claude1SiblingConfigDir
        ? { configDir: overrides.claude1SiblingConfigDir }
        : {}),
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(10 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(2 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max2",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      ...(overrides?.claude2ConfigDir ? { configDir: overrides.claude2ConfigDir } : {}),
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: overrides?.claude2Throttled ? "throttled_burst" : "healthy",
      ...(overrides?.claude2Throttled ? { cooldownUntil: iso(2 * HOUR_MS) } : {}),
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.88,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(16 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.82,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planName: "antigravity-ultra",
      planGroup: "antigravity:sub-agy1",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.72,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(3 * DAY_MS),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.92,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(14 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.88,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-codex1",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      ...(overrides?.codexConfigDir ? { configDir: overrides.codexConfigDir } : {}),
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(4 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "ollama-local",
      label: "Ollama (Local)",
      provider: "local",
      planName: "ollama-local",
      billingKind: "local_free",
      adapterKind: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      models: overrides?.emptyOllama ? [] : ["qwen2.5-coder:32b"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

describe("v1.2 Pillar 1 — Stalled Session Recovery & Handoff Engine (Core)", () => {
  it("scans Antigravity Brain transcripts, clears stalls after normal PLANNER_RESPONSE, avoids false positives, and enforces symlink + tail + 150-conv bounds", async () => {
    const tmpHome = makeTempDir("headrace-agy-scan-");
    const brainRoot = path.join(tmpHome, ".gemini", "antigravity", "brain");
    const outsideDir = makeTempDir("headrace-agy-outside-");

    // 1. Stalled on RESOURCE_EXHAUSTED / 429
    writeJsonl(
      path.join(brainRoot, "conv-stalled-429", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          type: "USER_INPUT",
          cwd: "/Users/alice/projects/payments-api",
          content: "Refactor retry backoff in src/retry.ts",
          created_at: iso(-20 * 60_000),
        },
        {
          type: "ERROR",
          status: 429,
          code: "RESOURCE_EXHAUSTED",
          message:
            "Rate limit exceeded for alice@example.com with sk-ant-api03-abcdefghijklmnop123456",
          resets_at: iso(2 * HOUR_MS),
          created_at: iso(-10 * 60_000),
        },
      ],
      NOW - 10 * 60_000,
    );

    // 2. Transient 429 CLEARED by a subsequent normal PLANNER_RESPONSE
    writeJsonl(
      path.join(brainRoot, "conv-recovered", ".system_generated", "logs", "transcript.jsonl"),
      [
        { type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED", created_at: iso(-30 * 60_000) },
        {
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          content: "Recovered cleanly and finished the edit.",
          created_at: iso(-5 * 60_000),
        },
      ],
      NOW - 5 * 60_000,
    );

    // 3. Stalled on weekly limit
    writeJsonl(
      path.join(brainRoot, "conv-stalled-weekly", "transcript.jsonl"),
      [
        {
          type: "ERROR",
          message: "You have reached your weekly limit for this plan",
          created_at: iso(-15 * 60_000),
        },
      ],
      NOW - 15 * 60_000,
    );

    // 4. Stalled on auth_expired
    writeJsonl(
      path.join(brainRoot, "conv-stalled-auth", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          type: "ERROR",
          status: 401,
          code: "UNAUTHENTICATED",
          message: "Session expired, please log in again",
          created_at: iso(-12 * 60_000),
        },
      ],
      NOW - 12 * 60_000,
    );

    // 5. Normal conversation whose user prompt mentions "429" — must NOT false-positive
    writeJsonl(
      path.join(brainRoot, "conv-429-false-pos", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          type: "USER_INPUT",
          content:
            "Please add unit tests for HTTP 429 handling on UUID 550e8400-e29b-41d4-a716-446655440429",
          created_at: iso(-8 * 60_000),
        },
        {
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          content: "Added 429 retry tests.",
          created_at: iso(-7 * 60_000),
        },
      ],
      NOW - 7 * 60_000,
    );

    // 6. Symlinked transcript pointing outside root — MUST be ignored
    const outsideTranscript = path.join(outsideDir, "secret.jsonl");
    writeJsonl(
      outsideTranscript,
      [{ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" }],
      NOW,
    );
    const symlinkConvLogs = path.join(brainRoot, "conv-symlink-file", ".system_generated", "logs");
    fs.mkdirSync(symlinkConvLogs, { recursive: true });
    fs.symlinkSync(outsideTranscript, path.join(symlinkConvLogs, "transcript.jsonl"));

    // 7. Symlinked conversation directory — MUST be ignored
    const outsideConvDir = path.join(outsideDir, "evil-conv");
    writeJsonl(
      path.join(outsideConvDir, ".system_generated", "logs", "transcript.jsonl"),
      [{ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" }],
      NOW,
    );
    fs.symlinkSync(outsideConvDir, path.join(brainRoot, "conv-symlink-dir"));

    // 8. Large (> 300 KiB) transcript with an early 429 outside the 256 KiB tail followed by normal responses
    const largePath = path.join(
      brainRoot,
      "conv-large-tail",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const fillerLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-high",
      content: "x".repeat(4_000),
      created_at: iso(-2 * 60_000),
    });
    writeJsonl(
      largePath,
      [
        { type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED", created_at: iso(-60 * 60_000) },
        ...Array.from({ length: 80 }, () => fillerLine),
      ],
      NOW - 2 * 60_000,
    );

    const found = await scanAntigravityStalledSessions({ homeDir: tmpHome, nowMs: NOW });
    const ids = found.map((s) => s.sessionId);

    expect(ids).toEqual(["conv-stalled-429", "conv-stalled-auth", "conv-stalled-weekly"]);
    expect(found[0]?.stopReason).toBe("rate_limit_burst");
    expect(found[0]?.resetsAt).toBe(iso(2 * HOUR_MS));
    expect(found[1]?.stopReason).toBe("auth_expired");
    expect(found[2]?.stopReason).toBe("rate_limit_weekly");
    expect(ids).not.toContain("conv-recovered");
    expect(ids).not.toContain("conv-429-false-pos");
    expect(ids).not.toContain("conv-symlink-file");
    expect(ids).not.toContain("conv-symlink-dir");
    expect(ids).not.toContain("conv-large-tail");
  });

  it("caps Antigravity Brain scanning at 150 most recent conversations", async () => {
    const brainRoot = makeTempDir("headrace-agy-cap-");
    for (let i = 0; i < 160; i += 1) {
      const mtime = NOW - (160 - i) * 1_000;
      writeJsonl(
        path.join(brainRoot, `conv-${String(i).padStart(3, "0")}`, "transcript.jsonl"),
        [
          {
            type: "ERROR",
            status: 429,
            code: "RESOURCE_EXHAUSTED",
            created_at: new Date(mtime).toISOString(),
          },
        ],
        mtime,
      );
    }

    const found = await scanAntigravityStalledSessions({ brainRoots: [brainRoot], nowMs: NOW });
    expect(found).toHaveLength(150);
    // Newest conv-159 is included, oldest conv-000 is outside the 150-conv cap
    expect(found[0]?.sessionId).toBe("conv-159");
    expect(found.some((s) => s.sessionId === "conv-000")).toBe(false);
  });

  it("computes planGroup failover exclusions isolating siblings in same planGroup while preserving distinct planGroups & cross-provider pools", () => {
    const pool = makePool();
    const claude1 = pool.find((a) => a.id === "claude-max-1");

    const grouped = computePlanGroupFailoverExclusions(claude1, pool, "rate_limit_burst");
    expect(grouped.excludedPlanGroup).toBe("anthropic:sub-max1");
    expect(grouped.excludeAccountIds).toEqual(["claude-max-1", "claude-max-1-sibling"]);
    // Distinct planGroup Claude Max #2, Antigravity 3p, Codex, and Ollama MUST remain eligible!
    expect(grouped.excludeAccountIds).not.toContain("claude-max-2");
    expect(grouped.excludeAccountIds).not.toContain("antigravity-host");
    expect(grouped.excludeAccountIds).not.toContain("codex-pro-1");
    expect(grouped.excludeAccountIds).not.toContain("ollama-local");

    // Ungrouped subscription on rate_limit_weekly excludes ungrouped siblings on same provider
    // via resolvePlanLimitScopeKey while keeping explicitly grouped accounts eligible.
    const baseClaude1 = pool[0];
    const baseClaude2 = pool[2];
    const baseAgy = pool[3];
    if (!baseClaude1 || !baseClaude2 || !baseAgy) throw new Error("Expected fixture accounts");
    const ungroupedA: AccountRecord = {
      ...baseClaude1,
      id: "claude-ungrouped-a",
      planGroup: undefined,
    };
    const ungroupedB: AccountRecord = {
      ...baseClaude1,
      id: "claude-ungrouped-b",
      planGroup: undefined,
    };
    const groupedOther: AccountRecord = {
      ...baseClaude2,
      id: "claude-max-2",
      planGroup: "anthropic:sub-max2",
    };
    const mixedPool = [ungroupedA, ungroupedB, groupedOther, baseAgy];

    const rateLimited = computePlanGroupFailoverExclusions(
      ungroupedA,
      mixedPool,
      "rate_limit_weekly",
    );
    expect(rateLimited.excludedPlanGroup).toBeUndefined();
    expect(rateLimited.excludeAccountIds).toEqual(["claude-ungrouped-a", "claude-ungrouped-b"]);
    expect(rateLimited.excludeAccountIds).not.toContain("claude-max-2");
    expect(rateLimited.excludeAccountIds).not.toContain("antigravity-host");

    // Ungrouped auth_expired excludes only the stalled account itself.
    const authExpired = computePlanGroupFailoverExclusions(ungroupedA, mixedPool, "auth_expired");
    expect(authExpired.excludeAccountIds).toEqual(["claude-ungrouped-a"]);
  });

  it("discovers Claude, Codex, and Antigravity stalled sessions and routes Claude Max #1 failover cleanly to Claude Max #2 or Antigravity 3p", async () => {
    const tmpHome = makeTempDir("headrace-handoff-home-");
    const claude1Dir = path.join(tmpHome, ".claude");
    const claude1SibDir = path.join(tmpHome, ".claude-worktree");
    const claude2Dir = path.join(tmpHome, ".claude-account2");
    const codexDir = path.join(tmpHome, ".codex");
    const agyBrain = path.join(tmpHome, ".gemini", "antigravity", "brain");

    // Claude Max #1 stalled session with secrets, email, UUID, and absolute path
    writeJsonl(
      path.join(claude1Dir, "projects", "demo-app", "sess-claude-1.jsonl"),
      [
        {
          type: "user",
          cwd: path.join(tmpHome, "repos", "demo-app"),
          message: {
            role: "user",
            content:
              "Fix OAuth refresh in /Users/daniel/secret-repo/src/auth.ts for alice@example.com using token sk-ant-api03-1234567890abcdef1234567890abcdef and id 550e8400-e29b-41d4-a716-446655440000",
          },
        },
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: "Inspected src/auth.ts and prepared token refresh patch.",
          },
        },
        {
          type: "error",
          status: 429,
          error: {
            type: "rate_limit_error",
            message:
              "You hit your 5-hour usage limit (Bearer ghp_1234567890abcdefghijklmnopqrstuvwx)",
          },
          resets_at: iso(3 * HOUR_MS),
        },
      ],
      NOW - 2 * 60_000,
    );

    // Codex stalled session (older)
    writeJsonl(
      path.join(codexDir, "sessions", "2026", "sess-codex-1.jsonl"),
      [
        {
          type: "user",
          cwd: path.join(tmpHome, "repos", "codex-app"),
          content: "Add integration test in tests/billing.test.ts",
        },
        {
          type: "error",
          status: 429,
          error: { message: "usage_limit_reached: weekly limit hit" },
        },
      ],
      NOW - 10 * 60_000,
    );

    // Antigravity Brain stalled session (oldest)
    writeJsonl(
      path.join(agyBrain, "sess-agy-1", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          type: "USER_INPUT",
          cwd: path.join(tmpHome, "repos", "agy-app"),
          content: "Build SVG chart helper in packages/gateway/src/chart.ts for bob@corp.io",
          created_at: iso(-25 * 60_000),
        },
        {
          type: "ERROR",
          status: 429,
          code: "RESOURCE_EXHAUSTED",
          message: "Quota exceeded for user_9876543210abcdef",
          created_at: iso(-20 * 60_000),
        },
      ],
      NOW - 20 * 60_000,
    );

    const pool = makePool({
      claude1ConfigDir: claude1Dir,
      claude1SiblingConfigDir: claude1SibDir,
      claude2ConfigDir: claude2Dir,
      codexConfigDir: codexDir,
    });

    const scanRoots: Array<{ tool: "claude" | "codex"; dir: string }> = [
      { tool: "claude", dir: path.join(claude1Dir, "projects") },
      { tool: "codex", dir: path.join(codexDir, "sessions") },
    ];

    const discovered = await discoverRecoverableStalledSessions({
      pool,
      homeDir: tmpHome,
      scanRoots,
      antigravityBrainRoots: [agyBrain],
      nowMs: NOW,
    });

    expect(discovered.stalledSessions.map((s) => s.sessionId)).toEqual([
      "sess-claude-1",
      "sess-codex-1",
      "sess-agy-1",
    ]);

    // Claude Max #1 session MUST exclude claude-max-1 AND claude-max-1-sibling!
    const claudeStalled = discovered.stalledSessions[0];
    expect(claudeStalled).toBeDefined();
    expect(claudeStalled?.sourceAccountId).toBe("claude-max-1");
    expect(claudeStalled?.sourcePlanGroup).toBe("anthropic:sub-max1");
    expect(claudeStalled?.recommendedAccountId).not.toBe("claude-max-1");
    expect(claudeStalled?.recommendedAccountId).not.toBe("claude-max-1-sibling");
    expect(["claude-max-2", "antigravity-host"]).toContain(claudeStalled?.recommendedAccountId);

    // Plan with explicit sessionId + Hive Blackboard recording
    const storeHome = makeTempDir("headrace-store-");
    const store = new HeadraceStore(storeHome);
    store.initDirs();
    const hiveStore = new HiveMemoryStore(store);

    const plan = await planSessionHandoff({
      pool,
      homeDir: tmpHome,
      scanRoots,
      antigravityBrainRoots: [agyBrain],
      sessionId: "sess-claude-1",
      tokenBudget: 1_200,
      hiveStore,
      recordOnBlackboard: true,
      nowMs: NOW,
    });

    expect(plan.schemaVersion).toBe(1);
    expect(plan.session.sessionId).toBe("sess-claude-1");
    expect("cwd" in plan.session).toBe(false);
    expect(plan.routing.excludedPlanGroup).toBe("anthropic:sub-max1");
    expect(plan.routing.excludedAccountIds).toEqual(["claude-max-1", "claude-max-1-sibling"]);
    expect(plan.routing.selectedAccountId).not.toBe("claude-max-1");
    expect(plan.routing.selectedAccountId).not.toBe("claude-max-1-sibling");
    expect(plan.capsule.estimatedTokens).toBeLessThanOrEqual(1_200);
    expect(plan.continuation.cliRunCommand).toContain("headrace handoff 'sess-claude-1' --run");
    expect(plan.continuation.wrapCommand).toBe("headrace wrap claude");

    // Verify ZERO secret / PII / UUID / raw host path leaks anywhere in serialized plan!
    const serialized = JSON.stringify(plan);
    expect(serialized).not.toContain("sk-ant-api03");
    expect(serialized).not.toContain("ghp_1234567890");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(serialized).not.toContain("/Users/daniel/secret-repo");
    expect(serialized).not.toContain(tmpHome);

    // Blackboard recorded the handoff_note
    const ws = hiveStore.loadWorkspace(plan.session.workspaceId);
    expect(ws.records.some((r) => r.kind === "handoff_note")).toBe(true);

    // When Claude Max #2 is ALSO throttled, Claude Max #1 fails over cleanly to Antigravity 3p!
    const poolWithClaude2Throttled = makePool({
      claude1ConfigDir: claude1Dir,
      claude1SiblingConfigDir: claude1SibDir,
      claude2ConfigDir: claude2Dir,
      codexConfigDir: codexDir,
      claude2Throttled: true,
    });
    const agyFailoverPlan = await planSessionHandoff({
      pool: poolWithClaude2Throttled,
      homeDir: tmpHome,
      scanRoots,
      antigravityBrainRoots: [agyBrain],
      sessionId: "sess-claude-1",
      nowMs: NOW,
    });
    expect(agyFailoverPlan.routing.selectedAccountId).toBe("antigravity-host");
    expect(agyFailoverPlan.routing.selectedPoolId).toBe("3p");

    // Antigravity Brain session handoff produces redacted Antigravity capsule & fails over off antigravity-host
    const agyPlan = await planSessionHandoff({
      pool,
      homeDir: tmpHome,
      scanRoots,
      antigravityBrainRoots: [agyBrain],
      sessionId: "sess-agy-1",
      nowMs: NOW,
    });
    expect(agyPlan.session.tool).toBe("antigravity");
    expect(agyPlan.capsule.fromTool).toBe("antigravity");
    expect(agyPlan.routing.excludedAccountIds).toContain("antigravity-host");
    expect(agyPlan.routing.selectedAccountId).not.toBe("antigravity-host");
    const agyJson = JSON.stringify(agyPlan);
    expect(agyJson).not.toContain("bob@corp.io");
    expect(agyJson).not.toContain("user_9876543210abcdef");
    expect(agyJson).not.toContain(tmpHome);

    // Auto-pick newest stalled session when sessionId is omitted
    const latestPlan = await planSessionHandoff({
      pool,
      homeDir: tmpHome,
      scanRoots,
      antigravityBrainRoots: [agyBrain],
      nowMs: NOW,
    });
    expect(latestPlan.session.sessionId).toBe("sess-claude-1");
  });

  it("preserves non-empty Ollama as failover fallback while ignoring empty Ollama, and throws HandoffSessionNotFoundError when missing", async () => {
    const tmpHome = makeTempDir("headrace-ollama-fb-");
    const claudeDir = path.join(tmpHome, ".claude");
    writeJsonl(
      path.join(claudeDir, "projects", "p", "sess-only-ollama.jsonl"),
      [
        { type: "user", content: "Run tests in src/app.ts" },
        { type: "error", status: 429, error: { message: "rate_limit_error" } },
      ],
      NOW - 1_000,
    );

    // Only Claude Max #1 (stalled source) + non-empty Ollama in pool -> fails over to Ollama!
    const allPool = makePool({ claude1ConfigDir: claudeDir });
    const claudeAcc = allPool[0];
    const ollamaAcc = allPool[5];
    if (!claudeAcc || !ollamaAcc) throw new Error("Expected claude and ollama fixture accounts");
    const onlyClaudeAndOllama = [claudeAcc, ollamaAcc];
    const planWithOllama = await planSessionHandoff({
      pool: onlyClaudeAndOllama,
      homeDir: tmpHome,
      scanRoots: [{ tool: "claude", dir: path.join(claudeDir, "projects") }],
      antigravityBrainRoots: [],
      nowMs: NOW,
    });
    expect(planWithOllama.routing.selectedAccountId).toBe("ollama-local");
    expect(planWithOllama.routing.selectedModelId).toBe("qwen2.5-coder:32b");

    // Empty Ollama (models: []) is never selected
    const emptyOllamaPool = [claudeAcc, { ...ollamaAcc, models: [] }];
    const planNoTarget = await planSessionHandoff({
      pool: emptyOllamaPool,
      homeDir: tmpHome,
      scanRoots: [{ tool: "claude", dir: path.join(claudeDir, "projects") }],
      antigravityBrainRoots: [],
      nowMs: NOW,
    });
    expect(planNoTarget.routing.selectedAccountId).toBeUndefined();

    // Missing explicit sessionId throws HandoffSessionNotFoundError
    await expect(
      planSessionHandoff({
        pool: onlyClaudeAndOllama,
        homeDir: tmpHome,
        scanRoots: [{ tool: "claude", dir: path.join(claudeDir, "projects") }],
        antigravityBrainRoots: [],
        sessionId: "does-not-exist",
        nowMs: NOW,
      }),
    ).rejects.toBeInstanceOf(HandoffSessionNotFoundError);

    // Missing any stalled sessions throws HandoffSessionNotFoundError
    await expect(
      planSessionHandoff({
        pool: onlyClaudeAndOllama,
        homeDir: tmpHome,
        scanRoots: [],
        antigravityBrainRoots: [],
        nowMs: NOW,
      }),
    ).rejects.toBeInstanceOf(HandoffSessionNotFoundError);

    // Explicit projection helpers strip cwd and rewrite temp/home paths + PII
    const rawProjected = projectSafeRecoverableSession(
      {
        sessionId: "sess-x",
        tool: "claude",
        provider: "anthropic",
        stopReason: "rate_limit_burst",
        lastActivityAt: iso(0),
        detail: `Failed in /tmp/leak-dir/file.ts for user@domain.com (${tmpHome}/sub)`,
        workspaceId: "ws-1",
        cwd: `${tmpHome}/secret-workspace`,
      },
      tmpHome,
    );
    expect("cwd" in rawProjected).toBe(false);
    expect(rawProjected.workspaceDisplayPath).toBe("~/secret-workspace");
    expect(rawProjected.detail).not.toContain("user@domain.com");
    expect(rawProjected.detail).not.toContain("/tmp/leak-dir");
    expect(rawProjected.detail).not.toContain(tmpHome);

    const safePlan = projectSafeSessionHandoffPlan(planWithOllama, tmpHome);
    expect("cwd" in safePlan.session).toBe(false);
  });

  it("ignores explicit null error fields on normal PLANNER_RESPONSE lines and rejects symlinks escaping brainRoot into homeDir", async () => {
    const tmpHome = makeTempDir("headrace-agy-null-err-");
    const brainRoot = path.join(tmpHome, ".gemini", "antigravity", "brain");

    // 1. Transcript with `"error": null` on a normal PLANNER_RESPONSE followed by a real 429 error.
    writeJsonl(
      path.join(brainRoot, "conv-null-error", ".system_generated", "logs", "transcript.jsonl"),
      [
        {
          type: "USER_INPUT",
          cwd: path.join(tmpHome, "repo"),
          content: "Fix parser edge case in src/parser.ts",
          created_at: iso(-15 * 60_000),
        },
        {
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          content: "Checked src/parser.ts and found the issue.",
          error: null,
          created_at: iso(-10 * 60_000),
        },
        {
          type: "ERROR",
          status: 429,
          code: "RESOURCE_EXHAUSTED",
          message: "Quota exhausted on 3p pool",
          created_at: iso(-5 * 60_000),
        },
      ],
      NOW - 5 * 60_000,
    );

    // 2. Symlink inside default brainRoot pointing to another file inside tmpHome (outside brainRoot).
    const homeSibling = path.join(tmpHome, "other-data", "secret.jsonl");
    writeJsonl(homeSibling, [{ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" }], NOW);
    const symLogsDir = path.join(brainRoot, "conv-in-home-symlink", ".system_generated", "logs");
    fs.mkdirSync(symLogsDir, { recursive: true });
    fs.symlinkSync(homeSibling, path.join(symLogsDir, "transcript.jsonl"));

    // 3. Symlinked convDir inside default brainRoot pointing to a dir inside tmpHome.
    const homeSiblingConv = path.join(tmpHome, "other-data", "conv-dir");
    writeJsonl(
      path.join(homeSiblingConv, "transcript.jsonl"),
      [{ type: "ERROR", status: 429, code: "RESOURCE_EXHAUSTED" }],
      NOW,
    );
    fs.symlinkSync(homeSiblingConv, path.join(brainRoot, "conv-in-home-dir-symlink"));

    const found = await scanAntigravityStalledSessions({ homeDir: tmpHome, nowMs: NOW });
    expect(found.map((s) => s.sessionId)).toEqual(["conv-null-error"]);

    const pool = makePool();
    const plan = await planSessionHandoff({
      pool,
      homeDir: tmpHome,
      scanRoots: [],
      sessionId: "conv-null-error",
      nowMs: NOW,
    });

    expect(plan.capsule.recentErrors).toEqual(["Quota exhausted on 3p pool"]);
    expect(plan.capsule.recentErrors).not.toContain("Session ended normally.");
  });

  it("strips <system-reminder> and CLI wrapper XML tags before extracting Claude session goals, skipping empty wrapper turns", async () => {
    // Direct unit checks on pure sanitizer helper
    expect(stripCliWrapperTags("<system-reminder>\nContext block\n</system-reminder>")).toBe("");
    expect(
      stripCliWrapperTags(
        "<command-name>/clear</command-name><command-message>clear</command-message><command-args></command-args><local-command-stdout>Cleared</local-command-stdout>",
      ),
    ).toBe("");
    expect(
      stripCliWrapperTags(
        "<system-reminder>\nUnclosed giant reminder truncated before closing tag...",
      ),
    ).toBe("");
    expect(
      stripCliWrapperTags(
        "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-29\n</ADDITIONAL_METADATA>\n\n<system-reminder>Remember workspace rules</system-reminder>\nFix OAuth token refresh race in src/auth.ts",
      ),
    ).toBe("Fix OAuth token refresh race in src/auth.ts");
    // Mid-sentence literal mention of `<system-reminder>` without closing tag is preserved
    expect(stripCliWrapperTags("Strip <system-reminder> tags from Claude transcripts")).toBe(
      "Strip <system-reminder> tags from Claude transcripts",
    );

    // Realistic Claude Code JSONL transcript with wrapper-only turns, unclosed leading reminder,
    // prepended reminder before the real prompt, tool_result user block, and trailing follow-up.
    const claudeTail = [
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>",
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<local-command-stdout>Conversation cleared.</local-command-stdout>",
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<system-reminder>\nAs you answer the user's questions, check git status...",
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nThe following files were modified externally.\n</system-reminder>",
            },
            {
              type: "text",
              text: "<ADDITIONAL_METADATA>ts=2026-12-29</ADDITIONAL_METADATA>\nImplement Stripe idempotency keys in src/billing.ts",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_01",
              content: "1->export function charge() {}",
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content:
            "<system-reminder>\nTrailing reminder block\n</system-reminder>\nLooks great, run vitest",
        },
      }),
      JSON.stringify({
        type: "error",
        status: 429,
        error: { type: "rate_limit_error", message: "You hit your 5-hour usage limit" },
      }),
    ].join("\n");

    const digest = extractTranscriptDigest("claude", "sess-wrapper-tags", claudeTail, NOW);
    expect(digest.goal).toBe("Implement Stripe idempotency keys in src/billing.ts");
    expect(digest.goal).not.toContain("<system-reminder>");
    expect(digest.goal).not.toContain("<command-");
    expect(digest.goal).not.toContain("<ADDITIONAL_METADATA>");

    // End-to-end planSessionHandoff on a Claude transcript with prepended <system-reminder>
    const tmpHome = makeTempDir("headrace-claude-goal-strip-");
    const claudeDir = path.join(tmpHome, ".claude");
    writeJsonl(
      path.join(claudeDir, "projects", "demo", "sess-claude-reminder.jsonl"),
      [
        {
          type: "user",
          cwd: path.join(tmpHome, "repo"),
          message: {
            role: "user",
            content:
              "<system-reminder>\nOpened file src/index.ts\n</system-reminder>\n\nDebug memory leak in packages/core/src/store.ts",
          },
        },
        {
          type: "error",
          status: 429,
          error: { type: "rate_limit_error", message: "5-hour usage limit reached" },
        },
      ],
      NOW - 60_000,
    );

    const pool = makePool({ claude1ConfigDir: claudeDir });
    const plan = await planSessionHandoff({
      pool,
      homeDir: tmpHome,
      scanRoots: [{ tool: "claude", dir: path.join(claudeDir, "projects") }],
      antigravityBrainRoots: [],
      sessionId: "sess-claude-reminder",
      nowMs: NOW,
    });
    expect(plan.capsule.goal).toBe("Debug memory leak in packages/core/src/store.ts");
    expect(plan.capsule.resumePrompt).toContain(
      "- **Goal:** Debug memory leak in packages/core/src/store.ts",
    );
    expect(plan.capsule.resumePrompt).not.toContain("<system-reminder>");
  });

  it("handles nested wrapper tags, strict closing tags, Unicode U+0130 alignment, truncated large blocks, and adversarial 64 KiB unclosed tags in linear O(N) time", () => {
    // 1. Nested same-name wrapper tags strip cleanly to the outermost close
    const nested = [
      "<system-reminder>",
      "Outer context quoting <system-reminder>inner snippet</system-reminder>",
      "Do NOT make this outer reminder tail the goal!",
      "</system-reminder>",
      "Refactor Stripe webhook retries in src/billing.ts",
    ].join("\n");
    expect(stripCliWrapperTags(nested)).toBe("Refactor Stripe webhook retries in src/billing.ts");

    // 2. Strict closing-tag validation does not swallow user goals containing '>'
    expect(
      stripCliWrapperTags("<command-name>foo</command-name fix the billing bug where amount > 0"),
    ).toBe("<command-name>foo</command-name fix the billing bug where amount > 0");
    expect(
      stripCliWrapperTags(
        "<system-reminder>Mentioning </system-reminder when count > 0 stays inside</system-reminder>\nKeep billing invariant",
      ),
    ).toBe("Keep billing invariant");

    // 3. Unicode U+0130 ('İ') does not shift UTF-16 slice indices
    expect(
      stripCliWrapperTags(
        "Fix İstanbul checkout bug\n<system-reminder>\nIgnore\n</system-reminder>",
      ),
    ).toBe("Fix İstanbul checkout bug");
    expect(
      stripCliWrapperTags(
        "<system-reminder>İstanbul İstanbul İstanbul</system-reminder>Fix Stripe billing bug",
      ),
    ).toBe("Fix Stripe billing bug");

    // 4. Oversized >64 KiB non-system-reminder wrapper block strips cleanly to EOF when truncated
    const hugeStdout = `<local-command-stdout>${"x".repeat(70_000)}</local-command-stdout>`;
    expect(stripCliWrapperTags(hugeStdout)).toBe("");

    // 5. Adversarial O(N) timing bound on 64 KiB repeated unclosed tags & malformed closers
    const adv1 = `${"<command-args>".repeat(2200)}${"</command-args ".repeat(2200)}`;
    const adv2 = `x ${"<system-reminder>".repeat(1800)}${"</system-reminder ".repeat(1800)}`;
    const adv3 = `${"<command-name>".repeat(2000)}<command-args ${"a".repeat(35_000)}>`;
    const t0 = performance.now();
    stripCliWrapperTags(adv1);
    stripCliWrapperTags(adv2);
    stripCliWrapperTags(adv3);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
  });
});
