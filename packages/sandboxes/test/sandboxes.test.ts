import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { composeGoal, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildContainerArgs,
  buildCreativeSensoryCommand,
  buildMobileQaCommand,
  buildPlaywrightQaCommand,
  executeComposedPlan,
  runContainerVerification,
  runWorktreeCheck,
  verifyEvidencePack,
  writeEvidencePack,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

describe("@headrace/sandboxes QA Evidence Packs, Tier 0/1 runners, and DAG execution", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
    Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
  });

  it("writes SHA-256 QA Evidence Packs and detects tampering or path traversal", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ev-"));
    const pack = writeEvidencePack({
      runId: "run-test-1",
      headraceHome: tmpDir,
      commitSha: "abc1234",
      sandboxTier: "tier1_container",
      driver: "oci_rootless_container",
      verdict: "passed",
      exitCode: 0,
      durationMs: 42,
      command: ["npm", "test"],
      stdout: "all passed",
      stderr: "",
      extraFiles: [
        { relativePath: "a11y-report.json", content: JSON.stringify({ violations: 0 }) },
      ],
    });

    expect(verifyEvidencePack(pack.packDir).valid).toBe(true);

    // Tamper with console.ndjson -> verification MUST fail
    fs.appendFileSync(path.join(pack.packDir, "console.ndjson"), "tampered\n");
    const tampered = verifyEvidencePack(pack.packDir);
    expect(tampered.valid).toBe(false);
    expect(tampered.errors.some((e) => e.includes("SHA-256 mismatch"))).toBe(true);

    // Intermediate symlink directory inside packDir MUST be rejected by verifyEvidencePack
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "host-secret");
    const symPack = writeEvidencePack({
      runId: "run-sym-check",
      headraceHome: tmpDir,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 1,
      command: ["true"],
      stdout: "",
      stderr: "",
      extraFiles: [{ relativePath: "sub/secret.txt", content: "host-secret" }],
    });
    fs.rmSync(path.join(symPack.packDir, "sub"), { recursive: true, force: true });
    fs.symlinkSync(outsideDir, path.join(symPack.packDir, "sub"));
    const symCheck = verifyEvidencePack(symPack.packDir);
    expect(symCheck.valid).toBe(false);

    // Path traversal in extraFiles is rejected
    expect(() =>
      writeEvidencePack({
        headraceHome: tmpDir,
        sandboxTier: "tier0_worktree",
        driver: "git_worktree",
        verdict: "passed",
        exitCode: 0,
        durationMs: 1,
        command: ["true"],
        stdout: "",
        stderr: "",
        extraFiles: [{ relativePath: "../escape.txt", content: "nope" }],
      }),
    ).toThrow(/unsafe/i);
  });

  it("builds hardened Tier 1 OCI container args, blocks sensitive mounts, and distinguishes infra_error vs failed", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-oci-"));
    const checkout = path.join(tmpDir, "repo");
    const heldout = path.join(tmpDir, "heldout");
    const home = path.join(tmpDir, "home");
    const vault = path.join(home, "vault");
    fs.mkdirSync(checkout, { recursive: true });
    fs.mkdirSync(heldout, { recursive: true });
    fs.mkdirSync(vault, { recursive: true });

    const args = buildContainerArgs({
      image: "node:22-alpine",
      checkoutDir: checkout,
      heldOutDir: heldout,
      command: ["npm", "test"],
      headraceHome: home,
    });
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges");
    expect(args).toContain("65534:65534");
    expect(args.some((a) => a.endsWith(":/workspace:ro"))).toBe(true);
    expect(args.some((a) => a.endsWith(":/heldout:ro"))).toBe(true);

    // Refuses mounting vault credentials into sandbox (including mixed-case on macOS/Windows)
    expect(() =>
      buildContainerArgs({
        image: "node:22-alpine",
        checkoutDir: vault,
        command: ["ls"],
        headraceHome: home,
      }),
    ).toThrow(/sensitive credential directory/i);

    if (process.platform === "darwin" || process.platform === "win32") {
      expect(() =>
        buildContainerArgs({
          image: "node:22-alpine",
          checkoutDir: path.join(home, "VAULT"),
          command: ["ls"],
          headraceHome: home,
        }),
      ).toThrow(/sensitive credential directory/i);
    }

    // Refuses mounting filesystem root '/' into sandbox
    expect(() =>
      buildContainerArgs({
        image: "node:22-alpine",
        checkoutDir: path.parse(checkout).root,
        command: ["ls"],
        headraceHome: home,
      }),
    ).toThrow(/filesystem root/i);

    // Refuses image flag injection
    expect(() =>
      buildContainerArgs({
        image: "--privileged",
        checkoutDir: checkout,
        command: ["ls"],
        headraceHome: home,
      }),
    ).toThrow(/invalid container image/i);

    // Fake docker exiting 125 -> infra_error (not candidate failure!)
    const fakeDocker = path.join(tmpDir, "fake-docker.mjs");
    fs.writeFileSync(
      fakeDocker,
      `#!/usr/bin/env node\nconsole.error("Cannot connect to the Docker daemon");\nprocess.exit(125);\n`,
      { mode: 0o755 },
    );
    const infraRes = await runContainerVerification({
      runtimeBinary: fakeDocker,
      image: "node:22-alpine",
      checkoutDir: checkout,
      command: ["npm", "test"],
      headraceHome: home,
    });
    expect(infraRes.verdict).toBe("infra_error");
    expect(verifyEvidencePack(infraRes.packDir).valid).toBe(true);
  });

  it("scrubs host secrets in Tier 0 worktree checks and compiles Tier 3/4/5 QA commands safely", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t0-"));
    const home = path.join(tmpDir, "home");
    process.env.OPENAI_API_KEY = "sk-must-be-scrubbed";

    const res = await runWorktreeCheck({
      cwd: tmpDir,
      command: [
        process.execPath,
        "-e",
        "if (process.env.OPENAI_API_KEY) process.exit(9); console.log('clean');",
      ],
      headraceHome: home,
    });
    expect(res.verdict).toBe("passed");
    expect(res.stdout.trim()).toBe("clean");
    expect(verifyEvidencePack(res.packDir).valid).toBe(true);

    const pw = buildPlaywrightQaCommand({
      baseUrl: "http://127.0.0.1:3000",
      outputDir: tmpDir,
      testFile: "tests/checkout.spec.ts",
      persona: "admin",
    });
    expect(pw.command).toContain("--trace=on");
    expect(pw.env.HEADRACE_QA_PERSONA).toBe("admin");

    const mob = buildMobileQaCommand({
      platform: "ios",
      deviceId: "SIM-UDID-1234",
      flowPath: "qa/flow-large-type.yaml",
      outputDir: tmpDir,
      dynamicType: "large-ax3",
    });
    expect(mob.command[0]).toBe("maestro");

    const ff = buildCreativeSensoryCommand({
      inputVideoPath: "renders/ep22.mp4",
      storyboardOutputPath: "renders/storyboard.png",
    });
    expect(ff[0]).toBe("ffmpeg");
    expect(ff).toContain("-protocol_whitelist");
    expect(ff).toContain("file");
    expect(() =>
      buildCreativeSensoryCommand({
        inputVideoPath: "concat:/etc/passwd",
        storyboardOutputPath: "renders/out.png",
      }),
    ).toThrow(/protocol-prefixed/i);
  });

  it("executes Auto-Composer DAG with mid-DAG failover replanning and deterministic resumeFrom human approval", async () => {
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const mock = new MockProviderAdapter();
    // Inject a 504 outage on codex-pro-2 so execution must exclude it on that stage and fail over
    mock.injectFault("codex-pro-2", {
      provider: "openai",
      httpStatus: 504,
      message: "Upstream gateway timeout",
    });

    const plan = composeGoal("Produce mobile app release with StoreKit QA", accounts, {
      nowMs: NOW,
      packId: "mobile-app-qa",
    });

    // First run pauses cleanly at the store-release-review human approval gate
    const paused = await executeComposedPlan(plan, {
      accounts,
      adapters: new AdapterRegistry([mock]),
      nowMs: () => NOW,
    });

    expect(paused.status).toBe("paused_for_approval");
    const gate = paused.outcomes.find((o) => o.nodeId === "store-release-review");
    expect(gate?.status).toBe("awaiting_approval");
    expect(gate?.approvalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(paused.updatedObservations.length).toBeGreaterThan(0);

    // Resuming with resumeFrom skips already-completed stages and verifies exact approval digest
    const resumeMock = new MockProviderAdapter();
    const completed = await executeComposedPlan(paused.plan, {
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([resumeMock]),
      resumeFrom: { outcomes: paused.outcomes },
      approvedDigests: new Set(gate?.approvalDigest ? [gate.approvalDigest] : []),
      nowMs: () => NOW,
    });
    expect(completed.status).toBe("completed");
    expect(completed.outcomes).toHaveLength(plan.nodes.length);
    // Only the final approval-gated stage executed on resume!
    expect(resumeMock.callLog).toHaveLength(1);
  });
});
