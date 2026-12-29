import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@headrace/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@headrace/core")>();
  const arena = await import("../../core/src/arena.js");
  return { ...actual, ...arena };
});

import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  RequestPacer,
} from "@headrace/core";
import {
  type ArenaCompletionExecutor,
  HEADRACE_ARENA_MCP_TOOL,
  MAX_ACTIVE_ARENAS,
  createArenaService,
  handleArenaHttpRequest,
  handleArenaMcpCall,
} from "../src/arenaService.js";
import {
  renderArenaCardHtml,
  renderArenaQuickPanelHtml,
  renderArenaQuickTabHtml,
  renderArenaScriptJs,
} from "../src/dashboardArena.js";
import { httpError } from "../src/httpError.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (deltaMs: number) => new Date(NOW + deltaMs).toISOString();

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-arena-gw-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(): AccountRecord[] {
  return [
    {
      id: "antigravity-host",
      label: "Antigravity Host",
      provider: "antigravity",
      planName: "antigravity-ultra",
      planGroup: "antigravity:sub-aaaa1111",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      models: ["gemini-4-neon-high", "claude-opus-5-5-high"],
      quotaPools: {
        gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
        "3p": { label: "Claude and GPT", modelPatterns: ["claude-*", "gpt-*"] },
      },
      maxConcurrency: 3,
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
            poolId: "gemini",
            remainingFraction: 0.92,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(18 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.94,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.7,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-111111",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      maxConcurrency: 2,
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
            kind: "burst_5h",
            remainingFraction: 0.85,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(3 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(3 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "codex-pro-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-222222",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex", "gpt-5.4"],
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
            kind: "burst_5h",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(4 * HOUR_MS),
          },
          {
            kind: "weekly",
            remainingFraction: 0.95,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "ollama-qwen",
      label: "Local Ollama Qwen3",
      provider: "local",
      planName: "ollama-local",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen3-coder-local"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.95,
      quota: { capturedAt: iso(0), source: "local_telemetry", windows: [] },
    },
  ];
}

describe("v1.1.0 Arena Gateway Service, HTTP, MCP & Dashboard", () => {
  it("runs contestants concurrently with real TTFT/latency, blind 3rd-family judge, ledger accounting, and atomic 0600 persistence", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const quotaReservations = new QuotaReservationBook();
    const trajectoryTracker = new QuotaTrajectoryTracker();
    const pacer = new RequestPacer();

    let activeAtPeak = 0;
    let currentRunning = 0;
    const judgeSeenPrompts: string[] = [];

    const executeCompletion: ArenaCompletionExecutor = async ({ account, request, callbacks }) => {
      const isJudge = request.messages.some(
        (m) => m.role === "system" && m.content.includes("impartial blind rubric evaluator"),
      );
      if (isJudge) {
        judgeSeenPrompts.push(request.messages.map((m) => m.content).join("\n"));
        const judgeJson = JSON.stringify({
          scores: [
            {
              label: "A",
              accuracy: 9,
              completeness: 9,
              clarity: 9,
              conciseness: 9,
              overallScore: 9.0,
              rationale: "Thorough and accurate.",
            },
            {
              label: "B",
              accuracy: 7,
              completeness: 7,
              clarity: 8,
              conciseness: 8,
              overallScore: 7.5,
              rationale: "Adequate summary.",
            },
          ],
          winnerLabel: "A",
          verdictSummary: "Candidate A delivered stronger technical accuracy.",
        });
        callbacks.onDelta(judgeJson);
        return {
          ok: true,
          streamingNative: true,
          response: {
            id: "judge-resp-1",
            model: request.model,
            content: judgeJson,
            finishReason: "stop",
            usage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
          },
        };
      }

      currentRunning += 1;
      if (currentRunning > activeAtPeak) activeAtPeak = currentRunning;
      try {
        const delayFirst = account.id === "antigravity-host" ? 15 : 40;
        await new Promise((r) => setTimeout(r, delayFirst));
        callbacks.onDelta("First chunk ");
        await new Promise((r) => setTimeout(r, 20));
        callbacks.onDelta(`from ${request.model}`);

        const updatedQuota =
          account.id === "antigravity-host"
            ? {
                capturedAt: new Date(NOW + 100).toISOString(),
                source: "http_headers" as const,
                windows: [
                  {
                    kind: "burst_5h" as const,
                    poolId: "gemini",
                    remainingFraction: 0.91,
                    windowDurationMs: 5 * HOUR_MS,
                    resetsAt: iso(3 * HOUR_MS),
                  },
                ],
              }
            : undefined;

        return {
          ok: true,
          streamingNative: true,
          response: {
            id: `resp-${account.id}`,
            model: request.model,
            content: `First chunk from ${request.model}`,
            finishReason: "stop",
            usage: { promptTokens: 300, completionTokens: 150, totalTokens: 450 },
            ...(updatedQuota ? { updatedQuota } : {}),
          },
        };
      } finally {
        currentRunning -= 1;
      }
    };

    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      executeCompletion,
      pacer,
      quotaReservations,
      trajectoryTracker,
      maxPersistedRuns: 3,
    });

    const record = await service.runArena({
      prompt: "Compare lock-free ring buffers vs bounded channels",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      judge: true,
      judgeSeed: "deterministic-seed",
    });

    // Verified concurrent execution
    expect(activeAtPeak).toBe(2);
    expect(record.status).toBe("completed");
    expect(record.contestants).toHaveLength(2);
    for (const c of record.contestants) {
      expect(c.status).toBe("completed");
      expect(c.ttftMs).not.toBeNull();
      expect(c.durationMs).toBeGreaterThanOrEqual(c.ttftMs ?? 0);
      expect(c.tokensPerSec).toBeGreaterThan(0);
      expect(c.estimatedApiEquivalentUsd).toBeGreaterThan(0);
      expect(c.estimatedAvoidedPaygUsd).toBe(c.estimatedApiEquivalentUsd);
    }

    // Verified Antigravity gemini quota delta captured
    const agyRes = record.contestants.find((c) => c.accountId === "antigravity-host");
    expect(agyRes?.quotaImpact.poolId).toBe("gemini");
    expect(agyRes?.quotaImpact.beforeRemainingPercent).toBe(94);
    expect(agyRes?.quotaImpact.afterRemainingPercent).toBe(91);
    expect(agyRes?.quotaImpact.deltaPercent).toBe(-3);

    // Verified 3rd-family blind judge (google + anthropic competed -> openai or open_weights judged)
    expect(record.judge?.status).toBe("completed");
    expect(record.judge?.judgeCrossFamily).toBe(true);
    expect(["openai", "open_weights"]).toContain(record.judge?.judgeFamily);
    expect(judgeSeenPrompts).toHaveLength(1);
    expect(judgeSeenPrompts[0]).not.toContain("antigravity-host");
    expect(judgeSeenPrompts[0]).not.toContain("claude-max-1");

    // Winners populated
    expect(record.winners.fastest).toBeTruthy();
    expect(record.winners.highestQuality).toBeTruthy();
    expect(record.winners.bestValue).toBeTruthy();

    // All reservations & activeTasks cleanly released
    expect(quotaReservations.activeCount()).toBe(0);
    for (const acc of pool) {
      expect(acc.activeTasks).toBe(0);
    }

    // Ledger entries written (2 contestants + 1 judge = 3)
    expect(store.readLedgerEntries(20)).toHaveLength(3);

    // Atomic 0600 persistence under $HEADRACE_HOME/state/arenas.json
    expect(fs.existsSync(service.arenasPath)).toBe(true);
    const mode = fs.statSync(service.arenasPath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(service.getArena(record.arenaId)?.arenaId).toBe(record.arenaId);

    // Bounded retention (maxPersistedRuns: 3 -> running 3 more evicts oldest)
    await service.runArena({
      prompt: "Run 2",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      judge: false,
    });
    await service.runArena({
      prompt: "Run 3",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      judge: false,
    });
    await service.runArena({
      prompt: "Run 4",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      judge: false,
    });
    const recent = service.listArenas(10);
    expect(recent).toHaveLength(3);
    expect(recent.some((r) => r.arenaId === record.arenaId)).toBe(false);
  });

  it("handles partial failure with dual-pool failover awareness and releases reservations on timeout/abort", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const quotaReservations = new QuotaReservationBook();
    const pacer = new RequestPacer();

    // Part A: Partial failure on antigravity 3p pool preserves sibling gemini pool
    const partialService = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer,
      quotaReservations,
      executeCompletion: async ({ account, request, callbacks }) => {
        if (request.model === "claude-opus-5-5-high") {
          return {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              httpStatus: 429,
              poolId: "3p",
              modelId: request.model,
              message: "Rate limit exceeded on 3p pool",
            },
          };
        }
        callbacks.onDelta("OK");
        return {
          ok: true,
          streamingNative: true,
          response: {
            id: "ok",
            model: request.model,
            content: "OK",
            finishReason: "stop",
            usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
          },
        };
      },
    });

    const partial = await partialService.runArena({
      prompt: "Test dual-pool partial failure",
      accounts: ["antigravity-host:gemini", "antigravity-host:3p", "codex-pro-1"],
      judge: false,
    });
    expect(partial.status).toBe("partial");
    expect(partial.contestants.filter((c) => c.status === "completed")).toHaveLength(2);
    expect(partial.contestants.filter((c) => c.status === "failed")).toHaveLength(1);
    // Sibling gemini pool on antigravity-host stays healthy!
    const agy = pool.find((a) => a.id === "antigravity-host");
    expect(agy).toBeDefined();
    if (!agy) throw new Error("Missing antigravity-host");
    expect(agy.health).toBe("healthy");
    expect(
      agy.quota.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h")?.remainingFraction,
    ).toBe(0);
    expect(
      agy.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "burst_5h")
        ?.remainingFraction,
    ).toBeGreaterThan(0.5);
    expect(quotaReservations.activeCount()).toBe(0);
    expect(agy.activeTasks).toBe(0);

    // Part B: Hanging contestant that ignores AbortSignal still settles on timeout & releases reservations
    const pool2 = makePool();
    const timeoutService = createArenaService({
      accounts: pool2,
      store,
      authBroker,
      pacer,
      quotaReservations,
      executeCompletion: async ({ request, callbacks }) => {
        if (request.model === "claude-opus-4-6") {
          // Intentionally never resolves and ignores signal
          return new Promise(() => {});
        }
        callbacks.onDelta("Fast response");
        return {
          ok: true,
          streamingNative: true,
          response: {
            id: "fast",
            model: request.model,
            content: "Fast response",
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          },
        };
      },
    });

    const timedRes = await timeoutService.runArena({
      prompt: "Timeout test",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      timeoutSec: 1,
      judge: false,
    });
    expect(timedRes.status).toBe("partial");
    const timedContestant = timedRes.contestants.find((c) => c.modelId === "claude-opus-4-6");
    expect(timedContestant?.status).toBe("timed_out");
    expect(quotaReservations.activeCount()).toBe(0);
    for (const acc of pool2) {
      expect(acc.activeTasks).toBe(0);
    }
  });

  it("enforces admin gating vs dryRun, host-path rejection, MAX_ACTIVE_ARENAS, and GET routes over HTTP", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const quotaReservations = new QuotaReservationBook();
    const pacer = new RequestPacer();

    let releaseBlocker: (() => void) | null = null;
    let blockExec = false;

    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer,
      quotaReservations,
      executeCompletion: async ({ request, callbacks }) => {
        if (blockExec) {
          await new Promise<void>((resolve) => {
            releaseBlocker = resolve;
          });
        }
        callbacks.onDelta(`Ans ${request.model}`);
        return {
          ok: true,
          streamingNative: true,
          response: {
            id: "r",
            model: request.model,
            content: `Ans ${request.model}`,
            finishReason: "stop",
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          },
        };
      },
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleArenaHttpRequest(req, res, url, service, {
        assertPoolAdminAuthorized: (r) => {
          if (r.headers["x-headrace-admin-token"] !== "secret-admin-tok") {
            throw httpError(403, "Admin token required.");
          }
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. dryRun succeeds WITHOUT admin token
      const dryRes = await fetch(`${base}/api/arena`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Dry run check", count: 3, dryRun: true }),
      });
      expect(dryRes.status).toBe(200);
      const dryJson = (await dryRes.json()) as {
        dryRun: boolean;
        status: string;
        contestants: unknown[];
      };
      expect(dryJson.dryRun).toBe(true);
      expect(dryJson.status).toBe("dry_run");
      expect(dryJson.contestants).toHaveLength(3);

      // Dry run must NOT persist
      const listEmpty = await fetch(`${base}/api/arena`);
      expect(listEmpty.status).toBe(200);
      const listEmptyJson = (await listEmpty.json()) as { runs: unknown[] };
      expect(listEmptyJson.runs).toHaveLength(0);

      // 2. Live POST without admin token -> 403
      const unauthRes = await fetch(`${base}/api/arena`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Live check", count: 2 }),
      });
      expect(unauthRes.status).toBe(403);

      // 3. Rejects host path fields -> 400
      const pathRes = await fetch(`${base}/api/arena`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "secret-admin-tok",
        },
        body: JSON.stringify({ prompt: "Hi", cwd: "/Users/alice" }),
      });
      expect(pathRes.status).toBe(400);

      // 4. Live POST with admin token -> 200 & persisted & retrievable via GET /api/arena/:id
      const liveRes = await fetch(`${base}/api/arena`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "secret-admin-tok",
        },
        body: JSON.stringify({
          prompt: "Compare caching",
          models: ["gemini-4-neon-high", "claude-opus-4-6"],
          judge: false,
        }),
      });
      expect(liveRes.status).toBe(200);
      const liveJson = (await liveRes.json()) as { arenaId: string; status: string };
      expect(liveJson.status).toBe("completed");

      const getById = await fetch(`${base}/api/arena/${encodeURIComponent(liveJson.arenaId)}`);
      expect(getById.status).toBe(200);
      const gotJson = (await getById.json()) as { arenaId: string };
      expect(gotJson.arenaId).toBe(liveJson.arenaId);

      // Invalid / missing IDs and invalid method
      expect((await fetch(`${base}/api/arena/arena_missing_999`)).status).toBe(404);
      expect((await fetch(`${base}/api/arena/..%2Fetc%2Fpasswd`)).status).toBe(400);
      expect((await fetch(`${base}/api/arena`, { method: "DELETE" })).status).toBe(405);

      // 5. Enforces MAX_ACTIVE_ARENAS (4 concurrent -> 5th returns 429)
      // Give high concurrency so all 4 live runs can start cleanly
      for (const acc of pool) acc.maxConcurrency = 20;
      blockExec = true;
      const resolvers: Array<() => void> = [];
      const blockedService = createArenaService({
        accounts: pool,
        store,
        authBroker,
        pacer,
        quotaReservations,
        executeCompletion: async ({ request, callbacks }) => {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          callbacks.onDelta("done");
          return {
            ok: true,
            response: {
              id: "r",
              model: request.model,
              content: "done",
              finishReason: "stop",
              usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            },
          };
        },
      });
      const pending = Array.from({ length: MAX_ACTIVE_ARENAS }, (_, i) =>
        blockedService.runArena({
          prompt: `Concurrent #${i}`,
          models: ["gemini-4-neon-high", "claude-opus-4-6"],
          judge: false,
        }),
      );
      await expect(
        blockedService.runArena({
          prompt: "5th run",
          models: ["gemini-4-neon-high", "claude-opus-4-6"],
          judge: false,
        }),
      ).rejects.toThrow(/Maximum concurrent arena runs/);
      for (const r of resolvers) r();
      await Promise.all(pending);
      void releaseBlocker;
    } finally {
      server.close();
      service.close();
    }
  });

  it("exposes HEADRACE_ARENA_MCP_TOOL and handles both offline dryRun and live MCP calls", async () => {
    expect(HEADRACE_ARENA_MCP_TOOL.name).toBe("headrace_arena");
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });

    // Offline dryRun works with no arenaService
    const dryMcp = await handleArenaMcpCall(
      { prompt: "Offline MCP dry run", count: 3, dryRun: true },
      { accounts: pool, store, authBroker, nowMs: NOW },
    );
    expect(dryMcp.dryRun).toBe(true);
    expect(dryMcp.contestants).toHaveLength(3);

    // Offline live rejected cleanly
    await expect(
      handleArenaMcpCall(
        { prompt: "Live without service", count: 2, dryRun: false },
        { accounts: pool, store, authBroker, nowMs: NOW },
      ),
    ).rejects.toThrow(/dryRun: true/);

    // Host paths rejected over MCP
    await expect(
      handleArenaMcpCall(
        { prompt: "Bad", cwd: "/Users/alice", dryRun: true },
        { accounts: pool, store, authBroker, nowMs: NOW },
      ),
    ).rejects.toThrow(/Host filesystem path/);

    // Live via arenaService
    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      executeCompletion: async ({ request, callbacks }) => {
        callbacks.onDelta(`MCP ${request.model}`);
        return {
          ok: true,
          response: {
            id: "mcp-1",
            model: request.model,
            content: `MCP ${request.model}`,
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
          },
        };
      },
    });

    const liveMcp = await handleArenaMcpCall(
      {
        prompt: "MCP live arena",
        models: ["gemini-4-neon-high", "claude-opus-4-6"],
        judge: false,
      },
      { accounts: pool, store, authBroker, arenaService: service, nowMs: NOW },
    );
    expect(liveMcp.status).toBe("completed");
    expect(liveMcp.contestants).toHaveLength(2);
  });

  it("renders strictly safe Arena Cockpit HTML + JS compatible with minimal node:vm DOM", async () => {
    const html = `${renderArenaQuickTabHtml()}\n${renderArenaQuickPanelHtml()}\n${renderArenaCardHtml()}`;
    const js = renderArenaScriptJs();

    for (const content of [html, js]) {
      expect(content).not.toContain("innerHTML");
      expect(content).not.toContain("outerHTML");
      expect(content).not.toContain("insertAdjacentHTML");
      expect(content).not.toContain("document.write");
      expect(content).not.toMatch(/\beval\s*\(/);
      expect(content).not.toContain("new Function");
      expect(content).not.toContain("localStorage");
      expect(content).not.toContain("sessionStorage");
      expect(content).not.toContain("document.cookie");
      expect(content).not.toContain("querySelector");
      expect(content).not.toContain("classList");
    }

    expect(html).toContain('id="arena-card"');
    expect(html).toContain('id="qa-tab-arena"');
    expect(() => new vm.Script(js, { filename: "dashboardArena.js" })).not.toThrow();

    interface MockEl {
      id: string;
      tag: string;
      className: string;
      value: string;
      checked: boolean;
      textContent: string;
      style: Record<string, string>;
      children: MockEl[];
      listeners: Record<string, Array<(ev: unknown) => void>>;
      append: (...nodes: MockEl[]) => void;
      replaceChildren: () => void;
      addEventListener: (ev: string, fn: (e: unknown) => void) => void;
    }

    const elements = new Map<string, MockEl>();
    const makeEl = (tag = "div", id = ""): MockEl => {
      const node: MockEl = {
        id,
        tag,
        className: "",
        value: "",
        checked: false,
        textContent: "",
        style: {},
        children: [],
        listeners: {},
        append(...nodes: MockEl[]) {
          this.children.push(...nodes);
        },
        replaceChildren() {
          this.children.length = 0;
        },
        addEventListener(ev: string, fn: (e: unknown) => void) {
          this.listeners[ev] ??= [];
          this.listeners[ev].push(fn);
        },
      };
      if (id) elements.set(id, node);
      return node;
    };
    const getEl = (id: string): MockEl => elements.get(id) ?? makeEl("div", id);

    getEl("arena-prompt").value = "Compare Redis vs SQLite";
    getEl("arena-count").value = "2";
    getEl("arena-judge").checked = true;
    getEl("arena-dry-run").checked = true;

    const fakeRecord = {
      arenaId: "arena_vm_01",
      status: "completed",
      dryRun: false,
      contestants: [
        {
          slotIndex: 0,
          accountId: "antigravity-host",
          modelId: "gemini-4-neon-high",
          family: "google",
          status: "completed",
          ttftMs: 85,
          durationMs: 320,
          tokensPerSec: 95.5,
          usage: { promptTokens: 40, completionTokens: 60, totalTokens: 100 },
          estimatedApiEquivalentUsd: 0.001,
          output: "<script>alert(1)</script> Safe text",
          quotaImpact: {
            billingKind: "subscription",
            poolId: "gemini",
            afterRemainingPercent: 90,
            rescuedSpillover: true,
          },
        },
      ],
      winners: {
        fastest: { modelId: "gemini-4-neon-high", metric: "320ms (TTFT 85ms)" },
        bestQuality: { modelId: "gemini-4-neon-high", metric: "9.1/10" },
        bestQuotaValue: { modelId: "gemini-4-neon-high", metric: "1.42 (surplus)" },
      },
      judge: {
        status: "completed",
        judgeModelId: "gpt-5.3-codex",
        judgeFamily: "openai",
        judgeCrossFamily: true,
        verdictSummary: "Clean winner.",
        scores: [
          {
            label: "A",
            contestantIndex: 0,
            modelId: "gemini-4-neon-high",
            accuracy: 9,
            completeness: 9,
            clarity: 9,
            conciseness: 9,
            overallScore: 9.1,
            rationale: "Crisp explanation.",
          },
        ],
      },
    };

    const mockFetch = async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (url.startsWith("/api/arena?") ? { runs: [fakeRecord] } : fakeRecord),
    });

    // Minimal document: ONLY getElementById, createElement, body (no document.addEventListener)
    const sandbox = vm.createContext({
      document: {
        getElementById: getEl,
        createElement: (tag: string) => makeEl(tag),
        body: makeEl("body", "body"),
      },
      fetch: mockFetch,
      Map,
      Object,
      Array,
      Number,
      String,
      Boolean,
      JSON,
      encodeURIComponent,
    });

    vm.runInContext(js, sandbox);
    const clickHandlers = getEl("arena-run-btn").listeners.click ?? [];
    expect(clickHandlers.length).toBeGreaterThan(0);
    clickHandlers[0]?.({});
    await new Promise((r) => setTimeout(r, 20));

    expect(getEl("arena-status-pill").textContent).toContain("completed");
    expect(getEl("arena-winners-strip").style.display).toBe("flex");
    expect(getEl("arena-winners-strip").children).toHaveLength(3);
    expect(getEl("arena-table-wrap").children).toHaveLength(1);
    expect(getEl("arena-judge-out").textContent).toContain("Clean winner.");
    expect(getEl("arena-responses-grid").children).toHaveLength(1);
  });

  it("aborts live contestants, skips blind judge & persistence, and releases slots on HTTP client disconnect", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const quotaReservations = new QuotaReservationBook();
    const pacer = new RequestPacer();

    let startedContestants = 0;
    let abortedContestants = 0;
    let judgeCalls = 0;
    let notifyBothStarted: (() => void) | null = null;
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve;
    });

    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer,
      quotaReservations,
      executeCompletion: async ({ request, signal }) => {
        const isJudge = request.messages.some(
          (m) => m.role === "system" && m.content.includes("impartial blind rubric evaluator"),
        );
        if (isJudge) {
          judgeCalls += 1;
          return {
            ok: true,
            response: {
              id: "unexpected-judge",
              model: request.model,
              content: "{}",
              finishReason: "stop",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            },
          };
        }

        startedContestants += 1;
        if (startedContestants === 2) {
          notifyBothStarted?.();
        }
        return await new Promise((resolve) => {
          const onAbort = () => {
            abortedContestants += 1;
            resolve({
              ok: false,
              error: {
                accountId: "aborted",
                provider: "openai",
                aborted: true,
                message: "Client disconnected.",
              },
            });
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        });
      },
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleArenaHttpRequest(req, res, url, service, {
        assertPoolAdminAuthorized: () => {},
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const clientCtrl = new AbortController();
      const fetchPromise = fetch(`http://127.0.0.1:${port}/api/arena`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: "Abort on disconnect test",
          models: ["gemini-4-neon-high", "claude-opus-4-6"],
          judge: true,
        }),
        signal: clientCtrl.signal,
      }).catch(() => null);

      await bothStarted;
      expect(service.getActiveCount()).toBe(1);
      expect(quotaReservations.activeCount()).toBe(2);

      // Disconnect the HTTP client while contestants are still executing
      clientCtrl.abort();
      await fetchPromise;

      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && (service.getActiveCount() > 0 || abortedContestants < 2)) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(abortedContestants).toBe(2);
      expect(judgeCalls).toBe(0);
      expect(service.getActiveCount()).toBe(0);
      expect(quotaReservations.activeCount()).toBe(0);
      for (const acc of pool) {
        expect(acc.activeTasks).toBe(0);
      }
      expect(fs.existsSync(service.arenasPath)).toBe(false);
    } finally {
      server.close();
      service.close();
    }
  });

  it("skips blind judge and arenas.json persistence when service.close() fires during the judge transition", async () => {
    const homeDir = makeTempHome();
    const store = new HeadraceStore(homeDir);
    const pool = makePool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const quotaReservations = new QuotaReservationBook();
    const pacer = new RequestPacer();

    let completedCount = 0;
    let judgeCalls = 0;
    let serviceRef: ReturnType<typeof createArenaService> | null = null;

    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer,
      quotaReservations,
      executeCompletion: async ({ account, request, callbacks }) => {
        const isJudge = request.messages.some(
          (m) => m.role === "system" && m.content.includes("impartial blind rubric evaluator"),
        );
        if (isJudge) {
          judgeCalls += 1;
          return {
            ok: true,
            response: {
              id: "unexpected-judge",
              model: request.model,
              content: "{}",
              finishReason: "stop",
              usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            },
          };
        }

        callbacks.onDelta(`Response from ${account.id}`);
        completedCount += 1;
        if (completedCount === 2) {
          // Trigger shutdown right as the 2nd contestant completes, immediately prior to blind judge launch
          serviceRef?.close();
        }
        return {
          ok: true,
          streamingNative: true,
          response: {
            id: `resp-${account.id}`,
            model: request.model,
            content: `Response from ${account.id}`,
            finishReason: "stop",
            usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 },
          },
        };
      },
    });
    serviceRef = service;

    const record = await service.runArena({
      prompt: "Shutdown race before blind judge",
      models: ["gemini-4-neon-high", "claude-opus-4-6"],
      judge: true,
    });

    expect(judgeCalls).toBe(0);
    expect(record.judge?.status).toBe("skipped");
    expect(record.judge?.verdictSummary).toMatch(/shutting down/i);
    expect(fs.existsSync(service.arenasPath)).toBe(false);
    expect(service.getActiveCount()).toBe(0);
    expect(quotaReservations.activeCount()).toBe(0);
    for (const acc of pool) {
      expect(acc.activeTasks).toBe(0);
    }

    await expect(
      service.runArena({
        prompt: "After close",
        models: ["gemini-4-neon-high", "claude-opus-4-6"],
      }),
    ).rejects.toThrow(/shutting down/i);
  });
});
