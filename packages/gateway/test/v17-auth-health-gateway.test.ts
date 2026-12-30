import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AuthHealthSupervisorReport,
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
});
