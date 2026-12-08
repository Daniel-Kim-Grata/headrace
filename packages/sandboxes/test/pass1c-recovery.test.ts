import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  HeadraceStore,
  acquireVaultLock,
  buildSpilloverLedgerEntry,
  composeGoal,
  createDemoPool,
  reclaimVaultLockIf,
  summarizeStoreLedger,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { parsePsElapsedSeconds } from "../src/dagRunner.js";
import {
  resolveSandboxTimeoutMs,
  resumeDagRun,
  startPersistedDagRun,
  startSandboxBrokerProxy,
} from "../src/index.js";

const NOW = Date.parse("2026-12-08T00:00:00.000Z");

describe("Recovery paths", () => {
  let tmpDir = "";
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  async function setupCrashedRun(
    holderPid: number,
    lockAcquiredAtMs: number,
    opts: { writeLock?: boolean; updatedAtMs?: number; ownerSinceMs?: number | null } = {},
  ) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-force-"));
    const store = new HeadraceStore(tmpDir);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Refactor the billing service", accounts, {
      nowMs: NOW,
      packId: "backend-cicd",
    });
    const first = await startPersistedDagRun(store, plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    const persisted = store.loadDagRun(first.runId);
    if (!persisted) throw new Error("missing run");
    store.saveDagRun({
      ...persisted,
      status: "running",
      ownerPid: holderPid,
      // null models a record written before ownerSinceMs existed.
      ...(opts.ownerSinceMs === null
        ? {}
        : { ownerSinceMs: opts.ownerSinceMs ?? lockAcquiredAtMs }),
      updatedAt: new Date(opts.updatedAtMs ?? lockAcquiredAtMs).toISOString(),
      outcomes: persisted.outcomes.slice(0, 1),
    });
    fs.mkdirSync(store.locksDir, { recursive: true });
    if (opts.writeLock === false) return { store, accounts, runId: first.runId };
    fs.writeFileSync(
      path.join(store.locksDir, `dag-run-${first.runId}.lock`),
      `${JSON.stringify({ pid: holderPid, ownerToken: "crashed", acquiredAtMs: lockAcquiredAtMs })}\n`,
      { mode: 0o600 },
    );
    return { store, accounts, runId: first.runId };
  }

  /** An idle child that exits on its own after 60s even if cleanup never runs. */
  function startIdleProcess(): ChildProcess & { pid: number } {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
      stdio: "ignore",
    });
    children.push(child);
    if (typeof child.pid !== "number" || child.pid <= 0) throw new Error("spawn failed");
    return child as ChildProcess & { pid: number };
  }

  /** Runs `fn` with `process.env.TZ` set to `tz` (unset when undefined), restoring it after. */
  async function withTimeZone<T>(tz: string | undefined, fn: () => Promise<T>): Promise<T> {
    const previous = process.env.TZ;
    if (tz === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = tz;
    try {
      return await fn();
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "TZ");
      else process.env.TZ = previous;
    }
  }

  const lockPathOf = (store: HeadraceStore, runId: string) =>
    path.join(store.locksDir, `dag-run-${runId}.lock`);

  it.skipIf(process.platform === "win32")(
    "lets --force take over a run whose owner PID was reused by a process started after the lock",
    async () => {
      // The lock was taken 30s ago; the process now holding that PID started just now.
      const reused = startIdleProcess();
      const { store, accounts, runId } = await setupCrashedRun(reused.pid, Date.now() - 30_000);
      const started = Date.now();
      const resumed = await resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
        force: true,
      });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(resumed.status).toBe("completed");
      // The lock taken over for the resumed run is released normally afterwards.
      expect(fs.existsSync(lockPathOf(store, runId))).toBe(false);
    },
    20_000,
  );

  for (const tz of [undefined, "Pacific/Honolulu", "Asia/Tokyo"]) {
    it.skipIf(process.platform === "win32")(
      `refuses --force while the original owner process is still alive (TZ=${tz ?? "unset"})`,
      async () => {
        // The holder started before the lock was taken, i.e. it is the genuine owner. The TZ
        // variants guard against reintroducing a time-zone-dependent start-time calculation.
        const owner = startIdleProcess();
        await new Promise((r) => setTimeout(r, 2_500));
        const { store, accounts, runId } = await setupCrashedRun(owner.pid, Date.now());
        const adapter = new MockProviderAdapter();
        const attempt = () =>
          resumeDagRun(store, runId, {
            accounts,
            adapters: new AdapterRegistry([adapter]),
            nowMs: () => NOW,
            force: true,
          });
        await expect(withTimeZone(tz, attempt)).rejects.toThrow(/live process/);
        expect(adapter.callLog).toHaveLength(0);
        // The genuine owner's lock is left in place.
        expect(fs.existsSync(lockPathOf(store, runId))).toBe(true);
      },
      20_000,
    );
  }

  it.skipIf(process.platform === "win32")(
    "lets --force take over a reused PID regardless of TZ",
    async () => {
      const reused = startIdleProcess();
      const { store, accounts, runId } = await setupCrashedRun(reused.pid, Date.now() - 30_000);
      const resumed = await withTimeZone("UTC", () =>
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
          force: true,
        }),
      );
      expect(resumed.status).toBe("completed");
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "refuses --force on a lock-free live owner recorded on the run itself",
    async () => {
      const owner = startIdleProcess();
      await new Promise((r) => setTimeout(r, 2_500));
      const { store, accounts, runId } = await setupCrashedRun(owner.pid, Date.now(), {
        writeLock: false,
      });
      const adapter = new MockProviderAdapter();
      await expect(
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([adapter]),
          nowMs: () => NOW,
          force: true,
        }),
      ).rejects.toThrow(/live process/);
      expect(adapter.callLog).toHaveLength(0);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "uses the owner's real start of ownership, not an injected-clock updatedAt",
    async () => {
      const owner = startIdleProcess();
      await new Promise((r) => setTimeout(r, 2_500));
      // A lock-free owner running with an injected clock wrote an updatedAt far in the past.
      const { store, accounts, runId } = await setupCrashedRun(owner.pid, Date.now(), {
        writeLock: false,
        updatedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
        ownerSinceMs: Date.now(),
      });
      const adapter = new MockProviderAdapter();
      await expect(
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([adapter]),
          nowMs: () => NOW,
          force: true,
        }),
      ).rejects.toThrow(/live process/);
      expect(adapter.callLog).toHaveLength(0);
    },
    20_000,
  );

  it("refuses --force on a lock carrying this PID written since this process started", async () => {
    const { store, accounts, runId } = await setupCrashedRun(process.pid, Date.now());
    const adapter = new MockProviderAdapter();
    await expect(
      resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([adapter]),
        nowMs: () => NOW,
        force: true,
      }),
    ).rejects.toThrow(/this process/);
    expect(adapter.callLog).toHaveLength(0);
    expect(fs.existsSync(lockPathOf(store, runId))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "explains a run-lock timeout under this process's own PID and points to --force",
    async () => {
      const { store, accounts, runId } = await setupCrashedRun(process.pid, Date.now());
      await expect(
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
        }),
      ).rejects.toThrow(/own PID.*--force/s);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "lets --force take over a lock with this PID written before this process started",
    async () => {
      const beforeStart = Date.now() - process.uptime() * 1_000 - 60_000;
      const { store, accounts, runId } = await setupCrashedRun(process.pid, beforeStart);
      const resumed = await resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
        force: true,
      });
      expect(resumed.status).toBe("completed");
      expect(fs.existsSync(lockPathOf(store, runId))).toBe(false);
    },
  );

  it("lets --force take over a lock whose holder PID is dead", async () => {
    const { store, accounts, runId } = await setupCrashedRun(999_999_999, Date.now());
    const resumed = await resumeDagRun(store, runId, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      force: true,
    });
    expect(resumed.status).toBe("completed");
    expect(fs.existsSync(lockPathOf(store, runId))).toBe(false);
  });

  it("refuses to resume a lock-free run this process is executing, with or without --force", async () => {
    const { store, accounts, runId } = await setupCrashedRun(process.pid, Date.now(), {
      writeLock: false,
    });
    for (const force of [false, true]) {
      const adapter = new MockProviderAdapter();
      await expect(
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([adapter]),
          nowMs: () => NOW,
          force,
        }),
      ).rejects.toThrow(/this process/);
      expect(adapter.callLog).toHaveLength(0);
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses --force on a live PID when the record predates ownerSinceMs",
    async () => {
      const reused = startIdleProcess();
      const { store, accounts, runId } = await setupCrashedRun(reused.pid, Date.now() - 30_000, {
        writeLock: false,
        ownerSinceMs: null,
      });
      await expect(
        resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
          force: true,
        }),
      ).rejects.toThrow(/no usable time/);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says when a run lock exists but cannot be opened, instead of suggesting --force",
    async () => {
      const { store, accounts, runId } = await setupCrashedRun(999_999_999, Date.now());
      const lockPath = lockPathOf(store, runId);
      fs.chmodSync(lockPath, 0o000);
      try {
        await expect(
          resumeDagRun(store, runId, {
            accounts,
            adapters: new AdapterRegistry([new MockProviderAdapter()]),
            nowMs: () => NOW,
          }),
        ).rejects.toThrow(/cannot take its run lock: .*cannot be opened \(EACCES\)/);
      } finally {
        fs.chmodSync(lockPath, 0o600);
      }
    },
    20_000,
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a completed stage when the observations lock cannot be taken",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-obs-"));
      const store = new HeadraceStore(tmpDir);
      fs.mkdirSync(store.locksDir, { recursive: true, mode: 0o700 });
      const obsLock = path.join(store.locksDir, "eval-observations.lock");
      fs.writeFileSync(
        obsLock,
        `${JSON.stringify({ pid: 999_999_999, ownerToken: "other-user", acquiredAtMs: 0 })}\n`,
      );
      fs.chmodSync(obsLock, 0o000);
      const warnings: string[] = [];
      const onWarning = (w: Error) => warnings.push(w.message);
      process.on("warning", onWarning);
      try {
        const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
        const plan = composeGoal("Refactor the billing service", accounts, {
          nowMs: NOW,
          packId: "backend-cicd",
        });
        const report = await startPersistedDagRun(store, plan, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
        });
        expect(report.status).toBe("completed");
        await new Promise((r) => setImmediate(r));
        expect(warnings.some((w) => /Could not persist evaluation observations/.test(w))).toBe(
          true,
        );
      } finally {
        process.off("warning", onWarning);
        fs.chmodSync(obsLock, 0o600);
      }
    },
    30_000,
  );

  it("lets --force recover a run whose lock file is unreadable, like a plain resume", async () => {
    const { store, accounts, runId } = await setupCrashedRun(999_999_999, Date.now() - 30_000);
    const lockPath = lockPathOf(store, runId);
    fs.writeFileSync(lockPath, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, old, old);
    const resumed = await resumeDagRun(store, runId, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      force: true,
    });
    expect(resumed.status).toBe("completed");
  });

  it("parses ps elapsed times", () => {
    expect(parsePsElapsedSeconds("00:05")).toBe(5);
    expect(parsePsElapsedSeconds(" 12:34\n")).toBe(754);
    expect(parsePsElapsedSeconds("01:02:03")).toBe(3723);
    expect(parsePsElapsedSeconds("2-01:02:03")).toBe(2 * 86_400 + 3723);
    expect(parsePsElapsedSeconds("")).toBeNull();
    expect(parsePsElapsedSeconds("Mon Dec  7 10:00:00 2026")).toBeNull();
  });

  it("reclaimVaultLockIf only removes the exact lock that was approved", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-reclaim-"));
    const lockDir = path.join(tmpDir, "locks");
    expect(reclaimVaultLockIf(lockDir, "x", () => true)).toBe("absent");

    const first = await acquireVaultLock(lockDir, "x");
    expect(reclaimVaultLockIf(lockDir, "x", () => false)).toBe("kept");
    expect(fs.existsSync(first.lockPath)).toBe(true);

    // The approved holder is replaced while the predicate runs: the successor survives.
    let successorPath = "";
    const result = reclaimVaultLockIf(lockDir, "x", () => {
      fs.unlinkSync(first.lockPath);
      fs.writeFileSync(
        first.lockPath,
        `${JSON.stringify({ pid: process.pid, ownerToken: "successor", acquiredAtMs: Date.now() })}\n`,
      );
      successorPath = first.lockPath;
      return true;
    });
    expect(result).toBe("replaced");
    expect(JSON.parse(fs.readFileSync(successorPath, "utf8")).ownerToken).toBe("successor");

    expect(reclaimVaultLockIf(lockDir, "x", () => true)).toBe("reclaimed");
    expect(fs.existsSync(successorPath)).toBe(false);

    fs.writeFileSync(successorPath, "");
    expect(reclaimVaultLockIf(lockDir, "x", () => true)).toBe("unreadable");
    expect(fs.existsSync(successorPath)).toBe(true);
  });

  it("releases the broker start lock when it refuses a non-socket file, so a retry works", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-brk-retry-"));
    const sockDir = path.join(tmpDir, "s");
    fs.mkdirSync(sockDir, { mode: 0o700 });
    const sockPath = path.join(sockDir, "b.sock");
    fs.writeFileSync(sockPath, "not a socket");
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const options = {
      socketPath: sockPath,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      store: new HeadraceStore(path.join(tmpDir, "home")),
      maxRequests: 1,
      nowMs: () => NOW,
    };
    await expect(startSandboxBrokerProxy(options)).rejects.toThrow(/non-socket/);
    fs.rmSync(sockPath);
    const started = Date.now();
    const broker = await startSandboxBrokerProxy(options);
    expect(Date.now() - started).toBeLessThan(2_000);
    await broker.close();
    expect(fs.readdirSync(sockDir).filter((f) => f.endsWith(".lock"))).toEqual([]);
  });

  it("restarts the incremental ledger when the file is replaced and regrows past the old offset", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-replace-"));
    const store = new HeadraceStore(tmpDir);
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("missing account");
    const line = (tokens: number) =>
      `${JSON.stringify(
        buildSpilloverLedgerEntry({
          account,
          modelId: "gpt-5.3-codex",
          taskClass: "backend_implementation",
          promptTokens: tokens,
          completionTokens: 0,
          nowMs: NOW,
        }),
      )}\n`;
    store.appendLedgerEntry(JSON.parse(line(1)));
    store.appendLedgerEntry(JSON.parse(line(1)));
    expect(summarizeStoreLedger(store, NOW).entryCount).toBe(2);

    // Replace the file (new inode) with five larger entries, all before the next summary.
    const replacement = `${store.ledgerPath}.new`;
    fs.writeFileSync(replacement, [3, 3, 3, 3, 3].map(line).join(""), { mode: 0o600 });
    fs.renameSync(replacement, store.ledgerPath);
    const after = summarizeStoreLedger(store, NOW);
    expect(after.entryCount).toBe(5);
    expect(after.totalTokens).toBe(15);
  });

  it("keeps skipping an oversized line that is finished by a later append", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-oversize-"));
    const store = new HeadraceStore(tmpDir);
    fs.mkdirSync(path.dirname(store.ledgerPath), { recursive: true });
    fs.writeFileSync(store.ledgerPath, "x".repeat(300 * 1024), { mode: 0o600 });
    expect(summarizeStoreLedger(store, NOW).entryCount).toBe(0);
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("missing account");
    const entry = buildSpilloverLedgerEntry({
      account,
      modelId: "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 7,
      completionTokens: 0,
      nowMs: NOW,
    });
    // The valid JSON is glued onto the end of the oversized line, so it is part of that
    // corrupt line and must not be counted; the next proper line is.
    fs.appendFileSync(store.ledgerPath, `${JSON.stringify(entry)}\n`);
    expect(summarizeStoreLedger(store, NOW).entryCount).toBe(0);
    fs.appendFileSync(store.ledgerPath, `${JSON.stringify(entry)}\n`);
    expect(summarizeStoreLedger(store, NOW).entryCount).toBe(1);
  });

  it("rejects sub-millisecond sandbox timeouts that would round to zero", () => {
    expect(() => resolveSandboxTimeoutMs(0.0004, 300)).toThrow(/Invalid sandbox timeoutSec/);
    expect(resolveSandboxTimeoutMs(0.001, 300)).toBe(1);
  });
});
