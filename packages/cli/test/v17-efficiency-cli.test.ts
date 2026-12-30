import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type EfficiencyReport,
  HeadraceStore,
  type LocalTelemetrySnapshot,
  createDemoPool,
} from "@headrace/core";
import { type RunningGateway, startGateway } from "@headrace/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:00:00.000Z");
const HOUR_MS = 3_600_000;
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

function makeCliTelemetry(windowHours = 24): LocalTelemetrySnapshot {
  return {
    capturedAt: iso(NOW),
    providers: [],
    activeSessions: [],
    stalledSessions: [],
    usageByModel: [
      {
        provider: "anthropic",
        accountLabel: "Claude Max #1",
        model: "claude-opus-4-6",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 900_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 3.1,
        turns: 10,
        windowHours,
      },
      {
        provider: "openai",
        accountLabel: "Codex Pro",
        model: "gpt-5.3-codex",
        inputTokens: 400_000,
        outputTokens: 40_000,
        cacheReadTokens: 50_000,
        cacheCreationTokens: 50_000,
        estimatedCostUsd: 2.5,
        turns: 6,
        windowHours,
      },
    ],
    usageByRepo: [
      {
        repo: "/Users/alice/projects/headrace",
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 900_000,
        cacheCreationTokens: 50_000,
        totalTokens: 1_070_000,
        estimatedCostUsd: 3.1,
        turns: 10,
        sessions: 2,
        activeSessions: 1,
        stalledSessions: 0,
        providers: ["anthropic", "openai"],
        topModels: ["claude-opus-4-6", "gpt-5.3-codex"],
        byProvider: [],
      },
    ],
    totalEstimatedCostUsd: 5.6,
    ollamaModels: [],
    ollamaLoadedModels: [],
    advisories: [],
  };
}

describe("v1.7.0 Pillar 3 CLI: headrace efficiency", () => {
  it("supports offline --hours 24 human output, --hours 168 --json, ledger & audit tail sticky fallback, and --help", async () => {
    const tmpRoot = makeTempDir("headrace-v17-eff-cli-offline-");
    const home = path.join(tmpRoot, "headrace-home");
    const store = new HeadraceStore(home);
    store.initDirs();
    store.savePool(createDemoPool(NOW));

    // Seed spillover ledger + route audit entries
    store.appendLedgerEntry({
      timestamp: iso(NOW - 2 * HOUR_MS),
      accountId: "claude-max-1",
      accountLabel: "Claude Max #1",
      provider: "anthropic",
      billingKind: "subscription",
      modelId: "claude-opus-4-6",
      taskClass: "backend_implementation",
      promptTokens: 80_000,
      completionTokens: 20_000,
      totalTokens: 100_000,
      spilloverUrgency: 0.7,
      paceRatio: 1.3,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 2.5,
    });
    store.appendAudit({
      timestamp: iso(NOW - HOUR_MS),
      kind: "route",
      summary: "new",
      payload: { modelId: "claude-opus-4-6", stickyHit: false, stickySwitched: false },
    });
    store.appendAudit({
      timestamp: iso(NOW - 30 * 60_000),
      kind: "route",
      summary: "hit",
      payload: { modelId: "claude-opus-4-6", stickyHit: true, stickySwitched: false },
    });
    store.appendAudit({
      timestamp: iso(NOW - 10 * 60_000),
      kind: "route",
      summary: "switch",
      payload: { modelId: "claude-opus-4-6", stickyHit: false, stickySwitched: true },
    });

    const observedHours: number[] = [];
    const deps = {
      nowMs: () => NOW,
      watchEnv: { HOME: tmpRoot },
      collectLocalTelemetry: async (opts?: { windowHours?: number }) => {
        observedHours.push(opts?.windowHours ?? 24);
        return makeCliTelemetry(opts?.windowHours ?? 24);
      },
    };

    // 1. --help
    const helpCap = createCapturingIo();
    expect(await runCli(["efficiency", "--help"], helpCap.io, deps)).toBe(0);
    expect(helpCap.out.join("\n")).toContain("headrace efficiency");

    // 2. Human output (--hours 24)
    const humanCap = createCapturingIo();
    const humanCode = await runCli(
      ["efficiency", "--hours", "24", "--home", home],
      humanCap.io,
      deps,
    );
    expect(humanCode).toBe(0);
    const humanText = humanCap.out.join("\n");
    expect(humanText).toContain("Headrace Prompt-Cache & Token Efficiency (last 24h)");
    expect(humanText).toContain("Cache Hit Rate:");
    expect(humanText).toContain("Net Cache Savings:");
    expect(humanText).toContain("Sticky Routing:");
    expect(humanText).toContain("source: audit_tail");
    expect(humanText).toContain("Gateway Ledger:");
    expect(humanText).toContain("claude-opus-4-6");
    expect(humanText).not.toContain("/Users/alice");
    expect(humanText).not.toContain("\u001b");
    expect(humanText).not.toContain("\u009b");

    // 3. JSON output (--hours 168 --json)
    const jsonCap = createCapturingIo();
    const jsonCode = await runCli(
      ["efficiency", "--hours", "168", "--json", "--home", home],
      jsonCap.io,
      deps,
    );
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonCap.out.join("\n")) as EfficiencyReport;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.hours).toBe(168);
    expect(parsed.totals.ledgerRoutedTokens).toBe(100_000);
    expect(parsed.totals.ledgerAvoidedPaygUsd).toBe(2.5);
    expect(parsed.stickyRouting.source).toBe("audit_tail");
    expect(parsed.stickyRouting.stickyHits).toBe(1);
    expect(parsed.stickyRouting.stickySwitches).toBe(1);
    expect(observedHours).toEqual([24, 168]);
  });

  it("supports --gateway mode with --auth-token-file, --refresh, loopback-only auth, redirect:error, and error scrubbing", async () => {
    const tmpRoot = makeTempDir("headrace-v17-eff-cli-gw-");
    const home = path.join(tmpRoot, "headrace-home");
    const vaultDir = path.join(home, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    const authToken = "a".repeat(64);
    const tokenFile = path.join(vaultDir, "gateway-auth.token");
    fs.writeFileSync(tokenFile, `${authToken}\n`, { mode: 0o600 });

    const observed: Array<{ windowHours?: number }> = [];
    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      setupHomeDir: tmpRoot,
      accounts: createDemoPool(NOW),
      authToken,
      nowMs: () => NOW,
      collectLocalTelemetryFn: async (opts) => {
        observed.push({ windowHours: opts?.windowHours });
        return makeCliTelemetry(opts?.windowHours ?? 24);
      },
    });
    openGateways.push(gw);

    // 1. Live loopback gateway with --hours 48 --refresh --json
    const gwCap = createCapturingIo();
    const gwCode = await runCli(
      [
        "efficiency",
        "--hours",
        "48",
        "--refresh",
        "--json",
        "--gateway",
        gw.url,
        "--auth-token-file",
        tokenFile,
      ],
      gwCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(gwCode).toBe(0);
    const gwJson = JSON.parse(gwCap.out.join("\n")) as EfficiencyReport;
    expect(gwJson.hours).toBe(48);
    expect(gwJson.byTool.map((t) => t.key)).toEqual(["claude", "codex"]);
    expect(observed).toEqual([{ windowHours: 48 }]);

    // 2. Missing --auth-token-file fails closed with exit 1
    const badFileCap = createCapturingIo();
    const badFileCode = await runCli(
      ["efficiency", "--gateway", gw.url, "--auth-token-file", path.join(tmpRoot, "missing.token")],
      badFileCap.io,
      { watchEnv: { HOME: tmpRoot } },
    );
    expect(badFileCode).toBe(1);
    expect(badFileCap.err.join("\n")).not.toContain(authToken);

    // 3. Non-loopback gateway NEVER attaches auth header (even with env token!), enforces redirect: "error",
    //    passes timeout AbortSignal, and scrubs leaked tokens/paths/ANSI from gateway error responses!
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: string | undefined;
    let capturedSignal: AbortSignal | null | undefined;
    const synHr = ["hrgw", "SyntheticLeakToken12345"].join("_");
    const remoteCap = createCapturingIo();
    const remoteCode = await runCli(
      ["efficiency", "--hours", "24", "--gateway", "https://remote.example.com", "--home", home],
      remoteCap.io,
      {
        watchEnv: { HOME: tmpRoot, HEADRACE_GATEWAY_TOKEN: authToken },
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          capturedHeaders = init?.headers as Record<string, string> | undefined;
          capturedRedirect = init?.redirect;
          capturedSignal = init?.signal;
          return new Response(
            JSON.stringify({
              error: `\u001b[31mGateway error ${authToken} ${synHr} at ${tmpRoot}/vault\u001b[0m`,
            }),
            { status: 500, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    );
    expect(remoteCode).toBe(1);
    expect(capturedHeaders?.authorization).toBeUndefined();
    expect(capturedRedirect).toBe("error");
    expect(capturedSignal).toBeDefined();
    const errText = remoteCap.err.join("\n");
    expect(errText).not.toContain(authToken);
    expect(errText).not.toContain(synHr);
    expect(errText).not.toContain(tmpRoot);
    expect(errText).not.toContain("\u001b");

    // 4. Non-loopback gateway with --auth-token-file pointing OUTSIDE $HEADRACE_HOME/vault/
    //    MUST fail closed with exit 1 without issuing any HTTP request or leaking token/path!
    const outsideToken = "b".repeat(64);
    const outsideTokenFile = path.join(tmpRoot, "outside-auth.token");
    fs.writeFileSync(outsideTokenFile, `${outsideToken}\n`, { mode: 0o600 });
    let nonLoopbackFetchCalled = false;
    const nonLoopbackTokenCap = createCapturingIo();
    const nonLoopbackTokenCode = await runCli(
      [
        "efficiency",
        "--gateway",
        "https://remote.example.com",
        "--auth-token-file",
        outsideTokenFile,
        "--home",
        home,
      ],
      nonLoopbackTokenCap.io,
      {
        watchEnv: { HOME: tmpRoot },
        fetch: (async () => {
          nonLoopbackFetchCalled = true;
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    );
    expect(nonLoopbackTokenCode).toBe(1);
    expect(nonLoopbackFetchCalled).toBe(false);
    const nonLoopbackErr = nonLoopbackTokenCap.err.join("\n");
    expect(nonLoopbackErr).toContain("non-loopback");
    expect(nonLoopbackErr).not.toContain(outsideToken);
    expect(nonLoopbackErr).not.toContain(tmpRoot);
  });

  it("exits 1 on invalid --hours, unknown flags, unexpected positionals, or invalid --gateway URLs and scrubs validateUpstreamBaseUrl errors", async () => {
    const tmpRoot = makeTempDir("headrace-v17-eff-cli-invalid-");
    const home = path.join(tmpRoot, "headrace-home");

    const invalidInvocations: string[][] = [
      ["efficiency", "--hours", "0", "--home", home],
      ["efficiency", "--hours", "721", "--home", home],
      ["efficiency", "--hours", "24.5", "--home", home],
      ["efficiency", "--hours", "-10", "--home", home],
      ["efficiency", "--hours", "abc", "--home", home],
      ["efficiency", "--hours", "--home", home],
      ["efficiency", "--unknown-flag", "--home", home],
      ["efficiency", "extra-positional", "--home", home],
      ["efficiency", "--gateway", "javascript:alert(1)", "--home", home],
      ["efficiency", "--refresh=yes", "--home", home],
      ["efficiency", "--json=yes", "--home", home],
    ];

    for (const argv of invalidInvocations) {
      const cap = createCapturingIo();
      const code = await runCli(argv, cap.io, { watchEnv: { HOME: tmpRoot } });
      expect(code, `expected exit 1 for: headrace ${argv.join(" ")}`).toBe(1);
      expect(cap.err.length).toBeGreaterThan(0);
    }

    // Verify validateUpstreamBaseUrl errors are scrubbed of tokens and host OS usernames
    const fakeUser = "zelda-operator";
    const synSk = ["sk", "ant", "SyntheticBadGwHost99"].join("-");
    const badGwTokenCap = createCapturingIo();
    const badGwTokenCode = await runCli(
      ["efficiency", "--gateway", `http://${synSk}.example:7842`, "--home", home],
      badGwTokenCap.io,
      { watchEnv: { HOME: `/Users/${fakeUser}` } },
    );
    expect(badGwTokenCode).toBe(1);
    const badGwTokenErr = badGwTokenCap.err.join("\n");
    expect(badGwTokenErr).toContain("Refusing insecure upstream protocol");
    expect(badGwTokenErr.toLowerCase()).not.toContain(synSk.toLowerCase());

    const badGwUserCap = createCapturingIo();
    const badGwUserCode = await runCli(
      ["efficiency", "--gateway", `http://${fakeUser}.internal:7842`, "--home", home],
      badGwUserCap.io,
      { watchEnv: { HOME: `/Users/${fakeUser}` } },
    );
    expect(badGwUserCode).toBe(1);
    const badGwUserErr = badGwUserCap.err.join("\n");
    expect(badGwUserErr).toContain("Refusing insecure upstream protocol");
    expect(badGwUserErr).not.toContain(fakeUser);
  });
});
