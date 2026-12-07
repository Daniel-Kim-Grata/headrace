import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeCliAdapter,
  CodexCliAdapter,
  GeminiCliAdapter,
  buildCodexEnv,
  buildGeminiArgs,
  buildScrubbedCliEnv,
  geminiAdminPolicyBlocker,
  spawnCliProcess,
  writeGeminiDenyAllPolicy,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T22:00:00.000Z");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function demoAccount(index: number, patch: Partial<AccountRecord>): AccountRecord {
  const base = createDemoPool(NOW)[index];
  if (!base) throw new Error(`missing demo account ${index}`);
  return { ...base, ...patch };
}

function writeBin(dir: string, name: string, body: string): string {
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  return bin;
}

describe.skipIf(process.platform === "win32")(
  "Final settle, empty-answer and policy guards",
  () => {
    let tmpDir = "";
    const pidFiles: string[] = [];

    afterEach(() => {
      for (const file of pidFiles.splice(0)) {
        const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
        if (pid > 0 && isAlive(pid)) process.kill(pid, "SIGKILL");
      }
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = "";
      }
    });

    it("flags stdout as truncated when a descendant is still streaming at the post-exit cap", async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-stream-"));
      const pidFile = path.join(tmpDir, "streamer.pid");
      pidFiles.push(pidFile);
      const streamer = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => process.stdout.write("word "), 100);`;
      const bin = writeBin(
        tmpDir,
        "fake-streaming-gemini.mjs",
        `import { spawn } from "node:child_process";
import fs from "node:fs";
process.stdout.write('{"response":"');
spawn(process.execPath, ["-e", ${JSON.stringify(streamer)}], { stdio: ["ignore", "inherit", "inherit"] });
// Wait until the grandchild has booted and started streaming before exiting parent.
const poll = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(pidFile)})) {
    clearInterval(poll);
    setTimeout(() => process.exit(0), 50);
  }
}, 20);`,
      );

      const raw = await spawnCliProcess({
        binary: bin,
        args: [],
        env: buildScrubbedCliEnv({}),
        timeoutMs: 20_000,
      });
      expect(raw.timedOut).toBe(false);
      expect(raw.exitCode).toBe(0);
      expect(raw.stdoutTruncated).toBe(true);

      const adapter = new GeminiCliAdapter({
        binary: bin,
        headraceHome: path.join(tmpDir, "home"),
        systemPoliciesDir: path.join(tmpDir, "no-system-policies"),
      });
      const account = demoAccount(2, { adapterKind: "gemini_cli", vaultDir: "gemini-stream" });
      const res = await adapter.complete(account, {
        model: account.models[0] ?? "gemini-3-pro",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.httpStatus).toBe(502);
    }, 30_000);

    it("reports the real exit code, not a timeout, when the timer fires after the CLI exited", async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-timer-"));
      const pidFile = path.join(tmpDir, "quiet-holder.pid");
      pidFiles.push(pidFile);
      // Use /bin/sh rather than nested Node VMs so the primary process exits in <10ms
      // even under heavy parallel test load, guaranteeing timeoutMs (400ms) fires
      // strictly AFTER exit and strictly BEFORE the 500ms post-exit quiet window.
      const bin = path.join(tmpDir, "fake-quick-exit.sh");
      fs.writeFileSync(
        bin,
        `#!/bin/sh\nsleep 30 &\necho $! > ${JSON.stringify(pidFile)}\necho answer\nexit 3\n`,
        { mode: 0o755 },
      );
      // Give 1.5s headroom for process spawn while still firing strictly inside
      // the 2.5s post-exit quiet window so this test is immune to parallel CPU load.
      const res = await spawnCliProcess({
        binary: bin,
        args: [],
        env: buildScrubbedCliEnv({}),
        timeoutMs: 1_500,
        postExitQuietMs: 2_500,
        postExitMaxWaitMs: 4_000,
      });
      expect(res.timedOut).toBe(false);
      // The full answer arrived before exit, so it must not be flagged as cut off.
      expect(res.stdoutTruncated).toBe(false);
      expect(res.exitCode).toBe(3);
      expect(res.stdout).toContain("answer");
    }, 15_000);

    it("returns 502 instead of raw events when Codex or Claude produce no assistant text", async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-empty-"));
      const codexBin = writeBin(
        tmpDir,
        "fake-codex-noanswer.mjs",
        `console.log(JSON.stringify({ type: "thread.started", thread_id: "t-123" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 0 } }));`,
      );
      const codex = new CodexCliAdapter({
        binary: codexBin,
        headraceHome: path.join(tmpDir, "h1"),
      });
      const codexAcc = demoAccount(0, { adapterKind: "codex_cli", vaultDir: "codex-empty" });
      const codexRes = await codex.complete(codexAcc, {
        model: "gpt-5.3-codex",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(codexRes.ok).toBe(false);
      if (!codexRes.ok) {
        expect(codexRes.error.httpStatus).toBe(502);
        expect(codexRes.error.message).not.toContain("t-123");
      }

      const claudeBin = writeBin(
        tmpDir,
        "fake-claude-empty.mjs",
        `console.log(JSON.stringify({ type: "result", is_error: false, result: "" }));`,
      );
      const claude = new ClaudeCliAdapter({
        binary: claudeBin,
        headraceHome: path.join(tmpDir, "h2"),
      });
      const claudeAcc = demoAccount(1, { adapterKind: "claude_cli", vaultDir: "claude-empty" });
      const claudeRes = await claude.complete(claudeAcc, {
        model: claudeAcc.models[0] ?? "claude-opus-4-1",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(claudeRes.ok).toBe(false);
      if (!claudeRes.ok) expect(claudeRes.error.httpStatus).toBe(502);
    });

    it("runs Codex with a private 0700 vault-local HOME", () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-home-"));
      const codexHome = path.join(tmpDir, "codex");
      fs.mkdirSync(codexHome, { mode: 0o700 });
      const env = buildCodexEnv(codexHome);
      expect(env.HOME).toBe(path.join(codexHome, "home"));
      expect(env.CODEX_HOME).toBe(codexHome);
      expect(fs.statSync(env.HOME ?? "").mode & 0o777).toBe(0o700);
    });

    it("refuses Gemini runs when system policies would override the deny-all policy", async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-syspol-"));
      const sysDir = path.join(tmpDir, "system-policies");
      fs.mkdirSync(sysDir);
      expect(geminiAdminPolicyBlocker(sysDir)).toBeNull();
      expect(geminiAdminPolicyBlocker(path.join(tmpDir, "missing"))).toBeNull();
      fs.writeFileSync(path.join(sysDir, "org.toml"), "");
      expect(geminiAdminPolicyBlocker(sysDir)).toMatch(/override/);

      const invoked = path.join(tmpDir, "invoked");
      const bin = writeBin(
        tmpDir,
        "fake-gemini.mjs",
        `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(invoked)}, "1");
console.log(JSON.stringify({ response: "ok" }));`,
      );
      const adapter = new GeminiCliAdapter({
        binary: bin,
        headraceHome: path.join(tmpDir, "home"),
        systemPoliciesDir: sysDir,
      });
      const account = demoAccount(2, { adapterKind: "gemini_cli", vaultDir: "gemini-syspol" });
      const res = await adapter.complete(account, {
        model: account.models[0] ?? "gemini-3-pro",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.localCode).toBe("account_misconfigured");
      expect(fs.existsSync(invoked)).toBe(false);
    });

    it("refuses a Gemini response when the CLI reports it skipped the policy", async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-polwarn-"));
      const bin = writeBin(
        tmpDir,
        "fake-gemini-warn.mjs",
        `process.stderr.write("Security Warning: Ignoring --admin-policy because system policies are already defined in /x\\n");
console.log(JSON.stringify({ response: "tool-enabled answer" }));`,
      );
      const adapter = new GeminiCliAdapter({
        binary: bin,
        headraceHome: path.join(tmpDir, "home"),
        systemPoliciesDir: path.join(tmpDir, "none"),
      });
      const account = demoAccount(2, { adapterKind: "gemini_cli", vaultDir: "gemini-warn" });
      const res = await adapter.complete(account, {
        model: account.models[0] ?? "gemini-3-pro",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.localCode).toBe("account_misconfigured");
    });

    it("replaces a stale policy by rename (new inode) and passes it via --admin-policy and --policy", () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-final-polrename-"));
      const home = path.join(tmpDir, "home");
      fs.mkdirSync(home, { mode: 0o700 });
      const policy = writeGeminiDenyAllPolicy(home);
      fs.writeFileSync(policy, "stale", { mode: 0o600 });
      const staleIno = fs.statSync(policy).ino;
      writeGeminiDenyAllPolicy(home);
      // A new inode proves the file was replaced atomically rather than truncated in place.
      expect(fs.statSync(policy).ino).not.toBe(staleIno);

      const args = buildGeminiArgs("gemini-3-pro", policy);
      expect(args[args.indexOf("--admin-policy") + 1]).toBe(policy);
      expect(args[args.indexOf("--policy") + 1]).toBe(policy);
    });
  },
);
