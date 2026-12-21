import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { AuthBroker, HeadraceStore, createDemoPool, ensureGatewayTokenFile } from "@headrace/core";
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

      const badUrl = await execCli(["connect", "env", "--url", "http://example.com:7842"]);
      expect(badUrl.code).toBe(1);
    } finally {
      await gw.close();
    }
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
});
