import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DiagnosticBundle, HostCapabilities } from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { type CliRuntimeDeps, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:30:00.000Z");
const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode });
  fs.chmodSync(filePath, mode);
}

async function execCli(
  argv: string[],
  deps?: CliRuntimeDeps,
): Promise<{ code: number; out: string; err: string }> {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await runCli(
    argv,
    {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line),
    },
    deps,
  );
  return { code, out: outLines.join("\n"), err: errLines.join("\n") };
}

function makeMockCaps(): HostCapabilities {
  return {
    platform: "darwin",
    arch: "arm64",
    nodeVersion: process.version,
    runtimes: {
      docker: true,
      colima: false,
      podman: false,
      firecracker: false,
      tart: false,
      xcodeSimctl: false,
      androidAdb: false,
      playwright: true,
      ffmpeg: false,
      blender: false,
    },
    clis: {
      codex: true,
      claude: true,
      gemini: true,
      agy: true,
      ollama: true,
    },
    supportedTiers: ["tier0_worktree", "tier1_container"],
  };
}

function makeCellarPlistXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>Label</key><string>com.headrace.gateway</string>",
    "<key>ProgramArguments</key><array>",
    "<string>/opt/homebrew/Cellar/node/22.14.0/bin/node</string>",
    "<string>/usr/local/bin/headrace</string>",
    "<string>serve</string>",
    "</array></dict></plist>",
  ].join("\n");
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.6.0 Pillar 3 CLI — headrace doctor & doctor --fix", () => {
  it("preserves v1.5.0 doctor JSON keys while adding launchAgentNode, harnessAudit, guardrails, vault, and findings", async () => {
    const headraceHome = makeTempDir("headrace-v16-doc-hr-");
    const userHome = makeTempDir("headrace-v16-doc-user-");
    const plistDir = makeTempDir("headrace-v16-doc-plist-");
    fs.chmodSync(headraceHome, 0o700);
    writeFileMkdir(path.join(plistDir, "com.headrace.gateway.plist"), makeCellarPlistXml(), 0o644);

    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      platform: "darwin",
      watchEnv: { HOME: userHome },
      probeHostCapabilities: async () => makeMockCaps(),
      discoverOllama: async () => ({
        reachable: true,
        baseUrl: "http://127.0.0.1:11434",
        apiBaseUrl: "http://127.0.0.1:11434/v1",
        models: [{ name: "qwen2.5-coder:32b" }],
        loadedModels: [],
      }),
      findGlobalBinary: () => ({ found: true, path: "/opt/homebrew/bin/headrace" }),
      daemon: {
        platform: "darwin",
        uid: 501,
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
      },
    };

    const jsonRes = await execCli(
      ["doctor", "--home", headraceHome, "--plist-dir", plistDir, "--json"],
      deps,
    );
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.out) as {
      clis: { agy: boolean };
      headroom: { cpuCount: number };
      ollama: { reachable: boolean };
      globalBinary: { found: boolean };
      launchAgent: { plistInstalled: boolean };
      launchAgentNode: { nodePathStatus: string; needsReinstall: boolean };
      harnessAudit: { schemaVersion: number };
      guardrails: { status: string };
      vault: { ok: boolean; checkedCount: number };
      findings: Array<{ code: string }>;
      fix?: unknown;
    };

    // Existing v1.5.0 keys
    expect(parsed.clis.agy).toBe(true);
    expect(parsed.headroom.cpuCount).toBeGreaterThanOrEqual(1);
    expect(parsed.ollama.reachable).toBe(true);
    expect(parsed.globalBinary.found).toBe(true);
    expect(parsed.launchAgent.plistInstalled).toBe(true);
    // New v1.6.0 keys
    expect(parsed.launchAgentNode.nodePathStatus).toBe("versioned_unstable");
    expect(parsed.launchAgentNode.needsReinstall).toBe(true);
    expect(parsed.harnessAudit.schemaVersion).toBe(1);
    expect(parsed.guardrails.status).toBe("unconfigured");
    expect(parsed.vault.checkedCount).toBe(7);
    expect(parsed.findings.some((f) => f.code === "LAUNCH_AGENT_UNSTABLE_NODE_PATH")).toBe(true);
    expect(parsed.fix).toBeUndefined();

    // Human output includes both legacy and new sections
    const humanRes = await execCli(
      ["doctor", "--home", headraceHome, "--plist-dir", plistDir],
      deps,
    );
    expect(humanRes.code).toBe(0);
    expect(humanRes.out).toContain("Ollama Daemon:");
    expect(humanRes.out).toContain("LaunchAgent:");
    expect(humanRes.out).toContain("LaunchAgent Node:");
    expect(humanRes.out).toContain("Harness MCP:");
    expect(humanRes.out).toContain("Guardrails:");
    expect(humanRes.out).toContain("Vault Perms:");
    expect(humanRes.out).toContain("LAUNCH_AGENT_UNSTABLE_NODE_PATH");
  });

  it("doctor --fix --dry-run makes zero disk changes, while doctor --fix repairs missing & secret-leaking configs (0600 .bak), preserves clean configs, never touches vault tokens, and reports Cellar advisory without mutating launchctl", async () => {
    const headraceHome = makeTempDir("headrace-v16-fix-hr-");
    const userHome = makeTempDir("headrace-v16-fix-user-");
    const plistDir = makeTempDir("headrace-v16-fix-plist-");
    fs.chmodSync(headraceHome, 0o700);

    // 1. Seed permissive vault token with canary secret (MUST NEVER be read, printed, or modified!)
    const vaultTokenPath = path.join(headraceHome, "vault", "gateway-auth.token");
    const VAULT_TOKEN_CONTENT = "hrgw_doctor_vault_secret_untouched_1234567890\n";
    writeFileMkdir(vaultTokenPath, VAULT_TOKEN_CONTENT, 0o644);

    // 2. Seed Cellar plist (advisory only, NEVER call launchctl bootstrap/bootout!)
    writeFileMkdir(path.join(plistDir, "com.headrace.gateway.plist"), makeCellarPlistXml(), 0o644);

    // 3. Seed harnesses:
    //    - Claude: secret leak (needs repair!)
    //    - Cursor: missing headrace entry (needs repair!)
    //    - Gemini: ALREADY clean with custom args ["mcp"] (MUST remain byte-for-byte untouched!)
    const claudePath = path.join(userHome, ".claude.json");
    const cursorPath = path.join(userHome, ".cursor", "mcp.json");
    const geminiPath = path.join(userHome, ".gemini", "settings.json");
    const CLAUDE_LEAK = "hr_inline_leak_doctor_fix_1234567890";

    const claudeBefore = JSON.stringify(
      {
        mcpServers: {
          headrace: {
            type: "stdio",
            command: "headrace",
            args: ["mcp", "--auth-token", CLAUDE_LEAK],
            env: { HEADRACE_GATEWAY_TOKEN: CLAUDE_LEAK },
          },
        },
      },
      null,
      2,
    );
    const cursorBefore = JSON.stringify(
      { mcpServers: { other: { command: "other", args: [] } } },
      null,
      2,
    );
    const geminiBefore = JSON.stringify(
      {
        mcpServers: {
          headrace: {
            command: "/custom/bin/headrace",
            args: ["mcp"],
          },
        },
      },
      null,
      2,
    );

    writeFileMkdir(claudePath, claudeBefore, 0o600);
    writeFileMkdir(cursorPath, cursorBefore, 0o600);
    writeFileMkdir(geminiPath, geminiBefore, 0o600);

    const execFileCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      platform: "darwin",
      watchEnv: { HOME: userHome },
      probeHostCapabilities: async () => makeMockCaps(),
      discoverOllama: async () => ({
        reachable: false,
        baseUrl: "http://127.0.0.1:11434",
        apiBaseUrl: "http://127.0.0.1:11434/v1",
        models: [],
        loadedModels: [],
      }),
      findGlobalBinary: () => ({ found: true, path: "/opt/homebrew/bin/headrace" }),
      daemon: {
        platform: "darwin",
        uid: 501,
        execFile: async (cmd, args) => {
          execFileCalls.push({ cmd, args });
          return { stdout: "", stderr: "" };
        },
        fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
      },
    };

    // A. --fix --dry-run -> ZERO disk changes!
    const dryRes = await execCli(
      ["doctor", "--fix", "--dry-run", "--home", headraceHome, "--plist-dir", plistDir, "--json"],
      deps,
    );
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.out) as {
      fix: {
        dryRun: boolean;
        harnessesTargeted: string[];
        wouldUpdateCount: number;
        updatedCount: number;
        advisories: string[];
      };
    };
    expect(dryJson.fix.dryRun).toBe(true);
    expect(dryJson.fix.harnessesTargeted).toEqual(expect.arrayContaining(["claude", "cursor"]));
    expect(dryJson.fix.harnessesTargeted).not.toContain("gemini");
    expect(dryJson.fix.wouldUpdateCount).toBe(2);
    expect(dryJson.fix.updatedCount).toBe(0);
    expect(
      dryJson.fix.advisories.some((a) => a.includes("headrace daemon install --require-auth")),
    ).toBe(true);
    expect(dryJson.fix.advisories.some((a) => a.includes("chmod 600"))).toBe(true);

    // Confirm zero disk changes after dry-run
    expect(fs.readFileSync(claudePath, "utf8")).toBe(claudeBefore);
    expect(fs.readFileSync(cursorPath, "utf8")).toBe(cursorBefore);
    expect(fs.readFileSync(geminiPath, "utf8")).toBe(geminiBefore);
    expect(fs.readdirSync(userHome).filter((f) => f.includes(".bak"))).toHaveLength(0);

    // Standalone --dry-run also allowed without error and makes zero disk changes
    const standaloneDry = await execCli(
      ["doctor", "--dry-run", "--home", headraceHome, "--plist-dir", plistDir, "--json"],
      deps,
    );
    expect(standaloneDry.code).toBe(0);
    expect(fs.readFileSync(claudePath, "utf8")).toBe(claudeBefore);

    // B. Real --fix -> repairs claude & cursor, creates 0600 .bak backups, preserves gemini & vault!
    execFileCalls.length = 0;
    const fixRes = await execCli(
      ["doctor", "--fix", "--home", headraceHome, "--plist-dir", plistDir, "--json"],
      deps,
    );
    expect(fixRes.code).toBe(0);
    const fixJson = JSON.parse(fixRes.out) as {
      harnessAudit: {
        summary: { configured_clean: number; configured_with_secret_leak: number; missing: number };
      };
      fix: {
        dryRun: boolean;
        harnessesTargeted: string[];
        updatedCount: number;
        results: Array<{
          harness: string;
          action: string;
          backupCreated: boolean;
          statusBefore: string;
          statusAfter: string;
        }>;
        advisories: string[];
      };
    };

    expect(fixJson.fix.dryRun).toBe(false);
    expect(fixJson.fix.updatedCount).toBe(2);
    expect(fixJson.fix.harnessesTargeted).toEqual(expect.arrayContaining(["claude", "cursor"]));
    expect(fixJson.fix.harnessesTargeted).not.toContain("gemini");
    expect(fixJson.harnessAudit.summary.configured_with_secret_leak).toBe(0);
    expect(fixJson.harnessAudit.summary.missing).toBe(0);
    expect(fixJson.harnessAudit.summary.configured_clean).toBe(3);

    // Verify claude secret leak was scrubbed and cursor configured cleanly
    const claudeAfter = fs.readFileSync(claudePath, "utf8");
    expect(claudeAfter).not.toContain(CLAUDE_LEAK);
    expect(claudeAfter).toContain("--allow-live-swarms");

    const cursorAfter = fs.readFileSync(cursorPath, "utf8");
    expect(cursorAfter).toContain('"headrace"');
    expect(cursorAfter).toContain('"other"');

    // Verify clean gemini config was preserved byte-for-byte with ZERO backup created!
    expect(fs.readFileSync(geminiPath, "utf8")).toBe(geminiBefore);
    expect(fs.readdirSync(path.dirname(geminiPath)).filter((f) => f.includes(".bak"))).toHaveLength(
      0,
    );

    // Verify 0600 .bak backups created for repaired claude and cursor configs
    const claudeBaks = fs.readdirSync(userHome).filter((f) => f.startsWith(".claude.json.bak."));
    expect(claudeBaks.length).toBeGreaterThanOrEqual(1);
    const claudeBakStat = fs.statSync(path.join(userHome, claudeBaks[0] ?? ""));
    expect(claudeBakStat.mode & 0o777).toBe(0o600);

    const cursorBaks = fs
      .readdirSync(path.join(userHome, ".cursor"))
      .filter((f) => f.startsWith("mcp.json.bak."));
    expect(cursorBaks.length).toBeGreaterThanOrEqual(1);
    const cursorBakStat = fs.statSync(path.join(userHome, ".cursor", cursorBaks[0] ?? ""));
    expect(cursorBakStat.mode & 0o777).toBe(0o600);

    // Verify vault token file was NEVER mutated or printed!
    expect(fs.readFileSync(vaultTokenPath, "utf8")).toBe(VAULT_TOKEN_CONTENT);
    expect(fs.statSync(vaultTokenPath).mode & 0o777).toBe(0o644);
    expect(fixRes.out).not.toContain("hrgw_doctor_vault_secret_untouched_1234567890");
    expect(fixRes.err).not.toContain("hrgw_doctor_vault_secret_untouched_1234567890");

    // Verify launchctl was NEVER called with mutating subcommands (bootout/bootstrap/load/unload)!
    for (const call of execFileCalls) {
      if (call.cmd === "launchctl") {
        expect(call.args[0]).toBe("print");
      }
    }
    expect(
      fixJson.fix.advisories.some((a) => a.includes("headrace daemon install --require-auth")),
    ).toBe(true);
  });
});

describe("v1.6.0 Pillar 3 CLI — headrace bundle", () => {
  it("writes local md/json bundles atomically with 0600 perms and strictly refuses symlinks (target, parent, ancestor), directories, and FIFOs", async () => {
    const headraceHome = makeTempDir("headrace-v16-bun-hr-");
    const userHome = makeTempDir("headrace-v16-bun-user-");
    const outDir = makeTempDir("headrace-v16-bun-out-");
    fs.chmodSync(headraceHome, 0o700);

    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      platform: "darwin",
      watchEnv: { HOME: userHome },
    };

    // 1. Write Markdown bundle via --out -> 0600 perms
    const mdOut = path.join(outDir, "diag.md");
    const mdRes = await execCli(
      ["bundle", "--format", "md", "--out", mdOut, "--home", headraceHome],
      deps,
    );
    expect(mdRes.code).toBe(0);
    expect(fs.statSync(mdOut).mode & 0o777).toBe(0o600);
    const mdContent = fs.readFileSync(mdOut, "utf8");
    expect(mdContent).toContain("# Headrace Diagnostic Bundle");
    expect(mdContent).not.toContain(headraceHome);
    expect(mdContent).not.toContain(userHome);

    // 2. Write JSON bundle via --out with --json summary -> 0600 perms
    const jsonOut = path.join(outDir, "diag.json");
    const jsonRes = await execCli(
      ["bundle", "--format", "json", "--out", jsonOut, "--json", "--home", headraceHome],
      deps,
    );
    expect(jsonRes.code).toBe(0);
    expect(fs.statSync(jsonOut).mode & 0o777).toBe(0o600);
    const meta = JSON.parse(jsonRes.out) as { exported: string; format: string; source: string };
    expect(meta.format).toBe("json");
    expect(meta.source).toBe("local");
    const bundleDoc = JSON.parse(fs.readFileSync(jsonOut, "utf8")) as DiagnosticBundle;
    expect(bundleDoc.schemaVersion).toBe(1);

    // 3. Refuse symlinked target
    const realTarget = path.join(outDir, "real-target.md");
    fs.writeFileSync(realTarget, "ORIGINAL", "utf8");
    const targetLink = path.join(outDir, "link-target.md");
    fs.symlinkSync(realTarget, targetLink);
    const symTargetRes = await execCli(
      ["bundle", "--format", "md", "--out", targetLink, "--home", headraceHome],
      deps,
    );
    expect(symTargetRes.code).toBe(1);
    expect(symTargetRes.err).toMatch(/symlink/i);
    expect(fs.readFileSync(realTarget, "utf8")).toBe("ORIGINAL");

    // 4. Refuse symlinked parent directory
    const realParent = path.join(outDir, "real-parent");
    fs.mkdirSync(realParent, { recursive: true });
    const linkParent = path.join(outDir, "link-parent");
    fs.symlinkSync(realParent, linkParent);
    const symParentRes = await execCli(
      [
        "bundle",
        "--format",
        "md",
        "--out",
        path.join(linkParent, "out.md"),
        "--home",
        headraceHome,
      ],
      deps,
    );
    expect(symParentRes.code).toBe(1);
    expect(symParentRes.err).toMatch(/symlink/i);

    // 5. Refuse symlinked ancestor directory (nested real subdir inside symlinked ancestor)
    const nestedRealSub = path.join(realParent, "nested");
    fs.mkdirSync(nestedRealSub, { recursive: true });
    const symAncestorRes = await execCli(
      [
        "bundle",
        "--format",
        "md",
        "--out",
        path.join(linkParent, "nested", "out.md"),
        "--home",
        headraceHome,
      ],
      deps,
    );
    expect(symAncestorRes.code).toBe(1);
    expect(symAncestorRes.err).toMatch(/symlink/i);

    // 6. Refuse directory as --out target
    const dirTargetRes = await execCli(
      ["bundle", "--format", "md", "--out", realParent, "--home", headraceHome],
      deps,
    );
    expect(dirTargetRes.code).toBe(1);
    expect(dirTargetRes.err).toMatch(/directory/i);

    // 7. Refuse FIFO as --out target
    if (process.platform !== "win32") {
      const fifoPath = path.join(outDir, "bundle.fifo");
      execFileSync("mkfifo", [fifoPath]);
      const fifoRes = await execCli(
        ["bundle", "--format", "md", "--out", fifoPath, "--home", headraceHome],
        deps,
      );
      expect(fifoRes.code).toBe(1);
      expect(fifoRes.err).toMatch(/FIFO|non-regular/i);
    }

    // Verify no leftover temp files
    expect(fs.readdirSync(outDir).filter((f) => f.includes(".headrace-bundle.tmp."))).toHaveLength(
      0,
    );
  });

  it("supports --gateway <url> mode with Bearer token file, fails closed on bad token/non-loopback vault, and scrubs tokens on error", async () => {
    const headraceHome = makeTempDir("headrace-v16-bun-gw-hr-");
    const setupHomeDir = makeTempDir("headrace-v16-bun-gw-user-");
    const outDir = makeTempDir("headrace-v16-bun-gw-out-");
    fs.chmodSync(headraceHome, 0o700);

    const authToken = "hr_gateway_bundle_token_0123456789abcdef01234567";
    const tokenFile = path.join(headraceHome, "vault", "gateway-auth.token");
    writeFileMkdir(tokenFile, `${authToken}\n`, 0o600);

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir,
      authToken,
      accounts: [],
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. --gateway JSON stdout
    const jsonRes = await execCli([
      "bundle",
      "--gateway",
      gw.url,
      "--auth-token-file",
      tokenFile,
      "--format",
      "json",
      "--home",
      headraceHome,
    ]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.out) as DiagnosticBundle;
    expect(parsed.schemaVersion).toBe(1);
    expect(jsonRes.out).not.toContain(authToken);

    // 2. --gateway Markdown --out (0600)
    const mdOut = path.join(outDir, "gw-diag.md");
    const mdRes = await execCli([
      "bundle",
      "--gateway",
      gw.url,
      "--auth-token-file",
      tokenFile,
      "--format",
      "md",
      "--out",
      mdOut,
      "--home",
      headraceHome,
    ]);
    expect(mdRes.code).toBe(0);
    expect(fs.statSync(mdOut).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(mdOut, "utf8")).toContain("# Headrace Diagnostic Bundle");

    // 3. Fail-closed on non-loopback vault token transmission
    const nonLoopbackRes = await execCli([
      "bundle",
      "--gateway",
      "https://remote-gateway.example.com",
      "--auth-token-file",
      tokenFile,
      "--home",
      headraceHome,
    ]);
    expect(nonLoopbackRes.code).toBe(1);
    expect(nonLoopbackRes.err).toMatch(/non-loopback/i);
    expect(nonLoopbackRes.err).not.toContain(authToken);

    // 4. Fail-closed on missing --auth-token-file
    const missingTokRes = await execCli([
      "bundle",
      "--gateway",
      gw.url,
      "--auth-token-file",
      path.join(outDir, "does-not-exist.token"),
      "--home",
      headraceHome,
    ]);
    expect(missingTokRes.code).toBe(1);

    // 5. Reject invalid --format
    const badFormatRes = await execCli(["bundle", "--format", "yaml", "--home", headraceHome]);
    expect(badFormatRes.code).toBe(1);

    // 6. Scrub auth token from gateway HTTP error messages
    const leakErrFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: `Upstream failed with ${authToken}` }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const scrubbedErrRes = await execCli(
      ["bundle", "--gateway", gw.url, "--auth-token-file", tokenFile, "--home", headraceHome],
      { fetch: leakErrFetch },
    );
    expect(scrubbedErrRes.code).toBe(1);
    expect(scrubbedErrRes.err).not.toContain(authToken);
    expect(scrubbedErrRes.err).toContain("[REDACTED]");
  });
});
