import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type BenchmarkPlan,
  type BenchmarkSuiteSummary,
  type GuardrailsConfig,
  HeadraceStore,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  RequestPacer,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BenchmarkHttpHelpers,
  type BenchmarkPromptExecutionInput,
  type BenchmarkPromptExecutionOutput,
  type BenchmarkRunHttpResponse,
  type BenchmarkService,
  MAX_ACTIVE_BENCHMARK_RUNS,
  MAX_BENCHMARK_BODY_BYTES,
  createBenchmarkService,
} from "../src/benchmarkService.js";
import { httpError } from "../src/httpError.js";

const NOW_MS = Date.parse("2026-12-31T18:00:00.000Z");
const FAKE_HOME = "/Users/alexsample";
const ADMIN_TOKEN = ["adm", "in-", "bench-", "tok-", "9182"].join("");

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const activeServices: BenchmarkService[] = [];

afterEach(async () => {
  while (activeServices.length > 0) {
    const svc = activeServices.pop();
    if (svc) {
      await svc.close();
    }
  }
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function synth(parts: readonly string[]): string {
  return parts.join("");
}

function createTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v22-bench-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  const burstResetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  const weeklyResetsAt = new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString();
  return {
    label: overrides.label ?? overrides.id,
    provider: overrides.provider ?? "anthropic",
    planName: overrides.planName ?? "Claude Max",
    billingKind: overrides.billingKind ?? "subscription",
    adapterKind: overrides.adapterKind ?? "mock",
    models: overrides.models ?? ["claude-sonnet-4-6"],
    maxConcurrency: overrides.maxConcurrency ?? 3,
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
          remainingFraction: 0.9,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.85,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

function makeStandardPool(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-main",
      label: "Claude Main",
      provider: "anthropic",
      billingKind: "subscription",
      models: ["claude-sonnet-4-6"],
      zeroDataRetention: true,
    }),
    makeAccount({
      id: "openai-main",
      label: "OpenAI Main",
      provider: "openai",
      planName: "OpenAI API",
      billingKind: "api_payg",
      models: ["gpt-5.2"],
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local",
      billingKind: "local_free",
      adapterKind: "ollama",
      models: ["qwen2.5-coder:32b"],
      zeroDataRetention: true,
    }),
  ];
}

function sendJsonImpl(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
    ...(extraHeaders ?? {}),
  };
  res.writeHead(statusCode, headers);
  res.end(payload);
}

interface TestServerHandle {
  url: string;
  server: http.Server;
  readBodySpy: ReturnType<typeof vi.fn>;
  adminAuthSpy: ReturnType<typeof vi.fn>;
  unhandledPaths: string[];
}

async function startBenchmarkHttpServer(
  service: BenchmarkService,
  options?: {
    adminToken?: string;
    omitAdminHelper?: boolean;
    booleanAdminHelper?: boolean;
    useInjectedReadBody?: boolean;
  },
): Promise<TestServerHandle> {
  const expectedAdmin = options?.adminToken ?? ADMIN_TOKEN;
  const unhandledPaths: string[] = [];

  const readBodySpy = vi.fn(
    async (req: IncomingMessage, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> => {
      const contentType =
        typeof req.headers["content-type"] === "string"
          ? req.headers["content-type"].trim().toLowerCase()
          : "";
      const hasCt = contentType.length > 0;
      if (hasCt && (contentType.split(";")[0]?.trim() ?? "") !== "application/json") {
        throw httpError(415, "Content-Type must be application/json.");
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          throw httpError(413, `Request body exceeds ${maxBytes}-byte limit.`);
        }
        if (!hasCt && buf.length > 0) {
          throw httpError(415, "Content-Type must be application/json.");
        }
        chunks.push(buf);
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Expected JSON object.");
        }
        return parsed as Record<string, unknown>;
      } catch {
        throw httpError(400, "Invalid JSON body.");
      }
    },
  );

  const adminAuthSpy = vi.fn((req: IncomingMessage, _res: ServerResponse): boolean | undefined => {
    const supplied =
      typeof req.headers["x-headrace-admin-token"] === "string"
        ? req.headers["x-headrace-admin-token"].trim()
        : "";
    if (options?.booleanAdminHelper) {
      return supplied === expectedAdmin;
    }
    if (supplied !== expectedAdmin) {
      throw httpError(403, "Admin token required.");
    }
    return undefined;
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const helpers: BenchmarkHttpHelpers = {
      sendJson: sendJsonImpl,
      ...(options?.useInjectedReadBody ? { readOptionalJsonBody: readBodySpy } : {}),
      ...(options?.omitAdminHelper ? {} : { assertPoolAdminAuthorized: adminAuthSpy }),
    };
    const handled = await service.handleHttpRequest(req, res, url, helpers);
    if (!handled) {
      unhandledPaths.push(url.pathname);
      sendJsonImpl(res, 404, { error: "Unmatched route" });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    server,
    readBodySpy,
    adminAuthSpy,
    unhandledPaths,
  };
}

function makePassingOutputForCase(caseId: string): BenchmarkPromptExecutionOutput {
  if (caseId === "cc-rate-limiter") {
    return {
      text: [
        "export function allowRequest(state: { tokens: number; lastRefillMs: number }, nowMs: number, capacity: number, refillPerSec: number) {",
        "  const elapsed = Math.max(0, (nowMs - state.lastRefillMs) / 1000);",
        "  const refilled = Math.min(capacity, state.tokens + elapsed * refillPerSec);",
        "  if (refilled < 1) return { allowed: false, nextTokens: refilled, lastRefillMs: nowMs };",
        "  return { allowed: true, nextTokens: refilled - 1, lastRefillMs: nowMs };",
        "}",
      ].join("\n"),
      promptTokens: 80,
      completionTokens: 110,
      totalTokens: 190,
      latencyMs: 120,
    };
  }
  if (caseId === "cc-merge-intervals") {
    return {
      text: [
        "export function mergeIntervals(intervals: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {",
        "  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);",
        "  const out: Array<[number, number]> = [];",
        "  for (const [s, e] of sorted) {",
        "    const prev = out[out.length - 1];",
        "    if (!prev || s > prev[1]) out.push([s, e]);",
        "    else prev[1] = Math.max(prev[1], e);",
        "  }",
        "  return out;",
        "}",
      ].join("\n"),
      promptTokens: 70,
      completionTokens: 100,
      totalTokens: 170,
      latencyMs: 95,
    };
  }
  if (caseId === "cc-safe-lookup-bugfix") {
    return {
      text: JSON.stringify({
        rootCause: "Plain object lookup traverses Object.prototype for inherited keys.",
        fix: "Use Map or Object.hasOwn(cache, key) with Object.create(null).",
        testCase: "lookup(cache, 'constructor') returns undefined when unset.",
      }),
      promptTokens: 60,
      completionTokens: 65,
      totalTokens: 125,
      latencyMs: 80,
    };
  }
  return {
    text: JSON.stringify({
      severity: "high",
      category: "rate_limit",
      immediateAction: "Apply jittered exponential backoff and shift traffic to healthy accounts.",
    }),
    promptTokens: 50,
    completionTokens: 45,
    totalTokens: 95,
    latencyMs: 60,
  };
}

function sendRawHttpRequest(options: {
  baseUrl: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  chunks?: string[];
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(options.path, options.baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method,
        headers: options.headers ?? {},
      },
      (res) => {
        const bufs: Buffer[] = [];
        res.on("data", (c) => bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(bufs).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    for (const chunk of options.chunks ?? []) {
      req.write(chunk);
    }
    req.end();
  });
}

describe("v2.2.0 Gateway Benchmark Service (/api/benchmarks)", () => {
  it("serves GET /api/benchmarks read-only with safe headers and rejects query params / wrong methods / unknown paths", async () => {
    const store = createTempStore();
    const executeSpy = vi.fn();
    const reservations = new QuotaReservationBook();
    const service = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store,
      quotaReservations: reservations,
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url, adminAuthSpy, unhandledPaths } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = (await res.json()) as {
      schemaVersion: number;
      suites: BenchmarkSuiteSummary[];
    };
    expect(body.schemaVersion).toBe(1);
    expect(body.suites.map((s) => s.id)).toEqual([
      "coding_correctness",
      "architecture_synthesis",
      "fast_triage_latency",
    ]);
    // Zero prompts exposed in suite listings.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("allowRequest(state");
    expect(serialized).not.toContain("systemPrompt");
    expect(executeSpy).not.toHaveBeenCalled();
    expect(adminAuthSpy).not.toHaveBeenCalled();
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
    expect(fs.existsSync(store.observationsPath)).toBe(false);

    // Reject unexpected query params, bare ?, prototype keys, and host-path keys.
    const secretQueryKey = synth(["sk-", "live_", "query", "998877"]);
    for (const badPath of [
      "/api/benchmarks?limit=5",
      "/api/benchmarks?",
      "/api/benchmarks?__proto__=1",
      "/api/benchmarks?cwd=/etc",
      `/api/benchmarks?${secretQueryKey}=1`,
      "/api/benchmarks?bad=%ZZ",
    ]) {
      const badRes = await fetch(`${url}${badPath}`);
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
      const errText = await badRes.text();
      expect(errText).not.toContain(secretQueryKey);
    }

    // Wrong method on /api/benchmarks -> 405 + Allow: GET
    const postList = await fetch(`${url}/api/benchmarks`, { method: "POST" });
    expect(postList.status).toBe(405);
    expect(postList.headers.get("allow")).toBe("GET");
    expect(postList.headers.get("cache-control")).toBe("no-store");

    // Wrong methods on /api/benchmarks/plan and /api/benchmarks/run -> 405 + Allow: POST
    const getPlan = await fetch(`${url}/api/benchmarks/plan`);
    expect(getPlan.status).toBe(405);
    expect(getPlan.headers.get("allow")).toBe("POST");

    const getRun = await fetch(`${url}/api/benchmarks/run`);
    expect(getRun.status).toBe(405);
    expect(getRun.headers.get("allow")).toBe("POST");

    // Unknown subpaths under /api/benchmarks/* -> static scrubbed 404 (never falls through)
    for (const unknownPath of [
      "/api/benchmarks/",
      "/api/benchmarks/unknown-route",
      `/api/benchmarks/${secretQueryKey}/probe`,
    ]) {
      const nfRes = await fetch(`${url}${unknownPath}`);
      expect(nfRes.status).toBe(404);
      expect(nfRes.headers.get("cache-control")).toBe("no-store");
      expect(nfRes.headers.get("x-content-type-options")).toBe("nosniff");
      const nfJson = (await nfRes.json()) as { error: string };
      expect(nfJson).toEqual({ error: "Benchmark endpoint not found." });
      expect(JSON.stringify(nfJson)).not.toContain(secretQueryKey);
    }

    // Unrelated path returns false and falls through to host server handler.
    const otherRes = await fetch(`${url}/api/unrelated`);
    expect(otherRes.status).toBe(404);
    expect(unhandledPaths).toContain("/api/unrelated");
  });

  it("handles POST /api/benchmarks/plan strictly read-only with guardrails, custom models, 413/415/400 validation", async () => {
    const store = createTempStore();
    const pool = makeStandardPool();
    const reservations = new QuotaReservationBook();
    const executeSpy = vi.fn();
    let guardrailsConfig: GuardrailsConfig | undefined;
    let spend = { dailyUsd: 0, monthlyUsd: 0 };

    const service = createBenchmarkService({
      getAccounts: () => pool,
      store,
      quotaReservations: reservations,
      getCustomModels: () => ({
        models: {
          "qwen2.5-coder:32b": {
            id: "qwen2.5-coder:32b",
            displayName: "Qwen2.5 Coder 32B",
            provider: "local",
            family: "open_weights",
            contextWindow: 32_768,
            capabilities: ["code"],
            paygBlendedCostPer1M: 0,
            latencyTier: 2,
          },
        },
        benchmarkPriors: {
          "qwen2.5-coder:32b": { backend_implementation: 0.84 },
        },
      }),
      getGuardrailsConfig: () => guardrailsConfig,
      getCurrentSpend: () => spend,
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url, adminAuthSpy } = await startBenchmarkHttpServer(service, {
      useInjectedReadBody: true,
    });

    // Standard auth only (adminAuthSpy never invoked), resolves Ollama ':' tag and ZDR policy.
    const planRes = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suiteId: "coding_correctness",
        targets: ["claude-main", "openai-main", "ollama:qwen2.5-coder:32b"],
        requireZeroDataRetention: true,
      }),
    });
    expect(planRes.status).toBe(200);
    expect(planRes.headers.get("cache-control")).toBe("no-store");
    expect(planRes.headers.get("x-content-type-options")).toBe("nosniff");
    const plan = (await planRes.json()) as BenchmarkPlan;
    expect(plan.schemaVersion).toBe(1);
    expect(plan.suite.id).toBe("coding_correctness");
    expect(plan.targets.map((t) => `${t.accountId}::${t.modelId}`)).toEqual([
      "claude-main::claude-sonnet-4-6",
      "ollama-local::qwen2.5-coder:32b",
    ]);
    // openai-main is non-ZDR so it must be disqualified.
    expect(plan.disqualified.some((d) => d.reasonCode === "zero_retention_required")).toBe(true);
    expect(adminAuthSpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
    expect(fs.existsSync(store.observationsPath)).toBe(false);

    // Guardrail hard budget breach blocks non-free targets during planning.
    guardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      onBudgetExceeded: "block_non_free",
      hardDailyUsd: 5,
      defaultReserveFloorPct: 15,
    };
    spend = { dailyUsd: 10, monthlyUsd: 10 };
    const blockedPlanRes = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main", "openai-main"],
      }),
    });
    expect(blockedPlanRes.status).toBe(200);
    const blockedPlan = (await blockedPlanRes.json()) as BenchmarkPlan;
    expect(blockedPlan.targets).toHaveLength(0);
    expect(blockedPlan.guardrailBlocked).toBe(true);
    expect(blockedPlan.disqualified.every((d) => d.reasonCode === "guardrail_budget_blocked")).toBe(
      true,
    );
    guardrailsConfig = undefined;

    // 415 on wrong Content-Type
    const badCt = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(badCt.status).toBe(415);
    expect(badCt.headers.get("cache-control")).toBe("no-store");

    // 415 on non-empty body with no Content-Type
    const missingCt = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      path: "/api/benchmarks/plan",
      chunks: ["{}"],
    });
    expect(missingCt.status).toBe(415);

    // 413 on oversized body (> 256 KiB) via Content-Length pre-check
    const hugeBody = `${" ".repeat(MAX_BENCHMARK_BODY_BYTES + 128)}{}`;
    const hugeRes = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      path: "/api/benchmarks/plan",
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(hugeBody, "utf8")),
      },
      chunks: [hugeBody],
    });
    expect(hugeRes.status).toBe(413);
    expect(hugeRes.headers["cache-control"]).toBe("no-store");

    // 413 on chunked streaming body without Content-Length (> 256 KiB)
    const halfChunk = " ".repeat(Math.ceil((MAX_BENCHMARK_BODY_BYTES + 64) / 2));
    const chunkedRes = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      path: "/api/benchmarks/plan",
      headers: {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      },
      chunks: [halfChunk, `${halfChunk}{}`],
    });
    expect(chunkedRes.status).toBe(413);

    // Exact 256 KiB boundary succeeds (200)
    const baseJson = JSON.stringify({ suiteId: "fast_triage_latency" });
    const exactBoundary = `${" ".repeat(MAX_BENCHMARK_BODY_BYTES - Buffer.byteLength(baseJson, "utf8"))}${baseJson}`;
    expect(Buffer.byteLength(exactBoundary, "utf8")).toBe(MAX_BENCHMARK_BODY_BYTES);
    const exactRes = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: exactBoundary,
    });
    expect(exactRes.status).toBe(200);

    // 400 on prototype pollution keys, unknown keys, forbidden keys, invalid JSON, out-of-range bounds
    for (const rawPayload of [
      '{"__proto__":{"polluted":true}}',
      '{"customSuite":{"constructor":{"prototype":{"x":1}}}}',
      '{"suiteId":"coding_correctness","regex":".*"}',
      '{"suiteId":"coding_correctness","cwd":"/tmp"}',
      '{"suiteId":"coding_correctness","timeoutSec":0}',
      '{"suiteId":"coding_correctness","timeoutSec":121}',
      '{"suiteId":"coding_correctness","timeoutSec":1.5}',
      '{"suiteId":"coding_correctness","maxTokens":4}',
      '{"suiteId":"coding_correctness","workspaceId":"../escape"}',
      "{not-json",
      "[]",
    ]) {
      const invalidRes = await fetch(`${url}/api/benchmarks/plan`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawPayload,
      });
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.headers.get("cache-control")).toBe("no-store");
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("enforces PRE-PARSE admin auth (403) on POST /api/benchmarks/run BEFORE 413, 415, and body parsing", async () => {
    const store = createTempStore();
    const executeSpy = vi.fn();
    const service = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store,
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url, readBodySpy } = await startBenchmarkHttpServer(service, {
      useInjectedReadBody: true,
    });

    // 1. Oversized (> 256 KiB) body WITHOUT admin token MUST return 403 BEFORE 413!
    const hugeBody = `${" ".repeat(MAX_BENCHMARK_BODY_BYTES + 2048)}{}`;
    const oversizedUnauth = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      path: "/api/benchmarks/run",
      headers: {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(hugeBody, "utf8")),
      },
      chunks: [hugeBody],
    });
    expect(oversizedUnauth.status).toBe(403);
    expect(oversizedUnauth.headers["cache-control"]).toBe("no-store");
    expect(oversizedUnauth.headers["x-content-type-options"]).toBe("nosniff");
    expect(readBodySpy).not.toHaveBeenCalled();

    // 2. Bad Content-Type WITHOUT admin token MUST return 403 BEFORE 415!
    const badCtUnauth = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not-json",
    });
    expect(badCtUnauth.status).toBe(403);
    expect(readBodySpy).not.toHaveBeenCalled();

    // 3. Wrong admin token returns 403 even on dryRun: true
    const wrongToken = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": synth(["wrong-", "tok-", "0000"]),
      },
      body: JSON.stringify({ suiteId: "coding_correctness", dryRun: true }),
    });
    expect(wrongToken.status).toBe(403);
    expect(readBodySpy).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();

    // 4. Fail-closed (403) when assertPoolAdminAuthorized helper is omitted altogether
    const { url: noAuthHelperUrl } = await startBenchmarkHttpServer(service, {
      omitAdminHelper: true,
    });
    const noHelperRes = await fetch(`${noAuthHelperUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suiteId: "coding_correctness", dryRun: true }),
    });
    expect(noHelperRes.status).toBe(403);

    // 5. Boolean-returning assertPoolAdminAuthorized helper returning false -> 403
    const { url: boolAuthUrl } = await startBenchmarkHttpServer(service, {
      booleanAdminHelper: true,
    });
    const boolDenied = await fetch(`${boolAuthUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suiteId: "coding_correctness", dryRun: true }),
    });
    expect(boolDenied.status).toBe(403);
  });

  it("supports dryRun: true with zero adapter calls, zero reservations, and skips store.appendObservation", async () => {
    const store = createTempStore();
    const appendSpy = vi.spyOn(store, "appendObservation");
    const reservations = new QuotaReservationBook();
    const reserveSpy = vi.spyOn(reservations, "reserveForTaskWeight");
    const executeSpy = vi.fn();

    const service = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store,
      quotaReservations: reservations,
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "coding_correctness",
        targets: ["claude-main", "ollama-local"],
        dryRun: true,
        recordCalibration: true,
        workspaceId: "ws-dryrun",
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const report = (await res.json()) as BenchmarkRunHttpResponse;
    expect(report.schemaVersion).toBe(1);
    expect(report.dryRun).toBe(true);
    expect(report.calibrationRecorded).toBe(false);
    expect(report.observationsRecorded).toBe(0);
    expect(report.totalExecutions).toBe(0);
    expect(report.caseResults).toEqual([]);
    expect(report.calibrationObservations).toEqual([]);
    expect(report.plan.targets).toHaveLength(2);
    expect(report.plan.totalInvocations).toBe(6);

    expect(executeSpy).not.toHaveBeenCalled();
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(appendSpy).not.toHaveBeenCalled();
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
    expect(service.getActiveRunCount()).toBe(0);
    expect(fs.existsSync(store.observationsPath)).toBe(false);
  });

  it("enforces MAX_ACTIVE_BENCHMARK_RUNS=2 -> 429 and releases active slots + reservations on error and timeout", async () => {
    expect(MAX_ACTIVE_BENCHMARK_RUNS).toBe(2);
    const store = createTempStore();
    const pool = [
      makeAccount({
        id: "claude-main",
        maxConcurrency: 4,
        models: ["claude-sonnet-4-6"],
      }),
    ];
    const reservations = new QuotaReservationBook();
    const releaseWaiters: Array<() => void> = [];
    let callNum = 0;

    const executePrompt = vi.fn(
      (input: BenchmarkPromptExecutionInput): Promise<BenchmarkPromptExecutionOutput> => {
        callNum += 1;
        const myCall = callNum;
        // Run 1 (call 1): holds until manually failed with an error.
        if (myCall === 1) {
          return new Promise<BenchmarkPromptExecutionOutput>((_resolve, reject) => {
            releaseWaiters.push(() => reject(new Error("Synthetic upstream 502 error")));
          });
        }
        // Run 2 (call 2): hangs forever until aborted by timeoutSec=1!
        if (myCall === 2) {
          return new Promise<BenchmarkPromptExecutionOutput>(() => {
            // Intentionally never settles to verify AbortController timeout + timer cleanup.
          });
        }
        // Run 4 (after slots free): resolves cleanly.
        return Promise.resolve(makePassingOutputForCase(input.caseSpec.id));
      },
    );

    const service = createBenchmarkService({
      getAccounts: () => pool,
      store,
      quotaReservations: reservations,
      executeBenchmarkPrompt: executePrompt,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const singleCaseSuite = {
      id: "slot-check-suite",
      name: "Slot Check Suite",
      taskClass: "bug_triage_debugging",
      cases: [
        {
          id: "slot-case-1",
          title: "Single Case",
          prompt: "Return JSON with severity, category, immediateAction.",
          assertions: [{ type: "json_object", requiredKeys: ["severity"] }],
        },
      ],
    };

    const run1Promise = fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        customSuite: singleCaseSuite,
        targets: ["claude-main"],
        timeoutSec: 10,
      }),
    });

    const run2Promise = fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        customSuite: singleCaseSuite,
        targets: ["claude-main"],
        timeoutSec: 1,
      }),
    });

    // Wait briefly until both live runs have entered executePrompt.
    const deadline = Date.now() + 2_000;
    while (executePrompt.mock.calls.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(service.getActiveRunCount()).toBe(2);
    expect(reservations.activeCount("claude-main", NOW_MS)).toBe(2);

    // 3rd concurrent authorized live run MUST get 429 Too Many Requests!
    const run3Res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        customSuite: singleCaseSuite,
        targets: ["claude-main"],
      }),
    });
    expect(run3Res.status).toBe(429);
    expect(run3Res.headers.get("cache-control")).toBe("no-store");

    // Unauthorized request while 2 runs are active STILL gets 403 BEFORE 429!
    const unauthWhileFull = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customSuite: singleCaseSuite, targets: ["claude-main"] }),
    });
    expect(unauthWhileFull.status).toBe(403);

    // Fail Run 1 via error; let Run 2 hit its 1-second timeout.
    releaseWaiters[0]?.();
    const [run1Res, run2Res] = await Promise.all([run1Promise, run2Promise]);

    expect(run1Res.status).toBe(200);
    const run1Body = (await run1Res.json()) as BenchmarkRunHttpResponse;
    expect(run1Body.caseResults[0]?.status).toBe("failed");

    expect(run2Res.status).toBe(200);
    const run2Body = (await run2Res.json()) as BenchmarkRunHttpResponse;
    expect(run2Body.caseResults[0]?.status).toBe("timed_out");
    expect(executePrompt.mock.calls[1]?.[0]?.signal.aborted).toBe(true);

    // ZERO leaked active run slots, ZERO leaked account activeTasks, ZERO leaked quota reservations!
    expect(service.getActiveRunCount()).toBe(0);
    expect(pool[0]?.activeTasks).toBe(0);
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);

    // A fresh live run now succeeds cleanly with 200!
    const run4Res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        customSuite: singleCaseSuite,
        targets: ["claude-main"],
      }),
    });
    expect(run4Res.status).toBe(200);
    const run4Body = (await run4Res.json()) as BenchmarkRunHttpResponse;
    expect(run4Body.caseResults[0]?.status).toBe("completed");
    expect(run4Body.caseResults[0]?.passed).toBe(true);
    expect(service.getActiveRunCount()).toBe(0);
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
  });

  it("executes live run, acquires/releases planGroup quota reservations, and persists calibration to eval-overrides.json only when recordCalibration: true", async () => {
    const store = createTempStore();
    const appendSpy = vi.spyOn(store, "appendObservation");
    const pool = [
      makeAccount({
        id: "claude-main",
        provider: "anthropic",
        planGroup: "anthropic:shared",
        billingKind: "subscription",
        models: ["claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "claude-sibling",
        provider: "anthropic",
        planGroup: "anthropic:shared",
        billingKind: "subscription",
        models: ["claude-opus-4-6"],
      }),
      makeAccount({
        id: "openai-main",
        provider: "openai",
        billingKind: "api_payg",
        models: ["gpt-5.2"],
      }),
    ];
    const reservations = new QuotaReservationBook();
    const seenMaxTokens: number[] = [];
    let sawActiveReservationInFlight = false;
    let sawSiblingReservationInFlight = false;

    const executePrompt = vi.fn(
      async (input: BenchmarkPromptExecutionInput): Promise<BenchmarkPromptExecutionOutput> => {
        seenMaxTokens.push(input.maxTokens);
        if (input.account.id === "claude-main") {
          if (reservations.activeCount("claude-main", NOW_MS) > 0) {
            sawActiveReservationInFlight = true;
          }
          if (reservations.activeCount("claude-sibling", NOW_MS) > 0) {
            sawSiblingReservationInFlight = true;
          }
        }
        return makePassingOutputForCase(input.caseSpec.id);
      },
    );

    const service = createBenchmarkService({
      getAccounts: () => pool,
      store,
      quotaReservations: reservations,
      executeBenchmarkPrompt: executePrompt,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    // 1. Live run with recordCalibration: false -> executes live, does NOT write eval-overrides.json
    const noCalRes = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main"],
        maxTokens: 192,
        recordCalibration: false,
      }),
    });
    expect(noCalRes.status).toBe(200);
    const noCalBody = (await noCalRes.json()) as BenchmarkRunHttpResponse;
    expect(noCalBody.calibrationRecorded).toBe(false);
    expect(noCalBody.observationsRecorded).toBe(0);
    expect(noCalBody.totalExecutions).toBe(3);
    expect(noCalBody.overallPassRate).toBe(1);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(store.observationsPath)).toBe(false);
    expect(sawActiveReservationInFlight).toBe(true);
    expect(sawSiblingReservationInFlight).toBe(true);
    expect(seenMaxTokens.every((m) => m === 192)).toBe(true);
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);

    // 2. Live run with recordCalibration: true + workspaceId -> writes eval-overrides.json via appendObservation
    const calRes = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "coding_correctness",
        targets: ["claude-main", "openai-main"],
        recordCalibration: true,
        workspaceId: "ws-bench-cal",
      }),
    });
    expect(calRes.status).toBe(200);
    const calBody = (await calRes.json()) as BenchmarkRunHttpResponse;
    expect(calBody.calibrationRecorded).toBe(true);
    expect(calBody.observationsRecorded).toBe(4); // 2 models x (backend_implementation + bug_triage_debugging)
    expect(calBody.workspaceId).toBe("ws-bench-cal");
    expect(calBody.totalExecutions).toBe(6);
    expect(calBody.overallPassRate).toBe(1);
    expect(calBody.winner).not.toBeNull();
    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(store.observationsPath)).toBe(true);
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);

    const persisted = store.loadObservations();
    expect(persisted).toHaveLength(4);
    expect(persisted.every((o) => o.workspaceId === "ws-bench-cal")).toBe(true);
    const claudeBackend = persisted.find(
      (o) => o.modelId === "claude-sonnet-4-6" && o.taskClass === "backend_implementation",
    );
    expect(claudeBackend).toBeDefined();
    expect(claudeBackend?.trials).toBe(2);
    expect(claudeBackend?.successes).toBe(2);

    // 3. Second calibrated run merges locked trials into eval-overrides.json rather than overwriting.
    const calRes2 = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "coding_correctness",
        targets: ["claude-main"],
        recordCalibration: true,
        workspaceId: "ws-bench-cal",
      }),
    });
    expect(calRes2.status).toBe(200);
    const merged = store.loadObservations();
    const claudeBackendMerged = merged.find(
      (o) => o.modelId === "claude-sonnet-4-6" && o.taskClass === "backend_implementation",
    );
    expect(claudeBackendMerged?.trials).toBe(4);
    expect(claudeBackendMerged?.successes).toBe(4);
  });

  it("blocks live runs with 503 on host headroom denial and 409 when zero targets are runnable", async () => {
    const store = createTempStore();
    const reservations = new QuotaReservationBook();
    const executeSpy = vi.fn();
    let headroomState: { admitted: boolean; reasons: string[] } = {
      admitted: false,
      reasons: [`High swap pressure on ${FAKE_HOME}/host`],
    };

    const service = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store,
      quotaReservations: reservations,
      checkHostHeadroom: () => headroomState,
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    // Host headroom denial -> 503 fail-closed, scrubbed reasons, zero executor calls.
    const blockedRes = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main"],
      }),
    });
    expect(blockedRes.status).toBe(503);
    expect(blockedRes.headers.get("cache-control")).toBe("no-store");
    const blockedJson = (await blockedRes.json()) as {
      error: string;
      headroomBlocked: boolean;
      reasons: string[];
    };
    expect(blockedJson.headroomBlocked).toBe(true);
    expect(JSON.stringify(blockedJson)).not.toContain(FAKE_HOME);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
    expect(service.getActiveRunCount()).toBe(0);

    // dryRun still succeeds when host headroom is denied!
    const dryWhileDenied = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main"],
        dryRun: true,
      }),
    });
    expect(dryWhileDenied.status).toBe(200);

    // Throwing checkHostHeadroom fails closed with 503 (never fails open).
    const throwingService = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store,
      quotaReservations: reservations,
      checkHostHeadroom: () => {
        throw new Error(`Probe crashed reading ${FAKE_HOME}/proc`);
      },
      executeBenchmarkPrompt: executeSpy,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(throwingService);
    const { url: throwingUrl } = await startBenchmarkHttpServer(throwingService);
    const throwRes = await fetch(`${throwingUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main"],
      }),
    });
    expect(throwRes.status).toBe(503);
    expect(await throwRes.text()).not.toContain(FAKE_HOME);
    expect(executeSpy).not.toHaveBeenCalled();

    // Headroom admitted, but zero runnable targets (non-ZDR account with ZDR required) -> 409
    headroomState = { admitted: true, reasons: [] };
    const noTargetsRes = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["openai-main"],
        requireZeroDataRetention: true,
      }),
    });
    expect(noTargetsRes.status).toBe(409);
    const noTargetsJson = (await noTargetsRes.json()) as {
      error: string;
      plan: BenchmarkPlan;
    };
    expect(noTargetsJson.plan.targets).toHaveLength(0);
    expect(noTargetsJson.plan.disqualified[0]?.reasonCode).toBe("zero_retention_required");
    expect(executeSpy).not.toHaveBeenCalled();
    expect(service.getActiveRunCount()).toBe(0);
  });

  it("guarantees ZERO prompt text, ZERO raw response text, and ZERO PII/secrets leak in HTTP JSON", async () => {
    const store = createTempStore();
    const promptCanary = synth(["PROMPT_", "CANARY_", "941827"]);
    const sysCanary = synth(["SYSPROMPT_", "CANARY_", "331920"]);
    const responseCanary = synth(["RAW_RESP_", "CANARY_", "774102"]);
    const secretTok = synth(["sk-", "live_", "bench", "8822", "9911", "4433"]);
    const bearerTok = synth(["hrgw_", "alpha", "7711", "beta", "9900"]);
    const piiEmail = synth(["j.doe", "@", "corp-secret", ".example"]);
    const homeFile = `${FAKE_HOME}/vault/keys.pem`;

    const customSuite = {
      id: "leak-guard-suite",
      name: `Leak Guard ${secretTok} ${piiEmail}`,
      description: `Check ${homeFile} and ${bearerTok}`,
      taskClass: "bug_triage_debugging",
      cases: [
        {
          id: "case-leak-ok",
          title: `Case OK ${piiEmail}`,
          systemPrompt: `System context ${sysCanary} ${secretTok}`,
          prompt: `Do not echo ${promptCanary} ${homeFile} ${secretTok}`,
          assertions: [
            { type: "contains", value: "OK_MARKER" },
            { type: "min_chars", value: 10 },
          ],
        },
        {
          id: "case-leak-err",
          title: `Case ERR ${homeFile}`,
          prompt: `Error trigger ${promptCanary}`,
          assertions: [{ type: "contains", value: "NEVER" }],
        },
      ],
    };

    const executePrompt = vi.fn(
      async (input: BenchmarkPromptExecutionInput): Promise<BenchmarkPromptExecutionOutput> => {
        if (input.caseSpec.id === "case-leak-ok") {
          return {
            text: `OK_MARKER ${responseCanary} ${secretTok} ${bearerTok} ${piiEmail} ${homeFile}`,
            promptTokens: 40,
            completionTokens: 35,
            totalTokens: 75,
            latencyMs: 55,
          };
        }
        throw new Error(
          `Upstream failure for ${piiEmail} token=${secretTok} auth=Bearer ${bearerTok} path=${homeFile}`,
        );
      },
    );

    const service = createBenchmarkService({
      getAccounts: () => [makeAccount({ id: "claude-main", models: ["claude-sonnet-4-6"] })],
      store,
      executeBenchmarkPrompt: executePrompt,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    // 1. Check /api/benchmarks/plan output
    const planRes = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customSuite, targets: ["claude-main"] }),
    });
    expect(planRes.status).toBe(200);
    const planText = await planRes.text();
    for (const forbidden of [
      promptCanary,
      sysCanary,
      responseCanary,
      secretTok,
      bearerTok,
      piiEmail,
      FAKE_HOME,
      "alexsample",
    ]) {
      expect(planText).not.toContain(forbidden);
    }

    // 2. Check /api/benchmarks/run live output
    const runRes = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        customSuite,
        targets: ["claude-main"],
        recordCalibration: false,
      }),
    });
    expect(runRes.status).toBe(200);
    const runText = await runRes.text();
    for (const forbidden of [
      promptCanary,
      sysCanary,
      responseCanary,
      secretTok,
      bearerTok,
      piiEmail,
      FAKE_HOME,
      "alexsample",
    ]) {
      expect(runText).not.toContain(forbidden);
    }

    const parsed = JSON.parse(runText) as BenchmarkRunHttpResponse;
    expect(parsed.caseResults).toHaveLength(2);
    expect(parsed.caseResults[0]?.status).toBe("completed");
    expect(parsed.caseResults[0]?.passed).toBe(true);
    expect(parsed.caseResults[1]?.status).toBe("failed");
    expect(parsed.caseResults[1]?.error).toContain("[REDACTED]");
    expect(parsed.caseResults[1]?.error).toContain("[redacted-email]");
    expect(parsed.caseResults[1]?.error).toContain("<redacted-path>");
  });

  it("supports AdapterRegistry fallback when executeBenchmarkPrompt is omitted and cleans up on close()", async () => {
    const store = createTempStore();
    const pool = [makeAccount({ id: "claude-main", models: ["claude-sonnet-4-6"] })];
    const reservations = new QuotaReservationBook();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const pacer = new RequestPacer();
    const trajectoryTracker = new QuotaTrajectoryTracker();

    const mockAdapter: ProviderAdapter = {
      name: "mock",
      supports: () => true,
      supportsClientTools: () => false,
      complete: vi.fn(async (_account, req) => ({
        ok: true as const,
        response: {
          id: "resp_1",
          model: req.model,
          content: JSON.stringify({
            severity: "medium",
            category: "auth",
            immediateAction: "Refresh OAuth credentials.",
          }),
          finishReason: "stop" as const,
          usage: { promptTokens: 45, completionTokens: 30, totalTokens: 75 },
        },
      })),
    };
    const adapters = new AdapterRegistry([mockAdapter]);

    const service = createBenchmarkService({
      getAccounts: () => pool,
      store,
      authBroker,
      adapters,
      pacer,
      quotaReservations: reservations,
      trajectoryTracker,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-main"],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BenchmarkRunHttpResponse;
    expect(body.totalExecutions).toBe(3);
    expect(body.overallPassRate).toBe(1);
    expect(reservations.activeCount(undefined, NOW_MS)).toBe(0);
    expect(service.getActiveRunCount()).toBe(0);

    // In-flight run is aborted cleanly on close() with zero leaked slots or quota reservations.
    const inflightPool = [makeAccount({ id: "claude-close", models: ["claude-sonnet-4-6"] })];
    const inflightReservations = new QuotaReservationBook();
    let capturedSignal: AbortSignal | undefined;
    let enteredExec = false;
    const inflightService = createBenchmarkService({
      getAccounts: () => inflightPool,
      store,
      quotaReservations: inflightReservations,
      executeBenchmarkPrompt: (input) => {
        enteredExec = true;
        capturedSignal = input.signal;
        return new Promise<BenchmarkPromptExecutionOutput>(() => {
          // Hang until close() aborts the run.
        });
      },
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(inflightService);
    const { url: inflightUrl } = await startBenchmarkHttpServer(inflightService);

    const inflightReq = fetch(`${inflightUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-close"],
        timeoutSec: 30,
      }),
    });

    const waitDeadline = Date.now() + 2_000;
    while (!enteredExec && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(enteredExec).toBe(true);
    expect(inflightService.getActiveRunCount()).toBe(1);
    expect(inflightReservations.activeCount("claude-close", NOW_MS)).toBe(1);

    await inflightService.close();
    const inflightRes = await inflightReq;
    expect(inflightRes.status).toBe(200);
    expect(capturedSignal?.aborted).toBe(true);
    expect(inflightService.getActiveRunCount()).toBe(0);
    expect(inflightPool[0]?.activeTasks).toBe(0);
    expect(inflightReservations.activeCount(undefined, NOW_MS)).toBe(0);

    // After close(), new POST requests return 503 cleanly.
    await service.close();
    const afterClose = await fetch(`${url}/api/benchmarks/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ suiteId: "fast_triage_latency" }),
    });
    expect(afterClose.status).toBe(503);
  });

  it("enforces account.maxConcurrency=1 across multiple targets sharing the same account", async () => {
    const store = createTempStore();
    const account = makeAccount({
      id: "codex-serial",
      provider: "openai",
      adapterKind: "codex_cli",
      models: ["gpt-6.3-astra", "gpt-6.1-sol"],
      maxConcurrency: 1,
    });
    let concurrentOnAccount = 0;
    let peakConcurrentOnAccount = 0;
    let peakActiveTasks = 0;

    const service = createBenchmarkService({
      getAccounts: () => [account],
      store,
      caseConcurrency: 4,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
      executeBenchmarkPrompt: async () => {
        concurrentOnAccount += 1;
        peakConcurrentOnAccount = Math.max(peakConcurrentOnAccount, concurrentOnAccount);
        peakActiveTasks = Math.max(peakActiveTasks, account.activeTasks);
        await new Promise((r) => setTimeout(r, 15));
        concurrentOnAccount -= 1;
        return {
          text: JSON.stringify({
            severity: "high",
            category: "incident",
            immediateAction: "Fail over cleanly.",
          }),
          promptTokens: 30,
          completionTokens: 20,
          totalTokens: 50,
          latencyMs: 15,
        };
      },
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["codex-serial:gpt-6.3-astra", "codex-serial:gpt-6.1-sol"],
      }),
    });
    expect(res.status).toBe(200);
    expect(peakConcurrentOnAccount).toBe(1);
    expect(peakActiveTasks).toBe(1);
    expect(account.activeTasks).toBe(0);
  });

  it("executes live benchmarks and persists accurate calibration for redacted-ID accounts (acct_*, UUID, 32-hex, OS username) without collisions or pool-lookup poisoning", async () => {
    const store = createTempStore();
    const uuidId = synth(["550e8400", "-", "e29b", "-", "41d4", "-", "a716", "-", "446655440000"]);
    const hexId = synth(["deadbeef", "cafebabe", "01234567", "89abcdef"]);
    const pool: AccountRecord[] = [
      makeAccount({
        id: "acct_openai_1",
        label: "OpenAI Org A",
        provider: "openai",
        models: ["gpt-5.3-codex"],
      }),
      makeAccount({
        id: "acct_openai_2",
        label: "OpenAI Org B",
        provider: "openai",
        models: ["gpt-5.3-codex"],
      }),
      makeAccount({
        id: "alexsample-claude",
        label: "Claude Host",
        provider: "anthropic",
        models: ["claude-sonnet-4-6"],
      }),
      makeAccount({
        id: uuidId,
        label: "Google UUID",
        provider: "google",
        models: ["gemini-2.5-pro"],
      }),
      makeAccount({
        id: hexId,
        label: "Local Hex",
        provider: "local",
        billingKind: "local_free",
        adapterKind: "ollama",
        models: ["qwen2.5-coder:32b"],
        quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
      }),
    ];

    const invokedRawAccounts: string[] = [];
    const executePrompt = vi.fn(
      async (input: BenchmarkPromptExecutionInput): Promise<BenchmarkPromptExecutionOutput> => {
        invokedRawAccounts.push(input.account.id);
        return makePassingOutputForCase(input.caseSpec.id);
      },
    );

    const service = createBenchmarkService({
      getAccounts: () => pool,
      store,
      executeBenchmarkPrompt: executePrompt,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        maxTargets: 5,
        recordCalibration: true,
      }),
    });
    expect(res.status).toBe(200);
    const rawJson = await res.text();
    for (const forbidden of ["acct_openai_1", "acct_openai_2", "alexsample", uuidId, hexId]) {
      expect(rawJson).not.toContain(forbidden);
    }

    const body = JSON.parse(rawJson) as BenchmarkRunHttpResponse;
    expect(body.plan.targets).toHaveLength(5);
    expect(body.plan.disqualified).toHaveLength(0);
    expect(body.scoreboard).toHaveLength(5);
    expect(body.totalExecutions).toBe(15);
    expect(body.overallPassRate).toBe(1);
    expect(body.caseResults.every((r) => r.status === "completed" && r.passed)).toBe(true);
    expect(body.calibrationRecorded).toBe(true);
    expect(new Set(invokedRawAccounts)).toEqual(
      new Set(["acct_openai_1", "acct_openai_2", "alexsample-claude", uuidId, hexId]),
    );

    const persisted = store.loadObservations();
    const codexObs = persisted.find((o) => o.modelId === "gpt-5.3-codex");
    expect(codexObs?.trials).toBe(6);
    expect(codexObs?.successes).toBe(6);
  });

  it("short-circuits remaining cases as skipped when an account becomes quarantined, rate-limited, pool-exhausted, or removed mid-run without compounding cooldowns or poisoning calibration", async () => {
    // 1. Mid-run auth_expired on Case 1 skips Cases 2..3 and subsequent targets sharing the account.
    const store = createTempStore();
    const authAccount = makeAccount({
      id: "claude-quarantine",
      provider: "anthropic",
      adapterKind: "mock",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
    });
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const recordErrorSpy = vi.spyOn(authBroker, "recordError");
    let adapterCalls = 0;

    const failingAdapter: ProviderAdapter = {
      name: "mock",
      supports: () => true,
      supportsClientTools: () => false,
      complete: vi.fn(async () => {
        adapterCalls += 1;
        return {
          ok: false as const,
          error: {
            code: "auth_expired" as const,
            status: 401,
            message: "HTTP 401 invalid_grant: refresh token expired",
          },
        };
      }),
    };

    const service = createBenchmarkService({
      getAccounts: () => [authAccount],
      store,
      authBroker,
      adapters: new AdapterRegistry([failingAdapter]),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(service);
    const { url } = await startBenchmarkHttpServer(service);

    const res = await fetch(`${url}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-quarantine:claude-sonnet-4-6", "claude-quarantine:claude-opus-4-6"],
        recordCalibration: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as BenchmarkRunHttpResponse;

    // Only Case 1 on Target 1 invoked the adapter; all 5 remaining cases were skipped!
    expect(adapterCalls).toBe(1);
    expect(recordErrorSpy).toHaveBeenCalledTimes(1);
    expect(authAccount.health).toBe("auth_expired");
    expect(body.caseResults).toHaveLength(6);
    expect(body.caseResults.filter((r) => r.status === "failed")).toHaveLength(1);
    expect(body.caseResults.filter((r) => r.status === "skipped")).toHaveLength(5);
    expect(
      body.caseResults
        .filter((r) => r.status === "skipped")
        .every((r) => r.error?.includes("auth_expired")),
    ).toBe(true);
    // Calibration records at most the 1 failed attempt, NEVER 5 repeated 0-success trials!
    const persisted = store.loadObservations();
    expect(persisted.reduce((sum, o) => sum + o.trials, 0)).toBe(1);

    // 2. Mid-run throttled_burst (HTTP 429) on Case 1 skips remaining cases & prevents cooldown compounding.
    const burstStore = createTempStore();
    const burstAccount = makeAccount({
      id: "openai-burst",
      provider: "openai",
      adapterKind: "mock",
      models: ["gpt-5.2"],
    });
    const burstBroker = new AuthBroker({ lockDir: burstStore.locksDir });
    let burstCalls = 0;
    const burstAdapter: ProviderAdapter = {
      name: "mock",
      supports: () => true,
      supportsClientTools: () => false,
      complete: vi.fn(async () => {
        burstCalls += 1;
        return {
          ok: false as const,
          error: {
            code: "rate_limit" as const,
            status: 429,
            retryAfterSec: 120,
            message: "HTTP 429 Too Many Requests",
          },
        };
      }),
    };
    const burstService = createBenchmarkService({
      getAccounts: () => [burstAccount],
      store: burstStore,
      authBroker: burstBroker,
      adapters: new AdapterRegistry([burstAdapter]),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(burstService);
    const { url: burstUrl } = await startBenchmarkHttpServer(burstService);
    const burstRes = await fetch(`${burstUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["openai-burst:gpt-5.2"],
      }),
    });
    expect(burstRes.status).toBe(200);
    const burstBody = (await burstRes.json()) as BenchmarkRunHttpResponse;
    expect(burstCalls).toBe(1);
    expect(burstAccount.health).toBe("throttled_burst");
    expect(burstBody.caseResults.filter((r) => r.status === "failed")).toHaveLength(1);
    expect(burstBody.caseResults.filter((r) => r.status === "skipped")).toHaveLength(2);

    // 3. Mid-run pool deletion skips remaining cases without recording calibration failures.
    const removedStore = createTempStore();
    const livePool = [makeAccount({ id: "ephemeral-acc", models: ["claude-sonnet-4-6"] })];
    let removedCalls = 0;
    const removedService = createBenchmarkService({
      getAccounts: () => livePool,
      store: removedStore,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
      executeBenchmarkPrompt: async (input) => {
        removedCalls += 1;
        // Remove the account from the live pool right after Case 1 completes.
        livePool.length = 0;
        return makePassingOutputForCase(input.caseSpec.id);
      },
    });
    activeServices.push(removedService);
    const { url: removedUrl } = await startBenchmarkHttpServer(removedService);
    const removedRes = await fetch(`${removedUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["ephemeral-acc"],
        recordCalibration: true,
      }),
    });
    expect(removedRes.status).toBe(200);
    const removedBody = (await removedRes.json()) as BenchmarkRunHttpResponse;
    expect(removedCalls).toBe(1);
    expect(removedBody.caseResults[0]?.status).toBe("completed");
    expect(removedBody.caseResults[1]?.status).toBe("skipped");
    expect(removedBody.caseResults[2]?.status).toBe("skipped");
    expect(removedBody.overallPassRate).toBe(1);
    expect(removedStore.loadObservations()[0]?.trials).toBe(1);
    expect(removedStore.loadObservations()[0]?.successes).toBe(1);

    // 4. Dual-pool isolation: exhausting pool '3p' mid-run skips remaining '3p' cases while sibling 'gemini' pool still runs.
    const dualStore = createTempStore();
    const dualAccount = makeAccount({
      id: "agy-dual",
      provider: "antigravity",
      adapterKind: "mock",
      models: ["claude-sonnet-4-6", "gemini-4-neon-high"],
      quotaPools: {
        "3p": { modelPatterns: ["claude-*"] },
        gemini: { modelPatterns: ["gemini-*"] },
      },
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.7,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.8,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3_600_000).toISOString(),
          },
        ],
      },
    });
    const dualBroker = new AuthBroker({ lockDir: dualStore.locksDir });
    const dualCallsByModel: Record<string, number> = {};
    const dualAdapter: ProviderAdapter = {
      name: "mock",
      supports: () => true,
      supportsClientTools: () => false,
      complete: vi.fn(async (_acc, req) => {
        dualCallsByModel[req.model] = (dualCallsByModel[req.model] ?? 0) + 1;
        if (req.model === "claude-sonnet-4-6") {
          return {
            ok: false as const,
            error: {
              code: "rate_limit" as const,
              status: 429,
              message: "HTTP 429 3p pool exhausted",
            },
          };
        }
        return {
          ok: true as const,
          response: {
            id: "resp_gemini",
            model: req.model,
            content: JSON.stringify({
              severity: "high",
              category: "incident",
              immediateAction: "Keep serving on healthy gemini pool.",
            }),
            finishReason: "stop" as const,
            usage: { promptTokens: 40, completionTokens: 30, totalTokens: 70 },
          },
        };
      }),
    };
    const dualService = createBenchmarkService({
      getAccounts: () => [dualAccount],
      store: dualStore,
      authBroker: dualBroker,
      adapters: new AdapterRegistry([dualAdapter]),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(dualService);
    const { url: dualUrl } = await startBenchmarkHttpServer(dualService);
    const dualRes = await fetch(`${dualUrl}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["agy-dual:claude-sonnet-4-6", "agy-dual:gemini-4-neon-high"],
      }),
    });
    expect(dualRes.status).toBe(200);
    const dualBody = (await dualRes.json()) as BenchmarkRunHttpResponse;
    expect(dualCallsByModel["claude-sonnet-4-6"]).toBe(1);
    expect(dualCallsByModel["gemini-4-neon-high"]).toBe(3);
    expect(
      dualBody.caseResults.filter(
        (r) => r.modelId === "claude-sonnet-4-6" && r.status === "skipped",
      ),
    ).toHaveLength(2);
    expect(
      dualBody.caseResults.filter((r) => r.modelId === "gemini-4-neon-high" && r.passed),
    ).toHaveLength(3);
  });

  it("paces before acquiring quotaReservations so low burst headroom (0.08 medium / 0.15 heavy) does not self-exhaust, scopes sibling reservations by provider, enforces missing Content-Type via createBoundedReqView, and refuses symlinked eval-overrides.json", async () => {
    // 1. Live adapters + pacer + quotaReservations at burst_5h=0.08 (medium) and 0.15 (heavy):
    //    must NOT self-exhaust in postPaceAvail, must keep activeTasks held during pacing,
    //    must only reserve same-provider planGroup siblings, and must rebind refreshed account objects.
    for (const scenario of [
      { label: "medium@0.08", weight: "medium" as const, remainingFraction: 0.08 },
      { label: "heavy@0.15", weight: "heavy" as const, remainingFraction: 0.15 },
    ]) {
      const store = createTempStore();
      const burstResetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
      const makeScenarioAccounts = () => [
        makeAccount({
          id: "claude-low-burst",
          provider: "anthropic",
          planGroup: "shared-team",
          billingKind: "subscription",
          models: ["claude-sonnet-4-6"],
          quota: {
            capturedAt: new Date(NOW_MS).toISOString(),
            source: "mock",
            windows: [
              {
                kind: "burst_5h",
                remainingFraction: scenario.remainingFraction,
                windowDurationMs: 5 * 3_600_000,
                resetsAt: burstResetsAt,
              },
            ],
          },
        }),
        makeAccount({
          id: "claude-same-provider-sibling",
          provider: "anthropic",
          planGroup: "shared-team",
          billingKind: "subscription",
          models: ["claude-opus-4-6"],
        }),
        makeAccount({
          id: "openai-diff-provider-same-pg",
          provider: "openai",
          planGroup: "shared-team",
          billingKind: "subscription",
          models: ["gpt-5.2"],
        }),
      ];

      let livePool = makeScenarioAccounts();
      const reservations = new QuotaReservationBook();
      const authBroker = new AuthBroker({ lockDir: store.locksDir });
      const pacer = new RequestPacer();

      let sawActiveSlotDuringPace = false;
      let sawZeroResDuringPace = false;
      let sawPrimaryResDuringComplete = false;
      let sawSameProviderSiblingResDuringComplete = false;
      let sawDiffProviderSiblingResDuringComplete = false;
      let sawReboundAccountInComplete = false;
      let reboundAccountRef: AccountRecord | undefined;

      vi.spyOn(pacer, "waitForSlot").mockImplementation(async (acc) => {
        if (acc.activeTasks >= 1) sawActiveSlotDuringPace = true;
        if (reservations.activeCount(acc.id, NOW_MS) === 0) sawZeroResDuringPace = true;
        // Replace pool array with a fresh account object to verify postPaceAvail rebinding.
        const refreshed = makeScenarioAccounts();
        reboundAccountRef = refreshed[0];
        livePool = refreshed;
      });

      const mockAdapter: ProviderAdapter = {
        name: "mock",
        supports: () => true,
        supportsClientTools: () => false,
        complete: vi.fn(async (acc, req) => {
          if (reservations.activeCount(acc.id, NOW_MS) > 0) {
            sawPrimaryResDuringComplete = true;
          }
          if (reservations.activeCount("claude-same-provider-sibling", NOW_MS) > 0) {
            sawSameProviderSiblingResDuringComplete = true;
          }
          if (reservations.activeCount("openai-diff-provider-same-pg", NOW_MS) > 0) {
            sawDiffProviderSiblingResDuringComplete = true;
          }
          if (reboundAccountRef && acc === reboundAccountRef) {
            sawReboundAccountInComplete = true;
          }
          return {
            ok: true as const,
            response: {
              id: `resp_${scenario.label}`,
              model: req.model,
              content: JSON.stringify({
                severity: "high",
                category: "quota",
                immediateAction: "Keep serving without false self-exhaustion.",
              }),
              finishReason: "stop" as const,
              usage: { promptTokens: 40, completionTokens: 25, totalTokens: 65 },
            },
          };
        }),
      };

      const service = createBenchmarkService({
        getAccounts: () => livePool,
        store,
        authBroker,
        adapters: new AdapterRegistry([mockAdapter]),
        pacer,
        quotaReservations: reservations,
        homeDir: FAKE_HOME,
        nowMs: () => NOW_MS,
      });
      activeServices.push(service);
      const { url } = await startBenchmarkHttpServer(service);

      const res = await fetch(`${url}/api/benchmarks/run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": ADMIN_TOKEN,
        },
        body: JSON.stringify({
          suiteId: "fast_triage_latency",
          targets: ["claude-low-burst"],
          weight: scenario.weight,
        }),
      });
      expect(res.status, scenario.label).toBe(200);
      const body = (await res.json()) as BenchmarkRunHttpResponse;
      expect(body.totalExecutions, scenario.label).toBe(3);
      expect(
        body.caseResults.every((r) => r.status === "completed" && r.passed),
        scenario.label,
      ).toBe(true);
      expect(body.overallPassRate, scenario.label).toBe(1);
      expect(sawActiveSlotDuringPace, scenario.label).toBe(true);
      expect(sawZeroResDuringPace, scenario.label).toBe(true);
      expect(sawPrimaryResDuringComplete, scenario.label).toBe(true);
      expect(sawSameProviderSiblingResDuringComplete, scenario.label).toBe(true);
      expect(sawDiffProviderSiblingResDuringComplete, scenario.label).toBe(false);
      expect(sawReboundAccountInComplete, scenario.label).toBe(true);
      expect(reservations.activeCount(undefined, NOW_MS), scenario.label).toBe(0);
      expect(livePool[0]?.activeTasks, scenario.label).toBe(0);
    }

    // 2. createBoundedReqView enforces missing Content-Type on non-empty bodies even if
    //    an injected readJsonBody helper ignores Content-Type checks.
    const ctStore = createTempStore();
    const ctService = createBenchmarkService({
      getAccounts: () => makeStandardPool(),
      store: ctStore,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(ctService);
    const permissiveReadJsonBody = vi.fn(
      async (req: IncomingMessage): Promise<Record<string, unknown>> => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      },
    );
    const ctServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      await ctService.handleHttpRequest(req, res, url, {
        sendJson: sendJsonImpl,
        readJsonBody: permissiveReadJsonBody,
      });
    });
    await new Promise<void>((resolve) => ctServer.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(ctServer);
    const ctPort = (ctServer.address() as AddressInfo).port;

    const missingCtStatus = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: ctPort,
            path: "/api/benchmarks/plan",
            method: "POST",
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.from(c)));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ suiteId: "fast_triage_latency" }));
      },
    );
    expect(missingCtStatus.status).toBe(415);
    expect(missingCtStatus.body).toContain("Content-Type must be application/json");

    // Empty body without Content-Type still succeeds through the same injected helper.
    const emptyNoCtStatus = await new Promise<{ status: number }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: ctPort,
          path: "/api/benchmarks/plan",
          method: "POST",
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(emptyNoCtStatus.status).toBe(200);

    // 3. Symlinked eval-overrides.json negative tests:
    //    (a) Pre-existing symlink fails closed with generic 500 and zero host path leak.
    const symStoreA = createTempStore();
    const decoyA = path.join(symStoreA.homeDir, "decoy-eval-a.json");
    fs.writeFileSync(decoyA, '[{"sentinel":"keep-a"}]', "utf8");
    fs.symlinkSync(decoyA, symStoreA.observationsPath);

    const symServiceA = createBenchmarkService({
      getAccounts: () => [makeAccount({ id: "claude-sym-a", models: ["claude-sonnet-4-6"] })],
      store: symStoreA,
      executeBenchmarkPrompt: async (input) => makePassingOutputForCase(input.caseSpec.id),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(symServiceA);
    const { url: symUrlA } = await startBenchmarkHttpServer(symServiceA);
    const symResA = await fetch(`${symUrlA}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-sym-a"],
        recordCalibration: true,
      }),
    });
    expect(symResA.status).toBe(500);
    expect(symResA.headers.get("x-content-type-options")).toBe("nosniff");
    const symBodyA = (await symResA.json()) as { error: string };
    expect(symBodyA.error).toBe("Internal server error.");
    expect(symBodyA.error).not.toContain(symStoreA.homeDir);
    expect(symBodyA.error).not.toContain("decoy-eval-a");
    expect(fs.readFileSync(decoyA, "utf8")).toBe('[{"sentinel":"keep-a"}]');

    //    (b) Symlinked eval-overrides.json hit on appendObservation (with cached observations reader)
    //        refuses write, preserves decoy target, sets calibrationRecorded=false, and scrubs paths.
    const symStoreB = createTempStore();
    const decoyB = path.join(symStoreB.homeDir, "decoy-eval-b.json");
    fs.writeFileSync(decoyB, '[{"sentinel":"keep-b"}]', "utf8");
    fs.symlinkSync(decoyB, symStoreB.observationsPath);

    const symServiceB = createBenchmarkService({
      getAccounts: () => [makeAccount({ id: "claude-sym-b", models: ["claude-sonnet-4-6"] })],
      store: symStoreB,
      getObservations: () => [],
      executeBenchmarkPrompt: async (input) => makePassingOutputForCase(input.caseSpec.id),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    activeServices.push(symServiceB);
    const { url: symUrlB } = await startBenchmarkHttpServer(symServiceB);
    const symResB = await fetch(`${symUrlB}/api/benchmarks/run`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-admin-token": ADMIN_TOKEN,
      },
      body: JSON.stringify({
        suiteId: "fast_triage_latency",
        targets: ["claude-sym-b"],
        recordCalibration: true,
      }),
    });
    expect(symResB.status).toBe(200);
    const symBodyB = (await symResB.json()) as BenchmarkRunHttpResponse;
    expect(symBodyB.calibrationRecorded).toBe(false);
    expect(symBodyB.observationsRecorded).toBe(0);
    expect(symBodyB.advisories.some((a) => /Calibration persistence failed/i.test(a))).toBe(true);
    const symBodyBJson = JSON.stringify(symBodyB);
    expect(symBodyBJson).not.toContain(symStoreB.homeDir);
    expect(symBodyBJson).not.toContain("decoy-eval-b");
    expect(fs.readFileSync(decoyB, "utf8")).toBe('[{"sentinel":"keep-b"}]');
  });
});
