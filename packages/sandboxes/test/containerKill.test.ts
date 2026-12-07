import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContainerArgs, runContainerVerification } from "../src/index.js";

describe.skipIf(process.platform === "win32")("Tier 1 container timeout teardown", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("names the container and explicitly kills it when the run times out", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t1-kill-"));
    const checkout = path.join(tmpDir, "repo");
    const home = path.join(tmpDir, "home");
    fs.mkdirSync(checkout, { recursive: true });
    const runLog = path.join(tmpDir, "run.json");
    const killLog = path.join(tmpDir, "kill.json");
    const fakeDocker = path.join(tmpDir, "fake-docker.mjs");
    fs.writeFileSync(
      fakeDocker,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "kill") {
  fs.writeFileSync(${JSON.stringify(killLog)}, JSON.stringify(args));
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(runLog)}, JSON.stringify(args));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const res = await runContainerVerification({
      runtimeBinary: fakeDocker,
      image: "node:22-alpine",
      checkoutDir: checkout,
      command: ["npm", "test"],
      headraceHome: home,
      timeoutSec: 1,
    });
    expect(res.verdict).toBe("timed_out");

    const runArgs = JSON.parse(fs.readFileSync(runLog, "utf8")) as string[];
    const name = runArgs[runArgs.indexOf("--name") + 1];
    expect(name).toMatch(/^headrace-t1-[0-9a-f-]{36}$/);
    expect(JSON.parse(fs.readFileSync(killLog, "utf8"))).toEqual(["kill", name]);
  }, 20_000);

  it("rejects container names that could be parsed as flags", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t1-name-"));
    const checkout = path.join(tmpDir, "repo");
    fs.mkdirSync(checkout, { recursive: true });
    const base = {
      image: "node:22-alpine",
      checkoutDir: checkout,
      command: ["true"],
      headraceHome: path.join(tmpDir, "home"),
    };
    expect(() => buildContainerArgs(base, "--privileged")).toThrow(/Invalid container name/);
    expect(buildContainerArgs(base, "headrace-t1-ok").slice(0, 4)).toEqual([
      "run",
      "--rm",
      "--name",
      "headrace-t1-ok",
    ]);
  });
});
