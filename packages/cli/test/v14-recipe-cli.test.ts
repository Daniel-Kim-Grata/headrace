import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, HeadraceStore } from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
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

function seedDemoAccounts(store: HeadraceStore): AccountRecord[] {
  const accounts: AccountRecord[] = [
    {
      id: "openai-pro",
      label: "OpenAI Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "mock",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max",
      label: "Claude Max",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "mock",
      models: ["claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(NOW),
        source: "mock",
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
  ];
  store.savePool(accounts);
  return accounts;
}

async function execCli(argv: string[], deps?: Parameters<typeof runCli>[2]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
    { nowMs: () => NOW, ...deps },
  );
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("Headrace v1.4.0 CLI `headrace recipe` Command", () => {
  it("lists, inspects, saves (inline & --file), runs (--dry-run), and deletes recipes in local mode", async () => {
    const home = makeTempDir("headrace-v14-recipe-cli-");
    const store = new HeadraceStore(home);
    seedDemoAccounts(store);

    // 1. list
    const listRes = await execCli(["recipe", "list", "--home", home, "--json"]);
    expect(listRes.code).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      builtinCount: number;
      userCount: number;
      recipes: Array<{ id: string }>;
    };
    expect(listJson.builtinCount).toBe(5);
    expect(listJson.userCount).toBe(0);

    // 2. show
    const showRes = await execCli(["recipe", "show", "incident-root-cause", "--home", home]);
    expect(showRes.code).toBe(0);
    expect(showRes.stdout).toContain("Incident Root-Cause Analysis");
    expect(showRes.stdout).toContain("crossFamilyReviewOf=root-cause");

    // 3. save inline
    const saveInline = await execCli([
      "recipe",
      "save",
      "api-debate",
      "--name",
      "API Design Debate",
      "--mode",
      "debate",
      "--goal",
      "Debate {{workspace}}: {{goal}}",
      "--description",
      "Cross-family API design debate",
      "--preset",
      "quality_first",
      "--rounds",
      "3",
      "--parallel",
      "2",
      "--home",
      home,
      "--json",
    ]);
    expect(saveInline.code).toBe(0);
    const savedInline = (
      JSON.parse(saveInline.stdout) as { recipe: { id: string; debateRounds: number } }
    ).recipe;
    expect(savedInline.id).toBe("api-debate");
    expect(savedInline.debateRounds).toBe(3);

    // 4. save from --file
    const recipeFile = path.join(home, "import-recipe.json");
    fs.writeFileSync(
      recipeFile,
      JSON.stringify({
        name: "Imported Security Check",
        description: "Loaded from JSON file",
        topology: "fanout",
        preset: "balanced",
        variables: [
          { name: "goal", description: "Target", required: true },
          { name: "focus", description: "Focus area", required: true },
        ],
        goalTemplate: "Audit {{focus}}: {{goal}}",
      }),
      "utf8",
    );
    const saveFile = await execCli([
      "recipe",
      "save",
      "imported-sec",
      "--file",
      recipeFile,
      "--home",
      home,
    ]);
    expect(saveFile.code).toBe(0);
    expect(saveFile.stdout).toContain("imported-sec");

    // 5. run built-in recipe with --goal, --workspace, --dry-run (verifying single-pass substitution!)
    const runDry = await execCli([
      "recipe",
      "run",
      "pr-adversarial-review",
      "--goal",
      "Audit {{workspace}} routes",
      "--workspace",
      "checkout-api",
      "--dry-run",
      "--home",
      home,
      "--json",
    ]);
    expect(runDry.code).toBe(0);
    const dryJson = JSON.parse(runDry.stdout) as {
      recipeId: string;
      dryRun: boolean;
      record: { goal: string };
      dryRunPlan: { workers: Array<{ workerId: string }> };
    };
    expect(dryJson.recipeId).toBe("pr-adversarial-review");
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.record.goal).toBe(
      "Adversarial PR review for checkout-api: Audit {{workspace}} routes",
    );
    expect(dryJson.dryRunPlan.workers).toHaveLength(3);

    // 6. run user recipe with --vars k=v,k2=v2 and JSON --vars
    const runVarsKv = await execCli([
      "recipe",
      "run",
      "imported-sec",
      "--vars",
      "goal=Verify OAuth,focus=auth-middleware",
      "--dry-run",
      "--home",
      home,
      "--json",
    ]);
    expect(runVarsKv.code).toBe(0);
    expect((JSON.parse(runVarsKv.stdout) as { record: { goal: string } }).record.goal).toBe(
      "Audit auth-middleware: Verify OAuth",
    );

    const runVarsJson = await execCli([
      "recipe",
      "run",
      "imported-sec",
      "--vars",
      '{"goal":"Check CORS","focus":"gateway"}',
      "--dry-run",
      "--home",
      home,
      "--json",
    ]);
    expect(runVarsJson.code).toBe(0);
    expect((JSON.parse(runVarsJson.stdout) as { record: { goal: string } }).record.goal).toBe(
      "Audit gateway: Check CORS",
    );

    // 7. delete user recipe succeeds; built-in deletion fails
    const delUser = await execCli(["recipe", "delete", "imported-sec", "--home", home, "--json"]);
    expect(delUser.code).toBe(0);
    expect(JSON.parse(delUser.stdout)).toEqual({ deleted: true, id: "imported-sec" });

    const delBuiltin = await execCli(["recipe", "delete", "pr-adversarial-review", "--home", home]);
    expect(delBuiltin.code).toBe(1);
    expect(delBuiltin.stderr).toMatch(/built-in/i);
  });

  it("enforces --file symlink, non-regular, size (>256 KiB), and forbidden-key guards", async () => {
    const home = makeTempDir("headrace-v14-recipe-file-guards-");

    // Symlink rejected
    const targetFile = path.join(home, "real.json");
    const symFile = path.join(home, "link.json");
    fs.writeFileSync(
      targetFile,
      JSON.stringify({
        name: "Link",
        topology: "fanout",
        variables: [],
        goalTemplate: "Hi",
      }),
      "utf8",
    );
    fs.symlinkSync(targetFile, symFile);
    const symRes = await execCli([
      "recipe",
      "save",
      "sym-recipe",
      "--file",
      symFile,
      "--home",
      home,
    ]);
    expect(symRes.code).toBe(1);
    expect(symRes.stderr).toMatch(/symlink/i);

    // Directory (non-regular file) rejected
    const dirRes = await execCli(["recipe", "save", "dir-recipe", "--file", home, "--home", home]);
    expect(dirRes.code).toBe(1);
    expect(dirRes.stderr).toMatch(/non-regular/i);

    // Oversized (> 256 KiB) file rejected
    const bigFile = path.join(home, "oversized.json");
    fs.writeFileSync(
      bigFile,
      JSON.stringify({
        name: "Big",
        topology: "fanout",
        variables: [],
        goalTemplate: "x".repeat(300 * 1024),
      }),
      "utf8",
    );
    const bigRes = await execCli([
      "recipe",
      "save",
      "big-recipe",
      "--file",
      bigFile,
      "--home",
      home,
    ]);
    expect(bigRes.code).toBe(1);
    expect(bigRes.stderr).toMatch(/256 KiB/i);

    // Forbidden shell key in --file rejected
    const evilFile = path.join(home, "evil.json");
    fs.writeFileSync(
      evilFile,
      JSON.stringify({
        name: "Evil",
        topology: "fanout",
        variables: [],
        goalTemplate: "Hi",
        command: "id",
      }),
      "utf8",
    );
    const evilRes = await execCli([
      "recipe",
      "save",
      "evil-recipe",
      "--file",
      evilFile,
      "--home",
      home,
    ]);
    expect(evilRes.code).toBe(1);
    expect(evilRes.stderr).toMatch(/Forbidden key 'command'/i);
  });

  it("supports --gateway mode with least-privilege admin token handling and blocks vault token leakage off-loopback", async () => {
    const home = makeTempDir("headrace-v14-recipe-gw-cli-");
    const store = new HeadraceStore(home);
    const accounts = seedDemoAccounts(store);

    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authToken = "c".repeat(48);
    const adminToken = "d".repeat(48);
    const authFile = path.join(vaultDir, "gateway-auth.token");
    const adminFile = path.join(vaultDir, "gateway-admin.token");
    fs.writeFileSync(authFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminFile, `${adminToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts,
      authToken,
      adminToken,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // Loopback auto-discovery lists recipes cleanly
    const gwList = await execCli(["recipe", "list", "--gateway", gw.url, "--home", home, "--json"]);
    expect(gwList.code).toBe(0);
    expect((JSON.parse(gwList.stdout) as { builtinCount: number }).builtinCount).toBe(5);

    // Save via gateway (uses loopback admin token)
    const gwSave = await execCli([
      "recipe",
      "save",
      "gw-saved",
      "--name",
      "Gateway Saved Recipe",
      "--mode",
      "fanout",
      "--goal",
      "Review {{goal}}",
      "--gateway",
      gw.url,
      "--home",
      home,
      "--json",
    ]);
    expect(gwSave.code).toBe(0);
    expect((JSON.parse(gwSave.stdout) as { recipe: { id: string } }).recipe.id).toBe("gw-saved");

    // Dry-run via gateway MUST NOT send admin header; live run MUST send admin header on loopback
    const capturedHeaders: Array<{ path: string; hasAdmin: boolean; hasBearer: boolean }> = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const urlObj = new URL(String(input));
      const hdrs = new Headers(init?.headers);
      capturedHeaders.push({
        path: urlObj.pathname,
        hasAdmin: hdrs.has("x-headrace-admin-token"),
        hasBearer: hdrs.has("authorization"),
      });
      return fetch(input, init);
    };

    const gwDry = await execCli(
      [
        "recipe",
        "run",
        "gw-saved",
        "--goal",
        "Check rate limits",
        "--dry-run",
        "--gateway",
        gw.url,
        "--home",
        home,
        "--json",
      ],
      { fetch: spyingFetch },
    );
    expect(gwDry.code).toBe(0);
    expect(JSON.parse(gwDry.stdout) as { dryRun: boolean; recipeId: string }).toMatchObject({
      dryRun: true,
      recipeId: "gw-saved",
    });
    expect(capturedHeaders[0]).toEqual({
      path: "/api/recipes/gw-saved/run",
      hasAdmin: false,
      hasBearer: true,
    });

    const gwLive = await execCli(
      [
        "recipe",
        "run",
        "gw-saved",
        "--goal",
        "Check rate limits live",
        "--gateway",
        gw.url,
        "--home",
        home,
        "--json",
      ],
      { fetch: spyingFetch },
    );
    expect(gwLive.code).toBe(0);
    expect(JSON.parse(gwLive.stdout) as { dryRun: boolean; recipeId: string }).toMatchObject({
      dryRun: false,
      recipeId: "gw-saved",
    });
    expect(capturedHeaders[1]).toEqual({
      path: "/api/recipes/gw-saved/run",
      hasAdmin: true,
      hasBearer: true,
    });

    // Delete via gateway
    const gwDel = await execCli([
      "recipe",
      "delete",
      "gw-saved",
      "--gateway",
      gw.url,
      "--home",
      home,
      "--json",
    ]);
    expect(gwDel.code).toBe(0);
    expect(JSON.parse(gwDel.stdout)).toEqual({ deleted: true, id: "gw-saved" });

    // Non-loopback URL MUST refuse sending local vault token file!
    let remoteFetchCalled = false;
    const blockedRemote = await execCli(
      [
        "recipe",
        "list",
        "--gateway",
        "https://remote-gateway.example.com",
        "--auth-token-file",
        authFile,
        "--home",
        home,
      ],
      {
        watchEnv: {},
        fetch: (async () => {
          remoteFetchCalled = true;
          throw new Error("Should never reach remote fetch with vault token");
        }) as unknown as typeof fetch,
      },
    );
    expect(blockedRemote.code).toBe(1);
    expect(remoteFetchCalled).toBe(false);
    expect(blockedRemote.stderr).toMatch(/non-loopback/i);
    expect(blockedRemote.stderr).not.toContain(authToken);
    expect(blockedRemote.stderr).not.toContain(adminToken);

    // Non-loopback URL MUST refuse local vault --admin-token-file across save, delete, and live run
    const remoteGatewayUrl = "https://remote.headrace.example.com";
    const remoteAdminCmds: string[][] = [
      [
        "recipe",
        "save",
        "remote-blocked",
        "--name",
        "Remote Blocked",
        "--mode",
        "fanout",
        "--goal",
        "Check {{goal}}",
        "--gateway",
        remoteGatewayUrl,
        "--admin-token-file",
        adminFile,
        "--home",
        home,
      ],
      [
        "recipe",
        "delete",
        "remote-blocked",
        "--gateway",
        remoteGatewayUrl,
        "--admin-token-file",
        adminFile,
        "--home",
        home,
      ],
      [
        "recipe",
        "run",
        "pr-adversarial-review",
        "--goal",
        "Audit remote",
        "--gateway",
        remoteGatewayUrl,
        "--admin-token-file",
        adminFile,
        "--home",
        home,
      ],
    ];
    for (const argv of remoteAdminCmds) {
      let called = false;
      const blockedAdmin = await execCli(argv, {
        watchEnv: {},
        fetch: (async () => {
          called = true;
          throw new Error("Should never reach remote fetch with vault admin token");
        }) as unknown as typeof fetch,
      });
      expect(blockedAdmin.code).toBe(1);
      expect(called).toBe(false);
      expect(blockedAdmin.stderr).toMatch(/non-loopback/i);
      expect(blockedAdmin.stderr).not.toContain(authToken);
      expect(blockedAdmin.stderr).not.toContain(adminToken);
    }

    // Non-loopback URL with NO token flags and watchEnv: {} MUST suppress local vault auto-discovery
    // and send ZERO Authorization or X-Headrace-Admin-Token headers!
    const remoteHeaderLog: Array<{
      method: string;
      path: string;
      hasAuth: boolean;
      hasAdmin: boolean;
    }> = [];
    const mockRemoteFetch: typeof fetch = (async (input: string | URL, init?: RequestInit) => {
      const urlObj = new URL(String(input));
      const hdrs = new Headers(init?.headers);
      remoteHeaderLog.push({
        method: (init?.method ?? "GET").toUpperCase(),
        path: urlObj.pathname,
        hasAuth: hdrs.has("authorization"),
        hasAdmin: hdrs.has("x-headrace-admin-token"),
      });
      if (urlObj.pathname === "/api/recipes" && (init?.method ?? "GET").toUpperCase() === "GET") {
        return new Response(JSON.stringify({ recipes: [], builtinCount: 0, userCount: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if ((init?.method ?? "GET").toUpperCase() === "PUT") {
        return new Response(
          JSON.stringify({ recipe: { id: "remote-no-auth", topology: "fanout" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
        return new Response(JSON.stringify({ deleted: true, id: "remote-no-auth" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          swarmId: "swarm-remote-1",
          dryRun: false,
          status: "pending",
          topology: "fanout",
        }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const noFlagRemoteCmds: string[][] = [
      ["recipe", "list", "--gateway", remoteGatewayUrl, "--home", home, "--json"],
      [
        "recipe",
        "save",
        "remote-no-auth",
        "--name",
        "Remote No Auth",
        "--mode",
        "fanout",
        "--goal",
        "Check {{goal}}",
        "--gateway",
        remoteGatewayUrl,
        "--home",
        home,
        "--json",
      ],
      [
        "recipe",
        "delete",
        "remote-no-auth",
        "--gateway",
        remoteGatewayUrl,
        "--home",
        home,
        "--json",
      ],
      [
        "recipe",
        "run",
        "pr-adversarial-review",
        "--goal",
        "Remote dry run",
        "--dry-run",
        "--gateway",
        remoteGatewayUrl,
        "--home",
        home,
        "--json",
      ],
      [
        "recipe",
        "run",
        "pr-adversarial-review",
        "--goal",
        "Remote live run",
        "--gateway",
        remoteGatewayUrl,
        "--home",
        home,
        "--json",
      ],
    ];
    for (const argv of noFlagRemoteCmds) {
      const res = await execCli(argv, { watchEnv: {}, fetch: mockRemoteFetch });
      expect(res.code).toBe(0);
    }
    expect(remoteHeaderLog).toHaveLength(5);
    for (const entry of remoteHeaderLog) {
      expect(entry.hasAuth).toBe(false);
      expect(entry.hasAdmin).toBe(false);
    }
  });
});
