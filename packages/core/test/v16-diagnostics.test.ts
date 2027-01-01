import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  type DiagnosticBundle,
  HeadraceStore,
  buildDiagnosticBundle,
  formatDiagnosticBundleMarkdown,
  inspectGuardrailsHealth,
  inspectLaunchAgentPlist,
  inspectVaultPermissions,
  projectSafeDiagnosticBundle,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePlistXml(programArg0?: string): string {
  const argsXml =
    programArg0 !== undefined
      ? `      <string>${programArg0}</string>\n      <string>/usr/local/lib/headrace/bin.js</string>\n      <string>serve</string>`
      : "";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0">',
    "  <dict>",
    "    <key>Label</key>",
    "    <string>com.headrace.gateway</string>",
    ...(programArg0 !== undefined
      ? ["    <key>ProgramArguments</key>", "    <array>", argsXml, "    </array>"]
      : []),
    "  </dict>",
    "</plist>",
    "",
  ].join("\n");
}

function writePlist(dir: string, content: string): string {
  const plistPath = path.join(dir, "com.headrace.gateway.plist");
  fs.writeFileSync(plistPath, content, { encoding: "utf8", mode: 0o644 });
  return plistPath;
}

function makeSensitiveAccounts(nowMs: number): AccountRecord[] {
  const iso = (deltaMs: number) => new Date(nowMs + deltaMs).toISOString();
  return [
    {
      id: "acct_secret999999",
      label: "Alice Private Corp alice@corp.example.com",
      provider: "anthropic",
      planName: "max",
      planGroup: "anthropic:sub-aabbcc112233",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * 3_600_000,
            resetsAt: iso(2 * 3_600_000),
          },
        ],
      },
    },
    {
      id: "org_internal888888",
      label: "Bob OpenAI bob@secret.org",
      provider: "openai",
      planName: "pro",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.4"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "auth_expired",
      reliabilityScore: 0.95,
      quota: {
        capturedAt: iso(0),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.8,
            windowDurationMs: 7 * 86_400_000,
            resetsAt: iso(12 * 3_600_000),
          },
        ],
      },
    },
  ];
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      // Restore read/write perms before cleanup in case a test chmodded a file to 0200.
      try {
        const walk = (p: string) => {
          const st = fs.lstatSync(p);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            fs.chmodSync(p, 0o700);
            for (const entry of fs.readdirSync(p)) {
              walk(path.join(p, entry));
            }
          } else if (!st.isSymbolicLink()) {
            fs.chmodSync(p, 0o600);
          }
        };
        walk(dir);
      } catch {
        // Best-effort permission restoration.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("v1.6.0 Pillar 3 Core — inspectLaunchAgentPlist", () => {
  it("returns unsupported on non-darwin platforms without touching disk", () => {
    const plistDir = makeTempDir("headrace-v16-plist-linux-");
    writePlist(plistDir, makePlistXml("/opt/homebrew/Cellar/node/22.14.0/bin/node"));

    const res = inspectLaunchAgentPlist({ plistDir, platform: "linux" });
    expect(res.supportedPlatform).toBe(false);
    expect(res.plistInstalled).toBe(false);
    expect(res.plistReadable).toBe(false);
    expect(res.plistSymlinkUnsafe).toBe(false);
    expect(res.nodePathStatus).toBe("not_installed");
    expect(res.needsReinstall).toBe(false);
  });

  it("reports not_installed when plist is absent on darwin", () => {
    const plistDir = makeTempDir("headrace-v16-plist-absent-");
    const res = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
    expect(res.supportedPlatform).toBe(true);
    expect(res.plistInstalled).toBe(false);
    expect(res.nodePathStatus).toBe("not_installed");
    expect(res.needsReinstall).toBe(false);
  });

  it("classifies stable symlink /opt/homebrew/bin/node (and existing non-versioned node binary) as stable without emitting paths", () => {
    const plistDir = makeTempDir("headrace-v16-plist-stable-");
    const binDir = makeTempDir("headrace-v16-bin-");
    const stableSymlink = path.join(binDir, "node");
    fs.symlinkSync(process.execPath, stableSymlink);

    // Test 1: real non-versioned symlink to running node binary
    writePlist(plistDir, makePlistXml(stableSymlink));
    const localStable = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
    expect(localStable.plistInstalled).toBe(true);
    expect(localStable.plistReadable).toBe(true);
    expect(localStable.plistSymlinkUnsafe).toBe(false);
    expect(localStable.nodePathStatus).toBe("stable");
    expect(localStable.needsReinstall).toBe(false);
    expect(JSON.stringify(localStable)).not.toContain(stableSymlink);
    expect(JSON.stringify(localStable)).not.toContain(plistDir);

    // Test 2: canonical Homebrew stable symlink /opt/homebrew/bin/node
    writePlist(plistDir, makePlistXml("/opt/homebrew/bin/node"));
    const brewStable = inspectLaunchAgentPlist({
      plistDir,
      platform: "darwin",
      execPath: "/opt/homebrew/bin/node",
    });
    expect(brewStable.nodePathStatus).toBe("stable");
    expect(brewStable.needsReinstall).toBe(false);
    expect(JSON.stringify(brewStable)).not.toContain("/opt/homebrew/bin/node");
  });

  it("classifies Cellar and version-manager node paths as versioned_unstable with reinstall advisory and zero host paths", () => {
    const plistDir = makeTempDir("headrace-v16-plist-unstable-");
    const unstablePaths = [
      "/opt/homebrew/Cellar/node/22.14.0/bin/node",
      "/Users/alice/.nvm/versions/node/v22.14.0/bin/node",
      "/Users/alice/.fnm/node-versions/v22.14.0/installation/bin/node",
      "/Users/alice/.volta/tools/image/node/22.14.0/bin/node",
      "/Users/alice/.asdf/installs/nodejs/22.14.0/bin/node",
      "/Users/alice/.mise/installs/node/22.14.0/bin/node",
    ];

    for (const badPath of unstablePaths) {
      writePlist(plistDir, makePlistXml(badPath));
      const res = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
      expect(res.plistInstalled).toBe(true);
      expect(res.plistReadable).toBe(true);
      expect(res.nodePathStatus).toBe("versioned_unstable");
      expect(res.needsReinstall).toBe(true);
      expect(res.advisory).toContain("headrace daemon install --require-auth");
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(badPath);
      expect(serialized).not.toContain("/Users/");
      expect(serialized).not.toContain("alice");
    }
  });

  it("classifies nonexistent non-versioned binary as missing_binary and missing ProgramArguments[0] as unconfigured", () => {
    const plistDir = makeTempDir("headrace-v16-plist-missing-");
    const missingBin = "/usr/local/bin/headrace-definitely-missing-node-99999";
    writePlist(plistDir, makePlistXml(missingBin));

    const missing = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
    expect(missing.plistInstalled).toBe(true);
    expect(missing.plistReadable).toBe(true);
    expect(missing.nodePathStatus).toBe("missing_binary");
    expect(missing.needsReinstall).toBe(true);
    expect(JSON.stringify(missing)).not.toContain(missingBin);

    writePlist(plistDir, makePlistXml("node"));
    const relMissing = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
    expect(relMissing.nodePathStatus).toBe("missing_binary");
    expect(relMissing.needsReinstall).toBe(true);

    writePlist(plistDir, makePlistXml(undefined));
    const unconf = inspectLaunchAgentPlist({ plistDir, platform: "darwin" });
    expect(unconf.plistInstalled).toBe(true);
    expect(unconf.plistReadable).toBe(true);
    expect(unconf.nodePathStatus).toBe("unconfigured");
    expect(unconf.needsReinstall).toBe(true);
  });

  it("refuses symlinked plist, symlinked parent directory, non-regular file, and oversized (>64 KiB) plist", () => {
    const root = makeTempDir("headrace-v16-plist-symlink-");
    const realDir = path.join(root, "real");
    fs.mkdirSync(realDir, { recursive: true });
    const targetFile = path.join(root, "target.plist");
    fs.writeFileSync(targetFile, makePlistXml("/opt/homebrew/bin/node"), "utf8");

    // 1. Symlinked plist
    const plistLink = path.join(realDir, "com.headrace.gateway.plist");
    fs.symlinkSync(targetFile, plistLink);
    const linkRes = inspectLaunchAgentPlist({ plistDir: realDir, platform: "darwin" });
    expect(linkRes.plistSymlinkUnsafe).toBe(true);
    expect(linkRes.plistReadable).toBe(false);
    expect(linkRes.needsReinstall).toBe(true);
    expect(JSON.stringify(linkRes)).not.toContain(root);

    // 2. Symlinked parent directory
    const dirLink = path.join(root, "linked-launch-agents");
    fs.symlinkSync(realDir, dirLink);
    const dirLinkRes = inspectLaunchAgentPlist({ plistDir: dirLink, platform: "darwin" });
    expect(dirLinkRes.plistSymlinkUnsafe).toBe(true);
    expect(dirLinkRes.plistReadable).toBe(false);
    expect(dirLinkRes.needsReinstall).toBe(true);

    // 3. Directory masquerading as plist file (non-regular)
    const nonRegDir = path.join(root, "nonreg");
    fs.mkdirSync(path.join(nonRegDir, "com.headrace.gateway.plist"), { recursive: true });
    const nonRegRes = inspectLaunchAgentPlist({ plistDir: nonRegDir, platform: "darwin" });
    expect(nonRegRes.plistSymlinkUnsafe).toBe(true);
    expect(nonRegRes.plistReadable).toBe(false);
    expect(nonRegRes.needsReinstall).toBe(true);

    // 4. Oversized plist (>64 KiB)
    const bigDir = path.join(root, "big");
    fs.mkdirSync(bigDir, { recursive: true });
    writePlist(
      bigDir,
      `<!-- ${"A".repeat(70 * 1024)} -->\n${makePlistXml("/opt/homebrew/bin/node")}`,
    );
    const bigRes = inspectLaunchAgentPlist({ plistDir: bigDir, platform: "darwin" });
    expect(bigRes.plistInstalled).toBe(true);
    expect(bigRes.plistReadable).toBe(false);
    expect(bigRes.needsReinstall).toBe(true);
  });
});

describe("v1.6.0 Pillar 3 Core — inspectVaultPermissions", () => {
  it("passes on strict 0700/0600 store and flags 0644, symlinks, and non-regular files without EVER opening or reading token contents", () => {
    const home = makeTempDir("headrace-v16-vault-");
    const store = new HeadraceStore(home);
    store.initDirs();
    fs.chmodSync(home, 0o700);
    fs.chmodSync(path.join(home, "vault"), 0o700);
    fs.chmodSync(store.locksDir, 0o700);

    const authTokenPath = path.join(home, "vault", "gateway-auth.token");
    const adminTokenPath = path.join(home, "vault", "gateway-admin.token");
    const CANARY_SECRET = "hr_canary_secret_must_never_be_read_9876543210";

    fs.writeFileSync(store.poolPath, "[]\n", { mode: 0o600 });
    fs.chmodSync(store.poolPath, 0o600);
    fs.writeFileSync(store.guardrailsPath, '{"schemaVersion":1,"enabled":false}\n', {
      mode: 0o600,
    });
    fs.chmodSync(store.guardrailsPath, 0o600);
    fs.writeFileSync(authTokenPath, `${CANARY_SECRET}\n`, { mode: 0o600 });
    fs.chmodSync(authTokenPath, 0o600);
    fs.writeFileSync(adminTokenPath, `${CANARY_SECRET}_admin\n`, { mode: 0o600 });
    fs.chmodSync(adminTokenPath, 0o600);

    // Spy on fs.openSync and fs.readFileSync to prove inspectVaultPermissions ONLY uses lstatSync!
    const openSpy = vi.spyOn(fs, "openSync");
    const readSpy = vi.spyOn(fs, "readFileSync");

    const clean = inspectVaultPermissions(store);
    expect(openSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
    expect(clean.ok).toBe(true);
    expect(clean.checkedCount).toBe(7);
    expect(clean.issueCount).toBe(0);
    expect(clean.entries.map((e) => e.label)).toEqual([
      ".",
      "vault",
      "vault/locks",
      "pool.json",
      "guardrails.json",
      "vault/gateway-auth.token",
      "vault/gateway-admin.token",
    ]);
    expect(JSON.stringify(clean)).not.toContain(home);
    expect(JSON.stringify(clean)).not.toContain(CANARY_SECRET);

    // Make auth token write-only (0200) -> still inspects cleanly via lstatSync without reading!
    fs.chmodSync(authTokenPath, 0o200);
    const writeOnlyCheck = inspectVaultPermissions(store);
    expect(writeOnlyCheck.ok).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();

    // Now test 0644 permissive token + symlinked admin token + directory replacing pool.json
    fs.chmodSync(authTokenPath, 0o644);
    fs.unlinkSync(adminTokenPath);
    const externalFile = path.join(makeTempDir("headrace-v16-ext-"), "leak.txt");
    fs.writeFileSync(externalFile, "secret", "utf8");
    fs.symlinkSync(externalFile, adminTokenPath);
    fs.unlinkSync(store.poolPath);
    fs.mkdirSync(store.poolPath, { mode: 0o700 });

    const dirty = inspectVaultPermissions(store);
    expect(dirty.ok).toBe(false);
    expect(dirty.issueCount).toBe(3);

    const byLabel = new Map(dirty.entries.map((e) => [e.label, e]));
    expect(byLabel.get("vault/gateway-auth.token")?.tooPermissive).toBe(true);
    expect(byLabel.get("vault/gateway-auth.token")?.modeOctal).toBe("0644");
    expect(byLabel.get("vault/gateway-admin.token")?.symlinkUnsafe).toBe(true);
    expect(byLabel.get("pool.json")?.nonRegular).toBe(true);
    expect(JSON.stringify(dirty)).not.toContain(CANARY_SECRET);
    expect(JSON.stringify(dirty)).not.toContain(home);
    expect(openSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });
});

describe("v1.6.0 Pillar 3 Core — inspectGuardrailsHealth", () => {
  it("reports unconfigured, valid, invalid_config (without echoing secrets), and symlink_unsafe", () => {
    const home = makeTempDir("headrace-v16-gr-");
    const store = new HeadraceStore(home);
    store.initDirs();

    // 1. unconfigured
    expect(inspectGuardrailsHealth(store)).toEqual({ status: "unconfigured", enabled: false });

    // 2. valid
    fs.writeFileSync(
      store.guardrailsPath,
      JSON.stringify({ schemaVersion: 1, enabled: true, onBudgetExceeded: "downgrade_local" }),
      { mode: 0o600 },
    );
    expect(inspectGuardrailsHealth(store)).toEqual({ status: "valid", enabled: true });

    // 3. invalid JSON syntax with embedded secret -> NEVER echoed!
    const RAW_SECRET = "sk-ant-api03-supersecretguardrail1234567890";
    fs.writeFileSync(store.guardrailsPath, `{ "${RAW_SECRET}": broken`, { mode: 0o600 });
    const badJson = inspectGuardrailsHealth(store);
    expect(badJson.status).toBe("invalid_config");
    expect(badJson.enabled).toBe(false);
    expect(badJson.error).toBeDefined();
    expect(JSON.stringify(badJson)).not.toContain(RAW_SECRET);

    // 4. invalid schema with email + unknown secret key -> NEVER echoed!
    fs.writeFileSync(
      store.guardrailsPath,
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        poolReserveFloors: { "alice@secret.corp": 20 },
        [RAW_SECRET]: 123,
      }),
      { mode: 0o600 },
    );
    const badSchema = inspectGuardrailsHealth(store);
    expect(badSchema.status).toBe("invalid_config");
    expect(JSON.stringify(badSchema)).not.toContain("alice@secret.corp");
    expect(JSON.stringify(badSchema)).not.toContain(RAW_SECRET);

    // 5. symlink_unsafe
    const ext = path.join(makeTempDir("headrace-v16-gr-ext-"), "guardrails.json");
    fs.writeFileSync(ext, '{"schemaVersion":1,"enabled":true}', "utf8");
    fs.unlinkSync(store.guardrailsPath);
    fs.symlinkSync(ext, store.guardrailsPath);
    const symlinkRes = inspectGuardrailsHealth(store);
    expect(symlinkRes.status).toBe("symlink_unsafe");
    expect(symlinkRes.enabled).toBe(false);
    expect(JSON.stringify(symlinkRes)).not.toContain(home);
    expect(JSON.stringify(symlinkRes)).not.toContain(ext);
  });
});

describe("v1.6.0 Pillar 3 Core — buildDiagnosticBundle, projectSafeDiagnosticBundle & Markdown", () => {
  it("aggregates all diagnostic sections, computes overallStatus, strips account labels/IDs & diskPath, and passes zero-PII/secret/path fuzz checks", () => {
    const storeHome = makeTempDir("headrace-v16-bundle-store-");
    const userHome = makeTempDir("headrace-v16-bundle-user-");
    const plistDir = makeTempDir("headrace-v16-bundle-plist-");
    const store = new HeadraceStore(storeHome);
    store.initDirs();
    fs.chmodSync(storeHome, 0o700);

    // Seed permissive token & Cellar plist & secret-leaking harness config
    const authTokenPath = path.join(storeHome, "vault", "gateway-auth.token");
    const VAULT_SECRET = "hrgw_vault_secret_never_leak_001122334455";
    fs.writeFileSync(authTokenPath, `${VAULT_SECRET}\n`, { mode: 0o644 });
    fs.chmodSync(authTokenPath, 0o644);
    writePlist(plistDir, makePlistXml("/opt/homebrew/Cellar/node/22.14.0/bin/node"));

    const CLAUDE_SECRET = "hr_claude_inline_leak_abcdef1234567890";
    fs.writeFileSync(
      path.join(userHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: path.join(userHome, ".local", "bin", "headrace"),
            args: ["mcp", "--auth-token", CLAUDE_SECRET],
            env: { HEADRACE_GATEWAY_TOKEN: CLAUDE_SECRET },
          },
        },
      }),
      { mode: 0o600 },
    );

    const accounts = makeSensitiveAccounts(NOW);
    const bundle = buildDiagnosticBundle({
      store,
      accounts,
      homeDir: userHome,
      plistDir,
      platform: "darwin",
      hostHeadroom: {
        platform: "darwin",
        arch: "arm64",
        cpuCount: 10,
        loadAvg1m: 1.5,
        totalMemoryMb: 32768,
        freeMemoryMb: 16384,
        usedMemoryPercent: 50,
        freeDiskGb: 120.5,
        admitted: true,
        reasons: [],
        // Attempt to smuggle diskPath into hostHeadroom:
        ...({ diskPath: "/Users/alice/secret/disk" } as Record<string, unknown>),
      },
      nowMs: NOW,
    });

    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.overallStatus).toBe("error"); // HARNESS_MCP_SECRET_LEAK is severity=error
    expect(bundle.pool.totalAccounts).toBe(2);
    expect(bundle.pool.healthyAccounts).toBe(1);
    expect(bundle.pool.authExpiredAccounts).toBe(1);
    expect(bundle.pool.planGroupCount).toBe(1);
    expect(bundle.launchAgent.nodePathStatus).toBe("versioned_unstable");
    expect(bundle.vault.ok).toBe(false);
    expect(bundle.harnessAudit.summary.configured_with_secret_leak).toBe(1);
    expect(bundle.hostHeadroom).toBeDefined();
    expect("diskPath" in (bundle.hostHeadroom ?? {})).toBe(false);

    const codes = bundle.findings.map((f) => f.code);
    expect(codes).toContain("VAULT_PERMISSIONS_TOO_PERMISSIVE");
    expect(codes).toContain("LAUNCH_AGENT_UNSTABLE_NODE_PATH");
    expect(codes).toContain("HARNESS_MCP_SECRET_LEAK");
    expect(codes).toContain("POOL_AUTH_EXPIRED");

    const jsonText = JSON.stringify(bundle);
    const mdText = formatDiagnosticBundleMarkdown(bundle);

    for (const output of [jsonText, mdText]) {
      expect(output).not.toContain(storeHome);
      expect(output).not.toContain(userHome);
      expect(output).not.toContain(plistDir);
      expect(output).not.toContain(VAULT_SECRET);
      expect(output).not.toContain(CLAUDE_SECRET);
      expect(output).not.toContain("alice@corp.example.com");
      expect(output).not.toContain("bob@secret.org");
      expect(output).not.toContain("Alice Private Corp");
      expect(output).not.toContain("Bob OpenAI");
      expect(output).not.toContain("acct_secret999999");
      expect(output).not.toContain("org_internal888888");
      expect(output).not.toContain("/Users/alice");
      expect(output).not.toContain("diskPath");
    }

    // Fuzz test projectSafeDiagnosticBundle + formatDiagnosticBundleMarkdown directly with hostile payloads
    const osUser = os.userInfo().username;
    const FUZZ_JWT =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const FUZZ_HEX64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const FUZZ_UUID = "550e8400-e29b-41d4-a716-446655440000";
    const hostilePayload = [
      "Email alice@evil.example.org",
      "hr_tok_1234567890abcdef",
      "hrgw_tok_abcdef1234567890",
      "sk-proj-secretkey1234567890",
      FUZZ_JWT,
      FUZZ_HEX64,
      FUZZ_UUID,
      "acct_leak12345 org_leak67890",
      "file:///Users/alice/secret.txt",
      "/Users/alice/code/repo",
      "/home/bob/.headrace/vault",
      "C:\\Users\\charlie\\AppData\\Local\\secret",
      osUser ? `owner=${osUser}` : "",
      "\x1b[31mRED_ANSI\x1b[0m \x9b32mC1_ANSI\x9b0m",
      "cell\\escape|pipe",
    ].join(" ");

    const poisonedBundle: DiagnosticBundle = {
      ...bundle,
      runway: {
        ...bundle.runway,
        summary: {
          ...bundle.runway.summary,
          topAction: hostilePayload,
        },
      },
      findings: [
        {
          code: "FUZZ_FINDING",
          severity: "warn",
          component: "pool",
          summary: hostilePayload,
          remediation: "Fix \\| table cell cleanly",
        },
      ],
    };

    const scrubbed = projectSafeDiagnosticBundle(poisonedBundle, userHome);
    const scrubbedJson = JSON.stringify(scrubbed);
    const scrubbedMd = formatDiagnosticBundleMarkdown(poisonedBundle);

    for (const out of [scrubbedJson, scrubbedMd]) {
      expect(out).not.toContain("alice@evil.example.org");
      expect(out).not.toContain("hr_tok_1234567890abcdef");
      expect(out).not.toContain("hrgw_tok_abcdef1234567890");
      expect(out).not.toContain("sk-proj-secretkey1234567890");
      expect(out).not.toContain(FUZZ_JWT);
      expect(out).not.toContain(FUZZ_HEX64);
      expect(out).not.toContain(FUZZ_UUID);
      expect(out).not.toContain("acct_leak12345");
      expect(out).not.toContain("org_leak67890");
      expect(out).not.toContain("file://");
      expect(out).not.toContain("/Users/alice");
      expect(out).not.toContain("/home/bob");
      expect(out).not.toContain("C:\\Users\\charlie");
      if (osUser && osUser.length >= 3) {
        expect(out.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
      expect(out).not.toContain("\x1b[");
      expect(out).not.toContain("\x9b");
    }

    // Verify Markdown escapes backslash BEFORE pipe in table cells (`\\\|` for `\|` and `\\` before `\|`)
    expect(scrubbedMd).toContain("cell\\\\escape\\|pipe");
    expect(scrubbedMd).toContain("Fix \\\\\\| table cell cleanly");
  });

  it("rejects/scrubs host osUsername (case-insensitive, length >= 3) and glpat- tokens in sanitizeSafePoolId and diagnostic strings", () => {
    const storeHome = makeTempDir("headrace-v16-poolid-store-");
    const userHome = makeTempDir("headrace-v16-poolid-user-");
    const store = new HeadraceStore(storeHome);
    store.initDirs();
    fs.chmodSync(storeHome, 0o700);

    const baseBundle = buildDiagnosticBundle({
      store,
      accounts: [],
      homeDir: userHome,
      platform: "darwin",
      nowMs: NOW,
    });

    const userInfoSpy = vi.spyOn(os, "userInfo").mockReturnValue({
      username: "AliceDev",
      uid: 501,
      gid: 20,
      shell: "/bin/zsh",
      homedir: userHome,
    });

    const poisoned: DiagnosticBundle = {
      ...baseBundle,
      runway: {
        ...baseBundle.runway,
        summary: {
          ...baseBundle.runway.summary,
          topAction: `Check ${["glpat", "SuperSecretToken12345"].join("-")} for AliceDev`,
        },
        entries: [
          {
            provider: "google",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 80,
            hoursUntilReset: 4,
            poolId: "gemini",
          },
          {
            provider: "anthropic",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 75,
            hoursUntilReset: 4,
            poolId: "3p",
          },
          {
            provider: "openai",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 70,
            hoursUntilReset: 4,
            poolId: "alicedev",
          },
          {
            provider: "openai",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 65,
            hoursUntilReset: 4,
            poolId: "team-ALICEDEV-work",
          },
          {
            provider: "anthropic",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 60,
            hoursUntilReset: 4,
            poolId: ["glpat", "AbCdEf1234567890"].join("-"),
          },
          {
            provider: "anthropic",
            billingKind: "subscription",
            health: "healthy",
            paceStatus: "on_pace",
            remainingPercent: 55,
            hoursUntilReset: 4,
            poolId: "pool-GLPAT-987654",
          },
        ],
      },
      findings: [
        {
          code: "TOKEN_TEST",
          severity: "warn",
          component: "pool",
          summary: `Found ${["glpat", "AnotherLeak987654321"].join("-")} in config`,
        },
      ],
    };

    const scrubbed = projectSafeDiagnosticBundle(poisoned, userHome);
    const md = formatDiagnosticBundleMarkdown(poisoned);

    // Safe poolIds preserved; osUsername (exact + case-insensitive substring) and glpat- rejected
    expect(scrubbed.runway.entries[0]?.poolId).toBe("gemini");
    expect(scrubbed.runway.entries[1]?.poolId).toBe("3p");
    expect(scrubbed.runway.entries[2]?.poolId).toBeUndefined();
    expect(scrubbed.runway.entries[3]?.poolId).toBeUndefined();
    expect(scrubbed.runway.entries[4]?.poolId).toBeUndefined();
    expect(scrubbed.runway.entries[5]?.poolId).toBeUndefined();

    for (const out of [JSON.stringify(scrubbed), md]) {
      expect(out.toLowerCase()).not.toContain("alicedev");
      expect(out.toLowerCase()).not.toContain("glpat-");
      expect(out).not.toContain("SuperSecretToken12345");
      expect(out).not.toContain("AnotherLeak987654321");
    }

    // Short (<3 chars) OS usernames must NOT over-reject unrelated poolIds like "local" or "alpha"
    userInfoSpy.mockReturnValue({
      username: "al",
      uid: 501,
      gid: 20,
      shell: "/bin/zsh",
      homedir: userHome,
    });
    const shortUserChecked = projectSafeDiagnosticBundle(
      {
        ...baseBundle,
        runway: {
          ...baseBundle.runway,
          entries: [
            {
              provider: "local",
              billingKind: "local_free",
              health: "healthy",
              paceStatus: "on_pace",
              remainingPercent: 100,
              hoursUntilReset: null,
              poolId: "alpha",
            },
          ],
        },
      },
      userHome,
    );
    expect(shortUserChecked.runway.entries[0]?.poolId).toBe("alpha");
  });
});
