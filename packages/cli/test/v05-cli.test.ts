import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
    expect((JSON.parse(rel.out) as { released: boolean }).released).toBe(true);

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
  });
});
