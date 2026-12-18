import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthBroker, HeadraceStore } from "@headrace/core";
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

    // pool probe must never bake transient runtime auth-state lockouts back into pool.json
    const probeHome = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", probeHome])).code).toBe(0);
    const probeStore = new HeadraceStore(probeHome);
    const probePool = probeStore.loadPool();
    if (!probePool || !probePool[0]) throw new Error("Missing demo pool for probe test");
    const targetAccId = probePool[0].id;
    probePool[0].adapterKind = "mock";
    probeStore.savePool(probePool);
    const runtimeBroker = new AuthBroker({ lockDir: probeStore.locksDir });
    const cloneForErr = structuredClone(probePool[0]);
    runtimeBroker.recordError(
      cloneForErr,
      {
        accountId: cloneForErr.id,
        provider: cloneForErr.provider,
        httpStatus: 401,
        message: "Token expired",
      },
      Date.now() + 5_000,
    );
    expect(cloneForErr.health).toBe("auth_expired");
    await runtimeBroker.saveToStore(probeStore, [cloneForErr], undefined, Date.now() + 5_000);
    const probeRes = await execCli(["pool", "probe", "--home", probeHome, "--json"]);
    expect(probeRes.code).toBe(0);
    const afterProbePool = probeStore.loadPool();
    expect(afterProbePool?.find((a) => a.id === targetAccId)?.health).toBe("healthy");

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
});
