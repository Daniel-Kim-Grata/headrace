import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

describe("MCP Streamable HTTP conformance", () => {
  let gw: RunningGateway | null = null;
  let tmpHome = "";

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  async function start(): Promise<RunningGateway> {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-mcp-"));
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });
    return gw;
  }

  const post = (url: string, body: unknown) =>
    fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });

  it("answers GET and DELETE with 405 Allow: POST", async () => {
    const g = await start();
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${g.url}/mcp`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("answers initialize with the single protocol revision it implements", async () => {
    const g = await start();
    const known = await post(g.url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    });
    expect(
      ((await known.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
    ).toBe("2025-06-18");
    const unknown = await post(g.url, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(
      ((await unknown.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
    ).toBe("2025-06-18");
  });

  it("rejects object and array ids and accepts client responses with 202", async () => {
    const g = await start();
    for (const id of [{ a: 1 }, [1]]) {
      const res = await post(g.url, { jsonrpc: "2.0", id, method: "ping" });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { id: unknown; error: { code: number } };
      expect(body.id).toBeNull();
      expect(body.error.code).toBe(-32600);
    }
    const clientResponse = await post(g.url, { jsonrpc: "2.0", id: 7, result: {} });
    expect(clientResponse.status).toBe(202);
    const ok = await post(g.url, { jsonrpc: "2.0", id: "abc", method: "ping" });
    expect(ok.status).toBe(200);
  });
});
