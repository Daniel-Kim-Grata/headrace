import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  HeadraceStore,
  buildSpilloverLedgerEntry,
  composeGoal,
  createDemoPool,
  summarizeSpilloverLedger,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  approveAndResumeDagRun,
  defaultPlaywrightBrowsersPath,
  resumeDagRun,
  startPersistedDagRun,
  startSandboxBrokerProxy,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

/** A PID that is guaranteed to be dead: a child that has already exited. */
function deadPid(): number {
  const res = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
    encoding: "utf8",
  });
  return Number(res.stdout);
}

describe("Persisted DAG resume, ledger totals, broker and QA env", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  function setup() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-resume-"));
    const store = new HeadraceStore(tmpDir);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Produce mobile app release with StoreKit QA", accounts, {
      nowMs: NOW,
      packId: "mobile-app-qa",
    });
    return { store, accounts, plan };
  }

  it("resumes a run whose owning process died mid-resume, keeping approvals and createdAt", async () => {
    const { store, accounts, plan } = setup();
    const paused = await startPersistedDagRun(store, plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    expect(paused.status).toBe("paused_for_approval");
    const gate = paused.outcomes.find((o) => o.status === "awaiting_approval");
    if (!gate?.approvalDigest) throw new Error("expected a pending approval");
    const createdAt = store.loadDagRun(paused.runId)?.createdAt;

    // Simulate: the approval was recorded, then the resuming process was killed mid-run.
    const persisted = store.loadDagRun(paused.runId);
    if (!persisted) throw new Error("missing run");
    store.saveDagRun({
      ...persisted,
      status: "running",
      ownerPid: deadPid(),
      outcomes: persisted.outcomes.filter((o) => o.status === "completed"),
      approvedDigests: [...persisted.approvedDigests, gate.approvalDigest],
    });

    // Approve is no longer possible (status is "running"), but resume picks it up.
    await expect(
      approveAndResumeDagRun(store, paused.runId, gate.approvalDigest, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
      }),
    ).rejects.toThrow(/not awaiting human approval/);

    const resumeMock = new MockProviderAdapter();
    const done = await resumeDagRun(store, paused.runId, {
      accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
      adapters: new AdapterRegistry([resumeMock]),
      nowMs: () => NOW + 60_000,
    });
    expect(done.status).toBe("completed");
    expect(resumeMock.callLog).toHaveLength(1); // only the approved gate stage re-ran
    expect(store.loadDagRun(paused.runId)?.createdAt).toBe(createdAt);
  });

  it("refuses to resume a run that a live process still owns, and a paused run", async () => {
    const { store, accounts, plan } = setup();
    const paused = await startPersistedDagRun(store, plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    await expect(
      resumeDagRun(store, paused.runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
      }),
    ).rejects.toThrow(/waiting for approval/);

    const persisted = store.loadDagRun(paused.runId);
    if (!persisted) throw new Error("missing run");
    // process.ppid is alive (the vitest runner) and is not this process.
    store.saveDagRun({ ...persisted, status: "running", ownerPid: process.ppid });
    await expect(
      resumeDagRun(store, paused.runId, {
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
      }),
    ).rejects.toThrow(/still running/);
  });

  it("does not leak the expected digest on an approval mismatch", async () => {
    const { store, accounts, plan } = setup();
    const paused = await startPersistedDagRun(store, plan, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    const gate = paused.outcomes.find((o) => o.status === "awaiting_approval");
    const err = await approveAndResumeDagRun(store, paused.runId, "0".repeat(64), {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/mismatch/);
    expect((err as Error).message).not.toContain(gate?.approvalDigest ?? "unreachable");
  });

  it("summarizes the whole ledger, not only the most recent 2,000 entries", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-all-"));
    const store = new HeadraceStore(tmpDir);
    const account = createDemoPool(NOW).find((a) => a.id === "codex-pro-2");
    if (!account) throw new Error("missing account");
    const label = { ...account, label: "Codex Pro — ünïcödé ✓" }; // multi-byte across chunks
    for (let i = 0; i < 2_600; i += 1) {
      store.appendLedgerEntry(
        buildSpilloverLedgerEntry({
          account: label,
          modelId: "gpt-5.3-codex",
          taskClass: "backend_implementation",
          promptTokens: 1_500,
          completionTokens: 503,
          nowMs: NOW + i,
        }),
      );
    }
    const summary = summarizeSpilloverLedger(store.iterateLedgerEntries(), NOW);
    expect(summary.entryCount).toBe(2_600);
    expect(summary.totalTokens).toBe(2_600 * 2_003);
    const perAccount = summary.byAccount.reduce((s, a) => s + a.totalTokens, 0);
    expect(perAccount).toBe(summary.totalTokens);
  });

  it("rejects a non-integer broker budget and will not steal a live broker's socket", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-brk1-"));
    const sockPath = path.join(tmpDir, "b.sock");
    const store = new HeadraceStore(path.join(tmpDir, "home"));
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const base = {
      socketPath: sockPath,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      store,
      nowMs: () => NOW,
    };
    for (const bad of [Number("abc"), 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(startSandboxBrokerProxy({ ...base, maxRequests: bad })).rejects.toThrow(
        /maxRequests/,
      );
    }
    const first = await startSandboxBrokerProxy({ ...base, maxRequests: 2 });
    try {
      await expect(startSandboxBrokerProxy({ ...base, maxRequests: 2 })).rejects.toThrow(
        /already in use/,
      );
    } finally {
      await first.close();
    }
    // Once the first broker is gone, a stale socket file may be replaced.
    const second = await startSandboxBrokerProxy({ ...base, maxRequests: 2 });
    await second.close();
  });

  it("points Playwright at the real browser cache under the isolated HOME", () => {
    expect(defaultPlaywrightBrowsersPath("darwin", {}, "/Users/x")).toBe(
      "/Users/x/Library/Caches/ms-playwright",
    );
    expect(defaultPlaywrightBrowsersPath("linux", {}, "/home/x")).toBe(
      "/home/x/.cache/ms-playwright",
    );
    expect(
      defaultPlaywrightBrowsersPath("linux", { PLAYWRIGHT_BROWSERS_PATH: "/opt/pw" }, "/home/x"),
    ).toBe("/opt/pw");
  });
});
