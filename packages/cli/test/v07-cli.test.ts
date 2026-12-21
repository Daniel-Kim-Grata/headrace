import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HeadraceStore, createDemoPool } from "@headrace/core";
import { writeEvidencePack } from "@headrace/sandboxes";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

const tempHomes: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v07-cli-"));
  tempHomes.push(dir);
  return dir;
}

async function execCli(
  argv: string[],
  stdinText?: string,
): Promise<{ code: number; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(argv, {
    stdout: (l) => outLines.push(l),
    stderr: (l) => errLines.push(l),
    ...(stdinText !== undefined ? { stdin: async () => stdinText } : {}),
  });
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@headrace/cli v0.7.0 vault secrets, gateway init-token, savings series/export, and signed evidence CLI", () => {
  it("manages 0600 gateway tokens, stdin-only encrypted vault secrets, CSV/series exports, and Ed25519 evidence verification", async () => {
    const home = makeTempHome();

    // 1. auth init-token creates 0600 token file and NEVER prints raw token to stdout
    const tok1 = await execCli(["auth", "init-token", "--home", home, "--json"]);
    expect(tok1.code).toBe(0);
    const tok1Json = JSON.parse(tok1.out) as { tokenPath: string; created: boolean };
    expect(tok1Json.created).toBe(true);
    const actualToken = fs.readFileSync(tok1Json.tokenPath, "utf8").trim();
    expect(actualToken).toMatch(/^[0-9a-f]{64}$/);
    expect(tok1.out).not.toContain(actualToken);

    // 2. auth set-secret refuses raw secrets on argv, accepts stdin, lists metadata without exposing secret
    const badArgv = await execCli([
      "auth",
      "set-secret",
      "prod-key",
      "sk-leaked-in-ps",
      "--home",
      home,
    ]);
    expect(badArgv.code).toBe(1);
    expect(badArgv.err).toMatch(/stdin/i);

    const setRes = await execCli(
      ["auth", "set-secret", "prod-key", "--home", home, "--json"],
      "sk-top-secret-42\n",
    );
    expect(setRes.code).toBe(0);
    expect(setRes.out).not.toContain("sk-top-secret-42");

    const listRes = await execCli(["auth", "list-secrets", "--home", home, "--json"]);
    expect(listRes.code).toBe(0);
    expect(listRes.out).toContain("prod-key");
    expect(listRes.out).not.toContain("sk-top-secret-42");

    const addAcc = await execCli([
      "pool",
      "add",
      "--home",
      home,
      "--id",
      "vault-api-1",
      "--provider",
      "openai",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.openai.com/v1",
      "--api-key-secret",
      "prod-key",
      "--models",
      "gpt-5.3-codex",
      "--json",
    ]);
    expect(addAcc.code).toBe(0);
    const savedAcc = new HeadraceStore(home).loadPool().find((a) => a.id === "vault-api-1");
    expect(savedAcc?.apiKeySecretRef).toBe("prod-key");

    const delRes = await execCli(["auth", "delete-secret", "prod-key", "--home", home, "--json"]);
    expect(delRes.code).toBe(0);
    expect(JSON.parse(delRes.out).deleted).toBe(true);

    // 3. savings --series and --export csv (--out rejects symlink!)
    const store = new HeadraceStore(home);
    const demo = createDemoPool();
    const sub = demo[0];
    if (!sub) throw new Error("Missing demo account");
    store.appendLedgerEntry({
      timestamp: "2026-12-20T12:00:00.000Z",
      accountId: sub.id,
      accountLabel: "=INJECT(1)",
      provider: sub.provider,
      billingKind: sub.billingKind,
      modelId: sub.models[0] ?? "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 300,
      completionTokens: 200,
      totalTokens: 500,
      spilloverUrgency: 0.8,
      paceRatio: 2.0,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.01,
    });

    const seriesRes = await execCli(["savings", "--series", "day", "--home", home, "--json"]);
    expect(seriesRes.code).toBe(0);
    expect(JSON.parse(seriesRes.out).totalBuckets).toBe(1);

    const outCsv = path.join(home, "ledger.csv");
    const exportRes = await execCli([
      "savings",
      "--export",
      "csv",
      "--out",
      outCsv,
      "--home",
      home,
      "--json",
    ]);
    expect(exportRes.code).toBe(0);
    expect(fs.readFileSync(outCsv, "utf8")).toContain("'=INJECT(1)");

    const symCsv = path.join(home, "sym.csv");
    fs.symlinkSync(outCsv, symCsv);
    const badExport = await execCli([
      "savings",
      "--export",
      "csv",
      "--out",
      symCsv,
      "--home",
      home,
    ]);
    expect(badExport.code).toBe(1);

    // 4. evidence keygen & verify --require-signed
    const kg = await execCli(["evidence", "keygen", "--home", home, "--json"]);
    expect(kg.code).toBe(0);
    const kgJson = JSON.parse(kg.out) as { keyId: string; publicKeyPath: string };
    expect(kgJson.keyId).toMatch(/^[0-9a-f]{16}$/);

    const signedPack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 12,
      command: ["echo", "ok"],
      stdout: "ok",
      stderr: "",
    });
    const evPass = await execCli([
      "evidence",
      "verify",
      signedPack.packDir,
      "--require-signed",
      "--home",
      home,
      "--json",
    ]);
    expect(evPass.code).toBe(0);
    const evPassJson = JSON.parse(evPass.out) as { valid: boolean; trustedSigner: boolean };
    expect(evPassJson.valid).toBe(true);
    expect(evPassJson.trustedSigner).toBe(true);

    const unsignedPack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 5,
      command: ["echo", "unsigned"],
      stdout: "ok",
      stderr: "",
      sign: false,
    });
    const evFail = await execCli([
      "evidence",
      "verify",
      unsignedPack.packDir,
      "--require-signed",
      "--home",
      home,
      "--json",
    ]);
    expect(evFail.code).toBe(1);

    // 5. serve --require-auth rejects conflicting --auth-token
    const conflictServe = await execCli([
      "serve",
      "--require-auth",
      "--auth-token",
      "abc",
      "--home",
      home,
    ]);
    expect(conflictServe.code).toBe(1);
    expect(conflictServe.err).toMatch(/Use only one of/);
  });
});
