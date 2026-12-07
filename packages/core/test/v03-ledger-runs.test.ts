import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HeadraceStore,
  buildSpilloverLedgerEntry,
  composeGoal,
  createDemoPool,
  lookupModelSpec,
  summarizeSpilloverLedger,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

describe("Spillover-Rescue Savings Ledger & Persisted DAG Runs", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("tracks rescued expiring spillover vs PAYG billing and persists bounded ledger entries", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-ledger-"));
    const store = new HeadraceStore(tmpDir);
    const pool = createDemoPool(NOW);
    const expiringCodex = pool.find((a) => a.id === "codex-pro-2");
    const paygAccount = pool.find((a) => a.id === "enterprise-zdr-1");
    if (!expiringCodex || !paygAccount) throw new Error("missing demo accounts");

    const rescuedEntry = buildSpilloverLedgerEntry({
      account: expiringCodex,
      modelId: "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 40_000,
      completionTokens: 10_000,
      nowMs: NOW,
    });
    expect(rescuedEntry.rescuedSpillover).toBe(true);
    expect(rescuedEntry.estimatedAvoidedPaygUsd).toBeGreaterThan(0);

    const paygEntry = buildSpilloverLedgerEntry({
      account: paygAccount,
      modelId: "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 20_000,
      completionTokens: 5_000,
      nowMs: NOW,
    });
    expect(paygEntry.rescuedSpillover).toBe(false);
    expect(paygEntry.estimatedAvoidedPaygUsd).toBe(0);

    store.appendLedgerEntry(rescuedEntry);
    store.appendLedgerEntry(paygEntry);

    const loaded = store.readLedgerEntries(100);
    expect(loaded).toHaveLength(2);
    const summary = summarizeSpilloverLedger(loaded, NOW);
    expect(summary.entryCount).toBe(2);
    expect(summary.rescuedRequestCount).toBe(1);
    expect(summary.totalTokens).toBe(75_000);
    expect(summary.rescuedTokens).toBe(50_000);
    expect(summary.estimatedRescuedSpilloverUsd).toBe(rescuedEntry.estimatedAvoidedPaygUsd);
    expect(summary.byAccount[0]?.accountId).toBe("codex-pro-2");

    // Prototype keys in modelId must fall back cleanly instead of returning Object.prototype functions
    const protoSpec = lookupModelSpec("org/toString");
    expect(Array.isArray(protoSpec.capabilities)).toBe(true);
    expect(Number.isFinite(protoSpec.paygBlendedCostPer1M)).toBe(true);
  });

  it("persists and lists DAG runs atomically while rejecting path-traversal run IDs", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-runs-"));
    const store = new HeadraceStore(tmpDir);
    const pool = createDemoPool(NOW);
    const plan = composeGoal("Ship backend webhook idempotency", pool, { nowMs: NOW });

    store.saveDagRun({
      schemaVersion: 1,
      runId: "dag-run-001",
      planId: plan.planId,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW + 1000).toISOString(),
      status: "paused_for_approval",
      plan,
      outcomes: [{ nodeId: plan.nodes[0]?.id ?? "plan", status: "completed", attempts: 1 }],
      approvedDigests: [],
    });

    const loaded = store.loadDagRun("dag-run-001");
    expect(loaded?.runId).toBe("dag-run-001");
    expect(loaded?.status).toBe("paused_for_approval");
    expect(store.listDagRuns()).toHaveLength(1);

    expect(() => store.loadDagRun("../escape")).toThrow(/invalid dag run identifier/i);
    expect(() =>
      store.saveDagRun({
        schemaVersion: 1,
        runId: "../escape",
        planId: plan.planId,
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        status: "running",
        plan,
        outcomes: [],
        approvedDigests: [],
      }),
    ).toThrow(/invalid dag run identifier/i);
  });
});
