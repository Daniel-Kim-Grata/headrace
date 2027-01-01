import { EventEmitter } from "node:events";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  type AccountRecord,
  DRILL_BUILTIN_SCENARIOS,
  DRILL_SCENARIO_IDS,
  type DrillHeadroomSignal,
  type GuardrailsConfig,
  HeadraceStore,
  type NotificationsConfig,
  type ResilienceDrillReport,
  buildExecutiveDrillSummary,
  buildExecutiveReport,
  saveNotificationsConfig,
  saveUserRoutingProfile,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DrillHttpHelpers,
  type DrillReadinessSummary,
  type DrillService,
  MAX_DRILL_BODY_BYTES,
  createDrillService,
} from "../src/drillService.js";
import { httpError } from "../src/httpError.js";

const NOW_MS = Date.parse("2026-12-30T15:00:00.000Z");
const FAKE_HOME = "/Users/alexsample";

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

function makeSyntheticSecret(parts: string[], sep = ""): string {
  return parts.join(sep);
}

function createTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v21-drill-gw-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop && typeof prop === "object" && !Object.isFrozen(prop)) {
        deepFreeze(prop);
      }
    }
  }
  return value;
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
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: burstResetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.8,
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
      planGroup: "anthropic:team-alpha",
      models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "codex-primary",
      label: "Codex Primary",
      provider: "openai",
      planName: "ChatGPT Pro",
      planGroup: "openai:team-beta",
      models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5-mini"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "gemini-primary",
      label: "Gemini Primary",
      provider: "google",
      planName: "Gemini Ultra",
      planGroup: "google:team-gamma",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
    }),
    makeAccount({
      id: "ollama-local",
      label: "Local Ollama",
      provider: "local",
      planName: "Local Free",
      billingKind: "local_free",
      models: ["qwen3-coder-local"],
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      quota: {
        capturedAt: new Date(NOW_MS).toISOString(),
        source: "mock",
        windows: [],
      },
    }),
  ];
}

function makeRawWebhookNotificationsConfig(): {
  config: NotificationsConfig;
  rawWebhookUrl: string;
  webhookSecretSlug: string;
} {
  const webhookSecretSlug = makeSyntheticSecret(["T998877", "B665544", "SecretHookTok99"], "/");
  const rawWebhookUrl = `https://hooks.slack.com/services/${webhookSecretSlug}`;
  const config: NotificationsConfig = {
    schemaVersion: 1,
    enabled: true,
    rateLimitPerMinute: 10,
    defaultCooldownMinutes: 15,
    allowedWebhookHosts: ["hooks.slack.com"],
    rules: [
      {
        id: "crit-webhook",
        enabled: true,
        channel: "webhook",
        webhookUrl: rawWebhookUrl,
        webhookFormat: "slack_text",
        events: [
          "auth_expired",
          "quota_exhausted",
          "low_quota_critical",
          "guardrail_hard_budget",
          "low_quota_warning",
        ],
        minSeverity: "warning",
      },
    ],
  };
  return { config, rawWebhookUrl, webhookSecretSlug };
}

interface MockHttpCapture {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

function createMockReq(
  method: string,
  rawUrl: string,
  headers: Record<string, string | string[]> = {},
): IncomingMessage & EventEmitter {
  const req = new EventEmitter() as IncomingMessage & EventEmitter;
  req.method = method;
  req.url = rawUrl;
  req.headers = { ...headers };
  return req;
}

function createMockRes(): {
  res: ServerResponse;
  headers: Record<string, string>;
} {
  const headers: Record<string, string> = {};
  const fakeRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    },
    writeHead(_status: number, hdrs?: Record<string, string | number>) {
      fakeRes.headersSent = true;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      return fakeRes;
    },
    end() {
      fakeRes.writableEnded = true;
      return fakeRes;
    },
  };
  return { res: fakeRes as unknown as ServerResponse, headers };
}

function makeHelpers(opts?: {
  body?: Record<string, unknown>;
  readBodyImpl?: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  omitReadBody?: boolean;
  useReadOptionalKey?: boolean;
}): {
  helpers: DrillHttpHelpers;
  readBodySpy: ReturnType<typeof vi.fn>;
  getCapture: () => MockHttpCapture | null;
} {
  let capture: MockHttpCapture | null = null;
  const readBodySpy = vi.fn(async (req: IncomingMessage, maxBytes?: number) => {
    if (opts?.readBodyImpl) return opts.readBodyImpl(req, maxBytes);
    return opts?.body ?? {};
  });
  const helpers: DrillHttpHelpers = {
    sendJson(res, statusCode, body, extraHeaders) {
      const headers: Record<string, string> = {};
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          headers[k.toLowerCase()] = v;
        }
      }
      capture = { status: statusCode, body, headers };
      res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", ...headers });
      res.end(JSON.stringify(body));
    },
    ...(opts?.omitReadBody
      ? {}
      : opts?.useReadOptionalKey
        ? { readOptionalJsonBody: readBodySpy }
        : { readJsonBody: readBodySpy }),
  };
  return { helpers, readBodySpy, getCapture: () => capture };
}

async function startDrillHttpServer(
  service: DrillService,
  opts?: {
    useFiveArgSignature?: boolean;
    useServerLikeOneArgOptionalReader?: boolean;
    omitBodyHelper?: boolean;
  },
): Promise<{ url: string; server: http.Server }> {
  const sendJson = (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ) => {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(payload, "utf8"),
      ...extraHeaders,
    });
    res.end(payload);
  };

  // Mimics server.ts's 1-argument `readOptionalJsonBody(req)` that defaults to 1 MiB.
  const serverLikeOneArgOptionalReader = async (
    req: IncomingMessage,
  ): Promise<Record<string, unknown>> => {
    const ct = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : "";
    const hasCt = ct.trim().length > 0;
    if (hasCt) {
      const media = ct.toLowerCase().split(";")[0]?.trim() ?? "";
      if (media !== "application/json") {
        throw httpError(415, "Content-Type must be application/json.");
      }
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!hasCt && buf.byteLength > 0) {
        throw httpError(415, "Content-Type must be application/json.");
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected JSON object payload.");
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      throw httpError(
        400,
        `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const helpers: DrillHttpHelpers = opts?.omitBodyHelper
        ? { sendJson }
        : {
            sendJson,
            ...(opts?.useServerLikeOneArgOptionalReader
              ? { readJsonBody: serverLikeOneArgOptionalReader }
              : { readOptionalJsonBody: serverLikeOneArgOptionalReader }),
          };
      const handled = opts?.useFiveArgSignature
        ? await service.handleHttpRequest(req, res, url.pathname, url, helpers)
        : await service.handleHttpRequest(req, res, url, helpers);
      if (!handled) {
        sendJson(res, 404, { error: "Fallback unhandled route." });
      }
    } catch {
      sendJson(res, 500, { error: "Internal server error." });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  openServers.push(server);
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe("v2.1.0 Pillar 2 Gateway: drillService (packages/gateway/src/drillService.ts)", () => {
  it("serves GET /api/drill/scenarios with SAFE_HEADERS, enforces 405+Allow, strict query rejection, and masks secret keys", async () => {
    const accounts = makeHardenedPool();
    const service = createDrillService({
      getAccounts: () => accounts,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const { url } = await startDrillHttpServer(service, { useFiveArgSignature: true });

    // 1. Happy path GET /api/drill/scenarios
    const okRes = await fetch(`${url}/api/drill/scenarios`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(okRes.headers.get("x-content-type-options")).toBe("nosniff");
    const okBody = (await okRes.json()) as {
      schemaVersion: number;
      scenarios: Array<{ id: string; builtin: boolean }>;
      builtinCount: number;
      totalCount: number;
    };
    expect(okBody.schemaVersion).toBe(1);
    expect(okBody.builtinCount).toBe(DRILL_BUILTIN_SCENARIOS.length);
    expect(okBody.totalCount).toBe(DRILL_SCENARIO_IDS.length);
    expect(okBody.scenarios.map((s) => s.id)).toEqual([...DRILL_SCENARIO_IDS]);

    // 2. Non-GET -> 405 + Allow: GET + SAFE_HEADERS
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const mRes = await fetch(`${url}/api/drill/scenarios`, { method });
      expect(mRes.status, `method ${method}`).toBe(405);
      expect(mRes.headers.get("allow")).toBe("GET");
      expect(mRes.headers.get("cache-control")).toBe("no-store");
      expect(mRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 3. Reject ANY query params including bare `?`, malformed `%`, duplicates, proto, host-path
    const badQueries = [
      "?",
      "?foo=bar",
      "?scenario=all",
      "?&foo=1",
      "?foo=1&",
      "?foo=1&&bar=2",
      "?%ZZ=1",
      "?a=%ZZ",
      "?=1",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/etc",
      "?home=/Users/alexsample",
      "?path=/etc/passwd",
      "?webhookUrl=https://hooks.slack.com/services/T1/B2/C3",
      "?foo=1&FOO=2",
    ];
    for (const q of badQueries) {
      const badRes = await fetch(`${url}/api/drill/scenarios${q}`);
      expect(badRes.status, `expected 400 for query '${q}'`).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
      const errText = await badRes.text();
      expect(errText).not.toContain("alexsample");
      expect(errText).not.toContain("hooks.slack.com");
    }

    // 4. Secret/sensitive/OS-username/UUID/32-hex query keys masked to "supplied"
    const sensitiveQueryKeys = [
      makeSyntheticSecret(["hr", "drillkey1234"], "_"),
      makeSyntheticSecret(["hrgw", "token998877"], "_"),
      makeSyntheticSecret(["sk", "proj", "synth0011223344"], "-"),
      makeSyntheticSecret(["sk", "ant", "synth0011223344"], "-"),
      makeSyntheticSecret(["ghp", "SynthGitHubTok123456"], "_"),
      makeSyntheticSecret(["glpat", "SynthGitLabTok123456"], "-"),
      makeSyntheticSecret(["AIza", "SynthGoogleKey123456"], ""),
      makeSyntheticSecret(["AKIA", "SYNTHAWSKEY123456"], ""),
      makeSyntheticSecret(["eyJ", "hbGciOiJIUzI1NiJ9"], ""),
      "alexsample",
      "123e4567-e89b-12d3-a456-426614174000",
      "deadbeef".repeat(4),
      "api_token",
      "client_secret",
      "webhook_url",
      "password",
    ];
    for (const secretKey of sensitiveQueryKeys) {
      const r = await fetch(`${url}/api/drill/scenarios?${encodeURIComponent(secretKey)}=1`);
      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const body = (await r.json()) as { error: string };
      expect(body.error).toContain("supplied");
      expect(body.error).not.toContain(secretKey);
      expect(body.error).not.toContain("alexsample");
    }
  });

  it("executes POST /api/drill for empty body, specific scenarios, profile/provider/account filters, and respectPlanLimits without admin auth", async () => {
    const store = createTempStore();
    await saveUserRoutingProfile(
      store,
      {
        id: "custom-ops",
        description: "Ops failover drill profile",
        preset: "quality_first",
        weight: "heavy",
        trustTier: "private",
      },
      NOW_MS,
      FAKE_HOME,
    );

    // Pool with 2 Anthropic accounts sharing a planGroup + OpenAI + Local
    const pool: AccountRecord[] = [
      makeAccount({
        id: "claude-a",
        label: "Claude A",
        provider: "anthropic",
        planGroup: "anthropic:shared-max",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "claude-b",
        label: "Claude B",
        provider: "anthropic",
        planGroup: "anthropic:shared-max",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
      makeAccount({
        id: "codex-a",
        label: "Codex A",
        provider: "openai",
        planName: "ChatGPT Pro",
        planGroup: "openai:pro",
        models: ["gpt-5.4", "gpt-5.3-codex"],
      }),
      makeAccount({
        id: "ollama-a",
        label: "Ollama Local",
        provider: "local",
        planName: "Local Free",
        billingKind: "local_free",
        models: ["qwen3-coder-local"],
        quota: { capturedAt: new Date(NOW_MS).toISOString(), source: "mock", windows: [] },
      }),
    ];

    const guardrailsCfg: GuardrailsConfig = {
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 10,
      softDailyUsd: 50,
      onBudgetExceeded: "warn",
    };

    const service = createDrillService({
      getAccounts: () => pool,
      store,
      getGuardrailsConfig: () => guardrailsCfg,
      getCurrentSpend: () => ({ dailyUsd: 5, monthlyUsd: 40 }),
      getHostHeadroom: () => ({
        evaluation: { admitted: true, reasons: [] },
        snapshot: { freeMemMb: 8192, totalMemMb: 16384 },
      }),
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    const { url } = await startDrillHttpServer(service, { useFiveArgSignature: true });

    // 1. Empty body with NO Content-Type header and NO admin header -> defaults to scenario: "all"
    const emptyNoCtRes = await fetch(`${url}/api/drill`, { method: "POST" });
    expect(emptyNoCtRes.status).toBe(200);
    expect(emptyNoCtRes.headers.get("cache-control")).toBe("no-store");
    expect(emptyNoCtRes.headers.get("x-content-type-options")).toBe("nosniff");
    const emptyNoCtBody = (await emptyNoCtRes.json()) as ResilienceDrillReport;
    expect(emptyNoCtBody.schemaVersion).toBe(1);
    expect(emptyNoCtBody.scenario).toBe("all");
    expect(emptyNoCtBody.scenarios).toHaveLength(DRILL_BUILTIN_SCENARIOS.length);
    expect(emptyNoCtBody.poolSummary.guardrailsEnabled).toBe(true);
    expect(emptyNoCtBody.poolSummary.headroomAdmitted).toBe(true);

    // 2. Empty JSON `{}` -> scenario: "all"
    const emptyObjRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(emptyObjRes.status).toBe(200);
    const emptyObjBody = (await emptyObjRes.json()) as ResilienceDrillReport;
    expect(emptyObjBody.scenario).toBe("all");
    expect(emptyObjBody.scenarios).toHaveLength(DRILL_BUILTIN_SCENARIOS.length);

    // 3. Specific scenario + targetProvider filter
    const outageRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario: "provider_outage",
        targetProvider: "anthropic",
      }),
    });
    expect(outageRes.status).toBe(200);
    const outageBody = (await outageRes.json()) as ResilienceDrillReport;
    expect(outageBody.scenario).toBe("provider_outage");
    expect(outageBody.scenarios).toHaveLength(1);
    expect(outageBody.scenarios[0]?.id).toBe("provider_outage");
    expect(outageBody.scenarios[0]?.targetProvider).toBe("anthropic");
    expect(outageBody.scenarios[0]?.affectedAccountIds).toEqual(["claude-a", "claude-b"]);
    expect(outageBody.scenarios[0]?.taskMatrix).toHaveLength(11);

    // 4. targetAccountId + respectPlanLimits: true vs false on shared planGroup
    const planTrueRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario: "account_exhausted",
        targetAccountId: "claude-a",
        respectPlanLimits: true,
      }),
    });
    expect(planTrueRes.status).toBe(200);
    const planTrueBody = (await planTrueRes.json()) as ResilienceDrillReport;
    expect(planTrueBody.respectPlanLimits).toBe(true);
    expect(planTrueBody.scenarios[0]?.targetAccountId).toBe("claude-a");
    expect(planTrueBody.scenarios[0]?.planLimitedAccountIds).toContain("claude-b");
    expect(planTrueBody.poolSummary.sharedPlanGroups).toHaveLength(1);
    // Shared anthropic:shared-max collapses claude-a + claude-b into 1 fault domain (+ openai + local = 3)
    expect(planTrueBody.poolSummary.faultDomainCount).toBe(3);

    const planFalseRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario: "account_exhausted",
        targetAccountId: "claude-a",
        respectPlanLimits: false,
      }),
    });
    expect(planFalseRes.status).toBe(200);
    const planFalseBody = (await planFalseRes.json()) as ResilienceDrillReport;
    expect(planFalseBody.respectPlanLimits).toBe(false);
    expect(planFalseBody.scenarios[0]?.planLimitedAccountIds).toEqual([]);

    // 5. Built-in profile (`regulated-zdr`) + custom user profile (`custom-ops`)
    const builtinProfRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario: "zdr_strict_fallback",
        profile: "regulated-zdr",
      }),
    });
    expect(builtinProfRes.status).toBe(200);
    const builtinProfBody = (await builtinProfRes.json()) as ResilienceDrillReport;
    expect(builtinProfBody.profile).toBe("regulated-zdr");
    expect(builtinProfBody.trustTier).toBe("regulated");

    const userProfRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scenario: "host_memory_pressure",
        profile: "custom-ops",
      }),
    });
    expect(userProfRes.status).toBe(200);
    const userProfBody = (await userProfRes.json()) as ResilienceDrillReport;
    expect(userProfBody.profile).toBe("custom-ops");
    expect(userProfBody.preset).toBe("quality_first");
    expect(userProfBody.weight).toBe("heavy");

    // 6. Unknown profile and monotonic profile downgrade -> 400 + SAFE_HEADERS
    const missingProfRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "nonexistent-profile" }),
    });
    expect(missingProfRes.status).toBe(400);
    expect(missingProfRes.headers.get("cache-control")).toBe("no-store");

    const monotonicRes = await fetch(`${url}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "regulated-zdr", trustTier: "public" }),
    });
    expect(monotonicRes.status).toBe(400);
    expect(monotonicRes.headers.get("cache-control")).toBe("no-store");
  });

  it("enforces strict query/body allowlists, secret-key masking, 405+Allow, and static 404 on unknown /api/drill/* subpaths", async () => {
    const accounts = makeHardenedPool();
    const service = createDrillService({
      getAccounts: () => accounts,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    // Test via 4-argument overload as well as live HTTP server
    const { url } = await startDrillHttpServer(service, { useFiveArgSignature: false });

    // 1. Non-POST on /api/drill -> 405 + Allow: POST + SAFE_HEADERS
    for (const method of ["GET", "PUT", "PATCH", "DELETE"] as const) {
      const r = await fetch(`${url}/api/drill`, { method });
      expect(r.status, `method ${method}`).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // 2. Query params (including bare `?` and secret keys) rejected on POST /api/drill
    const bareQ = await fetch(`${url}/api/drill?`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(bareQ.status).toBe(400);
    expect(bareQ.headers.get("cache-control")).toBe("no-store");

    const qSecret = makeSyntheticSecret(["sk", "ant", "queryLeak9988"], "-");
    const badQ = await fetch(`${url}/api/drill?${encodeURIComponent(qSecret)}=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(badQ.status).toBe(400);
    const badQBody = (await badQ.json()) as { error: string };
    expect(badQBody.error).toContain("supplied");
    expect(badQBody.error).not.toContain(qSecret);

    // 3. Body key allowlist & secret-key masking (proto, host-path, exec, secret keys, OS username)
    const bodySecretKey = makeSyntheticSecret(["ghp", "BodySecretKey987654"], "_");
    const bodyCases: Array<{ label: string; rawJson: string; mustNotContain?: string[] }> = [
      { label: "__proto__", rawJson: '{"__proto__":{"polluted":true}}' },
      { label: "constructor", rawJson: '{"constructor":{}}' },
      { label: "prototype", rawJson: '{"prototype":{}}' },
      {
        label: "cwd",
        rawJson: '{"cwd":"/Users/alexsample/project"}',
        mustNotContain: ["alexsample"],
      },
      {
        label: "webhookUrl",
        rawJson: '{"webhookUrl":"https://hooks.slack.com/services/T1/B2/C3"}',
        mustNotContain: ["webhookUrl", "hooks.slack.com"],
      },
      { label: "apiKey", rawJson: '{"apiKey":"abc"}', mustNotContain: ["apiKey"] },
      { label: "token", rawJson: '{"token":"abc"}', mustNotContain: ["token"] },
      { label: "secret", rawJson: '{"secret":"abc"}', mustNotContain: ["secret"] },
      {
        label: "secret-key-name",
        rawJson: JSON.stringify({ [bodySecretKey]: true }),
        mustNotContain: [bodySecretKey],
      },
      {
        label: "os-username-key",
        rawJson: JSON.stringify({ alexsample: true }),
        mustNotContain: ["alexsample"],
      },
      { label: "unknown-field", rawJson: '{"unknownField":true}' },
      { label: "array-body", rawJson: '["provider_outage"]' },
      { label: "null-body", rawJson: "null" },
      { label: "invalid-scenario", rawJson: '{"scenario":"nuclear_meltdown"}' },
      { label: "invalid-provider", rawJson: '{"targetProvider":"bogus"}' },
      { label: "invalid-account-path", rawJson: '{"targetAccountId":"../etc/passwd"}' },
      { label: "invalid-account-user", rawJson: '{"targetAccountId":"alexsample"}' },
      { label: "invalid-respectPlanLimits", rawJson: '{"respectPlanLimits":"yes"}' },
      {
        label: "malformed-json-with-secret",
        rawJson: `{"scenario": ${makeSyntheticSecret(["hrgw", "malformedJson999"], "_")}`,
        mustNotContain: ["malformedJson999"],
      },
    ];
    for (const tc of bodyCases) {
      const r = await fetch(`${url}/api/drill`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: tc.rawJson,
      });
      expect(r.status, `case ${tc.label}`).toBe(400);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const errBody = (await r.json()) as { error: string };
      expect(typeof errBody.error).toBe("string");
      for (const banned of tc.mustNotContain ?? []) {
        expect(errBody.error, `case ${tc.label} leaked ${banned}`).not.toContain(banned);
      }
    }

    // Verify prototype was never polluted
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 4. Unknown /api/drill/* subpaths -> static 404 + SAFE_HEADERS + ZERO reflection
    const pathSecret = makeSyntheticSecret(["sk", "proj", "SubpathSecret4455"], "-");
    const unknownSubpaths: Array<{ method: "GET" | "POST" | "DELETE"; sub: string }> = [
      { method: "GET", sub: "/api/drill/" },
      { method: "POST", sub: "/api/drill/run" },
      { method: "GET", sub: "/api/drill/scenarios/extra" },
      { method: "DELETE", sub: `/api/drill/${pathSecret}/alexsample` },
      { method: "GET", sub: `/api/drill/${pathSecret}/alexsample` },
    ];
    for (const tc of unknownSubpaths) {
      const subRes = await fetch(`${url}${tc.sub}`, { method: tc.method });
      expect(subRes.status, `${tc.method} ${tc.sub}`).toBe(404);
      expect(subRes.headers.get("cache-control")).toBe("no-store");
      expect(subRes.headers.get("x-content-type-options")).toBe("nosniff");
      const text = await subRes.text();
      expect(JSON.parse(text)).toEqual({ error: "Drill endpoint not found." });
      expect(text).not.toContain(pathSecret);
      expect(text).not.toContain("alexsample");
    }

    // 5. Unrelated routes return false
    const otherRes = createMockRes();
    const otherHelpers = makeHelpers({});
    expect(
      await service.handleHttpRequest(
        createMockReq("GET", "/api/other"),
        otherRes.res,
        "/api/other",
        new URL("http://127.0.0.1:7842/api/other"),
        otherHelpers.helpers,
      ),
    ).toBe(false);
    expect(
      await service.handleHttpRequest(
        createMockReq("GET", "/api/drills"),
        otherRes.res,
        new URL("http://127.0.0.1:7842/api/drills"),
        otherHelpers.helpers,
      ),
    ).toBe(false);
  });

  it("enforces MAX_DRILL_BODY_BYTES (16 KiB) before, during, and after body read, plus 415 and scrubbed 500", async () => {
    expect(MAX_DRILL_BODY_BYTES).toBe(16 * 1024);
    const accounts = makeHardenedPool();
    const service = createDrillService({
      getAccounts: () => accounts,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    // 1. Pre-read enforcement via Content-Length > 16 KiB (helper NOT even called!)
    const preReadRes = createMockRes();
    const preReadHelpers = makeHelpers({ body: { scenario: "all" } });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/drill", {
        "content-type": "application/json",
        "content-length": String(MAX_DRILL_BODY_BYTES + 1),
      }),
      preReadRes.res,
      "/api/drill",
      new URL("http://127.0.0.1:7842/api/drill"),
      preReadHelpers.helpers,
    );
    expect(preReadHelpers.getCapture()?.status).toBe(413);
    expect(preReadHelpers.getCapture()?.headers["cache-control"]).toBe("no-store");
    expect(preReadHelpers.getCapture()?.headers["x-content-type-options"]).toBe("nosniff");
    expect(preReadHelpers.readBodySpy).not.toHaveBeenCalled();

    // 2. Post-read defense-in-depth when mock helper returns object > 16 KiB
    const postReadRes = createMockRes();
    const postReadHelpers = makeHelpers({
      body: { targetAccountId: "a".repeat(MAX_DRILL_BODY_BYTES + 100) },
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/drill", { "content-type": "application/json" }),
      postReadRes.res,
      "/api/drill",
      new URL("http://127.0.0.1:7842/api/drill"),
      postReadHelpers.helpers,
    );
    expect(postReadHelpers.getCapture()?.status).toBe(413);
    expect(postReadHelpers.getCapture()?.headers["cache-control"]).toBe("no-store");

    // 3. During-read streaming enforcement over real chunked HTTP (NO Content-Length header!)
    // Even with a 1-arg server-like readOptionalJsonBody AND whitespace-padded `{}` > 16 KiB!
    const { url: chunkedUrl } = await startDrillHttpServer(service, {
      useFiveArgSignature: true,
      useServerLikeOneArgOptionalReader: true,
    });
    const paddedOversized = `${" ".repeat(MAX_DRILL_BODY_BYTES + 64)}{}`;
    const chunkedStatus = await new Promise<{ status: number; body: string; cacheControl: string }>(
      (resolve, reject) => {
        const parsed = new URL(`${chunkedUrl}/api/drill`);
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname,
            method: "POST",
            headers: {
              "content-type": "application/json",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
                cacheControl: String(res.headers["cache-control"] ?? ""),
              });
            });
          },
        );
        req.on("error", reject);
        req.write(paddedOversized.slice(0, 8192));
        req.write(paddedOversized.slice(8192));
        req.end();
      },
    );
    expect(chunkedStatus.status).toBe(413);
    expect(chunkedStatus.cacheControl).toBe("no-store");

    // 4. Built-in bounded optional reader (when helpers omits readJsonBody/readOptionalJsonBody)
    const { url: builtinReaderUrl } = await startDrillHttpServer(service, {
      omitBodyHelper: true,
    });
    const exactOkRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario: "provider_outage" }),
    });
    expect(exactOkRes.status).toBe(200);

    // Exact 16 KiB boundary (== MAX_DRILL_BODY_BYTES) succeeds with 200
    const baseBoundaryJson = JSON.stringify({ scenario: "auth_expired" });
    const exactBoundaryBody = `${" ".repeat(MAX_DRILL_BODY_BYTES - Buffer.byteLength(baseBoundaryJson, "utf8"))}${baseBoundaryJson}`;
    expect(Buffer.byteLength(exactBoundaryBody, "utf8")).toBe(MAX_DRILL_BODY_BYTES);
    const boundaryOkRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: exactBoundaryBody,
    });
    expect(boundaryOkRes.status).toBe(200);
    const boundaryBody = (await boundaryOkRes.json()) as ResilienceDrillReport;
    expect(boundaryBody.scenario).toBe("auth_expired");

    // Duplicate Content-Length header where one exceeds MAX_DRILL_BODY_BYTES -> pre-read 413
    const dupClRes = createMockRes();
    const dupClHelpers = makeHelpers({ body: { scenario: "all" } });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/drill", {
        "content-type": "application/json",
        "content-length": ["16", String(MAX_DRILL_BODY_BYTES + 1)],
      }),
      dupClRes.res,
      "/api/drill",
      new URL("http://127.0.0.1:7842/api/drill"),
      dupClHelpers.helpers,
    );
    expect(dupClHelpers.getCapture()?.status).toBe(413);
    expect(dupClHelpers.readBodySpy).not.toHaveBeenCalled();

    // rate_limit_storm scenario via HTTP
    const stormRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario: "rate_limit_storm" }),
    });
    expect(stormRes.status).toBe(200);
    const stormBody = (await stormRes.json()) as ResilienceDrillReport;
    expect(stormBody.scenario).toBe("rate_limit_storm");
    expect(stormBody.scenarios[0]?.id).toBe("rate_limit_storm");

    const tooBigBuiltinRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `${" ".repeat(MAX_DRILL_BODY_BYTES + 10)}{}`,
    });
    expect(tooBigBuiltinRes.status).toBe(413);

    const wrongCtRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongCtRes.status).toBe(415);
    expect(wrongCtRes.headers.get("cache-control")).toBe("no-store");

    const missingCtWithBodyRes = await fetch(`${builtinReaderUrl}/api/drill`, {
      method: "POST",
      body: "raw-non-empty",
    });
    // Node fetch sets text/plain for string body; verify raw stream without Content-Type returns 415 too
    expect(missingCtWithBodyRes.status).toBe(415);

    // Direct stream without Content-Type header + non-empty chunk -> 415
    const rawStreamReq = Object.assign(Readable.from([Buffer.from('{"scenario":"all"}')]), {
      method: "POST",
      url: "/api/drill",
      headers: {},
    }) as unknown as IncomingMessage;
    const rawStreamRes = createMockRes();
    const rawStreamHelpers = makeHelpers({ omitReadBody: true });
    await service.handleHttpRequest(
      rawStreamReq,
      rawStreamRes.res,
      "/api/drill",
      new URL("http://127.0.0.1:7842/api/drill"),
      rawStreamHelpers.helpers,
    );
    expect(rawStreamHelpers.getCapture()?.status).toBe(415);

    // 5. readJsonBody >= 500 error returns generic "Internal server error." with ZERO leak
    const err500Res = createMockRes();
    const err500Helpers = makeHelpers({
      readBodyImpl: async () => {
        throw httpError(
          500,
          `EACCES ${FAKE_HOME}/vault/${makeSyntheticSecret(["hrgw", "internalLeak99"], "_")}`,
        );
      },
    });
    await service.handleHttpRequest(
      createMockReq("POST", "/api/drill", { "content-type": "application/json" }),
      err500Res.res,
      "/api/drill",
      new URL("http://127.0.0.1:7842/api/drill"),
      err500Helpers.helpers,
    );
    expect(err500Helpers.getCapture()?.status).toBe(500);
    expect(err500Helpers.getCapture()?.body).toEqual({ error: "Internal server error." });
    expect(err500Helpers.getCapture()?.headers["cache-control"]).toBe("no-store");
  });

  it("guarantees zero live pool mutation, zero raw webhook URL leakage, and produces reportService-compatible getReadinessSummary()", async () => {
    const store = createTempStore();
    const {
      config: rawNotifConfig,
      rawWebhookUrl,
      webhookSecretSlug,
    } = makeRawWebhookNotificationsConfig();
    await saveNotificationsConfig(store, rawNotifConfig, {
      mode: "replace",
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
    });

    const accounts = deepFreeze(makeHardenedPool());
    const beforePoolJson = JSON.stringify(accounts);

    const guardrails = deepFreeze<GuardrailsConfig>({
      schemaVersion: 1,
      enabled: true,
      defaultReserveFloorPct: 15,
      hardDailyUsd: 100,
      onBudgetExceeded: "warn",
    });
    const headroom = deepFreeze<DrillHeadroomSignal>({
      admitted: true,
      reasons: [],
      snapshot: { freeMemMb: 12000, totalMemMb: 32000 },
    });

    const service = createDrillService({
      getAccounts: () => accounts,
      store,
      getGuardrailsConfig: () => guardrails,
      getCurrentSpend: () => ({ dailyUsd: 12, monthlyUsd: 120 }),
      getHostHeadroom: () => headroom,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });

    // 1. Direct runDrill + HTTP POST /api/drill on deeply frozen pool (any mutation throws TypeError!)
    const directReport = service.runDrill({ scenario: "all" }, NOW_MS);
    expect(directReport.schemaVersion).toBe(1);
    expect(directReport.overallScore).toBeGreaterThanOrEqual(80);
    expect(directReport.notificationCoverage.enabled).toBe(true);
    expect(directReport.notificationCoverage.coveragePct).toBe(100);
    expect(directReport.notificationCoverage.activeChannels).toEqual(["webhook"]);

    const directSerialized = JSON.stringify(directReport);
    expect(directSerialized).not.toContain(rawWebhookUrl);
    expect(directSerialized).not.toContain(webhookSecretSlug);
    expect(directSerialized).not.toContain("hooks.slack.com");
    expect(directSerialized).not.toContain("alexsample");

    // 2. getReadinessSummary() satisfies BOTH DrillSummaryProjection AND ExecutiveReportDrillSummary
    //    and matches the shared core buildExecutiveDrillSummary() single source of truth
    const summary: DrillReadinessSummary = service.getReadinessSummary(NOW_MS);
    expect(summary).toEqual(buildExecutiveDrillSummary(directReport, FAKE_HOME));
    expect(summary.overallScore).toBe(directReport.overallScore);
    expect(summary.resilienceScore).toBe(directReport.overallScore);
    expect(summary.grade).toBe(directReport.grade);
    expect(summary.executedAt).toBe(directReport.executedAt);
    expect(summary.capturedAt).toBe(directReport.executedAt);
    expect(summary.scenariosRun).toBe(DRILL_BUILTIN_SCENARIOS.length);
    expect(summary.scenarioCount).toBe(DRILL_BUILTIN_SCENARIOS.length);
    expect(summary.passedScenarioCount).toBe(summary.scenariosPassed);
    expect(summary.failedScenarioCount).toBe(summary.scenariosRun - summary.scenariosPassed);
    expect(summary.survivalRatePct).toBe(summary.averageSurvivalPct);
    expect(summary.totalTaskClasses).toBe(11);
    expect(summary.coveredTaskClasses).toBeGreaterThan(0);
    expect(summary.coveredTaskClasses).toBeLessThanOrEqual(11);
    expect(summary.alertCoverageOk).toBe(true);
    expect(summary.alertCoveragePct).toBe(100);
    expect(summary.faultDomainCount).toBe(directReport.poolSummary.faultDomainCount);
    expect(summary.providerCount).toBe(directReport.poolSummary.providerCount);

    const summarySerialized = JSON.stringify(summary);
    expect(summarySerialized).not.toContain(rawWebhookUrl);
    expect(summarySerialized).not.toContain(webhookSecretSlug);
    expect(summarySerialized).not.toContain("hooks.slack.com");
    expect(summarySerialized).not.toContain("alexsample");

    // 3. Feed getReadinessSummary() directly into buildExecutiveReport() to prove Pillar 3 compatibility
    const execReport = buildExecutiveReport({
      days: 30,
      nowMs: NOW_MS,
      homeDir: FAKE_HOME,
      accounts,
      drill: summary,
    });
    expect(execReport.dataSources.hasDrill).toBe(true);
    expect(execReport.resilience.available).toBe(true);
    expect(execReport.resilience.resilienceScore).toBe(summary.overallScore);
    expect(execReport.resilience.grade).toBe(summary.grade);
    expect(execReport.resilience.scenarioCount).toBe(DRILL_BUILTIN_SCENARIOS.length);
    expect(execReport.resilience.alertCoverageOk).toBe(true);
    expect(execReport.resilience.alertCoveragePct).toBe(100);
    expect(JSON.stringify(execReport)).not.toContain(webhookSecretSlug);

    // 4. Live pool & store ledger remain 100% untouched
    expect(JSON.stringify(accounts)).toBe(beforePoolJson);
    expect(store.readRecentAudit(50)).toHaveLength(0);

    // 5. Even when raw NotificationsConfig is injected via getNotificationsConfig, raw webhook URL never leaks
    const rawGetterService = createDrillService({
      getAccounts: () => accounts,
      getNotificationsConfig: () => rawNotifConfig,
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const rawGetterReport = rawGetterService.runDrill({ scenario: "all" }, NOW_MS);
    expect(rawGetterReport.notificationCoverage.coveragePct).toBe(100);
    expect(JSON.stringify(rawGetterReport)).not.toContain(webhookSecretSlug);
    expect(JSON.stringify(rawGetterReport)).not.toContain("hooks.slack.com");

    // 6. Optional dependency failures degrade gracefully without crashing runDrill / getReadinessSummary
    const degradedService = createDrillService({
      getAccounts: () => accounts,
      getTrajectories: () => {
        throw new Error("trajectory unavailable");
      },
      getObservations: () => {
        throw new Error("observations unavailable");
      },
      getCustomModels: () => {
        throw new Error("models unavailable");
      },
      getGuardrailsConfig: () => {
        throw new Error("guardrails unavailable");
      },
      getCurrentSpend: () => {
        throw new Error("spend unavailable");
      },
      getSafeNotificationsConfig: () => {
        throw new Error("notifications unavailable");
      },
      getHostHeadroom: () => {
        throw new Error("headroom unavailable");
      },
      getProfiles: () => {
        throw new Error("profiles unavailable");
      },
      homeDir: FAKE_HOME,
      nowMs: () => NOW_MS,
    });
    const degradedSummary = degradedService.getReadinessSummary(NOW_MS);
    expect(degradedSummary.scenarioCount).toBe(DRILL_BUILTIN_SCENARIOS.length);
    expect(degradedSummary.resilienceScore).toBeGreaterThanOrEqual(0);
    expect(degradedSummary.resilienceScore).toBeLessThanOrEqual(100);
    expect(degradedSummary.alertCoverageOk).toBe(false);
  });
});
