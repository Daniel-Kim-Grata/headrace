import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  AuthBroker,
  type ExecFileFn,
  type FetchFn,
  HeadraceStore,
  QuotaTrajectoryTracker,
  collectHostInfraHealth,
  collectLocalTelemetry,
  projectSafeInfraHealth,
  scanStalledSessions,
  scanStalledSessionsAsync,
  syncLocalTelemetryToPool,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileDeep(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      // Restore permissions on any chmod-000 test files before cleanup
      try {
        const creds = path.join(dir, ".gemini", "oauth_creds.json");
        if (fs.existsSync(creds)) fs.chmodSync(creds, 0o600);
      } catch {
        // Ignore cleanup helper errors.
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("v0.9.0 live local telemetry extractors, PII scrubbing, pool sync, and host infra health", () => {
  it("collects all 5 providers with accurate dedup, bounded tailing, omitted reset synthesis, and zero PII/secret leaks", async () => {
    const fakeHome = makeTempDir("headrace-v09-home-");

    // ------------------------------------------------------------------
    // 1. Antigravity dual-brain fixture (including duplicate convId across both dirs!)
    // ------------------------------------------------------------------
    const agySharedConvLine = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: new Date(NOW - 3 * 60_000).toISOString(), // active (<10m)
      model: "gemini-4-neon-xhigh",
      input_tokens: 20_000,
      cache_read_tokens: 5_000,
      output_tokens: 1_200,
    });
    const agyCliOnlyLine = JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      created_at: new Date(NOW - 2 * HOUR_MS).toISOString(),
      model: "claude-opus-5-5-high",
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 800,
    });
    const agyStaleLine = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: new Date(NOW - 72 * HOUR_MS).toISOString(), // Outside 24h window!
      model: "gemini-4-neon-xhigh",
      input_tokens: 999_999,
      output_tokens: 999_999,
    });
    writeFileDeep(
      path.join(
        fakeHome,
        ".gemini/antigravity/brain/conv-shared/.system_generated/logs/transcript.jsonl",
      ),
      `${agySharedConvLine}\n${agyStaleLine}\n`,
    );
    // Same convId placed in antigravity-cli/brain must NOT double-count!
    writeFileDeep(
      path.join(
        fakeHome,
        ".gemini/antigravity-cli/brain/conv-shared/.system_generated/logs/transcript.jsonl",
      ),
      `${agySharedConvLine}\n`,
    );
    writeFileDeep(
      path.join(
        fakeHome,
        ".gemini/antigravity-cli/brain/conv-cli-only/.system_generated/logs/transcript.jsonl",
      ),
      `${agyCliOnlyLine}\n`,
    );

    // ------------------------------------------------------------------
    // 2. Claude Code multi-account fixture + symlinked projects/ dedup + .key ignore
    // ------------------------------------------------------------------
    const reset7dSec = Math.floor((NOW + 3 * DAY_MS) / 1000);
    const reset5hSec = Math.floor((NOW + 2 * HOUR_MS) / 1000);
    const claudeLines = [
      // Streaming chunk 1 (partial) for (msg_1, req_1)
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 30 * 60_000).toISOString(),
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
          },
        },
      }),
      // Streaming chunk 2 (FINAL — must replace chunk 1, not add to it!)
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 29 * 60_000).toISOString(),
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 100,
            output_tokens: 450,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
          },
        },
      }),
      // Synthetic row — MUST BE IGNORED!
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 28 * 60_000).toISOString(),
        requestId: "req_syn",
        message: {
          id: "msg_syn",
          model: "<synthetic>",
          usage: { input_tokens: 50_000, output_tokens: 50_000 },
        },
      }),
      // Authoritative cost-state row
      JSON.stringify({
        type: "cost-state",
        timestamp: new Date(NOW - 27 * 60_000).toISOString(),
        sessionId: "claude-sess-1",
        totalCostUSD: 1.2345,
        modelUsage: {
          "claude-opus-5-5": {
            inputTokens: 100,
            outputTokens: 450,
            cacheReadInputTokens: 1000,
            cacheCreationInputTokens: 500,
            costUSD: 1.2345,
          },
        },
      }),
      // 429 quotaLimits rows (both seven_day and five_hour in Unix seconds!)
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 20 * 60_000).toISOString(),
        isApiErrorMessage: true,
        quotaLimits: {
          status: "rejected",
          resetsAt: reset7dSec,
          rateLimitType: "seven_day",
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 10 * 60_000).toISOString(),
        isApiErrorMessage: true,
        quotaLimits: {
          five_hour: { status: "rejected", resetsAt: reset5hSec },
        },
      }),
    ];
    writeFileDeep(
      path.join(fakeHome, ".claude/projects/my-repo/session-a.jsonl"),
      `${claudeLines.join("\n")}\n`,
    );
    // Live PID & Dead PID session files + secret .key file that must NEVER be read
    writeFileDeep(
      path.join(fakeHome, ".claude/sessions/4242.json"),
      JSON.stringify({
        pid: 4242,
        sessionId: "live-claude-session",
        cwd: "/Users/dev/project",
        startedAt: NOW - 15 * 60_000,
        updatedAt: NOW - 60_000,
        status: "running",
      }),
    );
    writeFileDeep(
      path.join(fakeHome, ".claude/sessions/9999.json"),
      JSON.stringify({
        pid: 9999,
        sessionId: "dead-claude-session",
        status: "active",
      }),
    );
    writeFileDeep(
      path.join(fakeHome, ".claude/sessions/4242.abcdef.key"),
      JSON.stringify({ peerToken: "SUPER_SECRET_PEER_TOKEN_NEVER_LEAK" }),
    );

    // Second Claude profile whose projects/ is a SYMLINK to ~/.claude/projects (must NOT double count!)
    fs.mkdirSync(path.join(fakeHome, ".claude-account2"), { recursive: true });
    fs.symlinkSync(
      path.join(fakeHome, ".claude/projects"),
      path.join(fakeHome, ".claude-account2/projects"),
    );
    // Third Claude profile (.claude-account1) exists on disk but is signed out (exit 1 with JSON stdout)
    fs.mkdirSync(path.join(fakeHome, ".claude-account1"), { recursive: true });

    // ------------------------------------------------------------------
    // 3. OpenAI Codex fixture (>300 KiB rollout testing bounded 256 KiB tail + 16 KiB head!)
    // ------------------------------------------------------------------
    const codexResetPrimary = Math.floor((NOW + 4 * DAY_MS) / 1000);
    const codexResetSecondary = Math.floor((NOW + 3 * HOUR_MS) / 1000);
    const headLine = JSON.stringify({
      timestamp: new Date(NOW - 40 * 60_000).toISOString(),
      type: "session_meta",
      payload: {
        id: "codex-session-01",
        cwd: "/Users/dev/headrace",
        model: "gpt-6.3-astra",
      },
    });
    // Padding > 300 KiB so the file exceeds MAX_CODEX_TAIL_BYTES (256 KiB)
    const padLine = JSON.stringify({ type: "pad", text: "x".repeat(4000) });
    const padding = Array.from({ length: 80 }, () => padLine).join("\n");
    const tokenCountLine = JSON.stringify({
      timestamp: new Date(NOW - 2 * 60_000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "promax",
          primary: {
            used_percent: 23,
            window_minutes: 10080,
            resets_at: codexResetPrimary,
          },
          secondary: {
            used_percent: 40,
            window_minutes: 300,
            resets_at: codexResetSecondary,
          },
        },
        info: {
          total_token_usage: { total_tokens: 15_000 },
          last_token_usage: {
            input_tokens: 12_000,
            cached_input_tokens: 9_000,
            output_tokens: 600,
            reasoning_output_tokens: 150,
            total_tokens: 12_600,
          },
        },
      },
    });
    // Duplicate heartbeat with identical total_token_usage.total_tokens must NOT double-count!
    const dupHeartbeat = JSON.stringify({
      timestamp: new Date(NOW - 90_000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: null,
        info: {
          total_token_usage: { total_tokens: 15_000 },
          last_token_usage: {
            input_tokens: 12_000,
            cached_input_tokens: 9_000,
            output_tokens: 600,
            reasoning_output_tokens: 150,
          },
        },
      },
    });
    writeFileDeep(
      path.join(fakeHome, ".codex/sessions/2026/12/29/rollout-2026-12-29T17-00-00.jsonl"),
      `${headLine}\n${padding}\n${tokenCountLine}\n${dupHeartbeat}\n`,
    );
    writeFileDeep(
      path.join(fakeHome, ".codex/models_cache.json"),
      JSON.stringify({
        identity: {
          email: "codex-secret@example.com",
          account_uuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        },
        models: [
          { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra" },
          { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" },
        ],
      }),
    );

    // ------------------------------------------------------------------
    // 4. Gemini CLI fixture (oauth_creds.json chmod 000 proves strictly STAT-ONLY!)
    // ------------------------------------------------------------------
    const geminiCredsPath = path.join(fakeHome, ".gemini/oauth_creds.json");
    writeFileDeep(
      geminiCredsPath,
      JSON.stringify({
        access_token: "ya29.NEVER_READ_THIS_OAUTH_TOKEN",
        refresh_token: "1//NEVER_READ_THIS_REFRESH_TOKEN",
      }),
    );
    if (process.platform !== "win32") {
      fs.chmodSync(geminiCredsPath, 0o000);
    }
    writeFileDeep(
      path.join(fakeHome, ".gemini/tmp/proj-1/chats/session-2026-12-29.json"),
      JSON.stringify({
        sessionId: "gem-chat-1",
        startTime: new Date(NOW - 10 * 60_000).toISOString(),
        lastUpdated: new Date(NOW - 4 * 60_000).toISOString(),
        messages: [
          {
            timestamp: new Date(NOW - 4 * 60_000).toISOString(),
            model: "gemini-2.5-pro",
            tokens: { input: 8000, output: 1500, cached: 2000, thoughts: 300 },
          },
        ],
      }),
    );

    // ------------------------------------------------------------------
    // 5. Mocked execFile & Ollama fetch (containing sensitive PII to prove scrubbing!)
    // ------------------------------------------------------------------
    const mockExecFile: ExecFileFn = async (cmd, args, opts) => {
      if (cmd === "agy" && args[0] === "usage") {
        return {
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "gemini-weekly",
                        window: "weekly",
                        remaining_fraction: 0.91,
                        reset_time: "2027-01-03T02:57:19Z",
                      },
                      {
                        id: "gemini-5h",
                        window: "5h",
                        remaining_fraction: 0.85,
                        reset_time: "2026-12-29T21:00:00Z",
                      },
                    ],
                  },
                  {
                    name: "Claude and GPT models",
                    buckets: [
                      // Omitted reset_time at 100% -> must synthesize valid future resetsAt!
                      { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                      { id: "3p-5h", window: "5h", remaining_fraction: 1 },
                    ],
                  },
                ],
              },
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "agy" && args[0] === "models") {
        return {
          stdout: [
            "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
            "gemini-4-carbon-low\tGemini Carbon (Low)",
            "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
          ].join("\n"),
          stderr: "Fetching available models...\n",
        };
      }
      if (cmd === "agy" && args[0] === "login") {
        return {
          stdout: "Signed in as secret.user@private-domain.com (Google OAuth).\n",
          stderr: "",
        };
      }
      if (cmd === "claude" && args[0] === "auth") {
        const cfg = opts?.env?.CLAUDE_CONFIG_DIR;
        if (cfg?.endsWith(".claude-account1")) {
          const err = new Error(
            "Command failed: claude auth status --json",
          ) as NodeJS.ErrnoException & {
            stdout?: string;
          };
          err.stdout = JSON.stringify({ loggedIn: false });
          throw err;
        }
        // Default host ~/.claude profile MUST leave CLAUDE_CONFIG_DIR unset so macOS Keychain lookup matches!
        const isAcc2 = typeof cfg === "string" && cfg.endsWith(".claude-account2");
        if (!isAcc2) {
          expect(cfg).toBeUndefined();
        }
        return {
          stdout: JSON.stringify({
            loggedIn: true,
            subscriptionType: "max",
            planTier: isAcc2 ? "max_5x" : "max_20x",
            loginExpiresAt: "2027-01-21T12:00:00.000Z",
            email: isAcc2 ? "acc2.secret@private-domain.com" : "primary.secret@private-domain.com",
            orgId: "org_SECRET_ORG_987654321",
            orgName: "Secret Corp",
            storedLoginOrganizationUuid: "11111111-2222-3333-4444-555555555555",
            accessToken: "sk-ant-oat01-SECRET_TOKEN_VALUE",
          }),
          stderr: "",
        };
      }
      if (cmd === "codex" && args[0] === "--version") {
        return { stdout: "codex-cli 0.42.0\n", stderr: "" };
      }
      if (cmd === "gemini" && args[0] === "--version") {
        return { stdout: "0.9.1\n", stderr: "" };
      }
      if (cmd === "ollama" && args[0] === "--version") {
        return { stdout: "ollama version is 0.6.5\n", stderr: "" };
      }
      const err = new Error(`Unexpected command: ${cmd}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    const mockFetch: FetchFn = async (url) => {
      if (url.endsWith("/api/tags")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              {
                name: "qwen3-coder:30b",
                size: 18_000_000_000,
                details: { parameter_size: "30B", quantization_level: "Q4_K_M", family: "qwen3" },
              },
            ],
          }),
        };
      }
      if (url.endsWith("/api/ps")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            models: [
              {
                name: "qwen3-coder:30b",
                size: 18_000_000_000,
                size_vram: 16_500_000_000,
                expires_at: "2026-12-29T18:30:00Z",
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const snapshot = await collectLocalTelemetry({
      execFile: mockExecFile,
      fetch: mockFetch,
      homeDir: fakeHome,
      nowMs: NOW,
      windowHours: 24,
      isPidAlive: (pid) => pid === 4242,
    });

    // ------------------------------------------------------------------
    // Assertions: Antigravity
    // ------------------------------------------------------------------
    const agy = snapshot.providers.find((p) => p.provider === "antigravity");
    expect(agy).toBeDefined();
    expect(agy?.installed).toBe(true);
    expect(agy?.authenticated).toBe(true);
    expect(agy?.windows).toHaveLength(4);
    const threePWeekly = agy?.windows.find((w) => w.poolId === "3p" && w.kind === "weekly");
    const threeP5h = agy?.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h");
    expect(threePWeekly?.remainingFraction).toBe(1);
    expect(threePWeekly?.resetsAt).toBe(new Date(NOW + 7 * DAY_MS).toISOString());
    expect(threeP5h?.resetsAt).toBe(new Date(NOW + 5 * HOUR_MS).toISOString());
    // Dual-brain deduplication: conv-shared counted ONCE (20_000 input, 1 turn), not twice!
    const agyNeonUsage = agy?.usage.find((u) => u.model === "gemini-4-neon-xhigh");
    expect(agyNeonUsage?.turns).toBe(1);
    expect(agyNeonUsage?.inputTokens).toBe(20_000);
    expect(agyNeonUsage?.cacheReadTokens).toBe(5_000);
    const agyOpusUsage = agy?.usage.find((u) => u.model === "claude-opus-5-5-high");
    expect(agyOpusUsage?.turns).toBe(1);
    expect(agyOpusUsage?.inputTokens).toBe(10_000);

    // ------------------------------------------------------------------
    // Assertions: Claude Code multi-account + streaming dedup + realpath symlink dedup + 429 quotaLimits
    // ------------------------------------------------------------------
    const claudePrimary = snapshot.providers.find((p) => p.accountId === "claude-code-primary");
    const claudeAcc2 = snapshot.providers.find((p) => p.accountId === "claude-code-account2");
    const claudeAcc1 = snapshot.providers.find((p) => p.accountId === "claude-code-account1");
    expect(claudePrimary?.authenticated).toBe(true);
    expect(claudePrimary?.planTier).toBe("max_20x");
    expect(claudePrimary?.subscriptionType).toBe("max");
    expect(claudePrimary?.loginExpiresAt).toBe("2027-01-21T12:00:00.000Z");
    expect(claudeAcc2?.authenticated).toBe(true);
    expect(claudeAcc2?.planTier).toBe("max_5x");
    expect(claudeAcc1?.authenticated).toBe(false);
    expect(claudeAcc1?.advisories).toEqual([]);

    // Streaming dedup: kept LAST chunk (outputTokens: 450, 1 turn), ignored <synthetic>, authoritative cost 1.2345!
    expect(claudePrimary?.usage).toHaveLength(1);
    expect(claudePrimary?.usage[0]).toMatchObject({
      model: "claude-opus-5-5",
      inputTokens: 100,
      outputTokens: 450,
      cacheReadTokens: 1000,
      cacheCreationTokens: 500,
      turns: 1,
      estimatedCostUsd: 1.2345,
    });
    // Symlinked .claude-account2/projects was deduplicated via realpath -> zero double-counted usage!
    expect(claudeAcc2?.usage).toHaveLength(0);
    // 429 quotaLimits captured both seven_day and five_hour in ISO format
    expect(claudePrimary?.windows).toHaveLength(2);
    expect(claudePrimary?.windows.find((w) => w.kind === "weekly")).toMatchObject({
      remainingFraction: 0,
      resetsAt: new Date(reset7dSec * 1000).toISOString(),
    });
    expect(claudePrimary?.windows.find((w) => w.kind === "burst_5h")).toMatchObject({
      remainingFraction: 0,
      resetsAt: new Date(reset5hSec * 1000).toISOString(),
    });
    // Live PID 4242 active, dead PID 9999 filtered out
    expect(claudePrimary?.activeSessions).toHaveLength(1);
    expect(claudePrimary?.activeSessions[0]).toMatchObject({
      pid: 4242,
      sessionId: "live-claude-session",
      status: "running",
    });

    // ------------------------------------------------------------------
    // Assertions: Codex bounded reverse-tail + snake_case rate_limits + models_cache
    // ------------------------------------------------------------------
    const codex = snapshot.providers.find((p) => p.provider === "openai");
    expect(codex?.authenticated).toBe(true);
    expect(codex?.planTier).toBe("promax");
    expect(codex?.models).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(codex?.windows).toHaveLength(2);
    expect(codex?.windows.find((w) => w.kind === "weekly")).toMatchObject({
      remainingFraction: 0.77,
      resetsAt: new Date(codexResetPrimary * 1000).toISOString(),
    });
    expect(codex?.windows.find((w) => w.kind === "burst_5h")).toMatchObject({
      remainingFraction: 0.6,
      resetsAt: new Date(codexResetSecondary * 1000).toISOString(),
    });
    // Deduped duplicate heartbeat -> 1 turn, uncached input = 12_000 - 9_000 = 3_000, cached = 9_000
    expect(codex?.usage).toHaveLength(1);
    expect(codex?.usage[0]).toMatchObject({
      model: "gpt-6.3-astra",
      inputTokens: 3_000,
      cacheReadTokens: 9_000,
      outputTokens: 600,
      thinkingTokens: 150,
      turns: 1,
    });
    expect(codex?.activeSessions[0]).toMatchObject({
      sessionId: "codex-session-01",
      cwd: "/Users/dev/headrace",
      model: "gpt-6.3-astra",
    });

    // ------------------------------------------------------------------
    // Assertions: Gemini CLI stat-only auth + chat usage
    // ------------------------------------------------------------------
    const gemini = snapshot.providers.find((p) => p.provider === "google");
    expect(gemini?.installed).toBe(true);
    expect(gemini?.authenticated).toBe(true);
    expect(gemini?.usage[0]).toMatchObject({
      model: "gemini-2.5-pro",
      inputTokens: 8000,
      outputTokens: 1500,
      cacheReadTokens: 2000,
      thinkingTokens: 300,
      turns: 1,
    });

    // ------------------------------------------------------------------
    // Assertions: Ollama
    // ------------------------------------------------------------------
    expect(snapshot.ollamaModels).toHaveLength(1);
    expect(snapshot.ollamaModels[0]?.name).toBe("qwen3-coder:30b");
    expect(snapshot.ollamaLoadedModels).toHaveLength(1);
    expect(snapshot.ollamaLoadedModels[0]?.sizeVramBytes).toBe(16_500_000_000);

    // ------------------------------------------------------------------
    // STRICT ZERO-LEAK PRIVACY CHECK across the ENTIRE serialized snapshot!
    // ------------------------------------------------------------------
    const serialized = JSON.stringify(snapshot);
    for (const forbidden of [
      "secret.user@private-domain.com",
      "primary.secret@private-domain.com",
      "acc2.secret@private-domain.com",
      "codex-secret@example.com",
      "org_SECRET_ORG_987654321",
      "Secret Corp",
      "11111111-2222-3333-4444-555555555555",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "sk-ant-oat01-SECRET_TOKEN_VALUE",
      "ya29.NEVER_READ_THIS_OAUTH_TOKEN",
      "1//NEVER_READ_THIS_REFRESH_TOKEN",
      "SUPER_SECRET_PEER_TOKEN_NEVER_LEAK",
      "<synthetic>",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("handles offline Ollama gracefully and rejects non-loopback plaintext HTTP Ollama URLs", async () => {
    const emptyHome = makeTempDir("headrace-v09-empty-");
    const enoentExec: ExecFileFn = async (cmd) => {
      const err = new Error(`spawn ${cmd} ENOENT`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };
    const offlineFetch: FetchFn = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
    };

    const offline = await collectLocalTelemetry({
      execFile: enoentExec,
      fetch: offlineFetch,
      homeDir: emptyHome,
      nowMs: NOW,
    });
    expect(offline.ollamaModels).toEqual([]);
    expect(offline.ollamaLoadedModels).toEqual([]);
    expect(offline.advisories.some((a) => a.includes("Ollama daemon offline"))).toBe(true);

    // Non-loopback plaintext HTTP URL is rejected without calling fetch
    let fetchCalled = false;
    const badUrlSnap = await collectLocalTelemetry({
      execFile: enoentExec,
      fetch: async () => {
        fetchCalled = true;
        return { ok: true, status: 200, json: async () => ({}) };
      },
      homeDir: emptyHome,
      nowMs: NOW,
      ollamaBaseUrl: "http://192.168.1.50:11434",
    });
    expect(fetchCalled).toBe(false);
    expect(badUrlSnap.advisories.some((a) => a.includes("Refusing non-loopback HTTP"))).toBe(true);
  });

  it("syncLocalTelemetryToPool discovers local accounts, merges live quotas/trajectories, preserves disabled flags, and never clobbers custom API accounts", async () => {
    const headraceHome = makeTempDir("headrace-v09-sync-");
    const store = new HeadraceStore(headraceHome);

    // Seed pool with: (1) operator-disabled antigravity account, (2) custom PAYG API account
    const disabledAgy: AccountRecord = {
      id: "antigravity-host",
      label: "Operator Custom Label",
      provider: "antigravity",
      planName: "antigravity-ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      models: ["gemini-4-neon-xhigh"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "disabled",
      reliabilityScore: 0.99,
      lastHealthMessage: "Disabled by operator",
      quota: {
        capturedAt: new Date(NOW - HOUR_MS).toISOString(),
        source: "local_telemetry",
        windows: [],
      },
    };
    const customApi: AccountRecord = {
      id: "openai-payg-custom",
      label: "OpenAI PAYG",
      provider: "openai",
      planName: "api-payg",
      billingKind: "api_payg",
      adapterKind: "openai_compat",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnvVar: "OPENAI_API_KEY",
      models: ["gpt-5.4"],
      maxConcurrency: 5,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 1,
      quota: {
        capturedAt: new Date(NOW - HOUR_MS).toISOString(),
        source: "manual",
        windows: [],
      },
    };
    store.savePool([disabledAgy, customApi]);

    const snapshot = {
      capturedAt: new Date(NOW).toISOString(),
      providers: [
        {
          provider: "antigravity" as const,
          adapterKind: "agy_cli" as const,
          accountId: "antigravity-host",
          label: "Antigravity (Host)",
          installed: true,
          authenticated: true,
          models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
          quotaPools: {
            gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
            "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
          },
          windows: [
            {
              kind: "weekly" as const,
              poolId: "gemini",
              remainingFraction: 0.88,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(NOW + 4 * DAY_MS).toISOString(),
              capturedAt: new Date(NOW).toISOString(),
            },
          ],
          activeSessions: [],
          usage: [],
          useHostHome: true,
          advisories: [],
        },
        {
          provider: "openai" as const,
          adapterKind: "codex_cli" as const,
          accountId: "codex-host",
          label: "Codex (Host)",
          installed: true,
          authenticated: true,
          planTier: "promax",
          models: ["gpt-6.3-astra"],
          windows: [
            {
              kind: "weekly" as const,
              remainingFraction: 0.83,
              windowDurationMs: 7 * DAY_MS,
              resetsAt: new Date(NOW + 5 * DAY_MS).toISOString(),
              capturedAt: new Date(NOW).toISOString(),
            },
          ],
          activeSessions: [],
          usage: [],
          useHostHome: true,
          advisories: [],
        },
        {
          provider: "local" as const,
          adapterKind: "ollama" as const,
          accountId: "ollama-local",
          label: "Ollama (Local)",
          installed: true,
          authenticated: true,
          models: ["qwen3-coder:30b"],
          windows: [],
          activeSessions: [],
          usage: [],
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [{ name: "qwen3-coder:30b" }],
      ollamaLoadedModels: [],
      advisories: [],
    };

    const broker = new AuthBroker({ lockDir: store.locksDir });
    const tracker = new QuotaTrajectoryTracker();
    const res = await syncLocalTelemetryToPool(store, snapshot, {
      nowMs: NOW,
      authBroker: broker,
      trajectoryTracker: tracker,
    });

    expect(res.updatedAccountIds).toEqual(["antigravity-host"]);
    expect(res.addedAccountIds).toEqual(["codex-host", "ollama-local"]);
    expect(res.totalPoolAccounts).toBe(4);

    const savedPool = store.loadPool();
    const savedAgy = savedPool.find((a) => a.id === "antigravity-host");
    // Preserves disabled flag, custom label, maxConcurrency while merging models + live quota!
    expect(savedAgy?.health).toBe("disabled");
    expect(savedAgy?.label).toBe("Operator Custom Label");
    expect(savedAgy?.maxConcurrency).toBe(3);
    expect(savedAgy?.models).toContain("claude-opus-5-5-high");
    expect(
      savedAgy?.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "weekly")
        ?.remainingFraction,
    ).toBe(0.88);

    // Custom API account completely untouched!
    const savedCustom = savedPool.find((a) => a.id === "openai-payg-custom");
    expect(savedCustom).toEqual(customApi);

    // Auth state persisted trajectories for both antigravity and codex
    const persistedAuth = store.loadAuthState();
    expect(persistedAuth?.trajectories?.["antigravity-host"]?.["gemini:weekly"]?.length).toBe(1);
    expect(persistedAuth?.trajectories?.["codex-host"]?.weekly?.length).toBe(1);
  });

  it("collectHostInfraHealth checks CLIs, agswitch (email-scrubbed), work-radar, agent-sync, LaunchAgent, and host headroom", async () => {
    const mockExecFile: ExecFileFn = async (cmd, args) => {
      if (args[0] === "--version") {
        if (cmd === "gemini") {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return { stdout: `${cmd} 1.2.3\n`, stderr: "" };
      }
      if (cmd === "agswitch" && args[0] === "current") {
        return { stdout: "personal  sensitive.email@example.com\n", stderr: "" };
      }
      if (cmd === "work-radar") {
        return {
          stdout: JSON.stringify([{ repo: "headrace", status: "DIRTY_UNCOMMITTED" }]),
          stderr: "",
        };
      }
      if (cmd === "agent-sync" && args[0] === "doctor") {
        return {
          stdout: "agent-sync doctor:\n  [OK] JSON configs valid\n  [OK] Permissions locked\n",
          stderr: "",
        };
      }
      if (cmd === "launchctl" && args[0] === "list") {
        return {
          stdout: '{\n  "PID" = 54321;\n  "LastExitStatus" = 0;\n};\n',
          stderr: "",
        };
      }
      if (cmd === "df") {
        return {
          stdout:
            "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 524288000 262144000 262144000 50% /\n",
          stderr: "",
        };
      }
      if (cmd === "sysctl") {
        return {
          stdout: "total = 2048.00M  used = 512.00M  free = 1536.00M\n",
          stderr: "",
        };
      }
      throw new Error(`Unexpected command ${cmd}`);
    };

    const health = await collectHostInfraHealth({
      execFile: mockExecFile,
      platform: "darwin",
      nowMs: NOW,
    });

    // Overall status is "warn" due to 1 dirty worktree from work-radar
    expect(health.overallStatus).toBe("warn");
    expect(health.checks.find((c) => c.name === "cli:agy")?.status).toBe("ok");
    expect(health.checks.find((c) => c.name === "cli:gemini")?.status).toBe("missing");
    expect(health.checks.find((c) => c.name === "agswitch")).toMatchObject({
      status: "ok",
      summary: "Active agswitch profile: personal",
    });
    expect(health.checks.find((c) => c.name === "work-radar")?.status).toBe("warn");
    expect(health.checks.find((c) => c.name === "agent-sync")?.status).toBe("ok");
    expect(health.checks.find((c) => c.name === "launchd:com.headrace.gateway")).toMatchObject({
      status: "ok",
      details: { pid: 54321, lastExitStatus: 0 },
    });
    expect(health.hostHeadroom?.diskUsedPercent).toBe(50);
    expect(health.hostHeadroom?.swapUsedMb).toBe(512);
    expect(health.hostHeadroom?.swapTotalMb).toBe(2048);

    // Email from `agswitch current` must NEVER leak!
    expect(JSON.stringify(health)).not.toContain("sensitive.email@example.com");

    // Error state when agent-sync fails or disk is >= 95% full
    const errorHealth = await collectHostInfraHealth({
      execFile: async (cmd, args) => {
        if (args[0] === "--version") return { stdout: `${cmd} 1.0.0`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "work", stderr: "" };
        if (cmd === "work-radar") return { stdout: "[]", stderr: "" };
        if (cmd === "agent-sync") {
          return { stdout: "[FAIL] Broken MCP config\n", stderr: "" };
        }
        if (cmd === "launchctl") {
          return { stdout: '{ "PID" = 100; }', stderr: "" };
        }
        if (cmd === "df") {
          return {
            stdout:
              "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 104857600 100663296 1048576 96% /\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      platform: "darwin",
      nowMs: NOW,
    });
    expect(errorHealth.overallStatus).toBe("error");
    expect(errorHealth.checks.find((c) => c.name === "agent-sync")?.status).toBe("error");
    expect(errorHealth.checks.find((c) => c.name === "host-headroom")?.status).toBe("error");
  });

  it("recovers auth_expired local accounts on sync and skips custom API accounts even on ID collision", async () => {
    const headraceHome = makeTempDir("headrace-v09-sync-edge-");
    const store = new HeadraceStore(headraceHome);

    const expiredClaude: AccountRecord = {
      id: "claude-code-primary",
      label: "Claude Code (Default)",
      provider: "anthropic",
      planName: "max_20x",
      billingKind: "subscription",
      adapterKind: "claude_cli",
      useHostHome: true,
      models: ["claude-opus-4-6"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "auth_expired",
      reliabilityScore: 0.9,
      quota: {
        capturedAt: new Date(NOW - HOUR_MS).toISOString(),
        source: "local_telemetry",
        windows: [],
      },
    };
    const collidingCustomApi: AccountRecord = {
      id: "codex-host",
      label: "Operator Custom OpenAI Key",
      provider: "openai",
      planName: "payg",
      billingKind: "api_payg",
      adapterKind: "openai_compat",
      apiKeyEnvVar: "OPENAI_API_KEY",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 1,
      quota: {
        capturedAt: new Date(NOW - HOUR_MS).toISOString(),
        source: "manual",
        windows: [],
      },
    };
    store.savePool([expiredClaude, collidingCustomApi]);

    const res = await syncLocalTelemetryToPool(
      store,
      {
        capturedAt: new Date(NOW).toISOString(),
        providers: [
          {
            provider: "anthropic",
            adapterKind: "claude_cli",
            accountId: "claude-code-primary",
            label: "Claude Code (Default)",
            installed: true,
            authenticated: true,
            planTier: "max_20x",
            models: ["claude-opus-5-5"],
            windows: [],
            activeSessions: [],
            usage: [],
            useHostHome: true,
            advisories: [],
          },
          {
            provider: "openai",
            adapterKind: "codex_cli",
            accountId: "codex-host",
            label: "Codex (Host)",
            installed: true,
            authenticated: true,
            models: ["gpt-6.3-astra"],
            windows: [],
            activeSessions: [],
            usage: [],
            useHostHome: true,
            advisories: [],
          },
        ],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      { nowMs: NOW },
    );

    expect(res.updatedAccountIds).toEqual(["claude-code-primary"]);
    expect(res.skippedAccountIds).toEqual(["codex-host"]);

    const saved = store.loadPool();
    expect(saved.find((a) => a.id === "claude-code-primary")?.health).toBe("healthy");
    expect(saved.find((a) => a.id === "codex-host")).toEqual(collidingCustomApi);
  });

  it("avoids Codex double-counting on paired token_usage_record + token_count rows and parses real work-radar + darwin vm_stat headroom", async () => {
    const fakeHome = makeTempDir("headrace-v09-codex-dedup-");
    const rolloutPath = path.join(
      fakeHome,
      ".codex/sessions/2026/12/29/rollout-2026-12-29T17-00-00.jsonl",
    );
    const ts1 = new Date(NOW - 120_000).toISOString();
    const ts2 = new Date(NOW - 60_000).toISOString();
    const resetSec = Math.floor((NOW + 4 * DAY_MS) / 1000);

    writeFileDeep(
      rolloutPath,
      [
        JSON.stringify({
          timestamp: ts1,
          type: "session_meta",
          payload: { id: "codex-dedup-sess", cwd: "/tmp/repo", model: "gpt-6.3-astra" },
        }),
        JSON.stringify({
          timestamp: ts1,
          type: "token_usage_record",
          payload: {
            model: "gpt-6.3-astra",
            response_id: "resp_1",
            usage: {
              input_tokens: 1000,
              cached_input_tokens: 200,
              output_tokens: 300,
              reasoning_output_tokens: 50,
            },
          },
        }),
        // Duplicate response_id must be deduplicated
        JSON.stringify({
          timestamp: ts1,
          type: "token_usage_record",
          payload: {
            model: "gpt-6.3-astra",
            response_id: "resp_1",
            usage: {
              input_tokens: 1000,
              cached_input_tokens: 200,
              output_tokens: 300,
              reasoning_output_tokens: 50,
            },
          },
        }),
        // Malformed 0-token record without usage must not emit a phantom turn
        JSON.stringify({
          timestamp: ts1,
          type: "token_usage_record",
          payload: { model: "gpt-6.3-astra" },
        }),
        JSON.stringify({
          timestamp: ts1,
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "promax",
              primary: { used_percent: 15, window_minutes: 10080, resets_at: resetSec },
              secondary: null,
            },
            info: {
              total_token_usage: { total_tokens: 1300 },
              last_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 200,
                output_tokens: 300,
                reasoning_output_tokens: 50,
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: ts2,
          type: "token_usage_record",
          payload: {
            model: "gpt-6.3-astra",
            response_id: "resp_2",
            usage: {
              input_tokens: 500,
              cached_input_tokens: 100,
              output_tokens: 150,
            },
          },
        }),
        JSON.stringify({
          timestamp: ts2,
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: 1950 },
              last_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 150,
              },
            },
          },
        }),
      ].join("\n"),
    );

    const snap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    const codex = snap.providers.find((p) => p.accountId === "codex-host");
    expect(codex?.usage).toHaveLength(1);
    expect(codex?.usage[0]).toMatchObject({
      model: "gpt-6.3-astra",
      turns: 2,
      inputTokens: 1200,
      cacheReadTokens: 300,
      outputTokens: 450,
      thinkingTokens: 50,
    });
    expect(codex?.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(0.85);

    // Real work-radar { counts, repos } schema + >= 15s timeout + darwin vm_stat available RAM + path redaction
    let seenWorkRadarTimeout = 0;
    const realHome = os.homedir();
    const infra = await collectHostInfraHealth({
      platform: "darwin",
      nowMs: NOW,
      execFile: async (cmd, args, opts) => {
        if (args[0] === "--version") return { stdout: `${cmd} 2.0.0\n`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "personal\n", stderr: "" };
        if (cmd === "work-radar") {
          seenWorkRadarTimeout = opts?.timeout ?? 0;
          return {
            stdout: JSON.stringify({
              generated_at: "2026-12-29T18:00:00Z",
              counts: {
                repos: 45,
                worktrees: 307,
                NEEDS_MERGE: 223,
                DIRTY_UNCOMMITTED: 72,
                BROKEN_GITDIR: 10,
              },
              repos: [{ repo: "headrace", worktrees: [{ status: "DIRTY_UNCOMMITTED" }] }],
            }),
            stderr: "",
          };
        }
        if (cmd === "agent-sync") {
          throw new Error(`config broken at ${realHome}/secret-project/config.json user@corp.io`);
        }
        if (cmd === "launchctl") return { stdout: '{ "PID" = 1234; }\n', stderr: "" };
        if (cmd === "df") {
          return {
            stdout:
              "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1 524288000 100000000 424288000 20% /\n",
            stderr: "",
          };
        }
        if (cmd === "sysctl") return { stdout: "total = 1024.00M used = 128.00M\n", stderr: "" };
        if (cmd === "vm_stat") {
          const totalPages = Math.round(os.totalmem() / 16384);
          const availPages = Math.floor(totalPages * 0.45);
          return {
            stdout: [
              "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
              `Pages free: ${Math.floor(availPages * 0.1)}.`,
              `Pages inactive: ${Math.floor(availPages * 0.7)}.`,
              `Pages speculative: ${Math.floor(availPages * 0.1)}.`,
              `Pages purgeable: ${Math.floor(availPages * 0.1)}.`,
            ].join("\n"),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(seenWorkRadarTimeout).toBeGreaterThanOrEqual(15_000);
    const wr = infra.checks.find((c) => c.name === "work-radar");
    expect(wr?.status).toBe("warn");
    expect(wr?.details).toMatchObject({
      repos: 45,
      needsAttentionCount: 307,
      needsMerge: 223,
      dirtyUncommitted: 72,
      brokenGitdir: 10,
    });
    expect(wr?.summary).toContain("307 worktree(s)");

    const ramCheck = infra.checks.find((c) => c.name === "host-headroom");
    expect(ramCheck?.status).toBe("ok");
    expect(infra.hostHeadroom?.usedMemoryPercent).toBeLessThan(70);

    const safeInfra = projectSafeInfraHealth(infra, realHome);
    const syncCheck = safeInfra.checks.find((c) => c.name === "agent-sync");
    expect(syncCheck?.summary).not.toContain(realHome);
    expect(syncCheck?.summary).not.toContain("user@corp.io");
    expect(syncCheck?.summary).toContain("~/secret-project/config.json");
  });

  it("blocks intermediate/top-level symlink traversal in local scanners and never bakes runtime lockouts into pool.json", async () => {
    const baseTmp = makeTempDir("headrace-v09-sym-");
    const fakeHome = path.join(baseTmp, "home");
    const outsideDir = path.join(baseTmp, "outside-secret");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // 1. Intermediate symlink inside Antigravity brain `.system_generated/logs` pointing outside
    const outsideTranscript = path.join(outsideDir, "transcript.jsonl");
    writeFileDeep(
      outsideTranscript,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 30_000).toISOString(),
        model: "gemini-leaked-via-symlink",
        input_tokens: 999,
        output_tokens: 111,
      }),
    );
    const brainConv = path.join(
      fakeHome,
      ".gemini/antigravity/brain/conv-escape/.system_generated",
    );
    fs.mkdirSync(brainConv, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(brainConv, "logs"));

    // 2. Claude `projects` symlink escaping outside homeDir must be ignored
    writeFileDeep(
      path.join(outsideDir, "proj/escaped.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(NOW - 30_000).toISOString(),
        message: {
          id: "m_esc",
          model: "claude-escaped-model",
          usage: { input_tokens: 500, output_tokens: 100 },
        },
      }),
    );
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(fakeHome, ".claude/projects"));

    // 3. Top-level ~/.codex symlink pointing outside must be ignored
    writeFileDeep(
      path.join(outsideDir, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "codex-escaped-model" }] }),
    );
    fs.symlinkSync(outsideDir, path.join(fakeHome, ".codex"));

    const snap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("gemini-leaked-via-symlink");
    expect(serialized).not.toContain("claude-escaped-model");
    expect(serialized).not.toContain("codex-escaped-model");

    // 4. syncLocalTelemetryToPool MUST NOT bake auth-state.json runtime lockouts into pool.json
    //    and MUST NOT wipe unpersisted live trajectory samples.
    const storeHome = path.join(baseTmp, "hr-store");
    const store = new HeadraceStore(storeHome);
    const liveAcc: AccountRecord = {
      id: "antigravity-host",
      label: "Antigravity (Host)",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      models: ["gemini-4-neon-high"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: { capturedAt: new Date(NOW - HOUR_MS).toISOString(), source: "manual", windows: [] },
    };
    store.savePool([liveAcc]);

    const liveBroker = new AuthBroker({ lockDir: store.locksDir });
    const liveTracker = new QuotaTrajectoryTracker();
    const throttledCopy = structuredClone(liveAcc);
    liveBroker.recordError(
      throttledCopy,
      {
        accountId: throttledCopy.id,
        provider: throttledCopy.provider,
        httpStatus: 429,
        message: "Rate limited",
      },
      NOW - 5_000,
    );
    await liveBroker.saveToStore(store, [throttledCopy], liveTracker, NOW - 5_000);

    liveTracker.recordSnapshot(
      liveAcc.id,
      {
        capturedAt: new Date(NOW - 2_000).toISOString(),
        source: "cli_rpc",
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.6,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(NOW + 3 * HOUR_MS).toISOString(),
          },
        ],
      },
      NOW - 2_000,
    );

    await syncLocalTelemetryToPool(
      store,
      {
        capturedAt: new Date(NOW).toISOString(),
        providers: [
          {
            provider: "antigravity",
            adapterKind: "agy_cli",
            accountId: "antigravity-host",
            label: "Antigravity (Host)",
            installed: true,
            authenticated: true,
            models: ["gemini-4-neon-xhigh"],
            windows: [
              {
                kind: "burst_5h",
                poolId: "gemini",
                remainingFraction: 0.55,
                windowDurationMs: 5 * HOUR_MS,
                resetsAt: new Date(NOW + 3 * HOUR_MS).toISOString(),
                capturedAt: new Date(NOW).toISOString(),
              },
            ],
            activeSessions: [],
            usage: [],
            useHostHome: true,
            advisories: [],
          },
        ],
        activeSessions: [],
        stalledSessions: [],
        usageByModel: [],
        totalEstimatedCostUsd: 0,
        ollamaModels: [],
        ollamaLoadedModels: [],
        advisories: [],
      },
      { nowMs: NOW, authBroker: liveBroker, trajectoryTracker: liveTracker },
    );

    const rawPool = store.loadPool();
    expect(rawPool[0]?.health).toBe("healthy");
    expect(rawPool[0]?.cooldownUntil).toBeUndefined();
    const history = liveTracker.exportHistory()[liveAcc.id]?.["gemini:burst_5h"] ?? [];
    expect(history.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces stale-snapshot timestamp guard in syncLocalTelemetryToPool Phase 2, drops expired Codex buckets & ProMax legacy secondary, blocks intermediate ~/.gemini symlinks, hardens Ollama fetch, and sorts scanStalledSessionsAsync", async () => {
    const baseTmp = makeTempDir("headrace-v09-rereview-");

    // 1. syncLocalTelemetryToPool Phase 2 MUST NOT overwrite newer auth_expired in auth-state.json
    const store = new HeadraceStore(path.join(baseTmp, "store"));
    const acc: AccountRecord = {
      id: "antigravity-host",
      label: "Antigravity (Host)",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      adapterKind: "agy_cli",
      useHostHome: true,
      models: ["gemini-4-neon-high"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: { capturedAt: new Date(NOW - HOUR_MS).toISOString(), source: "manual", windows: [] },
    };
    store.savePool([acc]);

    const t1StaleSnap = NOW - 10_000;
    const t2Live401 = NOW - 2_000;
    const t3SyncRun = NOW;
    const broker = new AuthBroker({ lockDir: store.locksDir });
    const failedAcc = structuredClone(acc);
    failedAcc.cooldownUntil = new Date(NOW + HOUR_MS).toISOString();
    broker.recordError(
      failedAcc,
      {
        accountId: failedAcc.id,
        provider: failedAcc.provider,
        httpStatus: 401,
        message: "Token expired",
      },
      t2Live401,
    );
    await broker.saveToStore(store, [failedAcc], undefined, t2Live401);

    const makeTelemetrySnap = (capMs: number, authenticated: boolean) => ({
      capturedAt: new Date(capMs).toISOString(),
      providers: [
        {
          provider: "antigravity" as const,
          adapterKind: "agy_cli" as const,
          accountId: "antigravity-host",
          label: "Antigravity (Host)",
          installed: true,
          authenticated,
          models: ["gemini-4-neon-high"],
          windows: [],
          activeSessions: [],
          usage: [],
          useHostHome: true,
          advisories: [],
        },
      ],
      activeSessions: [],
      stalledSessions: [],
      usageByModel: [],
      totalEstimatedCostUsd: 0,
      ollamaModels: [],
      ollamaLoadedModels: [],
      advisories: [],
    });

    const staleRes = await syncLocalTelemetryToPool(store, makeTelemetrySnap(t1StaleSnap, true), {
      nowMs: t3SyncRun,
    });
    expect(staleRes.accounts[0]?.health).toBe("auth_expired");
    expect(staleRes.authenticatedAccountIds).toEqual(["antigravity-host"]);
    const diskAfterStale = store.loadAuthState();
    expect(diskAfterStale?.accounts["antigravity-host"]?.health).toBe("auth_expired");
    expect(diskAfterStale?.accounts["antigravity-host"]?.stateUpdatedAtMs).toBe(t2Live401);

    // Fresh snapshot captured at T4 >= T2 recovers health, clears cooldownUntil, and stamps T4 (not T5)
    const t4FreshSnap = NOW + 5_000;
    const t5LaterRun = NOW + 9_000;
    const freshRes = await syncLocalTelemetryToPool(store, makeTelemetrySnap(t4FreshSnap, true), {
      nowMs: t5LaterRun,
    });
    expect(freshRes.accounts[0]?.health).toBe("healthy");
    expect(freshRes.accounts[0]?.cooldownUntil).toBeUndefined();
    const diskAfterFresh = store.loadAuthState();
    expect(diskAfterFresh?.accounts["antigravity-host"]?.health).toBe("healthy");
    expect(diskAfterFresh?.accounts["antigravity-host"]?.cooldownUntil).toBeUndefined();
    expect(diskAfterFresh?.accounts["antigravity-host"]?.stateUpdatedAtMs).toBe(t4FreshSnap);

    // Unauthenticated telemetry omits account from authenticatedAccountIds
    const unauthRes = await syncLocalTelemetryToPool(
      store,
      makeTelemetrySnap(t4FreshSnap + 1_000, false),
      { nowMs: t5LaterRun + 1_000 },
    );
    expect(unauthRes.authenticatedAccountIds).toEqual([]);

    // 2. collectCodexTelemetry drops expired buckets and does NOT resurrect legacy secondary on ProMax (secondary: null)
    const codexHome = path.join(baseTmp, "codex-home");
    const olderFile = path.join(codexHome, ".codex/sessions/2026/12/28/rollout-old.jsonl");
    const newerFile = path.join(codexHome, ".codex/sessions/2026/12/29/rollout-new.jsonl");
    writeFileDeep(
      olderFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 3 * HOUR_MS).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: {
              used_percent: 100,
              window_minutes: 300,
              resets_at: Math.floor((NOW - 60_000) / 1000), // EXPIRED
            },
            secondary: {
              used_percent: 55,
              window_minutes: 10080,
              resets_at: Math.floor((NOW + 4 * DAY_MS) / 1000), // Active legacy secondary
            },
          },
        },
      }),
    );
    writeFileDeep(
      newerFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 5 * 60_000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "promax",
            primary: {
              used_percent: 20,
              window_minutes: 300,
              resets_at: Math.floor((NOW + 3 * HOUR_MS) / 1000),
            },
            secondary: null,
          },
        },
      }),
    );
    fs.utimesSync(olderFile, new Date(NOW - 3 * HOUR_MS), new Date(NOW - 3 * HOUR_MS));
    fs.utimesSync(newerFile, new Date(NOW - 5 * 60_000), new Date(NOW - 5 * 60_000));

    const codexSnap = await collectLocalTelemetry({
      homeDir: codexHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    const codexProv = codexSnap.providers.find((p) => p.accountId === "codex-host");
    expect(codexProv?.windows).toHaveLength(1);
    expect(codexProv?.windows[0]?.kind).toBe("burst_5h");
    expect(codexProv?.windows[0]?.remainingFraction).toBeCloseTo(0.8, 4);

    // Expired-only rollout emits zero windows (never 5h 0% (now))
    const expiredCodexHome = path.join(baseTmp, "codex-expired-home");
    writeFileDeep(
      path.join(expiredCodexHome, ".codex/sessions/2026/12/29/rollout-exp.jsonl"),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 10 * 60_000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            primary: {
              used_percent: 100,
              window_minutes: 300,
              resets_at: Math.floor((NOW - 1_000) / 1000),
            },
            secondary: null,
          },
        },
      }),
    );
    const expSnap = await collectLocalTelemetry({
      homeDir: expiredCodexHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    expect(expSnap.providers.find((p) => p.accountId === "codex-host")?.windows).toEqual([]);

    // ProMax rollout whose 5h primary bucket already rolled over STILL suppresses older pre-ProMax unexpired 7d secondary
    const rolledOverProMaxHome = path.join(baseTmp, "codex-promax-rolled-over");
    const preProMaxFile = path.join(
      rolledOverProMaxHome,
      ".codex/sessions/2026/12/28/rollout-pre-promax.jsonl",
    );
    const rolledProMaxFile = path.join(
      rolledOverProMaxHome,
      ".codex/sessions/2026/12/29/rollout-promax-rolled.jsonl",
    );
    writeFileDeep(
      preProMaxFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 24 * HOUR_MS).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: {
              used_percent: 80,
              window_minutes: 300,
              resets_at: Math.floor((NOW - 19 * HOUR_MS) / 1000),
            },
            secondary: {
              used_percent: 45,
              window_minutes: 10080,
              resets_at: Math.floor((NOW + 4 * DAY_MS) / 1000), // Unexpired legacy secondary
            },
          },
        },
      }),
    );
    writeFileDeep(
      rolledProMaxFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 6 * HOUR_MS).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "promax",
            primary: {
              used_percent: 30,
              window_minutes: 300,
              resets_at: Math.floor((NOW - HOUR_MS) / 1000), // Rolled over 5h bucket
            },
            secondary: null,
          },
        },
      }),
    );
    fs.utimesSync(preProMaxFile, new Date(NOW - 24 * HOUR_MS), new Date(NOW - 24 * HOUR_MS));
    fs.utimesSync(rolledProMaxFile, new Date(NOW - 6 * HOUR_MS), new Date(NOW - 6 * HOUR_MS));
    const rolledProMaxSnap = await collectLocalTelemetry({
      homeDir: rolledOverProMaxHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    expect(rolledProMaxSnap.providers.find((p) => p.accountId === "codex-host")?.windows).toEqual(
      [],
    );

    // Malformed { primary: null, secondary: null } heartbeat must NOT suppress a real older secondary window
    const malformedHeartbeatHome = path.join(baseTmp, "codex-malformed-heartbeat");
    const validDualFile = path.join(
      malformedHeartbeatHome,
      ".codex/sessions/2026/12/29/rollout-valid.jsonl",
    );
    const malformedFile = path.join(
      malformedHeartbeatHome,
      ".codex/sessions/2026/12/29/rollout-malformed.jsonl",
    );
    writeFileDeep(
      validDualFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 10 * 60_000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: {
              used_percent: 25,
              window_minutes: 300,
              resets_at: Math.floor((NOW + 3 * HOUR_MS) / 1000),
            },
            secondary: {
              used_percent: 40,
              window_minutes: 10080,
              resets_at: Math.floor((NOW + 4 * DAY_MS) / 1000),
            },
          },
        },
      }),
    );
    writeFileDeep(
      malformedFile,
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(NOW - 60_000).toISOString(),
        payload: {
          type: "token_count",
          rate_limits: { primary: null, secondary: null },
        },
      }),
    );
    fs.utimesSync(validDualFile, new Date(NOW - 10 * 60_000), new Date(NOW - 10 * 60_000));
    fs.utimesSync(malformedFile, new Date(NOW - 60_000), new Date(NOW - 60_000));
    const malformedSnap = await collectLocalTelemetry({
      homeDir: malformedHeartbeatHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    const malformedCodexWins =
      malformedSnap.providers.find((p) => p.accountId === "codex-host")?.windows ?? [];
    expect(malformedCodexWins.map((w) => w.kind).sort()).toEqual(["burst_5h", "weekly"]);

    // 3. scanAntigravityBrains blocks intermediate ~/.gemini and ~/.gemini/antigravity symlink escapes
    const outsideGemini = path.join(baseTmp, "outside-gemini");
    writeFileDeep(
      path.join(outsideGemini, "antigravity/brain/conv-top/transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 30_000).toISOString(),
        model: "gemini-escaped-top-symlink",
        input_tokens: 100,
        output_tokens: 50,
      }),
    );
    writeFileDeep(
      path.join(outsideGemini, "brain/conv-mid/transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW - 30_000).toISOString(),
        model: "gemini-escaped-mid-symlink",
        input_tokens: 100,
        output_tokens: 50,
      }),
    );

    const symTopHome = path.join(baseTmp, "home-sym-top");
    fs.mkdirSync(symTopHome, { recursive: true });
    fs.symlinkSync(outsideGemini, path.join(symTopHome, ".gemini"));
    const symTopSnap = await collectLocalTelemetry({
      homeDir: symTopHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    expect(JSON.stringify(symTopSnap)).not.toContain("gemini-escaped-top-symlink");

    const symMidHome = path.join(baseTmp, "home-sym-mid");
    fs.mkdirSync(path.join(symMidHome, ".gemini"), { recursive: true });
    fs.symlinkSync(outsideGemini, path.join(symMidHome, ".gemini/antigravity"));
    const symMidSnap = await collectLocalTelemetry({
      homeDir: symMidHome,
      nowMs: NOW,
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    expect(JSON.stringify(symMidSnap)).not.toContain("gemini-escaped-mid-symlink");

    // 4. Ollama telemetry rejects embedded URL credentials, passes redirect: "error", and enforces 2 MiB response cap
    const credSnap = await collectLocalTelemetry({
      homeDir: symMidHome,
      nowMs: NOW,
      ollamaBaseUrl: "http://admin:secret@127.0.0.1:11434",
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => {
        throw new Error("Should not call fetch for credentialed URL");
      },
    });
    const credOllama = credSnap.providers.find((p) => p.accountId === "ollama-local");
    expect(credOllama?.authenticated).toBe(false);
    expect(credOllama?.advisories.join(" ")).toMatch(/credentials/i);

    let seenRedirect: string | undefined;
    let streamCancelled = false;
    const hugeOllamaSnap = await collectLocalTelemetry({
      homeDir: symMidHome,
      nowMs: NOW,
      ollamaBaseUrl: "http://127.0.0.1:11434",
      execFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async (_url, init) => {
        seenRedirect = init?.redirect;
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 3 * 1024 * 1024) {
              controller.close();
              return;
            }
            const chunk = new Uint8Array(256 * 1024).fill(97);
            sent += chunk.byteLength;
            controller.enqueue(chunk);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return {
          ok: true,
          status: 200,
          body,
          json: async () => ({ models: [{ name: "should-never-be-read" }] }),
        };
      },
    });
    expect(seenRedirect).toBe("error");
    expect(streamCancelled).toBe(true);
    const hugeOllama = hugeOllamaSnap.providers.find((p) => p.accountId === "ollama-local");
    expect(hugeOllama?.authenticated).toBe(false);
    expect(hugeOllamaSnap.ollamaModels).toEqual([]);

    // 5. scanStalledSessionsAsync returns deterministic descending lastActivityAt ordering
    const radarRoot = path.join(baseTmp, "radar-claude");
    const timestamps = [
      NOW - 50 * 60_000,
      NOW - 10 * 60_000,
      NOW - 35 * 60_000,
      NOW - 2 * 60_000,
      NOW - 20 * 60_000,
    ];
    for (let i = 0; i < timestamps.length; i += 1) {
      const ts = timestamps[i] ?? NOW;
      const fp = path.join(radarRoot, `proj-${i}`, `sess-${i}.jsonl`);
      writeFileDeep(
        fp,
        JSON.stringify({
          type: "error",
          timestamp: new Date(ts).toISOString(),
          message: "HTTP 429 rate limit exceeded",
        }),
      );
      fs.utimesSync(fp, new Date(ts), new Date(ts));
    }
    const asyncRadar = await scanStalledSessionsAsync([], {
      nowMs: NOW,
      scanRoots: [{ tool: "claude", dir: radarRoot }],
    });
    expect(asyncRadar.stalledSessions).toHaveLength(5);
    const orderedMs = asyncRadar.stalledSessions.map((s) => Date.parse(s.lastActivityAt));
    for (let i = 1; i < orderedMs.length; i += 1) {
      expect(orderedMs[i - 1]).toBeGreaterThanOrEqual(orderedMs[i] ?? 0);
    }

    // Equal-mtime stalled sessions break ties deterministically by (tool, sessionId) in both sync & async scanners
    const tieClaudeRoot = path.join(baseTmp, "radar-tie-claude");
    const tieCodexRoot = path.join(baseTmp, "radar-tie-codex");
    const sameMtimeMs = NOW - 15 * 60_000;
    const tieFixtures: Array<{ root: string; name: string }> = [
      { root: tieCodexRoot, name: "zeta" },
      { root: tieClaudeRoot, name: "zeta" },
      { root: tieCodexRoot, name: "alpha" },
      { root: tieClaudeRoot, name: "alpha" },
    ];
    for (const fixture of tieFixtures) {
      const fp = path.join(fixture.root, `${fixture.name}.jsonl`);
      writeFileDeep(
        fp,
        JSON.stringify({
          type: "error",
          timestamp: new Date(sameMtimeMs).toISOString(),
          message: "HTTP 429 rate limit exceeded",
        }),
      );
      fs.utimesSync(fp, new Date(sameMtimeMs), new Date(sameMtimeMs));
    }
    const tieRoots: Array<{ tool: "claude" | "codex"; dir: string }> = [
      { tool: "codex", dir: tieCodexRoot },
      { tool: "claude", dir: tieClaudeRoot },
    ];
    const syncTieRadar = scanStalledSessions([], { nowMs: NOW, scanRoots: tieRoots });
    const asyncTieRadar = await scanStalledSessionsAsync([], { nowMs: NOW, scanRoots: tieRoots });
    const expectedTieOrder = ["claude:alpha", "claude:zeta", "codex:alpha", "codex:zeta"];
    expect(syncTieRadar.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual(
      expectedTieOrder,
    );
    expect(asyncTieRadar.stalledSessions.map((s) => `${s.tool}:${s.sessionId}`)).toEqual(
      expectedTieOrder,
    );
  });

  it("derives opaque SHA-256 planGroup per Claude org, syncs to pool, optimizes agy to 2 calls with raised timeouts & (timed out) advisories, and fixes APFS disk % + swap/disk/mem warn thresholds", async () => {
    const baseTmp = makeTempDir("headrace-v091-telemetry-");
    const fakeHome = path.join(baseTmp, "home");
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".claude-account2"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".claude-account1"), { recursive: true });

    const agyCalls: Array<{ args: readonly string[]; timeout?: number }> = [];
    const claudeTimeouts: number[] = [];

    const orgPersonal = "org_PERSONAL_PRIVATE_111111";
    const orgGrata = "org_GRATA_WORK_222222";
    const expectedPersonalGroup = `anthropic:sub-${createHash("sha256")
      .update(`headrace-plan-group-v1:${orgPersonal}`)
      .digest("hex")
      .slice(0, 12)}`;
    const expectedGrataGroup = `anthropic:sub-${createHash("sha256")
      .update(`headrace-plan-group-v1:${orgGrata}`)
      .digest("hex")
      .slice(0, 12)}`;

    const healthyExecFile: ExecFileFn = async (cmd, args, opts) => {
      if (cmd === "agy") {
        agyCalls.push({ args, timeout: opts?.timeout });
        if (args[0] === "usage") {
          return {
            stdout: JSON.stringify({
              status: "SUCCESS",
              command: {
                data: {
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }],
                    },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        if (args[0] === "models") {
          return { stdout: "gemini-4-neon-xhigh\tGemini Neon\n", stderr: "" };
        }
        if (args[0] === "login") {
          throw new Error("agy login --status must NOT be spawned when usage succeeds!");
        }
      }
      if (cmd === "claude" && args[0] === "auth") {
        claudeTimeouts.push(opts?.timeout ?? 0);
        const cfg = opts?.env?.CLAUDE_CONFIG_DIR;
        if (cfg?.endsWith(".claude-account2")) {
          return {
            stdout: JSON.stringify({
              loggedIn: true,
              subscriptionType: "max",
              planTier: "max_20x",
              organizationUuid: orgGrata,
              email: "work@grata.invalid",
            }),
            stderr: "",
          };
        }
        if (cfg?.endsWith(".claude-account1")) {
          // Shares same personal org -> must produce identical planGroup!
          return {
            stdout: JSON.stringify({
              loggedIn: true,
              subscriptionType: "max",
              planTier: "max_20x",
              orgId: orgPersonal,
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            loggedIn: true,
            subscriptionType: "max",
            planTier: "max_20x",
            orgId: orgPersonal,
            email: "personal@example.invalid",
          }),
          stderr: "",
        };
      }
      const err = new Error(`ENOENT ${cmd}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    const snap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      execFile: healthyExecFile,
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });

    // 1. agy 2-call optimization + raised 15s / 12s timeouts!
    expect(agyCalls.map((c) => c.args[0])).toEqual(["usage", "models"]);
    expect(agyCalls.every((c) => c.timeout === 15_000)).toBe(true);
    expect(claudeTimeouts.every((t) => t === 12_000)).toBe(true);
    const agyProv = snap.providers.find((p) => p.provider === "antigravity");
    expect(agyProv?.authenticated).toBe(true);
    expect(agyProv?.installed).toBe(true);

    // 2. Distinct Claude orgs get distinct SHA-256 planGroups; same org shares planGroup; zero PII leak!
    const primary = snap.providers.find((p) => p.accountId === "claude-code-primary");
    const acc2 = snap.providers.find((p) => p.accountId === "claude-code-account2");
    const acc1 = snap.providers.find((p) => p.accountId === "claude-code-account1");
    expect(primary?.planGroup).toBe(expectedPersonalGroup);
    expect(acc1?.planGroup).toBe(expectedPersonalGroup);
    expect(acc2?.planGroup).toBe(expectedGrataGroup);
    expect(primary?.planGroup).not.toBe(acc2?.planGroup);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain(orgPersonal);
    expect(serialized).not.toContain(orgGrata);
    expect(serialized).not.toContain("work@grata.invalid");
    expect(serialized).not.toContain("personal@example.invalid");

    // 3. syncLocalTelemetryToPool propagates planGroup onto persisted AccountRecords
    const store = new HeadraceStore(path.join(baseTmp, "hr-home"));
    await syncLocalTelemetryToPool(store, snap, { nowMs: NOW });
    const savedPool = store.loadPool();
    expect(savedPool.find((a) => a.id === "claude-code-primary")?.planGroup).toBe(
      expectedPersonalGroup,
    );
    expect(savedPool.find((a) => a.id === "claude-code-account2")?.planGroup).toBe(
      expectedGrataGroup,
    );

    // 4. Fallback `agy login --status` IS invoked when `agy usage` times out, and advisories include `(timed out)`
    let loginFallbackCalled = false;
    const timeoutSnap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      execFile: async (cmd, args) => {
        if (cmd === "agy" && args[0] === "usage") {
          const err = new Error("Command failed: agy usage --json") as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
          };
          err.killed = true;
          err.signal = "SIGTERM";
          throw err;
        }
        if (cmd === "agy" && args[0] === "models") {
          return { stdout: "gemini-4-neon-xhigh\tGemini Neon\n", stderr: "" };
        }
        if (cmd === "agy" && args[0] === "login") {
          loginFallbackCalled = true;
          return { stdout: "Signed in via Google OAuth\n", stderr: "" };
        }
        if (cmd === "claude" && args[0] === "auth") {
          const err = new Error(
            "Command failed: claude auth status --json",
          ) as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          err.killed = true;
          err.signal = "SIGTERM";
          throw err;
        }
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });
    expect(loginFallbackCalled).toBe(true);
    const agyTimeout = timeoutSnap.providers.find((p) => p.provider === "antigravity");
    expect(agyTimeout?.authenticated).toBe(true);
    expect(agyTimeout?.advisories[0]).toContain("(timed out)");
    const claudeTimeout = timeoutSnap.providers.find((p) => p.accountId === "claude-code-primary");
    expect(claudeTimeout?.advisories[0]).toContain("(timed out)");

    // 5. APFS `/System/Volumes/Data` disk % calculation & fallback + swap/disk/mem warn thresholds
    const dfTargets: string[] = [];
    const apfsHealth = await collectHostInfraHealth({
      platform: "darwin",
      nowMs: NOW,
      execFile: async (cmd, args) => {
        if (args[0] === "--version") return { stdout: `${cmd} 1.0.0\n`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "personal\n", stderr: "" };
        if (cmd === "work-radar") return { stdout: "[]", stderr: "" };
        if (cmd === "agent-sync") return { stdout: "[OK] healthy\n", stderr: "" };
        if (cmd === "launchctl") return { stdout: '{ "PID" = 123; }', stderr: "" };
        if (cmd === "vm_stat") {
          const totalPages = Math.round(os.totalmem() / 16384);
          const availPages = Math.floor(totalPages * 0.5);
          return {
            stdout: `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${availPages}.\n`,
            stderr: "",
          };
        }
        if (cmd === "df") {
          dfTargets.push(args[args.length - 1] ?? "");
          if (args.includes("/System/Volumes/Data")) {
            // Real APFS Data volume: 926.3 GB total, 76.4 GB free -> 91.75% used!
            return {
              stdout:
                "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s5 971298980 832902460 80111206 92% /System/Volumes/Data\n",
              stderr: "",
            };
          }
          // Read-only APFS root snapshot would misleadingly report 14% Capacity
          return {
            stdout:
              "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 971298980 12348288 80111206 14% /\n",
            stderr: "",
          };
        }
        if (cmd === "sysctl") {
          return { stdout: "total = 4096.00M  used = 512.00M  free = 3584.00M\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(dfTargets).toEqual(["/System/Volumes/Data"]);
    expect(apfsHealth.hostHeadroom?.diskUsedPercent).toBeCloseTo(91.75, 1);
    expect(apfsHealth.checks.find((c) => c.name === "host-headroom")?.status).toBe("warn");
    expect(apfsHealth.checks.find((c) => c.name === "host-headroom")?.summary).toContain(
      "91.8% used",
    );

    // Fallback to `/` on darwin when `/System/Volumes/Data` fails still computes real (total - avail)/total %
    const fallbackTargets: string[] = [];
    const fallbackHealth = await collectHostInfraHealth({
      platform: "darwin",
      nowMs: NOW,
      execFile: async (cmd, args) => {
        if (args[0] === "--version") return { stdout: `${cmd} 1.0.0\n`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "personal\n", stderr: "" };
        if (cmd === "work-radar") return { stdout: "[]", stderr: "" };
        if (cmd === "agent-sync") return { stdout: "[OK] healthy\n", stderr: "" };
        if (cmd === "launchctl") return { stdout: '{ "PID" = 123; }', stderr: "" };
        if (cmd === "vm_stat") {
          const totalPages = Math.round(os.totalmem() / 16384);
          const availPages = Math.floor(totalPages * 0.5);
          return {
            stdout: `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${availPages}.\n`,
            stderr: "",
          };
        }
        if (cmd === "df") {
          fallbackTargets.push(args[args.length - 1] ?? "");
          if (args.includes("/System/Volumes/Data")) {
            throw new Error("df: /System/Volumes/Data: No such file or directory");
          }
          return {
            stdout:
              "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 971298980 12348288 80111206 14% /\n",
            stderr: "",
          };
        }
        if (cmd === "sysctl") {
          return { stdout: "total = 4096.00M  used = 256.00M  free = 3840.00M\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(fallbackTargets).toEqual(["/System/Volumes/Data", "/"]);
    expect(fallbackHealth.hostHeadroom?.diskUsedPercent).toBeCloseTo(91.75, 1);

    // High swap (>= 85%, e.g. 94.85%) warns even when RAM and disk are healthy!
    const swapWarnHealth = await collectHostInfraHealth({
      platform: "darwin",
      nowMs: NOW,
      execFile: async (cmd, args) => {
        if (args[0] === "--version") return { stdout: `${cmd} 1.0.0\n`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "personal\n", stderr: "" };
        if (cmd === "work-radar") return { stdout: "[]", stderr: "" };
        if (cmd === "agent-sync") return { stdout: "[OK] healthy\n", stderr: "" };
        if (cmd === "launchctl") return { stdout: '{ "PID" = 123; }', stderr: "" };
        return { stdout: "", stderr: "" };
      },
      getHostHeadroom: async () => ({
        platform: "darwin",
        arch: "arm64",
        cpuCount: 12,
        loadAvg1m: 2.1,
        totalMemoryMb: 36_864,
        freeMemoryMb: 18_432,
        usedMemoryPercent: 50,
        diskTotalGb: 926.3,
        diskAvailableGb: 450,
        diskUsedPercent: 51.4,
        swapUsedMb: 9_713,
        swapTotalMb: 10_240, // 94.85% swap used!
      }),
    });
    expect(swapWarnHealth.checks.find((c) => c.name === "host-headroom")?.status).toBe("warn");
    expect(swapWarnHealth.checks.find((c) => c.name === "host-headroom")?.summary).toContain(
      "94.9% used",
    );

    // Low free RAM (<= 15% free) warns even when disk and swap are healthy!
    const memWarnHealth = await collectHostInfraHealth({
      platform: "darwin",
      nowMs: NOW,
      execFile: async (cmd, args) => {
        if (args[0] === "--version") return { stdout: `${cmd} 1.0.0\n`, stderr: "" };
        if (cmd === "agswitch") return { stdout: "personal\n", stderr: "" };
        if (cmd === "work-radar") return { stdout: "[]", stderr: "" };
        if (cmd === "agent-sync") return { stdout: "[OK] healthy\n", stderr: "" };
        if (cmd === "launchctl") return { stdout: '{ "PID" = 123; }', stderr: "" };
        return { stdout: "", stderr: "" };
      },
      getHostHeadroom: async () => ({
        platform: "darwin",
        arch: "arm64",
        cpuCount: 12,
        loadAvg1m: 2.1,
        totalMemoryMb: 36_864,
        freeMemoryMb: 4_800, // ~13.0% free <= 15%
        usedMemoryPercent: 86.98,
        diskTotalGb: 926.3,
        diskAvailableGb: 450,
        diskUsedPercent: 51.4,
        swapUsedMb: 512,
        swapTotalMb: 4_096,
      }),
    });
    expect(memWarnHealth.checks.find((c) => c.name === "host-headroom")?.status).toBe("warn");
  });

  it("tags each Claude profile's local usage with its zero-PII accountLabel and preserves primary ownership even when secondary profiles are passed first", async () => {
    const fakeHome = makeTempDir("headrace-claude-profile-attr-");
    const makeAssistantRow = (id: string, model: string, costUsd: number) =>
      [
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(NOW - 10 * 60_000).toISOString(),
          requestId: `req_${id}`,
          message: {
            id: `msg_${id}`,
            model,
            usage: { input_tokens: 1_000, output_tokens: 500 },
          },
        }),
        JSON.stringify({
          type: "cost-state",
          timestamp: new Date(NOW - 9 * 60_000).toISOString(),
          sessionId: `sess_${id}`,
          totalCostUSD: costUsd,
          modelUsage: {
            [model]: { inputTokens: 1_000, outputTokens: 500, costUSD: costUsd },
          },
        }),
      ].join("\n");

    writeFileDeep(
      path.join(fakeHome, ".claude/projects/repo/s-primary.jsonl"),
      `${makeAssistantRow("p", "claude-opus-4-6", 594.16)}\n`,
    );
    writeFileDeep(
      path.join(fakeHome, ".claude-account1/projects/repo/s-acc1.jsonl"),
      `${makeAssistantRow("1", "claude-sonnet-4-6", 11.25)}\n`,
    );
    writeFileDeep(
      path.join(fakeHome, ".claude-account2/projects/repo/s-acc2.jsonl"),
      `${makeAssistantRow("2", "claude-sonnet-4-6", 24.75)}\n`,
    );

    const mockClaudeExec: ExecFileFn = async (cmd, args) => {
      if (cmd === "claude" && args[0] === "auth") {
        return {
          stdout: JSON.stringify({ loggedIn: true, subscriptionType: "max", planTier: "max_20x" }),
          stderr: "",
        };
      }
      const err = new Error(`ENOENT ${cmd}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    };

    const snap = await collectLocalTelemetry({
      homeDir: fakeHome,
      nowMs: NOW,
      execFile: mockClaudeExec,
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    });

    const primaryUsage = snap.usageByModel.find(
      (u) => u.provider === "anthropic" && u.accountLabel === "Claude Code (Default)",
    );
    const acc1Usage = snap.usageByModel.find(
      (u) => u.provider === "anthropic" && u.accountLabel === "Claude Code (Account 1)",
    );
    const acc2Usage = snap.usageByModel.find(
      (u) => u.provider === "anthropic" && u.accountLabel === "Claude Code (Account 2)",
    );
    expect(primaryUsage?.estimatedCostUsd).toBe(594.16);
    expect(acc1Usage?.estimatedCostUsd).toBe(11.25);
    expect(acc2Usage?.estimatedCostUsd).toBe(24.75);

    // When explicit candidates list secondary BEFORE primary with a symlinked projects/ dir and PII in label,
    // primary still owns ~/.claude/projects and zero PII/paths leak into accountLabel.
    const symlinkHome = makeTempDir("headrace-claude-profile-order-");
    writeFileDeep(
      path.join(symlinkHome, ".claude/projects/repo/s-primary.jsonl"),
      `${makeAssistantRow("sym", "claude-opus-4-6", 123.45)}\n`,
    );
    fs.mkdirSync(path.join(symlinkHome, ".claude-account2"), { recursive: true });
    fs.symlinkSync(
      path.join(symlinkHome, ".claude/projects"),
      path.join(symlinkHome, ".claude-account2/projects"),
    );

    const orderedSnap = await collectLocalTelemetry({
      homeDir: symlinkHome,
      nowMs: NOW,
      execFile: mockClaudeExec,
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      claudeConfigDirs: [
        {
          id: "claude-code-account2",
          label: "alice@example.com /Users/alice/.claude-account2",
          dir: path.join(symlinkHome, ".claude-account2"),
          useHostHome: false,
        },
        {
          id: "claude-code-primary",
          label: "primary@example.com",
          dir: path.join(symlinkHome, ".claude"),
          useHostHome: true,
        },
      ],
    });

    const primaryProv = orderedSnap.providers.find((p) => p.accountId === "claude-code-primary");
    const acc2Prov = orderedSnap.providers.find((p) => p.accountId === "claude-code-account2");
    expect(primaryProv?.label).toBe("Claude Code (Default)");
    expect(acc2Prov?.label).toBe("Claude Code (Account 2)");
    expect(primaryProv?.usage).toHaveLength(1);
    expect(primaryProv?.usage[0]?.accountLabel).toBe("Claude Code (Default)");
    expect(primaryProv?.usage[0]?.estimatedCostUsd).toBe(123.45);
    expect(acc2Prov?.usage).toHaveLength(0);
    const serialized = JSON.stringify(orderedSnap);
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("primary@example.com");
    expect(serialized).not.toContain("/Users/alice");

    // Path-bearing cand.id, secret-bearing cand.label (uppercase [REDACTED]), and >64-char PII labels
    // MUST fall back safely without leaking paths, usernames, or partial redaction markers.
    const hostileHome = makeTempDir("headrace-claude-hostile-labels-");
    for (const dirName of [".claude-a", ".claude-b", ".claude-c", ".claude-d"]) {
      fs.mkdirSync(path.join(hostileHome, dirName), { recursive: true });
    }
    const longPiiLabel = `${"Work Profile ".repeat(6)}secret.user@corp.example.com`;
    const hostileSnap = await collectLocalTelemetry({
      homeDir: hostileHome,
      nowMs: NOW,
      execFile: mockClaudeExec,
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      claudeConfigDirs: [
        {
          id: "/Users/alice/.claude-work",
          label: "alice@example.com",
          dir: path.join(hostileHome, ".claude-a"),
          useHostHome: false,
        },
        {
          id: "C:\\Users\\bob\\.claude-corp",
          label: "/Users/bob/.claude",
          dir: path.join(hostileHome, ".claude-b"),
          useHostHome: false,
        },
        {
          id: "claude-code-account2",
          label: "Claude sk-ant-api03-1234567890abcdefghijklmnop",
          dir: path.join(hostileHome, ".claude-c"),
          useHostHome: false,
        },
        {
          id: "claude-code-account3",
          label: longPiiLabel,
          dir: path.join(hostileHome, ".claude-d"),
          useHostHome: false,
        },
      ],
    });
    const labels = hostileSnap.providers
      .filter((p) => p.provider === "anthropic")
      .map((p) => p.label);
    expect(labels).toEqual([
      "Claude Code",
      "Claude Code",
      "Claude Code (Account 2)",
      "Claude Code (Account 3)",
    ]);
    const labelPayload = JSON.stringify({
      labels,
      usageLabels: hostileSnap.usageByModel.map((u) => u.accountLabel),
      sessionLabels: hostileSnap.activeSessions.map((s) => s.accountLabel),
    });
    expect(labelPayload).not.toContain("/Users/alice");
    expect(labelPayload).not.toContain("C:\\\\Users\\\\bob");
    expect(labelPayload).not.toContain("sk-ant-api03");
    expect(labelPayload).not.toContain("[REDACTED]");
    expect(labelPayload).not.toContain("secret.user@corp.example.com");
  });
});
