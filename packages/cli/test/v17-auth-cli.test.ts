import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import {
  type AccountRecord,
  type AuthHealthSupervisorReport,
  HeadraceStore,
  type LocalTelemetrySnapshot,
} from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function createCapturingIo(): { io: CliIo; out: string[]; err: string[] } {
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

function makeCliPool(userHome: string): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(userHome, ".claude"),
      models: ["claude-opus-4-6"],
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
            remainingFraction: 0.85,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 4 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(userHome, ".claude-account2"),
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "auth_expired",
      reliabilityScore: 0.4,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [],
      },
    },
    {
      id: "claude-disabled",
      label: "Claude Disabled",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      configDir: path.join(userHome, ".claude-work"),
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "disabled",
      reliabilityScore: 0.5,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [],
      },
    },
  ];
}

function makeCliTelemetry(userHome: string, claude2Authenticated: boolean): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-1",
        label: "Claude Max #1",
        installed: true,
        authenticated: true,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        configDir: path.join(userHome, ".claude"),
        advisories: [],
      },
      {
        provider: "anthropic",
        adapterKind: "claude_cli",
        accountId: "claude-max-2",
        label: "Claude Max #2",
        installed: true,
        authenticated: claude2Authenticated,
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        configDir: path.join(userHome, ".claude-account2"),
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
        configDir: path.join(userHome, ".claude-work"),
        advisories: [],
      },
    ],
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

describe("@headrace/cli v1.7.0 auth supervisor (status, guide, verify) & legacy subcommands", () => {
  it("runs offline headrace auth status, guide, verify (table & JSON), clears recovered failures, and preserves disabled accounts", async () => {
    const home = makeTempDir("headrace-cli-v17-auth-");
    const userHome = makeTempDir("headrace-cli-v17-user-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeCliPool(userHome));

    let claude2Authed = false;
    const fakeAdapter: ProviderAdapter = {
      name: "fake-cli-verify",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "claude-max-2", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async (acc) => {
        if (acc.id === "claude-max-2" && !claude2Authed) {
          return { ok: false, error: "Not logged in" };
        }
        return {
          ok: true,
          quota: {
            capturedAt: iso(NOW),
            source: "cli_rpc",
            windows: [
              {
                kind: "weekly",
                remainingFraction: 0.9,
                windowDurationMs: 7 * DAY_MS,
                resetsAt: iso(NOW + 5 * DAY_MS),
              },
            ],
          },
        };
      },
    };

    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      adapters: new AdapterRegistry([fakeAdapter]),
      collectLocalTelemetry: async () => makeCliTelemetry(userHome, claude2Authed),
    };

    // 1. Default `headrace auth` routes to `status`
    const statusText = createCapturingIo();
    const statusCode = await runCli(["auth", "--home", home], statusText.io, deps);
    expect(statusCode).toBe(0);
    expect(statusText.out.join("\n")).toContain("HEADRACE AUTH HEALTH SUPERVISOR");
    expect(statusText.out.join("\n")).toContain("[EXPIRED]");
    expect(statusText.out.join("\n")).toContain("claude-max-2");
    expect(statusText.out.join("\n")).not.toContain(userHome);

    // 2. `headrace auth status --json`
    const statusJson = createCapturingIo();
    expect(await runCli(["auth", "status", "--home", home, "--json"], statusJson.io, deps)).toBe(0);
    const parsedStatus = JSON.parse(statusJson.out.join("\n")) as AuthHealthSupervisorReport;
    expect(parsedStatus.schemaVersion).toBe(1);
    expect(parsedStatus.summary.auth_expired).toBe(1);
    expect(parsedStatus.summary.offline).toBe(1);
    expect(parsedStatus.entries[0]?.accountId).toBe("claude-max-2");

    // 3. `headrace auth guide --account claude-max-2`
    const guideIo = createCapturingIo();
    expect(
      await runCli(
        ["auth", "guide", "--account", "claude-max-2", "--home", home],
        guideIo.io,
        deps,
      ),
    ).toBe(0);
    const guideOut = guideIo.out.join("\n");
    expect(guideOut).toContain("CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login");
    expect(guideOut).toContain("headrace auth verify --account claude-max-2");

    // 4. Reject unknown flags cleanly with exit 1
    const unknownFlagIo = createCapturingIo();
    expect(
      await runCli(["auth", "status", "--home", home, "--bogus-flag"], unknownFlagIo.io, deps),
    ).toBe(1);
    expect(unknownFlagIo.err.join("\n")).toMatch(/Unknown(?: or unsupported)? flag/i);

    // 5. After re-auth, `headrace auth verify --json` probes, clears claude-max-2, preserves claude-disabled
    claude2Authed = true;
    const verifyIo = createCapturingIo();
    expect(await runCli(["auth", "verify", "--home", home, "--json"], verifyIo.io, deps)).toBe(0);
    const verifyJson = JSON.parse(verifyIo.out.join("\n")) as {
      probed: number;
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(verifyJson.probed).toBeGreaterThanOrEqual(2);
    expect(verifyJson.clearedAccountIds).toEqual(["claude-max-2"]);
    expect(verifyJson.report.entries.find((e) => e.accountId === "claude-max-2")?.status).toBe(
      "healthy",
    );
    expect(verifyJson.report.entries.find((e) => e.accountId === "claude-disabled")?.status).toBe(
      "offline",
    );

    // Persisted pool.json reflects healthy claude-max-2 and still-disabled claude-disabled
    const reloadedPool = store.loadPool();
    expect(reloadedPool.find((a) => a.id === "claude-max-2")?.health).toBe("healthy");
    expect(reloadedPool.find((a) => a.id === "claude-disabled")?.health).toBe("disabled");
  });

  it("supports --gateway mode for status, guide, and verify with loopback token enforcement and scrubs gateway errors", async () => {
    const home = makeTempDir("headrace-cli-v17-gw-");
    const userHome = makeTempDir("headrace-cli-v17-gw-user-");
    const authToken = ["hr", "CliGwAuthToken123456"].join("_");
    const adminToken = ["hr", "CliGwAdminToken654321"].join("_");

    const authTokenFile = path.join(home, "auth.tok");
    const adminTokenFile = path.join(home, "admin.tok");
    fs.writeFileSync(authTokenFile, `${authToken}\n`, { mode: 0o600 });
    fs.writeFileSync(adminTokenFile, `${adminToken}\n`, { mode: 0o600 });

    let claude2Authed = false;
    const fakeAdapter: ProviderAdapter = {
      name: "fake-cli-gw-verify",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "claude-max-2", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async (acc) => {
        if (acc.id === "claude-max-2" && !claude2Authed) {
          return { ok: false, error: "Not logged in" };
        }
        return {
          ok: true,
          quota: {
            capturedAt: iso(NOW),
            source: "cli_rpc",
            windows: [],
          },
        };
      },
    };

    const gw = await startGateway({
      port: 0,
      headraceHome: home,
      setupHomeDir: userHome,
      accounts: makeCliPool(userHome),
      adapters: new AdapterRegistry([fakeAdapter]),
      authToken,
      adminToken,
      collectLocalTelemetryFn: async () => makeCliTelemetry(userHome, claude2Authed),
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. status --gateway --refresh --json
    const gwStatus = createCapturingIo();
    expect(
      await runCli(
        [
          "auth",
          "status",
          "--home",
          home,
          "--gateway",
          gw.url,
          "--auth-token-file",
          authTokenFile,
          "--refresh",
          "--json",
        ],
        gwStatus.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(0);
    const parsedGwStatus = JSON.parse(gwStatus.out.join("\n")) as AuthHealthSupervisorReport;
    expect(parsedGwStatus.schemaVersion).toBe(1);
    expect(parsedGwStatus.entries.some((e) => e.accountId === "claude-max-2")).toBe(true);

    // 2. guide --gateway
    const gwGuide = createCapturingIo();
    expect(
      await runCli(
        [
          "auth",
          "guide",
          "claude-max-2",
          "--home",
          home,
          "--gateway",
          gw.url,
          "--auth-token-file",
          authTokenFile,
        ],
        gwGuide.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(0);
    expect(gwGuide.out.join("\n")).toContain(
      "CLAUDE_CONFIG_DIR=~/.claude-account2 claude auth login",
    );

    // 3. verify --gateway without admin token fails with 403 and never leaks tokens
    const noAdminVerify = createCapturingIo();
    expect(
      await runCli(
        ["auth", "verify", "--home", home, "--gateway", gw.url, "--auth-token-file", authTokenFile],
        noAdminVerify.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(1);
    expect(noAdminVerify.err.join("\n")).not.toContain(authToken);

    // 4. verify --gateway with loopback auth + admin token clears claude-max-2 once re-authed
    claude2Authed = true;
    const gwVerify = createCapturingIo();
    expect(
      await runCli(
        [
          "auth",
          "verify",
          "--home",
          home,
          "--gateway",
          gw.url,
          "--auth-token-file",
          authTokenFile,
          "--admin-token-file",
          adminTokenFile,
          "--json",
        ],
        gwVerify.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(0);
    const parsedGwVerify = JSON.parse(gwVerify.out.join("\n")) as {
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(parsedGwVerify.clearedAccountIds).toEqual(["claude-max-2"]);
    expect(parsedGwVerify.report.entries.find((e) => e.accountId === "claude-max-2")?.status).toBe(
      "healthy",
    );
    expect(
      parsedGwVerify.report.entries.find((e) => e.accountId === "claude-disabled")?.status,
    ).toBe("offline");

    // 5. Refuses sending token files to non-loopback HTTPS URL
    const remoteIo = createCapturingIo();
    expect(
      await runCli(
        [
          "auth",
          "status",
          "--gateway",
          "https://remote.example.com",
          "--auth-token-file",
          authTokenFile,
        ],
        remoteIo.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(1);
    expect(remoteIo.err.join("\n").toLowerCase()).toContain("non-loopback");

    // 6. Does NOT attach env tokens to non-loopback URL
    let capturedHeaders: Record<string, string> | undefined;
    const remoteEnvIo = createCapturingIo();
    expect(
      await runCli(
        ["auth", "status", "--gateway", "https://remote.example.com", "--json"],
        remoteEnvIo.io,
        {
          watchEnv: {
            HOME: userHome,
            HEADRACE_GATEWAY_TOKEN: authToken,
            HEADRACE_ADMIN_TOKEN: adminToken,
          },
          fetch: async (_url, init) => {
            capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                capturedAt: iso(NOW),
                summary: {
                  total: 0,
                  healthy: 0,
                  expiring_soon: 0,
                  auth_expired: 0,
                  degraded: 0,
                  no_models: 0,
                  offline: 0,
                  actionRequiredCount: 0,
                },
                entries: [],
                advisories: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
      ),
    ).toBe(0);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedHeaders?.["x-headrace-admin-token"]).toBeUndefined();
  });

  it("preserves legacy headrace auth health --json and headrace auth login --dry-run --json", async () => {
    const home = makeTempDir("headrace-cli-v17-legacy-");
    const userHome = makeTempDir("headrace-cli-v17-legacy-user-");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeCliPool(userHome));

    // Legacy `headrace auth health --json` still returns { diagnostics, providerMultipliers }
    const healthIo = createCapturingIo();
    expect(await runCli(["auth", "health", "--home", home, "--json"], healthIo.io)).toBe(0);
    const healthParsed = JSON.parse(healthIo.out.join("\n")) as {
      diagnostics: Array<{ accountId: string }>;
      providerMultipliers: Record<string, number>;
    };
    expect(Array.isArray(healthParsed.diagnostics)).toBe(true);
    expect(healthParsed.diagnostics.some((d) => d.accountId === "claude-max-1")).toBe(true);
    expect(typeof healthParsed.providerMultipliers).toBe("object");

    // Legacy `headrace auth login <id> --dry-run --json` stays intact
    const loginIo = createCapturingIo();
    expect(
      await runCli(
        ["auth", "login", "claude-max-1", "--dry-run", "--home", home, "--json"],
        loginIo.io,
      ),
    ).toBe(0);
    const loginParsed = JSON.parse(loginIo.out.join("\n")) as {
      dryRun: boolean;
      accountId: string;
      adapterKind: string;
    };
    expect(loginParsed.dryRun).toBe(true);
    expect(loginParsed.accountId).toBe("claude-max-1");
    expect(loginParsed.adapterKind).toBe("claude_cli");
  });

  it("offline verify clears stale tokenExpiresAt, preserves freshly probed quota/trajectories past resetAtMs in auth-state.json, and scrubs clearedAccountIds", async () => {
    const home = makeTempDir("headrace-cli-v17-stale-traj-");
    const userHome = "/Users/alice";
    const syntheticHrId = ["hr", "CliUnsafeId123456"].join("_");
    const store = new HeadraceStore(home);
    store.initDirs();

    const pool: AccountRecord[] = [
      {
        id: "claude-max-2",
        label: "Claude Max #2",
        provider: "anthropic",
        planName: "claude-max-20x",
        billingKind: "subscription",
        adapterKind: "claude_cli",
        configDir: path.join(userHome, ".claude-account2"),
        models: ["claude-opus-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        tokenExpiresAt: iso(NOW - 2 * HOUR_MS),
        reliabilityScore: 0.4,
        quota: { capturedAt: iso(NOW - HOUR_MS), source: "local_telemetry", windows: [] },
      },
      {
        id: "alice1",
        label: "alice1",
        provider: "openai",
        planName: "chatgpt-pro",
        billingKind: "subscription",
        adapterKind: "codex_cli",
        models: ["gpt-5.3-codex"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        tokenExpiresAt: iso(NOW - HOUR_MS),
        reliabilityScore: 0.4,
        quota: { capturedAt: iso(NOW - HOUR_MS), source: "local_telemetry", windows: [] },
      },
      {
        id: syntheticHrId,
        label: syntheticHrId,
        provider: "google",
        planName: "gemini-pro",
        billingKind: "subscription",
        adapterKind: "gemini_cli",
        models: ["gemini-2.5-pro"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "auth_expired",
        reliabilityScore: 0.4,
        quota: { capturedAt: iso(NOW - HOUR_MS), source: "local_telemetry", windows: [] },
      },
    ];
    store.savePool(pool);

    const freshFutureExp = iso(NOW + 12 * HOUR_MS);
    const fakeAdapter: ProviderAdapter = {
      name: "fake-cli-stale-traj",
      supports: () => true,
      complete: async () => ({
        ok: false,
        error: { accountId: "claude-max-2", provider: "anthropic", message: "unused" },
      }),
      probeQuota: async (acc) => ({
        ok: true,
        ...(acc.id === "alice1" ? { tokenExpiresAt: freshFutureExp } : {}),
        quota: {
          capturedAt: iso(NOW),
          source: "cli_rpc",
          windows: [
            {
              kind: "weekly",
              remainingFraction: 0.88,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: iso(NOW + 5 * DAY_MS),
            },
          ],
        },
      }),
    };

    const verifyIo = createCapturingIo();
    const exitCode = await runCli(["auth", "verify", "--home", home, "--json"], verifyIo.io, {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      adapters: new AdapterRegistry([fakeAdapter]),
      collectLocalTelemetry: async () => ({
        capturedAt: iso(NOW),
        providers: [],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        usageByRepo: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      }),
    });

    expect(exitCode).toBe(0);
    const rawStdout = verifyIo.out.join("\n");
    expect(rawStdout.toLowerCase()).not.toContain("alice1");
    expect(rawStdout.toLowerCase()).not.toContain("alice");
    expect(rawStdout).not.toContain(syntheticHrId);

    const parsed = JSON.parse(rawStdout) as {
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(parsed.clearedAccountIds).toEqual(["claude-max-2", "account-2", "account-3"]);

    // claude-max-2 stale past tokenExpiresAt cleared -> status healthy & authenticated=true
    const claudeEntry = parsed.report.entries.find((e) => e.accountId === "claude-max-2");
    expect(claudeEntry?.status).toBe("healthy");
    expect(claudeEntry?.authenticated).toBe(true);
    expect(claudeEntry?.tokenExpiresAt).toBeUndefined();

    // alice1 (projected as account-2) received fresh probe.tokenExpiresAt -> preserved
    const aliceEntry = parsed.report.entries.find((e) => e.accountId === "account-2");
    expect(aliceEntry?.status).toBe("healthy");
    expect(aliceEntry?.tokenExpiresAt).toBe(freshFutureExp);

    // Persisted pool.json reflects cleared stale tokenExpiresAt and copied fresh tokenExpiresAt
    const diskPool = store.loadPool();
    expect(diskPool.find((a) => a.id === "claude-max-2")?.tokenExpiresAt).toBeUndefined();
    expect(diskPool.find((a) => a.id === "alice1")?.tokenExpiresAt).toBe(freshFutureExp);

    // Persisted auth-state.json preserves freshly probed quota + trajectory past resetAtMs!
    const savedAuth = store.loadAuthState();
    expect(savedAuth?.resetAtMs?.["claude-max-2"]).toBe(NOW);
    expect(savedAuth?.accounts["claude-max-2"]?.lastProbedAt).toBe(iso(NOW + 1));
    expect(savedAuth?.accounts["claude-max-2"]?.quota?.windows).toHaveLength(1);
    expect(savedAuth?.accounts["claude-max-2"]?.quota?.windows[0]?.remainingFraction).toBe(0.88);
    expect(savedAuth?.trajectories?.["claude-max-2"]?.weekly).toHaveLength(1);
    expect(savedAuth?.trajectories?.["claude-max-2"]?.weekly?.[0]?.timestampMs).toBe(NOW + 1);
  });

  it("does not synthesize or write demo pool on empty pool.json, scrubs invalid --gateway errors, and exits 1 on gateway verify --account <unknown>", async () => {
    const emptyHome = makeTempDir("headrace-cli-v17-empty-");
    const userHome = makeTempDir("headrace-cli-v17-empty-user-");
    const store = new HeadraceStore(emptyHome);

    const discoveredOnlyTelemetry: LocalTelemetrySnapshot = {
      capturedAt: iso(NOW),
      providers: [
        {
          provider: "anthropic",
          adapterKind: "claude_cli",
          accountId: "claude-code-primary",
          label: "Claude Code Local",
          installed: true,
          authenticated: true,
          useHostHome: true,
          models: ["claude-opus-4-6"],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      usageByRepo: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const offlineDeps = {
      nowMs: () => NOW,
      watchEnv: { HOME: userHome },
      collectLocalTelemetry: async () => discoveredOnlyTelemetry,
    };

    // 1. Offline status on empty pool shows ONLY discovered local telemetry (no 5 demo accounts)
    const statusIo = createCapturingIo();
    expect(
      await runCli(["auth", "status", "--home", emptyHome, "--json"], statusIo.io, offlineDeps),
    ).toBe(0);
    const statusReport = JSON.parse(statusIo.out.join("\n")) as AuthHealthSupervisorReport;
    expect(statusReport.summary.total).toBe(1);
    expect(statusReport.entries.map((e) => e.accountId)).toEqual(["claude-code-primary"]);
    expect(fs.existsSync(store.poolPath)).toBe(false);

    // 2. Offline verify on empty pool NEVER synthesizes or writes demo accounts to pool.json
    const verifyIo = createCapturingIo();
    expect(
      await runCli(["auth", "verify", "--home", emptyHome, "--json"], verifyIo.io, offlineDeps),
    ).toBe(0);
    const verifyParsed = JSON.parse(verifyIo.out.join("\n")) as {
      probed: number;
      clearedAccountIds: string[];
      report: AuthHealthSupervisorReport;
    };
    expect(verifyParsed.probed).toBe(0);
    expect(verifyParsed.clearedAccountIds).toEqual([]);
    expect(verifyParsed.report.summary.total).toBe(1);
    expect(verifyParsed.report.entries.map((e) => e.accountId)).toEqual(["claude-code-primary"]);
    expect(fs.existsSync(store.poolPath)).toBe(false);

    // 3. Invalid --gateway URL error is scrubbed before printing to stderr
    const badGwIo = createCapturingIo();
    const synthTok = ["sk", "ant", "SyntheticBadUrl123456"].join("-");
    expect(
      await runCli(["auth", "status", "--gateway", `file:///Users/alice/${synthTok}`], badGwIo.io, {
        watchEnv: { HOME: "/Users/alice" },
      }),
    ).toBe(1);
    const badGwErr = badGwIo.err.join("\n");
    expect(badGwErr).not.toContain("/Users/alice");
    expect(badGwErr).not.toContain(synthTok);

    // 4. Gateway `verify --account <unknown>` exits 1 consistently with offline verify & gateway status
    const gwHome = makeTempDir("headrace-cli-v17-gw-unk-");
    const gw = await startGateway({
      port: 0,
      headraceHome: gwHome,
      setupHomeDir: userHome,
      accounts: makeCliPool(userHome),
      collectLocalTelemetryFn: async () => makeCliTelemetry(userHome, true),
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const unknownVerifyIo = createCapturingIo();
    expect(
      await runCli(
        ["auth", "verify", "--account", "nonexistent-acct", "--gateway", gw.url],
        unknownVerifyIo.io,
        { watchEnv: { HOME: userHome } },
      ),
    ).toBe(1);
    expect(unknownVerifyIo.err.join("\n")).toContain("nonexistent-acct");
  });
});
