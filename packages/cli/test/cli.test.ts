import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

describe("headrace CLI", () => {
  let tmpHome = "";

  afterEach(() => {
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("runs pool demo, status, route, compose, and workflows end to end", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-"));

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const demo = await run(["pool", "demo", "--json"]);
    expect(demo.code).toBe(0);
    expect(JSON.parse(demo.stdout).accounts).toBe(5);

    const status = await run(["pool", "status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Spillover Rescue Alerts");
    expect(status.stdout).toContain("codex-pro-2");

    const routed = await run([
      "route",
      "Fix migration",
      "--class",
      "backend_implementation",
      "--json",
    ]);
    expect(routed.code).toBe(0);
    expect(JSON.parse(routed.stdout).selected.accountId).toBe("codex-pro-2");

    const composed = await run([
      "compose",
      "Build full-stack web checkout with browser QA",
      "--pack",
      "web-human-qa",
      "--json",
    ]);
    expect(composed.code).toBe(0);
    const plan = JSON.parse(composed.stdout) as { packId: string; nodes: unknown[] };
    expect(plan.packId).toBe("web-human-qa");
    expect(plan.nodes.length).toBe(4);

    const workflows = await run(["workflows"]);
    expect(workflows.code).toBe(0);
    expect(workflows.stdout).toContain("creative-content-pipeline");
  });

  it("handles boolean --zero-retention before prompt and fails closed on invalid flags", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-flags-"));
    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const beforePrompt = await run([
      "route",
      "--zero-retention",
      "Audit PHI",
      "--class",
      "multimodal_creative_review",
      "--json",
    ]);
    expect(beforePrompt.code).toBe(0);
    const parsedBefore = JSON.parse(beforePrompt.stdout) as {
      selected: { accountId: string };
      disqualified: Array<{ accountId: string; reasonCode: string }>;
    };
    expect(parsedBefore.selected.accountId).not.toBe("gemini-pro-1");
    expect(parsedBefore.disqualified.find((d) => d.accountId === "gemini-pro-1")?.reasonCode).toBe(
      "zero_retention_required",
    );

    const inlineTrue = await run([
      "route",
      "Audit PHI",
      "--zero-retention=true",
      "--class",
      "multimodal_creative_review",
      "--json",
    ]);
    expect(inlineTrue.code).toBe(0);
    expect(JSON.parse(inlineTrue.stdout).selected.accountId).not.toBe("gemini-pro-1");

    const badPreset = await run(["route", "Test", "--preset", "drain-first"]);
    expect(badPreset.code).toBe(1);
    expect(badPreset.stderr).toContain("Invalid '--preset'");

    const missingTrust = await run(["route", "Test", "--trust"]);
    expect(missingTrust.code).toBe(1);
    expect(missingTrust.stderr).toContain("requires a value");

    const unknownFlag = await run(["route", "Test", "--bogus"]);
    expect(unknownFlag.code).toBe(1);
    expect(unknownFlag.stderr).toContain("Unknown flag");
  });

  it("supports pool add and Tier 0 verify emitting a verified SHA-256 QA Evidence Pack", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-v02-"));
    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const added = await run([
      "pool",
      "add",
      "--id",
      "my-codex",
      "--provider",
      "openai",
      "--adapter",
      "codex_cli",
      "--models",
      "gpt-5.3-codex,gpt-5.4",
      "--json",
    ]);
    expect(added.code).toBe(0);
    const addedJson = JSON.parse(added.stdout) as {
      added: { id: string; zeroDataRetention: boolean };
    };
    expect(addedJson.added.id).toBe("my-codex");
    expect(addedJson.added.zeroDataRetention).toBe(false);

    // Reject raw API key passed into --api-key-env and flag injection in --models
    const rawKey = await run([
      "pool",
      "add",
      "--id",
      "bad-key",
      "--provider",
      "openrouter",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://openrouter.ai/api/v1",
      "--api-key-env",
      "sk-proj-raw-secret",
      "--models",
      "gpt-5.3-codex",
    ]);
    expect(rawKey.code).toBe(1);
    expect(rawKey.stderr).toContain("environment variable name");

    const badModel = await run([
      "pool",
      "add",
      "--id",
      "bad-model",
      "--provider",
      "anthropic",
      "--adapter",
      "claude_cli",
      "--models=--yolo",
    ]);
    expect(badModel.code).toBe(1);
    expect(badModel.stderr).toContain("Invalid model identifier");

    const out: string[] = [];
    const err: string[] = [];
    const verifyCode = await runCli(
      [
        "verify",
        "--tier",
        "0",
        "--cwd",
        tmpHome,
        "--home",
        tmpHome,
        "--json",
        "--",
        process.execPath,
        "-e",
        "console.log('evidence-ok')",
      ],
      { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
    );
    expect(verifyCode).toBe(0);
    const verified = JSON.parse(out.join("\n")) as { verdict: string; evidenceValid: boolean };
    expect(verified.verdict).toBe("passed");
    expect(verified.evidenceValid).toBe(true);
  });

  it("supports v0.3.0 auth login --dry-run, compose --run, runs approve, and savings commands", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-v03-"));
    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    // Add a codex_cli account and check dry-run vault login plan
    expect(
      (
        await run([
          "pool",
          "add",
          "--id",
          "my-codex",
          "--provider",
          "openai",
          "--adapter",
          "codex_cli",
          "--models",
          "gpt-5.3-codex",
        ])
      ).code,
    ).toBe(0);
    const loginDry = await run(["auth", "login", "my-codex", "--dry-run", "--json"]);
    expect(loginDry.code).toBe(0);
    const plan = JSON.parse(loginDry.stdout) as { dryRun: boolean; vaultHome: string };
    expect(plan.dryRun).toBe(true);
    expect(plan.vaultHome).toContain("my-codex");

    // Seed demo pool (zero pacing delay in test home) and execute a composed DAG with approval gate
    expect((await run(["pool", "demo", "--force"])).code).toBe(0);
    const poolPath = path.join(tmpHome, "pool.json");
    const seeded = JSON.parse(fs.readFileSync(poolPath, "utf8")) as Array<{ minPacingMs?: number }>;
    for (const acc of seeded) acc.minPacingMs = 0;
    fs.writeFileSync(poolPath, JSON.stringify(seeded, null, 2));

    const composedRun = await run([
      "compose",
      "Ship mobile StoreKit release",
      "--pack",
      "mobile-app-qa",
      "--run",
      "--json",
    ]);
    expect(composedRun.code).toBe(0);
    const paused = JSON.parse(composedRun.stdout) as {
      runId: string;
      status: string;
      outcomes: Array<{ status: string; approvalDigest?: string }>;
    };
    expect(paused.status).toBe("paused_for_approval");
    const digest = paused.outcomes.find((o) => o.status === "awaiting_approval")?.approvalDigest;
    expect(digest).toMatch(/^[a-f0-9]{64}$/);

    const listed = await run(["runs", "list", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toHaveLength(1);

    const resumed = await run([
      "runs",
      "approve",
      paused.runId,
      "--digest",
      digest ?? "",
      "--json",
    ]);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout).status).toBe("completed");

    const savings = await run(["savings", "--json"]);
    expect(savings.code).toBe(0);
    const savingsJson = JSON.parse(savings.stdout) as { entryCount: number; totalTokens: number };
    expect(savingsJson.entryCount).toBeGreaterThan(0);
    expect(savingsJson.totalTokens).toBeGreaterThan(0);

    // Validate verify --cpus and --memory bounds and tier/runtime restrictions
    const badTierCpus = await run(["verify", "--tier", "0", "--cpus", "2", "--", "true"]);
    expect(badTierCpus.code).toBe(1);
    expect(badTierCpus.stderr).toMatch(/only supported for '--tier 1' and '--tier 2'/i);

    const badTierMem = await run(["verify", "--tier", "0", "--memory", "512", "--", "true"]);
    expect(badTierMem.code).toBe(1);
    expect(badTierMem.stderr).toMatch(/only supported for '--tier 1' and '--tier 2'/i);

    const badTartCpus = await run([
      "verify",
      "--tier",
      "2",
      "--runtime",
      "tart",
      "--cpus",
      "2",
      "--",
      "true",
    ]);
    expect(badTartCpus.code).toBe(1);
    expect(badTartCpus.stderr).toMatch(/tart/i);

    for (const badCpu of ["0", "0.001", "0x2", "1e-100", "NaN", "Infinity"]) {
      const res = await run(["verify", "--tier", "1", "--cpus", badCpu, "--", "true"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/Invalid '--cpus'/i);
    }

    const badMemVal = await run(["verify", "--tier", "2", "--memory", "128", "--", "true"]);
    expect(badMemVal.code).toBe(1);
    expect(badMemVal.stderr).toMatch(/Invalid '--memory'/i);
  });
});
