import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AuthHealthSupervisorReport,
  HeadraceStore,
  type LocalTelemetrySnapshot,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, createAuthHealthService, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makePool(homeDir: string): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(homeDir, ".claude"),
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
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
            remainingFraction: 0.8,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 3 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(homeDir, ".claude-account2"),
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "auth_expired",
      reliabilityScore: 0.4,
      lastHealthMessage: `Auth expired at ${homeDir}/.claude-account2/token`,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [],
      },
    },
    {
      id: "claude-disabled",
      label: "Claude Disabled",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(homeDir, ".claude-work"),
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "disabled",
      reliabilityScore: 0.5,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

function makeTelemetry(homeDir: string, claude2Authenticated: boolean): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        configDir: path.join(homeDir, ".claude"),
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-2",
        label: "Claude Max #2",
        installed: true,
        authenticated: claude2Authenticated,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        configDir: path.join(homeDir, ".claude-account2"),
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-disabled",
        label: "Claude Disabled",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        configDir: path.join(homeDir, ".claude-work"),
        advisories: [],
      },
    ],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [],
    usageByRepo: [],
    totalEstimatedCostUsd: 0,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("@headrace/gateway v1.7.0 Auth Health Supervisor API", () => {
  it("GET /api/auth/health preserves v0.5 backward-compat fields alongside v1.7 supervisor fields, supports refresh=1, and enforces security headers, 405, and strict query allowlist", async () => {
    const home = makeTempDir("headrace-gw-v17-auth-");
    const setupHome = makeTempDir("headrace-gw-v17-user-");
    let telemetryCalls = 0;

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: setupHome,
      accounts: makePool(setupHome),
      collectLocalTelemetryFn: async () => {
        telemetryCalls += 1;
        return makeTelemetry(setupHome, false);
      },
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. Default GET /api/auth/health
    const res = await fetch(`${gw.url}/api/auth/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const body = (await res.json()) as AuthHealthSupervisorReport & {
      persisted: boolean;
      transitions: string[];
      providerHealthMultipliers: Record<string, number>;
      diagnostics: Array<{
        accountId: string;
        effectiveHealth: string;
        lastHealthMessage?: string;
      }>;
    };

    // Preserved v0.5 fields
    expect(typeof body.persisted).toBe("boolean");
    expect(Array.isArray(body.transitions)).toBe(true);
    expect(typeof body.providerHealthMultipliers).toBe("object");
    expect(Array.isArray(body.diagnostics)).toBe(true);
    expect(body.diagnostics.find((d) => d.accountId === "claude-max-2")?.effectiveHealth).toBe(
      "auth_expired",
    );

    // New v1.7 supervisor fields
    expect(body.schemaVersion).toBe(1);
    expect(body.summary).toEqual({
      total: 3,
      healthy: 1,
      expiring_soon: 0,
      auth_expired: 1,
      degraded: 0,
      no_models: 0,
      offline: 1,
      actionRequiredCount: 2,
    });
    expect(body.entries[0]?.accountId).toBe("claude-max-2");
    expect(body.entries[0]?.status).toBe("auth_expired");
    expect(body.entries[0]?.profileAlias).toBe("~/.claude-account2");
    expect(body.entries[0]?.recoveryActions[0]?.command).toBe(
      "CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login",
    );
    expect(JSON.stringify(body)).not.toContain(setupHome);

    // 2. refresh=1 forces fresh telemetry collection
    const beforeRefreshCalls = telemetryCalls;
    const refreshRes = await fetch(`${gw.url}/api/auth/health?refresh=1`);
    expect(refreshRes.status).toBe(200);
    expect(telemetryCalls).toBe(beforeRefreshCalls + 1);

    // 3. Disallowed HTTP method -> 405 + Allow: GET + no-store + nosniff
    const postRes = await fetch(`${gw.url}/api/auth/health`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET");
    expect(postRes.headers.get("cache-control")).toBe("no-store");
    expect(postRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 4. Hostile / duplicate / case-variant / malformed / unknown query params -> 400
    const hostileQueries = [
      "?unknown=1",
      "?refresh=1&refresh=0",
      "?refresh=1&REFRESH=0",
      "?REFRESH=1",
      "?refresh=maybe",
      "?__proto__=1",
      "?constructor=1",
      "?prototype=1",
      "?cwd=/etc",
      "?home=/Users/alice",
      "?homeDir=/tmp",
      "?configDir=/tmp",
      "?headraceHome=/tmp",
      "?refresh=%ZZ",
      "?&refresh=1",
      "?refresh=1&",
      "?",
    ];
    for (const q of hostileQueries) {
      const badRes = await fetch(`${gw.url}/api/auth/health${q}`);
      expect(badRes.status, `Expected 400 for query '${q}'`).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it("POST /api/auth/verify enforces admin auth (403), method/query/body guards, re-probes, clears recovered stale failures, and NEVER re-enables disabled accounts", async () => {
    const home = makeTempDir("headrace-gw-v17-verify-");
    const setupHome = makeTempDir("headrace-gw-v17-verify-user-");
    const authToken = ["hr", "AuthTokenTest123456"].join("_");
    const adminToken = ["hr", "AdminTokenTest987654"].join("_");

    let claude2LoggedIn = false;
    let clock = NOW;

    const fakeAdapter: ProviderAdapter = {
      name: "fake-auth-verify",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "claude-max-2", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async (acc) => {
        if (acc.id === "claude-max-2" && !claude2LoggedIn) {
          return { ok: false, error: "Not logged in · Please run /login" };
        }
        return {
          ok: true,
          quota: {
            capturedAt: iso(clock),
            source: "cli_rpc",
            windows: [
              {
                kind: "weekly",
                remainingFraction: 0.9,
                windowDurationMs: 7 * DAY_MS,
                resetsAt: iso(clock + 5 * DAY_MS),
              },
            ],
          },
        };
      },
    };

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: setupHome,
      accounts: makePool(setupHome),
      adapters: new AdapterRegistry([fakeAdapter]),
      authToken,
      adminToken,
      collectLocalTelemetryFn: async () => makeTelemetry(setupHome, claude2LoggedIn),
      nowMs: () => clock,
    });
    openGateways.push(gw);

    const authHeaders = {
      authorization: `Bearer ${authToken}`,
      "content-type": "application/json",
    };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
    };

    // 1. Disallowed method -> 405 + Allow: POST
    const getVerify = await fetch(`${gw.url}/api/auth/verify`, {
      method: "GET",
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(getVerify.status).toBe(405);
    expect(getVerify.headers.get("allow")).toBe("POST");
    expect(getVerify.headers.get("cache-control")).toBe("no-store");
    expect(getVerify.headers.get("x-content-type-options")).toBe("nosniff");

    // 2. Missing admin token -> 403 fail-closed
    const noAdminRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(noAdminRes.status).toBe(403);
    expect(noAdminRes.headers.get("cache-control")).toBe("no-store");
    expect(noAdminRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 3. Any query param -> 400
    const badQueryRes = await fetch(`${gw.url}/api/auth/verify?refresh=1`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(badQueryRes.status).toBe(400);

    // 4. Invalid / hostile body keys & types -> 400
    const badBodies = [
      { unknownKey: true },
      { cwd: "/etc" },
      { homeDir: "/tmp" },
      { clearStaleFailures: "yes" },
      { accountId: "../etc/passwd" },
      { accountId: "__proto__" },
    ];
    for (const payload of badBodies) {
      const badBodyRes = await fetch(`${gw.url}/api/auth/verify`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify(payload),
      });
      expect(badBodyRes.status, `Expected 400 for body ${JSON.stringify(payload)}`).toBe(400);
      expect(badBodyRes.headers.get("cache-control")).toBe("no-store");
      expect(badBodyRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // Raw JSON with own "__proto__" key -> 400
    const protoBodyRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: adminHeaders,
      body: '{"__proto__":{"polluted":true}}',
    });
    expect(protoBodyRes.status).toBe(400);

    // 5. While claude-max-2 is STILL logged out, verify does NOT clear it
    const verifyBeforeLogin = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(verifyBeforeLogin.status).toBe(200);
    const beforeBody = (await verifyBeforeLogin.json()) as {
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(beforeBody.clearedAccountIds).toEqual([]);
    expect(beforeBody.report.entries.find((e) => e.accountId === "claude-max-2")?.status).toBe(
      "auth_expired",
    );
    expect(beforeBody.report.entries.find((e) => e.accountId === "claude-disabled")?.status).toBe(
      "offline",
    );

    // 6. User re-authenticates claude-max-2; verify with clearStaleFailures=false does NOT mutate health
    claude2LoggedIn = true;
    clock = NOW + 60_000;
    const dryVerifyRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ accountId: "claude-max-2", clearStaleFailures: false }),
    });
    expect(dryVerifyRes.status).toBe(200);
    const dryBody = (await dryVerifyRes.json()) as { clearedAccountIds: string[] };
    expect(dryBody.clearedAccountIds).toEqual([]);
    expect(gw.accounts.find((a) => a.id === "claude-max-2")?.health).toBe("auth_expired");

    // 7. Verify with default clearStaleFailures=true clears claude-max-2 and NEVER re-enables claude-disabled
    clock = NOW + 120_000;
    const healRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(healRes.status).toBe(200);
    expect(healRes.headers.get("cache-control")).toBe("no-store");
    expect(healRes.headers.get("x-content-type-options")).toBe("nosniff");

    const healBody = (await healRes.json()) as {
      verifiedAt: string;
      probed: number;
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(healBody.probed).toBeGreaterThanOrEqual(2);
    expect(healBody.clearedAccountIds).toEqual(["claude-max-2"]);
    expect(gw.accounts.find((a) => a.id === "claude-max-2")?.health).toBe("healthy");
    expect(gw.accounts.find((a) => a.id === "claude-disabled")?.health).toBe("disabled");
    expect(healBody.report.entries.find((e) => e.accountId === "claude-max-2")?.status).toBe(
      "healthy",
    );
    expect(healBody.report.entries.find((e) => e.accountId === "claude-disabled")?.status).toBe(
      "offline",
    );
  });

  it("handles telemetry collection errors gracefully without 500 and single-flights concurrent verify calls", async () => {
    const authBroker = new AuthBroker();
    const accounts = makePool("/Users/alice");
    let probeInvocations = 0;

    const service = createAuthHealthService({
      getAccounts: () => accounts,
      authBroker,
      persistAuthState: false,
      getLocalTelemetry: async () => {
        throw new Error("Simulated telemetry probe timeout");
      },
      probePoolNow: async () => {
        probeInvocations += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { probed: 1, refreshed: 0, transitions: [] };
      },
      clearStaleAuthFailures: async () => [],
      homeDir: "/Users/alice",
      nowMs: () => NOW,
    });

    // Telemetry failure falls back cleanly with an advisory instead of throwing
    const payload = await service.getHealthPayload({ refresh: true });
    expect(payload.schemaVersion).toBe(1);
    expect(payload.summary.total).toBe(3);
    expect(payload.advisories.some((a) => a.toLowerCase().includes("telemetry"))).toBe(true);

    // Concurrent identical POST /api/auth/verify requests coalesce single-flight
    const capturedStatuses: number[] = [];
    const mockHelpers = {
      sendJson: (_res: unknown, code: number) => {
        capturedStatuses.push(code);
      },
      readJsonBody: async () => ({ clearStaleFailures: true }),
      assertAdminAuthorized: () => {},
    };
    const fakeReq = { method: "POST", headers: {} } as never;
    const fakeRes = {} as never;
    const url = new URL("http://127.0.0.1:4444/api/auth/verify");

    await Promise.all([
      service.handleHttpRequest(fakeReq, fakeRes, url, mockHelpers),
      service.handleHttpRequest(fakeReq, fakeRes, url, mockHelpers),
    ]);
    expect(capturedStatuses).toEqual([200, 200]);
    expect(probeInvocations).toBe(1);
  });

  it("enforces 401 unauthenticated, cli_only 403, wrong admin token 403, and pre-parse 403 before invalid query/body parsing", async () => {
    const authToken = ["hr", "AuthGuardToken123456"].join("_");
    const adminToken = ["hr", "AdminGuardToken654321"].join("_");
    const wrongAdminToken = ["hr", "WrongAdminToken000000"].join("_");

    // 1. Gateway with BOTH authToken + adminToken
    const home1 = makeTempDir("headrace-gw-v17-sec1-");
    const user1 = makeTempDir("headrace-gw-v17-sec1-u-");
    const gw1 = await startGateway({
      port: 0,
      headraceHome: home1,
      setupHomeDir: user1,
      accounts: makePool(user1),
      authToken,
      adminToken,
      collectLocalTelemetryFn: async () => makeTelemetry(user1, false),
      nowMs: () => NOW,
    });
    openGateways.push(gw1);

    // (a) Unauthenticated GET /api/auth/health and POST /api/auth/verify -> 401
    const unauthHealth = await fetch(`${gw1.url}/api/auth/health`);
    expect(unauthHealth.status).toBe(401);
    const unauthVerify = await fetch(`${gw1.url}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(unauthVerify.status).toBe(401);

    // (b) Wrong x-headrace-admin-token -> 403
    const wrongAdminRes = await fetch(`${gw1.url}/api/auth/verify`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": wrongAdminToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(wrongAdminRes.status).toBe(403);
    expect(wrongAdminRes.headers.get("cache-control")).toBe("no-store");
    expect(wrongAdminRes.headers.get("x-content-type-options")).toBe("nosniff");

    // Pre-parse 403 fires BEFORE invalid query AND invalid JSON body parsing
    const preParseRes = await fetch(`${gw1.url}/api/auth/verify?unknown=1&__proto__=1`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "x-headrace-admin-token": wrongAdminToken,
        "content-type": "application/json",
      },
      body: "{not-valid-json",
    });
    expect(preParseRes.status).toBe(403);

    // 2. Gateway in cli_only mode (authToken WITHOUT adminToken)
    const home2 = makeTempDir("headrace-gw-v17-sec2-");
    const user2 = makeTempDir("headrace-gw-v17-sec2-u-");
    const gw2 = await startGateway({
      port: 0,
      headraceHome: home2,
      setupHomeDir: user2,
      accounts: makePool(user2),
      authToken,
      collectLocalTelemetryFn: async () => makeTelemetry(user2, false),
      nowMs: () => NOW,
    });
    openGateways.push(gw2);

    // GET /api/auth/health works with Bearer token
    const cliOnlyHealth = await fetch(`${gw2.url}/api/auth/health`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(cliOnlyHealth.status).toBe(200);

    // POST /api/auth/verify returns 403 in cli_only mode even before bad query/body parsing
    const cliOnlyVerify = await fetch(`${gw2.url}/api/auth/verify?cwd=/etc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: "{malformed",
    });
    expect(cliOnlyVerify.status).toBe(403);
    expect(cliOnlyVerify.headers.get("cache-control")).toBe("no-store");
    expect(cliOnlyVerify.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serializes concurrent POST /api/auth/verify calls with different keys cleanly without overlapping probes", async () => {
    const authBroker = new AuthBroker();
    const homeDir = "/Users/alice";
    const accounts = makePool(homeDir);
    const events: string[] = [];
    let callNum = 0;

    const service = createAuthHealthService({
      getAccounts: () => accounts,
      authBroker,
      persistAuthState: false,
      getLocalTelemetry: async () => makeTelemetry(homeDir, true),
      probePoolNow: async () => {
        callNum += 1;
        const n = callNum;
        events.push(`start:${n}`);
        await new Promise((r) => setTimeout(r, 40));
        events.push(`end:${n}`);
        return {
          probed: 1,
          refreshed: 0,
          transitions: [],
          probedOkIds: ["claude-max-2"],
          probeAuthExpiredIds: [],
        };
      },
      clearStaleAuthFailures: async (ids) => {
        for (const id of ids) {
          const acc = accounts.find((a) => a.id === id);
          if (acc && acc.health !== "disabled") acc.health = "healthy";
        }
        return [...ids];
      },
      homeDir,
      nowMs: () => NOW,
    });

    const results: Array<{ clearStaleFailures: boolean; body: { clearedAccountIds: string[] } }> =
      [];
    const url = new URL("http://127.0.0.1:4444/api/auth/verify");

    await Promise.all([
      service.handleHttpRequest({ method: "POST", headers: {} } as never, {} as never, url, {
        sendJson: (_res, _code, body) => {
          results.push({
            clearStaleFailures: false,
            body: body as { clearedAccountIds: string[] },
          });
        },
        readJsonBody: async () => ({ clearStaleFailures: false }),
        assertAdminAuthorized: () => {},
      }),
      service.handleHttpRequest({ method: "POST", headers: {} } as never, {} as never, url, {
        sendJson: (_res, _code, body) => {
          results.push({
            clearStaleFailures: true,
            body: body as { clearedAccountIds: string[] },
          });
        },
        readJsonBody: async () => ({ clearStaleFailures: true }),
        assertAdminAuthorized: () => {},
      }),
    ]);

    // Must execute strictly sequentially: probe 1 finishes before probe 2 starts
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
    expect(results).toHaveLength(2);
    expect(results.find((r) => r.clearStaleFailures === false)?.body.clearedAccountIds).toEqual([]);
    expect(results.find((r) => r.clearStaleFailures === true)?.body.clearedAccountIds).toEqual([
      "claude-max-2",
    ]);
  });

  it("clears stale expired tokenExpiresAt on POST /api/auth/verify so the same response shows healthy + authenticated and persists to pool.json", async () => {
    const home = makeTempDir("headrace-gw-v17-stale-exp-");
    const setupHome = makeTempDir("headrace-gw-v17-stale-exp-user-");
    const store = new HeadraceStore(home);
    store.initDirs();
    const initialPool = makePool(setupHome);
    const claude2 = initialPool.find((a) => a.id === "claude-max-2");
    if (!claude2) throw new Error("expected claude-max-2");
    claude2.tokenExpiresAt = iso(NOW - 2 * HOUR_MS);
    store.savePool(initialPool);

    const fakeAdapter: ProviderAdapter = {
      name: "fake-stale-token-exp",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "claude-max-2", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async () => ({
        ok: true,
        // Probe succeeds without returning tokenExpiresAt -> must clear stale past tokenExpiresAt
        quota: {
          capturedAt: iso(NOW),
          source: "cli_rpc",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.92,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(NOW + 5 * DAY_MS),
            },
          ],
        },
      }),
    };

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: setupHome,
      adapters: new AdapterRegistry([fakeAdapter]),
      collectLocalTelemetryFn: async () => makeTelemetry(setupHome, true),
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const verifyRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };

    expect(verifyBody.clearedAccountIds).toContain("claude-max-2");
    const entry = verifyBody.report.entries.find((e) => e.accountId === "claude-max-2");
    expect(entry?.status).toBe("healthy");
    expect(entry?.authenticated).toBe(true);
    expect(entry?.tokenExpiresAt).toBeUndefined();

    // Persisted pool.json also cleared stale expired tokenExpiresAt
    const persistedClaude2 = store.loadPool().find((a) => a.id === "claude-max-2");
    expect(persistedClaude2?.health).toBe("healthy");
    expect(persistedClaude2?.tokenExpiresAt).toBeUndefined();
  });

  it("does NOT spuriously clear an isolated-vault expired account failing probe 401 even when host CLI is authenticated and another account probes ok", async () => {
    const home = makeTempDir("headrace-gw-v17-iso-401-");
    const setupHome = makeTempDir("headrace-gw-v17-iso-401-u-");

    const pool: AccountRecord[] = [
      {
        id: "codex-host",
        label: "Codex Host",
        provider: "openai",
        planName: "chatgpt-pro",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        useHostHome: true,
        models: ["gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
      },
      {
        id: "codex-vault-expired",
        label: "Codex Isolated Vault",
        provider: "openai",
        planName: "chatgpt-pro",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        useHostHome: false,
        vaultDir: "codex-vault-expired",
        models: ["gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        lastProbedAt: iso(NOW),
        reliabilityScore: 0.4,
        quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
      },
    ];

    const fakeAdapter: ProviderAdapter = {
      name: "fake-iso-401",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "codex-vault-expired", provider: "openai", message: "unused" },
      }),
      probeQuota: async (acc) => {
        if (acc.id === "codex-vault-expired") {
          return { ok: false, error: "HTTP 401 unauthenticated" };
        }
        return {
          ok: true,
          quota: { capturedAt: iso(NOW), source: "cli_rpc", windows: [] },
        };
      },
    };

    const hostOnlyTelemetry: LocalTelemetrySnapshot = {
      capturedAt: iso(NOW),
      providers: [
        {
          provider: "openai",
          adapterKind: "codex_cli",
          accountId: "codex-cli-default",
          label: "Host Codex CLI",
          installed: true,
          authenticated: true,
          useHostHome: true,
          models: ["gpt-5.3-codex"],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      usageByRepo: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: setupHome,
      accounts: pool,
      adapters: new AdapterRegistry([fakeAdapter]),
      collectLocalTelemetryFn: async () => hostOnlyTelemetry,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const probeDirect = await gw.probePoolNow();
    expect(probeDirect.probedOkIds).toContain("codex-host");
    expect(probeDirect.probeAuthExpiredIds).toContain("codex-vault-expired");

    const verifyRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      probed: number;
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };

    expect(verifyBody.probed).toBeGreaterThanOrEqual(1);
    expect(verifyBody.clearedAccountIds).not.toContain("codex-vault-expired");
    expect(gw.accounts.find((a) => a.id === "codex-vault-expired")?.health).toBe("auth_expired");
    expect(
      verifyBody.report.entries.find((e) => e.accountId === "codex-vault-expired")?.status,
    ).toBe("auth_expired");
  });

  it("scrubs unsafe accountIds consistently across entries, diagnostics, advisories, transitions, and clearedAccountIds", async () => {
    const home = makeTempDir("headrace-gw-v17-scrub-");
    const setupHome = "/Users/alice";
    const syntheticHrId = ["hr", "LeakTest12345678"].join("_");
    const unsafeAccounts: AccountRecord[] = [
      {
        id: "alice1",
        label: "alice1",
        provider: "anthropic",
        planName: "claude-max",
        billingKind: "subscription",
        adapterKind: "claude_cli",
        models: ["claude-opus-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        reliabilityScore: 0.4,
        lastProbedAt: "not-a-valid-iso /Users/alice/secret",
        lastRefreshedAt: "\u001b[31m2026-12-29T18:00:00.000Z",
        lastHealthMessage: "Expired for alice1 at /Users/alice/.claude",
        quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
      },
      {
        id: "acct_998877",
        label: "acct_998877",
        provider: "openai",
        planName: "chatgpt-pro",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        models: ["gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        reliabilityScore: 0.4,
        quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
      },
      {
        id: syntheticHrId,
        label: syntheticHrId,
        provider: "google",
        planName: "gemini-pro",
        billingKind: "subscription",
        adapterKind: "gemini_cli",
        models: ["gemini-2.5-pro"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: { capturedAt: iso(NOW), source: "local_telemetry", windows: [] },
      },
    ];

    const fakeAdapter: ProviderAdapter = {
      name: "fake-scrub-adapter",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "alice1", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async () => ({
        ok: true,
        quota: { capturedAt: iso(NOW), source: "cli_rpc", windows: [] },
      }),
    };

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: setupHome,
      accounts: unsafeAccounts,
      adapters: new AdapterRegistry([fakeAdapter]),
      collectLocalTelemetryFn: async () => ({
        capturedAt: iso(NOW),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        usageByRepo: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      }),
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. GET /api/auth/health scrubs entries, advisories, and diagnostics consistently
    const healthRes = await fetch(`${gw.url}/api/auth/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as AuthHealthSupervisorReport & {
      diagnostics: Array<{
        accountId: string;
        label: string;
        lastProbedAt?: string;
        lastRefreshedAt?: string;
        lastHealthMessage?: string;
      }>;
    };

    const healthJson = JSON.stringify(healthBody);
    expect(healthJson.toLowerCase()).not.toContain("alice1");
    expect(healthJson.toLowerCase()).not.toContain("alice");
    expect(healthJson).not.toContain("acct_998877");
    expect(healthJson).not.toContain(syntheticHrId);
    expect(healthJson).not.toContain("\u001b");

    // entries and diagnostics map unsafe accountIds identically
    expect(healthBody.diagnostics.map((d) => d.accountId)).toEqual([
      "account-1",
      "account-2",
      "account-3",
    ]);
    expect(healthBody.entries.map((e) => e.accountId).sort()).toEqual([
      "account-1",
      "account-2",
      "account-3",
    ]);
    // Tampered lastProbedAt & lastRefreshedAt dropped cleanly
    expect(healthBody.diagnostics[0]?.lastProbedAt).toBeUndefined();
    expect(healthBody.diagnostics[0]?.lastRefreshedAt).toBeUndefined();

    // 2. POST /api/auth/verify clears alice1 & acct_998877 and scrubs clearedAccountIds + transitions
    const verifyRes = await fetch(`${gw.url}/api/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      clearedAccountIds: string[];
      transitions: string[];
      report: AuthHealthSupervisorReport & { diagnostics: Array<{ accountId: string }> };
    };
    const verifyJson = JSON.stringify(verifyBody);
    expect(verifyJson.toLowerCase()).not.toContain("alice1");
    expect(verifyJson.toLowerCase()).not.toContain("alice");
    expect(verifyJson).not.toContain("acct_998877");
    expect(verifyJson).not.toContain(syntheticHrId);
    expect(verifyBody.clearedAccountIds).toEqual(["account-1", "account-2"]);
    expect(verifyBody.report.diagnostics.map((d) => d.accountId)).toEqual([
      "account-1",
      "account-2",
      "account-3",
    ]);
  });
});
