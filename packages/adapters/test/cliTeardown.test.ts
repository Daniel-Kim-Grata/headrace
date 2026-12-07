import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_COMPLETION_DISABLED_FEATURES,
  GeminiCliAdapter,
  buildCodexEnv,
  buildCodexExecArgs,
  buildScrubbedCliEnv,
  spawnCliProcess,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T20:00:00.000Z");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A CLI that spawns a SIGTERM-ignoring grandchild (stdio detached) and then behaves per `mode`. */
function writeSpawningCli(dir: string, mode: "hang" | "exit"): { bin: string; pidFile: string } {
  const pidFile = path.join(dir, `grandchild-${mode}.pid`);
  const bin = path.join(dir, `fake-${mode}.mjs`);
  const grandchild = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "ignore" });
const ready = () => fs.existsSync(${JSON.stringify(pidFile)});
const tick = () => {
  if (!ready()) return setTimeout(tick, 10);
  process.stdout.write("ready\\n");
  ${mode === "exit" ? "process.exit(0);" : "setInterval(() => {}, 1000);"}
};
tick();
`,
    { mode: 0o755 },
  );
  return { bin, pidFile };
}

describe.skipIf(process.platform === "win32")("CLI subprocess teardown", () => {
  let tmpDir = "";
  const pids: number[] = [];

  afterEach(() => {
    for (const pid of pids.splice(0)) {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("reaps a SIGTERM-ignoring grandchild before resolving an aborted run", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-teardown-abort-"));
    const { bin, pidFile } = writeSpawningCli(tmpDir, "hang");
    const controller = new AbortController();
    const run = spawnCliProcess({
      binary: bin,
      args: [],
      env: buildScrubbedCliEnv({}),
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8") === "") {
      await new Promise((r) => setTimeout(r, 10));
    }
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    pids.push(grandchild);
    controller.abort();
    const res = await run;
    expect(res.aborted).toBe(true);
    expect(isAlive(grandchild)).toBe(false);
  });

  it("reaps a SIGTERM-ignoring grandchild before resolving a timed-out run", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-teardown-timeout-"));
    const { bin, pidFile } = writeSpawningCli(tmpDir, "hang");
    const res = await spawnCliProcess({
      binary: bin,
      args: [],
      env: buildScrubbedCliEnv({}),
      timeoutMs: 2_000,
    });
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    pids.push(grandchild);
    expect(res.timedOut).toBe(true);
    expect(isAlive(grandchild)).toBe(false);
  });

  it("sweeps lingering background descendants after a successful run", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-teardown-ok-"));
    const { bin, pidFile } = writeSpawningCli(tmpDir, "exit");
    const res = await spawnCliProcess({
      binary: bin,
      args: [],
      env: buildScrubbedCliEnv({}),
      timeoutMs: 10_000,
    });
    const grandchild = Number(fs.readFileSync(pidFile, "utf8"));
    pids.push(grandchild);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("ready");
    expect(isAlive(grandchild)).toBe(false);
  });

  it("fails closed with 502 when CLI output is truncated at the capture cap", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-truncate-"));
    const bin = path.join(tmpDir, "fake-gemini.mjs");
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ response: "A".repeat(5 * 1024 * 1024) }));\n`,
      { mode: 0o755 },
    );
    const base = createDemoPool(NOW)[2];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = { ...base, adapterKind: "gemini_cli", vaultDir: "gemini-trunc" };
    const adapter = new GeminiCliAdapter({ binary: bin, headraceHome: path.join(tmpDir, "home") });
    const res = await adapter.complete(account, {
      model: account.models[0] ?? "gemini-3-pro",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBe(502);
      expect(res.error.message).toMatch(/truncated/i);
    }
  });
});

describe("Codex completion tool lockdown", () => {
  it("builds tool-less, non-persistent exec arguments", () => {
    const args = buildCodexExecArgs("gpt-5.3-codex");
    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args).toContain("--ephemeral");
    expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(args[args.indexOf("--disable") + 1]).toBe("shell_tool");
    expect(args.slice(-3)).toEqual(["--model", "gpt-5.3-codex", "-"]);
  });

  const codexAvailable =
    process.platform !== "win32" &&
    spawnSync("codex", ["debug", "prompt-input", "--help"], { stdio: "ignore" }).status === 0;

  it.skipIf(!codexAvailable)(
    "hides shell and file-reading tools from the model in the installed Codex CLI (zero-token prompt render)",
    () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-codex-tools-"));
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-codex-cwd-"));
      try {
        const render = (extra: string[]) =>
          execFileSync(
            "codex",
            ["debug", "prompt-input", "-c", 'sandbox_mode="read-only"', ...extra, "hi"],
            { cwd, env: buildCodexEnv(home), encoding: "utf8" },
          );
        const disableArgs = CODEX_COMPLETION_DISABLED_FEATURES.flatMap((f) => ["--disable", f]);
        const hostReadToolPattern =
          /"name":\s*"(exec_command|write_stdin|shell|local_shell|view_image)"|### `(exec_command|write_stdin|view_image)`/;
        // Control: the default tool surface exposes a shell and an image reader, both of
        // which can read host files by absolute path; the completion flags must remove them.
        const baseline = render([]);
        expect(baseline).toMatch(/### `exec_command`/);
        expect(baseline).toMatch(/### `view_image`/);
        const locked = render(disableArgs);
        expect(locked).not.toMatch(hostReadToolPattern);
        // The adapter's private HOME keeps host dotfiles (e.g. ~/.agents/skills) out of prompts
        // sent to pooled accounts. CODEX_HOME is under os.tmpdir() here, so any host-home path in
        // the render can only come from the host HOME leaking through.
        expect(locked).not.toContain(os.homedir());
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
