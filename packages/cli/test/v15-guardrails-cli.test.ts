import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type GuardrailEvaluationResult,
  type GuardrailsConfig,
  HeadraceStore,
  loadGuardrailsConfig,
} from "@headrace/core";
import { createGuardrailsService, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runGuardrailsCommand } from "../src/guardrailsCommand.js";

const BASE_NOW = Date.parse("2026-12-29T20:00:00.000Z");
const DAY_MS = 24 * 3_600_000;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openGateways: Array<{ close(): Promise<void> }> = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v15-guardrails-cli-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
    out,
    err,
  };
}

function seedPoolAndSpend(store: HeadraceStore): AccountRecord[] {
  const accounts: AccountRecord[] = [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.18,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "antigravity-1",
      label: "Antigravity Dual-Pool",
      provider: "antigravity",
      planName: "ai-ultra",
      billingKind: "subscription",
      quotaPools: {
        gemini: { label: "Gemini", modelPatterns: ["gemini-*"] },
        "3p": { label: "Third-Party", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-high", "claude-sonnet-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            poolId: "gemini",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          },
          {
            kind: "weekly",
            poolId: "3p",
            remainingFraction: 0.15,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
  ];
  store.savePool(accounts);
  store.appendLedgerEntry({
    timestamp: new Date(BASE_NOW - 1_800_000).toISOString(),
    accountId: "claude-1",
    accountLabel: "Claude Max #1",
    provider: "anthropic",
    billingKind: "subscription",
    modelId: "claude-opus-4-6",
    taskClass: "backend_implementation",
    promptTokens: 500_000,
    completionTokens: 500_000,
    totalTokens: 1_000_000,
    spilloverUrgency: 0.7,
    paceRatio: 1.5,
    rescuedSpillover: true,
    estimatedAvoidedPaygUsd: 25,
  });
  return accounts;
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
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

describe("v1.5.0 Pillar 1 — CLI `headrace guardrails` Command", () => {
  it("supports show, set, check, reset, --json, and strict flag validation in local store mode", async () => {
    const store = makeTempStore();
    seedPoolAndSpend(store);

    // 1. Default show
    const showIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: [],
        flags: {},
        store,
        io: showIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(showIo.out.join("\n")).toContain("Guardrails: DISABLED");
    expect(showIo.out.join("\n")).toContain("$25.00");

    // 2. Set reserve floors, caps, policy, and enable
    const setIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: {
          enable: true,
          "reserve-floor": "20",
          "provider-floor": "anthropic:25",
          "pool-floor": "antigravity:3p:30",
          "soft-daily": "10",
          "hard-daily": "20",
          "soft-monthly": "200",
          "hard-monthly": "500",
          "on-exceeded": "downgrade_local",
          json: true,
        },
        store,
        io: setIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);

    const setPayload = JSON.parse(setIo.out.join("\n")) as {
      config: GuardrailsConfig;
      currentSpend: { dailyUsd: number; monthlyUsd: number };
      evaluation: GuardrailEvaluationResult;
    };
    expect(setPayload.config.enabled).toBe(true);
    expect(setPayload.config.defaultReserveFloorPct).toBe(20);
    expect(setPayload.config.providerReserveFloors).toEqual({ anthropic: 25 });
    expect(setPayload.config.poolReserveFloors).toEqual({ "antigravity:3p": 30 });
    expect(setPayload.config.hardDailyUsd).toBe(20);
    expect(setPayload.config.onBudgetExceeded).toBe("downgrade_local");
    expect(setPayload.evaluation.hardBudgetExceeded).toBe(true);
    expect(setPayload.evaluation.action).toBe("downgrade_local");

    // 3. Check under --traffic-class swarm reports protected pools
    const checkIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["check"],
        flags: { "traffic-class": "swarm", json: true },
        store,
        io: checkIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    const checkPayload = JSON.parse(checkIo.out.join("\n")) as {
      evaluation: GuardrailEvaluationResult;
    };
    expect(checkPayload.evaluation.trafficClass).toBe("swarm");
    expect(
      checkPayload.evaluation.protectedPools
        .map((p) => `${p.accountId}${p.poolId ? `:${p.poolId}` : ""}`)
        .sort(),
    ).toEqual(["antigravity-1:3p", "claude-1"]);

    // 4. --enable=false cleanly disables guardrails (both boolean false and string "false")
    const disableBoolIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: { enable: false, json: true },
        store,
        io: disableBoolIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(false);

    // Re-enable then disable via string "false"
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: { enable: "true", json: true },
        store,
        io: makeIo().io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(true);
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: { enable: "false", json: true },
        store,
        io: makeIo().io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(false);

    // 5. Reset restores defaults
    const resetIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["reset"],
        flags: { json: true },
        store,
        io: resetIo.io,
        deps: { nowMs: () => BASE_NOW },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(false);
    expect(loadGuardrailsConfig(store).onBudgetExceeded).toBe("warn");

    // 6. Invalid commands & flags return exit code 1
    const invalidCases: Array<{ pos: string[]; flags?: Record<string, string | boolean> }> = [
      { pos: ["bogus"] },
      { pos: ["show", "extra"] },
      { pos: ["set"], flags: {} }, // no mutation flags
      { pos: ["set"], flags: { enable: true, disable: true } },
      { pos: ["set"], flags: { "reserve-floor": "96" } },
      { pos: ["set"], flags: { "reserve-floor": "-1" } },
      { pos: ["set"], flags: { "provider-floor": "invalidprov:20" } },
      { pos: ["set"], flags: { "pool-floor": "alice@corp.com:20" } },
      { pos: ["set"], flags: { "pool-floor": "__proto__:20" } },
      { pos: ["set"], flags: { "soft-daily": "50", "hard-daily": "20" } },
      { pos: ["set"], flags: { "on-exceeded": "explode" } },
      { pos: ["check"], flags: { "traffic-class": "bogus" } },
    ];
    for (const tc of invalidCases) {
      const badIo = makeIo();
      const code = await runGuardrailsCommand({
        positionals: tc.pos,
        flags: tc.flags ?? {},
        store,
        io: badIo.io,
        deps: { nowMs: () => BASE_NOW },
      });
      expect(code, `expected exit 1 for ${JSON.stringify(tc)}`).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("bridges --gateway via resolveLocalGatewayBridgeTarget (auth/admin headers, secret scrubbing, and non-loopback vault suppression)", async () => {
    const store = makeTempStore();
    const accounts = seedPoolAndSpend(store);

    const authToken = "hr_v15_cli_auth_vault_111111";
    const adminToken = "hr_v15_cli_admin_vault_222222";
    const vaultAuthPath = path.join(store.homeDir, "vault", "gateway-auth.token");
    const vaultAdminPath = path.join(store.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(vaultAuthPath, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(vaultAdminPath, `${adminToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: store.homeDir,
      accounts,
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      probeIntervalMs: 0,
      nowMs: () => BASE_NOW,
    });
    openGateways.push(gw);

    // 1. Live gateway show, set, check, reset
    const showIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["show"],
        flags: { gateway: gw.url, json: true },
        store,
        io: showIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(showIo.out.join("\n")).not.toContain(authToken);
    expect(showIo.out.join("\n")).not.toContain(adminToken);

    const setIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: {
          gateway: gw.url,
          enable: true,
          "reserve-floor": "22",
          "hard-daily": "15",
          "on-exceeded": "block_non_free",
          "traffic-class": "swarm",
          json: true,
        },
        store,
        io: setIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(true);
    expect(loadGuardrailsConfig(store).defaultReserveFloorPct).toBe(22);
    const setJson = JSON.parse(setIo.out.join("\n")) as {
      evaluation: GuardrailEvaluationResult;
    };
    expect(setJson.evaluation.trafficClass).toBe("swarm");
    expect(setJson.evaluation.protectedPools.length).toBeGreaterThanOrEqual(2);

    const checkIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["check"],
        flags: { gateway: gw.url, "traffic-class": "swarm", json: true },
        store,
        io: checkIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    const checkJson = JSON.parse(checkIo.out.join("\n")) as {
      evaluation: GuardrailEvaluationResult;
    };
    expect(checkJson.evaluation.hardBudgetExceeded).toBe(true);
    expect(checkJson.evaluation.protectedPools.length).toBeGreaterThanOrEqual(2);

    const resetIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["reset"],
        flags: { gateway: gw.url, "traffic-class": "arena", json: true },
        store,
        io: resetIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(loadGuardrailsConfig(store).enabled).toBe(false);
    const resetJson = JSON.parse(resetIo.out.join("\n")) as {
      evaluation: GuardrailEvaluationResult;
    };
    expect(resetJson.evaluation.trafficClass).toBe("arena");

    // 2. Verify read-only show/check NEVER attach X-Headrace-Admin-Token and errors scrub secrets
    const seenAdminOnRead: Array<string | undefined> = [];
    const customSrv = http.createServer((req, res) => {
      if (req.method === "GET" || req.url?.startsWith("/api/guardrails/evaluate")) {
        seenAdminOnRead.push(
          typeof req.headers["x-headrace-admin-token"] === "string"
            ? req.headers["x-headrace-admin-token"]
            : undefined,
        );
        const svc = createGuardrailsService({
          store,
          getAccounts: () => accounts,
          nowMs: () => BASE_NOW,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: svc.getConfig(),
            currentSpend: svc.getCurrentSpend(BASE_NOW),
            evaluation: svc.evaluate({ nowMs: BASE_NOW }),
          }),
        );
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Denied auth=${authToken} admin=${adminToken}` }));
    });
    await new Promise<void>((resolve) => customSrv.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(customSrv);
    const addr = customSrv.address();
    const srvUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    expect(
      await runGuardrailsCommand({
        positionals: ["show"],
        flags: { gateway: srvUrl, json: true },
        store,
        io: makeIo().io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(
      await runGuardrailsCommand({
        positionals: ["check"],
        flags: { gateway: srvUrl, json: true },
        store,
        io: makeIo().io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(seenAdminOnRead).toEqual([undefined, undefined]);

    const errIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: { gateway: srvUrl, enable: true },
        store,
        io: errIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(1);
    expect(errIo.err.join("\n")).not.toContain(authToken);
    expect(errIo.err.join("\n")).not.toContain(adminToken);

    // 3. Remote non-loopback URL MUST refuse local vault token files and suppress auto-attached vault tokens
    let remoteFetched = false;
    const remoteRefuseIo = makeIo();
    expect(
      await runGuardrailsCommand({
        positionals: ["show"],
        flags: {
          gateway: "https://remote.headrace.example.com",
          "auth-token-file": vaultAuthPath,
        },
        store,
        io: remoteRefuseIo.io,
        deps: {
          nowMs: () => BASE_NOW,
          watchEnv: {},
          fetch: (async () => {
            remoteFetched = true;
            return new Response("{}", { status: 200 });
          }) as typeof fetch,
        },
      }),
    ).toBe(1);
    expect(remoteFetched).toBe(false);
    expect(remoteRefuseIo.err.join("\n")).toMatch(/non-loopback/i);

    let capturedRemoteHeaders: Record<string, string> = {};
    expect(
      await runGuardrailsCommand({
        positionals: ["set"],
        flags: {
          gateway: "https://remote.headrace.example.com",
          enable: true,
        },
        store,
        io: makeIo().io,
        deps: {
          nowMs: () => BASE_NOW,
          watchEnv: {},
          fetch: (async (_url, init) => {
            capturedRemoteHeaders = Object.fromEntries(new Headers(init?.headers).entries());
            return new Response(
              JSON.stringify({
                config: { schemaVersion: 1, enabled: true, onBudgetExceeded: "warn" },
                currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
                evaluation: {
                  evaluatedAt: new Date(BASE_NOW).toISOString(),
                  enabled: true,
                  trafficClass: "interactive",
                  policy: "warn",
                  currentSpend: { dailyUsd: 0, monthlyUsd: 0 },
                  breaches: [],
                  protectedPools: [],
                  hardBudgetExceeded: false,
                  action: "allow",
                  recommendedActions: [],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }) as typeof fetch,
        },
      }),
    ).toBe(0);
    expect(capturedRemoteHeaders.authorization).toBeUndefined();
    expect(capturedRemoteHeaders["x-headrace-admin-token"]).toBeUndefined();
  });
});
