import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HeadraceStore } from "@headrace/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs, runCli } from "../src/index.js";

describe("Headrace demos", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-demo-"));
    home = path.join(root, "home");
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["--home", home, ...args], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  }

  it("explains two choices without creating a home", async () => {
    const result = await run("demo");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Offline demo");
    expect(result.stdout).toContain("codex-pro-2");
    expect(result.stdout).toContain("gemini-pro-1");
    expect(result.stdout).toContain("weekly quota");
    expect(fs.existsSync(home)).toBe(false);
  });

  it("uses only synthetic data and excludes the first account on retry", async () => {
    fs.mkdirSync(home);
    for (const name of ["pool.json", "models.json", "eval-overrides.json"]) {
      fs.writeFileSync(path.join(home, name), "invalid JSON");
    }
    const result = await run("demo", "--class", "multimodal_creative_review", "--json");
    expect(result.code).toBe(0);
    const { summary, first, retry } = JSON.parse(result.stdout);
    expect(summary.totalAccounts).toBe(5);
    expect(first.taskClass).toBe("multimodal_creative_review");
    expect(first.selected.accountId).toBe("gemini-pro-1");
    expect(retry.selected.accountId).not.toBe(first.selected.accountId);
    expect(retry.decidedAt).toBe(first.decidedAt);
    expect(retry.disqualified).toContainEqual(
      expect.objectContaining({
        accountId: first.selected.accountId,
        reasonCode: "account_excluded",
      }),
    );
    expect(fs.readFileSync(path.join(home, "pool.json"), "utf8")).toBe("invalid JSON");
  });

  it("rejects invalid demo options instead of silently simulating the default", async () => {
    for (const args of [["--class", "typo"], ["--run"], ["extra"]]) {
      expect((await run("demo", ...args)).code).toBe(1);
    }
    expect(fs.existsSync(home)).toBe(false);
  });

  it("accepts serve --demo, which every hint about an empty pool points to", () => {
    const parsed = parseArgs(["serve", "--demo", "--port", "0"]);
    expect(parsed.error).toBeUndefined();
    expect(parsed.flags).toEqual({ demo: true, port: "0" });
  });

  it("requires explicit replacement before writing over a configured pool", async () => {
    expect((await run("pool", "add", "--id", "mine", "--models", "gpt-5.4")).code).toBe(0);
    const pool = path.join(home, "pool.json");
    const store = new HeadraceStore(home);
    const state = store.loadAuthState();
    if (!state) throw new Error("Expected saved account state after pool add");
    state.accounts.mine = { health: "throttled_burst" };
    store.saveAuthState(state);
    const before = fs.readFileSync(pool, "utf8");
    const refused = await run("pool", "demo", "--json");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--force");
    expect(refused.stdout).toBe("");
    expect(fs.readFileSync(pool, "utf8")).toBe(before);
    expect(store.loadAuthState()).toEqual(state);
    const forced = await run("pool", "demo", "--force", "--json");
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.stdout).accounts).toBe(5);
    expect(JSON.parse(fs.readFileSync(pool, "utf8"))).toHaveLength(5);
    expect(store.loadAuthState()?.accounts).toEqual({});
  });

  it("refuses ambiguous replacement commands before changing either file", async () => {
    fs.mkdirSync(path.join(home, "state"), { recursive: true });
    const pool = path.join(home, "pool.json");
    const state = path.join(home, "state", "auth-state.json");
    fs.writeFileSync(pool, "[]");
    fs.writeFileSync(state, "{}");
    for (const args of [["false"], ["--dry-run"], ["--", "false"]]) {
      const result = await run("pool", "demo", "--force", ...args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Usage:");
      expect(fs.readFileSync(pool, "utf8")).toBe("[]");
      expect(fs.readFileSync(state, "utf8")).toBe("{}");
    }
  });

  it("preserves saved state even if pool.json is missing", async () => {
    fs.mkdirSync(path.join(home, "state"), { recursive: true });
    const file = path.join(home, "state", "auth-state.json");
    fs.writeFileSync(file, "{}");
    expect((await run("pool", "demo", "--force=false")).code).toBe(1);
    expect(fs.existsSync(path.join(home, "pool.json"))).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("{}");
  });

  it("preserves a pool created between the initial check and the write", async () => {
    const save = HeadraceStore.prototype.savePool;
    const spy = vi.spyOn(HeadraceStore.prototype, "savePool").mockImplementationOnce(function (
      this: HeadraceStore,
      ...args
    ) {
      fs.writeFileSync(this.poolPath, "[]", { flag: "wx" });
      return save.apply(this, args);
    });
    try {
      const result = await run("pool", "demo");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--force");
      expect(fs.readFileSync(path.join(home, "pool.json"), "utf8")).toBe("[]");
      expect(fs.readdirSync(home).filter((f) => f.startsWith("pool.json."))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("allows only one concurrent seed operation in a new home", async () => {
    const results = await Promise.all([run("pool", "demo"), run("pool", "demo")]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(fs.existsSync(path.join(home, "state", "auth-state.json"))).toBe(false);
  });
});
