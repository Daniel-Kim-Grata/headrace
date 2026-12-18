import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HEADRACE_VERSION } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

describe("headrace CLI v0.4.0 hive subcommands", () => {
  let tmpHome = "";

  afterEach(() => {
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("runs version and hive post/blackboard/query/promote/reject/handoff/consolidate end to end", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-v04-"));

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    // 1. Version
    const ver = await run(["version", "--json"]);
    expect(ver.code).toBe(0);
    expect(JSON.parse(ver.stdout)).toEqual({ name: "headrace", version: HEADRACE_VERSION });

    // Seed demo pool with zero pacing for fast spillover consolidation
    expect((await run(["pool", "demo"])).code).toBe(0);
    const poolPath = path.join(tmpHome, "pool.json");
    const seeded = JSON.parse(fs.readFileSync(poolPath, "utf8")) as Array<{ minPacingMs?: number }>;
    for (const acc of seeded) acc.minPacingMs = 0;
    fs.writeFileSync(poolPath, JSON.stringify(seeded, null, 2));

    // 2. Post verified contract + quarantined sandbox write
    const postContract = await run([
      "hive",
      "post",
      "--workspace",
      "cli-ws",
      "--kind",
      "interface_contract",
      "--title",
      "FIFO lock fairness",
      "--summary",
      "Vault locks wake waiters in FIFO order without starvation",
      "--files",
      "packages/core/src/vaultLock.ts:40-95",
      "--tags",
      "locks,concurrency",
      "--verified",
      "--json",
    ]);
    expect(postContract.code).toBe(0);
    const contractId = (JSON.parse(postContract.stdout) as { record: { id: string } }).record.id;
    expect(contractId).toMatch(/^hive_/);

    // Re-post identical contract -> deduplicated confirmation=2
    const confirmContract = await run([
      "hive",
      "post",
      "--workspace",
      "cli-ws",
      "--kind",
      "interface_contract",
      "--title",
      "FIFO lock fairness",
      "--summary",
      "Vault locks wake waiters in FIFO order without starvation",
      "--files",
      "packages/core/src/vaultLock.ts:40-95",
      "--verified",
      "--json",
    ]);
    expect(confirmContract.code).toBe(0);
    expect(
      (
        JSON.parse(confirmContract.stdout) as {
          deduplicated: boolean;
          record: { confirmations: number };
        }
      ).record.confirmations,
    ).toBe(2);

    const postSandbox = await run([
      "hive",
      "post",
      "--workspace",
      "cli-ws",
      "--kind",
      "fact",
      "--title",
      "Sandbox probe",
      "--summary",
      "Untrusted sandbox note",
      "--origin",
      "sandbox",
      "--json",
    ]);
    expect(postSandbox.code).toBe(0);
    const sbId = (
      JSON.parse(postSandbox.stdout) as { record: { id: string; verificationStatus: string } }
    ).record.id;

    const postSandboxBad = await run([
      "hive",
      "post",
      "--workspace",
      "cli-ws",
      "--kind",
      "fact",
      "--title",
      "Bad sandbox claim",
      "--summary",
      "Discard me",
      "--origin",
      "sandbox",
      "--json",
    ]);
    const sbBadId = (JSON.parse(postSandboxBad.stdout) as { record: { id: string } }).record.id;

    // 3. Blackboard hides quarantined until --include-quarantined or promoted
    const boardBefore = await run(["hive", "blackboard", "--workspace", "cli-ws", "--json"]);
    expect(boardBefore.code).toBe(0);
    expect((JSON.parse(boardBefore.stdout) as { records: unknown[] }).records).toHaveLength(1);

    // Promote sbId, reject sbBadId
    const prom = await run([
      "hive",
      "promote",
      sbId,
      "--workspace",
      "cli-ws",
      "--evidence",
      "ev_cli_pack_1",
      "--json",
    ]);
    expect(prom.code).toBe(0);

    const rej = await run([
      "hive",
      "reject",
      sbBadId,
      "--workspace",
      "cli-ws",
      "--reason",
      "Failed check",
      "--json",
    ]);
    expect(rej.code).toBe(0);

    // 4. Query via BM25 + human output
    const queriedJson = await run([
      "hive",
      "query",
      "vaultLock starvation",
      "--workspace",
      "cli-ws",
      "--json",
    ]);
    expect(queriedJson.code).toBe(0);
    const hits = (JSON.parse(queriedJson.stdout) as { hits: Array<{ record: { id: string } }> })
      .hits;
    expect(hits[0]?.record.id).toBe(contractId);

    const queriedHuman = await run(["hive", "query", "vaultLock", "--workspace", "cli-ws"]);
    expect(queriedHuman.code).toBe(0);
    expect(queriedHuman.stdout).toContain("FIFO lock fairness");

    // 5. Handoff capsule
    const handoff = await run([
      "hive",
      "handoff",
      "--workspace",
      "cli-ws",
      "--goal",
      "Continue lock fairness rollout",
      "--budget",
      "1200",
      "--json",
    ]);
    expect(handoff.code).toBe(0);
    const cap = JSON.parse(handoff.stdout) as {
      workspaceId: string;
      recommendedAccountId: string;
      resumePrompt: string;
    };
    expect(cap.workspaceId).toBe("cli-ws");
    expect(["codex-pro-2", "gemini-pro-1"]).toContain(cap.recommendedAccountId);
    expect(cap.resumePrompt).toContain("FIFO lock fairness");

    // 6. Consolidate (Phase 1 auto-promotes multi-confirmed contractId into durable memory)
    const consolidated = await run([
      "hive",
      "consolidate",
      "--workspace",
      "cli-ws",
      "--mode",
      "local",
      "--json",
    ]);
    expect(consolidated.code).toBe(0);
    const consReport = JSON.parse(consolidated.stdout) as {
      autoPromotedCount: number;
      summary: { activeMemoryCount: number };
    };
    expect(consReport.autoPromotedCount).toBe(1);
    expect(consReport.summary.activeMemoryCount).toBe(1);

    // Invalid kind fails closed with exit code 1
    const badKind = await run([
      "hive",
      "post",
      "--workspace",
      "cli-ws",
      "--kind",
      "not_a_kind",
      "--title",
      "x",
      "--summary",
      "y",
    ]);
    expect(badKind.code).toBe(1);
    expect(badKind.stderr).toContain("Invalid '--kind'");

    // 7. `compose --run` automatically links to the default resolved Hive workspace
    const composedRun = await run([
      "compose",
      "Verify ops preflight",
      "--pack",
      "ops-preflight-verify",
      "--cwd",
      tmpHome,
      "--run",
      "--json",
    ]);
    expect(composedRun.code).toBe(0);
    const runReport = JSON.parse(composedRun.stdout) as { workspaceId?: string };
    expect(runReport.workspaceId).toBeTruthy();

    // 8. `hive consolidate --mode spillover` keeps `activeTasks === 0` in pool.json and preserves weekly quota windows
    await run([
      "hive",
      "post",
      "--workspace",
      "spill-cli-ws",
      "--kind",
      "fact",
      "--title",
      "Spillover note 1",
      "--summary",
      "First spillover note",
      "--json",
    ]);
    await run([
      "hive",
      "post",
      "--workspace",
      "spill-cli-ws",
      "--kind",
      "fact",
      "--title",
      "Spillover note 2",
      "--summary",
      "Second spillover note",
      "--json",
    ]);
    const spillCons = await run([
      "hive",
      "consolidate",
      "--workspace",
      "spill-cli-ws",
      "--mode",
      "spillover",
      "--json",
    ]);
    expect(spillCons.code).toBe(0);
    const savedPoolAfter = JSON.parse(fs.readFileSync(poolPath, "utf8")) as Array<{
      id: string;
      activeTasks: number;
      quota: { windows: Array<{ kind: string }> };
    }>;
    expect(savedPoolAfter.every((a) => a.activeTasks === 0)).toBe(true);
    const codexAcc = savedPoolAfter.find((a) => a.id === "codex-pro-2");
    expect(codexAcc?.quota.windows.some((w) => w.kind === "weekly")).toBe(true);

    // 9. `hive handoff --workspace <id>` without `--cwd` does NOT leak unrelated `process.cwd()` git branch/dirty files
    const unrelatedRepo = path.join(tmpHome, "unrelated-git");
    fs.mkdirSync(unrelatedRepo, { recursive: true });
    execFileSync("git", ["-C", unrelatedRepo, "init", "-b", "unrelated-secret-branch"], {
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(unrelatedRepo, "unrelated-dirty.ts"), "export const u = 1;\n");
    const prevCwd = process.cwd();
    process.chdir(unrelatedRepo);
    try {
      const isolatedHandoff = await run([
        "hive",
        "handoff",
        "--workspace",
        "cli-ws",
        "--goal",
        "Isolated workspace handoff",
        "--json",
      ]);
      expect(isolatedHandoff.code).toBe(0);
      const isoCap = JSON.parse(isolatedHandoff.stdout) as {
        branch?: string;
        touchedFiles: string[];
      };
      expect(isoCap.branch).toBeUndefined();
      expect(isoCap.touchedFiles).not.toContain("unrelated-dirty.ts");
    } finally {
      process.chdir(prevCwd);
    }
  });
});
