import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type AuthHealthSupervisorReport,
  type EfficiencyReport,
  type GuardrailsConfig,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type NotificationsConfig,
  PLAYBOOK_FAILOVER_ALERT_RULE_ID,
  PLAYBOOK_IDS,
  type PlaybookApplyResult,
  PlaybookError,
  type PlaybookPreview,
  type PlaybooksOverview,
  buildAuthHealthReport,
  loadGuardrailsConfig,
  loadNotificationsConfig,
  saveGuardrailsConfig,
  saveNotificationsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DrillReadinessSummary } from "../src/drillService.js";
import { httpError } from "../src/httpError.js";
import {
  MAX_PLAYBOOK_BODY_BYTES,
  type PlaybooksHttpHelpers,
  type PlaybooksService,
  type PlaybooksServiceDeps,
  createPlaybooksService,
} from "../src/playbooksService.js";

const NOW_MS = Date.parse("2026-12-31T14:00:00.000Z");
const FAKE_HOME = ["/Users", "alexsample"].join("/");

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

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

function joinChunks(chunks: readonly string[], sep = ""): string {
  return chunks.join(sep);
}

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v22-pb-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeAdminToken(): string {
  return joinChunks(["adm", "pb", "tok", "9942"], "-");
}

function makeSlackWebhookUrl(tag = "cli1"): { url: string; secretToken: string } {
  const secretToken = joinChunks(["secHook", tag, "7788"], "_");
  const url = joinChunks(
    ["https://hooks", ".slack.com", "/services/", "T445566/", "B778899/", secretToken],
    "",
  );
  return { url, secretToken };
}

function makeSyntheticApiKey(): string {
  return joinChunks(["sk", "live", "pbtest", "4488"], "_");
}

function makeSyntheticGatewayToken(): string {
  return joinChunks(["hrgw", "leak", "pb", "5599"], "_");
}

function makeSyntheticEmail(): string {
  return joinChunks(["alex.sample", "corp-example", "com"], ".").replace(
    "alex.sample.",
    "alex.sample@",
  );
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
    models: overrides.models ?? ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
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
          remainingFraction: 0.72,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.7,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: weeklyResetsAt,
        },
      ],
    },
    ...overrides,
  };
}

function makeHardenedPool(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-primary",
      label: "Claude Primary",
      provider: "anthropic",
      planGroup: "anthropic:team-a",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
    }),
    makeAccount({
      id: "codex-primary",
      label: "Codex Primary",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:team-b",
      models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
    }),
    makeAccount({
      id: "gemini-primary",
      label: "Gemini Primary",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:team-c",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [],
      },
    }),
  ];
}

function makeFastBurnPool(): AccountRecord[] {
  return [
    makeAccount({
      id: "claude-burn",
      label: "Claude Fast Burn",
      provider: "anthropic",
      planGroup: "anthropic:team-a",
      health: "healthy",
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.08,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 4 * 3_600_000).toISOString(),
          },
          {
            kind: "weekly",
            remainingFraction: 0.12,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 5 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    }),
    makeAccount({
      id: "codex-exhausted",
      label: "Codex Exhausted",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:team-b",
      models: ["gpt-5.4", "gpt-5.3-codex"],
      health: "throttled_burst",
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(NOW_MS + 3 * 3_600_000).toISOString(),
          },
        ],
      },
    }),
    makeAccount({
      id: "gemini-surplus",
      label: "Gemini Surplus",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:team-c",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.92,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(NOW_MS + 5 * 3_600_000).toISOString(),
          },
        ],
      },
    }),
    makeAccount({
      id: "claude-expired",
      label: "Claude Expired",
      provider: "anthropic",
      planGroup: "anthropic:team-d",
      health: "auth_expired",
      lastHealthMessage: "OAuth refresh token expired",
    }),
  ];
}

async function startPlaybooksHttpServer(
  service: PlaybooksService,
  opts: {
    adminToken?: string;
    adminAuthStyle?: "throw" | "return_false_silent" | "return_false_send" | "omit";
    useLegacyAdminKey?: boolean;
    onReadBody?: () => void;
    omitReadBodyHelper?: boolean;
    useFiveArgOverload?: boolean;
  } = {},
): Promise<{ url: string; server: http.Server }> {
  const adminToken = opts.adminToken ?? makeAdminToken();

  const sendJson: PlaybooksHttpHelpers["sendJson"] = (res, statusCode, body, extraHeaders) => {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload, "utf8"),
      ...extraHeaders,
    });
    res.end(payload);
  };

  const readOptionalJsonBody = async (
    req: IncomingMessage,
    maxBytes = 1024 * 1024,
  ): Promise<Record<string, unknown>> => {
    opts.onReadBody?.();
    const rawCt = req.headers["content-type"];
    const hasCt = typeof rawCt === "string" && rawCt.trim().length > 0;
    if (hasCt) {
      const mediaType = rawCt.trim().toLowerCase().split(";")[0]?.trim() ?? "";
      if (mediaType !== "application/json") {
        throw httpError(415, "Content-Type must be application/json.");
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        throw httpError(413, `Body exceeds ${maxBytes}-byte limit.`);
      }
      if (!hasCt && buf.byteLength > 0) {
        throw httpError(415, "Content-Type must be application/json.");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks, total).toString("utf8").trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw httpError(400, "Expected JSON object payload.");
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      if (typeof (err as { statusCode?: unknown })?.statusCode === "number") throw err;
      throw httpError(400, "Invalid JSON body.");
    }
  };

  const adminChecker = (req: IncomingMessage, res: ServerResponse): boolean => {
    const supplied =
      typeof req.headers["x-headrace-admin-token"] === "string"
        ? req.headers["x-headrace-admin-token"].trim()
        : "";
    if (supplied === adminToken) {
      return true;
    }
    if (opts.adminAuthStyle === "return_false_silent") {
      return false;
    }
    if (opts.adminAuthStyle === "return_false_send") {
      sendJson(
        res,
        403,
        { error: "Pool admin token missing or invalid." },
        { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      );
      return false;
    }
    throw httpError(403, "Pool administration requires a valid X-Headrace-Admin-Token header.");
  };

  const helpers: PlaybooksHttpHelpers = {
    sendJson,
    ...(opts.omitReadBodyHelper
      ? {}
      : {
          readJsonBody: readOptionalJsonBody,
          readOptionalJsonBody,
        }),
    ...(opts.adminAuthStyle === "omit"
      ? {}
      : opts.useLegacyAdminKey
        ? { assertAdminAuthorized: adminChecker }
        : { assertPoolAdminAuthorized: adminChecker }),
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = opts.useFiveArgOverload
        ? await service.handleHttpRequest(req, res, url.pathname, url, helpers)
        : await service.handleHttpRequest(req, res, url, helpers);
      if (!handled) {
        sendJson(res, 404, { error: "Unhandled route fallback." });
      }
    } catch (err) {
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : 500;
      sendJson(res, status, {
        error: status < 500 && err instanceof Error ? err.message : "Internal server error.",
      });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server.");
  }
  openServers.push(server);
  return { url: `http://127.0.0.1:${addr.port}`, server };
}

function sendRawHttpRequest(params: {
  baseUrl: string;
  method: string;
  rawPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const parsed = new URL(params.baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        method: params.method,
        path: params.rawPath,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (params.body !== undefined) {
      req.write(params.body);
    }
    req.end();
  });
}

function assertSafeHeaders(headers: Headers | http.IncomingHttpHeaders): void {
  if (headers instanceof Headers) {
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  } else {
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["x-content-type-options"]).toBe("nosniff");
  }
}

describe("v2.2.0 Phase 3 — Gateway Playbooks Service", () => {
  it("GET /api/playbooks evaluates live gateway state read-only with SAFE_HEADERS and strict empty query validation", async () => {
    const store = makeTempStore();
    const accounts = makeFastBurnPool();
    const getLocalTelemetry = vi.fn().mockResolvedValue({
      capturedAt: new Date(NOW_MS).toISOString(),
      providers: [],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    } satisfies LocalTelemetrySnapshot);
    const getEfficiencyReport = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      capturedAt: new Date(NOW_MS).toISOString(),
      hours: 24,
      totals: {
        turns: 12,
        inputTokens: 96_000,
        outputTokens: 12_000,
        cacheReadTokens: 18_000,
        cacheCreationTokens: 6_000,
        totalPromptInputTokens: 120_000,
        cacheHitRatio: 0.15,
        cacheHitPct: 15.0,
        grossCacheSavingsUsd: 0.4,
        cacheCreationOverheadUsd: 0.6,
        netCacheSavingsUsd: -0.2,
        uncachedInputCostUsd: 3.5,
        estimatedUncachedWasteUsd: 3.25,
        ledgerRoutedTokens: 0,
        ledgerAvoidedPaygUsd: 0,
      },
      byTool: [],
      byModel: [],
      stickyRouting: {
        trackedSessions: 4,
        evaluatedRequests: 12,
        stickyHits: 6,
        stickySwitches: 5,
        newSessions: 1,
        hitRate: 0.5,
        hitRatePct: 50,
        source: "gateway_live",
      },
      hotspots: [],
      advisories: [],
    } satisfies EfficiencyReport);
    const getAuthHealth = vi.fn().mockResolvedValue(
      buildAuthHealthReport({
        accounts,
        nowMs: NOW_MS,
        homeDir: FAKE_HOME,
      }) satisfies AuthHealthSupervisorReport,
    );

    const svc = createPlaybooksService({
      store,
      getAccounts: () => accounts,
      getLocalTelemetry,
      efficiencyService: { getEfficiencyReport },
      authHealthService: { getHealthPayload: getAuthHealth },
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    const { url } = await startPlaybooksHttpServer(svc);

    // 1. Valid GET /api/playbooks returns 200 with all 6 playbooks + SAFE_HEADERS
    const res = await fetch(`${url}/api/playbooks`);
    expect(res.status).toBe(200);
    assertSafeHeaders(res.headers);
    const overview = (await res.json()) as PlaybooksOverview;
    expect(overview.schemaVersion).toBe(1);
    expect(overview.total).toBe(PLAYBOOK_IDS.length);
    expect(overview.playbooks.map((p) => p.id)).toEqual([...PLAYBOOK_IDS]);
    expect(overview.autoApplicable).toBeGreaterThanOrEqual(2);

    const burnPb = overview.playbooks.find((p) => p.id === "mitigate_burn_fast");
    expect(burnPb?.status).toBe("applicable");
    expect(burnPb?.canApply).toBe(true);

    const spofPb = overview.playbooks.find((p) => p.id === "close_failover_spof");
    expect(spofPb?.status).toBe("applicable");
    expect(spofPb?.canApply).toBe(true);

    const authPb = overview.playbooks.find((p) => p.id === "remediate_auth_expiry");
    expect(authPb?.status).toBe("manual_only");
    expect(authPb?.canApply).toBe(false);

    const cachePb = overview.playbooks.find((p) => p.id === "boost_cache_efficiency");
    expect(cachePb?.status).toBe("advisory_only");
    expect(cachePb?.canApply).toBe(false);

    // Strictly read-only flags enforced on sub-services & zero disk mutations
    expect(getLocalTelemetry).toHaveBeenCalledWith(NOW_MS, {
      windowHours: 24,
      forceRefresh: false,
    });
    expect(getEfficiencyReport).toHaveBeenCalledWith(
      expect.objectContaining({ refresh: false, nowMs: NOW_MS }),
    );
    expect(getAuthHealth).toHaveBeenCalledWith({ refresh: false, nowMs: NOW_MS });
    expect(fs.existsSync(store.guardrailsPath)).toBe(false);
    expect(fs.existsSync(store.notificationsPath)).toBe(false);
    expect(fs.existsSync(store.auditPath)).toBe(false);

    // 2. Rejects bare `?`, empty segments, malformed `%`, control chars, prototype keys, secret keys
    const bareQ = await sendRawHttpRequest({
      baseUrl: url,
      method: "GET",
      rawPath: "/api/playbooks?",
    });
    expect(bareQ.status).toBe(400);
    assertSafeHeaders(bareQ.headers);

    const badPct = await sendRawHttpRequest({
      baseUrl: url,
      method: "GET",
      rawPath: "/api/playbooks?foo=%E0%A4%A",
    });
    expect(badPct.status).toBe(400);
    assertSafeHeaders(badPct.headers);

    const protoQ = await fetch(`${url}/api/playbooks?__proto__=1`);
    expect(protoQ.status).toBe(400);
    assertSafeHeaders(protoQ.headers);

    const secretKey = makeSyntheticGatewayToken();
    const secretQ = await fetch(`${url}/api/playbooks?${secretKey}=1`);
    expect(secretQ.status).toBe(400);
    assertSafeHeaders(secretQ.headers);
    const secretBody = (await secretQ.json()) as { error: string };
    expect(secretBody.error).toContain("supplied");
    expect(secretBody.error).not.toContain(secretKey);

    const userQ = await fetch(`${url}/api/playbooks?alexsample=1`);
    expect(userQ.status).toBe(400);
    const userBody = (await userQ.json()) as { error: string };
    expect(userBody.error).not.toContain("alexsample");

    // 3. Unrelated route returns false (caller fallback handles it)
    const unrelated = await fetch(`${url}/api/playbooks-other`);
    expect(unrelated.status).toBe(404);
    expect(((await unrelated.json()) as { error: string }).error).toBe("Unhandled route fallback.");
  });

  it("POST /api/playbooks/:id/preview is read-only, validates body limits/types/keys, and rejects unknown IDs & traversal cleanly", async () => {
    const store = makeTempStore();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startPlaybooksHttpServer(svc, {
      omitReadBodyHelper: true,
    });

    // 1. Empty body with NO admin token succeeds (standard auth only, read-only)
    const emptyRes = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
    });
    expect(emptyRes.status).toBe(200);
    assertSafeHeaders(emptyRes.headers);
    const preview = (await emptyRes.json()) as PlaybookPreview;
    expect(preview.schemaVersion).toBe(1);
    expect(preview.playbook.id).toBe("mitigate_burn_fast");
    expect(preview.canApply).toBe(true);
    expect(preview.plannedDiff?.target).toBe("guardrails");
    expect(preview.plannedDiff?.hasChanges).toBe(true);

    // 2. Small valid JSON object succeeds
    const jsonRes = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ respectPlanLimits: false }),
    });
    expect(jsonRes.status).toBe(200);
    assertSafeHeaders(jsonRes.headers);

    // 3. Oversized body (> 16 KiB) -> 413
    const hugePayload = JSON.stringify({ pad: "a".repeat(MAX_PLAYBOOK_BODY_BYTES + 256) });
    const tooLargeRes = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugePayload,
    });
    expect(tooLargeRes.status).toBe(413);
    assertSafeHeaders(tooLargeRes.headers);

    // 4. Chunked oversized body without Content-Length -> 413
    const chunkedTooLarge = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      rawPath: "/api/playbooks/mitigate_burn_fast/preview",
      headers: {
        "content-type": "application/json",
        "transfer-encoding": "chunked",
      },
      body: `${(MAX_PLAYBOOK_BODY_BYTES + 128).toString(16)}\r\n${"x".repeat(MAX_PLAYBOOK_BODY_BYTES + 128)}\r\n0\r\n\r\n`,
    });
    expect(chunkedTooLarge.status).toBe(413);
    assertSafeHeaders(chunkedTooLarge.headers);

    // 5. Wrong Content-Type -> 415; non-empty body without Content-Type -> 415
    const wrongCt = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongCt.status).toBe(415);
    assertSafeHeaders(wrongCt.headers);

    const noCtWithBody = await sendRawHttpRequest({
      baseUrl: url,
      method: "POST",
      rawPath: "/api/playbooks/mitigate_burn_fast/preview",
      headers: { "content-length": "2" },
      body: "{}",
    });
    expect(noCtWithBody.status).toBe(415);
    assertSafeHeaders(noCtWithBody.headers);

    // 6. Prototype key, secret unknown key, invalid JSON, array body -> 400
    const protoBody = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"__proto__":{"polluted":true}}',
    });
    expect(protoBody.status).toBe(400);
    assertSafeHeaders(protoBody.headers);

    const secretField = makeSyntheticApiKey();
    const secretBodyField = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ [secretField]: true }),
    });
    expect(secretBodyField.status).toBe(400);
    const secretFieldErr = (await secretBodyField.json()) as { error: string };
    expect(secretFieldErr.error).not.toContain(secretField);

    const badJson = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);

    const arrBody = await fetch(`${url}/api/playbooks/mitigate_burn_fast/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[]",
    });
    expect(arrBody.status).toBe(400);

    // 7. Unknown :id -> static 404 (never echoing secret-like unknown ID)
    const unknownSecretId = makeSyntheticGatewayToken();
    const unknownIdRes = await fetch(`${url}/api/playbooks/${unknownSecretId}/preview`, {
      method: "POST",
    });
    expect(unknownIdRes.status).toBe(404);
    assertSafeHeaders(unknownIdRes.headers);
    const unknownIdJson = (await unknownIdRes.json()) as { error: string };
    expect(unknownIdJson.error).toBe("Playbook not found.");
    expect(unknownIdJson.error).not.toContain(unknownSecretId);

    // 8. URL-encoded traversal, raw dot-segment collapse, control chars, prototype keys in :id -> 400
    for (const rawPath of [
      "/api/playbooks/..%2f..%2fetc/preview",
      "/api/playbooks/%2e%2e/preview",
      "/api/playbooks/foo/../mitigate_burn_fast/preview",
      "/api/playbooks/mitigate_burn_fast%00/preview",
      "/api/playbooks/mitigate_burn_fast%0a/preview",
      "/api/playbooks/%E0%A4%A/preview",
      "/api/playbooks/__proto__/preview",
      "/api/playbooks/constructor/preview",
      "/api/playbooks/prototype/preview",
    ]) {
      const r = await sendRawHttpRequest({ baseUrl: url, method: "POST", rawPath });
      expect(r.status, `expected 400 for ${rawPath}`).toBe(400);
      assertSafeHeaders(r.headers);
    }

    // Zero disk writes across all preview requests
    expect(fs.existsSync(store.guardrailsPath)).toBe(false);
    expect(fs.existsSync(store.notificationsPath)).toBe(false);
    expect(fs.existsSync(store.auditPath)).toBe(false);
  });

  it("POST /api/playbooks/:id/apply enforces PRE-PARSE 403 BEFORE 413/415/400/404 and supports all admin helper styles", async () => {
    const store = makeTempStore();
    const onConfigMutated = vi.fn();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      onConfigMutated,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const readBodySpy = vi.fn();
    const { url } = await startPlaybooksHttpServer(svc, {
      adminToken: makeAdminToken(),
      adminAuthStyle: "throw",
      onReadBody: readBodySpy,
    });

    // Oversized body (> 16 KiB) WITHOUT admin token MUST return 403 BEFORE 413!
    const hugeBody = JSON.stringify({ pad: "z".repeat(MAX_PLAYBOOK_BODY_BYTES + 1024) });
    const unauthOversized = await fetch(`${url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: hugeBody,
    });
    expect(unauthOversized.status).toBe(403);
    assertSafeHeaders(unauthOversized.headers);
    expect(readBodySpy).not.toHaveBeenCalled();

    // Bad query + wrong content-type + unknown ID WITHOUT admin token -> all 403 pre-parse!
    const unauthBadQuery = await fetch(`${url}/api/playbooks/mitigate_burn_fast/apply?foo=bar`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not-json",
    });
    expect(unauthBadQuery.status).toBe(403);
    assertSafeHeaders(unauthBadQuery.headers);

    const unauthUnknown = await fetch(`${url}/api/playbooks/unknown_id/apply`, {
      method: "POST",
    });
    expect(unauthUnknown.status).toBe(403);
    assertSafeHeaders(unauthUnknown.headers);
    expect(readBodySpy).not.toHaveBeenCalled();
    expect(onConfigMutated).not.toHaveBeenCalled();
    expect(fs.existsSync(store.guardrailsPath)).toBe(false);

    // Also verify return_false_silent, return_false_send, omit (fail-closed), and legacy assertAdminAuthorized
    for (const style of ["return_false_silent", "return_false_send", "omit"] as const) {
      const srv = await startPlaybooksHttpServer(svc, {
        adminAuthStyle: style,
        onReadBody: readBodySpy,
      });
      const r = await fetch(`${srv.url}/api/playbooks/mitigate_burn_fast/apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugeBody,
      });
      expect(r.status, `style=${style}`).toBe(403);
      assertSafeHeaders(r.headers);
    }
    expect(readBodySpy).not.toHaveBeenCalled();

    // Also verify server.ts exact 1-arg void-throwing assertPoolAdminAuthorized signature
    const serverStyleAdmin = (req: IncomingMessage): void => {
      const supplied =
        typeof req.headers["x-headrace-admin-token"] === "string"
          ? req.headers["x-headrace-admin-token"].trim()
          : "";
      if (supplied !== makeAdminToken()) {
        throw httpError(403, "Admin token required.");
      }
    };
    const serverStyleHelpers: PlaybooksHttpHelpers = {
      sendJson: (res, statusCode, body, extraHeaders) => {
        const payload = JSON.stringify(body);
        res.writeHead(statusCode, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(payload, "utf8"),
          ...extraHeaders,
        });
        res.end(payload);
      },
      assertPoolAdminAuthorized: serverStyleAdmin,
    };
    const serverStyleSrv = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      await svc.handleHttpRequest(req, res, u, serverStyleHelpers);
    });
    await new Promise<void>((resolve) => serverStyleSrv.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(serverStyleSrv);
    const serverStyleAddr = serverStyleSrv.address();
    if (!serverStyleAddr || typeof serverStyleAddr === "string") {
      throw new Error("Failed to bind serverStyleSrv.");
    }
    const serverStyleRes = await fetch(
      `http://127.0.0.1:${serverStyleAddr.port}/api/playbooks/mitigate_burn_fast/apply`,
      { method: "POST" },
    );
    expect(serverStyleRes.status).toBe(403);
    assertSafeHeaders(serverStyleRes.headers);

    const legacySrv = await startPlaybooksHttpServer(svc, {
      adminToken: makeAdminToken(),
      useLegacyAdminKey: true,
      onReadBody: readBodySpy,
    });
    const legacyUnauth = await fetch(`${legacySrv.url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "POST",
    });
    expect(legacyUnauth.status).toBe(403);
    assertSafeHeaders(legacyUnauth.headers);
    expect(readBodySpy).not.toHaveBeenCalled();
  });

  it("enforces static 404 on unknown subpaths/IDs and 405 + exact Allow headers on wrong HTTP methods", async () => {
    const store = makeTempStore();
    const adminToken = makeAdminToken();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeHardenedPool(),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startPlaybooksHttpServer(svc, {
      adminToken,
      useFiveArgOverload: true,
    });

    const secretSlug = makeSyntheticGatewayToken();

    // Unknown subpaths under /api/playbooks/* -> static scrubbed 404 (zero reflection)
    for (const badPath of [
      "/api/playbooks/",
      `/api/playbooks/${secretSlug}`,
      `/api/playbooks/mitigate_burn_fast/${secretSlug}`,
      `/api/playbooks/mitigate_burn_fast/apply/extra/${secretSlug}`,
      "/api/playbooks/alexsample/status",
    ]) {
      const r = await fetch(`${url}${badPath}`, { method: "POST" });
      expect(r.status, `expected 404 for ${badPath}`).toBe(404);
      assertSafeHeaders(r.headers);
      const body = (await r.json()) as { error: string };
      expect(body.error).toBe("Playbook endpoint not found.");
      expect(body.error).not.toContain(secretSlug);
      expect(body.error).not.toContain("alexsample");
    }

    // Authorized unknown :id on /apply -> static 404 + zero disk write
    const unknownApply = await fetch(`${url}/api/playbooks/${secretSlug}/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(unknownApply.status).toBe(404);
    assertSafeHeaders(unknownApply.headers);
    const unknownApplyBody = (await unknownApply.json()) as { error: string };
    expect(unknownApplyBody.error).toBe("Playbook not found.");
    expect(unknownApplyBody.error).not.toContain(secretSlug);

    // Wrong methods on valid routes -> 405 + exact Allow header + SAFE_HEADERS
    const postRoot = await fetch(`${url}/api/playbooks`, { method: "POST" });
    expect(postRoot.status).toBe(405);
    expect(postRoot.headers.get("allow")).toBe("GET");
    assertSafeHeaders(postRoot.headers);

    const getPreview = await fetch(`${url}/api/playbooks/${secretSlug}/preview`, {
      method: "GET",
    });
    expect(getPreview.status).toBe(405);
    expect(getPreview.headers.get("allow")).toBe("POST");
    assertSafeHeaders(getPreview.headers);
    const getPreviewBody = (await getPreview.json()) as { error: string };
    expect(getPreviewBody.error).not.toContain(secretSlug);

    const delApply = await fetch(`${url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "DELETE",
    });
    expect(delApply.status).toBe(405);
    expect(delApply.headers.get("allow")).toBe("POST");
    assertSafeHeaders(delApply.headers);
  });

  it("POST /api/playbooks/:id/apply returns 409 Conflict with zero disk mutation on manual, advisory, and satisfied playbooks", async () => {
    const store = makeTempStore();
    const adminToken = makeAdminToken();
    const onConfigMutated = vi.fn();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      onConfigMutated,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startPlaybooksHttpServer(svc, { adminToken });

    // 1. Manual playbook (remediate_auth_expiry) -> 409 manual_only
    const manualRes = await fetch(`${url}/api/playbooks/remediate_auth_expiry/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(manualRes.status).toBe(409);
    assertSafeHeaders(manualRes.headers);
    const manualBody = (await manualRes.json()) as {
      error: string;
      code: string;
      playbookId: string;
      conflictReason: string;
    };
    expect(manualBody.code).toBe("playbook_conflict");
    expect(manualBody.playbookId).toBe("remediate_auth_expiry");
    expect(manualBody.conflictReason).toBe("manual_only");

    // 2. Advisory playbook (drain_expiring_surplus) -> 409 advisory_only
    const advisoryRes = await fetch(`${url}/api/playbooks/drain_expiring_surplus/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(advisoryRes.status).toBe(409);
    assertSafeHeaders(advisoryRes.headers);
    const advisoryBody = (await advisoryRes.json()) as { conflictReason: string };
    expect(advisoryBody.conflictReason).toBe("advisory_only");

    // 3. Satisfied advisory playbook (boost_cache_efficiency with no efficiency signal) -> 409 already_satisfied
    const satisfiedRes = await fetch(`${url}/api/playbooks/boost_cache_efficiency/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(satisfiedRes.status).toBe(409);
    assertSafeHeaders(satisfiedRes.headers);
    const satisfiedBody = (await satisfiedRes.json()) as { conflictReason: string };
    expect(satisfiedBody.conflictReason).toBe("already_satisfied");

    // Zero disk mutations, zero callbacks, zero audit entries
    expect(onConfigMutated).not.toHaveBeenCalled();
    expect(fs.existsSync(store.guardrailsPath)).toBe(false);
    expect(fs.existsSync(store.notificationsPath)).toBe(false);
    expect(fs.existsSync(store.auditPath)).toBe(false);
  });

  it("POST /api/playbooks/mitigate_burn_fast/apply monotonically tightens guardrails without weakening stricter floors and emits audit + callback", async () => {
    const store = makeTempStore();
    const adminToken = makeAdminToken();

    // Pre-seed a stricter anthropic floor (45%) + lower default (10%) + disabled guardrails
    await saveGuardrailsConfig(store, {
      mode: "replace",
      enabled: false,
      defaultReserveFloorPct: 10,
      providerReserveFloors: { anthropic: 45 },
      softDailyUsd: 25,
      onBudgetExceeded: "downgrade_local",
      nowMs: NOW_MS - 10_000,
    });

    const onConfigMutated = vi.fn();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      onConfigMutated,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startPlaybooksHttpServer(svc, { adminToken });

    // Apply once -> 200
    const applyRes = await fetch(`${url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "POST",
      headers: {
        "x-headrace-admin-token": adminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(applyRes.status).toBe(200);
    assertSafeHeaders(applyRes.headers);
    const applied = (await applyRes.json()) as PlaybookApplyResult;
    expect(applied.schemaVersion).toBe(1);
    expect(applied.playbookId).toBe("mitigate_burn_fast");
    expect(applied.applied).toBe(true);
    expect(applied.target).toBe("guardrails");

    // Verify monotonic persistence on disk (strict 45% anthropic floor & $25 cap preserved!)
    const onDisk: GuardrailsConfig = loadGuardrailsConfig(store);
    expect(onDisk.enabled).toBe(true);
    expect(onDisk.defaultReserveFloorPct).toBe(20);
    expect(onDisk.providerReserveFloors?.anthropic).toBe(45);
    expect(onDisk.providerReserveFloors?.openai).toBe(30);
    expect(onDisk.softDailyUsd).toBe(25);
    expect(onDisk.onBudgetExceeded).toBe("downgrade_local");

    // Callback and scrubbed audit log recorded
    expect(onConfigMutated).toHaveBeenCalledTimes(1);
    expect(onConfigMutated).toHaveBeenCalledWith("guardrails");
    const audits = store.readRecentAudit(10);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.payload.action).toBe("playbook_apply");
    expect(audits[0]?.payload.playbookId).toBe("mitigate_burn_fast");
    expect(audits[0]?.payload.target).toBe("guardrails");

    // Second apply immediately returns 409 already_satisfied with zero mutation
    const mtimeBefore = fs.statSync(store.guardrailsPath).mtimeMs;
    const secondRes = await fetch(`${url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(secondRes.status).toBe(409);
    assertSafeHeaders(secondRes.headers);
    const secondBody = (await secondRes.json()) as { conflictReason: string };
    expect(secondBody.conflictReason).toBe("already_satisfied");
    expect(fs.statSync(store.guardrailsPath).mtimeMs).toBe(mtimeBefore);
    expect(onConfigMutated).toHaveBeenCalledTimes(1);
  });

  it("POST /api/playbooks/close_failover_spof/apply adds macOS critical alert rule while preserving existing CLI webhook rules/secrets on disk with ZERO secret leakage", async () => {
    const store = makeTempStore();
    const adminToken = makeAdminToken();
    const webhook = makeSlackWebhookUrl("preserve1");

    // Pre-seed an existing CLI webhook rule (only covers low_quota_warning, notifications disabled, quiet hours block critical)
    await saveNotificationsConfig(
      store,
      {
        enabled: false,
        rateLimitPerMinute: 12,
        defaultCooldownMinutes: 20,
        allowedWebhookHosts: ["hooks.slack.com"],
        quietHoursUtc: { enabled: true, startHour: 1, endHour: 6, bypassCritical: false },
        rules: [
          {
            id: "cli-ops-slack",
            enabled: true,
            channel: "webhook",
            webhookUrl: webhook.url,
            webhookFormat: "slack_text",
            events: ["low_quota_warning"],
            minSeverity: "warning",
            label: "Ops Slack Webhook",
          },
        ],
      },
      { mode: "replace", nowMs: NOW_MS - 5_000, homeDir: FAKE_HOME },
    );

    const onConfigMutated = vi.fn();
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeHardenedPool(),
      onConfigMutated,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startPlaybooksHttpServer(svc, { adminToken });

    // 1. Overview & preview must NEVER leak webhook URL or secret token
    const overviewRes = await fetch(`${url}/api/playbooks`);
    expect(overviewRes.status).toBe(200);
    const overviewRaw = await overviewRes.text();
    expect(overviewRaw).not.toContain(webhook.url);
    expect(overviewRaw).not.toContain(webhook.secretToken);

    const previewRes = await fetch(`${url}/api/playbooks/close_failover_spof/preview`, {
      method: "POST",
    });
    expect(previewRes.status).toBe(200);
    assertSafeHeaders(previewRes.headers);
    const previewRaw = await previewRes.text();
    expect(previewRaw).not.toContain(webhook.url);
    expect(previewRaw).not.toContain(webhook.secretToken);
    const previewJson = JSON.parse(previewRaw) as PlaybookPreview;
    expect(previewJson.canApply).toBe(true);
    expect(previewJson.plannedDiff?.target).toBe("notifications");

    // 2. Concurrent applies serialize cleanly: exactly one 200 and one 409!
    const [r1, r2] = await Promise.all([
      fetch(`${url}/api/playbooks/close_failover_spof/apply`, {
        method: "POST",
        headers: { "x-headrace-admin-token": adminToken },
      }),
      fetch(`${url}/api/playbooks/close_failover_spof/apply`, {
        method: "POST",
        headers: { "x-headrace-admin-token": adminToken },
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    assertSafeHeaders(r1.headers);
    assertSafeHeaders(r2.headers);

    const successRes = r1.status === 200 ? r1 : r2;
    const conflictRes = r1.status === 409 ? r1 : r2;
    const successRaw = await successRes.text();
    const conflictRaw = await conflictRes.text();
    expect(successRaw).not.toContain(webhook.url);
    expect(successRaw).not.toContain(webhook.secretToken);
    expect(conflictRaw).not.toContain(webhook.url);
    expect(conflictRaw).not.toContain(webhook.secretToken);

    const applied = JSON.parse(successRaw) as PlaybookApplyResult;
    expect(applied.applied).toBe(true);
    expect(applied.target).toBe("notifications");
    expect(onConfigMutated).toHaveBeenCalledTimes(1);
    expect(onConfigMutated).toHaveBeenCalledWith("notifications");

    // 3. Authoritative disk config preserved existing CLI webhook rule & exact secret URL!
    const persisted: NotificationsConfig = loadNotificationsConfig(store, FAKE_HOME);
    expect(persisted.enabled).toBe(true);
    expect(persisted.quietHoursUtc?.bypassCritical).toBe(true);
    expect(persisted.rateLimitPerMinute).toBe(12);
    expect(persisted.allowedWebhookHosts).toEqual(["hooks.slack.com"]);

    const cliRule = persisted.rules.find((r) => r.id === "cli-ops-slack");
    expect(cliRule).toBeDefined();
    expect(cliRule?.channel).toBe("webhook");
    expect(cliRule?.webhookUrl).toBe(webhook.url);
    expect(cliRule?.events).toEqual(["low_quota_warning"]);

    const macosRule = persisted.rules.find((r) => r.id === PLAYBOOK_FAILOVER_ALERT_RULE_ID);
    expect(macosRule).toBeDefined();
    expect(macosRule?.channel).toBe("macos");
    expect(macosRule?.enabled).toBe(true);
    expect(macosRule?.events).toEqual(
      expect.arrayContaining([
        "auth_expired",
        "quota_exhausted",
        "low_quota_critical",
        "guardrail_hard_budget",
      ]),
    );

    // 4. Audit log contains zero raw webhook URLs or secret tokens
    const auditRaw = fs.readFileSync(store.auditPath, "utf8");
    expect(auditRaw).not.toContain(webhook.url);
    expect(auditRaw).not.toContain(webhook.secretToken);
  });

  it("scrubs PII, emails, host paths, OS usernames, webhook URLs, tokens, and ANSI escapes across all responses & errors", async () => {
    const store = makeTempStore();
    const adminToken = makeAdminToken();
    const email = makeSyntheticEmail();
    const apiKey = makeSyntheticApiKey();
    const gwTok = makeSyntheticGatewayToken();
    const webhook = makeSlackWebhookUrl("tainted");
    const ansiSeq = `${String.fromCharCode(0x1b)}[31m`;
    const taintedPath = `${FAKE_HOME}/Documents/private-project`;

    const taintedDrillSummary: DrillReadinessSummary = {
      executedAt: new Date(NOW_MS).toISOString(),
      scenario: "all",
      overallScore: 42,
      resilienceScore: 42,
      capturedAt: new Date(NOW_MS).toISOString(),
      grade: "D",
      scoreBreakdown: { survival: 20, redundancy: 10, spofFreedom: 5, readiness: 7 },
      scenariosRun: 1,
      scenariosPassed: 0,
      scenarioCount: 1,
      passedScenarioCount: 0,
      failedScenarioCount: 1,
      worstScenarioId: "single_provider_outage",
      worstScenarioSurvivalPct: 20,
      averageSurvivalPct: 20,
      faultDomainCount: 1,
      providerCount: 1,
      zdrFaultDomainCount: 0,
      spofCount: 1,
      criticalSpofCount: 1,
      notificationCoveragePct: 100,
      alertCoverageOk: true,
      topSpofs: [
        {
          kind: "single_provider",
          severity: "high",
          title: `${ansiSeq}SPOF for ${email} at ${taintedPath} with ${apiKey} and ${webhook.url}`,
        },
      ],
      recommendedCommands: ["headrace drill"],
    };

    const taintedAccount = makeAccount({
      id: "claude-tainted",
      label: `${ansiSeq}${email} ${taintedPath} ${gwTok}`,
      provider: "anthropic",
      health: "auth_expired",
      lastHealthMessage: `Failed for ${email} using ${apiKey} via ${webhook.url} in ${taintedPath}`,
    });

    const svc = createPlaybooksService({
      store,
      getAccounts: () => [taintedAccount],
      getDrillReadinessSummary: () => taintedDrillSummary,
      getNotificationsSummary: () => ({
        enabled: true,
        ruleCount: 1,
        enabledRuleCount: 1,
        macosRuleCount: 1,
        webhookRuleCount: 0,
        legacyEnvActive: false,
        inQuietHoursUtc: false,
        recentSentCount: 0,
        recentFailedCount: 0,
        recentSuppressedCount: 0,
        lastDeliveredAt: null,
      }),
      // Also verify failing optional sub-collectors degrade cleanly without HTTP 500
      getForecast: () => {
        throw new Error(`Forecast crash at ${taintedPath} with ${apiKey}`);
      },
      getEfficiencyReport: () => {
        throw new Error(`Efficiency crash for ${email}`);
      },
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    const { url } = await startPlaybooksHttpServer(svc, { adminToken });

    const overviewRes = await fetch(`${url}/api/playbooks`);
    expect(overviewRes.status).toBe(200);
    assertSafeHeaders(overviewRes.headers);
    const overviewText = await overviewRes.text();

    for (const sensitive of [
      email,
      apiKey,
      gwTok,
      webhook.url,
      webhook.secretToken,
      taintedPath,
      "alexsample",
      String.fromCharCode(0x1b),
    ]) {
      expect(overviewText).not.toContain(sensitive);
    }

    const previewAuth = await fetch(`${url}/api/playbooks/remediate_auth_expiry/preview`, {
      method: "POST",
    });
    expect(previewAuth.status).toBe(200);
    const previewAuthText = await previewAuth.text();
    for (const sensitive of [email, apiKey, gwTok, webhook.url, taintedPath, "alexsample"]) {
      expect(previewAuthText).not.toContain(sensitive);
    }

    // Symlink fault on guardrails.json returns generic scrubbed 500 with SAFE_HEADERS (zero path leak!)
    const targetFile = path.join(store.homeDir, "decoy-target.json");
    fs.writeFileSync(targetFile, "{}", "utf8");
    fs.symlinkSync(targetFile, store.guardrailsPath);

    const burnSvc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const burnSrv = await startPlaybooksHttpServer(burnSvc, { adminToken });
    const symlinkRes = await fetch(`${burnSrv.url}/api/playbooks/mitigate_burn_fast/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(symlinkRes.status).toBe(500);
    assertSafeHeaders(symlinkRes.headers);
    const symlinkBody = (await symlinkRes.json()) as { error: string };
    expect(symlinkBody.error).toBe("Internal server error.");
    expect(symlinkBody.error).not.toContain(store.homeDir);
    expect(symlinkBody.error).not.toContain("decoy-target");

    // Symlink fault on notifications.json on POST /api/playbooks/close_failover_spof/apply
    // returns generic scrubbed 500 with SAFE_HEADERS, zero path leak, and untouched decoy file.
    const notifSymStore = makeTempStore();
    const notifDecoy = path.join(notifSymStore.homeDir, "decoy-notifications.json");
    fs.writeFileSync(notifDecoy, '{"sentinel":"keep-notif"}', "utf8");
    fs.symlinkSync(notifDecoy, notifSymStore.notificationsPath);

    const spofSvc = createPlaybooksService({
      store: notifSymStore,
      getAccounts: () => makeHardenedPool(),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const spofSrv = await startPlaybooksHttpServer(spofSvc, { adminToken });
    const notifSymRes = await fetch(`${spofSrv.url}/api/playbooks/close_failover_spof/apply`, {
      method: "POST",
      headers: { "x-headrace-admin-token": adminToken },
    });
    expect(notifSymRes.status).toBe(500);
    assertSafeHeaders(notifSymRes.headers);
    const notifSymBody = (await notifSymRes.json()) as { error: string };
    expect(notifSymBody.error).toBe("Internal server error.");
    expect(notifSymBody.error).not.toContain(notifSymStore.homeDir);
    expect(notifSymBody.error).not.toContain("decoy-notifications");
    expect(fs.readFileSync(notifDecoy, "utf8")).toBe('{"sentinel":"keep-notif"}');
  });

  it("exposes programmatic methods (listDefinitions, getOverview, preview, apply) with clean PlaybookError propagation", async () => {
    const store = makeTempStore();
    const onConfigMutated = vi.fn();
    const appendAudit = vi.fn();
    const deps: PlaybooksServiceDeps = {
      store,
      getAccounts: () => makeFastBurnPool(),
      onConfigMutated,
      appendAudit,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    };
    const svc = createPlaybooksService(deps);

    const defs = svc.listDefinitions();
    expect(defs.map((d) => d.id)).toEqual([...PLAYBOOK_IDS]);

    const overview = await svc.getOverview({ nowMs: NOW_MS });
    expect(overview.total).toBe(6);

    const prev = await svc.preview("mitigate_burn_fast", { nowMs: NOW_MS });
    expect(prev.canApply).toBe(true);

    const applied = await svc.apply("mitigate_burn_fast", { nowMs: NOW_MS });
    expect(applied.applied).toBe(true);
    expect(applied.target).toBe("guardrails");
    expect(onConfigMutated).toHaveBeenCalledWith("guardrails");
    expect(appendAudit).toHaveBeenCalledTimes(1);

    await expect(svc.preview("nonexistent_pb")).rejects.toThrow(PlaybookError);
    await expect(svc.apply("remediate_auth_expiry")).rejects.toMatchObject({
      statusCode: 409,
      conflictReason: "manual_only",
    });
  });

  it("forwards respectPlanLimits into wired drillService.runDrill on preview", async () => {
    const store = makeTempStore();
    const runDrill = vi.fn(() => undefined as never);
    const svc = createPlaybooksService({
      store,
      getAccounts: () => makeFastBurnPool(),
      drillService: {
        runDrill,
        getReadinessSummary: vi.fn(),
      },
      respectPlanLimits: true,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const srv = await startPlaybooksHttpServer(svc);
    const res = await fetch(`${srv.url}/api/playbooks/close_failover_spof/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ respectPlanLimits: false }),
    });
    expect(res.status).toBe(200);
    expect(runDrill).toHaveBeenCalledWith({ scenario: "all", respectPlanLimits: false }, NOW_MS);
  });
});
