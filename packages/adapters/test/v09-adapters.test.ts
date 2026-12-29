import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGY_LOCKDOWN_SETTINGS,
  AGY_LOCKDOWN_SETTINGS_JSON,
  AdapterRegistry,
  AgyCliAdapter,
  ClaudeCliAdapter,
  CodexCliAdapter,
  DEFAULT_OLLAMA_BASE_URL,
  OllamaAdapter,
  buildAgyArgs,
  buildAgyStreamInputLine,
  buildVaultLoginPlan,
  clampAgyEffort,
  discoverOllama,
  ensureIsolatedAccountHome,
  parseAgyJsonOutput,
  parseAgyStreamLine,
  parseAgyUsagePayload,
  parseCliQuotaPayload,
  readClaudeLocalQuotaLimits,
  readClaudeLocalQuotaLimitsAsync,
  readCodexRolloutQuota,
  resolveAgyModelAndEffort,
  resolveOllamaBaseUrl,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, script: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

function writeFileDeep(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeAgyAccount(patch: Partial<AccountRecord> = {}): AccountRecord {
  const base = createDemoPool(NOW)[2];
  if (!base) throw new Error("missing demo account");
  return {
    ...base,
    id: "antigravity-host",
    label: "Antigravity (Host)",
    provider: "antigravity",
    adapterKind: "agy_cli",
    useHostHome: true,
    quotaPools: {
      gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
      "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
    },
    models: ["gemini-4-neon-xhigh", "claude-opus-5-5-high"],
    ...patch,
  };
}

function makeOllamaAccount(patch: Partial<AccountRecord> = {}): AccountRecord {
  const base = createDemoPool(NOW)[4];
  if (!base) throw new Error("missing demo account");
  return {
    ...base,
    id: "ollama-local",
    label: "Ollama (Local)",
    provider: "local",
    billingKind: "local_free",
    adapterKind: "ollama",
    baseUrl: undefined,
    apiKeyEnvVar: undefined,
    apiKeySecretRef: undefined,
    models: ["qwen3-coder:30b"],
    ...patch,
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("v0.9.0 quota parsers (Antigravity dual-pool, snake_case Codex rollouts, Claude 429 quotaLimits)", () => {
  it("parses agy usage --json command.data.groups[] into pool-scoped QuotaWindow[] with omitted reset_time synthesis", () => {
    const payload = {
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
                  reset_time: "2027-01-03T02:57:19.000Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.85,
                  reset_time: "2026-12-29T21:00:00.000Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    };

    const snap = parseAgyUsagePayload(payload, NOW);
    expect(snap.source).toBe("cli_rpc");
    expect(snap.capturedAt).toBe(new Date(NOW).toISOString());
    expect(snap.windows).toHaveLength(4);

    const gemWeekly = snap.windows.find((w) => w.poolId === "gemini" && w.kind === "weekly");
    const gem5h = snap.windows.find((w) => w.poolId === "gemini" && w.kind === "burst_5h");
    const tpWeekly = snap.windows.find((w) => w.poolId === "3p" && w.kind === "weekly");
    const tp5h = snap.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h");

    expect(gemWeekly).toMatchObject({
      kind: "weekly",
      poolId: "gemini",
      remainingFraction: 0.91,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: "2027-01-03T02:57:19.000Z",
    });
    expect(gem5h).toMatchObject({
      kind: "burst_5h",
      poolId: "gemini",
      remainingFraction: 0.85,
      windowDurationMs: 5 * HOUR_MS,
      resetsAt: "2026-12-29T21:00:00.000Z",
    });
    expect(tpWeekly).toMatchObject({
      kind: "weekly",
      poolId: "3p",
      remainingFraction: 1,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: new Date(NOW + 7 * DAY_MS).toISOString(),
    });
    expect(tp5h).toMatchObject({
      kind: "burst_5h",
      poolId: "3p",
      remainingFraction: 1,
      windowDurationMs: 5 * HOUR_MS,
      resetsAt: new Date(NOW + 5 * HOUR_MS).toISOString(),
    });

    // Also supports JSON string input, clamping, and prototype-safe pool IDs
    const fromString = parseAgyUsagePayload(JSON.stringify(payload), NOW);
    expect(fromString.windows).toHaveLength(4);

    const edgeSnap = parseAgyUsagePayload(
      {
        groups: [
          {
            name: "__proto__",
            buckets: [{ id: "custom-daily", window: "daily", remaining_fraction: 1.5 }],
          },
        ],
      },
      NOW,
    );
    expect(edgeSnap.windows).toHaveLength(1);
    expect(edgeSnap.windows[0]?.poolId).toBe("default");
    expect(edgeSnap.windows[0]?.remainingFraction).toBe(1);
    expect(parseAgyUsagePayload(null, NOW).windows).toEqual([]);
    expect(parseAgyUsagePayload("not-json", NOW).windows).toEqual([]);
  });

  it("normalizes snake_case Codex rollout fields, rateLimitsByLimitId.codex, and Claude 429 quotaLimits without breaking camelCase", () => {
    const resetWeeklySec = Math.floor((NOW + 4 * DAY_MS) / 1000);
    const reset5hSec = Math.floor((NOW + 3 * HOUR_MS) / 1000);

    // 1. Snake_case Codex rollout payload
    const codexSnake = parseCliQuotaPayload(
      "openai",
      {
        rate_limits: {
          rate_limit_reached_type: "five_hour",
          primary: { used_percent: 23, window_minutes: 10080, resets_at: resetWeeklySec },
          secondary: { used_percent: 40, window_minutes: 300, resets_at: reset5hSec },
        },
      },
      NOW,
    );
    expect(codexSnake.limitReached).toBe("five_hour");
    expect(codexSnake.windows).toHaveLength(2);
    expect(codexSnake.windows.find((w) => w.kind === "weekly")).toMatchObject({
      remainingFraction: 0.77,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: new Date(resetWeeklySec * 1000).toISOString(),
    });
    expect(codexSnake.windows.find((w) => w.kind === "burst_5h")).toMatchObject({
      remainingFraction: 0.6,
      windowDurationMs: 5 * HOUR_MS,
      resetsAt: new Date(reset5hSec * 1000).toISOString(),
    });

    // 2. Codex app-server rateLimitsByLimitId.codex (when rateLimits is null)
    const codexById = parseCliQuotaPayload(
      "openai",
      {
        rateLimits: null,
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: reset5hSec },
            secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: resetWeeklySec },
          },
          other_model: {
            primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: reset5hSec },
          },
        },
      },
      NOW,
    );
    expect(codexById.windows).toHaveLength(2);
    expect(codexById.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(0.88);
    expect(codexById.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(0.65);

    // 3. Claude 429 quotaLimits (flat shape with Unix-second resetsAt)
    const claude429Flat = parseCliQuotaPayload(
      "anthropic",
      {
        quotaLimits: {
          status: "rejected",
          rateLimitType: "seven_day",
          resetsAt: resetWeeklySec,
        },
      },
      NOW,
    );
    expect(claude429Flat.limitReached).toBe("seven_day");
    expect(claude429Flat.windows).toHaveLength(1);
    expect(claude429Flat.windows[0]).toMatchObject({
      kind: "weekly",
      remainingFraction: 0,
      windowDurationMs: 7 * DAY_MS,
      resetsAt: new Date(resetWeeklySec * 1000).toISOString(),
    });

    // 4. Claude 429 quotaLimits (five_hour + keyed map + expired rejection ignored)
    const claude429Keyed = parseCliQuotaPayload(
      "anthropic",
      {
        quotaLimits: {
          five_hour: { status: "rejected", resetsAt: reset5hSec },
          seven_day: { status: "rejected", resetsAt: Math.floor((NOW - 60_000) / 1000) },
        },
      },
      NOW,
    );
    expect(claude429Keyed.windows).toHaveLength(1);
    expect(claude429Keyed.windows[0]?.kind).toBe("burst_5h");
    expect(claude429Keyed.windows[0]?.remainingFraction).toBe(0);
    expect(claude429Keyed.limitReached).toBe("five_hour");

    // 5. Existing camelCase Codex + Claude utilization still works identically
    const camelCodex = parseCliQuotaPayload(
      "openai",
      {
        rateLimits: {
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: reset5hSec },
          rateLimitReachedType: "burst_5h",
        },
      },
      NOW,
    );
    expect(camelCodex.windows[0]?.remainingFraction).toBe(0.75);
    expect(camelCodex.limitReached).toBe("burst_5h");
  });
});

describe("v0.9.0 AgyCliAdapter (completion, effort clamping, stream-json, dual-pool probe, PII scrubbing)", () => {
  it("clamps --effort safely per model family, resolves suffixed models without conflicts, and builds stdin-only hardened args without -p", () => {
    expect(clampAgyEffort("gemini-4-neon-high", undefined, "max")).toBe("xhigh");
    expect(clampAgyEffort("gemini-4-neon-high", "max", undefined)).toBe("xhigh");
    expect(clampAgyEffort("gemini-4-neon-high", "medium", "xhigh")).toBe("medium");
    expect(clampAgyEffort("gemini-4-neon", "none", undefined)).toBe("low");
    expect(clampAgyEffort("gemini-4-carbon", "xhigh", undefined)).toBe("high");
    expect(clampAgyEffort("gemini-4-carbon-high", undefined, "max")).toBe("high");
    expect(clampAgyEffort("gemini-pro-orchestrator", "xhigh", "max")).toBeUndefined();
    expect(clampAgyEffort("gemini-pro-orchestrator-neon", "high", "max")).toBeUndefined();
    expect(clampAgyEffort("claude-opus-5-5-high", undefined, "max")).toBe("high");
    expect(clampAgyEffort("claude-opus-5-5-high", "none", undefined)).toBe("low");
    expect(clampAgyEffort("claude-sonnet-5-5", undefined, "xhigh")).toBe("high");
    expect(clampAgyEffort("claude-opus-5.5", "max", "max")).toBe("high");
    expect(clampAgyEffort("claude-opus-5-5-high", "low", "high")).toBe("low");
    expect(clampAgyEffort("gemini-4-neon-high", undefined, undefined)).toBeUndefined();

    // Effort-suffixed models never conflict with --effort on agy 1.6.5:
    // 1. Embedded effort already within effortCap (no explicit request.effort) -> omit --effort
    expect(resolveAgyModelAndEffort("gemini-4-neon-high", undefined, "max")).toEqual({
      model: "gemini-4-neon-high",
    });
    expect(resolveAgyModelAndEffort("claude-opus-5-5-high", undefined, "max")).toEqual({
      model: "claude-opus-5-5-high",
    });
    // 2. Explicit request.effort differing from suffix -> rewrite to base model + --effort
    expect(resolveAgyModelAndEffort("gemini-4-neon-high", "xhigh", "max")).toEqual({
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(resolveAgyModelAndEffort("claude-opus-5-5-high", "none", undefined)).toEqual({
      model: "claude-opus-5-5",
      effort: "low",
    });
    // 3. Lower effortCap than suffix -> enforce cap by rewriting to base model + --effort
    expect(resolveAgyModelAndEffort("gemini-4-neon-xhigh", undefined, "medium")).toEqual({
      model: "gemini-4-neon",
      effort: "medium",
    });
    // 4. Orchestrator omits --effort unconditionally
    expect(resolveAgyModelAndEffort("gemini-pro-orchestrator", "xhigh", "max")).toEqual({
      model: "gemini-pro-orchestrator",
    });

    // Lockdown settings include all valid agy 1.6.5 global deny rules (and omit invalid edit_file(*))
    expect(AGY_LOCKDOWN_SETTINGS.permissions.deny).toEqual([
      "command(*)",
      "read_file(*)",
      "write_file(*)",
      "mcp(*)",
      "read_url(*)",
      "execute_url(*)",
      "download_url(*)",
      "escalate_admin(*)",
    ]);
    expect(AGY_LOCKDOWN_SETTINGS.permissions.deny).not.toContain("edit_file(*)");
    expect(JSON.parse(AGY_LOCKDOWN_SETTINGS_JSON)).toEqual(AGY_LOCKDOWN_SETTINGS);

    // CLI args ALWAYS use stream-json stdin/stdout + --sandbox + --mode plan + --settings lockdown
    // and NEVER place prompts in OS argv (-p / -p=).
    expect(
      buildAgyArgs({
        model: "gemini-4-neon-high",
        effortCap: "max",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--no-server",
      "--sandbox",
      "--mode",
      "plan",
      "--settings",
      AGY_LOCKDOWN_SETTINGS_JSON,
      "--model",
      "gemini-4-neon-high",
    ]);

    expect(
      buildAgyArgs({
        model: "gemini-4-neon",
        effort: "max",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--no-server",
      "--sandbox",
      "--mode",
      "plan",
      "--settings",
      AGY_LOCKDOWN_SETTINGS_JSON,
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);

    expect(
      buildAgyArgs({
        model: "claude-opus-5-5-high",
        effort: "low",
        effortCap: "max",
      }),
    ).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--no-server",
      "--sandbox",
      "--mode",
      "plan",
      "--settings",
      AGY_LOCKDOWN_SETTINGS_JSON,
      "--model",
      "claude-opus-5-5",
      "--effort",
      "low",
    ]);

    expect(() =>
      buildAgyArgs({
        model: "--dangerously-skip-permissions",
      }),
    ).toThrow(/Invalid model/i);
  });

  it("executes complete() via stdin in ephemeral cwd with scrubbed API keys, host HOME preserved, lockdown settings, and pool-aware 429/auth mapping", async () => {
    const tmpDir = makeTempDir("headrace-agy-complete-");
    const fakeAgy = path.join(tmpDir, "fake-agy.mjs");
    vi.stubEnv("OPENAI_API_KEY", "sk-secret-openai-must-scrub");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-secret-must-scrub");
    vi.stubEnv("GEMINI_API_KEY", "AIzaSySecretKeyMustScrub123456");

    writeExecutable(
      fakeAgy,
      `
      const args = process.argv.slice(2);
      const modelIdx = args.indexOf("--model");
      const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
      if (process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY) {
        console.error("LEAKED_KEY");
        process.exit(2);
      }
      if (args.some((a) => a === "-p" || a.startsWith("-p="))) {
        console.error("PROMPT_IN_ARGV_FORBIDDEN");
        process.exit(3);
      }
      let stdin = "";
      process.stdin.on("data", (c) => { stdin += c.toString("utf8"); });
      process.stdin.on("end", () => {
        const msg = JSON.parse(stdin.trim());
        if (model === "claude-opus-5-5-high") {
          console.log(JSON.stringify({
            status: "ERROR",
            error: {
              code: "RESOURCE_EXHAUSTED",
              message: "429 weekly limit reached for 3p pool (user secret@example.com)",
              reset_time: "2027-01-03T00:00:00Z"
            }
          }));
          process.exit(1);
        }
        if (model === "gemini-auth-fail") {
          console.error("Not signed in for account secret.dev@corp.io org_1234567890; run agy login");
          process.exit(1);
        }
        console.log(JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: JSON.stringify({
              args,
              cwd: process.cwd(),
              home: process.env.HOME,
              stdinPrompt: msg.message?.content,
            }),
            usage: { input_tokens: 42, output_tokens: 18 }
          }
        }));
      });
      `,
    );

    const adapter = new AgyCliAdapter({ binary: fakeAgy, headraceHome: path.join(tmpDir, "hr") });
    const acc = makeAgyAccount({ effortCap: "max" });
    expect(adapter.supports(acc)).toBe(true);

    // 1. Successful completion preserves host HOME, runs in ephemeral cwd, passes tiny prompt ONLY over stdin
    const okRes = await adapter.complete(acc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      const meta = JSON.parse(okRes.response.content) as {
        args: string[];
        cwd: string;
        home: string;
        stdinPrompt: string;
      };
      expect(meta.args).toEqual([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disable-slash-commands",
        "--no-server",
        "--sandbox",
        "--mode",
        "plan",
        "--settings",
        AGY_LOCKDOWN_SETTINGS_JSON,
        "--model",
        "gemini-4-neon-high",
      ]);
      expect(meta.args.join(" ")).not.toContain("Hello");
      expect(meta.stdinPrompt).toBe("[USER]\nHello");
      expect(meta.cwd).not.toBe(process.cwd());
      expect(meta.home).toBe(process.env.HOME ?? os.homedir());
      expect(okRes.response.usage).toEqual({
        promptTokens: 42,
        completionTokens: 18,
        totalTokens: 60,
      });
    }

    // 2. 429 error on Claude 5.5 maps poolId: "3p", windowKind: "weekly", resetsAt, and scrubs PII
    const rateRes = await adapter.complete(acc, {
      model: "claude-opus-5-5-high",
      messages: [{ role: "user", content: "Review" }],
    });
    expect(rateRes.ok).toBe(false);
    if (!rateRes.ok) {
      expect(rateRes.error.httpStatus).toBe(429);
      expect(rateRes.error.poolId).toBe("3p");
      expect(rateRes.error.windowKind).toBe("weekly");
      expect(rateRes.error.resetsAt).toBe("2027-01-03T00:00:00.000Z");
      expect(rateRes.error.message).not.toContain("secret@example.com");
    }

    // 3. Auth error maps 401 with NO poolId and scrubs email & orgId
    const authRes = await adapter.complete(acc, {
      model: "gemini-auth-fail",
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.error.httpStatus).toBe(401);
      expect(authRes.error.poolId).toBeUndefined();
      expect(authRes.error.message).not.toContain("secret.dev@corp.io");
      expect(authRes.error.message).not.toContain("org_1234567890");
    }

    // 4. Isolated home mode (useHostHome: false) isolates HOME and rejects vaultDir traversal
    const isolatedAcc = makeAgyAccount({ useHostHome: false, vaultDir: "agy-iso" });
    const isoRes = await adapter.complete(isolatedAcc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(isoRes.ok).toBe(true);
    if (isoRes.ok) {
      const meta = JSON.parse(isoRes.response.content) as { home: string };
      expect(meta.home).toContain(path.join("vault", "accounts", "agy-iso", "agy", "home"));
    }

    const badVault = makeAgyAccount({ useHostHome: false, vaultDir: "../../etc" });
    const badRes = await adapter.complete(badVault, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "Hi" }],
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.localCode).toBe("account_misconfigured");
    }
  });

  it("streams NDJSON deltas cleanly via completeStream() with onStart/onDelta/onDone and preserves pre-start failover on 429", async () => {
    const tmpDir = makeTempDir("headrace-agy-stream-");
    const fakeAgy = path.join(tmpDir, "fake-agy-stream.mjs");

    writeExecutable(
      fakeAgy,
      `
      const args = process.argv.slice(2);
      const model = args[args.indexOf("--model") + 1];
      if (!args.includes("stream-json")) {
        console.error("Expected stream-json");
        process.exit(2);
      }
      if (model === "gemini-rate-limited") {
        console.log(JSON.stringify({ type: "init", id: "agy_s_err", model }));
        console.log(JSON.stringify({
          type: "error",
          status: "RATE_LIMITED",
          error: { httpStatus: 429, message: "5h limit reached on gemini pool" }
        }));
        process.exit(1);
      }
      console.log(JSON.stringify({ type: "init", id: "agy_s_1", model }));
      console.log(JSON.stringify({ type: "delta", delta: "Hello " }));
      console.log(JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Antigravity!" } }));
      console.log(JSON.stringify({ type: "result", status: "SUCCESS", usage: { input_tokens: 15, output_tokens: 8 } }));
      `,
    );

    const adapter = new AgyCliAdapter({ binary: fakeAgy });
    const acc = makeAgyAccount({ effortCap: "max" });

    // 1. Clean stream fires onStart -> onDelta(x2) -> onDone
    let startedMeta: { id: string; model: string } | null = null;
    const deltas: string[] = [];
    let doneContent: string | null = null;

    const okStream = await adapter.completeStream(
      acc,
      { model: "claude-opus-5-5-high", messages: [{ role: "user", content: "Stream test" }] },
      {
        onStart: (m) => {
          startedMeta = m;
        },
        onDelta: (d) => deltas.push(d),
        onDone: (r) => {
          doneContent = r.content;
        },
      },
    );
    expect(okStream.ok).toBe(true);
    expect(startedMeta).toEqual({ id: "agy_s_1", model: "claude-opus-5-5-high" });
    expect(deltas).toEqual(["Hello ", "Antigravity!"]);
    expect(doneContent).toBe("Hello Antigravity!");
    if (okStream.ok) {
      expect(okStream.response.usage.totalTokens).toBe(23);
    }

    // 2. Pre-content error MUST NOT fire onStart/onDelta/onDone and preserves poolId: "gemini"
    let errStarted = false;
    let errDone = false;
    const errDeltas: string[] = [];
    const errStream = await adapter.completeStream(
      acc,
      { model: "gemini-rate-limited", messages: [{ role: "user", content: "Stream fail" }] },
      {
        onStart: () => {
          errStarted = true;
        },
        onDelta: (d) => errDeltas.push(d),
        onDone: () => {
          errDone = true;
        },
      },
    );
    expect(errStream.ok).toBe(false);
    expect(errStarted).toBe(false);
    expect(errDone).toBe(false);
    expect(errDeltas).toEqual([]);
    if (!errStream.ok) {
      expect(errStream.error.httpStatus).toBe(429);
      expect(errStream.error.poolId).toBe("gemini");
      expect(errStream.error.windowKind).toBe("burst_5h");
    }

    // Sanity check parsers directly (both real agy 1.6.5 event-discriminated and legacy shapes)
    expect(parseAgyJsonOutput('{"status":"SUCCESS","response":"ok"}').content).toBe("ok");
    expect(parseAgyStreamLine('{"type":"delta","text":"hi"}').delta).toBe("hi");

    // Verbatim agy 1.6.5 stream-json envelopes: init, command_result, step_update, nested result
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "init",
          conversation_id: "conv-165",
          init: { model: "gemini-4-neon-high", cwd: "/tmp" },
        }),
      ),
    ).toEqual({ kind: "start", id: "conv-165", model: "gemini-4-neon-high" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: { step_type: "PLANNER_RESPONSE", text_delta: "Real agy delta" },
        }),
      ),
    ).toMatchObject({ kind: "delta", delta: "Real agy delta" });

    // Thinking deltas must not leak into assistant content
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: { step_type: "PLANNER_RESPONSE", thinking_delta: "internal thoughts" },
        }),
      ),
    ).toEqual({ kind: "ignore" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "conv-165",
            status: "SUCCESS",
            response: "Final real agy response",
            usage: { input_tokens: 120, output_tokens: 45 },
          },
        }),
      ),
    ).toEqual({
      kind: "done",
      id: "conv-165",
      response: "Final real agy response",
      promptTokens: 120,
      completionTokens: 45,
    });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "conv-err",
            status: "ERROR",
            response: "",
            error: 'invalid model selection (--model "x" --effort "y"): conflicts with --effort=y',
          },
        }),
      ),
    ).toMatchObject({
      kind: "error",
      id: "conv-err",
      errorText: 'invalid model selection (--model "x" --effort "y"): conflicts with --effort=y',
    });

    // End-to-end stream with real agy 1.6.5 event envelopes delivered exclusively over stdin
    const real165Bin = path.join(tmpDir, "fake-agy-165.mjs");
    writeExecutable(
      real165Bin,
      `
      const args = process.argv.slice(2);
      if (args.some((a) => a === "-p" || a.startsWith("-p="))) {
        console.error("ARGV_PROMPT_FORBIDDEN");
        process.exit(2);
      }
      if (!args.includes("--input-format") || !args.includes("--sandbox") || !args.includes("--settings")) {
        console.error("MISSING_HARDENED_FLAGS");
        process.exit(2);
      }
      let stdin = "";
      process.stdin.on("data", (c) => { stdin += c.toString("utf8"); });
      process.stdin.on("end", () => {
        const msg = JSON.parse(stdin.trim());
        if (msg.event !== "user" || !msg.message?.content) { process.exit(3); }
        const content = msg.message.content;
        if (content.includes("BAD_MODEL_SELECTION")) {
          console.log(JSON.stringify({
            event: "result",
            result: {
              conversation_id: "",
              status: "ERROR",
              response: "",
              error: 'invalid model selection (--model "gemini-4-neon-high" --effort "xhigh"): --model gemini-4-neon-high conflicts with --effort=xhigh'
            }
          }));
          process.exit(1);
        }
        if (content.length > 65_536) {
          console.log(JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-large",
              status: "SUCCESS",
              response: "len=" + content.length,
              usage: { input_tokens: 500, output_tokens: 12 }
            }
          }));
          return;
        }
        console.log(JSON.stringify({ event: "init", conversation_id: "c165", init: { model: "gemini-4-neon-high" } }));
        console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Hello " } }));
        console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "v1.6.5" } }));
        console.log(JSON.stringify({
          event: "result",
          result: {
            conversation_id: "c165",
            status: "SUCCESS",
            response: "Hello v1.6.5",
            usage: { input_tokens: 20, output_tokens: 5 }
          }
        }));
      });
      `,
    );
    const agy165Adapter = new AgyCliAdapter({ binary: real165Bin });
    const realDeltas: string[] = [];
    const realStreamRes = await agy165Adapter.completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "Real protocol" }] },
      { onDelta: (d) => realDeltas.push(d) },
    );
    expect(realStreamRes.ok).toBe(true);
    expect(realDeltas).toEqual(["Hello ", "v1.6.5"]);
    if (realStreamRes.ok) {
      expect(realStreamRes.response.id).toBe("c165");
      expect(realStreamRes.response.usage.totalTokens).toBe(25);
    }

    // Large prompts (> 64 KiB) also work seamlessly over stream-json stdin
    const hugePrompt = "A".repeat(65_536 + 1024);
    expect(buildAgyStreamInputLine("hi")).toContain('"event":"user"');
    const hugeRes = await agy165Adapter.complete(acc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: hugePrompt }],
    });
    expect(hugeRes.ok).toBe(true);
    if (hugeRes.ok) {
      expect(hugeRes.response.content).toContain(`len=${`[USER]\n${hugePrompt}`.length}`);
    }

    // `invalid model selection` / `conflicts with --effort` classifies as HTTP 400 invalid_request
    const invalidSelRes = await agy165Adapter.completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "BAD_MODEL_SELECTION" }] },
      { onDelta: () => {} },
    );
    expect(invalidSelRes.ok).toBe(false);
    if (!invalidSelRes.ok) {
      expect(invalidSelRes.error.httpStatus).toBe(400);
      expect(invalidSelRes.error.code).toBe("invalid_request");
    }

    // 3. Terminal-only result envelope (no incremental deltas) still fires onStart -> onDelta -> onDone
    const terminalBin = path.join(tmpDir, "fake-agy-terminal.mjs");
    writeExecutable(
      terminalBin,
      'console.log(JSON.stringify({ type: "result", status: "SUCCESS", response: "One-shot result", usage: { input_tokens: 9, output_tokens: 3 } }));',
    );
    const termDeltas: string[] = [];
    let termStarted = false;
    let termDone = "";
    const termRes = await new AgyCliAdapter({ binary: terminalBin }).completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          termStarted = true;
        },
        onDelta: (d) => termDeltas.push(d),
        onDone: (r) => {
          termDone = r.content;
        },
      },
    );
    expect(termRes.ok).toBe(true);
    expect(termStarted).toBe(true);
    expect(termDeltas).toEqual(["One-shot result"]);
    expect(termDone).toBe("One-shot result");

    // 4. Mid-stream AbortSignal cancels cleanly with aborted: true
    const hangBin = path.join(tmpDir, "fake-agy-hang.mjs");
    writeExecutable(
      hangBin,
      'console.log(JSON.stringify({ type: "delta", delta: "partial " })); setInterval(() => {}, 1000);',
    );
    const abortCtrl = new AbortController();
    const hangRes = await new AgyCliAdapter({ binary: hangBin }).completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "hang" }] },
      {
        onDelta: () => abortCtrl.abort(),
      },
      abortCtrl.signal,
    );
    expect(hangRes.ok).toBe(false);
    if (!hangRes.ok) {
      expect(hangRes.error.aborted).toBe(true);
    }
  });

  it("probes live dual-pool quotas via agy usage --json and falls back safely to agy login --status without leaking PII", async () => {
    const tmpDir = makeTempDir("headrace-agy-probe-");
    const usageBin = path.join(tmpDir, "agy-usage.mjs");
    writeExecutable(
      usageBin,
      `
      const args = process.argv.slice(2);
      if (args[0] === "usage" && args[1] === "--json") {
        console.log(JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.72, reset_time: "2027-01-03T00:00:00Z" },
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.65, reset_time: "2026-12-29T22:00:00Z" }
                  ]
                },
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                    { id: "3p-5h", window: "5h", remaining_fraction: 1 }
                  ]
                }
              ]
            }
          }
        }));
      }
      `,
    );

    const acc = makeAgyAccount();
    const probeOk = await new AgyCliAdapter({ binary: usageBin }).probeQuota(acc);
    expect(probeOk.ok).toBe(true);
    if (probeOk.ok) {
      expect(probeOk.quota.windows).toHaveLength(4);
      expect(
        probeOk.quota.windows.find((w) => w.poolId === "gemini" && w.kind === "weekly")
          ?.remainingFraction,
      ).toBe(0.72);
      expect(
        probeOk.quota.windows.find((w) => w.poolId === "3p" && w.kind === "burst_5h")
          ?.remainingFraction,
      ).toBe(1);
    }

    // Fallback when `agy usage --json` fails and `agy login --status` reports signed out
    const signedOutBin = path.join(tmpDir, "agy-signedout.mjs");
    writeExecutable(
      signedOutBin,
      `
      const args = process.argv.slice(2);
      if (args[0] === "usage") { console.error("usage failed"); process.exit(1); }
      if (args[0] === "login" && args[1] === "--status") {
        console.log("Not signed in (last account secret@private.org)");
        process.exit(1);
      }
      `,
    );
    const probeSignedOut = await new AgyCliAdapter({ binary: signedOutBin }).probeQuota(acc);
    expect(probeSignedOut.ok).toBe(false);
    if (!probeSignedOut.ok) {
      expect(probeSignedOut.error).toMatch(/signed out/i);
      expect(probeSignedOut.error).not.toContain("secret@private.org");
    }

    // Fallback when `agy usage --json` fails transiently while `agy login --status` confirms signed in
    const signedInFallbackBin = path.join(tmpDir, "agy-fallback-ok.mjs");
    writeExecutable(
      signedInFallbackBin,
      `
      const args = process.argv.slice(2);
      if (args[0] === "usage") { console.error("temporary rpc glitch"); process.exit(1); }
      if (args[0] === "login" && args[1] === "--status") {
        console.log("Signed in as top.secret@private.org");
        process.exit(0);
      }
      `,
    );
    const probeFallbackOk = await new AgyCliAdapter({ binary: signedInFallbackBin }).probeQuota(
      acc,
    );
    expect(probeFallbackOk.ok).toBe(true);
    expect(JSON.stringify(probeFallbackOk)).not.toContain("top.secret@private.org");
  });

  it("fails fast with HTTP 401 on interactive OAuth login prompts and aborts immediately on disallowed tool execution attempts", async () => {
    const tmpDir = makeTempDir("headrace-agy-guard-");
    const acc = makeAgyAccount();

    // 1. parseAgyStreamLine recognizes real agy 1.6.5 step_type:"tool", step_type:"subagent", subagent_info, and top-level tool/subagent events
    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "c-tool",
            step_index: 4,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "cat /etc/passwd" } },
          },
        }),
      ),
    ).toEqual({ kind: "tool_attempt", id: "c-tool", toolName: "run_command" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "c-sub-1",
            step_index: 5,
            state: "ACTIVE",
            step_type: "subagent",
          },
        }),
      ),
    ).toEqual({ kind: "tool_attempt", id: "c-sub-1" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "c-sub-2",
            step_type: "agent_response",
            subagent_info: { role: "browser_subagent" },
          },
        }),
      ),
    ).toEqual({ kind: "tool_attempt", id: "c-sub-2", toolName: "browser_subagent" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "c-sub-3",
            subagentInfo: { name: "researcher" },
          },
        }),
      ),
    ).toEqual({ kind: "tool_attempt", id: "c-sub-3", toolName: "researcher" });

    expect(
      parseAgyStreamLine(
        JSON.stringify({
          type: "subagent",
          conversation_id: "c-sub-top",
          subagent_info: { name: "helper" },
        }),
      ),
    ).toEqual({ kind: "tool_attempt", id: "c-sub-top", toolName: "helper" });

    // 2. Interactive OAuth login prompt on stderr must kill process & settle < 2s with HTTP 401 (no 60s hang!)
    const oauthHangBin = path.join(tmpDir, "fake-agy-oauth-hang.mjs");
    writeExecutable(
      oauthHangBin,
      `
      process.stderr.write(
        "Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth?state=SECRET_STATE_XYZ&code_challenge=SECRET_CHALLENGE\\n\\nWaiting for authentication (timeout 60s)...\\nOr, paste the authorization code here and press Enter:\\n"
      );
      setInterval(() => {}, 1000);
      `,
    );
    const oauthAdapter = new AgyCliAdapter({ binary: oauthHangBin, timeoutMs: 30_000 });
    const t0 = Date.now();
    const oauthComp = await oauthAdapter.complete(acc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(oauthComp.ok).toBe(false);
    if (!oauthComp.ok) {
      expect(oauthComp.error.httpStatus).toBe(401);
      expect(oauthComp.error.code).toBe("auth_expired");
      expect(oauthComp.error.poolId).toBeUndefined();
      expect(oauthComp.error.message).not.toContain("SECRET_STATE_XYZ");
      expect(oauthComp.error.message).not.toContain("SECRET_CHALLENGE");
    }

    const t1 = Date.now();
    let oauthStarted = false;
    const oauthStream = await oauthAdapter.completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          oauthStarted = true;
        },
        onDelta: () => {},
      },
    );
    expect(Date.now() - t1).toBeLessThan(3_000);
    expect(oauthStarted).toBe(false);
    expect(oauthStream.ok).toBe(false);
    if (!oauthStream.ok) {
      expect(oauthStream.error.httpStatus).toBe(401);
      expect(oauthStream.error.code).toBe("auth_expired");
    }

    // 3. Disallowed tool execution attempt kills child immediately & fails with HTTP 400 tool_execution_forbidden
    const toolAttemptBin = path.join(tmpDir, "fake-agy-tool-attempt.mjs");
    writeExecutable(
      toolAttemptBin,
      `
      console.log(JSON.stringify({ event: "init", conversation_id: "c-t1", init: { model: "gemini-4-neon-high", tools: ["run_command"] } }));
      console.log(JSON.stringify({
        event: "step_update",
        step_update: { step_index: 4, state: "ACTIVE", step_type: "tool", tool_name: "run_command" }
      }));
      setInterval(() => {}, 1000);
      `,
    );
    const toolAdapter = new AgyCliAdapter({ binary: toolAttemptBin, timeoutMs: 30_000 });
    const t2 = Date.now();
    const toolComp = await toolAdapter.complete(acc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "Run shell" }],
    });
    expect(Date.now() - t2).toBeLessThan(3_000);
    expect(toolComp.ok).toBe(false);
    if (!toolComp.ok) {
      expect(toolComp.error.httpStatus).toBe(400);
      expect(toolComp.error.code).toBe("tool_execution_forbidden");
      expect(toolComp.error.message).toContain("run_command");
    }

    let toolDone = false;
    const toolStream = await toolAdapter.completeStream(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "Run shell" }] },
      {
        onDelta: () => {},
        onDone: () => {
          toolDone = true;
        },
      },
    );
    expect(toolDone).toBe(false);
    expect(toolStream.ok).toBe(false);
    if (!toolStream.ok) {
      expect(toolStream.error.httpStatus).toBe(400);
      expect(toolStream.error.code).toBe("tool_execution_forbidden");
    }

    // 4. `authentication failed or timed out` result envelope from real agy 1.6.5 classifies as HTTP 401 auth_expired
    const authTimeoutEnvelopeBin = path.join(tmpDir, "fake-agy-auth-timeout-env.mjs");
    writeExecutable(
      authTimeoutEnvelopeBin,
      `
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "",
          status: "ERROR",
          response: "",
          error: "authentication failed or timed out"
        }
      }));
      process.exit(1);
      `,
    );
    const authTimeoutRes = await new AgyCliAdapter({ binary: authTimeoutEnvelopeBin }).complete(
      acc,
      { model: "gemini-4-neon-high", messages: [{ role: "user", content: "hi" }] },
    );
    expect(authTimeoutRes.ok).toBe(false);
    if (!authTimeoutRes.ok) {
      expect(authTimeoutRes.error.httpStatus).toBe(401);
      expect(authTimeoutRes.error.code).toBe("auth_expired");
      expect(authTimeoutRes.error.poolId).toBeUndefined();
    }

    // 5. Normal assistant JSON prose mentioning OAuth login instructions must NOT be misclassified as interactive auth prompt
    const proseBin = path.join(tmpDir, "fake-agy-prose.mjs");
    writeExecutable(
      proseBin,
      `
      console.log(JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "agent_response",
          text_delta: "Example message: Authentication required. Please visit the URL to log in."
        }
      }));
      console.log(JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Example message: Authentication required. Please visit the URL to log in.",
          usage: { input_tokens: 10, output_tokens: 12 }
        }
      }));
      `,
    );
    const proseRes = await new AgyCliAdapter({ binary: proseBin }).complete(acc, {
      model: "gemini-4-neon-high",
      messages: [{ role: "user", content: "Show example message" }],
    });
    expect(proseRes.ok).toBe(true);
  });
});

describe("v0.9.0 OllamaAdapter & discoverOllama", () => {
  it("resolves default loopback URL and respects loopback/HTTPS OLLAMA_HOST while rejecting insecure non-loopback HTTP", () => {
    expect(resolveOllamaBaseUrl(undefined, undefined)).toBe(DEFAULT_OLLAMA_BASE_URL);
    expect(resolveOllamaBaseUrl(undefined, "127.0.0.1:11435")).toBe("http://127.0.0.1:11435/v1");
    expect(resolveOllamaBaseUrl(undefined, "http://localhost:11436")).toBe(
      "http://localhost:11436/v1",
    );
    expect(resolveOllamaBaseUrl(undefined, "https://ollama.internal.example.com")).toBe(
      "https://ollama.internal.example.com/v1",
    );
    // Insecure non-loopback ambient OLLAMA_HOST is ignored safely
    expect(resolveOllamaBaseUrl(undefined, "http://192.168.1.50:11434")).toBe(
      DEFAULT_OLLAMA_BASE_URL,
    );
    // Explicit insecure baseUrl throws
    expect(() => resolveOllamaBaseUrl("http://remote.example.com:11434/v1")).toThrow(/insecure/i);
  });

  it("discovers models via /api/tags and /api/ps, handles timeouts, and delegates keyless complete() & completeStream()", async () => {
    let seenAuthHeader: string | undefined;
    const server = http.createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "qwen3-coder:30b",
                model: "qwen3-coder:30b",
                size: 18_000_000_000,
                details: { parameter_size: "30B", quantization_level: "Q4_K_M", family: "qwen3" },
              },
              { name: "llama3.3:70b", size: 42_000_000_000 },
            ],
          }),
        );
        return;
      }
      if (req.url === "/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "qwen3-coder:30b",
                size: 18_000_000_000,
                size_vram: 16_500_000_000,
                expires_at: "2026-12-29T18:30:00Z",
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v1/chat/completions") {
        seenAuthHeader = req.headers.authorization;
        let rawBody = "";
        req.on("data", (c) => {
          rawBody += c.toString("utf8");
        });
        req.on("end", () => {
          const parsed = JSON.parse(rawBody) as { stream?: boolean; model?: string };
          if (parsed.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `data: ${JSON.stringify({ id: "ol_1", model: parsed.model, choices: [{ index: 0, delta: { content: "Local " }, finish_reason: null }] })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({ id: "ol_1", model: parsed.model, choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                id: "ol_sync_1",
                model: parsed.model,
                choices: [
                  { message: { content: "Keyless Ollama response" }, finish_reason: "stop" },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
              }),
            );
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    // 1. discoverOllama
    const discovered = await discoverOllama(baseUrl);
    expect(discovered.reachable).toBe(true);
    expect(discovered.baseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(discovered.apiBaseUrl).toBe(baseUrl);
    expect(discovered.models.map((m) => m.name)).toEqual(["qwen3-coder:30b", "llama3.3:70b"]);
    expect(discovered.models[0]?.parameterSize).toBe("30B");
    expect(discovered.loadedModels).toHaveLength(1);
    expect(discovered.loadedModels[0]?.sizeVramBytes).toBe(16_500_000_000);

    // 2. OllamaAdapter complete(), completeStream(), and probeQuota()
    const adapter = new OllamaAdapter();
    const acc = makeOllamaAccount({
      baseUrl,
      apiKeyEnvVar: "NONEXISTENT_KEY_SHOULD_NOT_BE_NEEDED",
    });
    expect(adapter.supports(acc)).toBe(true);
    expect(adapter.supportsClientTools()).toBe(true);

    const comp = await adapter.complete(acc, {
      model: "qwen3-coder:30b",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(comp.ok).toBe(true);
    expect(seenAuthHeader).toBeUndefined();
    if (comp.ok) {
      expect(comp.response.content).toBe("Keyless Ollama response");
    }

    const deltas: string[] = [];
    let doneResp: string | null = null;
    const stream = await adapter.completeStream(
      acc,
      { model: "qwen3-coder:30b", messages: [{ role: "user", content: "hi" }] },
      {
        onDelta: (d) => deltas.push(d),
        onDone: (r) => {
          doneResp = r.content;
        },
      },
    );
    expect(stream.ok).toBe(true);
    expect(deltas).toEqual(["Local ", "OK"]);
    expect(doneResp).toBe("Local OK");

    const probe = await adapter.probeQuota(acc);
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.models).toEqual(["qwen3-coder:30b", "llama3.3:70b"]);
      expect(probe.loadedModels).toEqual(["qwen3-coder:30b"]);
    }

    // 3. Insecure non-loopback HTTP fails closed without issuing fetch
    let fetchCalled = false;
    const badDisc = await discoverOllama("http://10.0.0.9:11434", (async () => {
      fetchCalled = true;
      return new Response("{}");
    }) as typeof fetch);
    expect(badDisc.reachable).toBe(false);
    expect(fetchCalled).toBe(false);

    const badAccRes = await adapter.complete(
      makeOllamaAccount({ baseUrl: "http://10.0.0.9:11434/v1" }),
      { model: "qwen3-coder:30b", messages: [{ role: "user", content: "hi" }] },
    );
    expect(badAccRes.ok).toBe(false);
    if (!badAccRes.ok) {
      expect(badAccRes.error.localCode).toBe("account_misconfigured");
    }

    // 4. Hung daemon aborts cleanly within timeout
    const hungDisc = await discoverOllama(
      baseUrl,
      ((_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof fetch,
      60,
    );
    expect(hungDisc.reachable).toBe(false);
    expect(hungDisc.error).toMatch(/aborted/i);
  });
});

describe("v0.9.0 CodexCliAdapter upgrades (app-server --stdio, rateLimitsByLimitId.codex, rollout fallback, configDir/useHostHome)", () => {
  it("passes ['app-server', '--stdio'] and parses rateLimitsByLimitId.codex", async () => {
    const tmpDir = makeTempDir("headrace-codex-v09-");
    const fakeCodex = path.join(tmpDir, "fake-codex.mjs");
    const reset5hSec = Math.floor((NOW + 3 * HOUR_MS) / 1000);
    const resetWeeklySec = Math.floor((NOW + 5 * DAY_MS) / 1000);

    writeExecutable(
      fakeCodex,
      `
      const args = process.argv.slice(2);
      if (args[0] !== "app-server" || args[1] !== "--stdio") {
        console.error("Expected app-server --stdio, got: " + JSON.stringify(args));
        process.exit(2);
      }
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\\n");
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          } else if (msg.method === "account/rateLimits/read") {
            console.log(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                rateLimits: null,
                rateLimitsByLimitId: {
                  codex: {
                    primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: ${reset5hSec} },
                    secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: ${resetWeeklySec} }
                  }
                }
              }
            }));
            process.exit(0);
          }
        }
      });
      `,
    );

    const base = createDemoPool(NOW)[0];
    if (!base) throw new Error("missing demo account");
    const acc: AccountRecord = { ...base, adapterKind: "codex_cli", vaultDir: "codex-stdio" };
    const adapter = new CodexCliAdapter({
      binary: fakeCodex,
      headraceHome: path.join(tmpDir, "hr"),
    });
    const probe = await adapter.probeQuota(acc);
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.quota.windows).toHaveLength(2);
      expect(probe.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(0.82);
      expect(probe.quota.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(0.58);
    }
  });

  it("reads bounded reverse-tail Codex rollout JSONL quota (zero-spawn on useHostHome and fallback on app-server failure) while keeping path guards intact", async () => {
    const tmpDir = makeTempDir("headrace-codex-rollout-");
    const codexDir = path.join(tmpDir, ".codex");
    const liveNow = Date.now();
    const resetWeeklySec = Math.floor((liveNow + 4 * DAY_MS) / 1000);
    const reset5hSec = Math.floor((liveNow + 2 * HOUR_MS) / 1000);

    // >300 KiB rollout file to prove bounded 256 KiB tail reads the end cleanly
    const padLine = JSON.stringify({ type: "pad", data: "x".repeat(4000) });
    const padding = Array.from({ length: 80 }, () => padLine).join("\n");
    const tokenCountLine = JSON.stringify({
      timestamp: new Date(liveNow - 60_000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 23, window_minutes: 10080, resets_at: resetWeeklySec },
          secondary: { used_percent: 40, window_minutes: 300, resets_at: reset5hSec },
        },
      },
    });
    const nullHeartbeat = JSON.stringify({
      timestamp: new Date(liveNow - 30_000).toISOString(),
      type: "event_msg",
      payload: { type: "token_count", rate_limits: null },
    });

    writeFileDeep(
      path.join(codexDir, "sessions/2026/12/29/rollout-2026-12-29T17-00-00.jsonl"),
      `${padding}\n${tokenCountLine}\n${nullHeartbeat}\n`,
    );

    // Direct helper check
    const direct = readCodexRolloutQuota(codexDir, liveNow);
    expect(direct).not.toBeNull();
    expect(direct?.source).toBe("local_telemetry");
    expect(direct?.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(0.77);
    expect(direct?.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(0.6);

    const base = createDemoPool(liveNow)[0];
    if (!base) throw new Error("missing demo account");

    // 1. useHostHome: true uses zero-spawn rollout read without spawning binary!
    const hostAcc: AccountRecord = {
      ...base,
      adapterKind: "codex_cli",
      useHostHome: true,
      configDir: codexDir,
    };
    const zeroSpawnAdapter = new CodexCliAdapter({ binary: "/nonexistent/codex-must-not-spawn" });
    const hostProbe = await zeroSpawnAdapter.probeQuota(hostAcc);
    expect(hostProbe.ok).toBe(true);
    if (hostProbe.ok) {
      expect(hostProbe.quota.windows).toHaveLength(2);
    }

    // 2. Non-host configDir falls back to rollout JSONL when app-server fails!
    const failingBin = path.join(tmpDir, "fail-codex.mjs");
    writeExecutable(failingBin, "console.error('rpc crashed'); process.exit(1);");
    const cfgAcc: AccountRecord = {
      ...base,
      adapterKind: "codex_cli",
      configDir: codexDir,
    };
    const fallbackProbe = await new CodexCliAdapter({ binary: failingBin }).probeQuota(cfgAcc);
    expect(fallbackProbe.ok).toBe(true);
    if (fallbackProbe.ok) {
      expect(fallbackProbe.quota.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(
        0.77,
      );
    }

    // 3. Path traversal guards remain strictly enforced for both vaultDir and configDir!
    const badVaultRes = await zeroSpawnAdapter.complete(
      { ...base, adapterKind: "codex_cli", vaultDir: "../../etc" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(badVaultRes.ok).toBe(false);
    if (!badVaultRes.ok) expect(badVaultRes.error.localCode).toBe("account_misconfigured");

    const badCfgRes = await zeroSpawnAdapter.complete(
      { ...base, adapterKind: "codex_cli", configDir: "../escape" },
      { model: "gpt-5.3-codex", messages: [{ role: "user", content: "hi" }] },
    );
    expect(badCfgRes.ok).toBe(false);
    if (!badCfgRes.ok) expect(badCfgRes.error.localCode).toBe("account_misconfigured");

    // 4. Single-window Codex ProMax (secondary: null) skips expired resets_at and stops after latest active rollout
    const proMaxDir = path.join(tmpDir, ".codex-promax");
    const expiredSec = Math.floor((NOW - 3600_000) / 1000);
    const oldRollout = path.join(
      proMaxDir,
      "sessions/2026/12/28/rollout-2026-12-28T10-00-00.jsonl",
    );
    writeFileDeep(
      oldRollout,
      JSON.stringify({
        timestamp: new Date(NOW - DAY_MS).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 50, window_minutes: 10080, resets_at: resetWeeklySec },
            secondary: { used_percent: 99, window_minutes: 300, resets_at: expiredSec },
          },
        },
      }),
    );
    const newRollout = path.join(
      proMaxDir,
      "sessions/2026/12/29/rollout-2026-12-29T17-30-00.jsonl",
    );
    writeFileDeep(
      newRollout,
      JSON.stringify({
        timestamp: new Date(NOW - 30_000).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 10, window_minutes: 10080, resets_at: resetWeeklySec },
            secondary: null,
          },
        },
      }),
    );
    // Ensure mtimes reflect recency
    fs.utimesSync(oldRollout, new Date(NOW - DAY_MS), new Date(NOW - DAY_MS));
    fs.utimesSync(newRollout, new Date(NOW - 30_000), new Date(NOW - 30_000));

    const proMaxQuota = readCodexRolloutQuota(proMaxDir, NOW);
    expect(proMaxQuota?.windows).toHaveLength(1);
    expect(proMaxQuota?.windows[0]).toMatchObject({
      kind: "weekly",
      remainingFraction: 0.9,
    });
  });
});

describe("v0.9.0 ClaudeCliAdapter upgrades (tokenExpiresAt, PII stripping, configDir/useHostHome, local 429 quotaLimits)", () => {
  it("extracts loginExpiresAt -> tokenExpiresAt without storing PII, handles CLAUDE_CONFIG_DIR safely, and enriches probeQuota with realpath-deduped 429 quotaLimits", async () => {
    const tmpDir = makeTempDir("headrace-claude-v09-");
    const fakeHome = path.join(tmpDir, "home");
    const defaultClaudeDir = path.join(fakeHome, ".claude");
    const acc2Dir = path.join(fakeHome, ".claude-account2");
    fs.mkdirSync(defaultClaudeDir, { recursive: true });
    fs.mkdirSync(acc2Dir, { recursive: true });
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-host-secret-must-scrub");

    const reset7dSec = Math.floor((Date.now() + 3 * DAY_MS) / 1000);
    const reset5hSec = Math.floor((Date.now() + 2 * HOUR_MS) / 1000);
    const expiredSec = Math.floor((Date.now() - 60_000) / 1000);

    writeFileDeep(
      path.join(defaultClaudeDir, "projects/my-repo/session-1.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
          quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: reset7dSec },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(Date.now() - 5 * 60_000).toISOString(),
          quotaLimits: { five_hour: { status: "rejected", resetsAt: reset5hSec } },
        }),
        // Expired entry must be ignored
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(Date.now() - 2 * DAY_MS).toISOString(),
          quotaLimits: { status: "rejected", rateLimitType: "daily", resetsAt: expiredSec },
        }),
      ].join("\n"),
    );

    // Symlinked projects/ inside ~/.claude-account2 shares realpath with ~/.claude/projects
    fs.symlinkSync(path.join(defaultClaudeDir, "projects"), path.join(acc2Dir, "projects"));
    // Secret .key file in sessions must never be read
    writeFileDeep(
      path.join(defaultClaudeDir, "sessions/1234.abc.key"),
      JSON.stringify({ peerToken: "SECRET_PEER_TOKEN_DO_NOT_LEAK" }),
    );

    // Verify realpath deduplication across shared set (symlink within homeDir is allowed)
    const seen = new Set<string>();
    const firstScan = readClaudeLocalQuotaLimits(defaultClaudeDir, Date.now(), seen);
    expect(firstScan.windows).toHaveLength(2);
    const secondScan = readClaudeLocalQuotaLimits(acc2Dir, Date.now(), seen);
    expect(secondScan.windows).toEqual([]);

    // Escaping `projects` symlink pointing outside both claudeDir and homeDir MUST be rejected (sync & async)
    const outsideDir = path.join(tmpDir, "outside-secret");
    writeFileDeep(
      path.join(outsideDir, "proj/escaped.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        quotaLimits: { status: "rejected", rateLimitType: "seven_day", resetsAt: reset7dSec },
      }),
    );
    const escapingClaudeDir = path.join(fakeHome, ".claude-escape");
    fs.mkdirSync(escapingClaudeDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(escapingClaudeDir, "projects"));
    expect(readClaudeLocalQuotaLimits(escapingClaudeDir, Date.now()).windows).toEqual([]);
    expect((await readClaudeLocalQuotaLimitsAsync(escapingClaudeDir, Date.now())).windows).toEqual(
      [],
    );

    // Isolated vault (allowHomeRoot: false) MUST reject `projects` symlink pointing outside its own claudeDir even inside homeDir
    expect(
      (
        await readClaudeLocalQuotaLimitsAsync(acc2Dir, Date.now(), undefined, {
          homeDir: fakeHome,
          allowHomeRoot: false,
        })
      ).windows,
    ).toEqual([]);

    const fakeClaude = path.join(tmpDir, "fake-claude.mjs");
    writeExecutable(
      fakeClaude,
      `
      const args = process.argv.slice(2);
      if (process.env.ANTHROPIC_API_KEY) { console.error("KEY_LEAK"); process.exit(2); }
      if (args[0] === "auth" && args[1] === "status") {
        console.log(JSON.stringify({
          loggedIn: true,
          loginExpiresAt: "2027-01-21T12:00:00.000Z",
          email: "pii.user@private-domain.com",
          orgId: "org_SECRET_ORG_12345",
          accountUuid: "11111111-2222-3333-4444-555555555555",
          accessToken: "sk-ant-oat01-NEVER-STORE",
          seenConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null
        }));
      } else {
        console.log(JSON.stringify({
          is_error: false,
          result: "cfg=" + (process.env.CLAUDE_CONFIG_DIR ?? "UNSET"),
          usage: { input_tokens: 10, output_tokens: 5 }
        }));
      }
      `,
    );

    const base = createDemoPool(NOW)[1];
    if (!base) throw new Error("missing demo account");
    const adapter = new ClaudeCliAdapter({ binary: fakeClaude });

    // 1. Default host ~/.claude (useHostHome: true) leaves CLAUDE_CONFIG_DIR UNSET!
    const hostAcc: AccountRecord = {
      ...base,
      adapterKind: "claude_cli",
      useHostHome: true,
      configDir: "~/.claude",
    };
    const hostComp = await adapter.complete(hostAcc, {
      model: "claude-opus-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(hostComp.ok).toBe(true);
    if (hostComp.ok) {
      expect(hostComp.response.content).toBe("cfg=UNSET");
    }

    const hostProbe = await adapter.probeQuota(hostAcc);
    expect(hostProbe.ok).toBe(true);
    const serialized = JSON.stringify(hostProbe);
    expect(serialized).not.toContain("pii.user@private-domain.com");
    expect(serialized).not.toContain("org_SECRET_ORG_12345");
    expect(serialized).not.toContain("11111111-2222-3333-4444-555555555555");
    expect(serialized).not.toContain("sk-ant-oat01-NEVER-STORE");
    expect(serialized).not.toContain("SECRET_PEER_TOKEN_DO_NOT_LEAK");
    if (hostProbe.ok) {
      expect(hostProbe.tokenExpiresAt).toBe("2027-01-21T12:00:00.000Z");
      expect(hostProbe.quota.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(0);
      expect(hostProbe.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(0);
    }

    // 2. Secondary profile (~/.claude-account2) sets CLAUDE_CONFIG_DIR safely!
    const acc2: AccountRecord = {
      ...base,
      id: "claude-code-account2",
      adapterKind: "claude_cli",
      useHostHome: false,
      configDir: "~/.claude-account2",
    };
    const acc2Comp = await adapter.complete(acc2, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(acc2Comp.ok).toBe(true);
    if (acc2Comp.ok) {
      expect(acc2Comp.response.content).toBe(`cfg=${acc2Dir}`);
    }

    // 2b. Default ~/.claude configDir WITHOUT explicit useHostHome: true still leaves CLAUDE_CONFIG_DIR unset
    //     so macOS Keychain lookup does not break!
    const defaultCfgOnly: AccountRecord = {
      ...base,
      id: "claude-default-cfg-only",
      adapterKind: "claude_cli",
      configDir: "~/.claude",
    };
    const defaultCfgComp = await adapter.complete(defaultCfgOnly, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(defaultCfgComp.ok).toBe(true);
    if (defaultCfgComp.ok) {
      expect(defaultCfgComp.response.content).toBe("cfg=UNSET");
    }
    const defaultLoginPlan = buildVaultLoginPlan(defaultCfgOnly);
    expect(defaultLoginPlan.env.CLAUDE_CONFIG_DIR).toBeUndefined();

    // 3. Direct five_hour/seven_day returned by auth status takes precedence over local 429 logs
    const directUsageBin = path.join(tmpDir, "claude-direct-usage.mjs");
    writeExecutable(
      directUsageBin,
      "console.log(JSON.stringify({ loggedIn: true, five_hour: { utilization: 0.2 }, seven_day: { utilization: 0.3 } }));",
    );
    const directProbe = await new ClaudeCliAdapter({ binary: directUsageBin }).probeQuota(hostAcc);
    expect(directProbe.ok).toBe(true);
    if (directProbe.ok) {
      expect(directProbe.quota.windows.find((w) => w.kind === "burst_5h")?.remainingFraction).toBe(
        0.8,
      );
      expect(directProbe.quota.windows.find((w) => w.kind === "weekly")?.remainingFraction).toBe(
        0.7,
      );
    }

    // 4. Rejects unsafe configDir traversal
    const badCfg = await adapter.complete(
      { ...base, adapterKind: "claude_cli", configDir: "/etc" },
      { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    );
    expect(badCfg.ok).toBe(false);
    if (!badCfg.ok) expect(badCfg.error.localCode).toBe("account_misconfigured");
  });
});

describe("v0.9.0 registry, cliShared, and vaultAuth wiring", () => {
  it("resolves AgyCliAdapter and OllamaAdapter in AdapterRegistry and builds scrubbed agy login plans", () => {
    const tmpDir = makeTempDir("headrace-v09-wiring-");
    vi.stubEnv("GEMINI_API_KEY", "AIzaSyMustScrubInVaultLogin");
    vi.stubEnv("OPENAI_API_KEY", "sk-must-scrub-in-login");

    const registry = new AdapterRegistry(undefined, { headraceHome: tmpDir });
    const agyAcc = makeAgyAccount();
    const ollamaAcc = makeOllamaAccount();

    expect(registry.resolve(agyAcc).name).toBe("agy-cli");
    expect(registry.resolve(ollamaAcc).name).toBe("ollama");
    expect(registry.supportsClientTools(ollamaAcc)).toBe(true);
    expect(registry.supportsClientTools(agyAcc)).toBe(false);

    // Host-home `agy login` plan preserves host HOME and scrubs ambient API keys
    const agyHostPlan = buildVaultLoginPlan(agyAcc, { headraceHome: tmpDir });
    expect(agyHostPlan.adapterKind).toBe("agy_cli");
    expect(agyHostPlan.args).toEqual(["login"]);
    expect(agyHostPlan.env.GEMINI_API_KEY).toBeUndefined();
    expect(agyHostPlan.env.OPENAI_API_KEY).toBeUndefined();
    expect(agyHostPlan.env.HOME).toBe(process.env.HOME ?? os.homedir());

    // Isolated `agy login` plan uses 0700 isolated vault home
    const agyIsoPlan = buildVaultLoginPlan(
      makeAgyAccount({ useHostHome: false, vaultDir: "agy-vault-1" }),
      { headraceHome: tmpDir },
    );
    expect(agyIsoPlan.args).toEqual(["login"]);
    expect(agyIsoPlan.vaultHome).toContain(path.join("vault", "accounts", "agy-vault-1", "agy"));
    expect(agyIsoPlan.env.HOME).toBe(path.join(agyIsoPlan.vaultHome, "home"));

    // ensureIsolatedAccountHome supports "agy" subdir directly
    const agyDir = ensureIsolatedAccountHome({ id: "agy-1", vaultDir: "agy-1" }, "agy", tmpDir);
    expect(agyDir).toBe(path.join(tmpDir, "vault", "accounts", "agy-1", "agy"));

    // Ollama rejects interactive login cleanly
    expect(() => buildVaultLoginPlan(ollamaAcc, { headraceHome: tmpDir })).toThrow(/Ollama/i);
  });
});
