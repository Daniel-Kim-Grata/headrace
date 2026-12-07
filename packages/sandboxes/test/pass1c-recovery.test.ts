import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  HeadraceStore,
  buildSpilloverLedgerEntry,
  composeGoal,
  createDemoPool,
  summarizeStoreLedger,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveSandboxTimeoutMs,
  resumeDagRun,
  startPersistedDagRun,
  startSandboxBrokerProxy,
} from "../src/index.js";

const NOW = Date.parse("2026-12-08T00:00:00.000Z");

describe("Recovery paths", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("lets --force take over a run lock whose recorded holder PID was reused", async () => {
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
    // Simulate a crash whose PID is now held by an unrelated live process (PID 1).
    store.saveDagRun({
      ...persisted,
      status: "running",
      ownerPid: 1,
      outcomes: persisted.outcomes.slice(0, 1),
    });
    fs.mkdirSync(store.locksDir, { recursive: true });
    fs.writeFileSync(
      path.join(store.locksDir, `dag-run-${first.runId}.lock`),
      `${JSON.stringify({ pid: 1, ownerToken: "crashed", acquiredAtMs: Date.now() - 60_000 })}\n`,
      { mode: 0o600 },
    );

    const started = Date.now();
    const resumed = await resumeDagRun(store, first.runId, {
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
      force: true,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(resumed.status).toBe("completed");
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
