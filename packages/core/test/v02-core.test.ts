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
    const pacer = new RequestPacer({ nowMs: () => 1000 });
    const acc = { id: "paced-1", minPacingMs: 150 };

    expect(pacer.reserveSlot(acc, 1000)).toBe(0);
    expect(pacer.reserveSlot(acc, 1020)).toBe(130);
    expect(pacer.getWaitMs(acc, 1020)).toBe(280);

    const ac = new AbortController();
    const waitPromise = pacer.waitForSlot(acc, ac.signal);
    ac.abort();
    await expect(waitPromise).rejects.toThrow(/aborted/i);

    // Aborted queued waiter must not leak future slot delay to next caller
    const p2 = new RequestPacer();
    const fastAcc = { id: "no-leak", minPacingMs: 60 };
    expect(await p2.waitForSlot(fastAcc)).toBe(0);
    const ac2 = new AbortController();
    const queuedAborted = p2.waitForSlot(fastAcc, ac2.signal);
    ac2.abort();
    await expect(queuedAborted).rejects.toThrow(/aborted/i);
    // Remaining wait should be <= 60ms (not 120ms from leaked slot!)
    expect(p2.getWaitMs(fastAcc)).toBeLessThanOrEqual(65);

    // reset() must cleanly reject queued waiters instead of hanging forever
    const p3 = new RequestPacer();
    const slowAcc = { id: "reset-me", minPacingMs: 5000 };
    expect(await p3.waitForSlot(slowAcc)).toBe(0);
    const pendingReset = p3.waitForSlot(slowAcc);
    p3.reset("reset-me");
    await expect(pendingReset).rejects.toThrow(/reset/i);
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
      `${[
        JSON.stringify({
          cwd: "/tmp/my-app",
          type: "rate_limit_event",
          status: 429,
          message: "transient",
        }),
        JSON.stringify({
          cwd: "/tmp/my-app",
          type: "assistant",
          timestamp: "2026-12-07T00:00:00.429Z",
          message: "All tests pass on line 429.",
        }),
      ].join("\n")}\n`,
    );
    fs.writeFileSync(
      path.join(claudeDir, "sess-claude-result-err.jsonl"),
      `${JSON.stringify({ cwd: "/tmp/app", type: "result", is_error: true, result: "You hit your limit (429)" })}\n`,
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

    expect(report.scannedFiles).toBe(4);
    expect(report.stalledSessions).toHaveLength(3);
    const claudeStall = report.stalledSessions.find((s) => s.sessionId === "sess-claude-429");
    const claudeResultErr = report.stalledSessions.find(
      (s) => s.sessionId === "sess-claude-result-err",
    );
    const codexStall = report.stalledSessions.find((s) => s.sessionId === "sess-codex-weekly");
    expect(claudeStall?.stopReason).toBe("rate_limit_burst");
    expect(claudeResultErr?.stopReason).toBe("rate_limit_burst");
    expect(claudeStall?.recommendedAccountId).toBe("codex-pro-2");
    expect(codexStall?.stopReason).toBe("rate_limit_weekly");
  });
});
