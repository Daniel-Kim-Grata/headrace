import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMicroVmArgs,
  clampDefaultContainerLimits,
  isPlaywrightInfraError,
  parseContainerDaemonLimits,
  resolveLocalPlaywrightBinary,
  resolveLocalPlaywrightInvocation,
  runContainerVerification,
  runMicroVmVerification,
  runPlaywrightQa,
  verifyEvidencePack,
  writeEvidencePack,
} from "../src/index.js";

describe("Live runtime verification fixes (daemon clamping, nested Playwright artifacts, local binary)", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("parses and clamps default container limits cleanly across Docker, Podman, and gVisor without altering explicit overrides", async () => {
    expect(parseContainerDaemonLimits("2 2053578752\n")).toEqual({
      cpuLimitCores: 2,
      memoryLimitMb: 1958,
    });
    expect(parseContainerDaemonLimits("2 trailing-garbage")).toBeNull();
    expect(parseContainerDaemonLimits("invalid")).toBeNull();
    // Sub-1-MiB memory byte count must not produce memoryLimitMb: 0
    expect(parseContainerDaemonLimits("2 524288")).toEqual({ cpuLimitCores: 2 });

    expect(
      clampDefaultContainerLimits(
        { cpuLimitCores: 4, memoryLimitMb: 4096 },
        {},
        { cpuLimitCores: 2, memoryLimitMb: 1958 },
        64,
      ),
    ).toEqual({ cpuLimitCores: 2, memoryLimitMb: 1664 });

    // When daemon exceeds defaults or values are NaN, return empty overrides (no redundant rebuild)
    expect(
      clampDefaultContainerLimits(
        { cpuLimitCores: 4, memoryLimitMb: 4096 },
        {},
        { cpuLimitCores: 16, memoryLimitMb: 32768 },
        64,
      ),
    ).toEqual({});
    expect(
      clampDefaultContainerLimits(
        { cpuLimitCores: 4, memoryLimitMb: 4096 },
        {},
        { cpuLimitCores: Number.NaN, memoryLimitMb: Number.NaN },
        64,
      ),
    ).toEqual({});

    // Partial explicit override: explicit CPU preserved, default memory still clamped
    expect(
      clampDefaultContainerLimits(
        { cpuLimitCores: 4, memoryLimitMb: 4096 },
        { cpuLimitCores: 3 },
        { cpuLimitCores: 2, memoryLimitMb: 1958 },
        64,
      ),
    ).toEqual({ memoryLimitMb: 1664 });

    // Very small daemon memory never clamps below minMemoryMb
    expect(
      clampDefaultContainerLimits(
        { cpuLimitCores: 4, memoryLimitMb: 4096 },
        {},
        { cpuLimitCores: 1, memoryLimitMb: 32 },
        256,
      ),
    ).toEqual({ cpuLimitCores: 1, memoryLimitMb: 256 });

    if (process.platform === "win32") return;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-docker-clamp-"));
    const binDir = path.join(tmpDir, "bin");
    const checkout = path.join(tmpDir, "repo");
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(checkout, { recursive: true });

    // Tart rejects explicit cpuLimitCores / memoryLimitMb instead of silently dropping them
    expect(() =>
      buildMicroVmArgs({
        runtime: "tart",
        imageOrVm: "ubuntu-ci",
        checkoutDir: checkout,
        command: ["true"],
        cpuLimitCores: 2,
        headraceHome: home,
      }),
    ).toThrow(/tart.*--cpus/i);

    // End-to-end: Docker stub reports 2 CPUs / 2 GiB on `info` -> Tier 1 and Tier 2 gVisor clamp
    const runArgsFile = path.join(tmpDir, "run-args.json");
    const dockerStub = path.join(binDir, "docker");
    fs.writeFileSync(
      dockerStub,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "info") {
  console.log("2 2053578752");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(runArgsFile)}, JSON.stringify(args));
console.log("container-clamped-ok");
`,
      { mode: 0o755 },
    );

    const t1 = await runContainerVerification({
      runtimeBinary: dockerStub,
      image: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
    });
    expect(t1.verdict).toBe("passed");
    const t1Args = JSON.parse(fs.readFileSync(runArgsFile, "utf8")) as string[];
    expect(t1Args).toContain("--cpus=2");
    expect(t1Args).toContain("--memory=1664m");

    const t2 = await runMicroVmVerification({
      runtime: "gvisor",
      runtimeBinary: dockerStub,
      imageOrVm: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
    });
    expect(t2.verdict).toBe("passed");
    const t2Args = JSON.parse(fs.readFileSync(runArgsFile, "utf8")) as string[];
    expect(t2Args).toContain("--runtime=runsc");
    expect(t2Args).toContain("--cpus=2");
    expect(t2Args).toContain("--memory=1664m");

    // Podman stub verifies Podman format string
    const podmanInfoArgs = path.join(tmpDir, "podman-info.json");
    const podmanStub = path.join(binDir, "podman");
    fs.writeFileSync(
      podmanStub,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "info") {
  fs.writeFileSync(${JSON.stringify(podmanInfoArgs)}, JSON.stringify(args));
  console.log("1 1073741824");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(runArgsFile)}, JSON.stringify(args));
`,
      { mode: 0o755 },
    );
    const podRes = await runContainerVerification({
      runtimeBinary: podmanStub,
      image: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
    });
    expect(podRes.verdict).toBe("passed");
    expect(JSON.parse(fs.readFileSync(podmanInfoArgs, "utf8"))).toContain(
      "{{.Host.CPUs}} {{.Host.MemTotal}}",
    );
    expect(JSON.parse(fs.readFileSync(runArgsFile, "utf8"))).toContain("--cpus=1");
  });

  it("enforces abort and timeout budgets during daemon probe without spawning run or kill", async () => {
    if (process.platform === "win32") return;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-docker-probe-budget-"));
    const binDir = path.join(tmpDir, "bin");
    const checkout = path.join(tmpDir, "repo");
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(checkout, { recursive: true });

    const invocationsLog = path.join(tmpDir, "invocations.log");
    const slowDocker = path.join(binDir, "docker");
    fs.writeFileSync(
      slowDocker,
      `#!/bin/sh
echo "$1" >> ${JSON.stringify(invocationsLog)}
sleep 10
`,
      { mode: 0o755 },
    );

    // 1. Pre-aborted signal must not invoke docker info, run, or kill
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await runContainerVerification({
      runtimeBinary: slowDocker,
      image: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
      signal: preAborted.signal,
    });
    expect(abortedRes.verdict).toBe("infra_error");
    expect(fs.existsSync(invocationsLog)).toBe(false);

    // 2. Tight timeoutSec consumed during wedged `docker info` must time out without spawning `run` or `kill`
    const timedOutRes = await runContainerVerification({
      runtimeBinary: slowDocker,
      image: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
      timeoutSec: 1.5,
    });
    expect(timedOutRes.verdict).toBe("timed_out");
    const calls = fs.readFileSync(invocationsLog, "utf8").trim().split("\n");
    expect(calls).toEqual(["info"]);
  }, 15_000);

  it("resolves project-local Playwright securely, blocks symlinked node_modules/escapes, and supports Windows JS CLI", async () => {
    if (process.platform === "win32") return;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-pw-resolve-"));
    const proj = path.join(tmpDir, "app");
    const nested = path.join(proj, "tests", "e2e");
    const pkgDir = path.join(proj, "node_modules", "playwright");
    const binDir = path.join(proj, "node_modules", ".bin");
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const realCli = path.join(pkgDir, "cli.js");
    fs.writeFileSync(
      realCli,
      `#!/usr/bin/env node\nconsole.log('{"status":"passed","local":true}');\n`,
      { mode: 0o755 },
    );
    const binLink = path.join(binDir, "playwright");
    fs.symlinkSync("../playwright/cli.js", binLink);

    const canonicalCli = fs.realpathSync.native(realCli);
    expect(resolveLocalPlaywrightBinary(nested)).toBe(canonicalCli);

    // Windows invocation returns node + cli.js (never .cmd for Node 22 shell: false)
    const winInv = resolveLocalPlaywrightInvocation(nested, "win32");
    expect(winInv).toEqual({ binary: process.execPath, prefixArgs: [canonicalCli] });

    // End-to-end runPlaywrightQa with no binary override uses the resolved local Playwright CLI
    const home = path.join(tmpDir, "home");
    const e2eRes = await runPlaywrightQa({
      baseUrl: "http://127.0.0.1:3000",
      cwd: nested,
      headraceHome: home,
    });
    expect(e2eRes.verdict).toBe("passed");
    expect(e2eRes.stdout).toContain('"local":true');

    // Symlink target pointing outside node_modules MUST be rejected
    const outsideExe = path.join(tmpDir, "outside.sh");
    fs.writeFileSync(outsideExe, "#!/bin/sh\necho evil\n", { mode: 0o755 });
    fs.unlinkSync(binLink);
    fs.symlinkSync(outsideExe, binLink);
    expect(resolveLocalPlaywrightBinary(nested)).toBeUndefined();

    // Symlinked node_modules -> attacker directory MUST be rejected
    const attackerNm = path.join(tmpDir, "attacker-nm");
    fs.mkdirSync(path.join(attackerNm, ".bin"), { recursive: true });
    fs.writeFileSync(path.join(attackerNm, ".bin", "playwright"), "#!/bin/sh\n", { mode: 0o755 });
    const proj2 = path.join(tmpDir, "app2");
    fs.mkdirSync(proj2, { recursive: true });
    fs.symlinkSync(attackerNm, path.join(proj2, "node_modules"));
    expect(resolveLocalPlaywrightBinary(proj2)).toBeUndefined();

    // Symlinked node_modules/.bin -> attacker directory MUST be rejected
    const proj3 = path.join(tmpDir, "app3");
    fs.mkdirSync(path.join(proj3, "node_modules"), { recursive: true });
    fs.symlinkSync(path.join(attackerNm, ".bin"), path.join(proj3, "node_modules", ".bin"));
    expect(resolveLocalPlaywrightBinary(proj3)).toBeUndefined();
  });

  it("collects nested Playwright artifacts safely, handles collisions/case variants, and classifies noisy JSON infra errors", async () => {
    if (process.platform === "win32") return;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-pw-nested-"));
    const home = path.join(tmpDir, "home");
    const outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "must-not-be-collected");

    const fakePw = path.join(tmpDir, "fake-pw-nested.mjs");
    fs.writeFileSync(
      fakePw,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const outArg = process.argv.find((a) => a.startsWith("--output="));
if (outArg) {
  const dir = outArg.slice("--output=".length);
  const sub = path.join(dir, "smoke-renders-heading");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(dir, ".last-run.json"), '{"status":"passed"}');
  // Top-level file named "artifacts" + reserved "Console.ndjson" + "Manifest.json" must not crash or corrupt pack
  fs.writeFileSync(path.join(dir, "artifacts"), "regular-file-named-artifacts");
  fs.writeFileSync(path.join(dir, "Console.ndjson"), "case-variant-console");
  fs.writeFileSync(path.join(dir, "Manifest.json"), "case-variant-manifest");
  fs.writeFileSync(path.join(sub, "trace.zip"), "PK-nested-trace");
  fs.writeFileSync(path.join(sub, "test-finished-1.png"), "PNG-nested-shot");
  fs.symlinkSync(${JSON.stringify(outsideDir)}, path.join(dir, "evil-link"));
}
console.log('{"status":"passed"}');
`,
      { mode: 0o755 },
    );

    const res = await runPlaywrightQa({
      binary: fakePw,
      baseUrl: "http://127.0.0.1:3000",
      headraceHome: home,
    });
    expect(res.verdict).toBe("passed");
    const paths = res.manifest.artifacts.map((a) => a.relativePath);
    expect(paths).toContain("smoke-renders-heading/trace.zip");
    expect(paths).toContain("smoke-renders-heading/test-finished-1.png");
    expect(paths).toContain("artifacts");
    expect(paths).toContain("reserved-artifacts/Console.ndjson");
    expect(paths).toContain("reserved-artifacts/Manifest.json");
    expect(paths.some((p) => p.includes("secret.txt") || p.includes("evil-link"))).toBe(false);
    expect(verifyEvidencePack(res.packDir).valid).toBe(true);

    // writeEvidencePack itself rejects case-insensitive reserved names and file/dir collisions
    expect(() =>
      writeEvidencePack({
        headraceHome: home,
        sandboxTier: "tier3_browser_vm",
        driver: "browser_qa_vm",
        verdict: "passed",
        exitCode: 0,
        durationMs: 1,
        command: ["playwright"],
        stdout: "",
        stderr: "",
        extraFiles: [{ relativePath: "Manifest.JSON", content: "nope" }],
      }),
    ).toThrow(/Reserved evidence artifact path/i);
    expect(() =>
      writeEvidencePack({
        headraceHome: home,
        sandboxTier: "tier3_browser_vm",
        driver: "browser_qa_vm",
        verdict: "passed",
        exitCode: 0,
        durationMs: 1,
        command: ["playwright"],
        stdout: "",
        stderr: "",
        extraFiles: [
          { relativePath: "foo", content: "file" },
          { relativePath: "FOO/bar.txt", content: "nested" },
        ],
      }),
    ).toThrow(/collides/i);

    // Infra error classification: leading dotenv log line + >64 earlier assertion failures before infra failure
    expect(isPlaywrightInfraError("error: unknown command 'test'\n", "")).toBe(true);
    const manyAssertionFailures = Array.from({ length: 70 }, (_, i) => ({
      tests: [
        {
          results: [{ error: { message: `expect(x).toBe(${i}) failed` } }],
        },
      ],
    }));
    const noisyJsonStdout = [
      "[dotenv@17.2.0] injecting env (3) from .env",
      JSON.stringify({
        errors: [],
        suites: [
          { specs: manyAssertionFailures },
          {
            specs: [
              {
                tests: [
                  {
                    results: [
                      { error: { message: "browserType.launch: Executable doesn't exist" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ].join("\n");
    expect(isPlaywrightInfraError("", noisyJsonStdout)).toBe(true);

    // Normal test assertion failure is NOT infra_error
    expect(
      isPlaywrightInfraError(
        "",
        JSON.stringify({
          errors: [],
          suites: [
            {
              specs: [
                {
                  tests: [
                    {
                      results: [
                        {
                          error: {
                            message: 'expect(locator).toHaveText("Expected") failed',
                          },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    ).toBe(false);
  });
});
