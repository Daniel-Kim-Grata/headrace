import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VaultLockTimeoutError,
  acquireVaultLock,
  reclaimVaultLockIf,
  withVaultLock,
} from "../src/vaultLock.js";

describe("vault lock files that are not regular files", () => {
  let tmpDir = "";

  afterEach(() => {
    vi.restoreAllMocks();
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
    () => {
      const lockDir = lockDirWith((lockPath) => {
        const res = spawnSync("mkfifo", [lockPath]);
        if (res.status !== 0) throw new Error("mkfifo failed");
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockPath, old, old);
      });
      // A regression would block the thread in a synchronous open of the FIFO, which no test
      // timeout can interrupt, so exercise the lock in a child process with a hard timeout.
      const script = `
        const { reclaimVaultLockIf, withVaultLock } = await import(${JSON.stringify(
          // vaultLock.ts only imports Node builtins, so run the source itself where Node can
          // strip types; otherwise fall back to the build output (npm run build first).
          new URL(
            process.features.typescript ? "../src/vaultLock.ts" : "../dist/vaultLock.js",
            import.meta.url,
          ).href,
        )});
        const dir = ${JSON.stringify(lockDir)};
        if (reclaimVaultLockIf(dir, "acct", () => true) !== "unreadable") process.exit(2);
        const value = await withVaultLock(dir, "acct", async () => "ran", { timeoutMs: 3000 });
        process.exit(value === "ran" ? 0 : 3);
      `;
      const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        timeout: 8_000,
        encoding: "utf8",
      });
      expect(res.error, res.stderr).toBeUndefined();
      expect(res.status, res.stderr).toBe(0);
    },
    15_000,
  );

  it("names a directory at the lock path instead of failing with a raw unlink error", async () => {
    const lockDir = lockDirWith((lockPath) => {
      fs.mkdirSync(lockPath);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lockPath, old, old);
    });
    await expect(
      withVaultLock(lockDir, "acct", async () => "ran", { timeoutMs: 2_000 }),
    ).rejects.toThrow(/is a directory/);
  });

  it("treats an oversized lock file as unreadable", async () => {
    const lockDir = lockDirWith((lockPath) => {
      const record = { pid: process.pid, ownerToken: "x", acquiredAtMs: Date.now() };
      fs.writeFileSync(lockPath, `${JSON.stringify(record)}${" ".repeat(8_192)}\n`);
    });
    expect(reclaimVaultLockIf(lockDir, "acct", () => true)).toBe("unreadable");
  });

  it("never reclaims a held lock that cannot be opened right now (e.g. a lease's EAGAIN)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-lock-odd-"));
    const lockDir = path.join(tmpDir, "locks");
    const holder = await acquireVaultLock(lockDir, "acct");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(holder.lockPath, old, old);
    const realOpenSync = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (file === holder.lockPath) {
        throw Object.assign(new Error("EAGAIN: resource temporarily unavailable"), {
          code: "EAGAIN",
        });
      }
      return (realOpenSync as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    await expect(acquireVaultLock(lockDir, "acct", { timeoutMs: 300 })).rejects.toBeInstanceOf(
      VaultLockTimeoutError,
    );
    expect(reclaimVaultLockIf(lockDir, "acct", () => true)).toBe("unreadable");
    expect(fs.existsSync(holder.lockPath)).toBe(true);
    vi.restoreAllMocks();
    holder.release();
    expect(fs.existsSync(holder.lockPath)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "never reclaims a held lock it has no permission to read, and names the file on timeout",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-lock-odd-"));
      const lockDir = path.join(tmpDir, "locks");
      const holder = await acquireVaultLock(lockDir, "acct");
      // Stands in for a lock owned by another OS user: this process cannot open it.
      fs.chmodSync(holder.lockPath, 0o000);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(holder.lockPath, old, old);
      try {
        await expect(acquireVaultLock(lockDir, "acct", { timeoutMs: 300 })).rejects.toThrow(
          /cannot be opened \(EACCES\)/,
        );
        expect(fs.existsSync(holder.lockPath)).toBe(true);
      } finally {
        fs.chmodSync(holder.lockPath, 0o600);
      }
      holder.release();
      expect(fs.existsSync(holder.lockPath)).toBe(false);
    },
  );

  it("names a directory at the guard path instead of failing with a raw unlink error", async () => {
    const lockDir = lockDirWith((lockPath) => {
      const record = { pid: 999_999_999, ownerToken: "dead", acquiredAtMs: Date.now() - 60_000 };
      fs.writeFileSync(lockPath, `${JSON.stringify(record)}\n`);
      fs.mkdirSync(`${lockPath}.guard`);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(`${lockPath}.guard`, old, old);
    });
    await expect(
      withVaultLock(lockDir, "acct", async () => "ran", { timeoutMs: 2_000 }),
    ).rejects.toThrow(/guard path .* is a directory/);
  });
});
