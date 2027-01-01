import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_HARNESS_IDS,
  HarnessSetupValidationError,
  applyHarnessSetup,
  auditHarnesses,
  projectSafeHarnessAudit,
  resolveDefaultHeadraceBinPath,
  updateCodexConfigToml,
  validateSetupBinPath,
} from "../src/harnessSetup.js";

const NOW = Date.parse("2026-12-29T19:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v15-setup-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o644 });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headrace v1.5.0 Pillar 3 Core — Cross-Harness MCP Audit & Auto-Setup", () => {
  it("reports all 5 harnesses as uninstalled on an empty homeDir with modern Antigravity displayPath", () => {
    const home = makeTempHome();
    const report = auditHarnesses({ homeDir: home, nowMs: NOW });

    expect(report.schemaVersion).toBe(1);
    expect(report.auditedAt).toBe(new Date(NOW).toISOString());
    expect(report.entries.map((e) => e.harness)).toEqual([...ALL_HARNESS_IDS]);
    expect(report.summary).toEqual({
      configured_clean: 0,
      configured_with_secret_leak: 0,
      missing: 0,
      uninstalled: 5,
      invalid_config: 0,
    });

    const agy = report.entries.find((e) => e.harness === "antigravity");
    expect(agy?.installed).toBe(false);
    expect(agy?.status).toBe("uninstalled");
    expect(agy?.displayPath).toBe("~/.gemini/config/mcp_config.json");
  });

  it("resolves Antigravity modern ~/.gemini/config/mcp_config.json with fallback to legacy ~/.gemini/antigravity/mcp_config.json", () => {
    // 1. Legacy only -> falls back to ~/.gemini/antigravity/mcp_config.json
    const legacyHome = makeTempHome();
    const legacyFile = path.join(legacyHome, ".gemini", "antigravity", "mcp_config.json");
    writeFileMkdir(
      legacyFile,
      JSON.stringify({
        mcpServers: {
          headrace: { command: "headrace", args: ["mcp"] },
        },
      }),
    );

    const legacyReport = auditHarnesses({
      homeDir: legacyHome,
      harnesses: ["antigravity"],
      nowMs: NOW,
    });
    expect(legacyReport.entries).toHaveLength(1);
    expect(legacyReport.entries[0]?.displayPath).toBe("~/.gemini/antigravity/mcp_config.json");
    expect(legacyReport.entries[0]?.installed).toBe(true);
    expect(legacyReport.entries[0]?.status).toBe("configured_clean");

    // 2. Modern directory present (even without mcp_config.json yet) takes precedence over legacy
    const bothHome = makeTempHome();
    fs.mkdirSync(path.join(bothHome, ".gemini", "config"), { recursive: true });
    writeFileMkdir(
      path.join(bothHome, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({ mcpServers: { headrace: { command: "headrace", args: ["mcp"] } } }),
    );

    const bothReport = auditHarnesses({
      homeDir: bothHome,
      harnesses: ["antigravity"],
      nowMs: NOW,
    });
    expect(bothReport.entries[0]?.displayPath).toBe("~/.gemini/config/mcp_config.json");
    expect(bothReport.entries[0]?.installed).toBe(true);
    expect(bothReport.entries[0]?.status).toBe("missing");

    // Applying creates the modern mcp_config.json and leaves legacy untouched
    const applied = applyHarnessSetup({
      homeDir: bothHome,
      harnesses: ["antigravity"],
      binPath: "/usr/local/bin/headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(applied.results[0]?.action).toBe("updated");
    expect(applied.results[0]?.displayPath).toBe("~/.gemini/config/mcp_config.json");
    const modernWritten = JSON.parse(
      fs.readFileSync(path.join(bothHome, ".gemini", "config", "mcp_config.json"), "utf8"),
    ) as { mcpServers: { headrace: { command: string; args: string[] } } };
    expect(modernWritten.mcpServers.headrace).toEqual({
      command: "/usr/local/bin/headrace",
      args: ["mcp"],
    });
  });

  it("discovers Claude Code primary + .claude-account* profiles, skips symlinked profile dirs, and honors includeClaudeProfiles=false", () => {
    const home = makeTempHome();
    const outsideDir = makeTempHome("headrace-v15-outside-");

    writeFileMkdir(
      path.join(home, ".claude.json"),
      JSON.stringify({
        numStartups: 5,
        mcpServers: {
          sibling: { type: "stdio", command: "npx", args: ["-y", "sibling-mcp"] },
        },
      }),
    );
    writeFileMkdir(
      path.join(home, ".claude-account1", ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} },
        },
      }),
    );
    fs.mkdirSync(path.join(home, ".claude-account2"), { recursive: true });

    // Symlinked profile directory MUST be skipped!
    fs.symlinkSync(outsideDir, path.join(home, ".claude-account-evil"));

    const reportWithProfiles = auditHarnesses({
      homeDir: home,
      harnesses: ["claude"],
      includeClaudeProfiles: true,
      nowMs: NOW,
    });
    expect(reportWithProfiles.entries.map((e) => e.displayPath)).toEqual([
      "~/.claude.json",
      "~/.claude-account1/.claude.json",
      "~/.claude-account2/.claude.json",
    ]);
    expect(reportWithProfiles.entries.map((e) => e.status)).toEqual([
      "missing",
      "configured_clean",
      "missing",
    ]);
    expect(reportWithProfiles.entries[1]?.profileLabel).toBe("claude-account1");
    expect(reportWithProfiles.entries[2]?.profileLabel).toBe("claude-account2");

    const reportWithoutProfiles = auditHarnesses({
      homeDir: home,
      harnesses: ["claude"],
      includeClaudeProfiles: false,
      nowMs: NOW,
    });
    expect(reportWithoutProfiles.entries.map((e) => e.displayPath)).toEqual(["~/.claude.json"]);

    // Applying updates primary + account2 (leaves account1 unchanged, never touches symlinked outsideDir)
    const applyRes = applyHarnessSetup({
      homeDir: home,
      harnesses: ["claude"],
      binPath: "headrace",
      includeClaudeProfiles: true,
      dryRun: false,
      nowMs: NOW,
    });
    expect(applyRes.results.map((r) => [r.displayPath, r.action])).toEqual([
      ["~/.claude.json", "updated"],
      ["~/.claude-account1/.claude.json", "unchanged"],
      ["~/.claude-account2/.claude.json", "updated"],
    ]);
    expect(fs.existsSync(path.join(outsideDir, ".claude.json"))).toBe(false);

    // Verify Claude Code shape preserves sibling MCP servers & root fields
    const primary = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
      numStartups: number;
      mcpServers: Record<string, unknown>;
    };
    expect(primary.numStartups).toBe(5);
    expect(primary.mcpServers.sibling).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "sibling-mcp"],
    });
    expect(primary.mcpServers.headrace).toEqual({
      type: "stdio",
      command: "headrace",
      args: ["mcp"],
      env: {},
    });
  });

  it("detects every secret leak vector without ever emitting raw secret values in audit or error text", () => {
    const home = makeTempHome();
    const SECRET_ENV = "hr_live_env_secret_9876543210abcdef";
    const SECRET_HEADER = "Bearer sk-proj-headersecret1234567890abcdef";
    const SECRET_ARG = "tok_live_inlinearg_1234567890abcdef";
    const SECRET_URL = "pass_url_secret_777777";
    const SECRET_CODEX_ENV = "hr_codex_env_secret_abcdef1234567890";
    const SECRET_CODEX_HDR = "Bearer codex_hdr_secret_1234567890abcdef";
    const SECRET_SETTINGS = "sk-ant-settingsleak1234567890abcdef";

    // Antigravity: env secret key
    writeFileMkdir(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp"],
            env: { HEADRACE_GATEWAY_TOKEN: SECRET_ENV },
          },
        },
      }),
    );

    // Claude: inline --auth-token arg + read-only settings.json leak
    writeFileMkdir(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            type: "stdio",
            command: "headrace",
            args: ["mcp", "--auth-token", SECRET_ARG],
          },
        },
      }),
    );
    writeFileMkdir(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp"],
            env: { ANTHROPIC_API_KEY: SECRET_SETTINGS },
          },
        },
      }),
    );

    // Codex: [mcp_servers.headrace.env] + [mcp_servers.headrace.http_headers]
    writeFileMkdir(
      path.join(home, ".codex", "config.toml"),
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.env]",
        `HEADRACE_GATEWAY_TOKEN = "${SECRET_CODEX_ENV}"`,
        "",
        "[mcp_servers.headrace.http_headers]",
        `Authorization = "${SECRET_CODEX_HDR}"`,
        "",
      ].join("\n"),
    );

    // Cursor: headers secret
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            url: "http://127.0.0.1:7842/mcp",
            headers: { Authorization: SECRET_HEADER },
          },
        },
      }),
    );

    // Gemini CLI: URL userinfo & query secret
    writeFileMkdir(
      path.join(home, ".gemini", "settings.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            url: `https://alice:${SECRET_URL}@127.0.0.1:7842/mcp?api_key=query_secret_value_1234`,
          },
        },
      }),
    );

    const report = auditHarnesses({ homeDir: home, nowMs: NOW });
    expect(report.summary.configured_with_secret_leak).toBe(6);

    const byDisplay = new Map(report.entries.map((e) => [e.displayPath, e]));
    expect(byDisplay.get("~/.gemini/config/mcp_config.json")?.secretReasons).toContain(
      "env_secret_key",
    );
    expect(byDisplay.get("~/.claude.json")?.secretReasons).toContain("inline_token_arg");
    expect(byDisplay.get("~/.claude/settings.json")?.secretReasons).toContain("env_secret_key");
    expect(byDisplay.get("~/.codex/config.toml")?.secretReasons).toEqual(
      expect.arrayContaining([
        "env_secret_key",
        "headers_secret",
        "toml_env_subtable",
        "toml_http_headers_subtable",
      ]),
    );
    expect(byDisplay.get("~/.cursor/mcp.json")?.secretReasons).toContain("headers_secret");
    expect(byDisplay.get("~/.gemini/settings.json")?.secretReasons).toEqual(
      expect.arrayContaining(["url_userinfo_secret", "url_query_secret"]),
    );

    // CRITICAL: Assert ZERO raw secret values leak anywhere in raw OR safe projected reports!
    const serializedRaw = JSON.stringify(report);
    const serializedSafe = JSON.stringify(projectSafeHarnessAudit(report));
    for (const secret of [
      SECRET_ENV,
      SECRET_HEADER,
      SECRET_ARG,
      SECRET_URL,
      SECRET_CODEX_ENV,
      SECRET_CODEX_HDR,
      SECRET_SETTINGS,
      "query_secret_value_1234",
    ]) {
      expect(serializedRaw).not.toContain(secret);
      expect(serializedSafe).not.toContain(secret);
    }

    // Applying cleans all 5 writable configs and NEVER writes to ~/.claude/settings.json
    const settingsBefore = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
    const applied = applyHarnessSetup({
      homeDir: home,
      binPath: "/usr/local/bin/headrace",
      allowLiveSwarms: true,
      dryRun: false,
      nowMs: NOW,
    });
    expect(applied.results).toHaveLength(5);
    expect(
      applied.results.every((r) => r.action === "updated" && r.statusAfter === "configured_clean"),
    ).toBe(true);
    expect(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).toBe(
      settingsBefore,
    );

    // Does NOT false-positive on --auth-token-file (file path, not inline secret)
    const tokenFileHome = makeTempHome();
    writeFileMkdir(
      path.join(tokenFileHome, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp", "--auth-token-file", "/Users/alice/.headrace/vault/gateway-auth.token"],
          },
        },
      }),
    );
    const tokenFileAudit = auditHarnesses({
      homeDir: tokenFileHome,
      harnesses: ["cursor"],
      nowMs: NOW,
    });
    expect(tokenFileAudit.entries[0]?.status).toBe("configured_clean");
    expect(tokenFileAudit.entries[0]?.secretReasons).toEqual([]);
  });

  it("surgically updates Codex config.toml preserving comments, multiline strings, sibling tables, and default_tools_approval_mode byte-for-byte", () => {
    const originalToml = [
      "# Top-level Codex config",
      'model = "gpt-5.3-codex"',
      'approval_policy = "on-request"',
      "",
      "# Comment mentioning [mcp_servers.headrace] should stay intact",
      "[mcp_servers.filesystem]",
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]',
      "",
      "[prompts.review]",
      'template = """',
      "[mcp_servers.headrace]",
      'command = "fake-inside-multiline-string"',
      '"""',
      "",
      "[prompts.literal_note]",
      "raw = '''",
      "[mcp_servers.headrace.env]",
      "NOT_A_REAL_TABLE = 'keep-me'",
      "'''",
      "",
      "# Headrace MCP block",
      "[mcp_servers.headrace]",
      'command = "headrace"',
      "args = [",
      '  "mcp",',
      '  "--auth-token",',
      '  "tok_old_secret_1234567890",',
      "]",
      'default_tools_approval_mode = "approve"',
      "",
      "[mcp_servers.headrace.env]",
      'HEADRACE_GATEWAY_TOKEN = "tok_old_secret_1234567890"',
      "",
      "[mcp_servers.headrace.http_headers]",
      'Authorization = "Bearer tok_old_secret_1234567890"',
      "",
      "# User plugins must remain byte-for-byte identical",
      "[plugins.my_plugin]",
      "enabled = true",
      'endpoint = "https://plugins.example.com"',
      "",
      '[projects."/Users/dev/repo"]',
      'trust_level = "trusted"',
      "",
    ].join("\n");

    const updated = updateCodexConfigToml(originalToml, {
      binPath: "/opt/headrace/bin/headrace",
      args: ["mcp", "--allow-live-swarms", "--allow-admin"],
    });

    const expectedToml = [
      "# Top-level Codex config",
      'model = "gpt-5.3-codex"',
      'approval_policy = "on-request"',
      "",
      "# Comment mentioning [mcp_servers.headrace] should stay intact",
      "[mcp_servers.filesystem]",
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]',
      "",
      "[prompts.review]",
      'template = """',
      "[mcp_servers.headrace]",
      'command = "fake-inside-multiline-string"',
      '"""',
      "",
      "[prompts.literal_note]",
      "raw = '''",
      "[mcp_servers.headrace.env]",
      "NOT_A_REAL_TABLE = 'keep-me'",
      "'''",
      "",
      "# Headrace MCP block",
      "[mcp_servers.headrace]",
      'command = "/opt/headrace/bin/headrace"',
      'args = ["mcp", "--allow-live-swarms", "--allow-admin"]',
      'default_tools_approval_mode = "approve"',
      "",
      "# User plugins must remain byte-for-byte identical",
      "[plugins.my_plugin]",
      "enabled = true",
      'endpoint = "https://plugins.example.com"',
      "",
      '[projects."/Users/dev/repo"]',
      'trust_level = "trusted"',
      "",
    ].join("\n");

    expect(updated).toBe(expectedToml);
    expect(updated).not.toContain("tok_old_secret_1234567890");
    expect(updated).not.toContain("HEADRACE_GATEWAY_TOKEN");
    expect(updated).not.toContain("[mcp_servers.headrace.http_headers]");

    // Escapes backslash and quotes in binPath and rejects CR/LF/NUL
    const escaped = updateCodexConfigToml("", {
      binPath: 'C:\\Program Files\\Headrace\\"bin"\\headrace.exe',
      args: ["mcp"],
    });
    expect(escaped).toContain(
      'command = "C:\\\\Program Files\\\\Headrace\\\\\\"bin\\"\\\\headrace.exe"',
    );

    expect(() => validateSetupBinPath("")).toThrow(HarnessSetupValidationError);
    expect(() => validateSetupBinPath("headrace\n[evil]")).toThrow(HarnessSetupValidationError);
    expect(() => validateSetupBinPath("headrace\r")).toThrow(HarnessSetupValidationError);
    expect(() => validateSetupBinPath("headrace\0")).toThrow(HarnessSetupValidationError);
  });

  it("refuses symlinks (target & ancestor), corrupt JSON/TOML, non-regular files, and oversized configs", () => {
    const home = makeTempHome();
    const externalDir = makeTempHome("headrace-v15-ext-");
    const externalTarget = path.join(externalDir, "secret-target.json");
    fs.writeFileSync(externalTarget, '{"untouched": true}\n', "utf8");

    // 1. Antigravity: symlinked ancestor dir ~/.gemini/config -> externalDir
    fs.mkdirSync(path.join(home, ".gemini"), { recursive: true });
    fs.symlinkSync(externalDir, path.join(home, ".gemini", "config"));

    // 2. Claude: symlinked config file ~/.claude.json -> externalTarget
    fs.symlinkSync(externalTarget, path.join(home, ".claude.json"));

    // 3. Codex: corrupt TOML
    writeFileMkdir(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.headrace\nbroken = "unterminated\n',
    );

    // 4. Cursor: corrupt JSON containing a secret MUST NOT echo the secret in error text
    const CORRUPT_JSON_SECRET = "hr_corrupt_json_secret_9876543210";
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      `{"mcpServers": ${CORRUPT_JSON_SECRET}}`,
    );

    // 5. Gemini CLI: non-regular file (directory at settings.json)
    fs.mkdirSync(path.join(home, ".gemini", "settings.json"), { recursive: true });

    const audit = auditHarnesses({ homeDir: home, nowMs: NOW });
    expect(audit.summary.invalid_config).toBe(5);
    expect(JSON.stringify(audit)).not.toContain(CORRUPT_JSON_SECRET);
    expect(JSON.stringify(projectSafeHarnessAudit(audit))).not.toContain(CORRUPT_JSON_SECRET);
    for (const entry of audit.entries) {
      expect(entry.status).toBe("invalid_config");
      expect(entry.error).toBeTruthy();
    }

    const applied = applyHarnessSetup({ homeDir: home, dryRun: false, nowMs: NOW });
    expect(applied.results).toHaveLength(5);
    for (const r of applied.results) {
      expect(r.action).toBe("error");
      expect(r.statusAfter).toBe("invalid_config");
    }

    // External symlink target MUST remain completely untouched!
    expect(fs.readFileSync(externalTarget, "utf8")).toBe('{"untouched": true}\n');

    // Oversized > 8 MiB config rejected
    const bigHome = makeTempHome();
    const bigFile = path.join(bigHome, ".cursor", "mcp.json");
    writeFileMkdir(bigFile, `{"pad":"${"x".repeat(8 * 1024 * 1024 + 100)}"}`);
    const bigAudit = auditHarnesses({ homeDir: bigHome, harnesses: ["cursor"], nowMs: NOW });
    expect(bigAudit.entries[0]?.status).toBe("invalid_config");
    expect(bigAudit.entries[0]?.error).toContain("byte safety limit");
  });

  it("writes 0600 backups and 0600 atomic configs, preserves sibling MCP servers, and is idempotent on second run", () => {
    const home = makeTempHome();
    writeFileMkdir(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { sibling: { command: "other", args: [] } } }),
    );
    writeFileMkdir(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { sibling: { type: "stdio", command: "other", args: [] } } }),
    );
    writeFileMkdir(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.sibling]\ncommand = "other"\nargs = []\n',
    );
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { sibling: { command: "other", args: [] } } }),
    );
    writeFileMkdir(
      path.join(home, ".gemini", "settings.json"),
      JSON.stringify({ theme: "dark", mcpServers: { sibling: { command: "other", args: [] } } }),
    );

    // Dry-run default makes zero modifications and zero backups
    const dryRes = applyHarnessSetup({ homeDir: home, nowMs: NOW });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.results.every((r) => r.action === "would_update")).toBe(true);
    expect(dryRes.results.every((r) => r.backupPath === undefined)).toBe(true);

    // First real apply
    const first = applyHarnessSetup({
      homeDir: home,
      binPath: "/usr/local/bin/headrace",
      allowLiveSwarms: true,
      dryRun: false,
      nowMs: NOW,
    });
    expect(first.dryRun).toBe(false);
    expect(first.results).toHaveLength(5);

    const backupPaths: string[] = [];
    for (const r of first.results) {
      expect(r.action).toBe("updated");
      expect(r.statusBefore).toBe("missing");
      expect(r.statusAfter).toBe("configured_clean");
      expect(r.backupPath).toBeTruthy();
      if (r.backupPath) {
        backupPaths.push(r.backupPath);
        expect(fs.existsSync(r.backupPath)).toBe(true);
        expect(fs.statSync(r.backupPath).mode & 0o777).toBe(0o600);
      }
    }

    // Check 0600 permissions on all written configs and zero leftover .tmp files
    for (const rel of [
      ".gemini/config/mcp_config.json",
      ".claude.json",
      ".codex/config.toml",
      ".cursor/mcp.json",
      ".gemini/settings.json",
    ]) {
      const full = path.join(home, rel);
      expect(fs.statSync(full).mode & 0o777).toBe(0o600);
      const siblings = fs.readdirSync(path.dirname(full));
      expect(siblings.filter((f) => f.includes(".tmp."))).toEqual([]);
    }

    // Gemini CLI preserved `theme` and `sibling`
    const geminiJson = JSON.parse(
      fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8"),
    ) as { theme: string; mcpServers: Record<string, unknown> };
    expect(geminiJson.theme).toBe("dark");
    expect(geminiJson.mcpServers.sibling).toEqual({ command: "other", args: [] });
    expect(geminiJson.mcpServers.headrace).toEqual({
      command: "/usr/local/bin/headrace",
      args: ["mcp", "--allow-live-swarms"],
    });

    // Second apply with identical options -> idempotent ("unchanged"), ZERO new backups
    const second = applyHarnessSetup({
      homeDir: home,
      binPath: "/usr/local/bin/headrace",
      allowLiveSwarms: true,
      dryRun: false,
      nowMs: NOW + 10_000,
    });
    expect(second.results).toHaveLength(5);
    for (const r of second.results) {
      expect(r.action).toBe("unchanged");
      expect(r.backupPath).toBeUndefined();
      expect(r.statusBefore).toBe("configured_clean");
      expect(r.statusAfter).toBe("configured_clean");
    }

    // Confirm exact backup count didn't grow
    const allBackupsAfterSecond = [
      path.join(home, ".gemini", "config"),
      home,
      path.join(home, ".codex"),
      path.join(home, ".cursor"),
      path.join(home, ".gemini"),
    ].flatMap((dir) => fs.readdirSync(dir).filter((f) => f.includes(".bak.")));
    expect(allBackupsAfterSecond).toHaveLength(backupPaths.length);
  });

  it("projects safe zero-PII audit stripping absolutePath, command, OS username, host paths, emails, and secrets", () => {
    const home = makeTempHome("headrace-v15-pii-");
    const secret = "sk-proj-leakedvalue1234567890abcdef";
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: path.join(home, ".local", "bin", "headrace"),
            args: [
              "mcp",
              "--home",
              `${home}/.headrace`,
              "--auth-token",
              secret,
              "alice@corp.example",
            ],
          },
        },
      }),
    );

    // Also test resolveDefaultHeadraceBinPath
    expect(resolveDefaultHeadraceBinPath(home)).toBe("headrace");
    writeFileMkdir(path.join(home, ".local", "bin", "headrace"), "#!/bin/sh\n");
    expect(resolveDefaultHeadraceBinPath(home)).toBe(path.join(home, ".local", "bin", "headrace"));

    const raw = auditHarnesses({ homeDir: home, harnesses: ["cursor"], nowMs: NOW });
    // Inject an error containing host path & email to verify projection scrubbing too
    raw.entries[0] = {
      ...(raw.entries[0] as NonNullable<(typeof raw.entries)[number]>),
      error: `Failed reading ${home}/.cursor/mcp.json for bob@corp.example with ${secret}`,
    };

    const safe = projectSafeHarnessAudit(raw);
    expect(safe.entries).toHaveLength(1);
    const entry = safe.entries[0] as Record<string, unknown>;
    expect("absolutePath" in entry).toBe(false);
    expect("command" in entry).toBe(false);
    expect(entry.binaryConfigured).toBe(true);
    expect(entry.displayPath).toBe("~/.cursor/mcp.json");

    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain(home);
    expect(serialized).not.toContain(os.homedir());
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("alice@corp.example");
    expect(serialized).not.toContain("bob@corp.example");
  });

  it("detects and redacts =-delimited secrets, space-separated secret flags, URL query/userinfo secrets, hr_/hrgw_ tokens, and 32/64-hex tokens without leaking any raw value", () => {
    const home = makeTempHome("headrace-v15-argsecrets-");
    const HEX_64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const HEX_32_A = "deadbeefcafebabe0123456789abcdef";
    const HEX_32_B = "fedcba9876543210abcdef0123456789";
    const HR_TOK = "hr_live_secret9876543210";
    const HRGW_TOK = "hrgw_gateway_12345678";
    const URL_PASS = "supersecretpass9876";

    // Cursor: multi-vector args with KEY=VAL, --flag=VAL, URL query secret, space-separated secret flags & -H
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              `HEADRACE_ADMIN_TOKEN=${HEX_64}`,
              `--gateway-token=${HR_TOK}`,
              `--api_key=${HEX_32_A}`,
              `https://gw.example.com/mcp?token=${HEX_32_B}&mode=sse`,
              "--custom-secret",
              HRGW_TOK,
              "-H",
              "Authorization: Bearer short_secret_val",
              `https://alice:${URL_PASS}@gw.example.com/sse?mode=sse`,
              `--endpoint=https://gw.example.com/mcp?token=${HEX_32_B}&mode=sse`,
            ],
          },
        },
      }),
    );

    // Antigravity: ONLY a multi-param secret URL arg (no other leaks) -> must STILL flag url_query_secret!
    writeFileMkdir(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp", `https://gw.example.com/mcp?token=${HEX_32_B}&mode=sse`],
          },
        },
      }),
    );

    // Gemini CLI: benign non-secret URL arg -> must NOT false-positive
    writeFileMkdir(
      path.join(home, ".gemini", "settings.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp", "https://gw.example.com/mcp?mode=sse"],
          },
        },
      }),
    );

    const raw = auditHarnesses({
      homeDir: home,
      harnesses: ["cursor", "antigravity", "gemini"],
      nowMs: NOW,
    });

    const cursorEntry = raw.entries.find((e) => e.harness === "cursor");
    expect(cursorEntry?.status).toBe("configured_with_secret_leak");
    expect(cursorEntry?.secretReasons).toEqual(
      expect.arrayContaining([
        "inline_token_arg",
        "inline_header_arg",
        "url_query_secret",
        "url_userinfo_secret",
      ]),
    );
    expect(cursorEntry?.args).toEqual([
      "HEADRACE_ADMIN_TOKEN=[REDACTED]",
      "--gateway-token=[REDACTED]",
      "--api_key=[REDACTED]",
      "https://gw.example.com/mcp?token=[REDACTED]&mode=sse",
      "--custom-secret",
      "[REDACTED]",
      "-H",
      "[REDACTED]",
      "https://[REDACTED]@gw.example.com/sse?mode=sse",
      "--endpoint=[REDACTED]",
    ]);

    const agyEntry = raw.entries.find((e) => e.harness === "antigravity");
    expect(agyEntry?.status).toBe("configured_with_secret_leak");
    expect(agyEntry?.secretReasons).toEqual(["url_query_secret"]);
    expect(agyEntry?.args).toEqual(["mcp", "https://gw.example.com/mcp?token=[REDACTED]&mode=sse"]);

    const geminiEntry = raw.entries.find((e) => e.harness === "gemini");
    expect(geminiEntry?.status).toBe("configured_clean");
    expect(geminiEntry?.secretReasons).toEqual([]);

    // Inject unprefixed 64-hex & hr_/hrgw_ tokens into error field to verify scrubTextForSafeProjection
    if (cursorEntry) {
      cursorEntry.error = `Auth failed for ${HEX_64} and ${HR_TOK} and ${HRGW_TOK}`;
    }

    const safe = projectSafeHarnessAudit(raw);
    const serializedRaw = JSON.stringify({
      ...raw,
      entries: raw.entries.map((e) => ({ ...e, error: undefined })),
    });
    const serializedSafe = JSON.stringify(safe);

    for (const secret of [
      HEX_64,
      HEX_32_A,
      HEX_32_B,
      HR_TOK,
      HRGW_TOK,
      URL_PASS,
      "short_secret_val",
    ]) {
      expect(serializedRaw).not.toContain(secret);
      expect(serializedSafe).not.toContain(secret);
    }
  });

  it("audits and cleanly replaces Codex top-level & [mcp_servers] inline tables preserving default_tools_approval_mode with zero duplicate keys", () => {
    const SECRET = "hr_secret_1234567890";

    // 1. Top-level inline table: `mcp_servers.headrace = { ... }`
    const topHome = makeTempHome("headrace-v15-codex-inline-");
    const topCodexPath = path.join(topHome, ".codex", "config.toml");
    writeFileMkdir(
      topCodexPath,
      [
        "# Keep top comment",
        'model = "gpt-5.3-codex"',
        `mcp_servers.headrace = { command = "headrace", args = ["mcp", "--auth-token", "${SECRET}"], default_tools_approval_mode = "approve" }`,
        "",
        "[plugins.keep_me]",
        "enabled = true",
        "",
      ].join("\n"),
    );

    const beforeTop = auditHarnesses({ homeDir: topHome, harnesses: ["codex"], nowMs: NOW });
    expect(beforeTop.entries[0]?.status).toBe("configured_with_secret_leak");
    expect(beforeTop.entries[0]?.secretReasons).toContain("inline_token_arg");
    expect(JSON.stringify(beforeTop)).not.toContain(SECRET);
    expect(JSON.stringify(projectSafeHarnessAudit(beforeTop))).not.toContain(SECRET);

    const applyTop = applyHarnessSetup({
      homeDir: topHome,
      harnesses: ["codex"],
      binPath: "/usr/local/bin/headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(applyTop.results[0]?.action).toBe("updated");
    expect(applyTop.results[0]?.statusBefore).toBe("configured_with_secret_leak");
    expect(applyTop.results[0]?.statusAfter).toBe("configured_clean");

    const topDisk = fs.readFileSync(topCodexPath, "utf8");
    expect(topDisk).not.toContain(SECRET);
    expect(topDisk).not.toContain("mcp_servers.headrace =");
    expect(topDisk).toContain("# Keep top comment");
    expect(topDisk).toContain("[plugins.keep_me]");
    expect(topDisk).toContain("[mcp_servers.headrace]");
    expect(topDisk).toContain('command = "/usr/local/bin/headrace"');
    expect(topDisk).toContain('args = ["mcp"]');
    expect(topDisk).toContain('default_tools_approval_mode = "approve"');
    expect(topDisk.match(/\[mcp_servers\.headrace\]/g)).toHaveLength(1);

    // Re-audit is clean and second apply is idempotent
    const afterTop = auditHarnesses({ homeDir: topHome, harnesses: ["codex"], nowMs: NOW });
    expect(afterTop.entries[0]?.status).toBe("configured_clean");
    const secondTop = applyHarnessSetup({
      homeDir: topHome,
      harnesses: ["codex"],
      binPath: "/usr/local/bin/headrace",
      dryRun: false,
      nowMs: NOW + 1_000,
    });
    expect(secondTop.results[0]?.action).toBe("unchanged");

    // 2. Inline table under `[mcp_servers]` also preserves default_tools_approval_mode
    const nestedToml = [
      "[mcp_servers]",
      `headrace = { command = "headrace", args = ["mcp", "--auth-token", "${SECRET}"], default_tools_approval_mode = "approve" }`,
      'other = { command = "other", args = [] }',
      "",
    ].join("\n");
    const updatedNested = updateCodexConfigToml(nestedToml, {
      binPath: "headrace",
      args: ["mcp"],
    });
    expect(updatedNested).not.toContain(SECRET);
    expect(updatedNested).not.toContain("headrace = {");
    expect(updatedNested).toContain('other = { command = "other", args = [] }');
    expect(updatedNested).toContain("[mcp_servers.headrace]");
    expect(updatedNested).toContain('default_tools_approval_mode = "approve"');

    // 3. TOML 1.0 line-ending backslash inside multiline basic string in [mcp_servers.headrace]
    const mlHome = makeTempHome("headrace-v15-codex-ml-");
    writeFileMkdir(
      path.join(mlHome, ".codex", "config.toml"),
      ["[mcp_servers.headrace]", 'command = """', "head\\", '  race"""', 'args = ["mcp"]', ""].join(
        "\n",
      ),
    );
    const mlAudit = auditHarnesses({ homeDir: mlHome, harnesses: ["codex"], nowMs: NOW });
    expect(mlAudit.entries[0]?.status).toBe("configured_clean");
    expect(mlAudit.entries[0]?.command).toBe("headrace");
  });

  it("strips non-env/http_headers secret subtables such as [mcp_servers.headrace.auth] during Codex remediation", () => {
    const home = makeTempHome("headrace-v15-codex-authsub-");
    const codexPath = path.join(home, ".codex", "config.toml");
    const SECRET = "hr_secret_1234567890";

    writeFileMkdir(
      codexPath,
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.auth]",
        `token = "${SECRET}"`,
        "",
        "[mcp_servers.headrace.credentials]",
        'endpoint = "https://alice:nestedpass99@gw.example.com/mcp"',
        "",
        "# Keep sibling plugin",
        "[plugins.sibling]",
        "enabled = true",
        "",
      ].join("\n"),
    );

    const before = auditHarnesses({ homeDir: home, harnesses: ["codex"], nowMs: NOW });
    expect(before.entries[0]?.status).toBe("configured_with_secret_leak");
    expect(before.entries[0]?.secretReasons).toEqual(
      expect.arrayContaining(["env_secret_key", "url_userinfo_secret"]),
    );

    const applied = applyHarnessSetup({
      homeDir: home,
      harnesses: ["codex"],
      binPath: "headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(applied.results[0]?.action).toBe("updated");
    expect(applied.results[0]?.statusBefore).toBe("configured_with_secret_leak");
    expect(applied.results[0]?.statusAfter).toBe("configured_clean");

    const disk = fs.readFileSync(codexPath, "utf8");
    expect(disk).not.toContain("[mcp_servers.headrace.auth]");
    expect(disk).not.toContain("[mcp_servers.headrace.credentials]");
    expect(disk).not.toContain(SECRET);
    expect(disk).not.toContain("nestedpass99");
    expect(disk).toContain("# Keep sibling plugin");
    expect(disk).toContain("[plugins.sibling]");

    const after = auditHarnesses({ homeDir: home, harnesses: ["codex"], nowMs: NOW });
    expect(after.entries[0]?.status).toBe("configured_clean");
    expect(after.entries[0]?.secretReasons).toEqual([]);
  });

  it("scrubs opaque IDs, secrets, and host OS username from both profileLabel and displayPath in projectSafeHarnessAudit", () => {
    const home = makeTempHome("headrace-v15-profile-scrub-");
    const osUser = os.userInfo().username;
    const profileSuffixA = `acct_987654321-${osUser}`;
    const profileSuffixB = `${osUser}-acct_987654321`;

    writeFileMkdir(
      path.join(home, `.claude-account-${profileSuffixA}`, ".claude.json"),
      JSON.stringify({
        mcpServers: { headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} } },
      }),
    );
    writeFileMkdir(
      path.join(home, `.claude-account-${profileSuffixB}`, ".claude.json"),
      JSON.stringify({
        mcpServers: { headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} } },
      }),
    );
    writeFileMkdir(
      path.join(home, ".claude-account1", ".claude.json"),
      JSON.stringify({
        mcpServers: { headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} } },
      }),
    );

    const raw = auditHarnesses({ homeDir: home, harnesses: ["claude"], nowMs: NOW });
    const safe = projectSafeHarnessAudit(raw);

    const safeProfiles = safe.entries.filter((e) => e.profileLabel !== undefined);
    expect(safeProfiles).toHaveLength(3);

    // Benign numeric suffix preserved
    const numericProfile = safeProfiles.find((e) => e.profileLabel === "claude-account1");
    expect(numericProfile?.displayPath).toBe("~/.claude-account1/.claude.json");

    // Sensitive profileLabels & displayPaths stripped of acct_987654321 AND osUser
    for (const entry of safeProfiles) {
      expect(entry.profileLabel).not.toContain("acct_987654321");
      expect(entry.displayPath).not.toContain("acct_987654321");
      if (osUser && osUser.length >= 3) {
        expect(entry.profileLabel?.toLowerCase()).not.toContain(osUser.toLowerCase());
        expect(entry.displayPath.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
    }

    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain("acct_987654321");
    if (osUser && osUser.length >= 3) {
      expect(serialized.toLowerCase()).not.toContain(osUser.toLowerCase());
    }
  });

  it("does not desync sanitizeArgsForOutput on boolean flags matching SECRET_KEY_REGEX and always redacts standalone header args", () => {
    const home = makeTempHome("headrace-v15-boolflag-");
    const PASS = "my-super-secret-pass";
    const BASIC_CRED = "dXNlcjpwYXNz";
    const BASIC_PAD_CRED = "YWRtaW46c2VjcmV0==";
    const API_KEY_VAL = "standalone-api-key-val";

    // Cursor: exact Wave 31C repro 1 (--require-auth --token my-super-secret-pass)
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              "--require-auth",
              "--token",
              PASS,
              "--enable-auth",
              "--no-auth",
              "--allow-live-swarms",
            ],
          },
        },
      }),
    );

    // Antigravity: exact Wave 31C repro 2 (--require-auth -H "Authorization: Basic dXNlcjpwYXNz")
    writeFileMkdir(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["--require-auth", "-H", `Authorization: Basic ${BASIC_CRED}`],
          },
        },
      }),
    );

    // Gemini CLI: standalone header args without -H (including base64 '==' padding & Cookie 'k=v')
    writeFileMkdir(
      path.join(home, ".gemini", "settings.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              "mcp",
              `Authorization: Basic ${BASIC_CRED}`,
              `Authorization: Basic ${BASIC_PAD_CRED}`,
              `X-Api-Key: ${API_KEY_VAL}`,
              "Cookie: session=cookie_secret_999",
            ],
          },
        },
      }),
    );

    const raw = auditHarnesses({
      homeDir: home,
      harnesses: ["cursor", "antigravity", "gemini"],
      nowMs: NOW,
    });
    const safe = projectSafeHarnessAudit(raw);

    const cursorRaw = raw.entries.find((e) => e.harness === "cursor");
    expect(cursorRaw?.status).toBe("configured_with_secret_leak");
    expect(cursorRaw?.secretReasons).toContain("inline_token_arg");
    expect(cursorRaw?.args).toEqual([
      "--require-auth",
      "--token",
      "[REDACTED]",
      "--enable-auth",
      "--no-auth",
      "--allow-live-swarms",
    ]);

    const agyRaw = raw.entries.find((e) => e.harness === "antigravity");
    expect(agyRaw?.status).toBe("configured_with_secret_leak");
    expect(agyRaw?.secretReasons).toContain("inline_header_arg");
    expect(agyRaw?.args).toEqual(["--require-auth", "-H", "[REDACTED]"]);

    const geminiRaw = raw.entries.find((e) => e.harness === "gemini");
    expect(geminiRaw?.status).toBe("configured_with_secret_leak");
    expect(geminiRaw?.secretReasons).toContain("inline_header_arg");
    expect(geminiRaw?.args).toEqual([
      "mcp",
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
      "[REDACTED]",
    ]);

    // Verify safe projection preserves exact sanitized args and leaks ZERO secrets
    const cursorSafe = safe.entries.find((e) => e.harness === "cursor");
    expect(cursorSafe?.args).toEqual(cursorRaw?.args);
    const agySafe = safe.entries.find((e) => e.harness === "antigravity");
    expect(agySafe?.args).toEqual(["--require-auth", "-H", "[REDACTED]"]);

    const serializedRaw = JSON.stringify(raw);
    const serializedSafe = JSON.stringify(safe);
    for (const secret of [PASS, BASIC_CRED, BASIC_PAD_CRED, API_KEY_VAL, "cookie_secret_999"]) {
      expect(serializedRaw).not.toContain(secret);
      expect(serializedSafe).not.toContain(secret);
    }
  });

  it("safely inspects nested null-prototype TOML inline tables and JSON nested env/headers without throwing TypeError", () => {
    const SECRET = "hr_1234567890";

    // 1. Benign Codex subtable with inline table -> configured_clean, NO exception!
    const benignHome = makeTempHome("headrace-v15-toml-benign-inline-");
    writeFileMkdir(
      path.join(benignHome, ".codex", "config.toml"),
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.options]",
        "timeouts = { connect = 5 }",
        "",
      ].join("\n"),
    );
    const benignAudit = auditHarnesses({ homeDir: benignHome, harnesses: ["codex"], nowMs: NOW });
    expect(benignAudit.entries[0]?.status).toBe("configured_clean");
    expect(benignAudit.entries[0]?.secretReasons).toEqual([]);
    expect(benignAudit.entries[0]?.error).toBeUndefined();

    // 2. Leaking [mcp_servers.headrace.auth] inline table -> detected & stripped on --apply
    const authSubHome = makeTempHome("headrace-v15-toml-auth-inline-");
    const authSubPath = path.join(authSubHome, ".codex", "config.toml");
    writeFileMkdir(
      authSubPath,
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.auth]",
        `oauth = { token = "${SECRET}" }`,
        "",
        "[mcp_servers.headrace.options]",
        "timeouts = { connect = 5 }",
        "",
      ].join("\n"),
    );
    const authSubBefore = auditHarnesses({
      homeDir: authSubHome,
      harnesses: ["codex"],
      nowMs: NOW,
    });
    expect(authSubBefore.entries[0]?.status).toBe("configured_with_secret_leak");
    expect(authSubBefore.entries[0]?.secretReasons).toContain("env_secret_key");
    expect(JSON.stringify(authSubBefore)).not.toContain(SECRET);

    const authSubApplied = applyHarnessSetup({
      homeDir: authSubHome,
      harnesses: ["codex"],
      binPath: "headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(authSubApplied.results[0]?.action).toBe("updated");
    expect(authSubApplied.results[0]?.statusBefore).toBe("configured_with_secret_leak");
    expect(authSubApplied.results[0]?.statusAfter).toBe("configured_clean");
    const authSubDisk = fs.readFileSync(authSubPath, "utf8");
    expect(authSubDisk).not.toContain("[mcp_servers.headrace.auth]");
    expect(authSubDisk).not.toContain(SECRET);
    expect(authSubDisk).toContain("[mcp_servers.headrace.options]");
    expect(authSubDisk).toContain("timeouts = { connect = 5 }");

    // 3. Leaking nested inline table in [mcp_servers.headrace] env = { nested = { token = ... } }
    const envInlineHome = makeTempHome("headrace-v15-toml-env-inline-");
    const envInlinePath = path.join(envInlineHome, ".codex", "config.toml");
    writeFileMkdir(
      envInlinePath,
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        `env = { nested = { token = "${SECRET}" } }`,
        "",
      ].join("\n"),
    );
    const envInlineBefore = auditHarnesses({
      homeDir: envInlineHome,
      harnesses: ["codex"],
      nowMs: NOW,
    });
    expect(envInlineBefore.entries[0]?.status).toBe("configured_with_secret_leak");
    expect(envInlineBefore.entries[0]?.secretReasons).toContain("env_secret_key");
    expect(JSON.stringify(envInlineBefore)).not.toContain(SECRET);

    const envInlineApplied = applyHarnessSetup({
      homeDir: envInlineHome,
      harnesses: ["codex"],
      binPath: "headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(envInlineApplied.results[0]?.action).toBe("updated");
    expect(envInlineApplied.results[0]?.statusAfter).toBe("configured_clean");
    expect(fs.readFileSync(envInlinePath, "utf8")).not.toContain(SECRET);

    // 4. Codex [mcp_servers.headrace.http_headers] with inline table does NOT throw TypeError
    const hdrInlineHome = makeTempHome("headrace-v15-toml-hdr-inline-");
    writeFileMkdir(
      path.join(hdrInlineHome, ".codex", "config.toml"),
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.http_headers]",
        `nested = { Authorization = "Bearer ${SECRET}" }`,
        "",
      ].join("\n"),
    );
    const hdrInlineBefore = auditHarnesses({
      homeDir: hdrInlineHome,
      harnesses: ["codex"],
      nowMs: NOW,
    });
    expect(hdrInlineBefore.entries[0]?.status).toBe("configured_with_secret_leak");
    expect(hdrInlineBefore.entries[0]?.secretReasons).toEqual(
      expect.arrayContaining(["headers_secret", "toml_http_headers_subtable"]),
    );

    // 5. JSON nested objects/arrays inside env & headers are recursively inspected (not "[object Object]")
    const jsonNestedHome = makeTempHome("headrace-v15-json-nested-");
    writeFileMkdir(
      path.join(jsonNestedHome, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp"],
            env: { nested: { items: [{ token: SECRET }] } },
          },
        },
      }),
    );
    writeFileMkdir(
      path.join(jsonNestedHome, ".gemini", "settings.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp"],
            headers: { nested: { "X-Api-Key": ["nested-short-header-secret"] } },
          },
        },
      }),
    );
    writeFileMkdir(
      path.join(jsonNestedHome, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: ["mcp"],
            env: { nested: { timeouts: { connect: 5 }, flags: [true, 2] } },
          },
        },
      }),
    );

    const jsonAudit = auditHarnesses({
      homeDir: jsonNestedHome,
      harnesses: ["cursor", "gemini", "antigravity"],
      nowMs: NOW,
    });
    expect(jsonAudit.entries.find((e) => e.harness === "cursor")?.status).toBe(
      "configured_with_secret_leak",
    );
    expect(jsonAudit.entries.find((e) => e.harness === "cursor")?.secretReasons).toContain(
      "env_secret_key",
    );
    expect(jsonAudit.entries.find((e) => e.harness === "gemini")?.status).toBe(
      "configured_with_secret_leak",
    );
    expect(jsonAudit.entries.find((e) => e.harness === "gemini")?.secretReasons).toContain(
      "headers_secret",
    );
    expect(jsonAudit.entries.find((e) => e.harness === "antigravity")?.status).toBe(
      "configured_clean",
    );
  });

  it("scrubs underscore-delimited .claude-account_* suffixes (acct_*, UUID, hr_*, sk-*, OS username) in both profileLabel and displayPath", () => {
    const home = makeTempHome("headrace-v15-underscore-profile-");
    const osUser = os.userInfo().username;
    const UUID = "550e8400-e29b-41d4-a716-446655440000";
    const HR_TOK = "hr_secret12345678";
    const SK_TOK = "sk-proj-secret1234567890abcdef";
    const ACCT_ID = "acct_12345678";

    const sensitiveDirs = [
      `.claude-account_${ACCT_ID}`,
      `.claude-account_${UUID}`,
      `.claude-account_${HR_TOK}`,
      `.claude-account_${SK_TOK}`,
      `.claude-account-work_${ACCT_ID}`,
      ...(osUser && osUser.length >= 3 ? [`.claude-account_${osUser}`] : []),
    ];

    for (const dirName of sensitiveDirs) {
      writeFileMkdir(
        path.join(home, dirName, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} },
          },
        }),
      );
    }

    const raw = auditHarnesses({ homeDir: home, harnesses: ["claude"], nowMs: NOW });
    const safe = projectSafeHarnessAudit(raw);
    const safeProfiles = safe.entries.filter((e) => e.profileLabel !== undefined);
    expect(safeProfiles).toHaveLength(sensitiveDirs.length);

    for (const entry of safeProfiles) {
      for (const forbidden of [ACCT_ID, UUID, HR_TOK, SK_TOK]) {
        expect(entry.profileLabel).not.toContain(forbidden);
        expect(entry.displayPath).not.toContain(forbidden);
      }
      if (osUser && osUser.length >= 3) {
        expect(entry.profileLabel?.toLowerCase()).not.toContain(osUser.toLowerCase());
        expect(entry.displayPath.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
    }

    const serialized = JSON.stringify(safe);
    for (const forbidden of [ACCT_ID, UUID, HR_TOK, SK_TOK]) {
      expect(serialized).not.toContain(forbidden);
    }
    if (osUser && osUser.length >= 3) {
      expect(serialized.toLowerCase()).not.toContain(osUser.toLowerCase());
    }
  });

  it("redacts dash-prefixed secret values after explicit secret flags, strips Codex auth/credentials subtables with secret parent path, and scrubs segmented opaque IDs/JWTs/entry.error", () => {
    const home = makeTempHome("headrace-v15-final-sec-");

    // 1. Dash-prefixed secrets after explicit SECRET_ARG_FLAGS must ALWAYS be redacted
    const dashSecrets = [
      "-Xy9zK2mP4qR7sT0vW3nB6c",
      "-hunter2",
      "-k123456789",
      "--aB3dE5fG7hI9jK1lM3nO5pQrStUvWxYz",
      "-secret-pass-123",
    ];
    writeFileMkdir(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              "mcp",
              "--require-auth",
              "--token",
              dashSecrets[0],
              "--password",
              dashSecrets[1],
              "--api-key",
              dashSecrets[2],
              "--token",
              dashSecrets[3],
              "--require-auth",
              "--token",
              dashSecrets[4],
              "--allow-live-swarms",
            ],
          },
        },
      }),
    );

    // 2. Codex TOML secret-named subtables ([mcp_servers.headrace.auth], [mcp_servers.headrace.credentials])
    const codexPath = path.join(home, ".codex", "config.toml");
    writeFileMkdir(
      codexPath,
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.auth]",
        'value = "my-short-pass"',
        'oauth = { value = "my-nested-short-pass" }',
        "",
        "[mcp_servers.headrace.credentials]",
        'user = "alice"',
        'pass = "my-cred-pass"',
        "",
      ].join("\n"),
    );

    // 3. Underscore-delimited segmented opaque IDs & JWT in Claude profile directories
    const JWT_TOK =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const segDirs = [
      ".claude-account_acct_1234-5678",
      ".claude-account_org_my-team-123",
      ".claude-account_user_ab_cd_ef",
      `.claude-account_${JWT_TOK}`,
    ];
    for (const d of segDirs) {
      writeFileMkdir(
        path.join(home, d, ".claude.json"),
        JSON.stringify({
          mcpServers: { headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} } },
        }),
      );
    }

    const audit = auditHarnesses({
      homeDir: home,
      harnesses: ["cursor", "codex", "claude"],
      nowMs: NOW,
    });
    const safe = projectSafeHarnessAudit({
      ...audit,
      entries: [
        ...audit.entries,
        {
          harness: "claude",
          profileLabel: "claude-account-work_acct_12345678",
          displayPath: "~/.claude-account-work_acct_12345678/.claude.json",
          absolutePath: path.join(home, ".claude-account-work_acct_12345678", ".claude.json"),
          installed: true,
          status: "invalid_config",
          secretReasons: [],
          error: `EACCES reading ${path.join(home, ".claude-account-work_acct_12345678", ".claude.json")} and ~/.claude-account-work_hr_secret12345678/.claude.json`,
        },
      ],
    });

    const serializedSafe = JSON.stringify(safe);
    for (const forbidden of [
      ...dashSecrets,
      "acct_1234-5678",
      "org_my-team-123",
      "user_ab_cd_ef",
      JWT_TOK,
      "acct_12345678",
      "hr_secret12345678",
    ]) {
      expect(serializedSafe).not.toContain(forbidden);
    }

    // Cursor keeps --allow-live-swarms while redacting every dash-prefixed secret
    const cursorSafe = safe.entries.find((e) => e.harness === "cursor");
    expect(cursorSafe?.status).toBe("configured_with_secret_leak");
    expect(cursorSafe?.args).toContain("--allow-live-swarms");

    // Codex flags secret-named subtables and --apply strips them to configured_clean
    const codexBefore = audit.entries.find((e) => e.harness === "codex");
    expect(codexBefore?.status).toBe("configured_with_secret_leak");
    const applied = applyHarnessSetup({
      homeDir: home,
      harnesses: ["codex"],
      binPath: "/usr/local/bin/headrace",
      dryRun: false,
      nowMs: NOW,
    });
    expect(applied.results[0]?.statusAfter).toBe("configured_clean");
    const codexAfterText = fs.readFileSync(codexPath, "utf8");
    expect(codexAfterText).not.toContain("my-short-pass");
    expect(codexAfterText).not.toContain("my-nested-short-pass");
    expect(codexAfterText).not.toContain("my-cred-pass");
  });
});
