import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { HeadraceStore, createDemoPool, ensureGatewayTokenFile } from "@headrace/core";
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

    const disableRes = await execCli(["pool", "disable", "sub-alpha", "--home", home, "--json"]);
    expect(disableRes.code).toBe(0);
    expect(JSON.parse(disableRes.out).health).toBe("disabled");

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
    expect(JSON.parse(clearRes.out).removed).toBe(true);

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
});
