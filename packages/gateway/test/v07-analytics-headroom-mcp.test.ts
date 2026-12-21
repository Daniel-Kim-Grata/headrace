import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry } from "@headrace/adapters";
import { HeadraceStore, createDemoPool } from "@headrace/core";
import { evaluateHostHeadroom } from "@headrace/sandboxes";
import { afterEach, describe, expect, it } from "vitest";
import { startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const tempHomes: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.7.0 Gateway Savings Analytics/Export, Host Headroom API, Dashboard & 17-Tool MCP", () => {
  it("exposes /api/savings/audit, /api/savings/series, /api/savings/export (formula-safe CSV/NDJSON), /api/host/headroom, and 17 MCP tools", async () => {
    const home = makeTmp("headrace-v07-gw-");
    const pool = createDemoPool(NOW);
    const sub = pool.find((a) => a.billingKind === "subscription");
    if (!sub) throw new Error("Missing subscription account");
    sub.label = "=CMD|' /C calc'!A0";

    const store = new HeadraceStore(home);
    store.appendLedgerEntry({
      timestamp: "2026-12-19T12:00:00.000Z",
      accountId: sub.id,
      accountLabel: sub.label,
      provider: sub.provider,
      billingKind: sub.billingKind,
      modelId: sub.models[0] ?? "gpt-5.3-codex",
      taskClass: "backend_implementation",
      promptTokens: 600,
      completionTokens: 400,
      totalTokens: 1000,
      spilloverUrgency: 0.85,
      paceRatio: 2.1,
      rescuedSpillover: true,
      estimatedAvoidedPaygUsd: 0.015,
    });

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: pool,
      adapters: new AdapterRegistry([]),
      nowMs: () => NOW,
    });

    try {
      // 1. /api/savings/audit
      const auditRes = await fetch(`${gw.url}/api/savings/audit`);
      expect(auditRes.status).toBe(200);
      const auditJson = (await auditRes.json()) as { valid: boolean; checkedCount: number };
      expect(auditJson.valid).toBe(true);
      expect(auditJson.checkedCount).toBe(1);

      // 2. /api/savings/series?bucket=day (+ 400 on invalid bucket)
      const seriesRes = await fetch(`${gw.url}/api/savings/series?bucket=day`);
      expect(seriesRes.status).toBe(200);
      const seriesJson = (await seriesRes.json()) as {
        bucket: string;
        totalBuckets: number;
        buckets: Array<{ bucketStart: string; requestCount: number }>;
      };
      expect(seriesJson.bucket).toBe("day");
      expect(seriesJson.totalBuckets).toBe(1);
      expect(seriesJson.buckets[0]?.bucketStart).toBe("2026-12-19T00:00:00.000Z");

      const badBucket = await fetch(`${gw.url}/api/savings/series?bucket=year`);
      expect(badBucket.status).toBe(400);

      // 3. /api/savings/export?format=csv (RFC-4180 + formula neutralized + nosniff + completeness headers) & ndjson (+ 400 on invalid)
      const csvRes = await fetch(`${gw.url}/api/savings/export?format=csv`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers.get("content-type")).toContain("text/csv");
      expect(csvRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(csvRes.headers.get("content-disposition")).toContain("headrace-spillover-ledger.csv");
      expect(csvRes.headers.get("x-headrace-exported-entries")).toBe("1");
      expect(csvRes.headers.get("x-headrace-truncated")).toBe("false");
      const csvText = await csvRes.text();
      expect(csvText).toContain("'=CMD|' /C calc'!A0");

      const ndjsonRes = await fetch(`${gw.url}/api/savings/export?format=ndjson`);
      expect(ndjsonRes.status).toBe(200);
      expect(ndjsonRes.headers.get("content-type")).toContain("application/x-ndjson");
      const ndjsonLines = (await ndjsonRes.text()).trim().split("\n");
      expect(ndjsonLines).toHaveLength(1);

      const badFmt = await fetch(`${gw.url}/api/savings/export?format=xlsx`);
      expect(badFmt.status).toBe(400);

      // 4. /api/host/headroom omits raw diskPath while exposing CPU/RAM/evaluation
      const hrRes = await fetch(`${gw.url}/api/host/headroom`);
      expect(hrRes.status).toBe(200);
      const hrJson = (await hrRes.json()) as {
        snapshot: Record<string, unknown>;
        evaluation: { admitted: boolean; reasons: string[] };
      };
      expect(hrJson.snapshot.diskPath).toBeUndefined();
      expect(Number(hrJson.snapshot.cpuCount)).toBeGreaterThanOrEqual(1);
      expect(typeof hrJson.evaluation.admitted).toBe("boolean");

      // 5. MCP tools/list exposes 17 tools including headrace_savings_audit & headrace_host_headroom
      const listRes = (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).json()) as { result: { tools: Array<{ name: string }> } };
      expect(listRes.result.tools).toHaveLength(17);
      const names = new Set(listRes.result.tools.map((t) => t.name));
      expect(names.has("headrace_savings_audit")).toBe(true);
      expect(names.has("headrace_host_headroom")).toBe(true);

      const mcpAudit = (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "headrace_savings_audit", arguments: {} },
          }),
        })
      ).json()) as { result: { structuredContent: { valid: boolean; checkedCount: number } } };
      expect(mcpAudit.result.structuredContent.valid).toBe(true);
      expect(mcpAudit.result.structuredContent.checkedCount).toBe(1);

      const mcpHr = (await (
        await fetch(`${gw.url}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "headrace_host_headroom", arguments: {} },
          }),
        })
      ).json()) as {
        result: {
          structuredContent: {
            snapshot: Record<string, unknown>;
            evaluation: { admitted: boolean };
          };
        };
      };
      expect(mcpHr.result.structuredContent.snapshot.diskPath).toBeUndefined();
      expect(typeof mcpHr.result.structuredContent.evaluation.admitted).toBe("boolean");

      // 6. Dashboard HTML contains v0.7.0 telemetry strips and JS-guarded CSV export link
      const dashHtml = await (await fetch(`${gw.url}/`)).text();
      expect(dashHtml).toContain("host-headroom-strip");
      expect(dashHtml).toContain("savings-trend-strip");
      expect(dashHtml).toContain("export-csv-link");
      expect(dashHtml).toContain("downloadSavingsCsv");

      // 7. Stripped low-disk headroom evaluation never leaks host diskPath in evaluation.reasons
      const lowDiskEval = evaluateHostHeadroom({
        capturedAt: new Date(NOW).toISOString(),
        platform: "darwin",
        cpuCount: 8,
        loadAvg1m: 1.0,
        totalMemMb: 16384,
        freeMemMb: 8192,
        memoryFreePercent: 50,
        freeDiskGb: 0.5,
      });
      expect(lowDiskEval.admitted).toBe(false);
      expect(lowDiskEval.reasons.join(" ")).toContain("(volume)");
      expect(lowDiskEval.reasons.join(" ")).not.toContain("/Users/");
    } finally {
      await gw.close();
    }

    // 8. Authenticated gateway enforces Bearer auth on all new v0.7.0 routes & MCP tools
    const authToken = "a".repeat(64);
    const authGw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      authToken,
      accounts: pool,
      adapters: new AdapterRegistry([]),
      nowMs: () => NOW,
    });
    try {
      for (const route of [
        "/api/savings/audit",
        "/api/savings/series?bucket=day",
        "/api/savings/export?format=csv",
        "/api/host/headroom",
      ]) {
        expect((await fetch(`${authGw.url}${route}`)).status).toBe(401);
        expect(
          (
            await fetch(`${authGw.url}${route}`, {
              headers: { authorization: `Bearer ${authToken}` },
            })
          ).status,
        ).toBe(200);
      }
    } finally {
      await authGw.close();
    }
  });
});
