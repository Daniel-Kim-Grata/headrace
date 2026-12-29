import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, AgyCliAdapter, ClaudeCliAdapter } from "@headrace/adapters";
import { type AccountRecord, AuthBroker, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  estimateAnthropicInputTokens,
  getAnthropicFailoverEquivalents,
  resolveAnthropicModelAlias,
} from "../../core/src/anthropicAliases.js";
import {
  buildAnthropicResponseHeaders,
  handleAnthropicCountTokensRequest,
  resolveAnthropicRouteCandidates,
} from "../src/anthropicCompatRoute.js";
import {
  AnthropicBlockWriter,
  anthropicStopReason,
  parseAnthropicMessagesBody,
} from "../src/completionProtocols.js";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");

function writeExecutable(filePath: string, script: string): void {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

function makeClaudeSub(id: string, overrides: Partial<AccountRecord> = {}): AccountRecord {
  const base = createDemoPool(NOW).find((a) => a.provider === "anthropic");
  if (!base) throw new Error("missing demo anthropic account");
  return {
    ...base,
    id,
    label: id,
    provider: "anthropic",
    billingKind: "subscription",
    adapterKind: "claude_cli",
    useHostHome: false,
    configDir: undefined,
    vaultDir: id,
    health: "healthy",
    activeTasks: 0,
    maxConcurrency: 4,
    quota: {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.8,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 3 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.75,
          windowDurationMs: 7 * 86_400_000,
          resetsAt: new Date(NOW + 4 * 86_400_000).toISOString(),
        },
      ],
    },
    ...overrides,
  };
}

function makeAgyDualPoolAccount(overrides: Partial<AccountRecord> = {}): AccountRecord {
  const base = createDemoPool(NOW)[0];
  if (!base) throw new Error("missing demo account");
  return {
    ...base,
    id: "antigravity-host",
    label: "Antigravity (Host)",
    provider: "antigravity",
    billingKind: "subscription",
    adapterKind: "agy_cli",
    useHostHome: false,
    vaultDir: "antigravity-host",
    health: "healthy",
    activeTasks: 0,
    maxConcurrency: 4,
    models: ["gemini-4-neon-high", "claude-opus-5-5-high", "claude-sonnet-5-5-high"],
    quotaPools: {
      gemini: { label: "Gemini Models", modelPatterns: ["gemini-*"] },
      "3p": { label: "Claude and GPT models", modelPatterns: ["claude-*", "gpt-*"] },
    },
    quota: {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          poolId: "gemini",
          remainingFraction: 0.9,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "burst_5h",
          poolId: "3p",
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
      ],
    },
    ...overrides,
  };
}

describe("Anthropic model aliasing, failover equivalents, and count_tokens estimation", () => {
  it("normalizes dated snapshots, context suffixes, short aliases, and legacy Claude IDs", () => {
    expect(resolveAnthropicModelAlias("claude-opus-4-6-20260205")).toMatchObject({
      canonical: "claude-opus-4-6",
      tier: "opus",
      aliased: true,
      isAnthropic: true,
    });
    expect(resolveAnthropicModelAlias("claude-opus-4-6[1m]")).toMatchObject({
      canonical: "claude-opus-4-6",
      tier: "opus",
      requestedContextTokens: 1_000_000,
      aliased: true,
      isAnthropic: true,
    });
    expect(resolveAnthropicModelAlias("claude-sonnet-4-6-20260205")).toMatchObject({
      canonical: "claude-sonnet-4-6",
      tier: "sonnet",
      aliased: true,
    });
    expect(resolveAnthropicModelAlias("claude-haiku-4-5-20251001")).toMatchObject({
      canonical: "claude-haiku-4-5",
      tier: "haiku",
      aliased: true,
    });
    expect(resolveAnthropicModelAlias("claude-3-7-sonnet-20250219")).toMatchObject({
      canonical: "claude-sonnet-4-6",
      tier: "sonnet",
      aliased: true,
    });
    expect(resolveAnthropicModelAlias("claude-sonnet-4-5-20250929")).toMatchObject({
      canonical: "claude-sonnet-4-6",
      tier: "sonnet",
      aliased: true,
    });
    expect(resolveAnthropicModelAlias("opus")).toMatchObject({
      canonical: "claude-opus-4-6",
      tier: "opus",
      aliased: true,
    });
    expect(resolveAnthropicModelAlias("claude-opus-5-5")).toMatchObject({
      canonical: "claude-opus-5-5",
      tier: "opus",
      aliased: false,
    });
    expect(resolveAnthropicModelAlias("gpt-5.3-codex")).toEqual({
      original: "gpt-5.3-codex",
      canonical: "gpt-5.3-codex",
      aliased: false,
      isAnthropic: false,
    });
  });

  it("maps tier-matched failover equivalents across Claude Max #1 -> Claude Max #2 -> Antigravity 3p", () => {
    const pool: AccountRecord[] = [
      makeClaudeSub("claude-max-1", {
        planGroup: "anthropic:sub-1",
        models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      }),
      makeClaudeSub("claude-max-2", {
        planGroup: "anthropic:sub-2",
        models: ["claude-opus-5-5", "claude-sonnet-4-6"],
      }),
      makeAgyDualPoolAccount(),
    ];

    expect(getAnthropicFailoverEquivalents("claude-opus-4-6-20260205", pool)).toEqual([
      "claude-opus-4-6",
      "claude-opus-5-5",
      "claude-opus-5-5-high",
    ]);
    expect(getAnthropicFailoverEquivalents("claude-sonnet-4-6[1m]", pool)).toEqual([
      "claude-sonnet-4-6",
      "claude-sonnet-5-5-high",
    ]);
  });

  it("estimates deterministic input tokens across system, messages, tools, document, image, and thinking", () => {
    const baseTokens = estimateAnthropicInputTokens({
      model: "claude-opus-4-6",
      messages: [{ role: "user", content: "Hello world" }],
    });
    const richTokens = estimateAnthropicInputTokens({
      model: "claude-opus-4-6-20260205",
      system: [
        { type: "text", text: "You are a systems engineer.", cache_control: { type: "ephemeral" } },
      ],
      thinking: { type: "enabled", budget_tokens: 4096 },
      tools: [
        {
          name: "read_file",
          description: "Read a file from disk",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Review this spec and screenshot." },
            {
              type: "document",
              title: "spec.md",
              source: { type: "text", media_type: "text/plain", data: "Line ".repeat(200) },
            },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "A".repeat(6000) },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "x.ts" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [] }],
        },
      ],
    });

    expect(baseTokens).toBeGreaterThan(0);
    expect(richTokens).toBeGreaterThan(baseTokens + 300);
    expect(
      estimateAnthropicInputTokens({
        model: "claude-opus-4-6",
        messages: [{ role: "user", content: "Hello world" }],
      }),
    ).toBe(baseTokens);
  });
});

describe("Claude Code /v1/messages protocol parity & count_tokens handler", () => {
  it("parses thinking, output_config.effort, stop_sequences, top_p, metadata.user_id hash, cache_control, empty tool_result, document blocks, and dated models", () => {
    const parsed = parseAnthropicMessagesBody({
      model: "claude-opus-4-6-20260205[1m]",
      max_tokens: 4096,
      top_p: 0.9,
      stop_sequences: ["</done>", "STOP"],
      thinking: { type: "enabled", budget_tokens: 10_000 },
      output_config: { effort: "medium" },
      metadata: { user_id: "user_alice_secret_session_42" },
      system: [{ type: "text", text: "Follow repo rules.", cache_control: { type: "ephemeral" } }],
      tools: [
        {
          name: "read_file",
          input_schema: { type: "object", properties: { path: { type: "string" } } },
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              title: "README.md",
              source: { type: "text", media_type: "text/plain", data: "Headrace docs." },
              cache_control: { type: "ephemeral" },
            },
            { type: "text", text: "Summarize.", cache_control: { type: "ephemeral" } },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "hmm", signature: "sig" },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [],
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
    });

    expect(parsed.requestedModel).toBe("claude-opus-4-6");
    expect(parsed.rawRequestedModel).toBe("claude-opus-4-6-20260205[1m]");
    expect(parsed.requestedContextTokens).toBe(1_000_000);
    expect(parsed.topP).toBe(0.9);
    expect(parsed.stopSequences).toEqual(["</done>", "STOP"]);
    expect(parsed.thinking).toEqual({ type: "enabled", budgetTokens: 10_000 });
    // Explicit output_config.effort overrides thinking.budget_tokens inferred effort
    expect(parsed.effort).toBe("medium");
    // Hashed session affinity key must never contain raw metadata.user_id
    expect(parsed.metadataSessionId).toMatch(/^anth_[0-9a-f]{24}$/);
    expect(parsed.metadataSessionId).not.toContain("alice");
    expect(parsed.messages[0]).toEqual({ role: "system", content: "Follow repo rules." });
    expect(parsed.messages[1]?.content).toContain("[Document: README.md]\nHeadrace docs.");
    expect(parsed.messages[1]?.content).toContain("Summarize.");
    expect(parsed.messages[3]).toEqual({ role: "tool", toolCallId: "toolu_1", content: "" });

    // Adaptive thinking infers high effort when output_config.effort is omitted
    const adaptive = parseAnthropicMessagesBody({
      model: "claude-sonnet-4-6",
      thinking: { type: "adaptive" },
      messages: [{ role: "user", content: "hi" }],
    });
    expect(adaptive.thinking).toEqual({ type: "adaptive" });
    expect(adaptive.effort).toBe("high");

    // stop_sequence stop reason mapping
    expect(
      anthropicStopReason({
        id: "m1",
        model: "claude-opus-4-6",
        content: "abc",
        finishReason: "stop",
        stopSequence: "</done>",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      }),
    ).toBe("stop_sequence");
  });

  it("handles POST /v1/messages/count_tokens locally and sanitizes request-id / headrace headers", () => {
    const counted = handleAnthropicCountTokensRequest({
      model: "claude-opus-4-6-20260205",
      system: "Be brief.",
      messages: [{ role: "user", content: "Count these tokens." }],
    });
    expect(counted.statusCode).toBe(200);
    expect(counted.body.input_tokens).toBeGreaterThan(5);
    expect(counted.resolvedModel).toBe("claude-opus-4-6");
    expect(counted.headers["request-id"]).toMatch(/^req_headrace_/);
    expect(counted.headers["x-headrace-model"]).toBe("claude-opus-4-6");
    expect(counted.headers["x-headrace-requested-model"]).toBe("claude-opus-4-6-20260205");

    const sanitized = buildAnthropicResponseHeaders({
      requestId: "abc\r\nX-Injected: evil",
      accountId: "acc-1\nfoo",
      modelId: "claude-opus-4-6",
      attempts: 2,
    });
    expect(sanitized["request-id"]).not.toContain("\r");
    expect(sanitized["request-id"]).not.toContain("\n");
    expect(sanitized["x-headrace-account"]).not.toContain("\n");
    expect(sanitized["x-headrace-attempts"]).toBe("2");

    expect(() =>
      handleAnthropicCountTokensRequest({ model: "claude-opus-4-6", messages: [] }),
    ).toThrow(/non-empty array/i);
  });
});

describe("3-hop Claude Max #1 -> Claude Max #2 -> Antigravity 3p SSE failover & native anthropic_compat gateway failover", () => {
  let tmpDir = "";
  let upstream: http.Server | null = null;
  let gw: RunningGateway | null = null;

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (upstream) {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream?.close(() => resolve()));
      upstream = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("executes full 3-hop Claude Max #1 (429) -> Claude Max #2 (429) -> Antigravity 3p (200) streaming failover and respects requireModel: true", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-3hop-failover-"));
    const headraceHome = path.join(tmpDir, "home");

    const fakeClaudeBin = path.join(tmpDir, "fake-claude-429.mjs");
    writeExecutable(
      fakeClaudeBin,
      `
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s_rate" }));
      console.log(JSON.stringify({
        type: "result",
        subtype: "error",
        is_error: true,
        result: "You've hit your 5-hour limit. Please try again in 1 hour."
      }));
      process.exit(1);
      `,
    );

    const fakeAgyBin = path.join(tmpDir, "fake-agy-3p.mjs");
    writeExecutable(
      fakeAgyBin,
      `
      let input = "";
      process.stdin.on("data", (d) => { input += d.toString("utf8"); });
      process.stdin.on("end", () => {
        console.log(JSON.stringify({ event: "init", conversation_id: "agy_3p_1", model: "claude-opus-5-5-high" }));
        console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "Failover " } }));
        console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "succeeded!" } }));
        console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Failover succeeded!", usage: { input_tokens: 24, output_tokens: 6 } } }));
      });
      `,
    );

    const claudeMax1 = makeClaudeSub("claude-max-1", {
      planGroup: "anthropic:sub-1",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
    });
    const claudeMax2 = makeClaudeSub("claude-max-2", {
      planGroup: "anthropic:sub-2",
      models: ["claude-opus-5-5", "claude-sonnet-4-6"],
    });
    const agyHost = makeAgyDualPoolAccount();
    const pool = [claudeMax1, claudeMax2, agyHost];

    const broker = new AuthBroker();
    const registry = new AdapterRegistry([
      new ClaudeCliAdapter({ binary: fakeClaudeBin, headraceHome }),
      new AgyCliAdapter({ binary: fakeAgyBin, headraceHome }),
    ]);

    const attempted: string[] = [];
    const hops: string[] = [];
    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const writer = new AnthropicBlockWriter((event, data) => {
      sseEvents.push({ event, data });
    });
    let sseStarted = false;
    let finalText = "";

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const routed = resolveAnthropicRouteCandidates({
        pool,
        rawRequestedModel: "claude-opus-4-6-20260205",
        requestedModel: "claude-opus-4-6",
        taskClass: "architecture_planning",
        excludeAccountIds: attempted,
        routerOptions: { nowMs: NOW },
      });
      const sel = routed.decision.selected;
      if (!sel) break;
      const account = pool.find((a) => a.id === sel.accountId);
      if (!account) break;

      hops.push(`${account.id}:${sel.modelId}`);
      const exec = await registry.completeStream(
        account,
        {
          model: sel.modelId,
          messages: [{ role: "user", content: "Design failover." }],
        },
        {
          onStart: () => {
            sseStarted = true;
          },
          onDelta: (delta) => {
            writer.text(delta);
          },
        },
      );

      if (exec.ok) {
        writer.finish();
        finalText = exec.response.content;
        break;
      }
      expect(sseStarted).toBe(false);
      broker.recordError(account, exec.error, NOW);
      attempted.push(account.id);
    }

    expect(hops).toEqual([
      "claude-max-1:claude-opus-4-6",
      "claude-max-2:claude-opus-5-5",
      "antigravity-host:claude-opus-5-5-high",
    ]);
    expect(sseStarted).toBe(true);
    expect(finalText).toBe("Failover succeeded!");
    expect(
      sseEvents
        .filter((e) => e.event === "content_block_delta")
        .map((e) => (e.data.delta as { text: string }).text),
    ).toEqual(["Failover ", "succeeded!"]);

    // Strict requireModel: true MUST NOT fail over to Antigravity 3p claude-opus-5-5-high
    const strict = resolveAnthropicRouteCandidates({
      pool,
      rawRequestedModel: "claude-opus-4-6-20260205",
      requestedModel: "claude-opus-4-6",
      requireModel: true,
      taskClass: "architecture_planning",
      excludeAccountIds: ["claude-max-1", "claude-max-2"],
      routerOptions: { nowMs: NOW },
    });
    expect(strict.decision.selected).toBeNull();
    expect(strict.usedEquivalentModel).toBe(false);
  });

  it("fails over across multiple native anthropic_compat accounts on HTTP 529 with tool_use (non-stream + SSE) while preserving GET /v1/messages/count_tokens 404", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-anth-compat-gw-"));
    let requestCount = 0;

    upstream = http.createServer(async (req, res) => {
      requestCount += 1;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { stream?: boolean };
      const apiKey = req.headers["x-api-key"];

      // Account 1 returns HTTP 529 overloaded_error
      if (apiKey === "sk-ant-acc-1-key-value") {
        res.writeHead(529, { "content-type": "application/json", "retry-after": "5" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "overloaded_error", message: "Account 1 overloaded" },
          }),
        );
        return;
      }

      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "anthropic-ratelimit-tokens-limit": "100000",
          "anthropic-ratelimit-tokens-remaining": "88000",
          "anthropic-ratelimit-tokens-reset": new Date(NOW + 3_600_000).toISOString(),
        });
        const frames: Array<[string, Record<string, unknown>]> = [
          [
            "message_start",
            {
              type: "message_start",
              message: {
                id: "msg_acc2_stream",
                model: "claude-opus-4-6",
                usage: { input_tokens: 30, output_tokens: 0 },
              },
            },
          ],
          [
            "content_block_start",
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "tool_use", id: "toolu_gw_1", name: "read", input: {} },
            },
          ],
          [
            "content_block_delta",
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: '{"file":"src/a.ts"}' },
            },
          ],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          [
            "message_delta",
            {
              type: "message_delta",
              delta: { stop_reason: "tool_use", stop_sequence: null },
              usage: { output_tokens: 15 },
            },
          ],
          ["message_stop", { type: "message_stop" }],
        ];
        for (const [ev, data] of frames) {
          res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        }
        res.end();
        return;
      }

      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-tokens-limit": "100000",
        "anthropic-ratelimit-tokens-remaining": "90000",
        "anthropic-ratelimit-tokens-reset": new Date(NOW + 3_600_000).toISOString(),
      });
      res.end(
        JSON.stringify({
          id: "msg_acc2_sync",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "tool_use", id: "toolu_sync_1", name: "read", input: { file: "src/a.ts" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 40, output_tokens: 12 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as AddressInfo).port;

    process.env.TEST_ANTH_GW_KEY_1 = "sk-ant-acc-1-key-value";
    process.env.TEST_ANTH_GW_KEY_2 = "sk-ant-acc-2-key-value";

    try {
      const acc1 = makeClaudeSub("anth-compat-1", {
        adapterKind: "anthropic_compat",
        billingKind: "api_payg",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKeyEnvVar: "TEST_ANTH_GW_KEY_1",
        models: ["claude-opus-4-6"],
        minPacingMs: 0,
      });
      const acc2 = makeClaudeSub("anth-compat-2", {
        adapterKind: "anthropic_compat",
        billingKind: "api_payg",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKeyEnvVar: "TEST_ANTH_GW_KEY_2",
        models: ["claude-opus-4-6"],
        minPacingMs: 0,
      });

      gw = await startGateway({
        port: 0,
        headraceHome: tmpDir,
        accounts: [acc1, acc2],
        nowMs: () => NOW,
      });

      // GET /v1/messages/count_tokens MUST still return 404 (preserving pass1-envelope.test.ts)
      const getCount = await fetch(`${gw.url}/v1/messages/count_tokens`);
      expect(getCount.status).toBe(404);

      const claudeCodePayload = {
        model: "claude-opus-4-6-20260205",
        max_tokens: 1024,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        stop_sequences: ["END"],
        top_p: 0.95,
        metadata: { user_id: "claude-code-user-1" },
        system: [{ type: "text", text: "System prompt", cache_control: { type: "ephemeral" } }],
        tools: [
          {
            name: "read",
            input_schema: { type: "object", properties: { file: { type: "string" } } },
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "document",
                title: "notes.txt",
                source: { type: "text", media_type: "text/plain", data: "Context note" },
              },
              { type: "text", text: "Read src/a.ts" },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t0", name: "read", input: { file: "b.ts" } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t0", content: [] }],
          },
        ],
      };

      // Non-streaming failover (acc1 529 -> acc2 200 tool_use)
      const syncRes = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(claudeCodePayload),
      });
      expect(syncRes.status).toBe(200);
      expect(syncRes.headers.get("x-headrace-account")).toBe("anth-compat-2");
      expect(syncRes.headers.get("x-headrace-attempts")).toBe("2");
      const syncJson = (await syncRes.json()) as {
        stop_reason: string;
        content: Array<{ type: string; id: string; name: string; input: Record<string, unknown> }>;
      };
      expect(syncJson.stop_reason).toBe("tool_use");
      expect(syncJson.content).toEqual([
        { type: "tool_use", id: "toolu_sync_1", name: "read", input: { file: "src/a.ts" } },
      ]);

      // Streaming native tool_use through gateway
      const streamRes = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...claudeCodePayload, stream: true }),
      });
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("x-headrace-account")).toBe("anth-compat-2");
      const sseText = await streamRes.text();
      expect(sseText).toContain("event: message_start");
      expect(sseText).toContain('"type":"tool_use"');
      expect(sseText).toContain('"name":"read"');
      expect(sseText).toContain('"stop_reason":"tool_use"');
      expect(sseText).toContain("event: message_stop");
      expect(requestCount).toBeGreaterThanOrEqual(3);
    } finally {
      Reflect.deleteProperty(process.env, "TEST_ANTH_GW_KEY_1");
      Reflect.deleteProperty(process.env, "TEST_ANTH_GW_KEY_2");
    }
  });

  it("sanitizes Unicode (em-dash, middot, emojis) and control chars in body.model, account.label, and extraHeaders without ERR_INVALID_CHAR", async () => {
    // 1. Direct unit check on buildAnthropicResponseHeaders + Node HTTP header validators
    const headers = buildAnthropicResponseHeaders({
      requestId: "req_abc—·🚀\x07\x7f\r\n",
      accountId: "acc—1·🚀\x07",
      modelId: "claude-opus-4-6—preview·🚀\x07\x7f",
      resolvedFromModel: "claude-opus-4-6—raw·🔥\x07\x7f",
      reason: "Selected Claude Max — Primary · 🚀\x07\x7f (score 99)",
      extraHeaders: {
        "X-Valid-Header": "ok—value·🎉\x07\x7f",
        "Bad Header Name": "dropped",
        "x-evil\r\nname": "dropped",
        "x-unicode—key": "dropped",
      },
    });
    for (const [k, v] of Object.entries(headers)) {
      expect(() => http.validateHeaderName(k)).not.toThrow();
      expect(() => http.validateHeaderValue(k, v)).not.toThrow();
      expect(v).toMatch(/^[\x20-\x7e]*$/);
    }
    expect(headers["x-valid-header"]).toBe("ok value");
    expect(headers["bad header name"]).toBeUndefined();
    expect(headers["x-evil\r\nname"]).toBeUndefined();
    expect(headers["x-unicode—key"]).toBeUndefined();

    // 2. Live gateway HTTP check across POST /v1/messages/count_tokens and POST /v1/messages (sync + SSE)
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-anth-header-san-"));
    upstream = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as { stream?: boolean };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_uni_stream",
              model: "claude-opus-4-6",
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Clean OK" },
          })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 4 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_uni_sync",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "Clean OK" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 4 },
        }),
      );
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as AddressInfo).port;

    const unicodeModel = "claude-opus-4-6—preview·🚀\x07\x7f";
    const acc = makeClaudeSub("anth-unicode-label", {
      label: "Claude Max — Primary · 🚀\x07\x7f",
      adapterKind: "anthropic_compat",
      billingKind: "local_free",
      baseUrl: `http://127.0.0.1:${port}`,
      models: ["claude-opus-4-6"],
      minPacingMs: 0,
    });

    gw = await startGateway({
      port: 0,
      headraceHome: tmpDir,
      accounts: [acc],
      nowMs: () => NOW,
    });

    // POST /v1/messages/count_tokens must return HTTP 200 (not 500 ERR_INVALID_CHAR)
    const countRes = await fetch(`${gw.url}/v1/messages/count_tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: unicodeModel,
        messages: [{ role: "user", content: "Count tokens safely" }],
      }),
    });
    expect(countRes.status).toBe(200);
    expect(countRes.headers.get("x-headrace-model")).toMatch(/^[\x20-\x7e]+$/);

    // POST /v1/messages (sync) must return HTTP 200 with sanitized headers
    const syncRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: unicodeModel,
        max_tokens: 128,
        messages: [{ role: "user", content: "Hello safely" }],
      }),
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.headers.get("x-headrace-reason")).toMatch(/^[\x20-\x7e]+$/);
    expect(syncRes.headers.get("x-headrace-requested-model") ?? "").toMatch(/^[\x20-\x7e]*$/);

    // POST /v1/messages (stream: true) must return HTTP 200 with sanitized headers
    const streamRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: unicodeModel,
        max_tokens: 128,
        stream: true,
        messages: [{ role: "user", content: "Stream safely" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("x-headrace-reason")).toMatch(/^[\x20-\x7e]+$/);
    expect(await streamRes.text()).toContain("Clean OK");
  });
});
