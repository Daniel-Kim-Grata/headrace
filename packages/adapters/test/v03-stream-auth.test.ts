import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { MockProviderAdapter, OpenAICompatibleAdapter, buildVaultLoginPlan } from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

describe("SSE streaming adapter & isolated vault login plans", () => {
  let tmpDir = "";
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
    Reflect.deleteProperty(process.env, "OPENAI_API_KEY");
    Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
  });

  it("streams SSE chunks from OpenAICompatibleAdapter and fails cleanly before commit on HTTP 429", async () => {
    let callCount = 0;
    server = http.createServer((_req, res) => {
      callCount += 1;
      if (callCount === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
        res.end(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Slow down" } }));
        return;
      }
      if (callCount === 2) {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        // Top-level event: error payload (without nested .error) + data: null heartbeat
        res.write("data: null\n\n");
        res.write(
          `event: error\ndata: ${JSON.stringify({ status: 429, type: "rate_limit_error", message: "Upstream SSE limit" })}\n\n`,
        );
        res.end();
        return;
      }
      if (callCount === 3) {
        // Bare [DONE] with zero valid chunks must fail with 502
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl_up_1", model: "local-qwen", choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl_up_1", model: "local-qwen", choices: [{ index: 0, delta: { content: "world!" }, finish_reason: "stop" }], usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;

    const base = createDemoPool(NOW)[4];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = {
      ...base,
      id: "local-stream",
      billingKind: "local_free",
      adapterKind: "openai_compat",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnvVar: undefined,
    };

    const adapter = new OpenAICompatibleAdapter();

    // First call returns HTTP 429 -> must NOT fire onStart or onDelta
    let started1 = false;
    const deltas1: string[] = [];
    const errRes = await adapter.completeStream(
      account,
      { model: "local-qwen", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          started1 = true;
        },
        onDelta: (d) => deltas1.push(d),
      },
    );
    expect(errRes.ok).toBe(false);
    expect(started1).toBe(false);
    expect(deltas1).toEqual([]);
    if (!errRes.ok) {
      expect(errRes.error.httpStatus).toBe(429);
    }

    // Second call returns HTTP 200 SSE event: error -> must fail cleanly before commit
    let startedSseErr = false;
    const sseErrRes = await adapter.completeStream(
      account,
      { model: "local-qwen", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          startedSseErr = true;
        },
        onDelta: () => {},
      },
    );
    expect(sseErrRes.ok).toBe(false);
    expect(startedSseErr).toBe(false);
    if (!sseErrRes.ok) {
      expect(sseErrRes.error.httpStatus).toBe(429);
      expect(sseErrRes.error.code).toBe("rate_limit_error");
    }

    // Third call returns bare [DONE] with zero valid chunks -> must fail with 502 before commit
    let startedBareDone = false;
    const bareDoneRes = await adapter.completeStream(
      account,
      { model: "local-qwen", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: () => {
          startedBareDone = true;
        },
        onDelta: () => {},
      },
    );
    expect(bareDoneRes.ok).toBe(false);
    expect(startedBareDone).toBe(false);
    if (!bareDoneRes.ok) {
      expect(bareDoneRes.error.httpStatus).toBe(502);
    }

    // Fourth call streams SSE deltas cleanly
    let startMeta: { id: string; model: string } | null = null;
    const deltas2: string[] = [];
    const okRes = await adapter.completeStream(
      account,
      { model: "local-qwen", messages: [{ role: "user", content: "hi" }] },
      {
        onStart: (m) => {
          startMeta = m;
        },
        onDelta: (d) => deltas2.push(d),
      },
    );
    expect(okRes.ok).toBe(true);
    expect(startMeta).toEqual({ id: "chatcmpl_up_1", model: "local-qwen" });
    expect(deltas2).toEqual(["Hello ", "world!"]);
    if (okRes.ok) {
      expect(okRes.response.content).toBe("Hello world!");
      expect(okRes.response.usage.totalTokens).toBe(20);
    }

    // MockProviderAdapter.completeStream must preserve newlines across chunk boundaries
    const mock = new MockProviderAdapter({ allowAll: true });
    const mockDeltas: string[] = [];
    const mockRes = await mock.completeStream(
      account,
      { model: "local-qwen", messages: [{ role: "user", content: "line1\nline2\nline3" }] },
      { onDelta: (d) => mockDeltas.push(d) },
    );
    expect(mockRes.ok).toBe(true);
    if (mockRes.ok) {
      expect(mockDeltas.join("")).toBe(mockRes.response.content);
      expect(mockDeltas.join("")).toContain("line1\nline2\nline3");
    }
  });

  it("compiles scrubbed isolated-vault login plans for Codex, Claude, and Gemini CLIs", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-login-"));
    process.env.OPENAI_API_KEY = "sk-must-not-leak-into-login";
    process.env.ANTHROPIC_API_KEY = "sk-ant-must-not-leak";

    const pool = createDemoPool(NOW);
    const codexAcc: AccountRecord = { ...(pool[0] as AccountRecord), adapterKind: "codex_cli" };
    const claudeAcc: AccountRecord = { ...(pool[1] as AccountRecord), adapterKind: "claude_cli" };
    const geminiAcc: AccountRecord = { ...(pool[2] as AccountRecord), adapterKind: "gemini_cli" };
    const apiAcc: AccountRecord = { ...(pool[4] as AccountRecord), adapterKind: "openai_compat" };

    const codexPlan = buildVaultLoginPlan(codexAcc, { headraceHome: tmpDir });
    expect(codexPlan.args).toEqual(["login"]);
    expect(codexPlan.env.OPENAI_API_KEY).toBeUndefined();
    expect(codexPlan.env.CODEX_HOME).toBe(codexPlan.vaultHome);
    expect(codexPlan.env.HOME).toBe(path.join(codexPlan.vaultHome, "home"));

    const claudePlan = buildVaultLoginPlan(claudeAcc, { headraceHome: tmpDir });
    expect(claudePlan.args).toEqual(["auth", "login"]);
    expect(claudePlan.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(claudePlan.env.CLAUDE_CONFIG_DIR).toBe(claudePlan.vaultHome);

    const geminiPlan = buildVaultLoginPlan(geminiAcc, { headraceHome: tmpDir });
    expect(geminiPlan.env.GEMINI_CLI_HOME).toBe(geminiPlan.vaultHome);

    expect(() => buildVaultLoginPlan(apiAcc, { headraceHome: tmpDir })).toThrow(
      /environment variable/i,
    );
  });
});
