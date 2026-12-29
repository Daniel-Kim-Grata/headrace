import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  HeadraceStore,
  QuotaTrajectoryTracker,
  acquireVaultLock,
  createDemoPool,
  ensureGatewayTokenFile,
} from "@headrace/core";
import { startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v08-cli-"));
  tempDirs.push(dir);
  return dir;
}

async function execCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.8.0 CLI usability: pool lifecycle, quota updates, ask, connect, ping, and streaming export", () => {
  it("runs complete pool lifecycle: add, quota update, disable, enable, reset-health, clear-window, remove", async () => {
    const home = makeTempHome();

    const addRes = await execCli([
      "pool",
      "add",
      "--id",
      "sub-alpha",
      "--provider",
      "openai",
      "--adapter",
      "mock",
      "--billing",
      "subscription",
      "--models",
      "gpt-5.3-codex",
      "--home",
      home,
      "--json",
    ]);
    expect(addRes.code).toBe(0);

    const quotaRes = await execCli([
      "pool",
      "quota",
      "sub-alpha",
      "--window",
      "weekly",
      "--remaining",
      "100",
      "--resets-in",
      "2d",
      "--home",
      home,
      "--json",
    ]);
    expect(quotaRes.code).toBe(0);
    const quotaJson = JSON.parse(quotaRes.out) as { spilloverUrgency: number };
    expect(quotaJson.spilloverUrgency).toBeGreaterThan(0.75);

    // Add burst_5h too so we can verify --clear-window weekly permanently strips weekly from
    // BOTH pool.json AND auth-state.json WITHOUT a prior reset-health, while keeping burst_5h
    const burstRes = await execCli([
      "pool",
      "quota",
      "sub-alpha",
      "--window",
      "burst_5h",
      "--remaining",
      "80",
      "--resets-in",
      "3h",
      "--home",
      home,
      "--json",
    ]);
    expect(burstRes.code).toBe(0);

    const clearRes = await execCli([
      "pool",
      "quota",
      "sub-alpha",
      "--clear-window",
      "weekly",
      "--home",
      home,
      "--json",
    ]);
    expect(clearRes.code).toBe(0);
    const clearJson = JSON.parse(clearRes.out) as {
      removed: boolean;
      quota: { windows: Array<{ kind: string }> };
      spilloverUrgency: number;
    };
    expect(clearJson.removed).toBe(true);
    expect(clearJson.quota.windows.some((w) => w.kind === "weekly")).toBe(false);
    expect(clearJson.quota.windows.some((w) => w.kind === "burst_5h")).toBe(true);

    // Reload via pool status -> weekly must NOT resurrect from auth-state.json!
    const statusAfterClear = await execCli(["pool", "status", "--home", home, "--json"]);
    expect(statusAfterClear.code).toBe(0);
    const statusAfterClearJson = JSON.parse(statusAfterClear.out) as {
      accounts: Array<{ account: { id: string; quota: { windows: Array<{ kind: string }> } } }>;
    };
    const alphaReloaded = statusAfterClearJson.accounts.find((a) => a.account.id === "sub-alpha");
    expect(alphaReloaded?.account.quota.windows.some((w) => w.kind === "weekly")).toBe(false);
    expect(alphaReloaded?.account.quota.windows.some((w) => w.kind === "burst_5h")).toBe(true);

    // Empty --clear-window value must be rejected explicitly (not "Flag '--window' is required")
    const emptyClear = await execCli([
      "pool",
      "quota",
      "sub-alpha",
      "--clear-window",
      "   ",
      "--home",
      home,
    ]);
    expect(emptyClear.code).toBe(1);
    expect(emptyClear.err).toMatch(/--clear-window/);

    // Persist a throttle lockout into auth-state.json, then run pool disable -> stale cooldown
    // and throttle message must NOT resurrect on reload!
    const store = new HeadraceStore(home);
    const poolBeforeDisable = store.loadPool();
    const alphaBeforeDisable = poolBeforeDisable.find((a) => a.id === "sub-alpha");
    if (!alphaBeforeDisable) throw new Error("expected sub-alpha");
    const seedBroker = new AuthBroker({ lockDir: store.locksDir });
    seedBroker.recordError(
      alphaBeforeDisable,
      {
        accountId: "sub-alpha",
        provider: "openai",
        httpStatus: 429,
        message: "Rate limited burst cap",
      },
      Date.now(),
    );
    await seedBroker.saveToStore(store, poolBeforeDisable, undefined, Date.now());

    const disableRes = await execCli(["pool", "disable", "sub-alpha", "--home", home, "--json"]);
    expect(disableRes.code).toBe(0);
    expect(JSON.parse(disableRes.out).health).toBe("disabled");

    const statusWhileDisabled = await execCli(["pool", "status", "--home", home, "--json"]);
    expect(statusWhileDisabled.code).toBe(0);
    const disabledAlpha = (
      JSON.parse(statusWhileDisabled.out) as {
        accounts: Array<{
          account: {
            id: string;
            health: string;
            cooldownUntil?: string;
            lastHealthMessage?: string;
          };
        }>;
      }
    ).accounts.find((a) => a.account.id === "sub-alpha");
    expect(disabledAlpha?.account.health).toBe("disabled");
    expect(disabledAlpha?.account.cooldownUntil).toBeUndefined();
    expect(disabledAlpha?.account.lastHealthMessage).toBe("Disabled by operator");

    // reset-health preserves disabled state
    const resetDisabled = await execCli([
      "pool",
      "reset-health",
      "sub-alpha",
      "--home",
      home,
      "--json",
    ]);
    expect(resetDisabled.code).toBe(0);
    expect(JSON.parse(resetDisabled.out).health).toBe("disabled");

    const enableRes = await execCli(["pool", "enable", "sub-alpha", "--home", home, "--json"]);
    expect(enableRes.code).toBe(0);
    expect(JSON.parse(enableRes.out).health).toBe("healthy");

    // pool add rejects sensitive host env vars and rejects --api-key-env on non-openai_compat
    const badEnvRes = await execCli([
      "pool",
      "add",
      "--id",
      "bad-env-acc",
      "--provider",
      "custom",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.example.test/v1",
      "--api-key-env",
      "HEADRACE_VAULT_KEY",
      "--models",
      "gpt-5-mini",
      "--home",
      home,
    ]);
    expect(badEnvRes.code).toBe(1);
    expect(badEnvRes.err).toMatch(/sensitive host environment variable/i);

    // pool add rejects reserved prototype account IDs and AWS_* env vars
    const protoIdRes = await execCli([
      "pool",
      "add",
      "--id",
      "constructor",
      "--provider",
      "openai",
      "--adapter",
      "mock",
      "--models",
      "gpt-5-mini",
      "--home",
      home,
    ]);
    expect(protoIdRes.code).toBe(1);

    const awsEnvRes = await execCli([
      "pool",
      "add",
      "--id",
      "aws-leak-acc",
      "--provider",
      "custom",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.example.test/v1",
      "--api-key-env",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "--models",
      "gpt-5-mini",
      "--home",
      home,
    ]);
    expect(awsEnvRes.code).toBe(1);
    expect(awsEnvRes.err).toMatch(/sensitive host environment variable/i);

    const wrongAdapterEnv = await execCli([
      "pool",
      "add",
      "--id",
      "bad-adapter-env",
      "--provider",
      "openai",
      "--adapter",
      "codex_cli",
      "--api-key-env",
      "OPENAI_API_KEY",
      "--models",
      "gpt-5.3-codex",
      "--home",
      home,
    ]);
    expect(wrongAdapterEnv.code).toBe(1);
    expect(wrongAdapterEnv.err).toMatch(/only valid with '--adapter openai_compat'/i);

    const removeRes = await execCli(["pool", "remove", "sub-alpha", "--home", home, "--json"]);
    expect(removeRes.code).toBe(0);
    expect(JSON.parse(removeRes.out).remainingAccounts).toBe(0);

    // Removing again fails cleanly
    expect((await execCli(["pool", "remove", "sub-alpha", "--home", home])).code).toBe(1);
  });

  it("dispatches prompts directly via headrace ask (with --with-hive, --stream, and ledger recording) and streams savings export", async () => {
    const home = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", home])).code).toBe(0);

    // Seed a Hive record to verify --with-hive injection
    const postRes = await execCli([
      "hive",
      "post",
      "--workspace",
      "ask-ws",
      "--kind",
      "interface_contract",
      "--title",
      "Idempotency Key Contract",
      "--summary",
      "Always deduplicate webhook events by stripe_event_id.",
      "--verified",
      "--home",
      home,
      "--json",
    ]);
    expect(postRes.code).toBe(0);

    const askRes = await execCli([
      "ask",
      "Explain stripe_event_id deduplication",
      "--model",
      "headrace/drain_first/backend_implementation",
      "--with-hive",
      "--workspace",
      "ask-ws",
      "--stream",
      "--home",
      home,
      "--json",
    ]);
    expect(askRes.code).toBe(0);
    const askJson = JSON.parse(askRes.out) as {
      accountId: string;
      preset: string;
      taskClass: string;
      streamed: boolean;
      hiveContextRecordIds: string[];
      content: string;
    };
    expect(askJson.preset).toBe("drain_first");
    expect(askJson.taskClass).toBe("backend_implementation");
    expect(askJson.streamed).toBe(true);
    expect(askJson.hiveContextRecordIds.length).toBeGreaterThan(0);
    expect(askJson.content.length).toBeGreaterThan(0);

    // Verify savings --export csv streams header + recorded row to stdout cleanly
    const csvOut = await execCli(["savings", "--export", "csv", "--home", home]);
    expect(csvOut.code).toBe(0);
    const csvLines = csvOut.out.split("\n").filter(Boolean);
    expect(csvLines[0]).toContain("accountId,accountLabel");
    expect(csvLines.length).toBeGreaterThanOrEqual(2);
    expect(csvLines[1]).toContain(askJson.accountId);
  });

  it("connects to an authenticated local gateway via headrace ping and headrace ask --gateway --stream --auth-token-file", async () => {
    const home = makeTempHome();
    const tokenInfo = await ensureGatewayTokenFile(home);
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(Date.now()));

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      authToken: tokenInfo.token,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
    });
    try {
      // Unauthenticated ping fails with 401
      const unauthPing = await execCli(["ping", "--url", gw.url, "--json"]);
      expect(unauthPing.code).toBe(1);
      expect(JSON.parse(unauthPing.out).status).toBe(401);

      // Authenticated ping succeeds
      const authPing = await execCli([
        "ping",
        "--url",
        gw.url,
        "--auth-token-file",
        tokenInfo.tokenPath,
        "--json",
      ]);
      expect(authPing.code).toBe(0);
      const pingJson = JSON.parse(authPing.out) as { ok: boolean; health: { accounts: number } };
      expect(pingJson.ok).toBe(true);
      expect(pingJson.health.accounts).toBe(5);

      // Gateway streaming ask with --auth-token-file succeeds
      const gwAsk = await execCli([
        "ask",
        "Summarize spillover routing",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenInfo.tokenPath,
        "--model",
        "headrace/drain_first",
        "--stream",
        "--json",
      ]);
      expect(gwAsk.code).toBe(0);
      const gwAskJson = JSON.parse(gwAsk.out) as {
        viaGateway: string;
        streamed: boolean;
        accountId: string;
        content: string;
      };
      expect(gwAskJson.viaGateway).toBe(gw.url);
      expect(gwAskJson.streamed).toBe(true);
      expect(gwAskJson.accountId).toBeTruthy();
      expect(gwAskJson.content.length).toBeGreaterThan(0);

      // headrace connect outputs safe secret-free snippets and rejects insecure remote HTTP
      const connRes = await execCli([
        "connect",
        "mcp",
        "--url",
        gw.url,
        "--require-auth",
        "--home",
        home,
        "--json",
      ]);
      expect(connRes.code).toBe(0);
      expect(connRes.out).not.toContain(tokenInfo.token);
      expect(JSON.parse(connRes.out).snippets[0].target).toBe("mcp");

      // Gateway streaming ask without --class lets gateway infer task class (does not force backend_implementation)
      const inferredAsk = await execCli([
        "ask",
        "Review this pull request for security vulnerabilities and audit findings",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenInfo.tokenPath,
        "--model",
        "headrace/balanced",
        "--json",
      ]);
      expect(inferredAsk.code).toBe(0);
      expect(JSON.parse(inferredAsk.out).taskClass).toBe("adversarial_code_review");

      // headrace connect strips query/hash fragments cleanly
      const queryUrlConn = await execCli([
        "connect",
        "env",
        "--url",
        `${gw.url}/?foo=bar#frag`,
        "--json",
      ]);
      expect(queryUrlConn.code).toBe(0);
      expect(queryUrlConn.out).not.toContain("foo=bar");
      expect(queryUrlConn.out).not.toContain("#frag");

      const badUrl = await execCli(["connect", "env", "--url", "http://example.com:7842"]);
      expect(badUrl.code).toBe(1);
    } finally {
      await gw.close();
    }

    // headrace ping exits 1 against a non-Headrace HTTP 200 endpoint
    const bogusServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>not headrace</html>");
    });
    await new Promise<void>((resolve) => bogusServer.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = bogusServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const bogusPing = await execCli(["ping", "--url", `http://127.0.0.1:${port}`, "--json"]);
      expect(bogusPing.code).toBe(1);
      expect(JSON.parse(bogusPing.out).ok).toBe(false);
    } finally {
      await new Promise<void>((resolve) => bogusServer.close(() => resolve()));
    }
  });

  it("updating or clearing weekly via pool quota preserves fresher sibling burst_5h and its trajectory in auth-state.json", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    const t1 = Date.now() - 3_600_000;
    const t2 = Date.now() - 600_000;
    const demo = createDemoPool(t1);
    const seed = demo[0];
    if (!seed) throw new Error("expected demo account");
    // pool.json has untimestamped burst_5h = 100% at T1
    const acc: AccountRecord = {
      ...structuredClone(seed),
      id: "sibling-guard",
      quota: {
        capturedAt: new Date(t1).toISOString(),
        source: "mock" as const,
        windows: [
          {
            kind: "burst_5h" as const,
            remainingFraction: 1,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: new Date(t1 + 5 * 3_600_000).toISOString(),
          },
          {
            kind: "weekly" as const,
            remainingFraction: 1,
            windowDurationMs: 7 * 24 * 3_600_000,
            resetsAt: new Date(t1 + 7 * 24 * 3_600_000).toISOString(),
          },
        ],
      },
    };
    store.savePool([acc]);

    // auth-state.json has fresher live burst_5h = 20% at T2 with a 2-sample burn trajectory
    const broker = new AuthBroker({ lockDir: store.locksDir });
    const traj = new QuotaTrajectoryTracker();
    const liveAcc = structuredClone(acc);
    const snap1 = {
      capturedAt: new Date(t2 - 300_000).toISOString(),
      source: "cli_rpc" as const,
      windows: [
        {
          kind: "burst_5h" as const,
          remainingFraction: 0.6,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(t1 + 5 * 3_600_000).toISOString(),
          capturedAt: new Date(t2 - 300_000).toISOString(),
        },
      ],
    };
    const snap2 = {
      capturedAt: new Date(t2).toISOString(),
      source: "cli_rpc" as const,
      windows: [
        {
          kind: "burst_5h" as const,
          remainingFraction: 0.2,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(t1 + 5 * 3_600_000).toISOString(),
          capturedAt: new Date(t2).toISOString(),
        },
      ],
    };
    traj.recordSnapshot("sibling-guard", snap1, t2 - 300_000);
    traj.recordSnapshot("sibling-guard", snap2, t2);
    liveAcc.quota = snap2;
    await broker.saveToStore(store, [liveAcc], traj, t2);

    // Update ONLY weekly at T3 -> burst_5h in auth-state.json must STAY at 20% with 2 trajectory samples!
    const updRes = await execCli([
      "pool",
      "quota",
      "sibling-guard",
      "--window",
      "weekly",
      "--remaining",
      "60",
      "--resets-in",
      "3d",
      "--home",
      home,
      "--json",
    ]);
    expect(updRes.code).toBe(0);

    const authAfterUpd = store.loadAuthState();
    const burstAfterUpd = authAfterUpd?.accounts["sibling-guard"]?.quota?.windows.find(
      (w) => w.kind === "burst_5h",
    );
    expect(burstAfterUpd?.remainingFraction).toBeCloseTo(0.2, 5);
    expect(authAfterUpd?.trajectories?.["sibling-guard"]?.burst_5h?.length).toBe(2);

    // Now clear weekly -> burst_5h in auth-state.json must STILL stay at 20% with 2 samples!
    const clrRes = await execCli([
      "pool",
      "quota",
      "sibling-guard",
      "--clear-window",
      "weekly",
      "--home",
      home,
      "--json",
    ]);
    expect(clrRes.code).toBe(0);
    expect(JSON.parse(clrRes.out).removed).toBe(true);

    const authAfterClr = store.loadAuthState();
    const burstAfterClr = authAfterClr?.accounts["sibling-guard"]?.quota?.windows.find(
      (w) => w.kind === "burst_5h",
    );
    expect(burstAfterClr?.remainingFraction).toBeCloseTo(0.2, 5);
    expect(authAfterClr?.trajectories?.["sibling-guard"]?.burst_5h?.length).toBe(2);
    expect(
      authAfterClr?.accounts["sibling-guard"]?.quota?.windows.some((w) => w.kind === "weekly"),
    ).toBe(false);

    // Clearing a window that exists ONLY in auth-state.json (absent from pool.json) still reports removed: true
    const authOnly = store.loadAuthState();
    if (!authOnly?.accounts["sibling-guard"]?.quota) throw new Error("expected auth-state quota");
    authOnly.accounts["sibling-guard"].quota.windows.push({
      kind: "monthly",
      remainingFraction: 0.75,
      windowDurationMs: 30 * 24 * 3_600_000,
      resetsAt: new Date(Date.now() + 10 * 24 * 3_600_000).toISOString(),
      capturedAt: new Date(t2).toISOString(),
    });
    store.saveAuthState(authOnly);

    const authOnlyClr = await execCli([
      "pool",
      "quota",
      "sibling-guard",
      "--clear-window",
      "monthly",
      "--home",
      home,
      "--json",
    ]);
    expect(authOnlyClr.code).toBe(0);
    expect(JSON.parse(authOnlyClr.out).removed).toBe(true);
    expect(
      store
        .loadAuthState()
        ?.accounts["sibling-guard"]?.quota?.windows.some((w) => w.kind === "monthly"),
    ).toBe(false);
  });

  it("handles direct local ask failover when primary account fails and exits 1 on mid-stream SSE event: error", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    // 1. Direct local ask failover: primary account is misconfigured (missing vault secret),
    //    secondary mock account succeeds -> failover recovers, releases reservation, and saves auth-state.json.
    const demo = createDemoPool(Date.now());
    const primarySeed = demo[0];
    const secondarySeed = demo[1];
    if (!primarySeed || !secondarySeed) throw new Error("expected demo accounts");
    const failingPrimary = {
      ...primarySeed,
      id: "broken-primary",
      adapterKind: "openai_compat" as const,
      billingKind: "subscription" as const,
      baseUrl: "https://api.example.test/v1",
      apiKeySecretRef: "missing-secret-ref",
      models: ["gpt-5.3-codex"],
      quota: {
        capturedAt: new Date().toISOString(),
        source: "manual" as const,
        windows: [
          {
            kind: "weekly" as const,
            remainingFraction: 1,
            resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
            windowDurationMs: 7 * 24 * 3_600_000,
          },
        ],
      },
    };
    const healthyBackup = {
      ...secondarySeed,
      id: "healthy-backup",
      adapterKind: "mock" as const,
      billingKind: "subscription" as const,
      baseUrl: undefined,
      apiKeyEnvVar: undefined,
      apiKeySecretRef: undefined,
      models: ["gpt-5.3-codex"],
    };
    store.savePool([failingPrimary, healthyBackup]);

    const failoverAsk = await execCli([
      "ask",
      "Verify failover resilience",
      "--preset",
      "drain_first",
      "--home",
      home,
      "--json",
    ]);
    expect(failoverAsk.code).toBe(0);
    const failoverJson = JSON.parse(failoverAsk.out) as {
      accountId: string;
      attempts: number;
    };
    expect(failoverJson.accountId).toBe("healthy-backup");
    expect(failoverJson.attempts).toBe(2);
    // Persisted auth-state.json recorded the misconfigured circuit_open state on broken-primary
    const savedAuth = store.loadAuthState();
    expect(savedAuth?.accounts["broken-primary"]?.health).toBe("circuit_open");

    // 2. Gateway streaming ask exits 1 with stderr when SSE emits a mid-stream `event: error`
    const midStreamErrAdapter = new MockProviderAdapter();
    midStreamErrAdapter.completeStream = async (account, _req, callbacks) => {
      callbacks.onDelta("partial-chunk ");
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          httpStatus: 502,
          message: "upstream stream reset mid-flight",
        },
      };
    };
    const gwHome = makeTempHome();
    const gwStore = new HeadraceStore(gwHome);
    gwStore.initDirs();
    gwStore.savePool(createDemoPool(Date.now()));
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: gwHome,
      adapters: new AdapterRegistry([midStreamErrAdapter]),
    });
    try {
      const streamFailRes = await execCli([
        "ask",
        "Trigger mid-stream error",
        "--gateway",
        gw.url,
        "--stream",
      ]);
      expect(streamFailRes.code).toBe(1);
      expect(streamFailRes.err).toMatch(/stream error/i);
    } finally {
      await gw.close();
    }
  });

  it("validates headrace serve --admin-token-file security checks (missing, 0644, identical to auth-token-file)", async () => {
    const home = makeTempHome();
    const authFile = path.join(home, "auth.token");
    const adminBadPermFile = path.join(home, "admin-world.token");
    const adminSameFile = path.join(home, "admin-same.token");
    const syntheticToken = `synthetic-cli-token-${"9".repeat(44)}`;
    fs.writeFileSync(authFile, `${syntheticToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminBadPermFile, "synthetic-admin-token-1234567890\n", { mode: 0o644 });
    fs.writeFileSync(adminSameFile, `${syntheticToken}\n`, { mode: 0o600 });

    // Missing admin token file exits 1
    const missingRes = await execCli([
      "serve",
      "--port",
      "0",
      "--home",
      home,
      "--admin-token-file",
      path.join(home, "does-not-exist.token"),
    ]);
    expect(missingRes.code).toBe(1);

    // Non-0600 admin token file exits 1 on POSIX
    if (process.platform !== "win32") {
      const badPermRes = await execCli([
        "serve",
        "--port",
        "0",
        "--home",
        home,
        "--admin-token-file",
        adminBadPermFile,
      ]);
      expect(badPermRes.code).toBe(1);
      expect(badPermRes.err).toMatch(/chmod 600/i);
    }

    // Identical authToken and adminToken fails closed at boot
    const identicalRes = await execCli([
      "serve",
      "--port",
      "0",
      "--home",
      home,
      "--auth-token-file",
      authFile,
      "--admin-token-file",
      adminSameFile,
    ]);
    expect(identicalRes.code).toBe(1);
    expect(identicalRes.err).toMatch(/distinct/i);
  });

  it("propagates auth-state lock failure on --clear-window, deduplicates pool add --models, and terminates stdout newline on mid-stream abort", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);
    store.initDirs();

    // 1. pool add deduplicates --models
    const dedupAdd = await execCli([
      "pool",
      "add",
      "--id",
      "dedup-acc",
      "--provider",
      "openai",
      "--adapter",
      "mock",
      "--billing",
      "subscription",
      "--models",
      "gpt-5.3-codex,gpt-5.3-codex,gpt-5-mini",
      "--home",
      home,
      "--json",
    ]);
    expect(dedupAdd.code).toBe(0);
    expect(JSON.parse(dedupAdd.out).account.models).toEqual(["gpt-5.3-codex", "gpt-5-mini"]);

    // Seed weekly window into both pool.json and auth-state.json, then hold auth-state lock during --clear-window
    expect(
      (
        await execCli([
          "pool",
          "quota",
          "dedup-acc",
          "--window",
          "weekly",
          "--remaining",
          "70",
          "--resets-in",
          "2d",
          "--home",
          home,
        ])
      ).code,
    ).toBe(0);

    const heldAuthLock = await acquireVaultLock(store.locksDir, "auth-state", { timeoutMs: 2_000 });
    try {
      const blockedClear = await execCli([
        "pool",
        "quota",
        "dedup-acc",
        "--clear-window",
        "weekly",
        "--home",
        home,
      ]);
      expect(blockedClear.code).toBe(1);
      expect(blockedClear.err).toMatch(/lock/i);
    } finally {
      heldAuthLock.release();
    }

    // 2. Gateway ask --stream aborted mid-stream after partial chunk terminates stdout with exactly one "\n"
    const gwHome = makeTempHome();
    const gwStore = new HeadraceStore(gwHome);
    gwStore.initDirs();
    gwStore.savePool(createDemoPool(Date.now()));
    const slowGwAdapter = new MockProviderAdapter();
    slowGwAdapter.completeStream = async (account, _req, callbacks, signal) => {
      callbacks.onDelta("partial-gw-chunk");
      await new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 2_000);
      });
      return {
        ok: false,
        error: {
          accountId: account.id,
          provider: account.provider,
          aborted: true,
          message: "Aborted by caller.",
        },
      };
    };
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: gwHome,
      adapters: new AdapterRegistry([slowGwAdapter]),
    });
    try {
      const gwAbort = new AbortController();
      const gwRaw: string[] = [];
      const gwErr: string[] = [];
      const gwCode = await runCli(
        ["ask", "Abort gateway stream mid-flight", "--gateway", gw.url, "--stream"],
        {
          stdout: () => {},
          stderr: (line) => gwErr.push(line),
          stdoutRaw: (chunk) => {
            gwRaw.push(chunk);
            if (chunk === "partial-gw-chunk") gwAbort.abort();
          },
          signal: gwAbort.signal,
        },
      );
      expect(gwCode).toBe(1);
      expect(gwRaw.join("")).toBe("partial-gw-chunk\n");
      expect(gwErr.join("\n")).toMatch(/aborted/i);
    } finally {
      await gw.close();
    }

    // 3. Local ask --stream aborted mid-stream after partial chunk also terminates stdout with exactly one "\n"
    const sseSockets = new Set<import("node:net").Socket>();
    const localSseServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"partial-local-chunk"}}]}\n\n');
      req.on("close", () => {
        res.end();
      });
    });
    localSseServer.on("connection", (sock) => {
      sseSockets.add(sock);
      sock.on("close", () => sseSockets.delete(sock));
    });
    await new Promise<void>((resolve) => localSseServer.listen(0, "127.0.0.1", resolve));
    const sseAddr = localSseServer.address();
    if (!sseAddr || typeof sseAddr === "string") throw new Error("expected tcp address");

    const localHome = makeTempHome();
    const localStore = new HeadraceStore(localHome);
    localStore.initDirs();
    const localSeed = createDemoPool(Date.now())[0];
    if (!localSeed) throw new Error("expected demo seed");
    const localAcc: AccountRecord = {
      ...structuredClone(localSeed),
      id: "local-sse-abort",
      provider: "local",
      adapterKind: "openai_compat",
      billingKind: "local_free",
      baseUrl: `http://127.0.0.1:${sseAddr.port}/v1`,
      apiKeyEnvVar: undefined,
      apiKeySecretRef: undefined,
      models: ["local-sse-model"],
    };
    localStore.savePool([localAcc]);

    try {
      const localAbort = new AbortController();
      const localRaw: string[] = [];
      const localErr: string[] = [];
      const localCode = await runCli(
        ["ask", "Abort local stream mid-flight", "--stream", "--home", localHome],
        {
          stdout: () => {},
          stderr: (line) => localErr.push(line),
          stdoutRaw: (chunk) => {
            localRaw.push(chunk);
            if (chunk === "partial-local-chunk") localAbort.abort();
          },
          signal: localAbort.signal,
        },
      );
      expect(localCode).toBe(1);
      expect(localRaw.join("")).toBe("partial-local-chunk\n");
      expect(localErr.join("\n")).toMatch(/aborted/i);
    } finally {
      for (const sock of sseSockets) sock.destroy();
      await new Promise<void>((resolve) => localSseServer.close(() => resolve()));
    }
  }, 15_000);
});
