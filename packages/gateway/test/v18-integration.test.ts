import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, type ProviderAdapter } from "@headrace/adapters";
import { type AccountRecord, HEADRACE_VERSION } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { HEADRACE_MCP_TOOLS, renderDashboardHtml, startGateway } from "../src/index.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v18-int-"));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makePool(nowMs: number): AccountRecord[] {
  const resetIso = new Date(nowMs + 12 * 3_600_000).toISOString();
  return [
    {
      id: "anthropic-zdr",
      label: "Claude Enterprise ZDR",
      provider: "anthropic",
      adapterKind: "anthropic_compat",
      billingKind: "subscription",
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private", "regulated"],
      zeroDataRetention: true,
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        windows: [{ kind: "weekly", remainingFraction: 0.82, resetsAt: resetIso }],
      },
    },
    {
      id: "openai-std",
      label: "Codex Standard",
      provider: "openai",
      adapterKind: "openai_compat",
      billingKind: "subscription",
      models: ["gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      allowedTrustTiers: ["public", "private"],
      zeroDataRetention: false,
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt: new Date(nowMs).toISOString(),
        windows: [{ kind: "weekly", remainingFraction: 0.95, resetsAt: resetIso }],
      },
    },
  ];
}

function createFakeAdapterRegistry(): AdapterRegistry {
  const makeFake = (name: string): ProviderAdapter => ({
    name,
    supports: (account) => account.adapterKind === name,
    supportsClientTools: () => true,
    async complete(account, req) {
      return {
        ok: true,
        response: {
          id: "chatcmpl_v18_int",
          model: req.model,
          content: `ok:${account.id}:${req.model}`,
          finishReason: "stop",
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          latencyMs: 5,
        },
      };
    },
    async probeQuota(account) {
      return { ok: true, quota: account.quota };
    },
  });
  return new AdapterRegistry([makeFake("anthropic_compat"), makeFake("openai_compat")]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.8.0 Gateway End-to-End Integration", () => {
  it("wires /api/models/catalog, /api/profiles*, X-Headrace-Profile on /v1/* & /api/route/explain, /api/schedules*, and preserves 26-Tool MCP + pure-DOM Cockpit", async () => {
    const home = makeTempHome();
    const nowMs = Date.UTC(2026, 11, 30, 6, 0, 0);
    const authToken = ["hr", "v18_int_auth_123456"].join("_");
    const adminToken = ["hr", "v18_int_admin_987654"].join("_");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome: home,
      accounts: makePool(nowMs),
      adapters: createFakeAdapterRegistry(),
      authToken,
      adminToken,
      autoSyncIntervalMs: 0,
      nowMs: () => nowMs,
    });

    const authHeaders = { authorization: `Bearer ${authToken}` };
    const adminHeaders = {
      ...authHeaders,
      "x-headrace-admin-token": adminToken,
      "content-type": "application/json",
    };

    try {
      // 1. Model Catalog Explorer
      const catRes = await fetch(
        `${gw.url}/api/models/catalog?taskClass=backend_implementation&availableOnly=true`,
        { headers: authHeaders },
      );
      expect(catRes.status).toBe(200);
      expect(catRes.headers.get("cache-control")).toBe("no-store");
      expect(catRes.headers.get("x-content-type-options")).toBe("nosniff");
      const catBody = (await catRes.json()) as {
        summary: { availableModels: number };
        entries: Array<{ modelId: string }>;
      };
      expect(catBody.summary.availableModels).toBeGreaterThanOrEqual(3);
      expect(catBody.entries.some((e) => e.modelId === "claude-sonnet-4-6")).toBe(true);

      // 2. Profiles CRUD + built-in 409 + admin 403
      const listProfRes = await fetch(`${gw.url}/api/profiles`, { headers: authHeaders });
      expect(listProfRes.status).toBe(200);
      const listProfBody = (await listProfRes.json()) as { builtinCount: number };
      expect(listProfBody.builtinCount).toBe(4);

      const unauthPut = await fetch(`${gw.url}/api/profiles/custom-fast`, {
        method: "PUT",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ preset: "drain_first" }),
      });
      expect(unauthPut.status).toBe(403);

      const conflictPut = await fetch(`${gw.url}/api/profiles/regulated-zdr`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ preset: "balanced" }),
      });
      expect(conflictPut.status).toBe(409);

      const createProf = await fetch(`${gw.url}/api/profiles/anthropic-only`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          preset: "balanced",
          preferredProviders: ["anthropic"],
          excludedProviders: ["openai"],
        }),
      });
      expect(createProf.status).toBe(200);

      // 3. POST /api/route/explain with profile + monotonic ZDR enforcement
      const explainRes = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "regulated-zdr" }),
      });
      expect(explainRes.status).toBe(200);
      const explainBody = (await explainRes.json()) as {
        selected: { accountId: string } | null;
      };
      expect(explainBody.selected?.accountId).toBe("anthropic-zdr");

      const downgradeExplain = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "regulated-zdr", requireZeroDataRetention: false }),
      });
      expect(downgradeExplain.status).toBe(400);

      const badProfileExplain = await fetch(`${gw.url}/api/route/explain`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ profile: "nonexistent-profile" }),
      });
      expect(badProfileExplain.status).toBe(400);

      // 4. X-Headrace-Profile on POST /v1/chat/completions AND POST /v1/messages
      const oaiRes = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "x-headrace-profile": "regulated-zdr",
        },
        body: JSON.stringify({
          model: "headrace/auto",
          messages: [{ role: "user", content: "Ping ZDR" }],
        }),
      });
      expect(oaiRes.status).toBe(200);
      expect(oaiRes.headers.get("x-headrace-profile")).toBe("regulated-zdr");
      const oaiBody = (await oaiRes.json()) as {
        headrace: { accountId: string; profileId: string };
      };
      expect(oaiBody.headrace.accountId).toBe("anthropic-zdr");
      expect(oaiBody.headrace.profileId).toBe("regulated-zdr");

      const anthRes = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-headrace-profile": "anthropic-only",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 64,
          messages: [{ role: "user", content: "Ping Anthropic profile" }],
        }),
      });
      expect(anthRes.status).toBe(200);
      expect(anthRes.headers.get("x-headrace-profile")).toBe("anthropic-only");
      const anthBody = (await anthRes.json()) as {
        headrace: { accountId: string; profileId: string };
      };
      expect(anthBody.headrace.accountId).toBe("anthropic-zdr");
      expect(anthBody.headrace.profileId).toBe("anthropic-only");

      const downgradeOai = await fetch(`${gw.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "x-headrace-profile": "regulated-zdr",
          "x-headrace-zero-retention": "false",
        },
        body: JSON.stringify({
          model: "headrace/auto",
          messages: [{ role: "user", content: "Try downgrade" }],
        }),
      });
      expect(downgradeOai.status).toBe(400);

      // 5. Gateway Scheduler API lifecycle (create -> dry-run -> delete)
      expect(gw.schedulerService.tickMs).toBe(0); // Disabled by default under VITEST!
      const schedCreate = await fetch(`${gw.url}/api/schedules`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          id: "nightly-alerts",
          kind: "alerts_evaluate",
          intervalMinutes: 60,
          enabled: true,
        }),
      });
      expect(schedCreate.status).toBe(201);

      const schedRun = await fetch(`${gw.url}/api/schedules/nightly-alerts/run`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dryRun: true }),
      });
      expect(schedRun.status).toBe(200);
      const schedRunBody = (await schedRun.json()) as { dryRun: boolean };
      expect(schedRunBody.dryRun).toBe(true);

      const schedDel = await fetch(`${gw.url}/api/schedules/nightly-alerts`, {
        method: "DELETE",
        headers: adminHeaders,
      });
      expect(schedDel.status).toBe(200);

      // 6. Hard invariants: 26-Tool MCP + v1.8.0 pure-DOM Cockpit
      expect(HEADRACE_MCP_TOOLS).toHaveLength(26);
      const html = renderDashboardHtml();
      expect(html).toContain(`v${HEADRACE_VERSION}`);
      expect(html).toContain("26-Tool MCP");
      expect(html).toContain('id="route-profiles-bar"');
      expect(html).toContain('id="qa-route-profile-select"');
      expect(html).toContain('id="sessions-filter-bar"');
      expect(html).toContain('id="usage-efficiency-section"');
      for (const forbidden of [
        "innerHTML",
        "outerHTML",
        "insertAdjacentHTML",
        "document.write",
        "eval(",
        "new Function",
        "localStorage",
        "sessionStorage",
        "document.cookie",
        "querySelector",
        "classList",
      ]) {
        expect(html).not.toContain(forbidden);
      }
    } finally {
      await gw.close();
    }
  });
});
