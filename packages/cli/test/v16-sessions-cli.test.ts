import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  type UnifiedSessionRecord,
  type UnifiedSessionsReport,
} from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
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

function makeCliPool(): AccountRecord[] {
  return [
    {
      id: "claude-max-1",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max1",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 3,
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
            remainingFraction: 0.5,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 2 * DAY_MS),
          },
        ],
      },
    },
    {
      id: "claude-max-2",
      label: "Claude Max #2",
      provider: "anthropic",
      planName: "claude-max-20x",
      planGroup: "anthropic:sub-max2",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      models: ["claude-opus-4-6"],
      maxConcurrency: 3,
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
            remainingFraction: 0.96,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 4 * HOUR_MS),
          },
          {
            kind: "burst_5h",
            remainingFraction: 0.95,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: iso(NOW + 3 * HOUR_MS),
          },
        ],
      },
    },
    {
      id: "codex-host",
      label: "Codex (Host)",
      provider: "openai",
      planName: "chatgpt-pro",
      planGroup: "openai:sub-codex1",
      billingKind: "subscription",
      adapterKind: "codex_cli",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: iso(NOW),
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * DAY_MS,
            resetsAt: iso(NOW + 5 * DAY_MS),
          },
        ],
      },
    },
  ];
}

function makeCliTelemetry(): LocalTelemetrySnapshot {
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
        planGroup: "anthropic:sub-max1",
        models: ["claude-opus-4-6"],
        windows: [],
        activeSessions: [],
        usage: [],
        advisories: [],
      },
    ],
    activeSessions: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        sessionId: "cli-claude-1",
        pid: 7001,
        cwd: "/Users/alice/projects/headrace",
        model: "claude-opus-4-6",
        status: "active",
        updatedAt: iso(NOW - 2 * MINUTE_MS),
        source: "claude_sessions",
      },
      {
        provider: "google",
        accountLabel: "Gemini CLI (Host)",
        sessionId: "cli-gemini-1",
        cwd: "/Users/alice/projects/payments",
        model: "gemini-2.5-pro",
        status: "active",
        updatedAt: iso(NOW - 30 * MINUTE_MS),
        source: "gemini_cli",
      },
    ],
    stalledSessions: [
      {
        sessionId: "cli-codex-stalled",
        tool: "codex",
        cwd: "/Users/alice/projects/headrace",
        lastActivityAt: iso(NOW - 4 * MINUTE_MS),
        stopReason: "rate_limit_burst",
        detail: "Burst limit hit in /Users/alice/projects/headrace for alice@example.com",
      },
    ],
    usageByModel: [],
    usageByRepo: [
      {
        repo: "headrace",
        inputTokens: 50_000,
        outputTokens: 10_000,
        totalTokens: 60_000,
        estimatedCostUsd: 0.72,
        turns: 6,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 1,
        providers: ["anthropic", "openai"],
        topModels: ["claude-opus-4-6"],
        byProvider: [
          { provider: "anthropic", turns: 4, totalTokens: 40_000, estimatedCostUsd: 0.5 },
          { provider: "openai", turns: 2, totalTokens: 20_000, estimatedCostUsd: 0.22 },
        ],
      },
    ],
    totalEstimatedCostUsd: 0.72,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.6.0 Pillar 2 CLI: headrace sessions [list|show]", () => {
  it("supports offline list/show with --status, --tool, --repo, --json, and zero-ANSI / zero-PII output", async () => {
    const tmpRoot = makeTempDir("headrace-v16-cli-offline-");
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(makeCliPool());

    const commonDeps = {
      nowMs: () => NOW,
      watchEnv: { HOME: tmpRoot },
      antigravityBrainRoots: [] as string[],
      collectLocalTelemetry: async () => makeCliTelemetry(),
    };

    // 1. Default table list
    const listCap = createCapturingIo();
    const listCode = await runCli(["sessions", "--home", home], listCap.io, commonDeps);
    expect(listCode).toBe(0);
    const listText = listCap.out.join("\n");
    expect(listText).toContain("STALLED");
    expect(listText).toContain("cli-claude-1");
    expect(listText).toContain("cli-codex-stalled");
    expect(listText).toContain("cli-gemini-1");
    expect(listText).not.toContain("/Users/alice");
    expect(listText).not.toContain("alice@example.com");
    expect(listText).not.toContain("\u001b");
    expect(listText).not.toContain("\u009b");

    // 2. JSON filtered list (--status active --tool gemini --repo payments)
    const filteredCap = createCapturingIo();
    const filteredCode = await runCli(
      [
        "sessions",
        "list",
        "--status",
        "active",
        "--tool",
        "gemini",
        "--repo",
        "payments",
        "--home",
        home,
        "--json",
      ],
      filteredCap.io,
      commonDeps,
    );
    expect(filteredCode).toBe(0);
    const filteredJson = JSON.parse(filteredCap.out.join("\n")) as UnifiedSessionsReport;
    expect(filteredJson.sessions.map((s) => s.sessionId)).toEqual(["cli-gemini-1"]);
    expect(filteredJson.sessions[0]?.idle).toBe(true);

    // 3. show <id> (human & --json)
    const showCap = createCapturingIo();
    const showCode = await runCli(
      ["sessions", "show", "cli-claude-1", "--home", home],
      showCap.io,
      commonDeps,
    );
    expect(showCode).toBe(0);
    const showText = showCap.out.join("\n");
    expect(showText).toContain("Session:         cli-claude-1");
    expect(showText).toContain("Handoff Target:  Claude Max #2");
    expect(showText).toContain("Handoff Command: headrace handoff cli-claude-1");

    const showJsonCap = createCapturingIo();
    const showJsonCode = await runCli(
      ["sessions", "show", "cli-codex-stalled", "--home", home, "--json"],
      showJsonCap.io,
      commonDeps,
    );
    expect(showJsonCode).toBe(0);
    const showJson = JSON.parse(showJsonCap.out.join("\n")) as {
      capturedAt: string;
      session: UnifiedSessionRecord;
    };
    expect(showJson.session.sessionId).toBe("cli-codex-stalled");
    expect(showJson.session.state).toBe("stalled");
    expect(showJson.session.handoffTarget?.planGroup).not.toBe("openai:sub-codex1");

    // 4. show unknown session -> exit 1
    const missCap = createCapturingIo();
    expect(
      await runCli(["sessions", "show", "no-such-session", "--home", home], missCap.io, commonDeps),
    ).toBe(1);
    expect(missCap.err.join("\n")).toContain("not found");
  });

  it("supports --gateway mode with --auth-token-file, fail-closed token errors, non-loopback vault suppression, redirect:error, and token scrubbing", async () => {
    const tmpRoot = makeTempDir("headrace-v16-cli-gw-");
    const home = path.join(tmpRoot, "headrace-home");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authToken = "e".repeat(64);
    const tokenFile = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(tokenFile, `${authToken}\n`, { mode: 0o600 });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      setupHomeDir: tmpRoot,
      antigravityBrainRoots: [],
      accounts: makeCliPool(),
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async () => makeCliTelemetry(),
    });
    openGateways.push(gw);

    // 1. Live gateway list with filters + --json
    const listCap = createCapturingIo();
    const listCode = await runCli(
      [
        "sessions",
        "list",
        "--status",
        "stalled",
        "--tool",
        "codex",
        "--repo",
        "headrace",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenFile,
        "--json",
      ],
      listCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(listCode).toBe(0);
    const listJson = JSON.parse(listCap.out.join("\n")) as UnifiedSessionsReport;
    expect(listJson.sessions.map((s) => s.sessionId)).toEqual(["cli-codex-stalled"]);

    // 2. Live gateway show <id>
    const showCap = createCapturingIo();
    const showCode = await runCli(
      [
        "sessions",
        "show",
        "cli-claude-1",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenFile,
        "--json",
      ],
      showCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(showCode).toBe(0);
    const showJson = JSON.parse(showCap.out.join("\n")) as {
      capturedAt: string;
      session: UnifiedSessionRecord;
    };
    expect(showJson.session.sessionId).toBe("cli-claude-1");
    expect(showJson.session.handoffTarget?.accountId).toBe("claude-max-2");

    // 3. Fail-closed missing --auth-token-file -> exit 1
    const badFileCap = createCapturingIo();
    const badFileCode = await runCli(
      [
        "sessions",
        "--gateway",
        gw.url,
        "--auth-token-file",
        path.join(tmpRoot, "does-not-exist.token"),
      ],
      badFileCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(badFileCode).toBe(1);
    expect(badFileCap.err.join("\n")).not.toContain(authToken);

    // 4. Non-loopback gateway suppresses local vault token AND enforces redirect: "error" + token scrubbing on error!
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: string | undefined;
    const remoteCap = createCapturingIo();
    const remoteCode = await runCli(
      ["sessions", "--gateway", "https://remote.example.com", "--home", home],
      remoteCap.io,
      {
        watchEnv: { HOME: tmpRoot },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          capturedHeaders = init?.headers as Record<string, string> | undefined;
          capturedRedirect = init?.redirect;
          return new Response(
            JSON.stringify({
              error: `Upstream rejected token ${authToken} and hrgw_secret_12345678 at ${tmpRoot}/secret`,
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    );
    expect(remoteCode).toBe(1);
    // Local vault token MUST NOT be attached to non-loopback host!
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedRedirect).toBe("error");
    // Error output MUST scrub raw tokens and local home paths!
    const errText = remoteCap.err.join("\n");
    expect(errText).not.toContain(authToken);
    expect(errText).not.toContain("hrgw_secret_12345678");
    expect(errText).not.toContain(tmpRoot);

    // 5. Explicit token echo in error is scrubbed via active token list!
    const scrubCap = createCapturingIo();
    const customToken = "custom_non_hex_secret_token_xyz987654";
    const customTokenFile = path.join(vaultDir, "custom.token");
    fs.writeFileSync(customTokenFile, `${customToken}\n`, { mode: 0o600 });
    const scrubCode = await runCli(
      ["sessions", "--gateway", gw.url, "--auth-token-file", customTokenFile],
      scrubCap.io,
      {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () => {
          throw new Error(`Connection failed with ${customToken}`);
        }) as typeof fetch,
      },
    );
    expect(scrubCode).toBe(1);
    expect(scrubCap.err.join("\n")).not.toContain(customToken);
    expect(scrubCap.err.join("\n")).toContain("[REDACTED]");
  });

  it("exits 1 on invalid flags, invalid filter values, bad subcommands, and unsafe session IDs", async () => {
    const tmpRoot = makeTempDir("headrace-v16-cli-invalid-");
    const home = path.join(tmpRoot, "headrace-home");

    const invalidInvocations: string[][] = [
      ["sessions", "--status", "bogus", "--home", home],
      ["sessions", "--tool", "cursor", "--home", home],
      ["sessions", "--repo", "../etc", "--home", home],
      ["sessions", "--repo", "/Users/alice/headrace", "--home", home],
      ["sessions", "--repo", "__proto__", "--home", home],
      ["sessions", "show", "--home", home],
      ["sessions", "show", "a", "b", "--home", home],
      ["sessions", "show", "../escape", "--home", home],
      ["sessions", "show", "__proto__", "--home", home],
      ["sessions", "show", "sess-1", "--status", "active", "--home", home],
      ["sessions", "unknown-sub", "--home", home],
      ["sessions", "--force", "--home", home],
      ["sessions", "--gateway", "javascript:alert(1)", "--home", home],
    ];

    for (const argv of invalidInvocations) {
      const cap = createCapturingIo();
      const code = await runCli(argv, cap.io, { watchEnv: { HOME: tmpRoot } });
      expect(code, `expected exit 1 for: headrace ${argv.join(" ")}`).toBe(1);
      expect(cap.err.length).toBeGreaterThan(0);
    }
  });
});
