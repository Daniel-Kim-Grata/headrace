import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { HeadraceStore, composeGoal, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// Simulate an image without a working `ps` (Debian slim without procps, BusyBox ps without -p):
// every `ps` invocation fails as if the binary were missing, unless a test sets `psEtime` to a
// canned `ps -o etime=` answer. Other spawns are untouched.
const psControl = vi.hoisted(() => ({ psEtime: undefined as string | undefined, psCalls: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, ...rest: unknown[]) => {
      if (typeof command === "string" && /(^|\/)ps$/.test(command)) {
        psControl.psCalls += 1;
        if (psControl.psEtime !== undefined) {
          const stdout = `${psControl.psEtime}\n`;
          return {
            pid: 1,
            output: [null, stdout, ""],
            stdout,
            stderr: "",
            status: 0,
            signal: null,
          };
        }
        const error = Object.assign(new Error(`spawnSync ${command} ENOENT`), { code: "ENOENT" });
        return { pid: 0, output: [], stdout: "", stderr: "", status: null, signal: null, error };
      }
      return (actual.spawnSync as (...args: unknown[]) => unknown)(command, ...rest);
    }) as typeof actual.spawnSync,
  };
});

const { parseProcStartMs, plausibleStartMs, resumeDagRun, startPersistedDagRun } = await import(
  "../src/dagRunner.js"
);

const NOW = Date.parse("2026-12-08T00:00:00.000Z");

describe("Recovery without ps", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  async function crashedRunWithOwnPid(sinceMs: number, writeLock: boolean) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-nops-"));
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
      ownerPid: process.pid,
      ownerSinceMs: sinceMs,
      outcomes: persisted.outcomes.slice(0, 1),
    });
    const lockPath = path.join(store.locksDir, `dag-run-${first.runId}.lock`);
    if (writeLock) {
      fs.mkdirSync(store.locksDir, { recursive: true });
      fs.writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: process.pid, ownerToken: "crashed", acquiredAtMs: sinceMs })}\n`,
        { mode: 0o600 },
      );
    }
    return { store, accounts, runId: first.runId, lockPath };
  }

  const beforeThisProcess = () => Date.now() - process.uptime() * 1_000 - 10 * 60_000;

  // Without ps, this process's own start comes from /proc (Linux) or process.uptime() (macOS).
  const ownStartKnownWithoutPs = process.platform === "linux" || process.platform === "darwin";

  it.runIf(ownStartKnownWithoutPs)(
    "resumes a restarted container's run (this PID, recorded before this process) without --force",
    async () => {
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), false);
      const resumed = await resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
      });
      expect(resumed.status).toBe("completed");
    },
  );

  it.runIf(ownStartKnownWithoutPs)(
    "takes over a restarted container's lock with --force",
    async () => {
      const { store, accounts, runId, lockPath } = await crashedRunWithOwnPid(
        beforeThisProcess(),
        true,
      );
      const resumed = await resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
        force: true,
      });
      expect(resumed.status).toBe("completed");
      expect(fs.existsSync(lockPath)).toBe(false);
    },
  );

  it("still refuses a run this process may be executing", async () => {
    const { store, accounts, runId } = await crashedRunWithOwnPid(Date.now(), false);
    await expect(
      resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
        force: true,
      }),
    ).rejects.toThrow(/this process/);
  });

  describe("on a platform with neither /proc nor ps", () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    afterEach(() => {
      if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
      psControl.psEtime = undefined;
      vi.restoreAllMocks();
    });

    /**
     * Pretends to run on Linux with a /proc whose /proc/self resolves to `procSelfPid` and whose
     * stat files say this process started 1s ago, then returns a freshly loaded dagRunner.
     */
    async function pretendLinuxProc(procSelfPid: string) {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const realReadlinkSync = fs.readlinkSync;
      vi.spyOn(fs, "readlinkSync").mockImplementation(((file: unknown, ...rest: unknown[]) =>
        file === "/proc/self"
          ? procSelfPid
          : (realReadlinkSync as (...args: unknown[]) => unknown)(
              file,
              ...rest,
            )) as typeof fs.readlinkSync);
      const btimeSec = Math.floor((Date.now() - 1_000) / 1_000);
      const realReadFileSync = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (file === "/proc/stat") return `cpu 1 2 3\nbtime ${btimeSec}\n`;
        if (typeof file === "string" && /^\/proc\/(self|\d+)\/stat$/.test(file)) {
          return "4242 (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 1000 50";
        }
        if (typeof file === "string" && file.startsWith("/proc/")) {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        }
        return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
      }) as typeof fs.readFileSync);
      vi.resetModules();
      return import("../src/dagRunner.js");
    }

    it("on Linux, trusts /proc when /proc/self is this process (restarted container recovers)", async () => {
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), false);
      const fresh = await pretendLinuxProc(String(process.pid));
      const resumed = await fresh.resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
      });
      expect(resumed.status).toBe("completed");
    });

    it("on Linux, still reads this process's own start from /proc/self under a foreign /proc", async () => {
      // /proc/self is always this process, even when /proc is another PID namespace's.
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), false);
      const fresh = await pretendLinuxProc(String(process.pid + 1));
      const resumed = await fresh.resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
      });
      expect(resumed.status).toBe("completed");
    });

    it.skipIf(process.platform === "win32")(
      "on Linux, never trusts /proc/<pid> from another PID namespace to approve --force",
      async () => {
        // A live owner holds the run lock taken 10 minutes ago. The foreign /proc says the
        // process with that number started 1s ago, which would look like PID reuse if trusted.
        const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
          stdio: "ignore",
        });
        try {
          if (typeof owner.pid !== "number") throw new Error("spawn failed");
          const { store, accounts, runId, lockPath } = await crashedRunWithOwnPid(
            Date.now() - 10 * 60_000,
            true,
          );
          const record = store.loadDagRun(runId);
          if (!record) throw new Error("missing run");
          store.saveDagRun({ ...record, ownerPid: owner.pid });
          fs.writeFileSync(
            lockPath,
            `${JSON.stringify({ pid: owner.pid, ownerToken: "live", acquiredAtMs: Date.now() - 10 * 60_000 })}\n`,
            { mode: 0o600 },
          );
          const fresh = await pretendLinuxProc(String(process.pid + 1));
          await expect(
            fresh.resumeDagRun(store, runId, {
              accounts,
              adapters: new AdapterRegistry([new MockProviderAdapter()]),
              nowMs: () => NOW,
              force: true,
            }),
          ).rejects.toThrow(/start time could not be determined/);
          expect(fs.existsSync(lockPath)).toBe(true);
        } finally {
          owner.kill("SIGKILL");
        }
      },
    );

    it("on Linux, never times this process through ps when /proc/self is unreadable", async () => {
      // ps would claim this process started 1s ago, which would make a 10-minute-old record
      // look like a restarted container's. Only /proc/self may be trusted for this process.
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), false);
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const realReadFileSync = fs.readFileSync;
      vi.spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (typeof file === "string" && file.startsWith("/proc/")) {
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        }
        return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
      }) as typeof fs.readFileSync);
      psControl.psEtime = "00:01";
      psControl.psCalls = 0;
      vi.resetModules();
      const fresh = await import("../src/dagRunner.js");
      await expect(
        fresh.resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
        }),
      ).rejects.toThrow(/could not be determined \(is \/proc\/self readable\?\)/);
      expect(psControl.psCalls).toBe(0);
    });
    /**
     * Pretends to run on FreeBSD and returns a freshly loaded dagRunner, so no start time cached
     * by earlier tests (e.g. from /proc/self on Linux) or platform-derived constant carries over.
     */
    const pretendFreeBsd = async () => {
      Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
      vi.resetModules();
      return import("../src/dagRunner.js");
    };

    it("refuses a restarted container's run because this process's start is unknown", async () => {
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), false);
      const fresh = await pretendFreeBsd();
      await expect(
        fresh.resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
          force: true,
        }),
      ).rejects.toThrow(/could not be determined/);
    });

    it("does not promise --force when the run lock carries this PID", async () => {
      const { store, accounts, runId } = await crashedRunWithOwnPid(beforeThisProcess(), true);
      const fresh = await pretendFreeBsd();
      await expect(
        fresh.resumeDagRun(store, runId, {
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          nowMs: () => NOW,
        }),
      ).rejects.toThrow(/own PID.*cannot be determined/s);
    }, 20_000);
  });

  it("rejects /proc start times in the future", () => {
    expect(plausibleStartMs(1_000, 2_000)).toBe(1_000);
    expect(plausibleStartMs(3_000, 2_000)).toBeNull();
    expect(plausibleStartMs(null, 2_000)).toBeNull();
  });

  it("parses Linux /proc start times", () => {
    const pidStat =
      "1234 (node (worker) x) S 1 1234 1234 0 -1 4194560 100 0 0 0 5 2 0 0 20 0 11 0 4321 1000 50";
    const procStat = "cpu  1 2 3\nbtime 1765000000\nprocesses 99\n";
    expect(parseProcStartMs(pidStat, procStat)).toBe(1_765_000_000_000 + 43_210);
    expect(parseProcStartMs("garbage", procStat)).toBeNull();
    expect(parseProcStartMs(pidStat, "cpu 1\n")).toBeNull();
  });
});
