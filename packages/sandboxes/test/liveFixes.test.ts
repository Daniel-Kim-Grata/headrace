import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clampDefaultContainerLimits,
  isPlaywrightInfraError,
  parseContainerDaemonLimits,
  resolveLocalPlaywrightBinary,
  runContainerVerification,
  runPlaywrightQa,
  verifyEvidencePack,
} from "../src/index.js";

describe("Live runtime verification fixes (daemon clamping, nested Playwright artifacts, local binary)", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("parses and clamps default container limits to smaller Docker/Colima daemon capacity without altering explicit overrides", async () => {
    const parsed = parseContainerDaemonLimits("2 2053578752\n");
    expect(parsed).toEqual({ cpuLimitCores: 2, memoryLimitMb: 1958 });
    expect(parseContainerDaemonLimits("invalid")).toBeNull();

    const clamped = clampDefaultContainerLimits(
      { cpuLimitCores: 4, memoryLimitMb: 4096 },
      {},
      { cpuLimitCores: 2, memoryLimitMb: 1958 },
      64,
    );
    expect(clamped).toEqual({ cpuLimitCores: 2, memoryLimitMb: 1664 });

    // Explicit limits are preserved untouched
    const explicit = clampDefaultContainerLimits(
      { cpuLimitCores: 4, memoryLimitMb: 4096 },
      { cpuLimitCores: 3, memoryLimitMb: 2048 },
      { cpuLimitCores: 2, memoryLimitMb: 1958 },
      64,
    );
    expect(explicit).toEqual({});

    // Very small daemon memory never clamps below minMemoryMb
    const tiny = clampDefaultContainerLimits(
      { cpuLimitCores: 4, memoryLimitMb: 4096 },
      {},
      { cpuLimitCores: 1, memoryLimitMb: 32 },
      64,
    );
    expect(tiny).toEqual({ cpuLimitCores: 1, memoryLimitMb: 64 });

    if (process.platform === "win32") return;

    // End-to-end: stub named "docker" reports 2 CPUs / 2 GiB on `info` -> `run` receives clamped flags
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-docker-clamp-"));
    const binDir = path.join(tmpDir, "bin");
    const checkout = path.join(tmpDir, "repo");
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(checkout, { recursive: true });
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

    const res = await runContainerVerification({
      runtimeBinary: dockerStub,
      image: "redis:7-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: home,
    });
    expect(res.verdict).toBe("passed");
    const capturedArgs = JSON.parse(fs.readFileSync(runArgsFile, "utf8")) as string[];
    expect(capturedArgs).toContain("--cpus=2");
    expect(capturedArgs).toContain("--memory=1664m");
  });

  it("resolves project-local node_modules/.bin/playwright safely and blocks symlink escapes", () => {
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
    fs.writeFileSync(realCli, "#!/usr/bin/env node\n", { mode: 0o755 });
    const binLink = path.join(binDir, "playwright");
    fs.symlinkSync("../playwright/cli.js", binLink);

    expect(resolveLocalPlaywrightBinary(nested)).toBe(binLink);

    // Symlink pointing outside node_modules MUST be rejected
    const outsideExe = path.join(tmpDir, "outside.sh");
    fs.writeFileSync(outsideExe, "#!/bin/sh\necho evil\n", { mode: 0o755 });
    fs.unlinkSync(binLink);
    fs.symlinkSync(outsideExe, binLink);

    expect(resolveLocalPlaywrightBinary(nested)).toBeUndefined();
  });

  it("collects nested Playwright trace/screenshot artifacts safely, skips symlinked dirs, and classifies JSON/CLI infra errors", async () => {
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
    expect(paths.some((p) => p.includes("secret.txt") || p.includes("evil-link"))).toBe(false);
    expect(verifyEvidencePack(res.packDir).valid).toBe(true);

    // Infra error classification: JSON stdout launch failure & Python playwright unknown command 'test'
    expect(isPlaywrightInfraError("error: unknown command 'test'\n", "")).toBe(true);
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
                        { error: { message: "browserType.launch: Executable doesn't exist" } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    ).toBe(true);
    // Normal test assertion failure is NOT infra_error (even if stdout logs unrelated text)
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

    const fakePyPw = path.join(tmpDir, "fake-py-pw.mjs");
    fs.writeFileSync(
      fakePyPw,
      `#!/usr/bin/env node\nconsole.error("error: unknown command 'test'");\nprocess.exit(1);\n`,
      { mode: 0o755 },
    );
    const pyRes = await runPlaywrightQa({
      binary: fakePyPw,
      baseUrl: "http://127.0.0.1:3000",
      headraceHome: home,
    });
    expect(pyRes.verdict).toBe("infra_error");
  });
});
