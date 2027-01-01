import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HeadraceStore,
  buildSandboxLaunchSpec,
  createDemoPool,
  writeJsonAtomic,
} from "../src/index.js";

describe("HeadraceStore file isolation, symlink rejection & audit resilience", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
    Reflect.deleteProperty(process.env, "HEADRACE_HOME");
  });

  it("enforces 0700/0600 permissions and rejects symlinked directories or audit files", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-store-"));
    const home = path.join(tmpDir, "home");
    const store = new HeadraceStore(home);
    store.savePool(createDemoPool());

    const homeMode = fs.statSync(home).mode & 0o777;
    const poolMode = fs.statSync(store.poolPath).mode & 0o777;
    expect(homeMode).toBe(0o700);
    expect(poolMode).toBe(0o600);

    // Reject symlinked directory
    const linkHome = path.join(tmpDir, "symlink-home");
    fs.symlinkSync(home, linkHome);
    const linkStore = new HeadraceStore(linkHome);
    expect(() => linkStore.savePool([])).toThrow(/symlink/i);

    // Reject symlinked audit file
    const decoy = path.join(tmpDir, "decoy.txt");
    fs.writeFileSync(decoy, "do-not-overwrite");
    fs.symlinkSync(decoy, store.auditPath);
    expect(() =>
      store.appendAudit({
        timestamp: new Date().toISOString(),
        kind: "route",
        summary: "test",
        payload: {},
      }),
    ).toThrow(/symlink/i);
    expect(fs.readFileSync(decoy, "utf8")).toBe("do-not-overwrite");
  });

  it("skips corrupted lines cleanly in readRecentAudit and leaves no orphaned temp files", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-audit-"));
    const store = new HeadraceStore(tmpDir);
    store.appendAudit({
      timestamp: "2026-12-06T20:00:00.000Z",
      kind: "route",
      summary: "ok-1",
      payload: {},
    });
    fs.appendFileSync(store.auditPath, "{corrupted partial json line\n");
    store.appendAudit({
      timestamp: "2026-12-06T20:01:00.000Z",
      kind: "failover",
      summary: "ok-2",
      payload: {},
    });

    const entries = store.readRecentAudit(10);
    expect(entries.map((e) => e.summary)).toEqual(["ok-1", "ok-2"]);

    const target = path.join(tmpDir, "atomic.json");
    writeJsonAtomic(target, { ok: true });
    const leftover = fs.readdirSync(tmpDir).filter((f) => f.includes(".tmp."));
    expect(leftover).toHaveLength(0);
  });

  it("honors HEADRACE_HOME env var in buildSandboxLaunchSpec", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-env-"));
    process.env.HEADRACE_HOME = tmpDir;
    const spec = buildSandboxLaunchSpec("tier2_microvm");
    expect(spec.proxySocketPath).toBe(path.join(tmpDir, "run", "broker.sock"));
    expect(spec.mountVaultCredentials).toBe(false);
  });

  it("appendObservation locks eval-observations, merges weighted metrics, and refuses symlinks", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-obs-"));
    const store = new HeadraceStore(tmpDir);

    const first = await store.appendObservation({
      modelId: "gpt-5.4",
      taskClass: "backend_implementation",
      successes: 3,
      trials: 4,
      updatedAt: "2026-12-30T10:00:00.000Z",
      avgLatencyMs: 800,
      avgTokensPerTask: 1000,
    });
    expect(first).toHaveLength(1);
    expect(first[0].trials).toBe(4);
    expect(first[0].successes).toBe(3);

    // Concurrent locked appends merge cleanly without lost updates
    await Promise.all([
      store.appendObservation({
        modelId: "gpt-5.4",
        taskClass: "backend_implementation",
        successes: 2,
        trials: 2,
        updatedAt: "2026-12-30T11:00:00.000Z",
        avgLatencyMs: 500,
        avgTokensPerTask: 400,
      }),
      store.appendObservation({
        modelId: "claude-sonnet-4-6",
        taskClass: "architecture_planning",
        successes: 1,
        trials: 1,
        updatedAt: "2026-12-30T11:05:00.000Z",
        avgLatencyMs: 900,
      }),
    ]);

    const loaded = store.loadObservations();
    expect(loaded).toHaveLength(2);
    const gpt = loaded.find((o) => o.modelId === "gpt-5.4");
    expect(gpt?.trials).toBe(6);
    expect(gpt?.successes).toBe(5);
    expect(gpt?.avgLatencyMs).toBe(700);
    expect(gpt?.avgTokensPerTask).toBe(800);

    // Rejects invalid observations and symlinked observationsPath
    await expect(
      store.appendObservation({
        modelId: "__proto__",
        taskClass: "backend_implementation",
        successes: 1,
        trials: 1,
        updatedAt: "2026-12-30T12:00:00.000Z",
      }),
    ).rejects.toThrow(/modelId/i);

    const symlinkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-obs-sym-"));
    try {
      const symStore = new HeadraceStore(path.join(symlinkRoot, "home"));
      symStore.initDirs();
      const decoy = path.join(symlinkRoot, "decoy.json");
      fs.writeFileSync(decoy, "keep-safe");
      fs.symlinkSync(decoy, symStore.observationsPath);
      await expect(
        symStore.appendObservation({
          modelId: "gpt-5.4",
          taskClass: "backend_implementation",
          successes: 1,
          trials: 1,
          updatedAt: "2026-12-30T12:00:00.000Z",
        }),
      ).rejects.toThrow(/symlink/i);
      expect(fs.readFileSync(decoy, "utf8")).toBe("keep-safe");
    } finally {
      fs.rmSync(symlinkRoot, { recursive: true, force: true });
    }
  });
});
