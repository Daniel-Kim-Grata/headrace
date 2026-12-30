import os from "node:os";
import {
  type AccountRecord,
  BUILTIN_ROUTING_PROFILES,
  BatchValidationError,
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_ITEM_TIMEOUT_SEC,
  type GuardrailsConfig,
  MAX_BATCH_BYTES,
  MAX_BATCH_CONCURRENCY,
  MAX_BATCH_ITEMS,
  MAX_BATCH_PROMPT_CHARS,
  MAX_BATCH_SYSTEM_PROMPT_CHARS,
  MAX_ITEM_TIMEOUT_SEC,
  QuotaReservationBook,
  type RoutingProfile,
  assertSafeBatchItemId,
  formatBatchPlanTable,
  formatBatchResultJsonlLine,
  maskBatchKeyForError,
  parseBatchInputContent,
  parseBatchInputDocument,
  planBatchExecution,
  projectSafeBatchItemResult,
  projectSafeBatchPlan,
  projectSafeBatchSummary,
  resolveBatchItemRoutingRequest,
  resolveHeadroomConcurrency,
  scrubBatchText,
  validateBatchRequest,
} from "@headrace/core";
import { describe, expect, it } from "vitest";

const NOW_MS = Date.parse("2026-12-30T12:00:00.000Z");

function makeSyntheticToken(prefix: string, parts: string[], sep = ""): string {
  return `${prefix}${parts.join(sep)}`;
}

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const resetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString();
  return {
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Pro",
    billingKind: overrides.billingKind ?? "subscription",
    models: overrides.models ?? ["claude-sonnet-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 2,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? true,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private", "regulated"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.98,
    quota: overrides.quota ?? {
      capturedAt: new Date(NOW_MS).toISOString(),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.8,
          windowDurationMs: 5 * 3_600_000,
          resetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.75,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

describe("v2.0.0 core batch runner (packages/core/src/batch.ts)", () => {
  it("exports exact documented constants", () => {
    expect(MAX_BATCH_ITEMS).toBe(100);
    expect(MAX_BATCH_PROMPT_CHARS).toBe(16_000);
    expect(MAX_BATCH_SYSTEM_PROMPT_CHARS).toBe(4_000);
    expect(MAX_BATCH_CONCURRENCY).toBe(16);
    expect(DEFAULT_BATCH_CONCURRENCY).toBe(4);
    expect(DEFAULT_ITEM_TIMEOUT_SEC).toBe(120);
    expect(MAX_ITEM_TIMEOUT_SEC).toBe(600);
    expect(MAX_BATCH_BYTES).toBe(512 * 1024);
  });

  it("scrubBatchText strips 7-bit/8-bit C1 ANSI, host paths, OS usernames, emails, UUIDs, unanchored secrets, and 32+ hex", () => {
    const fakeHome = "/Users/alexsample";
    const esc = String.fromCharCode(0x1b);
    const csi8 = String.fromCharCode(0x9b);
    const osc8 = String.fromCharCode(0x9d);
    const st8 = String.fromCharCode(0x9c);
    const dcs8 = String.fromCharCode(0x90);

    const hrgwTok = makeSyntheticToken("foo_hrgw_", ["abc123", "xyz789"]);
    const ghPat = makeSyntheticToken("pref_github_pat_", ["11AAAA", "BBBB22"]);
    const glPat = makeSyntheticToken("wrapglpat-", ["tokenA", "tokenB"]);
    const googleKey = makeSyntheticToken("kAIza", ["SyTest", "123456"]);
    const awsKey = makeSyntheticToken("idAKIA", ["IOSFODNN", "7EXAMPLE"]);
    const slackTok = makeSyntheticToken("s_xoxb-", ["12345", "67890"], "-");
    const oauthTok = makeSyntheticToken("t_ya29.", ["a0AfH6SM", "xyz123"]);
    const xaiTok = makeSyntheticToken("p_xai-", ["alpha123", "beta456"]);
    const gskTok = makeSyntheticToken("p_gsk_", ["alpha123", "beta456"]);
    const jwtTok = makeSyntheticToken("j_eyJ", ["hbGciOi", "JIUzI1"], "");
    const skTok = makeSyntheticToken("sk-", ["proj", "abc12345"], "-");
    const hrTok = makeSyntheticToken("hr_", ["local", "token99"], "_");
    const opaqueId = makeSyntheticToken("acct_", ["998877", "xyz"]);
    const hex32 = ["deadbeef", "01234567", "89abcdef", "fedcba98"].join("");
    const uuid = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");

    const raw = [
      `${esc}[31mRED${esc}[0m`,
      `${esc}]0;title${String.fromCharCode(0x07)}`,
      `${csi8}32mC1${st8}`,
      `${osc8}2;bad${st8}`,
      `${dcs8}dcs-payload${st8}`,
      "file:///Users/alexsample/secret.txt",
      "/Users/alexsample/project/file.ts",
      "/home/bobdev/work",
      "/private/var/folders/ab/cd/T/foo.json",
      "C:\\Users\\charlie\\keys.txt",
      "bare user alexsample mentioned",
      "contact ops@example.org",
      `uuid=${uuid}`,
      `hex=prefix${hex32}suffix`,
      hrgwTok,
      ghPat,
      glPat,
      googleKey,
      awsKey,
      slackTok,
      oauthTok,
      xaiTok,
      gskTok,
      jwtTok,
      skTok,
      hrTok,
      opaqueId,
    ].join(" ");

    const scrubbed = scrubBatchText(raw, fakeHome);
    expect(scrubbed).not.toContain(esc);
    expect(scrubbed).not.toContain(csi8);
    expect(scrubbed).not.toContain(osc8);
    expect(scrubbed).not.toContain("dcs-payload");
    expect(scrubbed).not.toContain("alexsample");
    expect(scrubbed).not.toContain("bobdev");
    expect(scrubbed).not.toContain("charlie");
    expect(scrubbed).not.toContain("/var/folders");
    expect(scrubbed).not.toContain("ops@example.org");
    expect(scrubbed).not.toContain(uuid);
    expect(scrubbed).not.toContain(hex32);
    expect(scrubbed).not.toContain("hrgw_");
    expect(scrubbed).not.toContain("github_pat_");
    expect(scrubbed).not.toContain("glpat-");
    expect(scrubbed).not.toContain("AIza");
    expect(scrubbed).not.toContain("AKIA");
    expect(scrubbed).not.toContain("xoxb-");
    expect(scrubbed).not.toContain("ya29.");
    expect(scrubbed).not.toContain("xai-");
    expect(scrubbed).not.toContain("gsk_");
    expect(scrubbed).not.toContain("eyJ");
    expect(scrubbed).not.toContain("sk-proj");
    expect(scrubbed).not.toContain("hr_local");
    expect(scrubbed).not.toContain("acct_998877");
    expect(scrubbed).toContain("RED");
  });

  it("validates batch requests strictly, auto-assigns unique item IDs, and masks sensitive keys", () => {
    const req = validateBatchRequest({
      items: [{ id: "item-001", prompt: "First prompt" }, { prompt: "Second prompt" }],
      defaults: { preset: "drain_first", weight: "light" },
      maxConcurrency: 6,
      timeoutSec: 90,
    });
    expect(req.items[0]?.id).toBe("item-001");
    expect(req.items[1]?.id).toBe("item-002");
    expect(req.maxConcurrency).toBe(6);
    expect(req.trafficClass).toBe("background");
    expect(req.timeoutSec).toBe(90);

    // Rejects duplicate explicit IDs
    expect(() =>
      validateBatchRequest({
        items: [
          { id: "dup-1", prompt: "a" },
          { id: "dup-1", prompt: "b" },
        ],
      }),
    ).toThrow(BatchValidationError);

    // Rejects prototype, host-path, exec, and unknown keys with masked error messages
    const secretKey = makeSyntheticToken("hrgw_", ["secret", "key99"]);
    expect(() =>
      validateBatchRequest({
        items: [{ prompt: "a" }],
        [secretKey]: true,
      }),
    ).toThrow(/supplied/);
    expect(maskBatchKeyForError("api_key")).toBe("supplied");
    expect(maskBatchKeyForError(secretKey)).toBe("supplied");
    expect(maskBatchKeyForError("safeField")).toBe("'safeField'");

    expect(() =>
      validateBatchRequest(JSON.parse('{"items":[{"prompt":"a"}],"__proto__":{"x":1}}')),
    ).toThrow(BatchValidationError);
    expect(() => validateBatchRequest({ items: [{ prompt: "a", cwd: "/tmp" }] })).toThrow(
      BatchValidationError,
    );
    expect(() => validateBatchRequest({ items: [{ prompt: "a" }], command: "rm -rf /" })).toThrow(
      BatchValidationError,
    );

    // Rejects unsafe item IDs (UUID, 32-hex, secret prefix, OS username)
    const uuid = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
    const hex32 = ["01234567", "89abcdef", "01234567", "89abcdef"].join("");
    expect(() => assertSafeBatchItemId(uuid)).toThrow(BatchValidationError);
    expect(() => assertSafeBatchItemId(hex32)).toThrow(BatchValidationError);
    expect(() => assertSafeBatchItemId(makeSyntheticToken("sk-", ["abc123", "xyz"]))).toThrow(
      BatchValidationError,
    );
    expect(() => assertSafeBatchItemId("task-alexsample", "/Users/alexsample")).toThrow(
      BatchValidationError,
    );

    // Rejects out-of-range concurrency, timeout, trafficClass, and >100 items
    expect(() => validateBatchRequest({ items: [{ prompt: "a" }], maxConcurrency: 17 })).toThrow(
      BatchValidationError,
    );
    expect(() => validateBatchRequest({ items: [{ prompt: "a" }], timeoutSec: 601 })).toThrow(
      BatchValidationError,
    );
    expect(() =>
      validateBatchRequest({ items: [{ prompt: "a" }], trafficClass: "interactive" }),
    ).toThrow(BatchValidationError);
    expect(() =>
      validateBatchRequest({
        items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => ({ prompt: `p-${i}` })),
      }),
    ).toThrow(BatchValidationError);
  });

  it("parseBatchInputContent parses JSONL (objects + plain strings) and JSON arrays within MAX_BATCH_BYTES", () => {
    const jsonl = [
      '{"id":"alpha","prompt":"Analyze latency","weight":"light"}',
      "",
      "Plain string prompt on line 3",
      '{"prompt":"Third item"}',
    ].join("\n");
    const parsedJsonl = parseBatchInputContent(jsonl);
    expect(parsedJsonl).toHaveLength(3);
    expect(parsedJsonl[0]?.id).toBe("alpha");
    expect(parsedJsonl[1]?.id).toBe("item-001");
    expect(parsedJsonl[1]?.prompt).toBe("Plain string prompt on line 3");
    expect(parsedJsonl[2]?.id).toBe("item-002");

    const jsonArr = JSON.stringify([{ id: "one", prompt: "First" }, "Second plain"]);
    const parsedArr = parseBatchInputContent(jsonArr);
    expect(parsedArr).toHaveLength(2);
    expect(parsedArr[0]?.id).toBe("one");
    expect(parsedArr[1]?.prompt).toBe("Second plain");

    // Rejects > MAX_BATCH_BYTES
    const oversized = "a".repeat(MAX_BATCH_BYTES + 10);
    expect(() => parseBatchInputContent(oversized)).toThrow(BatchValidationError);
  });

  it("planBatchExecution respects headroom blocking and dynamic concurrency clamping", () => {
    const accounts = [makeAccount({ id: "acc-1", maxConcurrency: 8 })];
    const req = validateBatchRequest({
      items: [{ prompt: "one" }, { prompt: "two" }],
      maxConcurrency: 8,
    });

    const blocked = planBatchExecution({
      accounts,
      request: req,
      nowMs: NOW_MS,
      headroom: {
        admitted: false,
        reasons: ["memoryFreePercent 4.0% < min 10% at /Users/alexsample"],
      },
      homeDir: "/Users/alexsample",
    });
    expect(blocked.effectiveConcurrency).toBe(0);
    expect(blocked.headroomBlocked).toBe(true);
    expect(blocked.blockedHeadroomCount).toBe(2);
    expect(blocked.planItems.every((i) => i.status === "blocked_headroom")).toBe(true);
    expect(blocked.headroomReasons.join(" ")).not.toContain("alexsample");

    const clamped2 = resolveHeadroomConcurrency(8, {
      admitted: true,
      reasons: [],
      snapshot: { freeMemoryFraction: 0.2, loadPerCpu: 0.5 },
    });
    expect(clamped2.effectiveConcurrency).toBe(2);
    expect(clamped2.headroomThrottled).toBe(true);

    const clamped1 = resolveHeadroomConcurrency(8, {
      admitted: true,
      reasons: [],
      snapshot: { freeMemoryFraction: 0.12, loadPerCpu: 2.5 },
    });
    expect(clamped1.effectiveConcurrency).toBe(1);
    expect(clamped1.headroomThrottled).toBe(true);
  });

  it("planBatchExecution enforces guardrails reserve floors and budget caps for background traffic", () => {
    const lowQuotaAccount = makeAccount({
      id: "claude-low",
      provider: "anthropic",
      billingKind: "subscription",
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.15,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
        ],
      },
    });
    const guardrailsConfig: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 20,
      onBudgetExceeded: "block_non_free",
    };

    const req = validateBatchRequest({
      items: [{ prompt: "Background task" }],
      trafficClass: "background",
    });

    const plan = planBatchExecution({
      accounts: [lowQuotaAccount],
      request: req,
      nowMs: NOW_MS,
      guardrailsConfig,
      currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
    });
    expect(plan.guardrailBlocked).toBe(true);
    expect(plan.blockedGuardrailCount).toBe(1);
    expect(plan.planItems[0]?.status).toBe("blocked_guardrail");

    // Hard budget exceeded with downgrade_local routes to local_free account
    const localAcc = makeAccount({
      id: "ollama-local",
      provider: "local",
      billingKind: "local_free",
      models: ["qwen3-coder:30b"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "daily",
            remainingFraction: 1,
            windowDurationMs: 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 24 * 3_600_000).toISOString(),
          },
        ],
      },
    });
    const downgradePlan = planBatchExecution({
      accounts: [makeAccount({ id: "paid-1", billingKind: "api_payg" }), localAcc],
      request: validateBatchRequest({ items: [{ prompt: "Downgrade me" }] }),
      nowMs: NOW_MS,
      guardrailsConfig: {
        schemaVersion: 1,
        enabled: true,
        hardDailyUsd: 10,
        onBudgetExceeded: "downgrade_local",
      },
      currentSpend: { dailyUsd: 12, monthlyUsd: 12 },
    });
    expect(downgradePlan.plannedCount).toBe(1);
    expect(downgradePlan.planItems[0]?.accountId).toBe("ollama-local");
  });

  it("planBatchExecution tracks planGroup aggregate caps and dual-pool fractional quota budgets", () => {
    const sharedA = makeAccount({
      id: "claude-a",
      provider: "anthropic",
      planGroup: "anthropic:sub-shared",
      models: ["claude-sonnet-4-6"],
      maxConcurrency: 2,
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.2,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 2 * 3_600_000).toISOString(),
          },
        ],
      },
    });
    const sharedB = makeAccount({
      id: "claude-b",
      provider: "anthropic",
      planGroup: "anthropic:sub-shared",
      models: ["claude-sonnet-4-6"],
      maxConcurrency: 2,
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.2,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 2 * 3_600_000).toISOString(),
          },
        ],
      },
    });
    const indieC = makeAccount({
      id: "openai-c",
      provider: "openai",
      models: ["gpt-5.4"],
      maxConcurrency: 2,
    });

    const req = validateBatchRequest({
      items: [
        { id: "t1", prompt: "p1", weight: "medium" },
        { id: "t2", prompt: "p2", weight: "medium" },
        { id: "t3", prompt: "p3", weight: "medium" },
        { id: "t4", prompt: "p4", weight: "medium" },
      ],
      maxConcurrency: 4,
    });

    const plan = planBatchExecution({
      accounts: [sharedA, sharedB, indieC],
      request: req,
      nowMs: NOW_MS,
      quotaReservations: new QuotaReservationBook(),
    });
    expect(plan.plannedCount).toBe(4);
    const pgSummary = plan.planGroups.find((g) => g.planGroup === "anthropic:sub-shared");
    expect(pgSummary?.concurrencyCap).toBe(2);
    // Shared billing unit quota (0.20 remaining) cannot host more than 2 medium items (0.08 each)
    expect((pgSummary?.plannedItems ?? 0) <= 2).toBe(true);

    // Dual-pool account (Antigravity gemini + 3p pools) isolates pool budgets
    const dualPool = makeAccount({
      id: "agy-dual",
      provider: "antigravity",
      models: ["gemini-3.1-pro", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      quotaPools: {
        gemini: { models: ["gemini-3.1-pro"] },
        "3p": { models: ["claude-sonnet-4-6"] },
      },
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.12,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.9,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
        ],
      },
    });
    const dualPlan = planBatchExecution({
      accounts: [dualPool],
      request: validateBatchRequest({
        items: [
          { id: "g1", prompt: "gemini task 1", model: "gemini-3.1-pro", weight: "medium" },
          { id: "g2", prompt: "gemini task 2", model: "gemini-3.1-pro", weight: "medium" },
          { id: "c1", prompt: "3p task 1", model: "claude-sonnet-4-6", weight: "medium" },
        ],
      }),
      nowMs: NOW_MS,
    });
    expect(dualPlan.planItems[0]?.status).toBe("planned");
    expect(dualPlan.planItems[0]?.poolId).toBe("gemini");
    // Second gemini item exhausts gemini pool (0.12 - 0.08 = 0.04 < 0.08 medium need)
    expect(dualPlan.planItems[1]?.status).toBe("unroutable");
    // 3p pool remains unaffected and plans cleanly!
    expect(dualPlan.planItems[2]?.status).toBe("planned");
    expect(dualPlan.planItems[2]?.poolId).toBe("3p");
  });

  it("applies RoutingProfile with monotonic ZDR/trustTier and produces zero-PII projections/tables/JSONL", () => {
    const zdrProfile = BUILTIN_ROUTING_PROFILES.find((p) => p.id === "regulated-zdr");
    expect(zdrProfile).toBeDefined();
    const resolveProfile = (id: string) =>
      id === "regulated-zdr" && zdrProfile ? zdrProfile : null;

    const nonZdrAccount = makeAccount({
      id: "non-zdr",
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
    });
    const zdrAccount = makeAccount({
      id: "zdr-acc",
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    });

    // Rejects monotonic downgrade of trustTier or ZDR against regulated-zdr
    expect(() =>
      planBatchExecution({
        accounts: [zdrAccount],
        request: validateBatchRequest({
          defaults: { profile: "regulated-zdr" },
          items: [{ prompt: "test", trustTier: "public" }],
        }),
        resolveProfile,
        nowMs: NOW_MS,
      }),
    ).toThrow(BatchValidationError);

    expect(() =>
      planBatchExecution({
        accounts: [zdrAccount],
        request: validateBatchRequest({
          defaults: { profile: "regulated-zdr" },
          items: [{ prompt: "test", requireZeroDataRetention: false }],
        }),
        resolveProfile,
        nowMs: NOW_MS,
      }),
    ).toThrow(BatchValidationError);

    const secretPromptText = "SUPER_SECRET_USER_PROMPT_BODY_NEVER_ECHO";
    const plan = planBatchExecution({
      accounts: [nonZdrAccount, zdrAccount],
      request: validateBatchRequest({
        defaults: { profile: "regulated-zdr" },
        items: [{ id: "zdr-item", prompt: secretPromptText }],
      }),
      resolveProfile,
      nowMs: NOW_MS,
    });
    expect(plan.plannedCount).toBe(1);
    expect(plan.planItems[0]?.accountId).toBe("zdr-acc");
    expect(plan.planItems[0]?.requireZeroDataRetention).toBe(true);
    expect(plan.planItems[0]?.trustTier).toBe("regulated");

    const serializedPlan = JSON.stringify(projectSafeBatchPlan(plan));
    expect(serializedPlan).not.toContain(secretPromptText);

    const table = formatBatchPlanTable(plan);
    expect(table).toContain("zdr-item");
    expect(table).toContain("zdr-acc");
    expect(table).not.toContain(secretPromptText);

    const safeItem = projectSafeBatchItemResult(
      {
        type: "item",
        index: 0,
        id: "zdr-item",
        status: "failed",
        taskClass: "backend_implementation",
        weight: "medium",
        latencyMs: 42,
        queueWaitMs: 0,
        usage: { promptTokens: 10, completionTokens: 0, totalTokens: 10 },
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0,
        error: `Failed reading /Users/alexsample/key with ${makeSyntheticToken("hrgw_", ["abc", "def123"])}`,
      },
      "/Users/alexsample",
    );
    const jsonlLine = formatBatchResultJsonlLine(safeItem, "/Users/alexsample");
    expect(jsonlLine).not.toContain("alexsample");
    expect(jsonlLine).not.toContain("hrgw_");

    const safeSummary = projectSafeBatchSummary(
      {
        type: "summary",
        schemaVersion: 1,
        batchId: "batch_123456",
        status: "completed",
        dryRun: false,
        startedAt: new Date(NOW_MS).toISOString(),
        completedAt: new Date(NOW_MS + 1000).toISOString(),
        durationMs: 1000,
        totalItems: 1,
        completedCount: 1,
        failedCount: 0,
        timedOutCount: 0,
        dryRunCount: 0,
        unroutableCount: 0,
        skippedGuardrailCount: 0,
        skippedHeadroomCount: 0,
        skippedFailFastCount: 0,
        cancelledCount: 0,
        requestedConcurrency: 4,
        effectiveConcurrency: 4,
        trafficClass: "background",
        totalPromptTokens: 10,
        totalCompletionTokens: 20,
        totalTokens: 30,
        totalEstimatedUsd: 0,
        totalEstimatedAvoidedPaygUsd: 0.001,
        advisories: [`Note from ${os.homedir()}/secret`],
      },
      os.homedir(),
    );
    expect(safeSummary.advisories[0]).not.toContain(os.homedir());
  });

  it("P1-1: never lets item.profile bypass defaults.profile compliance floor, ZDR, or exclusions", () => {
    const corpRegulated: RoutingProfile = {
      schemaVersion: 1,
      id: "corp-regulated",
      source: "user",
      preset: "quality_first",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      excludedProviders: ["openai"],
      excludedFamilies: ["google"],
    };
    const corpRegulatedBalanced: RoutingProfile = {
      schemaVersion: 1,
      id: "corp-regulated-balanced",
      source: "user",
      preset: "balanced",
      trustTier: "regulated",
      requireZeroDataRetention: true,
      excludedProviders: ["openrouter"],
      excludedFamilies: ["open_weights"],
    };
    const customPrivateZdr: RoutingProfile = {
      schemaVersion: 1,
      id: "private-zdr",
      source: "user",
      preset: "balanced",
      trustTier: "private",
      requireZeroDataRetention: true,
    };
    const customRegulatedNoZdr: RoutingProfile = {
      schemaVersion: 1,
      id: "bad-reg-nozdr",
      source: "user",
      preset: "balanced",
      trustTier: "regulated",
      requireZeroDataRetention: false,
    };

    const profiles = new Map<string, RoutingProfile>([
      ...BUILTIN_ROUTING_PROFILES.map((p) => [p.id, p] as const),
      [corpRegulated.id, corpRegulated],
      [corpRegulatedBalanced.id, corpRegulatedBalanced],
      [customPrivateZdr.id, customPrivateZdr],
      [customRegulatedNoZdr.id, customRegulatedNoZdr],
    ]);
    const resolveProfile = (id: string) => profiles.get(id) ?? null;

    const zdrAccount = makeAccount({
      id: "zdr-claude",
      provider: "anthropic",
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    });

    // P1-1 exact exploit: defaults.profile="regulated-zdr" + item.profile="default-balanced" MUST throw!
    expect(() =>
      planBatchExecution({
        accounts: [zdrAccount],
        request: validateBatchRequest({
          defaults: { profile: "regulated-zdr" },
          items: [{ prompt: "phi", profile: "default-balanced" }],
        }),
        resolveProfile,
        nowMs: NOW_MS,
      }),
    ).toThrow(BatchValidationError);

    const firstItem = (req: ReturnType<typeof validateBatchRequest>) => {
      const item = req.items[0];
      if (!item) throw new Error("Expected at least one batch item");
      return item;
    };

    // Unknown defaults.profile MUST throw even when item.profile is valid!
    const unknownDefReq = validateBatchRequest({
      defaults: { profile: "nonexistent-default-profile" },
      items: [{ prompt: "phi", profile: "default-balanced" }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(firstItem(unknownDefReq), unknownDefReq, resolveProfile),
    ).toThrow(BatchValidationError);

    // Explicit requireZeroDataRetention: false on regulated item MUST reject (fail-closed)
    const explicitFalseItemReq = validateBatchRequest({
      items: [{ prompt: "phi", trustTier: "regulated", requireZeroDataRetention: false }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(
        firstItem(explicitFalseItemReq),
        explicitFalseItemReq,
        resolveProfile,
      ),
    ).toThrow(BatchValidationError);

    // Explicit requireZeroDataRetention: false on item when defaults.trustTier === "regulated" MUST reject
    const explicitFalseDefaultTrustReq = validateBatchRequest({
      defaults: { trustTier: "regulated" },
      items: [{ prompt: "phi", requireZeroDataRetention: false }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(
        firstItem(explicitFalseDefaultTrustReq),
        explicitFalseDefaultTrustReq,
        resolveProfile,
      ),
    ).toThrow(BatchValidationError);

    // Explicit requireZeroDataRetention: false on regulated defaults MUST reject
    const badDefaultsReq = validateBatchRequest({
      defaults: { trustTier: "regulated", requireZeroDataRetention: false },
      items: [{ prompt: "phi" }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(firstItem(badDefaultsReq), badDefaultsReq, resolveProfile),
    ).toThrow(BatchValidationError);

    // Switching from private ZDR default profile to non-ZDR item profile MUST reject
    const dropZdrProfileReq = validateBatchRequest({
      defaults: { profile: "private-zdr" },
      items: [{ prompt: "sensitive", profile: "default-balanced" }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(
        firstItem(dropZdrProfileReq),
        dropZdrProfileReq,
        resolveProfile,
      ),
    ).toThrow(BatchValidationError);

    // Item profile with explicit requireZeroDataRetention: false under floorZdr MUST reject
    const explicitFalseProfileReq = validateBatchRequest({
      defaults: { profile: "regulated-zdr" },
      items: [{ prompt: "phi", profile: "bad-reg-nozdr" }],
    });
    expect(() =>
      resolveBatchItemRoutingRequest(
        firstItem(explicitFalseProfileReq),
        explicitFalseProfileReq,
        resolveProfile,
      ),
    ).toThrow(BatchValidationError);

    // Allowed regulated item.profile unions BOTH defaults.profile and item.profile exclusions!
    const validOverrideReq = validateBatchRequest({
      defaults: { profile: "corp-regulated" },
      items: [{ id: "phi-1", prompt: "phi", profile: "corp-regulated-balanced" }],
    });
    const resolved = resolveBatchItemRoutingRequest(
      firstItem(validOverrideReq),
      validOverrideReq,
      resolveProfile,
    );
    expect(resolved.trustTier).toBe("regulated");
    expect(resolved.requireZeroDataRetention).toBe(true);
    expect(resolved.preset).toBe("balanced");
    expect(resolved.routingRequest.excludedProviders).toEqual(
      expect.arrayContaining(["openai", "openrouter"]),
    );
    expect(resolved.routingRequest.excludeFamilies).toEqual(
      expect.arrayContaining(["google", "open_weights"]),
    );

    // Upgrading from defaults.trustTier="private" via item.profile="regulated-zdr" succeeds
    const upgradeReq = validateBatchRequest({
      defaults: { trustTier: "private" },
      items: [{ id: "up-1", prompt: "phi", profile: "regulated-zdr" }],
    });
    const upgraded = resolveBatchItemRoutingRequest(
      firstItem(upgradeReq),
      upgradeReq,
      resolveProfile,
    );
    expect(upgraded.trustTier).toBe("regulated");
    expect(upgraded.requireZeroDataRetention).toBe(true);
  });

  it("P2-2: parseBatchInputDocument preserves JSON request defaults/options and parseBatchInputContent propagates defaults monotonically", () => {
    const batchDocJson = JSON.stringify({
      defaults: {
        trustTier: "regulated",
        requireZeroDataRetention: true,
        profile: "regulated-zdr",
        preset: "quality_first",
        weight: "heavy",
      },
      maxConcurrency: 2,
      trafficClass: "swarm",
      timeoutSec: 45,
      failFast: true,
      items: [
        { id: "phi-1", prompt: "Audit PHI log" },
        { id: "phi-2", prompt: "Inspect PHI schema", weight: "light" },
      ],
    });

    const parsedDoc = parseBatchInputDocument(batchDocJson);
    expect(parsedDoc.items).toHaveLength(2);
    expect(parsedDoc.defaults).toEqual({
      trustTier: "regulated",
      requireZeroDataRetention: true,
      profile: "regulated-zdr",
      preset: "quality_first",
      weight: "heavy",
    });
    expect(parsedDoc.maxConcurrency).toBe(2);
    expect(parsedDoc.trafficClass).toBe("swarm");
    expect(parsedDoc.timeoutSec).toBe(45);
    expect(parsedDoc.failFast).toBe(true);

    // JSONL and JSON arrays only populate items (no defaults or run options)
    const jsonlDoc = parseBatchInputDocument('{"id":"a","prompt":"hello"}\nplain line\n');
    expect(jsonlDoc.items).toHaveLength(2);
    expect(jsonlDoc.defaults).toBeUndefined();
    expect(jsonlDoc.maxConcurrency).toBeUndefined();
    expect(jsonlDoc.failFast).toBeUndefined();

    const arrDoc = parseBatchInputDocument(JSON.stringify([{ prompt: "one" }]));
    expect(arrDoc.items).toHaveLength(1);
    expect(arrDoc.defaults).toBeUndefined();

    // Backward-compatible parseBatchInputContent propagates file defaults monotonically onto each item
    const propagated = parseBatchInputContent(batchDocJson);
    expect(propagated).toHaveLength(2);
    expect(propagated[0]?.trustTier).toBe("regulated");
    expect(propagated[0]?.requireZeroDataRetention).toBe(true);
    expect(propagated[0]?.profile).toBe("regulated-zdr");
    expect(propagated[0]?.preset).toBe("quality_first");
    expect(propagated[0]?.weight).toBe("heavy");
    expect(propagated[1]?.weight).toBe("light");
    expect(propagated[1]?.trustTier).toBe("regulated");
    expect(propagated[1]?.requireZeroDataRetention).toBe(true);

    // Rejects item trying to weaken trustTier or ZDR against file-level defaults
    expect(() =>
      parseBatchInputContent(
        JSON.stringify({
          defaults: { trustTier: "regulated", requireZeroDataRetention: true },
          items: [{ prompt: "phi", trustTier: "public" }],
        }),
      ),
    ).toThrow(BatchValidationError);

    expect(() =>
      parseBatchInputContent(
        JSON.stringify({
          defaults: { trustTier: "regulated", requireZeroDataRetention: true },
          items: [{ prompt: "phi", requireZeroDataRetention: false }],
        }),
      ),
    ).toThrow(BatchValidationError);

    expect(() =>
      parseBatchInputContent(
        JSON.stringify({
          defaults: { profile: "regulated-zdr" },
          items: [{ prompt: "phi", profile: "default-balanced" }],
        }),
      ),
    ).toThrow(BatchValidationError);
  });
});
