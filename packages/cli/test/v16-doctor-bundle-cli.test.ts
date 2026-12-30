import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type DiagnosticBundle, type HostCapabilities, applyHarnessSetup } from "@headrace/core";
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

    // Verify claude secret leak was scrubbed with least-privilege default ["mcp"] and cursor configured cleanly
    const claudeAfter = fs.readFileSync(claudePath, "utf8");
    expect(claudeAfter).not.toContain(CLAUDE_LEAK);
    expect(claudeAfter).not.toContain("--allow-live-swarms");
    const claudeParsed = JSON.parse(claudeAfter) as {
      mcpServers: { headrace: { args: string[] } };
    };
    expect(claudeParsed.mcpServers.headrace.args).toEqual(["mcp"]);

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

  it("scopes doctor --fix strictly to failing sibling Claude profiles with least-privilege default, leaves clean and invalid_config siblings untouched, and honors --allow-live-swarms opt-in", async () => {
    const headraceHome = makeTempDir("headrace-v16-sib-hr-");
    const userHome = makeTempDir("headrace-v16-sib-user-");
    const plistDir = makeTempDir("headrace-v16-sib-plist-");
    fs.chmodSync(headraceHome, 0o700);

    // 1. Primary ~/.claude.json: ALREADY configured_clean with least-privilege ["mcp"] & custom bin
    const cleanPath = path.join(userHome, ".claude.json");
    const cleanBefore = `${JSON.stringify(
      {
        mcpServers: {
          headrace: {
            type: "stdio",
            command: "/custom/bin/headrace",
            args: ["mcp"],
            env: {},
          },
        },
      },
      null,
      2,
    )}\n`;
    writeFileMkdir(cleanPath, cleanBefore, 0o600);

    // 2. Sibling ~/.claude-account2/.claude.json: secret leak (repairable!)
    const leakPath = path.join(userHome, ".claude-account2", ".claude.json");
    const SIBLING_LEAK = "hr_sibling_leak_token_0123456789abcdef";
    const leakBefore = JSON.stringify(
      {
        mcpServers: {
          headrace: {
            type: "stdio",
            command: "headrace",
            args: ["mcp", "--auth-token", SIBLING_LEAK],
            env: { HEADRACE_GATEWAY_TOKEN: SIBLING_LEAK },
          },
        },
      },
      null,
      2,
    );
    writeFileMkdir(leakPath, leakBefore, 0o600);

    // 3. Sibling ~/.claude-account3/.claude.json: invalid_config (malformed JSON — MUST NOT be visited or mutated!)
    const invalidPath = path.join(userHome, ".claude-account3", ".claude.json");
    const invalidBefore = "{ malformed json !!!\n";
    writeFileMkdir(invalidPath, invalidBefore, 0o600);

    // Pin earlier mtimes on untouched files to prove zero writes occurred.
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    fs.utimesSync(cleanPath, oldTime, oldTime);
    fs.utimesSync(invalidPath, oldTime, oldTime);
    const cleanMtimeBefore = fs.statSync(cleanPath).mtimeMs;
    const invalidMtimeBefore = fs.statSync(invalidPath).mtimeMs;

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
        execFile: async () => ({ stdout: "", stderr: "" }),
        fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
      },
    };

    // A. Default `doctor --fix` (NO --allow-live-swarms)
    const fixRes = await execCli(
      ["doctor", "--fix", "--home", headraceHome, "--plist-dir", plistDir, "--json"],
      deps,
    );
    expect(fixRes.code).toBe(0);
    const fixJson = JSON.parse(fixRes.out) as {
      harnessAudit: {
        summary: {
          configured_clean: number;
          configured_with_secret_leak: number;
          missing: number;
          invalid_config: number;
        };
      };
      findings: Array<{ code: string }>;
      fix: {
        errorCount: number;
        updatedCount: number;
        results: Array<{
          harness: string;
          displayPath: string;
          action: string;
          backupCreated: boolean;
        }>;
      };
    };

    expect(fixJson.fix.errorCount).toBe(0);
    expect(fixJson.fix.updatedCount).toBe(1);
    expect(fixJson.fix.results).toHaveLength(1);
    expect(fixJson.fix.results[0]?.displayPath).toBe("~/.claude-account2/.claude.json");
    expect(fixJson.fix.results[0]?.action).toBe("updated");
    expect(fixJson.fix.results[0]?.backupCreated).toBe(true);

    // Repaired profile uses least-privilege ["mcp"] (NO --allow-live-swarms) and scrubbed leak
    const leakAfter = fs.readFileSync(leakPath, "utf8");
    expect(leakAfter).not.toContain(SIBLING_LEAK);
    expect(leakAfter).not.toContain("--allow-live-swarms");
    const leakParsed = JSON.parse(leakAfter) as { mcpServers: { headrace: { args: string[] } } };
    expect(leakParsed.mcpServers.headrace.args).toEqual(["mcp"]);
    const account2Baks = fs
      .readdirSync(path.dirname(leakPath))
      .filter((f) => f.startsWith(".claude.json.bak."));
    expect(account2Baks.length).toBeGreaterThanOrEqual(1);

    // Clean primary ~/.claude.json is 100% untouched (bytes, mtime, and zero .bak files)
    expect(fs.readFileSync(cleanPath, "utf8")).toBe(cleanBefore);
    expect(fs.statSync(cleanPath).mtimeMs).toBe(cleanMtimeBefore);
    expect(fs.readdirSync(userHome).filter((f) => f.includes(".bak"))).toHaveLength(0);

    // Invalid sibling ~/.claude-account3/.claude.json is 100% untouched & emitted zero error actions,
    // while still honestly reported in post-fix audit and findings!
    expect(fs.readFileSync(invalidPath, "utf8")).toBe(invalidBefore);
    expect(fs.statSync(invalidPath).mtimeMs).toBe(invalidMtimeBefore);
    expect(
      fs.readdirSync(path.dirname(invalidPath)).filter((f) => f.includes(".bak")),
    ).toHaveLength(0);
    expect(fixJson.harnessAudit.summary.configured_clean).toBe(2);
    expect(fixJson.harnessAudit.summary.invalid_config).toBe(1);
    expect(fixJson.harnessAudit.summary.configured_with_secret_leak).toBe(0);
    expect(fixJson.findings.some((f) => f.code === "HARNESS_MCP_INVALID_CONFIG")).toBe(true);

    // B. Opt-in `doctor --fix --allow-live-swarms` on a newly missing sibling profile
    const missingDir = path.join(userHome, ".claude-account4");
    fs.mkdirSync(missingDir, { recursive: true });
    const missingPath = path.join(missingDir, ".claude.json");

    const optInRes = await execCli(
      [
        "doctor",
        "--fix",
        "--allow-live-swarms",
        "--home",
        headraceHome,
        "--plist-dir",
        plistDir,
        "--json",
      ],
      deps,
    );
    expect(optInRes.code).toBe(0);
    const optInJson = JSON.parse(optInRes.out) as {
      fix: {
        errorCount: number;
        updatedCount: number;
        results: Array<{ displayPath: string; action: string }>;
      };
    };
    expect(optInJson.fix.errorCount).toBe(0);
    expect(optInJson.fix.updatedCount).toBe(1);
    expect(optInJson.fix.results).toHaveLength(1);
    expect(optInJson.fix.results[0]?.displayPath).toBe("~/.claude-account4/.claude.json");

    const account4Parsed = JSON.parse(fs.readFileSync(missingPath, "utf8")) as {
      mcpServers: { headrace: { args: string[] } };
    };
    expect(account4Parsed.mcpServers.headrace.args).toEqual(["mcp", "--allow-live-swarms"]);

    // Clean primary ~/.claude.json AND already-clean ~/.claude-account2 remain untouched!
    expect(fs.readFileSync(cleanPath, "utf8")).toBe(cleanBefore);
    expect(fs.statSync(cleanPath).mtimeMs).toBe(cleanMtimeBefore);
    expect(fs.readdirSync(userHome).filter((f) => f.includes(".bak"))).toHaveLength(0);
    expect(fs.readFileSync(leakPath, "utf8")).toBe(leakAfter);
    expect(fs.readFileSync(invalidPath, "utf8")).toBe(invalidBefore);

    // C. Core `applyHarnessSetup({ targetPaths: [] })` performs zero writes and returns empty results
    const emptyApply = applyHarnessSetup({
      homeDir: userHome,
      harnesses: ["claude"],
      targetPaths: [],
      dryRun: false,
      nowMs: NOW,
    });
    expect(emptyApply.results).toEqual([]);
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

  it("permits macOS /tmp direct parent for --out while still strictly refusing custom symlink parents and symlink targets", async () => {
    const headraceHome = makeTempDir("headrace-v16-bun-tmp-hr-");
    const userHome = makeTempDir("headrace-v16-bun-tmp-user-");
    const stagingDir = makeTempDir("headrace-v16-bun-tmp-stage-");
    fs.chmodSync(headraceHome, 0o700);

    const deps: CliRuntimeDeps = {
      nowMs: () => NOW,
      platform: process.platform,
      watchEnv: { HOME: userHome },
    };

    // Custom symlink parent inside tempDir is always refused on all platforms
    const realSub = path.join(stagingDir, "real-sub");
    fs.mkdirSync(realSub, { recursive: true });
    const customSymParent = path.join(stagingDir, "sym-sub");
    fs.symlinkSync(realSub, customSymParent);
    const customSymRes = await execCli(
      [
        "bundle",
        "--format",
        "md",
        "--out",
        path.join(customSymParent, "out.md"),
        "--home",
        headraceHome,
      ],
      deps,
    );
    expect(customSymRes.code).toBe(1);
    expect(customSymRes.err).toMatch(/symlink/i);

    if (process.platform === "darwin") {
      const suffix = `${process.pid}-${randomUUID()}`;
      const directTmpFile = `/tmp/headrace-test-bundle-${suffix}.md`;
      const tmpSymDir = `/tmp/headrace-test-symdir-${suffix}`;
      const tmpSymFile = `/tmp/headrace-test-symfile-${suffix}.md`;
      const realFileTarget = path.join(stagingDir, "real-target.md");
      fs.writeFileSync(realFileTarget, "UNMODIFIED", "utf8");

      try {
        // 1. Direct parent `/tmp` succeeds atomically with 0600 permissions
        const okRes = await execCli(
          ["bundle", "--format", "md", "--out", directTmpFile, "--home", headraceHome],
          deps,
        );
        expect(okRes.code).toBe(0);
        expect(fs.statSync(directTmpFile).mode & 0o777).toBe(0o600);
        expect(fs.readFileSync(directTmpFile, "utf8")).toContain("# Headrace Diagnostic Bundle");

        // 2. Non-OS symlink dir under `/tmp` is strictly refused
        fs.symlinkSync(realSub, tmpSymDir);
        const symDirRes = await execCli(
          [
            "bundle",
            "--format",
            "md",
            "--out",
            path.join(tmpSymDir, "bundle.md"),
            "--home",
            headraceHome,
          ],
          deps,
        );
        expect(symDirRes.code).toBe(1);
        expect(symDirRes.err).toMatch(/symlink/i);

        // 3. Symlinked file under `/tmp` is strictly refused
        fs.symlinkSync(realFileTarget, tmpSymFile);
        const symFileRes = await execCli(
          ["bundle", "--format", "md", "--out", tmpSymFile, "--home", headraceHome],
          deps,
        );
        expect(symFileRes.code).toBe(1);
        expect(symFileRes.err).toMatch(/symlink/i);
        expect(fs.readFileSync(realFileTarget, "utf8")).toBe("UNMODIFIED");
      } finally {
        fs.rmSync(directTmpFile, { force: true });
        fs.rmSync(tmpSymDir, { force: true });
        fs.rmSync(tmpSymFile, { force: true });
      }
    }
  });

  it("scrubs authToken, hr_*/hrgw_*/glpat-*/hex secrets, home paths/username, and 7-bit/8-bit ANSI (preserving newlines) in --gateway --format md and gateway errors", async () => {
    const headraceHome = makeTempDir("headrace-v16-bun-mdscrub-hr-");
    const userHome = makeTempDir("headrace-v16-bun-mdscrub-user-");
    const outDir = makeTempDir("headrace-v16-bun-mdscrub-out-");
    fs.chmodSync(headraceHome, 0o700);

    const customAuthToken = "custom-gw-bearer-secret-998877665544";
    const tokenFile = path.join(headraceHome, "vault", "gateway-auth.token");
    writeFileMkdir(tokenFile, `${customAuthToken}\n`, 0o600);

    const hrLeak = "hr_md_secret_1234567890abcdef";
    const hrgwLeak = "hrgw_md_secret_fedcba0987654321";
    const glpatLeak = ["glpat", "MdSecretToken123456"].join("-");
    const hex64Leak = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const osUser = os.userInfo().username;

    const hostileMarkdown = [
      "# Headrace Diagnostic Bundle (v1.6.0)",
      "",
      `| Token | ${customAuthToken} ${hrLeak} ${hrgwLeak} ${glpatLeak} ${hex64Leak} |`,
      `| Path | ${path.join(userHome, ".claude.json")} /Users/alice/secret/repo |`,
      "| ANSI | \x1b[31mRED_ALERT\x1b[0m \x1b]0;evil-osc\x07 \x9b32mC1_GREEN\x9b0m \x9d0;c1-osc\x9c |",
      ...(osUser && osUser.length >= 3 ? [`| Owner | owner=${osUser} |`] : []),
    ].join("\n");

    const mockMdFetch: typeof fetch = async () =>
      new Response(hostileMarkdown, {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });

    // 1. --gateway --format md to stdout
    const stdoutRes = await execCli(
      [
        "bundle",
        "--gateway",
        "http://127.0.0.1:17842",
        "--auth-token-file",
        tokenFile,
        "--format",
        "md",
        "--home",
        headraceHome,
      ],
      { fetch: mockMdFetch, watchEnv: { HOME: userHome } },
    );
    expect(stdoutRes.code).toBe(0);

    // 2. --gateway --format md to --out file
    const outFile = path.join(outDir, "scrubbed-gw.md");
    const fileRes = await execCli(
      [
        "bundle",
        "--gateway",
        "http://127.0.0.1:17842",
        "--auth-token-file",
        tokenFile,
        "--format",
        "md",
        "--out",
        outFile,
        "--home",
        headraceHome,
      ],
      { fetch: mockMdFetch, watchEnv: { HOME: userHome } },
    );
    expect(fileRes.code).toBe(0);
    expect(fs.statSync(outFile).mode & 0o777).toBe(0o600);
    const writtenMd = fs.readFileSync(outFile, "utf8");

    for (const output of [stdoutRes.out, writtenMd]) {
      // Preserves multiline Markdown structure
      expect(output).toContain("# Headrace Diagnostic Bundle");
      expect(output.split("\n").length).toBeGreaterThanOrEqual(5);
      expect(output).toContain("RED_ALERT");
      expect(output).toContain("C1_GREEN");

      // Strips all tokens, paths, username, and 7-bit/8-bit ANSI sequences
      expect(output).not.toContain(customAuthToken);
      expect(output).not.toContain(hrLeak);
      expect(output).not.toContain(hrgwLeak);
      expect(output).not.toContain(glpatLeak);
      expect(output).not.toContain(hex64Leak);
      expect(output).not.toContain(userHome);
      expect(output).not.toContain("/Users/alice");
      expect(output).not.toContain("\x1b");
      expect(output).not.toContain("\x9b");
      expect(output).not.toContain("\x9d");
      expect(output).not.toContain("\x07");
      expect(output).not.toContain("\x9c");
      if (
        osUser &&
        osUser.length >= 3 &&
        !["root", "user", "node"].includes(osUser.toLowerCase())
      ) {
        expect(output.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
    }

    // 3. Gateway error scrubber also scrubs hr_*, hrgw_*, and 64-hex tokens
    const errLeakFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ error: `Failed: ${hrLeak} ${hrgwLeak} ${hex64Leak} \x1b[31mboom\x1b[0m` }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    const errRes = await execCli(
      [
        "bundle",
        "--gateway",
        "http://127.0.0.1:17842",
        "--auth-token-file",
        tokenFile,
        "--format",
        "md",
        "--home",
        headraceHome,
      ],
      { fetch: errLeakFetch, watchEnv: { HOME: userHome } },
    );
    expect(errRes.code).toBe(1);
    expect(errRes.err).not.toContain(hrLeak);
    expect(errRes.err).not.toContain(hrgwLeak);
    expect(errRes.err).not.toContain(hex64Leak);
    expect(errRes.err).not.toContain("\x1b");
    expect(errRes.err).toContain("[REDACTED]");
  });
});
