import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reclaimVaultLockIf, withVaultLock } from "../src/vaultLock.js";

describe("vault lock files that are not regular files", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = "";
  });

  function lockDirWith(make: (lockPath: string) => void): string {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-lock-odd-"));
    const lockDir = path.join(tmpDir, "locks");
    fs.mkdirSync(lockDir, { mode: 0o700 });
    make(path.join(lockDir, "acct.lock"));
    return lockDir;
  }

  it.skipIf(process.platform === "win32")(
    "does not hang on a FIFO at the lock path and reclaims it as unreadable",
    async () => {
      const lockDir = lockDirWith((lockPath) => {
        const res = spawnSync("mkfifo", [lockPath]);
        if (res.status !== 0) throw new Error("mkfifo failed");
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockPath, old, old);
      });
      expect(reclaimVaultLockIf(lockDir, "acct", () => true)).toBe("unreadable");
      const started = Date.now();
      const value = await withVaultLock(lockDir, "acct", async () => "ran", { timeoutMs: 3_000 });
      expect(value).toBe("ran");
      expect(Date.now() - started).toBeLessThan(3_000);
    },
    10_000,
  );

  it("treats an oversized lock file as unreadable", async () => {
    const lockDir = lockDirWith((lockPath) => {
      const record = { pid: process.pid, ownerToken: "x", acquiredAtMs: Date.now() };
      fs.writeFileSync(lockPath, `${JSON.stringify(record)}${" ".repeat(8_192)}\n`);
    });
    expect(reclaimVaultLockIf(lockDir, "acct", () => true)).toBe("unreadable");
  });
});
