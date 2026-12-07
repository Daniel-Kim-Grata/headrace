import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

describe("headrace CLI", () => {
  let tmpHome = "";

  afterEach(() => {
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("runs pool demo, status, route, compose, and workflows end to end", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-cli-"));

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli([...args, "--home", tmpHome], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const demo = await run(["pool", "demo", "--json"]);
    expect(demo.code).toBe(0);
    expect(JSON.parse(demo.stdout).accounts).toBe(5);

    const status = await run(["pool", "status"]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("Spillover Rescue Alerts");
    expect(status.stdout).toContain("codex-pro-2");

    const routed = await run([
      "route",
      "Fix migration",
      "--class",
      "backend_implementation",
      "--json",
    ]);
    expect(routed.code).toBe(0);
    expect(JSON.parse(routed.stdout).selected.accountId).toBe("codex-pro-2");

    const composed = await run([
      "compose",
      "Build full-stack web checkout with browser QA",
      "--pack",
      "web-human-qa",
      "--json",
    ]);
    expect(composed.code).toBe(0);
    const plan = JSON.parse(composed.stdout) as { packId: string; nodes: unknown[] };
    expect(plan.packId).toBe("web-human-qa");
    expect(plan.nodes.length).toBe(4);

    const workflows = await run(["workflows"]);
    expect(workflows.code).toBe(0);
    expect(workflows.stdout).toContain("creative-content-pipeline");
  });
});
