import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AuthBroker, HeadraceStore, HiveMemoryStore } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v05-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function execCli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    stdout: (l) => stdout.push(l),
    stderr: (l) => stderr.push(l),
  });
  return { code, out: stdout.join("\n"), err: stderr.join("\n") };
}

describe("@headrace/cli v0.5.0 auth health, trajectories, and hive coordination commands", () => {
  it("runs auth health, pool trajectories, and full hive claim/conflict/signal/poll/release lifecycle", async () => {
    const home = makeTempHome();

    const demo = await execCli(["pool", "demo", "--home", home, "--json"]);
    expect(demo.code).toBe(0);

    const health = await execCli(["auth", "health", "--home", home, "--json"]);
    expect(health.code).toBe(0);
    const healthJson = JSON.parse(health.out) as { diagnostics: Array<{ accountId: string }> };
    expect(healthJson.diagnostics.length).toBeGreaterThanOrEqual(5);

    const traj = await execCli(["pool", "trajectories", "--home", home, "--json"]);
    expect(traj.code).toBe(0);
    const trajJson = JSON.parse(traj.out) as { trajectories: Record<string, unknown> };
    expect(Object.keys(trajJson.trajectories)).toContain("codex-pro-2");

    // Claim lease
    const claim1 = await execCli([
      "hive",
      "claim",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--agent",
      "agent-a",
      "--paths",
      "packages/core/src/router.ts",
      "--intent",
      "Add trajectory scoring",
      "--json",
    ]);
    expect(claim1.code).toBe(0);
    const claim1Json = JSON.parse(claim1.out) as { granted: boolean; lease: { leaseId: string } };
    expect(claim1Json.granted).toBe(true);

    // Conflicting claim from peer exits 1
    const claim2 = await execCli([
      "hive",
      "claim",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--agent",
      "agent-b",
      "--paths",
      "packages/core/src/router.ts",
      "--intent",
      "Concurrent conflicting edit",
      "--json",
    ]);
    expect(claim2.code).toBe(1);

    // Emit signal & poll delta
    const sig = await execCli([
      "hive",
      "signal",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--kind",
      "contract_ready",
      "--agent",
      "agent-a",
      "--to",
      "agent-b",
      "--summary",
      "Router interface ready for CLI consumer",
      "--json",
    ]);
    expect(sig.code).toBe(0);

    const poll = await execCli([
      "hive",
      "poll",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--agent",
      "agent-b",
      "--since",
      "0",
      "--json",
    ]);
    expect(poll.code).toBe(0);
    const pollJson = JSON.parse(poll.out) as {
      signals: Array<{ summary: string }>;
      activePeerLeases: Array<{ leaseId: string }>;
    };
    expect(pollJson.signals).toHaveLength(1);
    expect(pollJson.activePeerLeases).toHaveLength(1);

    // Release lease
    const rel = await execCli([
      "hive",
      "release",
      claim1Json.lease.leaseId,
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--agent",
      "agent-a",
      "--json",
    ]);
    expect(rel.code).toBe(0);
    const relJson = JSON.parse(rel.out) as Record<string, unknown>;
    expect(relJson.released).toBe(true);
    expect(Object.keys(relJson).sort()).toEqual(["leaseId", "released"]);

    // Release without --agent or --force fails cleanly
    const badRel = await execCli([
      "hive",
      "release",
      claim1Json.lease.leaseId,
      "--home",
      home,
      "--workspace",
      "cli-ws",
    ]);
    expect(badRel.code).toBe(1);

    // Signal without --kind fails cleanly
    const badSig = await execCli([
      "hive",
      "signal",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--agent",
      "agent-a",
      "--summary",
      "Missing kind",
    ]);
    expect(badSig.code).toBe(1);

    // Strict integer validation rejects empty/non-numeric --since and --ttl-sec
    const badSince = await execCli([
      "hive",
      "poll",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--since",
      "",
    ]);
    expect(badSince.code).toBe(1);

    // hive post --links wires linkedRecordIds
    const p1 = await execCli([
      "hive",
      "post",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--kind",
      "fact",
      "--title",
      "Base contract",
      "--summary",
      "Base summary",
      "--json",
    ]);
    expect(p1.code).toBe(0);
    const p1Id = (JSON.parse(p1.out) as { record: { id: string } }).record.id;
    const p2 = await execCli([
      "hive",
      "post",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--kind",
      "fact",
      "--title",
      "Linked follow-up",
      "--summary",
      "Follow-up summary",
      "--links",
      p1Id,
      "--json",
    ]);
    expect(p2.code).toBe(0);
    expect(
      (JSON.parse(p2.out) as { record: { linkedRecordIds?: string[] } }).record.linkedRecordIds,
    ).toEqual([p1Id]);

    // Strict integer validation rejects whitespace/hex/scientific strings on --limit, --budget, --port
    expect(
      (await execCli(["hive", "query", "--home", home, "--workspace", "cli-ws", "--limit", "0x10"]))
        .code,
    ).toBe(1);
    expect(
      (
        await execCli([
          "hive",
          "handoff",
          "--home",
          home,
          "--workspace",
          "cli-ws",
          "--budget",
          "1e3",
        ])
      ).code,
    ).toBe(1);
    expect((await execCli(["serve", "--home", home, "--port", " "])).code).toBe(1);

    // hive handoff hydrates auth-state.json so an auth_expired expiring-surplus account is NEVER recommended
    const store = new HeadraceStore(home);
    const loadedPool = store.loadPool();
    const expiredAcc = loadedPool.find((a) => a.id === "codex-pro-2");
    if (!expiredAcc) throw new Error("Expected codex-pro-2 in demo pool");
    const broker = new AuthBroker({ lockDir: store.locksDir });
    broker.recordError(
      expiredAcc,
      { accountId: expiredAcc.id, provider: expiredAcc.provider, httpStatus: 401, message: "401" },
      Date.now(),
    );
    await broker.saveToStore(store, loadedPool, undefined, Date.now());

    const handoff = await execCli([
      "hive",
      "handoff",
      "--home",
      home,
      "--workspace",
      "cli-ws",
      "--goal",
      "Resume backend work",
      "--json",
    ]);
    expect(handoff.code).toBe(0);
    const handoffJson = JSON.parse(handoff.out) as { recommendedAccountId?: string };
    expect(handoffJson.recommendedAccountId).not.toBe("codex-pro-2");
  });

  it("executes real locked selective pool.json merges across pool probe, auth login, pool add, and hive consolidate without baking runtime lockouts", async () => {
    const binDir = makeTempHome();
    const fakeCodexPath = path.join(binDir, "fake-codex.mjs");
    const futureBurst = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
    const futureWeekly = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

    const makeFakeCodexScript = (deletePathOnLogin?: string): string => `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const cmd = process.argv[2];
if (cmd === "login") {
  ${deletePathOnLogin ? `try { fs.unlinkSync(${JSON.stringify(deletePathOnLogin)}); } catch {}` : ""}
  process.exit(0);
}
if (cmd === "app-server") {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { userAgent: "fake-codex" } }) + "\\n");
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          rateLimits: {
            primary: { usedPercent: 25, resetsAt: ${JSON.stringify(futureBurst)} },
            secondary: { usedPercent: 40, resetsAt: ${JSON.stringify(futureWeekly)} }
          }
        }
      }) + "\\n");
      process.exit(0);
    }
  });
}
`;
    fs.writeFileSync(fakeCodexPath, makeFakeCodexScript(), { mode: 0o755 });

    const prevCodexBin = process.env.HEADRACE_CODEX_BIN;
    const prevTestKey = process.env.HEADRACE_TEST_CONSOLIDATE_KEY;
    process.env.HEADRACE_CODEX_BIN = fakeCodexPath;

    try {
      // 1. Concurrent locked `pool add` preserves both accounts cleanly
      const addHome = makeTempHome();
      const [add1, add2] = await Promise.all([
        execCli([
          "pool",
          "add",
          "--home",
          addHome,
          "--id",
          "codex-alpha",
          "--provider",
          "openai",
          "--adapter",
          "codex_cli",
          "--models",
          "gpt-5.3-codex",
          "--json",
        ]),
        execCli([
          "pool",
          "add",
          "--home",
          addHome,
          "--id",
          "codex-beta",
          "--provider",
          "openai",
          "--adapter",
          "codex_cli",
          "--models",
          "gpt-5.4",
          "--json",
        ]),
      ]);
      expect(add1.code).toBe(0);
      expect(add2.code).toBe(0);
      const addStore = new HeadraceStore(addHome);
      const addedIds = addStore
        .loadPool()
        .map((a) => a.id)
        .sort();
      expect(addedIds).toEqual(["codex-alpha", "codex-beta"]);

      // 2. Real succeeding `pool probe` executes locked selective merge: updates quota + lastProbedAt
      // in pool.json while NEVER baking runtime auth_expired from auth-state.json into pool.json!
      const alphaAcc = addStore.loadPool().find((a) => a.id === "codex-alpha");
      if (!alphaAcc) throw new Error("Missing codex-alpha");
      const errBroker = new AuthBroker({ lockDir: addStore.locksDir });
      const alphaClone = structuredClone(alphaAcc);
      errBroker.recordError(
        alphaClone,
        {
          accountId: alphaClone.id,
          provider: alphaClone.provider,
          httpStatus: 401,
          message: "Token expired",
        },
        Date.now() + 5_000,
      );
      expect(alphaClone.health).toBe("auth_expired");
      await errBroker.saveToStore(addStore, [alphaClone], undefined, Date.now() + 5_000);

      const probeRes = await execCli(["pool", "probe", "--home", addHome, "--json"]);
      expect(probeRes.code).toBe(0);
      const probeJson = JSON.parse(probeRes.out) as {
        results: Array<{ accountId: string; ok: boolean; windows?: number }>;
      };
      expect(probeJson.results.find((r) => r.accountId === "codex-alpha")).toMatchObject({
        accountId: "codex-alpha",
        ok: true,
        windows: 2,
      });
      const afterProbeAlpha = addStore.loadPool().find((a) => a.id === "codex-alpha");
      expect(afterProbeAlpha?.health).toBe("healthy");
      expect(afterProbeAlpha?.lastProbedAt).toBeTruthy();
      expect(
        afterProbeAlpha?.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction,
      ).toBe(0.75);
      expect(
        afterProbeAlpha?.quota.windows.find((w) => w.kind === "weekly")?.remainingFraction,
      ).toBe(0.6);

      // 2b. Real signed-out probe error marks auth_expired in auth-state.json ONLY (never in pool.json)
      const signedOutHome = makeTempHome();
      const signedOutStore = new HeadraceStore(signedOutHome);
      expect(
        (
          await execCli([
            "pool",
            "add",
            "--home",
            signedOutHome,
            "--id",
            "codex-signedout",
            "--provider",
            "openai",
            "--adapter",
            "codex_cli",
            "--models",
            "gpt-5.3-codex",
          ])
        ).code,
      ).toBe(0);
      const fakeCodexSignedOutPath = path.join(binDir, "fake-codex-signedout.mjs");
      fs.writeFileSync(
        fakeCodexSignedOutPath,
        `#!/usr/bin/env node
import readline from "node:readline";
if (process.argv[2] === "app-server") {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { userAgent: "fake-codex" } }) + "\\n");
    } else if (msg.id === 2) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "codex account authentication required to read rate limits" } }) + "\\n");
      process.exit(0);
    }
  });
}
`,
        { mode: 0o755 },
      );
      process.env.HEADRACE_CODEX_BIN = fakeCodexSignedOutPath;
      const soProbeRes = await execCli(["pool", "probe", "--home", signedOutHome, "--json"]);
      expect(soProbeRes.code).toBe(0);
      const soProbeJson = JSON.parse(soProbeRes.out) as {
        results: Array<{ accountId: string; ok: boolean; authExpired?: boolean }>;
      };
      expect(soProbeJson.results[0]).toMatchObject({
        accountId: "codex-signedout",
        ok: false,
        authExpired: true,
      });
      expect(signedOutStore.loadAuthState()?.accounts["codex-signedout"]?.health).toBe(
        "auth_expired",
      );
      expect(signedOutStore.loadPool()[0]?.health).toBe("healthy");

      // Disabled account in pool.json must NEVER be probed (no CLI spawn) or mutated in auth-state.json,
      // and already-auth_expired accounts must preserve their existing stateUpdatedAtMs on repeat probes
      const signedOutTsBefore =
        signedOutStore.loadAuthState()?.accounts["codex-signedout"]?.stateUpdatedAtMs;
      expect(typeof signedOutTsBefore).toBe("number");
      await new Promise((resolve) => setTimeout(resolve, 25));
      const disPool = signedOutStore.loadPool();
      if (!disPool[0]) throw new Error("Missing codex-signedout");
      disPool.push({ ...structuredClone(disPool[0]), id: "codex-disabled", health: "disabled" });
      signedOutStore.savePool(disPool);
      const soProbeRes2 = await execCli(["pool", "probe", "--home", signedOutHome, "--json"]);
      expect(soProbeRes2.code).toBe(0);
      const soProbe2Json = JSON.parse(soProbeRes2.out) as {
        results: Array<{ accountId: string }>;
      };
      expect(soProbe2Json.results.some((r) => r.accountId === "codex-disabled")).toBe(false);
      expect(signedOutStore.loadAuthState()?.accounts["codex-disabled"]?.health).toBeUndefined();
      expect(signedOutStore.loadAuthState()?.accounts["codex-signedout"]?.stateUpdatedAtMs).toBe(
        signedOutTsBefore,
      );
      expect(signedOutStore.loadPool().find((a) => a.id === "codex-disabled")?.health).toBe(
        "disabled",
      );
      process.env.HEADRACE_CODEX_BIN = fakeCodexPath;

      // 3. `auth login` fallback when pool.json is absent during persistLoginToPool MUST save the
      // in-memory pool (never empty `[]`) with recovered health + probed quota!
      const loginHome = makeTempHome();
      const loginStore = new HeadraceStore(loginHome);
      expect(
        (
          await execCli([
            "pool",
            "add",
            "--home",
            loginHome,
            "--id",
            "login-codex",
            "--provider",
            "openai",
            "--adapter",
            "codex_cli",
            "--models",
            "gpt-5.3-codex",
          ])
        ).code,
      ).toBe(0);
      const fakeCodexDelPath = path.join(binDir, "fake-codex-del.mjs");
      fs.writeFileSync(fakeCodexDelPath, makeFakeCodexScript(loginStore.poolPath), { mode: 0o755 });
      process.env.HEADRACE_CODEX_BIN = fakeCodexDelPath;

      const loginRes = await execCli(["auth", "login", "login-codex", "--home", loginHome]);
      expect(loginRes.code).toBe(0);
      const savedAfterLogin = loginStore.loadPool();
      expect(savedAfterLogin).toHaveLength(1);
      expect(savedAfterLogin[0]?.id).toBe("login-codex");
      expect(savedAfterLogin[0]?.health).toBe("healthy");
      expect(savedAfterLogin[0]?.lastRefreshedAt).toBeTruthy();
      expect(
        savedAfterLogin[0]?.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction,
      ).toBe(0.75);

      // 4. `hive consolidate --mode spillover` hitting HTTP 401 records auth_expired ONLY in
      // auth-state.json and NEVER bakes auth_expired into pool.json!
      let serverHits = 0;
      const mock401Server = http.createServer((_req, res) => {
        serverHits += 1;
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
      });
      await new Promise<void>((resolve) => mock401Server.listen(0, "127.0.0.1", () => resolve()));
      const addr = mock401Server.address();
      const mockPort = typeof addr === "object" && addr ? addr.port : 0;

      try {
        const consHome = makeTempHome();
        const consStore = new HeadraceStore(consHome);
        consStore.initDirs();
        process.env.HEADRACE_TEST_CONSOLIDATE_KEY = "sk-test-local-only";
        const now = Date.now();
        consStore.savePool([
          {
            id: "sub-401",
            label: "Expiring Sub 401",
            provider: "openai",
            planName: "pro",
            billingKind: "subscription",
            adapterKind: "openai_compat",
            baseUrl: `http://127.0.0.1:${mockPort}`,
            apiKeyEnvVar: "HEADRACE_TEST_CONSOLIDATE_KEY",
            models: ["gpt-5.4", "gpt-5.3-codex"],
            maxConcurrency: 2,
            activeTasks: 0,
            minPacingMs: 0,
            zeroDataRetention: false,
            allowedTrustTiers: ["public", "private"],
            health: "healthy",
            reliabilityScore: 0.99,
            quota: {
              capturedAt: new Date(now).toISOString(),
              source: "manual",
              windows: [
                {
                  kind: "burst_5h",
                  remainingFraction: 0.95,
                  windowDurationMs: 5 * 60 * 60 * 1000,
                  resetsAt: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
                },
                {
                  kind: "weekly",
                  remainingFraction: 0.95,
                  windowDurationMs: 7 * 24 * 60 * 60 * 1000,
                  resetsAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
                },
              ],
            },
          },
        ]);
        const hive = new HiveMemoryStore(consStore);
        await hive.post(
          {
            workspaceId: "cons-ws",
            kind: "fact",
            title: "Billing idempotency note 1",
            summary: "Use transactional unique event id check.",
            verificationStatus: "verified",
            trustTier: "private",
            provenance: { origin: "agent", agentId: "agent-a" },
          },
          now,
        );
        await hive.post(
          {
            workspaceId: "cons-ws",
            kind: "fact",
            title: "Billing idempotency note 2",
            summary: "Reject duplicate Stripe events cleanly.",
            verificationStatus: "verified",
            trustTier: "private",
            provenance: { origin: "agent", agentId: "agent-b" },
          },
          now + 10,
        );

        const consRes = await execCli([
          "hive",
          "consolidate",
          "--home",
          consHome,
          "--workspace",
          "cons-ws",
          "--mode",
          "spillover",
          "--json",
        ]);
        expect(consRes.code).toBe(0);
        expect(serverHits).toBeGreaterThanOrEqual(1);
        expect(consStore.loadAuthState()?.accounts["sub-401"]?.health).toBe("auth_expired");
        expect(consStore.loadPool().find((a) => a.id === "sub-401")?.health).toBe("healthy");
      } finally {
        await new Promise<void>((resolve) => mock401Server.close(() => resolve()));
      }
    } finally {
      if (prevCodexBin === undefined) {
        Reflect.deleteProperty(process.env, "HEADRACE_CODEX_BIN");
      } else {
        process.env.HEADRACE_CODEX_BIN = prevCodexBin;
      }
      if (prevTestKey === undefined) {
        Reflect.deleteProperty(process.env, "HEADRACE_TEST_CONSOLIDATE_KEY");
      } else {
        process.env.HEADRACE_TEST_CONSOLIDATE_KEY = prevTestKey;
      }
    }
  });

  it("supports doctor headroom telemetry, savings --audit, and eval blind CLI workflows", async () => {
    const home = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", home, "--json"])).code).toBe(0);

    // 1. doctor --json includes live host headroom telemetry
    const docRes = await execCli(["doctor", "--home", home, "--json"]);
    expect(docRes.code).toBe(0);
    const docJson = JSON.parse(docRes.out) as {
      headroom?: { cpuCount: number; totalMemMb: number; memoryFreePercent: number };
    };
    expect(docJson.headroom?.cpuCount).toBeGreaterThanOrEqual(1);
    expect(docJson.headroom?.totalMemMb).toBeGreaterThan(0);

    // 2. savings --audit passes on clean ledger and fails closed on tampered ledger
    const store = new HeadraceStore(home);
    const pool = store.loadPool();
    const sub = pool.find((a) => a.billingKind === "subscription");
    if (!sub) throw new Error("Missing subscription demo account");
    store.appendLedgerEntry({
      timestamp: "2026-12-18T18:00:00.000Z",
      accountId: sub.id,
      accountLabel: sub.label,
      provider: sub.provider,
      billingKind: sub.billingKind,
      modelId: sub.models[0] ?? "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 400,
      completionTokens: 100,
      totalTokens: 500,
      spilloverUrgency: 0.8,
      paceRatio: 1.5,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.005,
    });
    const auditOk = await execCli(["savings", "--audit", "--home", home, "--json"]);
    expect(auditOk.code).toBe(0);
    expect(JSON.parse(auditOk.out).valid).toBe(true);

    // Append a tampered entry with mismatched token sum -> audit fails with exit 1
    store.appendLedgerEntry({
      timestamp: "2026-12-18T18:01:00.000Z",
      accountId: sub.id,
      accountLabel: sub.label,
      provider: sub.provider,
      billingKind: sub.billingKind,
      modelId: sub.models[0] ?? "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 400,
      completionTokens: 100,
      totalTokens: 9999,
      spilloverUrgency: 0.8,
      paceRatio: 1.5,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.005,
    });
    const auditBad = await execCli(["savings", "--audit", "--home", home, "--json"]);
    expect(auditBad.code).toBe(1);
    expect(JSON.parse(auditBad.out).valid).toBe(false);

    // Corrupt NDJSON / malformed lines MUST also fail savings --audit (never silently skipped!)
    const corruptHome = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", corruptHome, "--json"])).code).toBe(0);
    const corruptStore = new HeadraceStore(corruptHome);
    corruptStore.initDirs();
    fs.writeFileSync(
      corruptStore.ledgerPath,
      'CORRUPTED_JSON_LINE\n{"accountId":"codex-pro-2","totalTokens":"99999"}\n',
      { mode: 0o600 },
    );
    const auditCorrupt = await execCli(["savings", "--audit", "--home", corruptHome, "--json"]);
    expect(auditCorrupt.code).toBe(1);
    const auditCorruptJson = JSON.parse(auditCorrupt.out) as {
      valid: boolean;
      anomalies: Array<{ kind: string }>;
    };
    expect(auditCorruptJson.valid).toBe(false);
    expect(auditCorruptJson.anomalies.some((a) => a.kind === "corrupt_line")).toBe(true);
    expect(auditCorruptJson.anomalies.some((a) => a.kind === "negative_or_non_finite_metric")).toBe(
      true,
    );

    // Symlinked ledger file MUST fail cleanly with exit 1 instead of throwing uncaught ELOOP
    const symlinkHome = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", symlinkHome, "--json"])).code).toBe(0);
    const symlinkStore = new HeadraceStore(symlinkHome);
    symlinkStore.initDirs();
    const externalTarget = path.join(symlinkHome, "external-target.ndjson");
    fs.writeFileSync(externalTarget, "", { mode: 0o600 });
    fs.rmSync(symlinkStore.ledgerPath, { force: true });
    fs.symlinkSync(externalTarget, symlinkStore.ledgerPath);
    const auditSymlink = await execCli(["savings", "--audit", "--home", symlinkHome, "--json"]);
    expect(auditSymlink.code).toBe(1);
    expect(auditSymlink.err).toMatch(/symlinked path|ELOOP/i);

    // 3. eval blind generates stripped blind packet and grades verdicts strictly
    const fixturesPath = path.join(home, "fixtures.json");
    const verdictsPassPath = path.join(home, "verdicts-pass.json");
    const verdictsFailPath = path.join(home, "verdicts-fail.json");
    fs.writeFileSync(
      fixturesPath,
      JSON.stringify({
        taskPrompt: "Check product facts strictly.",
        cases: [
          {
            id: "bug-1",
            groundTruth: "defect",
            originalFilename: "secret_bug_screen.png",
            productFacts: "Totals must equal subtotal + tax.",
            artifactContent: "Subtotal $10, Tax $1, Total $15.",
          },
          {
            id: "clean-1",
            groundTruth: "clean_control",
            originalFilename: "secret_clean_screen.png",
            productFacts: "Totals must equal subtotal + tax.",
            artifactContent: "Subtotal $10, Tax $1, Total $11.",
          },
        ],
      }),
    );

    const pktRes = await execCli([
      "eval",
      "blind",
      "--fixtures",
      fixturesPath,
      "--seed",
      "cli-seed-1",
      "--json",
    ]);
    expect(pktRes.code).toBe(0);
    const pkt = JSON.parse(pktRes.out) as {
      blindItems: Array<{ blindId: string }>;
      answerKey: Record<string, { groundTruth: "defect" | "clean_control" }>;
    };
    expect(pkt.blindItems).toHaveLength(2);
    expect(JSON.stringify(pkt.blindItems)).not.toContain("secret_bug_screen.png");

    fs.writeFileSync(
      verdictsPassPath,
      JSON.stringify(
        pkt.blindItems.map((i) => ({
          blindId: i.blindId,
          predicted: pkt.answerKey[i.blindId]?.groundTruth,
        })),
      ),
    );
    const gradePass = await execCli([
      "eval",
      "blind",
      "--fixtures",
      fixturesPath,
      "--seed",
      "cli-seed-1",
      "--verdicts",
      verdictsPassPath,
      "--json",
    ]);
    expect(gradePass.code).toBe(0);
    expect(JSON.parse(gradePass.out).passedGate).toBe(true);

    fs.writeFileSync(
      verdictsFailPath,
      JSON.stringify(pkt.blindItems.map((i) => ({ blindId: i.blindId, predicted: "defect" }))),
    );
    const gradeFail = await execCli([
      "eval",
      "blind",
      "--fixtures",
      fixturesPath,
      "--seed",
      "cli-seed-1",
      "--verdicts",
      verdictsFailPath,
      "--json",
    ]);
    expect(gradeFail.code).toBe(1);
    expect(JSON.parse(gradeFail.out).passedGate).toBe(false);

    // Whitespace-only --min-recall MUST be rejected even without --verdicts (never coerced to 0)
    const badMinRecall = await execCli([
      "eval",
      "blind",
      "--fixtures",
      fixturesPath,
      "--seed",
      "cli-seed-1",
      "--min-recall",
      "   ",
      "--json",
    ]);
    expect(badMinRecall.code).toBe(1);
    expect(badMinRecall.err).toMatch(/--min-recall/);
  });
});
