import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { CodexCliAdapter } from "../src/index.js";

const NOW = Date.parse("2026-12-07T20:00:00.000Z");

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe.skipIf(process.platform === "win32")("Codex quota probe process-group teardown", () => {
  let tmpDir = "";
  let grandchildPid: number | null = null;

  afterEach(() => {
    if (grandchildPid !== null && isAlive(grandchildPid)) {
      process.kill(grandchildPid, "SIGKILL");
    }
    grandchildPid = null;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("SIGKILLs a SIGTERM-ignoring grandchild even after the app-server exits promptly", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-codex-probe-kill-"));
    const pidFile = path.join(tmpDir, "grandchild.pid");
    const fakeBin = path.join(tmpDir, "fake-codex.mjs");
    const grandchildCode = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
const pidFile = ${JSON.stringify(pidFile)};
spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: "ignore" });
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") reply({ ok: true });
    if (msg.method === "account/rateLimits/read") {
      const wait = () => (fs.existsSync(pidFile) ? reply({ rateLimits: {
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: Math.floor((Date.now() + 3600000) / 1000) },
      } }) : setTimeout(wait, 10));
      wait();
    }
  }
});
`,
      { mode: 0o755 },
    );

    const base = createDemoPool(NOW)[0];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = { ...base, adapterKind: "codex_cli", vaultDir: "codex-kill" };
    const adapter = new CodexCliAdapter({
      binary: fakeBin,
      headraceHome: path.join(tmpDir, "home"),
    });

    const probe = await adapter.probeQuota(account);
    expect(probe.ok).toBe(true);

    grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);

    // SIGTERM is ignored by the grandchild; the 1500ms SIGKILL escalation must still fire.
    const deadline = Date.now() + 4_000;
    while (isAlive(grandchildPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(isAlive(grandchildPid)).toBe(false);
  }, 10_000);
});
