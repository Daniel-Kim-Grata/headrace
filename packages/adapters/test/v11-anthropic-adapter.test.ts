import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicCompatAdapter } from "../src/anthropicCompat.js";
import {
  ClaudeCliAdapter,
  clampClaudeEffort,
  parseClaudeStreamJsonLine,
  resolveClaudeCliModel,
} from "../src/claudeCli.js";
import { AdapterRegistry } from "../src/registry.js";
import type { ToolCallDelta } from "../src/types.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");

function writeExecutable(filePath: string, script: string): void {
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 });
}

function makeBaseClaudeAccount(overrides: Partial<AccountRecord> = {}): AccountRecord {
  const base =
    createDemoPool(NOW).find((a) => a.provider === "anthropic") ?? createDemoPool(NOW)[1];
  if (!base) throw new Error("missing demo anthropic account");
  return {
    ...base,
    ...overrides,
  };
}

describe("AnthropicCompatAdapter & AdapterRegistry integration", () => {
  let server: http.Server | null = null;
  const savedEnvKeys = new Map<string, string | undefined>();

  const setTempEnv = (key: string, value: string | undefined) => {
    if (!savedEnvKeys.has(key)) {
      savedEnvKeys.set(key, process.env[key]);
    }
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  };

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    for (const [k, v] of savedEnvKeys) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    savedEnvKeys.clear();
  });

  it("registers AnthropicCompatAdapter ahead of OpenAICompatibleAdapter and supports client tools", () => {
    const registry = new AdapterRegistry();
    const anthropicAcc = makeBaseClaudeAccount({
      id: "anth-api-1",
      adapterKind: "anthropic_compat",
      billingKind: "api_payg",
      baseUrl: "https://api.anthropic.com",
      apiKeyEnvVar: "TEST_ANTH_KEY",
    });
    const openAiAcc = makeBaseClaudeAccount({
      id: "oai-api-1",
      adapterKind: "openai_compat",
      billingKind: "api_payg",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnvVar: "TEST_OAI_KEY",
    });

    expect(registry.resolve(anthropicAcc).name).toBe("anthropic-compat");
    expect(registry.supportsClientTools(anthropicAcc)).toBe(true);
    expect(registry.resolve(openAiAcc).name).toBe("openai-compat");
  });

  it("sends native /v1/messages non-streaming requests with headers, tools, thinking, and captures anthropic-ratelimit-* quota", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};

    server = http.createServer(async (req, res) => {
      seenHeaders = req.headers;
      seenUrl = req.url ?? "";
      let raw = "";
      for await (const chunk of req) raw += chunk;
      seenBody = JSON.parse(raw) as Record<string, unknown>;
      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-requests-limit": "100",
        "anthropic-ratelimit-requests-remaining": "80",
        "anthropic-ratelimit-requests-reset": "2026-12-29T13:00:00.000Z",
        "anthropic-ratelimit-input-tokens-limit": "200000",
        "anthropic-ratelimit-input-tokens-remaining": "50000",
        "anthropic-ratelimit-input-tokens-reset": "2026-12-29T13:00:00.000Z",
      });
      res.end(
        JSON.stringify({
          id: "msg_native_001",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            { type: "thinking", thinking: "plan..." },
            { type: "text", text: "Checking file." },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
          ],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage: { input_tokens: 120, output_tokens: 35 },
        }),
      );
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    setTempEnv("TEST_ANTH_API_KEY", "sk-ant-test-secret-key-1234567890");
    const adapter = new AnthropicCompatAdapter();
    const account = makeBaseClaudeAccount({
      id: "anth-direct",
      adapterKind: "anthropic_compat",
      billingKind: "api_payg",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeyEnvVar: "TEST_ANTH_API_KEY",
    });

    const res = await adapter.complete(account, {
      model: "claude-opus-4-6",
      maxTokens: 2048,
      stopSequences: ["END_MARKER"],
      thinking: { type: "enabled", budgetTokens: 1024 },
      effort: "high",
      tools: [
        {
          name: "read_file",
          description: "Read a workspace file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      ],
      toolChoice: "required",
      parallelToolCalls: false,
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Read a.ts" },
      ],
    });

    expect(res.ok).toBe(true);
    expect(seenUrl).toBe("/v1/messages");
    expect(seenHeaders["x-api-key"]).toBe("sk-ant-test-secret-key-1234567890");
    expect(seenHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(seenBody).toMatchObject({
      model: "claude-opus-4-6",
      max_tokens: 2048,
      system: "Be concise.",
      stop_sequences: ["END_MARKER"],
      thinking: { type: "enabled", budget_tokens: 1024 },
      output_config: { effort: "high" },
      tool_choice: { type: "any", disable_parallel_tool_use: true },
    });
    expect(seenBody.temperature).toBeUndefined();

    if (res.ok) {
      expect(res.response.id).toBe("msg_native_001");
      expect(res.response.content).toBe("Checking file.");
      expect(res.response.finishReason).toBe("tool_calls");
      expect(res.response.toolCalls).toEqual([
        { id: "toolu_1", name: "read_file", arguments: '{"path":"a.ts"}' },
      ]);
      expect(res.response.usage).toEqual({
        promptTokens: 120,
        completionTokens: 35,
        totalTokens: 155,
      });
      // Tightest remaining fraction: input-tokens 50000 / 200000 = 0.25
      expect(res.response.updatedQuota?.windows[0]?.remainingFraction).toBe(0.25);
    }
  });

  it("streams native Anthropic SSE text and parallel tool_use blocks and captures stop_sequence", async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "anthropic-ratelimit-tokens-limit": "100000",
        "anthropic-ratelimit-tokens-remaining": "75000",
        "anthropic-ratelimit-tokens-reset": "2026-12-29T13:00:00.000Z",
      });
      const events: Array<[string, Record<string, unknown>]> = [
        [
          "message_start",
          {
            type: "message_start",
            message: {
              id: "msg_stream_1",
              model: "claude-sonnet-4-6",
              usage: { input_tokens: 55, output_tokens: 0 },
            },
          },
        ],
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "secret chain" },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        [
          "content_block_start",
          { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        ],
        [
          "content_block_delta",
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } },
        ],
        [
          "content_block_delta",
          { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world" } },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 2,
            content_block: { type: "tool_use", id: "toolu_a", name: "read", input: {} },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 2,
            delta: { type: "input_json_delta", partial_json: '{"p":' },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 2,
            delta: { type: "input_json_delta", partial_json: '"x"}' },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 2 }],
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 3,
            content_block: { type: "tool_use", id: "toolu_b", name: "grep", input: {} },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 3,
            delta: { type: "input_json_delta", partial_json: '{"q":"y"}' },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 3 }],
        [
          "message_delta",
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 28 },
          },
        ],
        ["message_stop", { type: "message_stop" }],
      ];
      for (const [ev, data] of events) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const adapter = new AnthropicCompatAdapter();
    const account = makeBaseClaudeAccount({
      id: "anth-local-stream",
      adapterKind: "anthropic_compat",
      billingKind: "local_free",
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });

    const starts: Array<{ id: string; model: string }> = [];
    const textDeltas: string[] = [];
    const toolDeltas: ToolCallDelta[] = [];
    let doneCount = 0;

    const res = await adapter.completeStream(
      account,
      {
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "Inspect" }],
      },
      {
        onStart: (meta) => starts.push(meta),
        onDelta: (d) => textDeltas.push(d),
        onToolCallDelta: (td) => toolDeltas.push(td),
        onDone: () => {
          doneCount += 1;
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(starts).toEqual([{ id: "msg_stream_1", model: "claude-sonnet-4-6" }]);
    expect(textDeltas).toEqual(["Hello ", "world"]);
    expect(toolDeltas).toEqual([
      { index: 0, id: "toolu_a", name: "read", arguments: "" },
      { index: 0, arguments: '{"p":' },
      { index: 0, arguments: '"x"}' },
      { index: 1, id: "toolu_b", name: "grep", arguments: "" },
      { index: 1, arguments: '{"q":"y"}' },
    ]);
    expect(doneCount).toBe(1);
    if (res.ok) {
      expect(res.response.content).toBe("Hello world");
      expect(res.response.finishReason).toBe("tool_calls");
      expect(res.response.toolCalls).toEqual([
        { id: "toolu_a", name: "read", arguments: '{"p":"x"}' },
        { id: "toolu_b", name: "grep", arguments: '{"q":"y"}' },
      ]);
      expect(res.response.usage).toEqual({
        promptTokens: 55,
        completionTokens: 28,
        totalTokens: 83,
      });
      expect(res.response.updatedQuota?.windows[0]?.remainingFraction).toBe(0.75);
    }
  });

  it("handles HTTP 529 overloaded_error, pre-first-token SSE error failover boundary, SSRF checks, and secret scrubbing", async () => {
    const secretKey = "sk-ant-api03-supersecret-leak-check-999999";
    setTempEnv("TEST_ANTH_SECRET_SCRUB", secretKey);
    let mode: "http529" | "sse529" = "http529";

    server = http.createServer((_req, res) => {
      if (mode === "http529") {
        res.writeHead(529, {
          "content-type": "application/json",
          "retry-after": "12",
        });
        res.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "overloaded_error",
              message: `Overloaded while processing key ${secretKey}`,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_err", model: "claude-opus-4-6" } })}\n\n`,
      );
      res.write(
        `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: `SSE overloaded with ${secretKey}` } })}\n\n`,
      );
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const adapter = new AnthropicCompatAdapter();
    const account = makeBaseClaudeAccount({
      id: "anth-529",
      adapterKind: "anthropic_compat",
      billingKind: "api_payg",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKeyEnvVar: "TEST_ANTH_SECRET_SCRUB",
    });

    // 1. HTTP 529 overloaded_error + secret scrubbing
    const res529 = await adapter.complete(account, {
      model: "claude-opus-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res529.ok).toBe(false);
    if (!res529.ok) {
      expect(res529.error.httpStatus).toBe(529);
      expect(res529.error.code).toBe("overloaded_error");
      expect(res529.error.retryAfterMs).toBe(12_000);
      expect(res529.error.message).not.toContain(secretKey);
      expect(res529.error.message).toContain("[REDACTED]");
    }

    // 2. SSE pre-first-token overloaded_error MUST NOT invoke onStart (clean failover boundary!)
    mode = "sse529";
    let startCalled = false;
    const sseErr = await adapter.completeStream(
      account,
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          startCalled = true;
        },
        onDelta: () => {},
      },
    );
    expect(startCalled).toBe(false);
    expect(sseErr.ok).toBe(false);
    if (!sseErr.ok) {
      expect(sseErr.error.httpStatus).toBe(529);
      expect(sseErr.error.code).toBe("overloaded_error");
      expect(sseErr.error.message).not.toContain(secretKey);
    }

    // 3. SSRF / insecure non-loopback HTTP & embedded credential rejections
    const ssrfRes = await adapter.complete(
      { ...account, baseUrl: "http://169.254.169.254/latest" },
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
    );
    expect(ssrfRes.ok).toBe(false);
    if (!ssrfRes.ok) {
      expect(ssrfRes.error.httpStatus).toBe(401);
      expect(ssrfRes.error.localCode).toBe("account_misconfigured");
    }

    const credUrlRes = await adapter.complete(
      { ...account, baseUrl: "https://user:pass@api.anthropic.com" },
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
    );
    expect(credUrlRes.ok).toBe(false);
    if (!credUrlRes.ok) {
      expect(credUrlRes.error.localCode).toBe("account_misconfigured");
    }

    // 4. CRLF injection in API key fails closed without echoing secret
    const badSecret = "sk-ant-bad\r\nX-Evil: 1";
    setTempEnv("TEST_ANTH_CRLF", badSecret);
    const crlfRes = await adapter.complete(
      { ...account, apiKeyEnvVar: "TEST_ANTH_CRLF" },
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
    );
    expect(crlfRes.ok).toBe(false);
    if (!crlfRes.ok) {
      expect(crlfRes.error.localCode).toBe("account_misconfigured");
      expect(crlfRes.error.message).not.toContain("X-Evil");
      expect(crlfRes.error.message).not.toContain("sk-ant-bad");
    }
  });

  it("omits temperature and top_p when adaptive thinking is active while forwarding them when thinking is disabled", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];

    server = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      seenBodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_adaptive_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
      );
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const adapter = new AnthropicCompatAdapter();
    const account = makeBaseClaudeAccount({
      id: "anth-adaptive",
      adapterKind: "anthropic_compat",
      billingKind: "local_free",
      baseUrl: `http://127.0.0.1:${port}`,
    });

    const adaptiveRes = await adapter.complete(account, {
      model: "claude-opus-4-6",
      temperature: 0.4,
      topP: 0.9,
      thinking: { type: "adaptive" },
      messages: [{ role: "user", content: "think adaptively" }],
    });
    expect(adaptiveRes.ok).toBe(true);
    expect(seenBodies[0]).toMatchObject({
      model: "claude-opus-4-6",
      max_tokens: 4096,
      thinking: { type: "adaptive" },
    });
    expect(seenBodies[0]?.temperature).toBeUndefined();
    expect(seenBodies[0]?.top_p).toBeUndefined();

    const disabledRes = await adapter.complete(account, {
      model: "claude-opus-4-6",
      temperature: 0.4,
      topP: 0.9,
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: "no thinking" }],
    });
    expect(disabledRes.ok).toBe(true);
    expect(seenBodies[1]).toMatchObject({
      model: "claude-opus-4-6",
      temperature: 0.4,
      top_p: 0.9,
      thinking: { type: "disabled" },
    });
  });
});

describe("ClaudeCliAdapter v1.1 streaming, --effort clamping, and claude-code-account2 auth fix", () => {
  let tmpDir = "";
  const savedEnv = new Map<string, string | undefined>();

  const setEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  };

  afterEach(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
    for (const [k, v] of savedEnv) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
    savedEnv.clear();
  });

  it("clamps --effort cleanly across requested effort and account effortCap", () => {
    expect(clampClaudeEffort(undefined, undefined)).toBeUndefined();
    expect(clampClaudeEffort("none", undefined)).toBeUndefined();
    expect(clampClaudeEffort("high", "none")).toBeUndefined();
    expect(clampClaudeEffort("low", undefined)).toBe("low");
    expect(clampClaudeEffort("medium", undefined)).toBe("medium");
    expect(clampClaudeEffort("high", undefined)).toBe("high");
    expect(clampClaudeEffort("xhigh", undefined)).toBe("high");
    expect(clampClaudeEffort("max", undefined)).toBe("max");
    expect(clampClaudeEffort("max", "medium")).toBe("medium");
    expect(clampClaudeEffort("low", "high")).toBe("low");
    expect(clampClaudeEffort(undefined, "high")).toBe("high");
    expect(clampClaudeEffort(undefined, "xhigh")).toBe("high");
  });

  it("normalizes Claude CLI model IDs while still blocking flag injection", () => {
    expect(resolveClaudeCliModel("claude-opus-5-5")).toEqual({ model: "claude-opus-5-5" });
    expect(resolveClaudeCliModel("claude-opus-4-6[1m]")).toEqual({ model: "claude-opus-4-6" });
    expect(resolveClaudeCliModel("anthropic/claude-sonnet-4-6")).toEqual({
      model: "claude-sonnet-4-6",
    });
    expect(resolveClaudeCliModel("claude-opus-5-5-high")).toEqual({
      model: "claude-opus-5-5",
      embeddedEffort: "high",
    });
    expect(() => resolveClaudeCliModel("--dangerously-skip-permissions")).toThrow();
  });

  it("parses Claude stream-json NDJSON lines across stream_event, assistant, result, and errors", () => {
    expect(
      parseClaudeStreamJsonLine(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { id: "msg_1", model: "claude-opus-4-6", usage: { input_tokens: 14 } },
          },
        }),
      ),
    ).toMatchObject({ kind: "start", id: "msg_1", model: "claude-opus-4-6", promptTokens: 14 });

    expect(
      parseClaudeStreamJsonLine(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text: "Hello" },
          },
        }),
      ),
    ).toEqual({ kind: "delta", delta: "Hello" });

    // Thinking deltas must not leak into text output
    expect(
      parseClaudeStreamJsonLine(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "thinking_delta", thinking: "internal" },
          },
        }),
      ),
    ).toEqual({ kind: "ignore" });

    expect(
      parseClaudeStreamJsonLine(
        JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "Failed to authenticate: OAuth session expired and could not be refreshed",
        }),
      ),
    ).toMatchObject({
      kind: "error",
      errorText: "Failed to authenticate: OAuth session expired and could not be refreshed",
    });
  });

  it("fixes claude-code-account2 host multi-profile env (normalized CLAUDE_CONFIG_DIR, host HOME, LaunchAgent USER, scrubbed keys) and classifies 401 auth errors", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-claude-acc2-"));
    const fakeHome = path.join(tmpDir, "fake-host-home");
    const defaultDir = path.join(fakeHome, ".claude");
    const account2Dir = path.join(fakeHome, ".claude-account2");
    const headraceHome = path.join(tmpDir, "headrace-home");
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.mkdirSync(account2Dir, { recursive: true });

    setEnv("HOME", fakeHome);
    setEnv("USER", undefined); // Simulate macOS LaunchAgent missing USER env var
    setEnv("LOGNAME", undefined);
    setEnv("ANTHROPIC_API_KEY", "sk-ant-host-leak-must-be-scrubbed");
    setEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:7842");
    setEnv("CLAUDE_CONFIG_DIR", path.join(fakeHome, ".claude-wrong-parent"));

    const fakeClaude = path.join(tmpDir, "fake-claude-acc2.mjs");
    writeExecutable(
      fakeClaude,
      `
      const args = process.argv.slice(2);
      if (args.includes("--model") && args[args.indexOf("--model") + 1] === "trigger-oauth-expired") {
        console.log(JSON.stringify({
          type: "result",
          subtype: "error",
          is_error: true,
          result: "Failed to authenticate: OAuth session expired and could not be refreshed"
        }));
        process.exit(1);
      }
      console.log(JSON.stringify({
        is_error: false,
        result: JSON.stringify({
          args,
          home: process.env.HOME ?? null,
          user: process.env.USER ?? null,
          logname: process.env.LOGNAME ?? null,
          claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
          xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
          apiKey: process.env.ANTHROPIC_API_KEY ?? null,
          baseUrl: process.env.ANTHROPIC_BASE_URL ?? null
        }),
        usage: { input_tokens: 10, output_tokens: 5 }
      }));
      `,
    );

    const adapter = new ClaudeCliAdapter({ binary: fakeClaude, headraceHome });

    // 1. Secondary host profile (claude-code-account2 with trailing slash + useHostHome: false)
    const acc2 = makeBaseClaudeAccount({
      id: "claude-code-account2",
      adapterKind: "claude_cli",
      configDir: `${account2Dir}/`,
      useHostHome: false,
      effortCap: "high",
      models: ["claude-opus-5-5", "claude-opus-4-6"],
    });
    const resAcc2 = await adapter.complete(acc2, {
      model: "claude-opus-5-5",
      effort: "max",
      messages: [{ role: "user", content: "synthesize" }],
    });
    expect(resAcc2.ok).toBe(true);
    if (resAcc2.ok) {
      const meta = JSON.parse(resAcc2.response.content) as {
        args: string[];
        home: string | null;
        user: string | null;
        claudeConfigDir: string | null;
        xdgConfigHome: string | null;
        apiKey: string | null;
        baseUrl: string | null;
      };
      // Exact normalized path (no trailing slash) so Claude Code macOS Keychain SHA-256 matches!
      expect(meta.claudeConfigDir).toBe(account2Dir);
      expect(meta.home).toBe(fakeHome);
      expect(meta.user).toBeTruthy();
      expect(meta.xdgConfigHome).toBeNull();
      expect(meta.apiKey).toBeNull();
      expect(meta.baseUrl).toBeNull();
      expect(meta.args).toContain("--model");
      expect(meta.args[meta.args.indexOf("--model") + 1]).toBe("claude-opus-5-5");
      // effort "max" clamped to account.effortCap "high"
      expect(meta.args).toContain("--effort");
      expect(meta.args[meta.args.indexOf("--effort") + 1]).toBe("high");
    }

    // 2. Default host profile leaves CLAUDE_CONFIG_DIR unset even when parent env had one
    const primary = makeBaseClaudeAccount({
      id: "claude-code-primary",
      adapterKind: "claude_cli",
      configDir: defaultDir,
      useHostHome: true,
    });
    const resPrimary = await adapter.complete(primary, {
      model: "claude-opus-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(resPrimary.ok).toBe(true);
    if (resPrimary.ok) {
      const meta = JSON.parse(resPrimary.response.content) as { claudeConfigDir: string | null };
      expect(meta.claudeConfigDir).toBeNull();
    }

    // 3. Pure isolated vault profile keeps isolated CLAUDE_CONFIG_DIR & XDG_CONFIG_HOME
    const vaultAcc = makeBaseClaudeAccount({
      id: "claude-vault-iso",
      adapterKind: "claude_cli",
      configDir: undefined,
      useHostHome: false,
      vaultDir: "claude-vault-iso",
    });
    const resVault = await adapter.complete(vaultAcc, {
      model: "claude-sonnet-4-6",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(resVault.ok).toBe(true);
    if (resVault.ok) {
      const meta = JSON.parse(resVault.response.content) as {
        user: string | null;
        logname: string | null;
        claudeConfigDir: string | null;
        xdgConfigHome: string | null;
      };
      expect(meta.user).toBeTruthy();
      expect(meta.logname).toBeTruthy();
      expect(meta.claudeConfigDir).toContain(
        path.join("vault", "accounts", "claude-vault-iso", "claude"),
      );
      expect(meta.xdgConfigHome).toContain(
        path.join("vault", "accounts", "claude-vault-iso", "claude", ".config"),
      );
    }

    // 4. OAuth expiry error is classified with httpStatus 401 & code "auth_expired" for instant failover
    const authFail = await adapter.complete(acc2, {
      model: "trigger-oauth-expired",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(authFail.ok).toBe(false);
    if (!authFail.ok) {
      expect(authFail.error.httpStatus).toBe(401);
      expect(authFail.error.code).toBe("auth_expired");
      expect(authFail.error.message).toMatch(/OAuth session expired/i);
    }
  });

  it("streams real partial deltas via completeStream(), enforces pre-first-token 429 failover boundary, and reaps process groups on abort", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-claude-stream-"));
    const headraceHome = path.join(tmpDir, "home");

    // 1. Streaming success with --include-partial-messages + --effort + deduplicated assistant/result
    const fakeStream = path.join(tmpDir, "fake-claude-stream.mjs");
    writeExecutable(
      fakeStream,
      `
      const args = process.argv.slice(2);
      if (!args.includes("stream-json") || !args.includes("--verbose") || !args.includes("--include-partial-messages")) {
        console.error("missing stream flags: " + args.join(" "));
        process.exit(2);
      }
      if (!args.includes("--effort") || args[args.indexOf("--effort") + 1] !== "medium") {
        console.error("expected --effort medium: " + args.join(" "));
        process.exit(3);
      }
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_1", model: "claude-opus-4-6" }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start", message: { id: "msg_cli_s1", model: "claude-opus-4-6", usage: { input_tokens: 18 } } } }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Alpha " } } }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Beta" } } }));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } } }));
      // Trailing full snapshots must NOT duplicate already-streamed partial deltas!
      console.log(JSON.stringify({ type: "assistant", message: { id: "msg_cli_s1", model: "claude-opus-4-6", content: [{ type: "text", text: "Alpha Beta" }] } }));
      console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Alpha Beta", usage: { input_tokens: 18, output_tokens: 7 } }));
      `,
    );

    const acc = makeBaseClaudeAccount({
      id: "claude-stream-1",
      adapterKind: "claude_cli",
      vaultDir: "claude-stream-1",
      useHostHome: false,
      configDir: undefined,
      effortCap: "medium",
    });

    const adapter = new ClaudeCliAdapter({ binary: fakeStream, headraceHome });
    const starts: Array<{ id: string; model: string }> = [];
    const deltas: string[] = [];
    let doneRespContent = "";

    const streamRes = await adapter.completeStream(
      acc,
      {
        model: "claude-opus-4-6",
        effort: "max",
        messages: [{ role: "user", content: "stream test" }],
      },
      {
        onStart: (m) => starts.push(m),
        onDelta: (d) => deltas.push(d),
        onDone: (r) => {
          doneRespContent = r.content;
        },
      },
    );
    expect(streamRes.ok).toBe(true);
    expect(starts).toEqual([{ id: "msg_cli_s1", model: "claude-opus-4-6" }]);
    expect(deltas).toEqual(["Alpha ", "Beta"]);
    expect(doneRespContent).toBe("Alpha Beta");
    if (streamRes.ok) {
      expect(streamRes.response.content).toBe("Alpha Beta");
      expect(streamRes.response.usage).toEqual({
        promptTokens: 18,
        completionTokens: 7,
        totalTokens: 25,
      });
    }

    // 2. Pre-first-token 429 error MUST NOT invoke onStart
    const fake429 = path.join(tmpDir, "fake-claude-429.mjs");
    writeExecutable(
      fake429,
      `
      console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_429" }));
      console.log(JSON.stringify({
        type: "result",
        subtype: "error",
        is_error: true,
        result: "You've hit your 5-hour limit. Please try again in 2 hours 30 minutes."
      }));
      process.exit(1);
      `,
    );
    const rateAdapter = new ClaudeCliAdapter({ binary: fake429, headraceHome });
    let startedOn429 = false;
    const res429 = await rateAdapter.completeStream(
      acc,
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          startedOn429 = true;
        },
        onDelta: () => {},
      },
    );
    expect(startedOn429).toBe(false);
    expect(res429.ok).toBe(false);
    if (!res429.ok) {
      expect(res429.error.httpStatus).toBe(429);
      expect(res429.error.code).toBe("rate_limit_exceeded");
      expect(res429.error.windowKind).toBe("burst_5h");
      expect(res429.error.retryAfterMs).toBe(2.5 * 3_600_000);
    }

    // 3. Abort reaps detached process group cleanly
    const pidFile = path.join(tmpDir, "child.pid");
    const fakeSlow = path.join(tmpDir, "fake-claude-slow.mjs");
    writeExecutable(
      fakeSlow,
      `
      import fs from "node:fs";
      import { spawn } from "node:child_process";
      const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(sub.pid));
      console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "part1" } } }));
      setInterval(() => {}, 1000);
      `,
    );
    const slowAdapter = new ClaudeCliAdapter({ binary: fakeSlow, headraceHome });
    const ac = new AbortController();
    const abortRes = await slowAdapter.completeStream(
      acc,
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "slow" }] },
      {
        onDelta: () => {
          ac.abort();
        },
      },
      ac.signal,
    );
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) {
      expect(abortRes.error.aborted).toBe(true);
    }
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(childPid) && childPid > 0) {
        let alive = true;
        try {
          process.kill(childPid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    }
  });

  it("decodes multi-byte UTF-8 characters split across stdout data chunks without U+FFFD corruption in completeStream()", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-claude-utf8-"));
    const headraceHome = path.join(tmpDir, "home");

    const fakeUtf8 = path.join(tmpDir, "fake-claude-utf8.mjs");
    writeExecutable(
      fakeUtf8,
      `
      const line1 = Buffer.from(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Dash — rocket 🚀" } },
        }) + "\\n",
        "utf8",
      );
      const line2 = Buffer.from(
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: " 日本語" } },
        }),
        "utf8",
      );

      // Split right inside the 3-byte em-dash (0xE2 0x80 0x94) and 4-byte rocket (0xF0 0x9F 0x9A 0x80)
      const emDashIdx = line1.indexOf(Buffer.from("—", "utf8"));
      const rocketIdx = line1.indexOf(Buffer.from("🚀", "utf8"));
      const cjkIdx = line2.indexOf(Buffer.from("本", "utf8"));

      const chunks = [
        line1.subarray(0, emDashIdx + 1),
        line1.subarray(emDashIdx + 1, rocketIdx + 2),
        line1.subarray(rocketIdx + 2),
        line2.subarray(0, cjkIdx + 1),
        line2.subarray(cjkIdx + 1),
      ];

      let i = 0;
      const sendNext = () => {
        if (i >= chunks.length) {
          process.exit(0);
          return;
        }
        process.stdout.write(chunks[i]);
        i += 1;
        setTimeout(sendNext, 15);
      };
      sendNext();
      `,
    );

    const acc = makeBaseClaudeAccount({
      id: "claude-utf8-1",
      adapterKind: "claude_cli",
      vaultDir: "claude-utf8-1",
      useHostHome: false,
      configDir: undefined,
    });

    const adapter = new ClaudeCliAdapter({ binary: fakeUtf8, headraceHome });
    const deltas: string[] = [];
    const res = await adapter.completeStream(
      acc,
      { model: "claude-opus-4-6", messages: [{ role: "user", content: "utf8" }] },
      {
        onDelta: (d) => deltas.push(d),
      },
    );

    expect(res.ok).toBe(true);
    expect(deltas).toEqual(["Dash — rocket 🚀", " 日本語"]);
    expect(deltas.join("")).not.toContain("\uFFFD");
    if (res.ok) {
      expect(res.response.content).toBe("Dash — rocket 🚀 日本語");
      expect(res.response.content).not.toContain("\uFFFD");
    }
  });
});
