import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AuthBroker,
  RequestPacer,
  acquireVaultLock,
  createDemoPool,
  scanStalledSessions,
  withVaultLock,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

describe("VaultLock, RequestPacer, and Cross-Tool Session Radar", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("serializes cross-process vault locks, reclaims dead-PID locks, and rejects symlinks", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-lock-"));
    const lockDir = path.join(tmpDir, "locks");

    const order: string[] = [];
    const h1 = await acquireVaultLock(lockDir, "codex-pro-2");
    order.push("acquired-1");

    const second = withVaultLock(
      lockDir,
      "codex-pro-2",
      async () => {
        order.push("acquired-2");
        return "done";
      },
      { pollIntervalMs: 10, timeoutMs: 2000 },
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(order).toEqual(["acquired-1"]);
    h1.release();
    expect(await second).toBe("done");
    expect(order).toEqual(["acquired-1", "acquired-2"]);

    // Dead PID stale lock is reclaimed automatically
    const stalePath = path.join(lockDir, "stale-acc.lock");
    fs.writeFileSync(
      stalePath,
      JSON.stringify({ pid: 999_999, ownerToken: "old", acquiredAtMs: Date.now() }),
      { mode: 0o600 },
    );
    const hStale = await acquireVaultLock(lockDir, "stale-acc", { timeoutMs: 1000 });
    hStale.release();

    // Symlinked lock dir is refused
    const symDir = path.join(tmpDir, "sym-locks");
    fs.symlinkSync(lockDir, symDir);
    await expect(acquireVaultLock(symDir, "acc")).rejects.toThrow(/symlink/i);

    // AuthBroker uses lockDir cleanly during refresh
    const broker = new AuthBroker({ lockDir });
    const acc = createDemoPool(NOW)[0];
    if (!acc) throw new Error("missing demo account");
    const res = await broker.refreshAccount(acc, async () => ({
      refreshed: true,
      tokenExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    }));
    expect(res.refreshed).toBe(true);
    expect(fs.existsSync(path.join(lockDir, `${acc.id}.lock`))).toBe(false);
  });

  it("enforces per-account RequestPacer slot reservation and honors AbortSignal", async () => {
    const pacer = new RequestPacer();
    const acc = { id: "paced-1", minPacingMs: 150 };

    expect(pacer.reserveSlot(acc, NOW)).toBe(0);
    expect(pacer.reserveSlot(acc, NOW + 20)).toBe(130);
    expect(pacer.getWaitMs(acc, NOW + 20)).toBe(280);

    const ac = new AbortController();
    const waitPromise = pacer.waitForSlot(acc, ac.signal, NOW + 20);
    ac.abort();
    await expect(waitPromise).rejects.toThrow(/aborted/i);
  });

  it("scans stalled Claude and Codex sessions and recommends expiring surplus handoffs", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-radar-"));
    const claudeDir = path.join(tmpDir, "claude");
    const codexDir = path.join(tmpDir, "codex");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      path.join(claudeDir, "sess-claude-429.jsonl"),
      `${JSON.stringify({ cwd: "/tmp/my-app", type: "rate_limit_event", message: "You hit your limit (429)", resets_at: "2026-12-07T04:00:00.000Z" })}\n`,
    );
    fs.writeFileSync(
      path.join(claudeDir, "sess-claude-ok.jsonl"),
      `${JSON.stringify({ cwd: "/tmp/my-app", type: "assistant", message: "All tests pass." })}\n`,
    );
    fs.writeFileSync(
      path.join(codexDir, "sess-codex-weekly.jsonl"),
      `${JSON.stringify({ payload: { cwd: "/tmp/backend" }, error: "weekly limit reached" })}\n`,
    );

    const report = scanStalledSessions(createDemoPool(NOW), {
      nowMs: Date.now(),
      scanRoots: [
        { tool: "claude", dir: claudeDir },
        { tool: "codex", dir: codexDir },
      ],
      routerOptions: { nowMs: NOW },
    });

    expect(report.scannedFiles).toBe(3);
    expect(report.stalledSessions).toHaveLength(2);
    const claudeStall = report.stalledSessions.find((s) => s.sessionId === "sess-claude-429");
    const codexStall = report.stalledSessions.find((s) => s.sessionId === "sess-codex-weekly");
    expect(claudeStall?.stopReason).toBe("rate_limit_burst");
    expect(claudeStall?.recommendedAccountId).toBe("codex-pro-2");
    expect(codexStall?.stopReason).toBe("rate_limit_weekly");
  });
});
