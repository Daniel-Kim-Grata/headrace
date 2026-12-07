import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  GEMINI_DENY_ALL_POLICY,
  GeminiCliAdapter,
  buildGeminiArgs,
  buildScrubbedCliEnv,
  spawnCliProcess,
  writeGeminiDenyAllPolicy,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T21:00:00.000Z");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe.skipIf(process.platform === "win32")("CLI settle semantics", () => {
  let tmpDir = "";
  const pids: number[] = [];
  const pidFiles: string[] = [];

  afterEach(() => {
    // Also reap helpers whose pid was written but never collected because a test failed early.
    for (const file of pidFiles.splice(0)) {
      const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
      if (pid > 0) pids.push(pid);
    }
    for (const pid of pids.splice(0)) {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("settles a successful exit promptly when a descendant still holds stdout", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-settle-inherit-"));
    const pidFile = path.join(tmpDir, "holder.pid");
    pidFiles.push(pidFile);
    const bin = path.join(tmpDir, "fake-inherit.mjs");
    const holder = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
// The descendant inherits this process's stdout/stderr, so the pipe stays open after exit.
spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "inherit"] });
const tick = () => {
  if (!fs.existsSync(${JSON.stringify(pidFile)})) return setTimeout(tick, 10);
  process.stdout.write(JSON.stringify({ response: "hello" }) + "\\n", () => process.exit(0));
};
tick();
`,
      { mode: 0o755 },
    );

    const started = Date.now();
    const res = await spawnCliProcess({
      binary: bin,
      args: [],
      env: buildScrubbedCliEnv({}),
      timeoutMs: 20_000,
    });
    const elapsed = Date.now() - started;
    const holderPid = Number(fs.readFileSync(pidFile, "utf8"));
    pids.push(holderPid);

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('"response":"hello"');
    // Settles after the quiet window plus group teardown, far below the 20s timeout.
    expect(elapsed).toBeLessThan(8_000);
    expect(isAlive(holderPid)).toBe(false);
  }, 20_000);

  it("settles a successful exit with its real exit code while a descendant keeps logging to stderr", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-settle-logger-"));
    const pidFile = path.join(tmpDir, "logger.pid");
    pidFiles.push(pidFile);
    const bin = path.join(tmpDir, "fake-logger.mjs");
    const logger = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => process.stderr.write("hb\\n"), 100);`;
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
spawn(process.execPath, ["-e", ${JSON.stringify(logger)}], { stdio: ["ignore", "inherit", "inherit"] });
const tick = () => {
  if (!fs.existsSync(${JSON.stringify(pidFile)})) return setTimeout(tick, 10);
  process.stdout.write(JSON.stringify({ response: "done" }) + "\\n", () => process.exit(0));
};
tick();
`,
      { mode: 0o755 },
    );

    const started = Date.now();
    const res = await spawnCliProcess({
      binary: bin,
      args: [],
      env: buildScrubbedCliEnv({}),
      timeoutMs: 20_000,
    });
    const elapsed = Date.now() - started;
    const loggerPid = Number(fs.readFileSync(pidFile, "utf8"));

    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('"response":"done"');
    expect(elapsed).toBeLessThan(8_000);
    expect(isAlive(loggerPid)).toBe(false);
  }, 20_000);

  it("fails with 502 when a CLI exits 0 without producing any output", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-settle-empty-"));
    const bin = path.join(tmpDir, "fake-silent-gemini.mjs");
    fs.writeFileSync(bin, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
    const base = createDemoPool(NOW)[2];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = { ...base, adapterKind: "gemini_cli", vaultDir: "gemini-empty" };
    const adapter = new GeminiCliAdapter({ binary: bin, headraceHome: path.join(tmpDir, "home") });
    const res = await adapter.complete(account, {
      model: account.models[0] ?? "gemini-3-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBe(502);
      expect(res.error.message).toMatch(/without producing a response/);
    }
  });

  it("never truncates the shared Gemini policy in place and refuses symlinks", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-gemini-policy-write-"));
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });

    const first = writeGeminiDenyAllPolicy(home);
    const ino = fs.statSync(first).ino;
    // An identical policy is left untouched (no rewrite window for concurrent readers).
    writeGeminiDenyAllPolicy(home);
    expect(fs.statSync(first).ino).toBe(ino);

    // A stale or tampered policy is replaced atomically by rename (new inode, full content).
    fs.writeFileSync(first, "stale", { mode: 0o600 });
    writeGeminiDenyAllPolicy(home);
    expect(fs.readFileSync(first, "utf8")).toBe(GEMINI_DENY_ALL_POLICY);
    expect(fs.statSync(first).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(home).filter((f) => f.includes(".tmp."))).toEqual([]);

    fs.rmSync(first);
    fs.symlinkSync(path.join(tmpDir, "elsewhere.toml"), first);
    expect(() => writeGeminiDenyAllPolicy(home)).toThrow(/symlink/i);
  });

  it("does not fail a good stdout payload when only stderr overflows the capture cap", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-settle-stderr-"));
    const bin = path.join(tmpDir, "fake-noisy-gemini.mjs");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
process.stderr.write("x".repeat(5 * 1024 * 1024), () => {
  process.stdout.write(JSON.stringify({ response: "fine" }), () => process.exit(0));
});
`,
      { mode: 0o755 },
    );
    const base = createDemoPool(NOW)[2];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = { ...base, adapterKind: "gemini_cli", vaultDir: "gemini-noisy" };
    const adapter = new GeminiCliAdapter({ binary: bin, headraceHome: path.join(tmpDir, "home") });
    const res = await adapter.complete(account, {
      model: account.models[0] ?? "gemini-3-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.response.content).toBe("fine");
  });

  it("runs Gemini completions under a 0600 admin-tier deny-all tool policy", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-gemini-policy-"));
    const argsFile = path.join(tmpDir, "args.json");
    const bin = path.join(tmpDir, "fake-gemini.mjs");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ response: "ok" }));
`,
      { mode: 0o755 },
    );
    const base = createDemoPool(NOW)[2];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = {
      ...base,
      adapterKind: "gemini_cli",
      vaultDir: "gemini-policy",
    };
    const adapter = new GeminiCliAdapter({ binary: bin, headraceHome: path.join(tmpDir, "home") });
    const model = account.models[0] ?? "gemini-3-pro";
    const res = await adapter.complete(account, {
      model,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(true);

    const argv = JSON.parse(fs.readFileSync(argsFile, "utf8")) as string[];
    const policyPath = argv[argv.indexOf("--admin-policy") + 1] ?? "";
    expect(argv).toEqual(buildGeminiArgs(model, policyPath));
    expect(fs.readFileSync(policyPath, "utf8")).toBe(GEMINI_DENY_ALL_POLICY);
    expect(fs.statSync(policyPath).mode & 0o777).toBe(0o600);
  });

  const geminiAvailable = spawnSync("gemini", ["--help"], { stdio: "ignore" }).status === 0;

  it.skipIf(!geminiAvailable)(
    "the installed Gemini CLI parses the deny-all policy (zero-token load check)",
    () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-gemini-parse-"));
      const home = path.join(tmpDir, "home");
      fs.mkdirSync(home, { recursive: true });
      const load = (policyPath: string) =>
        spawnSync("gemini", ["--admin-policy", policyPath, "--list-extensions"], {
          env: buildScrubbedCliEnv({ GEMINI_CLI_HOME: home }),
          encoding: "utf8",
          timeout: 20_000,
        });
      const bad = path.join(tmpDir, "bad.toml");
      fs.writeFileSync(bad, '[[rule]\ntoolName = = "*"\n');
      const badOut = load(bad);
      // Control: a malformed policy is reported, so silence below means it parsed.
      expect(`${badOut.stdout}${badOut.stderr}`).toMatch(/syntax/i);

      const good = writeGeminiDenyAllPolicy(home);
      const goodOut = load(good);
      expect(`${goodOut.stdout}${goodOut.stderr}`).not.toMatch(/syntax|policy.*(error|invalid)/i);
    },
    45_000,
  );
});
