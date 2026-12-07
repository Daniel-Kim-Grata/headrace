import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensurePrivateCliHome } from "../src/index.js";

describe.skipIf(process.platform === "win32")("ensurePrivateCliHome", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("creates a 0700 home, tightens a loose existing one, and is idempotent", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-privhome-"));
    const home = ensurePrivateCliHome(tmpDir);
    expect(home).toBe(path.join(tmpDir, "home"));
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    fs.chmodSync(home, 0o755);
    expect(ensurePrivateCliHome(tmpDir)).toBe(home);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
  });

  it("refuses a symlinked or non-directory home without touching the link target", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-privhome-bad-"));
    const victim = path.join(tmpDir, "victim");
    fs.mkdirSync(victim, { mode: 0o755 });
    fs.chmodSync(victim, 0o755);

    const linkRoot = path.join(tmpDir, "link-root");
    fs.mkdirSync(linkRoot);
    fs.symlinkSync(victim, path.join(linkRoot, "home"));
    expect(() => ensurePrivateCliHome(linkRoot)).toThrow(/symlink|non-directory/i);
    expect(fs.statSync(victim).mode & 0o777).toBe(0o755);

    const fileRoot = path.join(tmpDir, "file-root");
    fs.mkdirSync(fileRoot);
    fs.writeFileSync(path.join(fileRoot, "home"), "not a dir");
    expect(() => ensurePrivateCliHome(fileRoot)).toThrow(/non-directory/i);
  });
});
