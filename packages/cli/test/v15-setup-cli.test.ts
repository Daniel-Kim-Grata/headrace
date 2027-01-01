import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ApplyHarnessSetupResult,
  AuthBroker,
  type HarnessAuditReport,
  HeadraceStore,
  type ProviderKind,
  QuotaTrajectoryTracker,
  type RoutingPreset,
  type TrustTier,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, runSetupCommand } from "../src/index.js";
import type { CliCommandHelpers, CliCommandIo } from "../src/v09Commands.js";

const NOW = Date.parse("2026-12-29T19:00:00.000Z");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o644 });
}

function makeHelpers(): CliCommandHelpers {
  const validProviders = new Set<ProviderKind>([
    "openai",
    "anthropic",
    "google",
    "antigravity",
    "openrouter",
    "local",
    "custom",
  ]);
  const validPresets = new Set<RoutingPreset>([
    "balanced",
    "drain_first",
    "quality_first",
    "conserve_cost",
  ]);
  const validTrustTiers = new Set<TrustTier>(["public", "private", "regulated"]);

  return {
    validProviders,
    validPresets,
    validTrustTiers,
    parseStrictIntFlag: () => ({ ok: false, error: "not used" }),
    validateEnumFlag: (_r, _v, _n, fallback) => ({ ok: true, value: fallback }),
    readGatewayTokenFile: (p) => fs.readFileSync(p, "utf8").trim(),
    withSigintAbort: async (fn) => fn(new AbortController().signal),
    loadHydratedPoolContext: (store, nowMs) => ({
      pool: store.loadPool(),
      authBroker: new AuthBroker({ lockDir: store.locksDir }),
      trajectoryTracker: new QuotaTrajectoryTracker(),
      customModels: store.loadCustomModels(),
    }),
    resolveCliWorkspace: () => "test-ws",
  };
}

function makeIo(): { io: CliCommandIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headrace v1.5.0 Pillar 3 CLI — `headrace setup`", () => {
  it("defaults to dry-run audit with zero disk modifications (via runCli and human/JSON formatting)", async () => {
    const userHome = makeTempDir("headrace-v15-cli-home-");
    const hrHome = makeTempDir("headrace-v15-cli-hr-");
    const codexPath = path.join(userHome, ".codex", "config.toml");
    const claudePath = path.join(userHome, ".claude.json");
    const initialCodex = '# Existing Codex\nmodel = "gpt-5.3-codex"\n';
    const initialClaude = JSON.stringify({ mcpServers: { other: { command: "other", args: [] } } });
    writeFileMkdir(codexPath, initialCodex);
    writeFileMkdir(claudePath, initialClaude);

    // 1. Human table via runCli(["setup"])
    const humanOut: string[] = [];
    const humanErr: string[] = [];
    const humanCode = await runCli(
      ["setup", "--home", hrHome],
      { stdout: (l) => humanOut.push(l), stderr: (l) => humanErr.push(l) },
      { nowMs: () => NOW, watchEnv: { HOME: userHome } },
    );
    expect(humanCode).toBe(0);
    expect(humanErr).toEqual([]);
    const humanText = humanOut.join("\n");
    expect(humanText).toContain("DRY RUN");
    expect(humanText).toContain("~/.codex/config.toml");
    expect(humanText).toContain("~/.claude.json");
    expect(humanText).toContain("Pass --apply");

    // 2. JSON output via runCli(["setup", "--json"])
    const jsonOut: string[] = [];
    const jsonErr: string[] = [];
    const jsonCode = await runCli(
      ["setup", "--home", hrHome, "--json"],
      { stdout: (l) => jsonOut.push(l), stderr: (l) => jsonErr.push(l) },
      { nowMs: () => NOW, watchEnv: { HOME: userHome } },
    );
    expect(jsonCode).toBe(0);
    expect(jsonErr).toEqual([]);
    const parsed = JSON.parse(jsonOut.join("\n")) as ApplyHarnessSetupResult & {
      audit: HarnessAuditReport;
    };
    expect(parsed.dryRun).toBe(true);
    expect(parsed.binPath).toBe("headrace");
    expect(parsed.results.find((r) => r.harness === "codex")?.action).toBe("would_update");
    expect(parsed.results.find((r) => r.harness === "claude")?.action).toBe("would_update");

    // Zero disk modifications occurred!
    expect(fs.readFileSync(codexPath, "utf8")).toBe(initialCodex);
    expect(fs.readFileSync(claudePath, "utf8")).toBe(initialClaude);
    expect(
      fs.readdirSync(path.join(userHome, ".codex")).filter((f) => f.includes(".bak.")),
    ).toEqual([]);
  });

  it("applies only selected --harnesses with --allow-live-swarms, --allow-admin, and custom --bin", async () => {
    const userHome = makeTempDir("headrace-v15-cli-apply-");
    const store = new HeadraceStore(makeTempDir("headrace-v15-cli-store-"));
    const helpers = makeHelpers();

    const codexPath = path.join(userHome, ".codex", "config.toml");
    const claudePath = path.join(userHome, ".claude.json");
    const claudeProfilePath = path.join(userHome, ".claude-account1", ".claude.json");
    const cursorPath = path.join(userHome, ".cursor", "mcp.json");
    const initialCursor = JSON.stringify({ mcpServers: { untouched: { command: "x", args: [] } } });

    writeFileMkdir(
      codexPath,
      [
        "# Keep comment",
        "[mcp_servers.headrace]",
        'command = "old-headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.env]",
        'HEADRACE_GATEWAY_TOKEN = "hr_leaked_token_1234567890abcdef"',
        "",
      ].join("\n"),
    );
    writeFileMkdir(claudePath, JSON.stringify({ mcpServers: {} }));
    writeFileMkdir(claudeProfilePath, JSON.stringify({ mcpServers: {} }));
    writeFileMkdir(cursorPath, initialCursor);

    const cap = makeIo();
    const code = await runSetupCommand({
      positionals: [],
      flags: {
        apply: true,
        harnesses: "codex,claude",
        "allow-live-swarms": true,
        bin: "/custom/bin/headrace",
        json: true,
      },
      store,
      userHomeDir: userHome,
      io: cap.io,
      helpers,
      deps: { nowMs: () => NOW },
    });

    expect(code).toBe(0);
    expect(cap.err).toEqual([]);
    const parsed = JSON.parse(cap.out.join("\n")) as ApplyHarnessSetupResult & {
      audit: HarnessAuditReport;
    };
    expect(parsed.dryRun).toBe(false);
    expect(parsed.binPath).toBe("/custom/bin/headrace");
    expect(parsed.results.map((r) => [r.harness, r.displayPath, r.action])).toEqual([
      ["codex", "~/.codex/config.toml", "updated"],
      ["claude", "~/.claude.json", "updated"],
      ["claude", "~/.claude-account1/.claude.json", "updated"],
    ]);

    // Codex cleaned and updated
    const updatedCodex = fs.readFileSync(codexPath, "utf8");
    expect(updatedCodex).toContain("# Keep comment");
    expect(updatedCodex).toContain('command = "/custom/bin/headrace"');
    expect(updatedCodex).toContain('args = ["mcp", "--allow-live-swarms"]');
    expect(updatedCodex).not.toContain("HEADRACE_GATEWAY_TOKEN");
    expect(updatedCodex).not.toContain("hr_leaked_token_1234567890abcdef");

    // Claude primary + profile updated
    const updatedClaude = JSON.parse(fs.readFileSync(claudePath, "utf8")) as {
      mcpServers: {
        headrace: { type: string; command: string; args: string[]; env: Record<string, string> };
      };
    };
    expect(updatedClaude.mcpServers.headrace).toEqual({
      type: "stdio",
      command: "/custom/bin/headrace",
      args: ["mcp", "--allow-live-swarms"],
      env: {},
    });

    // Cursor was NOT targeted -> completely untouched!
    expect(fs.readFileSync(cursorPath, "utf8")).toBe(initialCursor);

    // Second apply with identical flags is idempotent (unchanged, no new backups)
    const cap2 = makeIo();
    const code2 = await runSetupCommand({
      positionals: [],
      flags: {
        apply: true,
        harnesses: "codex,claude",
        "allow-live-swarms": true,
        bin: "/custom/bin/headrace",
        json: true,
      },
      store,
      userHomeDir: userHome,
      io: cap2.io,
      helpers,
      deps: { nowMs: () => NOW + 5_000 },
    });
    expect(code2).toBe(0);
    const parsed2 = JSON.parse(cap2.out.join("\n")) as ApplyHarnessSetupResult;
    expect(parsed2.results.every((r) => r.action === "unchanged")).toBe(true);
  });

  it("auto-resolves ~/.local/bin/headrace when present and honors --include-claude-profiles=false & --allow-admin", async () => {
    const userHome = makeTempDir("headrace-v15-cli-autobin-");
    const store = new HeadraceStore(makeTempDir("headrace-v15-cli-store2-"));
    const helpers = makeHelpers();
    const localBin = path.join(userHome, ".local", "bin", "headrace");
    writeFileMkdir(localBin, "#!/bin/sh\n");
    writeFileMkdir(path.join(userHome, ".claude.json"), "{}");
    writeFileMkdir(path.join(userHome, ".claude-account1", ".claude.json"), "{}");

    const cap = makeIo();
    const code = await runSetupCommand({
      positionals: [],
      flags: {
        apply: true,
        harnesses: "claude",
        "allow-admin": true,
        "include-claude-profiles": false,
        json: true,
      },
      store,
      userHomeDir: userHome,
      io: cap.io,
      helpers,
      deps: { nowMs: () => NOW },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(cap.out.join("\n")) as ApplyHarnessSetupResult;
    expect(parsed.binPath).toBe(localBin);
    expect(parsed.results).toHaveLength(1);
    expect(parsed.results[0]?.displayPath).toBe("~/.claude.json");

    const primary = JSON.parse(fs.readFileSync(path.join(userHome, ".claude.json"), "utf8")) as {
      mcpServers: { headrace: { command: string; args: string[] } };
    };
    expect(primary.mcpServers.headrace.command).toBe(localBin);
    expect(primary.mcpServers.headrace.args).toEqual(["mcp", "--allow-admin"]);

    // Account profile untouched because include-claude-profiles=false
    expect(fs.readFileSync(path.join(userHome, ".claude-account1", ".claude.json"), "utf8")).toBe(
      "{}",
    );
  });

  it("exits with code 1 on invalid harness names, conflicting flags, invalid --bin, and symlinked configs", async () => {
    const userHome = makeTempDir("headrace-v15-cli-err-");
    const extDir = makeTempDir("headrace-v15-cli-ext-");
    const extFile = path.join(extDir, "target.json");
    fs.writeFileSync(extFile, '{"safe":true}\n', "utf8");
    fs.mkdirSync(path.join(userHome, ".cursor"), { recursive: true });
    fs.symlinkSync(extFile, path.join(userHome, ".cursor", "mcp.json"));

    const store = new HeadraceStore(makeTempDir("headrace-v15-cli-errstore-"));
    const helpers = makeHelpers();

    // 1. Unknown harness
    const badHarness = makeIo();
    expect(
      await runSetupCommand({
        positionals: [],
        flags: { harnesses: "codex,vscode" },
        store,
        userHomeDir: userHome,
        io: badHarness.io,
        helpers,
      }),
    ).toBe(1);
    expect(badHarness.err.join("\n")).toContain("Unknown harness 'vscode'");

    // 2. Conflicting --dry-run and --apply
    const conflict = makeIo();
    expect(
      await runSetupCommand({
        positionals: [],
        flags: { "dry-run": true, apply: true },
        store,
        userHomeDir: userHome,
        io: conflict.io,
        helpers,
      }),
    ).toBe(1);
    expect(conflict.err.join("\n")).toContain("cannot be combined");

    // 3. Control char in --bin
    const badBin = makeIo();
    expect(
      await runSetupCommand({
        positionals: [],
        flags: { apply: true, bin: "/bin/headrace\n[evil]" },
        store,
        userHomeDir: userHome,
        io: badBin.io,
        helpers,
      }),
    ).toBe(1);
    expect(badBin.err.join("\n")).toContain("control characters");

    // 4. Unexpected positional
    const badPos = makeIo();
    expect(
      await runSetupCommand({
        positionals: ["bogus-subcmd"],
        flags: {},
        store,
        userHomeDir: userHome,
        io: badPos.io,
        helpers,
      }),
    ).toBe(1);

    // 5. Symlinked target on --apply -> exit 1 & external target untouched!
    const symCap = makeIo();
    expect(
      await runSetupCommand({
        positionals: [],
        flags: { apply: true, harnesses: "cursor", json: true },
        store,
        userHomeDir: userHome,
        io: symCap.io,
        helpers,
        deps: { nowMs: () => NOW },
      }),
    ).toBe(1);
    const symJson = JSON.parse(symCap.out.join("\n")) as ApplyHarnessSetupResult;
    expect(symJson.results[0]?.action).toBe("error");
    expect(fs.readFileSync(extFile, "utf8")).toBe('{"safe":true}\n');

    // 6. --help exits 0
    const helpCap = makeIo();
    expect(
      await runSetupCommand({
        positionals: [],
        flags: { help: true },
        store,
        userHomeDir: userHome,
        io: helpCap.io,
        helpers,
      }),
    ).toBe(0);
    expect(helpCap.out.join("\n")).toContain("headrace setup");
  });

  it("never leaks =-delimited/URL secrets in `headrace setup --json` and cleanly remediates Codex top-level inline tables & [mcp_servers.headrace.auth]", async () => {
    const userHome = makeTempDir("headrace-v15-cli-sec-");
    const store = new HeadraceStore(makeTempDir("headrace-v15-cli-sec-store-"));
    const helpers = makeHelpers();

    const ADMIN_HEX_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const GW_HR_TOKEN = "hr_live_secret9876543210";
    const API_HEX_32 = "aabbccddeeff00112233445566778899";
    const URL_HEX_32 = "99887766554433221100ffeeddccbbaa";
    const CODEX_SECRET = "hr_secret_1234567890";

    writeFileMkdir(
      path.join(userHome, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              `HEADRACE_ADMIN_TOKEN=${ADMIN_HEX_64}`,
              `--gateway-token=${GW_HR_TOKEN}`,
              `--api_key=${API_HEX_32}`,
              `https://gw.example.com/mcp?token=${URL_HEX_32}&mode=sse`,
            ],
          },
        },
      }),
    );

    const codexPath = path.join(userHome, ".codex", "config.toml");
    writeFileMkdir(
      codexPath,
      [
        `mcp_servers.headrace = { command = "headrace", args = ["mcp", "--auth-token", "${CODEX_SECRET}"], default_tools_approval_mode = "approve" }`,
        "",
        "[mcp_servers.headrace.auth]",
        `token = "${CODEX_SECRET}"`,
        "",
      ].join("\n"),
    );

    // 1. Dry-run `--json` MUST detect leaks AND emit ZERO raw secrets!
    const dryCap = makeIo();
    const dryCode = await runSetupCommand({
      positionals: [],
      flags: { harnesses: "cursor,codex", json: true },
      store,
      userHomeDir: userHome,
      io: dryCap.io,
      helpers,
      deps: { nowMs: () => NOW },
    });
    expect(dryCode).toBe(0);
    const dryJsonText = dryCap.out.join("\n");
    for (const secret of [ADMIN_HEX_64, GW_HR_TOKEN, API_HEX_32, URL_HEX_32, CODEX_SECRET]) {
      expect(dryJsonText).not.toContain(secret);
    }
    const dryParsed = JSON.parse(dryJsonText) as ApplyHarnessSetupResult & {
      audit: HarnessAuditReport;
    };
    expect(dryParsed.audit.summary.configured_with_secret_leak).toBe(2);

    // 2. `--apply --json` cleans BOTH Cursor & Codex (stripping top-level inline table & [mcp_servers.headrace.auth])
    const applyCap = makeIo();
    const applyCode = await runSetupCommand({
      positionals: [],
      flags: { apply: true, harnesses: "cursor,codex", json: true },
      store,
      userHomeDir: userHome,
      io: applyCap.io,
      helpers,
      deps: { nowMs: () => NOW },
    });
    expect(applyCode).toBe(0);
    const applyParsed = JSON.parse(applyCap.out.join("\n")) as ApplyHarnessSetupResult & {
      audit: HarnessAuditReport;
    };
    expect(
      applyParsed.results.every(
        (r) => r.action === "updated" && r.statusAfter === "configured_clean",
      ),
    ).toBe(true);
    expect(applyParsed.audit.summary.configured_clean).toBe(2);
    expect(applyParsed.audit.summary.configured_with_secret_leak).toBe(0);

    const cleanedCodex = fs.readFileSync(codexPath, "utf8");
    expect(cleanedCodex).not.toContain("mcp_servers.headrace =");
    expect(cleanedCodex).not.toContain("[mcp_servers.headrace.auth]");
    expect(cleanedCodex).not.toContain(CODEX_SECRET);
    expect(cleanedCodex).toContain("[mcp_servers.headrace]");
    expect(cleanedCodex).toContain('default_tools_approval_mode = "approve"');
  });
});
