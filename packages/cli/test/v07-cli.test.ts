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

    // 2. auth set-secret refuses raw secrets on argv (including after --) and oversized stdin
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

    const badDoubleDash = await execCli([
      "auth",
      "set-secret",
      "prod-key",
      "--home",
      home,
      "--",
      "sk-leaked-after-dd",
    ]);
    expect(badDoubleDash.code).toBe(1);
    expect(badDoubleDash.err).toMatch(/stdin/i);

    const tooBigStdin = await execCli(
      ["auth", "set-secret", "too-big", "--home", home],
      "x".repeat(50 * 1024),
    );
    expect(tooBigStdin.code).toBe(1);
    expect(tooBigStdin.err).toMatch(/exceeds/i);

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

    // Passing --pubkey without --require-signed STILL rejects unsigned pack (no signature-stripping downgrade)
    const evPubkeyUnsigned = await execCli([
      "evidence",
      "verify",
      unsignedPack.packDir,
      "--pubkey",
      kgJson.publicKeyPath,
      "--json",
    ]);
    expect(evPubkeyUnsigned.code).toBe(1);

    // Whitespace-only --pubkey fails closed instead of falling back to local trust store
    const evWhitespacePubkey = await execCli([
      "evidence",
      "verify",
      signedPack.packDir,
      "--pubkey",
      "   ",
      "--home",
      home,
    ]);
    expect(evWhitespacePubkey.code).toBe(1);

    // headrace verify WITHOUT --home (using HEADRACE_HOME env) verifies trustedSigner: true
    const prevEnvHome = process.env.HEADRACE_HOME;
    process.env.HEADRACE_HOME = home;
    try {
      const verifyNoHome = await execCli([
        "verify",
        "--tier",
        "0",
        "--cwd",
        home,
        "--json",
        "--",
        "echo",
        "env-home-ok",
      ]);
      expect(verifyNoHome.code).toBe(0);
      const verifyJson = JSON.parse(verifyNoHome.out) as {
        evidenceValid: boolean;
        signed: boolean;
        trustedSigner: boolean;
      };
      expect(verifyJson.evidenceValid).toBe(true);
      expect(verifyJson.signed).toBe(true);
      expect(verifyJson.trustedSigner).toBe(true);
    } finally {
      if (prevEnvHome === undefined) Reflect.deleteProperty(process.env, "HEADRACE_HOME");
      else process.env.HEADRACE_HOME = prevEnvHome;
    }

    // 5. compose --run --parallel 2 runs mock demo pool cleanly and persists completed run
    const parallelHome = makeTempHome();
    expect((await execCli(["pool", "demo", "--home", parallelHome])).code).toBe(0);
    const composePar = await execCli([
      "compose",
      "Ship backend API",
      "--pack",
      "backend-cicd",
      "--run",
      "--parallel",
      "2",
      "--home",
      parallelHome,
      "--json",
    ]);
    expect(composePar.code).toBe(0);
    expect(JSON.parse(composePar.out).status).toBe("completed");

    const addConflict = await execCli([
      "pool",
      "add",
      "--home",
      home,
      "--id",
      "vault-conflict-1",
      "--provider",
      "openai",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.openai.com/v1",
      "--api-key-env",
      "OPENAI_API_KEY",
      "--api-key-secret",
      "prod-key",
      "--models",
      "gpt-5.3-codex",
    ]);
    expect(addConflict.code).toBe(1);
    expect(addConflict.err).toMatch(/not both/i);

    const addWhitespaceEnv = await execCli([
      "pool",
      "add",
      "--home",
      home,
      "--id",
      "vault-ws-env",
      "--provider",
      "openai",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.openai.com/v1",
      "--api-key-env",
      "   ",
      "--models",
      "gpt-5.3-codex",
    ]);
    expect(addWhitespaceEnv.code).toBe(1);

    const addWhitespaceEnvConflict = await execCli([
      "pool",
      "add",
      "--home",
      home,
      "--id",
      "vault-ws-env-conflict",
      "--provider",
      "openai",
      "--adapter",
      "openai_compat",
      "--base-url",
      "https://api.openai.com/v1",
      "--api-key-env",
      "   ",
      "--api-key-secret",
      "prod-key",
      "--models",
      "gpt-5.3-codex",
    ]);
    expect(addWhitespaceEnvConflict.code).toBe(1);

    // runs resume/approve reject invalid --parallel 0
    const badResumePar = await execCli([
      "runs",
      "resume",
      "run_missing",
      "--parallel",
      "0",
      "--home",
      home,
    ]);
    expect(badResumePar.code).toBe(1);
    expect(badResumePar.err).toMatch(/parallel/i);

    // 6. serve --require-auth rejects conflicting --auth-token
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
