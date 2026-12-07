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
});
