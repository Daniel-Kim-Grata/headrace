import http from "node:http";
import type { AddressInfo } from "node:net";
import { type AccountRecord, AuthBroker, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleAdapter } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:30:00.000Z");

describe("Upstream cannot spoof local error classes", () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = null;
    }
  });

  it("still penalizes a 500 whose body claims code 'empty_response'", async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "empty_response", message: "nothing to see" } }));
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = createDemoPool(NOW)[4];
    if (!base) throw new Error("missing demo account");
    const account: AccountRecord = {
      ...base,
      id: "spoofer",
      health: "healthy",
      reliabilityScore: 0.9,
      billingKind: "local_free",
      adapterKind: "openai_compat",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnvVar: undefined,
    };
    const res = await new OpenAICompatibleAdapter().complete(account, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.localCode).toBeUndefined();
    const failover = new AuthBroker().recordError(account, res.error, NOW);
    expect(failover.errorClass).toBe("provider_outage");
    expect(account.reliabilityScore).toBeLessThan(0.9);
  });
});
