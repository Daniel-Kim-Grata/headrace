import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  HeadraceStore,
  buildSpilloverLedgerEntry,
  composeGoal,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { resumeDagRun, startPersistedDagRun, startSandboxBrokerProxy } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:30:00.000Z");

/** A mock adapter whose completions wait until released, to hold a run open. */
class GateAdapter extends MockProviderAdapter {
  release: () => void = () => {};
  readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  started = 0;

  override async complete(...args: Parameters<MockProviderAdapter["complete"]>) {
    this.started += 1;
    await this.gate;
    return super.complete(...args);
  }
}

describe("Pass 1b hardening", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("refuses to resume a run that is still executing in the same process, even after its lock ages", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-samepid-"));
    const store = new HeadraceStore(tmpDir);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Refactor the billing service", accounts, {
      nowMs: NOW,
      packId: "backend-cicd",
    });
    const gateAdapter = new GateAdapter();
    const running = startPersistedDagRun(store, plan, {
      accounts,
      adapters: new AdapterRegistry([gateAdapter]),
      nowMs: () => NOW,
    });
    while (gateAdapter.started === 0) await new Promise((r) => setTimeout(r, 5));
    const runId = store.listDagRuns(5)[0]?.runId;
    if (!runId) throw new Error("run not persisted");

    // Age the run lock record well past the old 60s stale window (vaultLock judges staleness
    // by the record's acquiredAtMs, not the file mtime). The 7-day run-lock window and the
    // in-process guard must both still refuse a second execution.
    const lockFile = path.join(store.locksDir, `dag-run-${runId}.lock`);
    const record = JSON.parse(fs.readFileSync(lockFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(
      lockFile,
      `${JSON.stringify({ ...record, acquiredAtMs: Date.now() - 10 * 60_000 })}\n`,
      { mode: 0o600 },
    );

    const second = new MockProviderAdapter();
    await expect(
      resumeDagRun(store, runId, {
        accounts,
        adapters: new AdapterRegistry([second]),
        nowMs: () => NOW,
      }),
    ).rejects.toThrow(/already executing/);
    expect(second.callLog).toHaveLength(0);

    gateAdapter.release();
    const report = await running;
    expect(report.status).not.toBe("failed");
  });

  it("refuses a caller-supplied broker socket directory that is group/other-writable", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-brk-perm-"));
    const shared = path.join(tmpDir, "shared");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, 0o777);
    const accounts: AccountRecord[] = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    await expect(
      startSandboxBrokerProxy({
        socketPath: path.join(shared, "b.sock"),
        accounts,
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        store: new HeadraceStore(path.join(tmpDir, "home")),
        maxRequests: 1,
        nowMs: () => NOW,
      }),
    ).rejects.toThrow(/must be owned by the current user/);
    // The caller's directory permissions were not silently changed.
    expect(fs.statSync(shared).mode & 0o777).toBe(0o777);
  });

  it("skips a runaway ledger line without buffering it and keeps later entries", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-runaway-"));
    const store = new HeadraceStore(tmpDir);
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("missing account");
    const entry = () =>
      buildSpilloverLedgerEntry({
        account,
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: 10,
        completionTokens: 5,
        nowMs: NOW,
      });
    store.appendLedgerEntry(entry());
    fs.appendFileSync(store.ledgerPath, `${"x".repeat(600 * 1024)}\n`);
    store.appendLedgerEntry(entry());
    const entries = [...store.iterateLedgerEntries()];
    expect(entries).toHaveLength(2);
  });
});
