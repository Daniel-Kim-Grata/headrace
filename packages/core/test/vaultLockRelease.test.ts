import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireVaultLock } from "../src/index.js";

describe("VaultLock release under a contended reclaim guard", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("releases a fresh live lock even when an orphaned .guard blocks the guarded path", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-lock-release-"));
    const lockDir = path.join(tmpDir, "locks");

    const h1 = await acquireVaultLock(lockDir, "acc");
    // Simulate a crashed reclaimer that left a fresh guard file behind.
    fs.writeFileSync(`${h1.lockPath}.guard`, "", { mode: 0o600 });

    h1.release();
    expect(fs.existsSync(h1.lockPath)).toBe(false);

    // A successor must not have to wait out staleMs (default 60s).
    const h2 = await acquireVaultLock(lockDir, "acc", { timeoutMs: 500 });
    expect(h2.ownerToken).not.toBe(h1.ownerToken);
    fs.unlinkSync(`${h1.lockPath}.guard`);
    h2.release();
    expect(fs.existsSync(h2.lockPath)).toBe(false);
  });

  it("leaves an aged lock for guarded stale reclamation instead of bypassing the guard", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-lock-aged-"));
    const lockDir = path.join(tmpDir, "locks");

    const h1 = await acquireVaultLock(lockDir, "acc", { staleMs: 100 });
    await new Promise((r) => setTimeout(r, 120));
    fs.writeFileSync(`${h1.lockPath}.guard`, "", { mode: 0o600 });

    h1.release();
    const raw = JSON.parse(fs.readFileSync(h1.lockPath, "utf8")) as { ownerToken: string };
    expect(raw.ownerToken).toBe(h1.ownerToken);
  });
});
