import http from "node:http";
import type { AddressInfo } from "node:net";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleAdapter } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

function chunk(content: string, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "c1", model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
}

describe("Streaming deadlines and premature end", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
  });

  async function serve(handler: http.RequestListener): Promise<AccountRecord> {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = createDemoPool(NOW)[4];
    if (!base) throw new Error("missing demo account");
    return {
      ...base,
      id: "local-stream",
      billingKind: "local_free",
      adapterKind: "openai_compat",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnvVar: undefined,
    };
  }

  const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };

  it("keeps a live stream that runs longer than the request deadline", async () => {
    const account = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        if (n < 8) {
          res.write(chunk(`t${n} `));
          return;
        }
        clearInterval(timer);
        res.write(chunk("end", "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      }, 100);
    });
    // 300ms deadline, 400ms idle: total stream ~800ms but never idle for 400ms.
    const adapter = new OpenAICompatibleAdapter({ timeoutMs: 300, streamIdleTimeoutMs: 400 });
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.response.content).toContain("end");
  });

  it("aborts a stream that goes idle and reports it as a 504 timeout", async () => {
    const account = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk("first "));
      // then silence (never ends)
    });
    const adapter = new OpenAICompatibleAdapter({ timeoutMs: 1000, streamIdleTimeoutMs: 200 });
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBe(504);
      expect(res.error.message).toMatch(/idle/);
    }
  });

  it("treats a missing first response as a network failure, not a provider outage", async () => {
    const account = await serve(() => {
      // never send headers
    });
    const adapter = new OpenAICompatibleAdapter({ timeoutMs: 200 });
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBeUndefined();
      expect(res.error.message).toMatch(/no response/);
    }
  });

  it("enforces the total stream duration cap", async () => {
    const account = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const timer = setInterval(() => res.write(chunk("x")), 50);
      res.on("close", () => clearInterval(timer));
    });
    const adapter = new OpenAICompatibleAdapter({
      timeoutMs: 1000,
      streamIdleTimeoutMs: 500,
      maxStreamDurationMs: 300,
    });
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(/duration cap/);
  });

  it("fails a stream that ends without [DONE] or finish_reason instead of reporting success", async () => {
    const account = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk("partial "));
      res.write(chunk("answer"));
      res.end();
    });
    const adapter = new OpenAICompatibleAdapter();
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.httpStatus).toBe(502);
      expect(res.error.message).toMatch(/prematurely/);
    }
  });

  it("accepts a stream that ends with a finish_reason but no [DONE]", async () => {
    const account = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk("done", "stop"));
      res.end();
    });
    const adapter = new OpenAICompatibleAdapter();
    const res = await adapter.completeStream(account, request, { onDelta: () => {} });
    expect(res.ok).toBe(true);
  });
});
