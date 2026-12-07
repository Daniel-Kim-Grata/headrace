import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  HeadraceStore,
  buildSpilloverLedgerEntry,
  createDemoPool,
  summarizeStoreLedger,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { startSandboxBrokerProxy } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:45:00.000Z");

describe("Incremental ledger summary and broker start serialization", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("summarizes incrementally, handles a partial trailing line, and restarts after truncation", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-inc-"));
    const store = new HeadraceStore(tmpDir);
    const account = createDemoPool(NOW)[0];
    if (!account) throw new Error("missing account");
    const entry = (tokens: number) =>
      buildSpilloverLedgerEntry({
        account: { ...account, label: "Ünïcödé ✓ account" },
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: tokens,
        completionTokens: 0,
        nowMs: NOW,
      });

    store.appendLedgerEntry(entry(10));
    store.appendLedgerEntry(entry(20));
    expect(summarizeStoreLedger(store, NOW).totalTokens).toBe(30);

    // A writer mid-append: the partial line is not counted until it is complete.
    const full = `${JSON.stringify(entry(40))}\n`;
    fs.appendFileSync(store.ledgerPath, full.slice(0, 25));
    expect(summarizeStoreLedger(store, NOW).entryCount).toBe(2);
    fs.appendFileSync(store.ledgerPath, full.slice(25));
    const after = summarizeStoreLedger(store, NOW);
    expect(after.entryCount).toBe(3);
    expect(after.totalTokens).toBe(70);

    // Truncation (rotation) resets the running totals.
    fs.writeFileSync(store.ledgerPath, `${JSON.stringify(entry(5))}\n`);
    const reset = summarizeStoreLedger(store, NOW);
    expect(reset.entryCount).toBe(1);
    expect(reset.totalTokens).toBe(5);
  });

  it.skipIf(process.platform === "win32")(
    "lets only one of two concurrent brokers take over the same stale socket",
    async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-brk-race-"));
      const sockDir = path.join(tmpDir, "sock");
      fs.mkdirSync(sockDir, { mode: 0o700 });
      const sockPath = path.join(sockDir, "b.sock");
      // Leave a stale socket file behind: a listener killed with SIGKILL never unlinks it.
      const child = spawn(
        process.execPath,
        [
          "-e",
          `require("node:net").createServer().listen(${JSON.stringify(sockPath)}, () => console.log("up"))`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise<void>((resolve) => child.stdout?.once("data", () => resolve()));
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
      expect(fs.lstatSync(sockPath).isSocket()).toBe(true);

      const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
      const start = () =>
        startSandboxBrokerProxy({
          socketPath: sockPath,
          accounts,
          adapters: new AdapterRegistry([new MockProviderAdapter()]),
          store: new HeadraceStore(path.join(tmpDir, "home")),
          maxRequests: 1,
          nowMs: () => NOW,
        });
      const results = await Promise.allSettled([start(), start()]);
      const started = results.filter((r) => r.status === "fulfilled");
      const refused = results.filter((r) => r.status === "rejected");
      expect(started).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(String((refused[0] as PromiseRejectedResult).reason)).toMatch(/already in use/);
      for (const r of started) {
        await (r as PromiseFulfilledResult<{ close(): Promise<void> }>).value.close();
      }
    },
    20_000,
  );
});
