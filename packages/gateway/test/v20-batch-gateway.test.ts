import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  BUILTIN_ROUTING_PROFILES,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
  MAX_BATCH_BYTES,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  RequestPacer,
  computeCurrentSpendFromStore,
  evaluateGuardrails,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BatchHostHeadroomEvaluation,
  type BatchHttpHelpers,
  createBatchService,
} from "../src/batchService.js";
import { httpError } from "../src/httpError.js";

const NOW_MS = Date.parse("2026-12-30T14:00:00.000Z");

function makeSyntheticToken(prefix: string, parts: string[], sep = ""): string {
  return `${prefix}${parts.join(sep)}`;
}

function makeDisabledGuardrailEval(): GuardrailEvaluationResult {
  return {
    evaluatedAt: new Date(NOW_MS).toISOString(),
    enabled: false,
    trafficClass: "background",
    policy: "warn",
    currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
    breaches: [],
    protectedPools: [],
    hardBudgetExceeded: false,
    action: "allow",
    recommendedActions: [],
  };
}

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const resetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString();
  return {
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Pro",
    billingKind: overrides.billingKind ?? "subscription",
    adapterKind: overrides.adapterKind ?? "mock",
    models: overrides.models ?? ["claude-sonnet-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 2,
    activeTasks: overrides.activeTasks ?? 0,
    zeroDataRetention: overrides.zeroDataRetention ?? true,
    allowedTrustTiers: overrides.allowedTrustTiers ?? ["public", "private", "regulated"],
    health: overrides.health ?? "healthy",
    reliabilityScore: overrides.reliabilityScore ?? 0.99,
    quota: overrides.quota ?? {
      capturedAt: new Date(NOW_MS).toISOString(),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.9,
          windowDurationMs: 5 * 3_600_000,
          resetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.9,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

interface MockResCapture {
  statusCode: number;
  headers: Record<string, string>;
  bodyText: string;
  writableEnded: boolean;
  destroyed: boolean;
  writableLength: number;
  res: ServerResponse;
  emitter: EventEmitter;
}

function createMockRes(initialWritableLength = 0): MockResCapture {
  const emitter = new EventEmitter();
  const capture: MockResCapture = {
    statusCode: 0,
    headers: {},
    bodyText: "",
    writableEnded: false,
    destroyed: false,
    writableLength: initialWritableLength,
    emitter,
    res: null as unknown as ServerResponse,
  };
  const fakeRes = Object.assign(emitter, {
    headersSent: false,
    get writableEnded() {
      return capture.writableEnded;
    },
    get destroyed() {
      return capture.destroyed;
    },
    get writableLength() {
      return capture.writableLength;
    },
    setHeader(name: string, value: string | number | readonly string[]) {
      capture.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    writeHead(status: number, headers?: Record<string, string | number>) {
      capture.statusCode = status;
      fakeRes.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          capture.headers[k.toLowerCase()] = String(v);
        }
      }
      return fakeRes;
    },
    write(chunk: string | Buffer) {
      capture.bodyText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        capture.bodyText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      capture.writableEnded = true;
      return fakeRes;
    },
  });
  capture.res = fakeRes as unknown as ServerResponse;
  return capture;
}

function createMockReq(method: string, rawUrl: string): IncomingMessage & EventEmitter {
  const req = new EventEmitter() as IncomingMessage & EventEmitter;
  req.method = method;
  req.url = rawUrl;
  req.headers = { "content-type": "application/json" };
  return req;
}

function makeHelpers(opts: {
  body?: Record<string, unknown>;
  readBodyImpl?: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  adminAuthorized?: boolean;
}): {
  helpers: BatchHttpHelpers;
  readBodySpy: ReturnType<typeof vi.fn>;
  adminSpy: ReturnType<typeof vi.fn>;
  getCapture: () => { status: number; body: unknown; headers: Record<string, string> } | null;
} {
  let sent: { status: number; body: unknown; headers: Record<string, string> } | null = null;
  const readBodySpy = vi.fn(async (req: IncomingMessage, maxBytes?: number) => {
    if (opts.readBodyImpl) return opts.readBodyImpl(req, maxBytes);
    return opts.body ?? {};
  });
  const adminSpy = vi.fn((_req: IncomingMessage) => {
    if (opts.adminAuthorized === false) {
      throw httpError(403, "Admin token required.");
    }
  });
  const helpers: BatchHttpHelpers = {
    sendJson(res, statusCode, body, extraHeaders) {
      const headers: Record<string, string> = {};
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          headers[k.toLowerCase()] = v;
        }
      }
      sent = { status: statusCode, body, headers };
      res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", ...headers });
      res.end(JSON.stringify(body));
    },
    readJsonBody: readBodySpy,
    assertAdminAuthorized: adminSpy,
  };
  return { helpers, readBodySpy, adminSpy, getCapture: () => sent };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-batch-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

describe("v2.0.0 gateway batchService (packages/gateway/src/batchService.ts)", () => {
  it("intercepts unknown /api/batch/* subpaths with static scrubbed 404, 405+Allow, and strict query masking", async () => {
    const store = createTempStore();
    const accounts = [makeAccount({ id: "acc-1" })];
    const service = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry(),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: (id) => BUILTIN_ROUTING_PROFILES.find((p) => p.id === id) ?? null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      homeDir: "/Users/alexsample",
      nowMs: () => NOW_MS,
    });

    // Unrelated route returns false
    const otherRes = createMockRes();
    const otherHelpers = makeHelpers({});
    expect(
      await service.handleHttpRequest(
        createMockReq("GET", "/api/other"),
        otherRes.res,
        new URL("http://127.0.0.1:7842/api/other"),
        otherHelpers.helpers,
      ),
    ).toBe(false);

    // Unknown subpath under /api/batch/* returns static scrubbed 404 (no reflection!)
    const secretSeg = makeSyntheticToken("hrgw_", ["secret", "path99"]);
    const unknownPath = `/api/batch/${secretSeg}/alexsample`;
    const unknownRes = createMockRes();
    const unknownHelpers = makeHelpers({});
    expect(
      await service.handleHttpRequest(
        createMockReq("POST", unknownPath),
        unknownRes.res,
        new URL(`http://127.0.0.1:7842${unknownPath}`),
        unknownHelpers.helpers,
      ),
    ).toBe(true);
    expect(unknownHelpers.getCapture()?.status).toBe(404);
    expect(unknownHelpers.getCapture()?.headers["cache-control"]).toBe("no-store");
    expect(unknownHelpers.getCapture()?.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.stringify(unknownHelpers.getCapture()?.body)).not.toContain("hrgw_");
    expect(JSON.stringify(unknownHelpers.getCapture()?.body)).not.toContain("alexsample");

    // Non-POST returns 405 + Allow: POST
    const methodRes = createMockRes();
    const methodHelpers = makeHelpers({});
    await service.handleHttpRequest(
      createMockReq("GET", "/api/batch/plan"),
      methodRes.res,
      new URL("http://127.0.0.1:7842/api/batch/plan"),
      methodHelpers.helpers,
    );
    expect(methodHelpers.getCapture()?.status).toBe(405);
    expect(methodHelpers.getCapture()?.headers.allow).toBe("POST");

    // Bare `?` rejected with 400
    const bareQRes = createMockRes();
    const bareQHelpers = makeHelpers({});
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/plan?"),
      bareQRes.res,
      new URL("http://127.0.0.1:7842/api/batch/plan?"),
      bareQHelpers.helpers,
    );
    expect(bareQHelpers.getCapture()?.status).toBe(400);

    // Sensitive query key masked to "supplied"
    const sensKey = makeSyntheticToken("api_token_", ["secret"]);
    const sensRes = createMockRes();
    const sensHelpers = makeHelpers({});
    await service.handleHttpRequest(
      createMockReq("POST", `/api/batch/plan?${sensKey}=1`),
      sensRes.res,
      new URL(`http://127.0.0.1:7842/api/batch/plan?${sensKey}=1`),
      sensHelpers.helpers,
    );
    expect(sensHelpers.getCapture()?.status).toBe(400);
    const errBody = JSON.stringify(sensHelpers.getCapture()?.body);
    expect(errBody).toContain("supplied");
    expect(errBody).not.toContain(sensKey);

    // Pre-parse 403 on POST /api/batch/run BEFORE query/body parsing!
    const unauthRes = createMockRes();
    const unauthHelpers = makeHelpers({ adminAuthorized: false });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run?bad=1"),
      unauthRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run?bad=1"),
      unauthHelpers.helpers,
    );
    expect(unauthHelpers.getCapture()?.status).toBe(403);
    expect(unauthHelpers.adminSpy).toHaveBeenCalledTimes(1);
    expect(unauthHelpers.readBodySpy).not.toHaveBeenCalled();

    // readJsonBody >= 500 error becomes generic "Internal server error."
    const err500Res = createMockRes();
    const err500Helpers = makeHelpers({
      readBodyImpl: async () => {
        throw httpError(500, "EACCES /Users/alexsample/vault/secret");
      },
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/plan"),
      err500Res.res,
      new URL("http://127.0.0.1:7842/api/batch/plan"),
      err500Helpers.helpers,
    );
    expect(err500Helpers.getCapture()?.status).toBe(500);
    expect(err500Helpers.getCapture()?.body).toEqual({ error: "Internal server error." });

    // Oversized body > MAX_BATCH_BYTES returns 413
    const bigRes = createMockRes();
    const bigHelpers = makeHelpers({
      body: { items: [{ prompt: "x".repeat(MAX_BATCH_BYTES + 100) }] },
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/plan"),
      bigRes.res,
      new URL("http://127.0.0.1:7842/api/batch/plan"),
      bigHelpers.helpers,
    );
    expect(bigHelpers.getCapture()?.status).toBe(413);

    await service.close();
  });

  it("enforces planGroup aggregate concurrency cap and releases all slots/reservations cleanly", async () => {
    const store = createTempStore();
    const accA = makeAccount({
      id: "claude-a",
      planGroup: "anthropic:shared-pro",
      maxConcurrency: 2,
    });
    const accB = makeAccount({
      id: "claude-b",
      planGroup: "anthropic:shared-pro",
      maxConcurrency: 2,
    });
    const accounts = [accA, accB];
    const reservations = new QuotaReservationBook();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const onStateMutated = vi.fn();

    let inFlightInGroup = 0;
    let peakInGroup = 0;
    let calls = 0;

    const fakeAdapter: ProviderAdapter = {
      name: "test-delay",
      supports: () => true,
      async complete(account, req) {
        calls += 1;
        inFlightInGroup += 1;
        peakInGroup = Math.max(peakInGroup, inFlightInGroup);
        await new Promise((r) => setTimeout(r, 25));
        inFlightInGroup -= 1;
        return {
          ok: true,
          response: {
            id: `resp-${calls}`,
            model: req.model,
            content: `OK from ${account.id}`,
            finishReason: "stop",
            usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
          },
        };
      },
    };

    const service = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker,
      adapters: new AdapterRegistry([fakeAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: reservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      onStateMutated,
      nowMs: () => NOW_MS,
    });

    // POST /api/batch/plan makes zero upstream calls
    const planRes = createMockRes();
    const planHelpers = makeHelpers({
      body: {
        items: Array.from({ length: 6 }, (_, i) => ({ id: `job-${i + 1}`, prompt: `Prompt ${i}` })),
        maxConcurrency: 4,
      },
      adminAuthorized: false, // Plan does NOT require admin!
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/plan"),
      planRes.res,
      new URL("http://127.0.0.1:7842/api/batch/plan"),
      planHelpers.helpers,
    );
    expect(planHelpers.getCapture()?.status).toBe(200);
    expect(calls).toBe(0);

    // POST /api/batch/run with 6 items and requestedConcurrency=4 on shared planGroup (cap 2)
    const runRes = createMockRes();
    const runHelpers = makeHelpers({
      body: {
        items: Array.from({ length: 6 }, (_, i) => ({
          id: `job-${i + 1}`,
          prompt: `Prompt ${i}`,
          weight: "light",
        })),
        maxConcurrency: 4,
      },
      adminAuthorized: true,
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      runRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      runHelpers.helpers,
    );

    expect(runHelpers.getCapture()?.status).toBe(200);
    const payload = runHelpers.getCapture()?.body as {
      results: Array<{ status: string }>;
      summary: { completedCount: number; status: string };
    };
    expect(payload.summary.status).toBe("completed");
    expect(payload.summary.completedCount).toBe(6);
    expect(peakInGroup).toBeLessThanOrEqual(2);
    expect(accA.activeTasks).toBe(0);
    expect(accB.activeTasks).toBe(0);
    expect(reservations.activeCount()).toBe(0);
    expect(onStateMutated).toHaveBeenCalledTimes(6);
    expect(computeCurrentSpendFromStore(store, NOW_MS).dailyUsd).toBeGreaterThan(0);

    await service.close();
  });

  it("halts mid-batch on hard guardrail budget breach and on sudden host headroom pressure", async () => {
    const store = createTempStore();
    const accounts = [makeAccount({ id: "acc-1", maxConcurrency: 1 })];
    let simulatedDailySpend = 0;

    const guardrailsCfg: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      hardDailyUsd: 10,
      onBudgetExceeded: "block_non_free",
    };

    const spendAdapter: ProviderAdapter = {
      name: "spend-spike",
      supports: () => true,
      async complete(_acc, req) {
        // After the 1st item completes, spend jumps above hardDailyUsd!
        simulatedDailySpend = 15;
        return {
          ok: true,
          response: {
            id: "r1",
            model: req.model,
            content: "done",
            finishReason: "stop",
            usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          },
        };
      },
    };

    const grService = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([spendAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => guardrailsCfg,
      getCurrentSpend: () => ({ dailyUsd: simulatedDailySpend, monthlyUsd: simulatedDailySpend }),
      evaluateGuardrails: ({
        trafficClass = "background",
        nowMs = NOW_MS,
      }): GuardrailEvaluationResult =>
        evaluateGuardrails({
          accounts,
          config: guardrailsCfg,
          trafficClass,
          currentSpend: { dailyUsd: simulatedDailySpend, monthlyUsd: simulatedDailySpend },
          nowMs,
        }),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    const grRes = createMockRes();
    const grHelpers = makeHelpers({
      body: {
        items: [{ prompt: "item 1" }, { prompt: "item 2" }, { prompt: "item 3" }],
        maxConcurrency: 1,
      },
      adminAuthorized: true,
    });
    await grService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      grRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      grHelpers.helpers,
    );
    const grBody = grHelpers.getCapture()?.body as {
      results: Array<{ status: string }>;
      summary: { completedCount: number; skippedGuardrailCount: number; status: string };
    };
    expect(grBody.summary.completedCount).toBe(1);
    expect(grBody.summary.skippedGuardrailCount).toBe(2);
    expect(grBody.results[0]?.status).toBe("completed");
    expect(grBody.results[1]?.status).toBe("skipped_guardrail");
    expect(grBody.results[2]?.status).toBe("skipped_guardrail");
    await grService.close();

    // Now test sudden mid-batch host headroom denial
    let headroomChecks = 0;
    const hrService = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([spendAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: (): BatchHostHeadroomEvaluation => {
        headroomChecks += 1;
        if (headroomChecks >= 2) {
          return { admitted: false, reasons: ["Thermal/RAM pressure spike"] };
        }
        return { admitted: true, reasons: [] };
      },
      headroomRecheckEvery: 1,
      nowMs: () => NOW_MS,
    });

    const hrRes = createMockRes();
    const hrHelpers = makeHelpers({
      body: {
        items: [{ prompt: "a" }, { prompt: "b" }, { prompt: "c" }],
        maxConcurrency: 1,
      },
      adminAuthorized: true,
    });
    await hrService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      hrRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      hrHelpers.helpers,
    );
    const hrBody = hrHelpers.getCapture()?.body as {
      results: Array<{ status: string }>;
      summary: { completedCount: number; skippedHeadroomCount: number };
    };
    expect(hrBody.summary.completedCount).toBe(1);
    expect(hrBody.summary.skippedHeadroomCount).toBe(2);
    expect(hrBody.results[1]?.status).toBe("skipped_headroom");
    await hrService.close();
  });

  it("streams NDJSON events, enforces backpressure abort, handles failFast, and drains cleanly on close()", async () => {
    const store = createTempStore();
    const accounts = [makeAccount({ id: "acc-1", maxConcurrency: 2 })];
    let callNum = 0;

    const adapter: ProviderAdapter = {
      name: "ndjson-mock",
      supports: () => true,
      async complete(_acc, req) {
        callNum += 1;
        return {
          ok: true,
          response: {
            id: `n-${callNum}`,
            model: req.model,
            content: `answer-${callNum}`,
            finishReason: "stop",
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          },
        };
      },
    };

    const service = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([adapter]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    // 1. Happy NDJSON stream
    const streamRes = createMockRes();
    const streamHelpers = makeHelpers({
      body: {
        items: [
          { id: "s1", prompt: "one" },
          { id: "s2", prompt: "two" },
        ],
        stream: true,
        maxConcurrency: 2,
      },
      adminAuthorized: true,
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      streamRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      streamHelpers.helpers,
    );
    expect(streamRes.statusCode).toBe(200);
    expect(streamRes.headers["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(streamRes.headers["cache-control"]).toBe("no-store");
    expect(streamRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(streamRes.writableEnded).toBe(true);

    const lines = streamRes.bodyText
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; id?: string; completedCount?: number });
    expect(lines[0]?.type).toBe("start");
    expect(lines.filter((l) => l.type === "item")).toHaveLength(2);
    expect(lines[lines.length - 1]?.type).toBe("summary");
    expect(lines[lines.length - 1]?.completedCount).toBe(2);

    // 2. Backpressure abort (> 256 KiB queued in writableLength)
    const bpRes = createMockRes(300 * 1024);
    const bpHelpers = makeHelpers({
      body: { items: [{ prompt: "bp-1" }, { prompt: "bp-2" }], stream: true },
      adminAuthorized: true,
    });
    const beforeCalls = callNum;
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      bpRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      bpHelpers.helpers,
    );
    // Aborted on start write before dispatching any upstream completions!
    expect(callNum).toBe(beforeCalls);

    await service.close();

    // 3. close() aborts an in-flight slow batch cleanly and releases slots
    const slowAccounts = [makeAccount({ id: "slow-acc", maxConcurrency: 1 })];
    const slowReservations = new QuotaReservationBook();
    let startedResolve!: () => void;
    const startedPromise = new Promise<void>((r) => {
      startedResolve = r;
    });
    const slowAdapter: ProviderAdapter = {
      name: "slow-mock",
      supports: () => true,
      async complete(_acc, _req, signal) {
        startedResolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          ok: false,
          error: {
            accountId: "slow-acc",
            provider: "anthropic",
            message: "aborted",
            aborted: true,
          },
        };
      },
    };
    const slowService = createBatchService({
      accounts: slowAccounts,
      getAccounts: () => slowAccounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([slowAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: slowReservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    const slowRes = createMockRes();
    const slowHelpers = makeHelpers({
      body: { items: [{ prompt: "slow-1" }, { prompt: "slow-2" }], maxConcurrency: 1 },
      adminAuthorized: true,
    });
    const inFlight = slowService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      slowRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      slowHelpers.helpers,
    );
    await startedPromise;
    await slowService.close();
    await inFlight;
    expect(slowAccounts[0]?.activeTasks).toBe(0);
    expect(slowReservations.activeCount()).toBe(0);
  });

  it("supports failFast skipping, dryRun zero-mutation runs, and client-disconnect abort", async () => {
    const store = createTempStore();
    const accounts = [makeAccount({ id: "acc-ff", maxConcurrency: 1 })];
    let adapterCalls = 0;

    const failAdapter: ProviderAdapter = {
      name: "fail-first",
      supports: () => true,
      async complete() {
        adapterCalls += 1;
        return {
          ok: false,
          error: {
            accountId: "acc-ff",
            provider: "anthropic",
            message: `Upstream failure at /Users/alexsample/secret with ${makeSyntheticToken("hrgw_", ["err", "1234"])}`,
          },
        };
      },
    };

    const service = createBatchService({
      accounts,
      getAccounts: () => accounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([failAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      homeDir: "/Users/alexsample",
      nowMs: () => NOW_MS,
    });

    // 1. dryRun: true makes ZERO upstream calls
    const dryRes = createMockRes();
    const dryHelpers = makeHelpers({
      body: { items: [{ prompt: "d1" }, { prompt: "d2" }], dryRun: true },
      adminAuthorized: true,
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      dryRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      dryHelpers.helpers,
    );
    expect(dryHelpers.getCapture()?.status).toBe(200);
    expect(adapterCalls).toBe(0);
    const dryPayload = dryHelpers.getCapture()?.body as {
      summary: { dryRun: boolean; dryRunCount: number; status: string };
    };
    expect(dryPayload.summary.dryRun).toBe(true);
    expect(dryPayload.summary.dryRunCount).toBe(2);
    expect(dryPayload.summary.status).toBe("dry_run");

    // 2. failFast skips unstarted items and scrubs failure error message
    const ffRes = createMockRes();
    const ffHelpers = makeHelpers({
      body: {
        items: [{ prompt: "f1" }, { prompt: "f2" }, { prompt: "f3" }],
        maxConcurrency: 1,
        failFast: true,
      },
      adminAuthorized: true,
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      ffRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      ffHelpers.helpers,
    );
    const ffPayload = ffHelpers.getCapture()?.body as {
      results: Array<{ status: string; error?: string }>;
      summary: { failedCount: number; skippedFailFastCount: number };
    };
    expect(adapterCalls).toBe(1);
    expect(ffPayload.summary.failedCount).toBe(1);
    expect(ffPayload.summary.skippedFailFastCount).toBe(2);
    expect(ffPayload.results[0]?.status).toBe("failed");
    expect(ffPayload.results[0]?.error).not.toContain("alexsample");
    expect(ffPayload.results[0]?.error).not.toContain("hrgw_");
    expect(ffPayload.results[1]?.status).toBe("skipped_fail_fast");
    expect(ffPayload.results[2]?.status).toBe("skipped_fail_fast");

    // 3. Unexpected non-validation internal error returns generic 500 without leaking paths
    const brokenService = createBatchService({
      accounts,
      getAccounts: () => {
        throw new Error("EACCES: /Users/alexsample/.headrace/pool.json");
      },
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([failAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      homeDir: "/Users/alexsample",
      nowMs: () => NOW_MS,
    });
    const brokenRes = createMockRes();
    const brokenHelpers = makeHelpers({ body: { items: [{ prompt: "hi" }] } });
    await brokenService.handleHttpRequest(
      createMockReq("POST", "/api/batch/plan"),
      brokenRes.res,
      new URL("http://127.0.0.1:7842/api/batch/plan"),
      brokenHelpers.helpers,
    );
    expect(brokenHelpers.getCapture()?.status).toBe(500);
    expect(brokenHelpers.getCapture()?.body).toEqual({ error: "Internal server error." });
    expect(brokenHelpers.getCapture()?.headers["cache-control"]).toBe("no-store");
    await brokenService.close();

    // 4. Client disconnect on NDJSON stream aborts in-flight work and releases slots
    const dcAccounts = [makeAccount({ id: "acc-dc", maxConcurrency: 1 })];
    const dcReservations = new QuotaReservationBook();
    let dcStartedResolve!: () => void;
    const dcStarted = new Promise<void>((r) => {
      dcStartedResolve = r;
    });
    let dcCalls = 0;
    let dcSignalAborted = false;
    const dcAdapter: ProviderAdapter = {
      name: "dc-mock",
      supports: () => true,
      async complete(_acc, _req, signal) {
        dcCalls += 1;
        dcStartedResolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            dcSignalAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              dcSignalAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          ok: false,
          error: { accountId: "acc-dc", provider: "anthropic", message: "aborted", aborted: true },
        };
      },
    };
    const dcService = createBatchService({
      accounts: dcAccounts,
      getAccounts: () => dcAccounts,
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([dcAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: dcReservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });
    const dcRes = createMockRes();
    const dcHelpers = makeHelpers({
      body: {
        items: [{ prompt: "dc-1" }, { prompt: "dc-2" }],
        maxConcurrency: 1,
        stream: true,
      },
      adminAuthorized: true,
    });
    const dcRun = dcService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      dcRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      dcHelpers.helpers,
    );
    await dcStarted;
    dcRes.emitter.emit("close");
    await dcRun;
    expect(dcSignalAborted).toBe(true);
    expect(dcCalls).toBe(1);
    expect(dcAccounts[0]?.activeTasks).toBe(0);
    expect(dcReservations.activeCount()).toBe(0);
    await dcService.close();

    await service.close();
  });

  it("enforces per-item timeoutSec expiration with zero leaked slots/reservations, MAX_ACTIVE_BATCHES 429, and safe NDJSON write error handling", async () => {
    const store = createTempStore();

    // 1. Per-item timeoutSec=1 expiration -> status: "timed_out" + activeTasks === 0 & reservations === 0
    const timeoutAcc = makeAccount({ id: "acc-timeout", maxConcurrency: 1 });
    const timeoutReservations = new QuotaReservationBook();
    const timeoutAdapter: ProviderAdapter = {
      name: "hang-timeout",
      supports: () => true,
      async complete(_acc, _req, signal) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          ok: false,
          error: {
            accountId: "acc-timeout",
            provider: "anthropic",
            message: "aborted by timeout",
            aborted: true,
          },
        };
      },
    };
    const timeoutService = createBatchService({
      accounts: [timeoutAcc],
      getAccounts: () => [timeoutAcc],
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([timeoutAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: timeoutReservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    const timeoutRes = createMockRes();
    const timeoutHelpers = makeHelpers({
      body: {
        items: [{ id: "slow-job", prompt: "Hang past 1s" }],
        maxConcurrency: 1,
        timeoutSec: 1,
      },
      adminAuthorized: true,
    });
    await timeoutService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      timeoutRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      timeoutHelpers.helpers,
    );
    expect(timeoutHelpers.getCapture()?.status).toBe(200);
    const timeoutPayload = timeoutHelpers.getCapture()?.body as {
      results: Array<{ id: string; status: string; error?: string }>;
      summary: { timedOutCount: number; status: string };
    };
    expect(timeoutPayload.results[0]?.id).toBe("slow-job");
    expect(timeoutPayload.results[0]?.status).toBe("timed_out");
    expect(timeoutPayload.results[0]?.error).toMatch(/timed out/i);
    expect(timeoutPayload.summary.timedOutCount).toBe(1);
    expect(timeoutAcc.activeTasks).toBe(0);
    expect(timeoutReservations.activeCount()).toBe(0);
    expect(timeoutAcc.health).toBe("healthy");
    await timeoutService.close();

    // 2. MAX_ACTIVE_BATCHES (4) returns HTTP 429 on the 5th concurrent run
    const capAcc = makeAccount({ id: "acc-cap", maxConcurrency: 8 });
    const capReservations = new QuotaReservationBook();
    let releaseBatches!: () => void;
    const gate = new Promise<void>((r) => {
      releaseBatches = r;
    });
    let entered = 0;
    let allFourEntered!: () => void;
    const fourEnteredPromise = new Promise<void>((r) => {
      allFourEntered = r;
    });

    const gatedAdapter: ProviderAdapter = {
      name: "gated-concurrent",
      supports: () => true,
      async complete(_acc, req) {
        entered += 1;
        if (entered === 4) {
          allFourEntered();
        }
        await gate;
        return {
          ok: true,
          response: {
            id: `g-${entered}`,
            model: req.model,
            content: "ok",
            finishReason: "stop",
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          },
        };
      },
    };
    const capService = createBatchService({
      accounts: [capAcc],
      getAccounts: () => [capAcc],
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([gatedAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: capReservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    const activePromises: Array<Promise<boolean>> = [];
    const activeHelpersList: Array<ReturnType<typeof makeHelpers>> = [];
    for (let i = 0; i < 4; i += 1) {
      const r = createMockRes();
      const h = makeHelpers({
        body: { items: [{ id: `b-${i}`, prompt: `batch ${i}` }], maxConcurrency: 1 },
        adminAuthorized: true,
      });
      activeHelpersList.push(h);
      activePromises.push(
        capService.handleHttpRequest(
          createMockReq("POST", "/api/batch/run"),
          r.res,
          new URL("http://127.0.0.1:7842/api/batch/run"),
          h.helpers,
        ),
      );
    }
    await fourEnteredPromise;

    // 5th concurrent batch run is immediately rejected with HTTP 429
    const fifthRes = createMockRes();
    const fifthHelpers = makeHelpers({
      body: { items: [{ id: "b-5", prompt: "overflow batch" }], maxConcurrency: 1 },
      adminAuthorized: true,
    });
    await capService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      fifthRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      fifthHelpers.helpers,
    );
    expect(fifthHelpers.getCapture()?.status).toBe(429);
    expect(fifthHelpers.getCapture()?.headers["cache-control"]).toBe("no-store");
    expect(fifthHelpers.getCapture()?.headers["x-content-type-options"]).toBe("nosniff");
    expect(JSON.stringify(fifthHelpers.getCapture()?.body)).toMatch(
      /Maximum concurrent batch runs/i,
    );

    releaseBatches();
    await Promise.all(activePromises);
    for (const h of activeHelpersList) {
      expect(h.getCapture()?.status).toBe(200);
    }
    expect(capAcc.activeTasks).toBe(0);
    expect(capReservations.activeCount()).toBe(0);
    await capService.close();

    // 3. Throwing res.write inside emitNdjson after adapter completion NEVER triggers adapter failover!
    const writeErrAcc = makeAccount({
      id: "acc-write-err",
      maxConcurrency: 1,
      reliabilityScore: 0.99,
    });
    const writeErrReservations = new QuotaReservationBook();
    let writeErrAdapterCalls = 0;
    const okOnceAdapter: ProviderAdapter = {
      name: "ok-for-write-err",
      supports: () => true,
      async complete(_acc, req) {
        writeErrAdapterCalls += 1;
        return {
          ok: true,
          response: {
            id: `w-${writeErrAdapterCalls}`,
            model: req.model,
            content: "completed before write error",
            finishReason: "stop",
            usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
          },
        };
      },
    };
    const writeErrService = createBatchService({
      accounts: [writeErrAcc],
      getAccounts: () => [writeErrAcc],
      store,
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      adapters: new AdapterRegistry([okOnceAdapter]),
      pacer: new RequestPacer(),
      quotaReservations: writeErrReservations,
      trajectoryTracker: new QuotaTrajectoryTracker(),
      getProfile: () => null,
      getGuardrailsConfig: () => ({ schemaVersion: 1, enabled: false, onBudgetExceeded: "warn" }),
      getCurrentSpend: () => ({ dailyUsd: 0, monthlyUsd: 0 }),
      evaluateGuardrails: () => makeDisabledGuardrailEval(),
      getHostHeadroom: () => ({ admitted: true, reasons: [] }),
      nowMs: () => NOW_MS,
    });

    const throwRes = createMockRes();
    let writeCount = 0;
    const origWrite = throwRes.res.write.bind(throwRes.res);
    throwRes.res.write = ((chunk: string | Buffer) => {
      writeCount += 1;
      if (writeCount >= 2) {
        throw new Error("EPIPE: client socket closed");
      }
      return origWrite(chunk);
    }) as typeof throwRes.res.write;

    const throwHelpers = makeHelpers({
      body: {
        items: [
          { id: "w1", prompt: "first" },
          { id: "w2", prompt: "second" },
        ],
        maxConcurrency: 1,
        stream: true,
      },
      adminAuthorized: true,
    });
    await writeErrService.handleHttpRequest(
      createMockReq("POST", "/api/batch/run"),
      throwRes.res,
      new URL("http://127.0.0.1:7842/api/batch/run"),
      throwHelpers.helpers,
    );
    // Item 1 completed cleanly before res.write threw; item 2 was aborted/cancelled; account NEVER penalized!
    expect(writeErrAdapterCalls).toBe(1);
    expect(writeErrAcc.health).toBe("healthy");
    expect(writeErrAcc.reliabilityScore).toBeGreaterThanOrEqual(0.99);
    expect(writeErrAcc.activeTasks).toBe(0);
    expect(writeErrReservations.activeCount()).toBe(0);
    await writeErrService.close();
  });
});
