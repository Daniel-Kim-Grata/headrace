import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readGatewayTokenFile } from "../src/index.js";

describe.skipIf(process.platform === "win32")("readGatewayTokenFile", () => {
  let tmpDir = "";

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("reads the first line of a private regular file", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-token-"));
    const file = path.join(tmpDir, "token");
    fs.writeFileSync(file, "  s3cret-token  \nignored\n", { mode: 0o600 });
    expect(readGatewayTokenFile(file)).toBe("s3cret-token");
  });

  it("refuses group/other-readable, empty, symlinked and non-regular token files", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-token-bad-"));
    const loose = path.join(tmpDir, "loose");
    fs.writeFileSync(loose, "tok\n", { mode: 0o600 });
    fs.chmodSync(loose, 0o644);
    expect(() => readGatewayTokenFile(loose)).toThrow(/chmod 600/);

    const empty = path.join(tmpDir, "empty");
    fs.writeFileSync(empty, "\n", { mode: 0o600 });
    expect(() => readGatewayTokenFile(empty)).toThrow(/empty/);

    const target = path.join(tmpDir, "target");
    fs.writeFileSync(target, "tok\n", { mode: 0o600 });
    const link = path.join(tmpDir, "link");
    fs.symlinkSync(target, link);
    expect(() => readGatewayTokenFile(link)).toThrow();

    expect(() => readGatewayTokenFile(tmpDir)).toThrow(/regular file/);

    // A FIFO must be rejected immediately rather than block `headrace serve` forever.
    const fifo = path.join(tmpDir, "token.fifo");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    expect(() => readGatewayTokenFile(fifo)).toThrow(/regular file/);
  });
});
