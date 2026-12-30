import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  type SubscriptionCostsSnapshot,
  loadSubscriptionCostOverrides,
  resolveSubscriptionCostsPath,
} from "@headrace/core";
import { createCostsService, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runCostsCommand } from "../src/costsCommand.js";

const BASE_NOW = Date.parse("2026-12-29T20:00:00.000Z");
const DAY_MS = 24 * 3_600_000;

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openGateways: Array<{ close(): Promise<void> }> = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v13-costs-cli-"));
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

function seedPool(store: HeadraceStore): AccountRecord[] {
  const accounts: AccountRecord[] = [
    {
      id: "claude-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-a1b2c3d4e5f6",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(BASE_NOW).toISOString(),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.7,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 3 * DAY_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-1",
      label: "Codex Pro #1",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "team-codex-group",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.4"],
      maxConcurrency: 2,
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
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: new Date(BASE_NOW + 4 * DAY_MS).toISOString(),
          },
        ],
      },
    },
  ];
  store.savePool(accounts);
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

describe("v1.3.0 Pillar 1 — CLI `headrace costs` Command", () => {
  it("supports show, set (account/plan-group/provider), reset (single & all), --json, and strict input validation in local store mode", async () => {
    const store = makeTempStore();
    seedPool(store);

    // 1. Default show (no positional)
    const showIo = makeIo();
    const showCode = await runCostsCommand({
      positionals: [],
      flags: {},
      store,
      io: showIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(showCode).toBe(0);
    expect(showIo.out.join("\n")).toContain("Total Monthly Budget: $400.00/mo");
    expect(showIo.out.join("\n")).toContain("claude-1");
    expect(showIo.out.join("\n")).toContain("codex-1");

    // 2. Set account override
    const setAccIo = makeIo();
    const setAccCode = await runCostsCommand({
      positionals: ["set", "claude-1", "150"],
      flags: { json: true },
      store,
      io: setAccIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(setAccCode).toBe(0);
    const accSnap = JSON.parse(setAccIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(accSnap.totalMonthlyUsd).toBe(350);
    expect(accSnap.overrides.byAccountId).toEqual({ "claude-1": 150 });
    expect(fs.existsSync(resolveSubscriptionCostsPath(store))).toBe(true);

    // 3. Set plan-group override via auto-detect & explicit --scope plan-group
    const setGrpIo = makeIo();
    const setGrpCode = await runCostsCommand({
      positionals: ["set", "team-codex-group", "75.50"],
      flags: { scope: "plan-group", json: true },
      store,
      io: setGrpIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(setGrpCode).toBe(0);
    const grpSnap = JSON.parse(setGrpIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(grpSnap.totalMonthlyUsd).toBe(225.5);
    expect(grpSnap.overrides.byPlanGroup).toEqual({ "team-codex-group": 75.5 });

    // 4. Set provider override
    const setProvIo = makeIo();
    const setProvCode = await runCostsCommand({
      positionals: ["set", "google", "25"],
      flags: {},
      store,
      io: setProvIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(setProvCode).toBe(0);
    expect(setProvIo.out.join("\n")).toContain("Set provider cost override 'google' = $25.00/mo.");
    expect(loadSubscriptionCostOverrides(store).byProvider).toEqual({ google: 25 });

    // 5. Reset single target
    const resetOneIo = makeIo();
    const resetOneCode = await runCostsCommand({
      positionals: ["reset", "claude-1"],
      flags: { json: true },
      store,
      io: resetOneIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(resetOneCode).toBe(0);
    const afterOne = JSON.parse(resetOneIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(afterOne.overrides.byAccountId).toBeUndefined();
    expect(afterOne.totalMonthlyUsd).toBe(275.5); // $200 inferred + $75.50 planGroup

    // 6. Reset all overrides
    const resetAllIo = makeIo();
    const resetAllCode = await runCostsCommand({
      positionals: ["reset"],
      flags: { json: true },
      store,
      io: resetAllIo.io,
      deps: { nowMs: () => BASE_NOW },
    });
    expect(resetAllCode).toBe(0);
    const afterAll = JSON.parse(resetAllIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(afterAll.overrides).toEqual({});
    expect(afterAll.totalMonthlyUsd).toBe(400);

    // 7. Invalid inputs fail with exit code 1 and clear stderr errors
    const invalidCases: Array<{ pos: string[]; flags?: Record<string, string | boolean> }> = [
      { pos: ["bogus"] },
      { pos: ["set", "claude-1"] },
      { pos: ["set", "claude-1", "-1"] },
      { pos: ["set", "claude-1", "NaN"] },
      { pos: ["set", "claude-1", "Infinity"] },
      { pos: ["set", "claude-1", "abc"] },
      { pos: ["set", "claude-1", "10001"] },
      { pos: ["set", "claude-1", "20usd"] },
      { pos: ["set", "alice@example.com", "20"] },
      { pos: ["set", "__proto__", "20"] },
      { pos: ["set", "claude-1", "20"], flags: { scope: "invalid" } },
      { pos: ["reset"], flags: { scope: "account" } },
      { pos: ["show", "extra"] },
    ];
    for (const tc of invalidCases) {
      const badIo = makeIo();
      const code = await runCostsCommand({
        positionals: tc.pos,
        flags: tc.flags ?? {},
        store,
        io: badIo.io,
        deps: { nowMs: () => BASE_NOW },
      });
      expect(code, `expected failure for ${JSON.stringify(tc)}`).toBe(1);
      expect(badIo.err.length).toBeGreaterThan(0);
    }
  });

  it("bridges --gateway via resolveLocalGatewayBridgeTarget (loopback auth/admin vault tokens, error scrubbing, and remote vault-token refusal)", async () => {
    const store = makeTempStore();
    const accounts = seedPool(store);

    const authToken = "hr_cli_auth_vault_secret_111111";
    const adminToken = "hr_cli_admin_vault_secret_222222";
    const vaultAuthPath = path.join(store.homeDir, "vault", "gateway-auth.token");
    const vaultAdminPath = path.join(store.homeDir, "vault", "gateway-admin.token");
    fs.writeFileSync(vaultAuthPath, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(vaultAdminPath, `${adminToken}\n`, { mode: 0o600 });

    // 1. Live gateway test: show uses auth only; set/reset uses auth + admin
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

    const gwShowIo = makeIo();
    const gwShowCode = await runCostsCommand({
      positionals: ["show"],
      flags: { gateway: gw.url, json: true },
      store,
      io: gwShowIo.io,
      deps: { nowMs: () => BASE_NOW, watchEnv: {} },
    });
    expect(gwShowCode).toBe(0);
    const showSnap = JSON.parse(gwShowIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(showSnap.totalMonthlyUsd).toBe(400);
    expect(gwShowIo.out.join("\n")).not.toContain(authToken);
    expect(gwShowIo.out.join("\n")).not.toContain(adminToken);

    const gwSetIo = makeIo();
    const gwSetCode = await runCostsCommand({
      positionals: ["set", "claude-1", "110"],
      flags: { gateway: gw.url, json: true },
      store,
      io: gwSetIo.io,
      deps: { nowMs: () => BASE_NOW, watchEnv: {} },
    });
    expect(gwSetCode).toBe(0);
    const setSnap = JSON.parse(gwSetIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(setSnap.totalMonthlyUsd).toBe(310);
    expect(loadSubscriptionCostOverrides(store).byAccountId).toEqual({ "claude-1": 110 });

    const gwResetIo = makeIo();
    const gwResetCode = await runCostsCommand({
      positionals: ["reset"],
      flags: { gateway: gw.url, json: true },
      store,
      io: gwResetIo.io,
      deps: { nowMs: () => BASE_NOW, watchEnv: {} },
    });
    expect(gwResetCode).toBe(0);
    const resetSnap = JSON.parse(gwResetIo.out.join("\n")) as SubscriptionCostsSnapshot;
    expect(resetSnap.totalMonthlyUsd).toBe(400);

    // 2. Verify show never sends X-Headrace-Admin-Token and errors scrub secrets
    const seenAdminOnShow: Array<string | undefined> = [];
    const customSrv = http.createServer((req, res) => {
      if (req.method === "GET") {
        seenAdminOnShow.push(
          typeof req.headers["x-headrace-admin-token"] === "string"
            ? req.headers["x-headrace-admin-token"]
            : undefined,
        );
        const svc = createCostsService({
          store,
          getAccounts: () => accounts,
          nowMs: () => BASE_NOW,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(svc.getCostsSnapshot()));
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Rejected auth=${authToken} admin=${adminToken}`,
        }),
      );
    });
    await new Promise<void>((resolve) => customSrv.listen(0, "127.0.0.1", () => resolve()));
    openServers.push(customSrv);
    const srvAddr = customSrv.address();
    const srvPort = typeof srvAddr === "object" && srvAddr ? srvAddr.port : 0;
    const srvUrl = `http://127.0.0.1:${srvPort}`;

    const spyShowIo = makeIo();
    expect(
      await runCostsCommand({
        positionals: ["show"],
        flags: { gateway: srvUrl, json: true },
        store,
        io: spyShowIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(0);
    expect(seenAdminOnShow[0]).toBeUndefined();

    const errScrubIo = makeIo();
    expect(
      await runCostsCommand({
        positionals: ["set", "claude-1", "100"],
        flags: { gateway: srvUrl },
        store,
        io: errScrubIo.io,
        deps: { nowMs: () => BASE_NOW, watchEnv: {} },
      }),
    ).toBe(1);
    expect(errScrubIo.err.join("\n")).not.toContain(authToken);
    expect(errScrubIo.err.join("\n")).not.toContain(adminToken);

    // 3. Remote non-loopback URL MUST refuse local vault auth & admin tokens!
    let remoteFetched = false;
    const remoteAuthIo = makeIo();
    const remoteAuthCode = await runCostsCommand({
      positionals: ["show"],
      flags: {
        gateway: "https://remote.headrace.example.com",
        "auth-token-file": vaultAuthPath,
      },
      store,
      io: remoteAuthIo.io,
      deps: {
        nowMs: () => BASE_NOW,
        watchEnv: {},
        fetch: (async () => {
          remoteFetched = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(remoteAuthCode).toBe(1);
    expect(remoteFetched).toBe(false);
    expect(remoteAuthIo.err.join("\n")).toMatch(/non-loopback/i);

    const remoteAdminIo = makeIo();
    const remoteAdminCode = await runCostsCommand({
      positionals: ["set", "claude-1", "99"],
      flags: {
        gateway: "https://remote.headrace.example.com",
        "admin-token-file": vaultAdminPath,
      },
      store,
      io: remoteAdminIo.io,
      deps: {
        nowMs: () => BASE_NOW,
        watchEnv: {},
        fetch: (async () => {
          remoteFetched = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(remoteAdminCode).toBe(1);
    expect(remoteFetched).toBe(false);
    expect(remoteAdminIo.err.join("\n")).toMatch(/non-loopback/i);

    // 4. Remote non-loopback URL WITHOUT token flags MUST NOT auto-attach local vault tokens!
    let capturedRemoteHeaders: Record<string, string> = {};
    const remoteAutoIo = makeIo();
    const remoteAutoCode = await runCostsCommand({
      positionals: ["show"],
      flags: {
        gateway: "https://remote.headrace.example.com",
      },
      store,
      io: remoteAutoIo.io,
      deps: {
        nowMs: () => BASE_NOW,
        watchEnv: {},
        fetch: (async (_url, init) => {
          const hdrs = new Headers(init?.headers);
          capturedRemoteHeaders = Object.fromEntries(hdrs.entries());
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              updatedAt: new Date(BASE_NOW).toISOString(),
              overrides: {},
              effective: [],
              totalMonthlyUsd: 0,
              defaults: {},
              maxCostUsd: 10_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    });
    expect(remoteAutoCode).toBe(0);
    expect(capturedRemoteHeaders.authorization).toBeUndefined();
    expect(capturedRemoteHeaders["x-headrace-admin-token"]).toBeUndefined();

    // 5. Remote non-loopback `costs set` (allowAdmin: true) without token flags ALSO sends zero vault headers!
    let capturedRemoteSetHeaders: Record<string, string> = {};
    const remoteSetIo = makeIo();
    const remoteSetCode = await runCostsCommand({
      positionals: ["set", "claude-1", "150"],
      flags: {
        gateway: "https://remote.headrace.example.com",
      },
      store,
      io: remoteSetIo.io,
      deps: {
        nowMs: () => BASE_NOW,
        watchEnv: {},
        fetch: (async (_url, init) => {
          const hdrs = new Headers(init?.headers);
          capturedRemoteSetHeaders = Object.fromEntries(hdrs.entries());
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              updatedAt: new Date(BASE_NOW).toISOString(),
              overrides: {},
              effective: [],
              totalMonthlyUsd: 0,
              defaults: {},
              maxCostUsd: 10_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    });
    expect(remoteSetCode).toBe(0);
    expect(capturedRemoteSetHeaders.authorization).toBeUndefined();
    expect(capturedRemoteSetHeaders["x-headrace-admin-token"]).toBeUndefined();
  });
});
