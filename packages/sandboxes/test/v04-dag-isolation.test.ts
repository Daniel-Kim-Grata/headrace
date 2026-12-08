import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  type AdapterExecutionResult,
  AdapterRegistry,
  type CompletionRequest,
  MockProviderAdapter,
  type ProviderAdapter,
} from "@headrace/adapters";
import {
  type AccountRecord,
  HeadraceStore,
  HiveMemoryStore,
  composeGoal,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeComposedPlan, startSandboxBrokerProxy } from "../src/index.js";

const NOW = Date.parse("2026-12-07T20:30:00.000Z");

class PromptRecordingAdapter implements ProviderAdapter {
  readonly name = "prompt-recorder";
  readonly calls: Array<{ accountId: string; model: string; prompt: string }> = [];

  constructor(private readonly responseFactory?: (model: string, prompt: string) => string) {}

  supports(): boolean {
    return true;
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
  ): Promise<AdapterExecutionResult> {
    const prompt = request.messages.map((m) => m.content).join("\n");
    this.calls.push({ accountId: account.id, model: request.model, prompt });
    const content = this.responseFactory
      ? this.responseFactory(request.model, prompt)
      : `Completed by ${account.id}/${request.model}`;
    return {
      ok: true,
      response: {
        id: `cmpl_${this.calls.length}`,
        model: request.model,
        content,
        finishReason: "stop",
        usage: { promptTokens: 250, completionTokens: 100, totalTokens: 350 },
      },
    };
  }
}

function unixSocketJsonRequest(
  socketPath: string,
  method: string,
  routePath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : "";
    const req = http.request(
      {
        socketPath,
        path: routePath,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >;
            resolve({ status: res.statusCode ?? 0, json: parsed });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("@headrace/sandboxes v0.4.0 ContextCompiler DAG integration, Adversarial Isolation & Broker Hive Proxy", () => {
  const scratchDirs: string[] = [];

  function makeTmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    scratchDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (scratchDirs.length > 0) {
      const dir = scratchDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("compiles token-budgeted DAG stage prompts and strictly isolates crossFamilyReviewOf stages from author blackboard rationale", async () => {
    const home = makeTmp("headrace-dag-iso-");
    const store = new HeadraceStore(home);
    const hive = new HiveMemoryStore(store);
    const workspaceId = "payments-service";

    // Pre-populate Hive with:
    // 1) Persuasive author rationale (`decision`) that could bias a reviewer into groupthink
    await hive.post(
      {
        workspaceId,
        kind: "decision",
        title: "Webhook locking shortcut",
        summary: "AUTHOR_RATIONALE_SKIP_ROW_LOCK_BECAUSE_LOW_QPS",
        verificationStatus: "verified", // Even verified decisions MUST be withheld from adversarial reviewers!
        provenance: { origin: "agent", modelFamily: "openai" },
      },
      NOW,
    );
    // 2) Unverified author claim (`fact`)
    await hive.post(
      {
        workspaceId,
        kind: "fact",
        title: "Stripe retry assumption",
        summary: "UNVERIFIED_AUTHOR_CLAIM_STRIPE_NEVER_RETRIES_CONCURRENTLY",
        verificationStatus: "unverified",
        provenance: { origin: "agent" },
      },
      NOW,
    );
    // 3) Objective verified architecture invariant (non-author family) -> ALLOWED in review
    const invariant = await hive.post(
      {
        workspaceId,
        scope: "memory",
        kind: "architecture_invariant",
        title: "Webhook idempotency database invariant",
        summary: "VERIFIED_INVARIANT_UNIQUE_EVENT_ID_CONSTRAINT_REQUIRED",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      NOW,
    );
    // 4) Objective verified QA Evidence Pack pointer from author stage -> ALLOWED because backed by SHA-256 evidencePackId
    const evidenceRef = await hive.post(
      {
        workspaceId,
        kind: "artifact_ref",
        title: "Held-out webhook replay evidence pack",
        summary: "VERIFIED_EVIDENCE_PACK_REPLAY_SUITE_GREEN",
        verificationStatus: "verified",
        provenance: {
          origin: "dag",
          modelFamily: "openai",
          evidencePackId: "ev_sha256_webhook_pack",
        },
      },
      NOW,
    );

    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Implement Stripe webhook idempotency handler", accounts, {
      nowMs: NOW,
      packId: "backend-cicd",
    });

    const recorder = new PromptRecordingAdapter((_model, prompt) => {
      if (prompt.includes("Stage (implement):")) {
        return `IMPLEMENT_STAGE_SECRET_RATIONALE_SHORTCUT_TAKEN\n${"x".repeat(500)}`;
      }
      if (prompt.includes("Stage (plan-spec):")) {
        // Return an oversized spec output to verify deterministic dependency compaction
        return `SPEC_HEAD_CONTRACT\n${"detail line\n".repeat(1200)}ERROR: preserve high-signal line\nSPEC_TAIL_END`;
      }
      return "STAGE_OK";
    });

    const report = await executeComposedPlan(plan, {
      store,
      hiveStore: hive,
      workspaceId,
      contextTokenBudget: 900,
      accounts,
      adapters: new AdapterRegistry([recorder]),
      nowMs: () => NOW,
    });

    expect(report.status).toBe("completed");
    expect(report.workspaceId).toBe(workspaceId);

    // Non-review stage `implement` received full shared Hive context (including decision & unverified fact) and compacted oversized `plan-spec` dependency
    const implementOutcome = report.outcomes.find((o) => o.nodeId === "implement");
    expect(implementOutcome?.compiledContext?.adversarialIsolationActive).toBe(false);
    expect(implementOutcome?.compiledContext?.compactedDependencies).toContain("plan-spec");
    const implementCall = recorder.calls.find((c) => c.prompt.includes("Stage (implement):"));
    expect(implementCall?.prompt).toContain("AUTHOR_RATIONALE_SKIP_ROW_LOCK_BECAUSE_LOW_QPS");
    expect(implementCall?.prompt).toContain(
      `full artifact stored at run:${report.runId}/plan-spec`,
    );

    // Adversarial cross-family review stage `adversarial-review` (`crossFamilyReviewOf: "implement"`):
    const reviewOutcome = report.outcomes.find((o) => o.nodeId === "adversarial-review");
    expect(reviewOutcome?.compiledContext?.adversarialIsolationActive).toBe(true);
    expect(reviewOutcome?.compiledContext?.excludedForIsolationCount).toBeGreaterThanOrEqual(3);

    const reviewCall = recorder.calls.find((c) => c.prompt.includes("Stage (adversarial-review):"));
    expect(reviewCall).toBeDefined();
    // Reviewers MUST NOT see author decisions, unverified claims, or `implement`'s blackboard post!
    expect(reviewCall?.prompt).not.toContain("AUTHOR_RATIONALE_SKIP_ROW_LOCK_BECAUSE_LOW_QPS");
    expect(reviewCall?.prompt).not.toContain(
      "UNVERIFIED_AUTHOR_CLAIM_STRIPE_NEVER_RETRIES_CONCURRENTLY",
    );
    expect(reviewCall?.prompt).not.toContain("IMPLEMENT_STAGE_SECRET_RATIONALE_SHORTCUT_TAKEN");
    // Reviewers DO see objective verified invariants and verified Evidence Pack pointers!
    expect(reviewCall?.prompt).toContain("VERIFIED_INVARIANT_UNIQUE_EVENT_ID_CONSTRAINT_REQUIRED");
    expect(reviewCall?.prompt).toContain("VERIFIED_EVIDENCE_PACK_REPLAY_SUITE_GREEN");
    expect(reviewOutcome?.compiledContext?.includedRecordIds).toEqual(
      expect.arrayContaining([invariant.record.id, evidenceRef.record.id]),
    );
  });

  it("captures failed_attempt + HandoffCapsule on stage verification failure and supports post-DAG consolidation", async () => {
    const home = makeTmp("headrace-dag-fail-");
    const store = new HeadraceStore(home);
    const hive = new HiveMemoryStore(store);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Run backtest experiment", accounts, {
      nowMs: NOW,
      packId: "research-quant-lab",
    });

    // 1. Fail verification on sandbox-backtest -> records failed_attempt + emits HandoffCapsule
    const failedReport = await executeComposedPlan(plan, {
      store,
      hiveStore: hive,
      workspaceId: "quant-ws",
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      verifyStage: async (node) => node.id !== "sandbox-backtest",
      nowMs: () => NOW,
    });

    expect(failedReport.status).toBe("failed");
    expect(failedReport.handoffCapsule).toBeDefined();
    expect(failedReport.handoffCapsule?.workspaceId).toBe("quant-ws");
    expect(failedReport.handoffCapsule?.fromTool).toBe("dag");

    const failuresOnBoard = hive.query({
      workspaceId: "quant-ws",
      kinds: ["failed_attempt"],
      nowMs: NOW,
    });
    expect(failuresOnBoard.length).toBeGreaterThanOrEqual(1);
    expect(failuresOnBoard[0]?.record.title).toContain("sandbox-backtest");

    // 2. Run to completion with consolidateOnComplete="local"
    const completedReport = await executeComposedPlan(plan, {
      store,
      hiveStore: hive,
      workspaceId: "quant-ws",
      consolidateOnComplete: "local",
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW + 5000,
    });
    expect(completedReport.status).toBe("completed");
    expect(completedReport.consolidation?.workspaceId).toBe("quant-ws");
  });

  it("enforces quarantine, trust-tier ceiling, account-ID scrubbing, and adversarial isolation on Unix-socket broker proxy /v1/hive/*", async () => {
    const home = makeTmp("headrace-broker-hive-");
    const hive = new HiveMemoryStore(home);
    const workspaceId = "broker-ws";

    // Seed a `private` record, a `public` author decision, and a `public` verified invariant
    await hive.post(
      {
        workspaceId,
        kind: "fact",
        title: "Private internal endpoint",
        summary: "PRIVATE_ONLY_SECRET_ENDPOINT",
        trustTier: "private",
        verificationStatus: "verified",
        provenance: { origin: "human", accountId: "codex-pro-2" },
      },
      NOW,
    );
    await hive.post(
      {
        workspaceId,
        kind: "decision",
        title: "Author shortcut rationale",
        summary: "PUBLIC_AUTHOR_SHORTCUT_RATIONALE",
        trustTier: "public",
        verificationStatus: "verified",
        provenance: { origin: "agent", accountId: "codex-pro-2", modelFamily: "openai" },
      },
      NOW,
    );
    await hive.post(
      {
        workspaceId,
        kind: "architecture_invariant",
        title: "Public invariant mentioning codex-pro-2",
        summary: "PUBLIC_VERIFIED_INVARIANT observed on Codex Pro #2 (Expiring Surplus)",
        trustTier: "public",
        verificationStatus: "verified",
        provenance: { origin: "human", accountId: "claude-max-1" },
      },
      NOW,
    );

    const shortDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-bh-"));
    scratchDirs.push(shortDir);
    const socketPath = path.join(shortDir, "b.sock");

    const broker = await startSandboxBrokerProxy({
      socketPath,
      headraceHome: home,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      trustTier: "public", // Sandbox is capped at `public`!
      hiveStore: hive,
      workspaceId,
      maxHiveRequests: 3,
      adversarialIsolation: {
        reviewedStageId: "implement",
        reviewedAuthorFamily: "openai",
      },
      nowMs: () => NOW,
    });

    try {
      // 1. Sandbox writes via /v1/hive/post -> forced quarantined + forced trustTier="public"
      const postRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/post",
        broker.sandboxToken,
        {
          kind: "fact",
          title: "Sandbox observation",
          summary: "Observed port 3000 ready with token sk-proj-1234567890abcdefghijklmnop",
          trustTier: "regulated", // Ignored! Forced to sandbox's `public` tier
          verificationStatus: "verified", // Ignored! Forced to `quarantined`
        },
      );
      expect(postRes.status).toBe(201);
      const created = postRes.json.record as {
        verificationStatus: string;
        trustTier: string;
        summary: string;
      };
      expect(created.verificationStatus).toBe("quarantined");
      expect(created.trustTier).toBe("public");
      expect(created.summary).not.toContain("sk-proj-");

      // 2. Sandbox queries via /v1/hive/query trying to escalate maxTrustTier="regulated"
      const queryRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { maxTrustTier: "regulated" },
      );
      expect(queryRes.status).toBe(200);
      const hits = queryRes.json.hits as Array<{
        record: { summary: string; provenance: Record<string, unknown> };
      }>;
      // Must ONLY receive PUBLIC_VERIFIED_INVARIANT (private excluded by tier clamp, quarantined excluded, decision excluded by adversarialIsolation!)
      expect(hits).toHaveLength(1);
      expect(hits[0]?.record.summary).toContain("PUBLIC_VERIFIED_INVARIANT");
      // Pooled account IDs and labels scrubbed from both text and provenance!
      expect(hits[0]?.record.title).not.toContain("codex-pro-2");
      expect(hits[0]?.record.summary).not.toContain("Codex Pro #2");
      expect(hits[0]?.record.provenance.accountId).toBeUndefined();

      // 3. Third request succeeds; fourth hits maxHiveRequests=3 budget cap (429)
      const third = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        {},
      );
      expect(third.status).toBe(200);

      const fourth = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        {},
      );
      expect(fourth.status).toBe(429);
    } finally {
      await broker.close();
    }
  });

  it("prevents sticky ZDR Hive records from leaking into non-ZDR DAG runs while allowing them in ZDR-enforced DAG runs, and scrubs case-insensitive account tags in brokerProxy", async () => {
    const home = makeTmp("headrace-zdr-dag-");
    const store = new HeadraceStore(home);
    const hive = new HiveMemoryStore(store);
    const workspaceId = "zdr-dag-ws";

    await hive.post(
      {
        workspaceId,
        kind: "interface_contract",
        title: "Enterprise ZDR pricing formula",
        summary: "STICKY_ZDR_SECRET_FORMULA_DO_NOT_LEAK_TO_NON_ZDR",
        tags: ["CODEX-PRO-2", "pricing"],
        trustTier: "private",
        requireZeroDataRetention: true,
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      NOW,
    );

    const baseAccounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    // Make Stage 1 eligible on a ZDR subscription while keeping non-ZDR accounts in the pool:
    const mixedPool: AccountRecord[] = baseAccounts.map((a) =>
      a.id === "codex-pro-2" ? { ...a, zeroDataRetention: true } : a,
    );

    const nonZdrPlan = composeGoal("Implement pricing endpoint", mixedPool, {
      nowMs: NOW,
      packId: "backend-cicd",
      requireZeroDataRetention: false,
    });
    const nonZdrRecorder = new PromptRecordingAdapter();
    const nonZdrReport = await executeComposedPlan(nonZdrPlan, {
      store,
      hiveStore: hive,
      workspaceId,
      accounts: mixedPool,
      adapters: new AdapterRegistry([nonZdrRecorder]),
      nowMs: () => NOW,
    });
    expect(nonZdrReport.status).toBe("completed");
    // Non-ZDR DAG MUST NOT ingest sticky ZDR records into any stage or launder them onto the blackboard without ZDR!
    for (const call of nonZdrRecorder.calls) {
      expect(call.prompt).not.toContain("STICKY_ZDR_SECRET_FORMULA_DO_NOT_LEAK_TO_NON_ZDR");
    }

    // Now run an explicit ZDR DAG (where all families have ZDR accounts): ZDR record IS injected and all blackboard captures preserve requireZeroDataRetention=true!
    const allZdrPool: AccountRecord[] = baseAccounts.map((a) => ({
      ...a,
      zeroDataRetention: true,
    }));
    const zdrPlan = composeGoal("Implement ZDR pricing endpoint", allZdrPool, {
      nowMs: NOW,
      packId: "backend-cicd",
      requireZeroDataRetention: true,
    });
    const zdrRecorder = new PromptRecordingAdapter();
    const zdrReport = await executeComposedPlan(zdrPlan, {
      store,
      hiveStore: hive,
      workspaceId: "zdr-strict-ws",
      accounts: allZdrPool,
      adapters: new AdapterRegistry([zdrRecorder]),
      nowMs: () => NOW + 1000,
    });
    expect(zdrReport.status).toBe("completed");
    const strictBoard = hive.loadWorkspace("zdr-strict-ws");
    expect(strictBoard.records.length).toBeGreaterThan(0);
    expect(strictBoard.records.every((r) => r.requireZeroDataRetention === true)).toBe(true);

    // Also verify case-insensitive tag + query oracle scrubbing on brokerProxy
    const shortDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-bz-"));
    scratchDirs.push(shortDir);
    const broker = await startSandboxBrokerProxy({
      socketPath: path.join(shortDir, "z.sock"),
      headraceHome: home,
      accounts: baseAccounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      trustTier: "private",
      requireZeroDataRetention: true,
      hiveStore: hive,
      workspaceId,
      nowMs: () => NOW + 2000,
    });
    try {
      const qPricingOnly = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { query: "pricing" },
      );
      expect(qPricingOnly.status).toBe(200);

      const qRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { query: "codex pricing" },
      );
      expect(qRes.status).toBe(200);
      const pricingOnlyHits = qPricingOnly.json.hits as Array<{
        score: number;
        matchedTerms: string[];
        record: { title: string; tags: string[] };
      }>;
      const hits = qRes.json.hits as Array<{
        score: number;
        matchedTerms: string[];
        record: { title: string; tags: string[] };
      }>;
      const pricingHitA = pricingOnlyHits.find(
        (h) => h.record.title === "Enterprise ZDR pricing formula",
      );
      const pricingHitB = hits.find((h) => h.record.title === "Enterprise ZDR pricing formula");
      expect(pricingHitB?.record.tags).toEqual(["pricing"]);
      expect(pricingHitB?.matchedTerms).toEqual(["pricing"]);
      // Pre-BM25 scrubbing guarantees `CODEX-PRO-2` contributes zero BM25 weight (`score` is bit-identical)!
      expect(pricingHitB?.score).toBe(pricingHitA?.score);

      // Pure sub-token account oracle query (`codex`) MUST NOT match `Enterprise ZDR pricing formula` via its scrubbed `CODEX-PRO-2` tag!
      const oracleRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { query: "codex" },
      );
      expect(oracleRes.status).toBe(200);
      const oracleHits = oracleRes.json.hits as Array<{ record: { title: string } }>;
      expect(oracleHits.some((h) => h.record.title === "Enterprise ZDR pricing formula")).toBe(
        false,
      );

      // Differential exact-ID check: `codex-pro-2` (real account) vs `codex-pro-99` (non-existent) yield identical hit counts & scores, and `/v1/hive/post` does NOT act as an echoed-redaction oracle!
      const exactRealRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { query: "codex-pro-2" },
      );
      const exactFakeRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/query",
        broker.sandboxToken,
        { query: "codex-pro-99" },
      );
      expect((exactRealRes.json.hits as unknown[]).length).toBe(
        (exactFakeRes.json.hits as unknown[]).length,
      );

      const postProbeRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/post",
        broker.sandboxToken,
        {
          kind: "fact",
          title: "Dictionary probe",
          summary: "Testing candidate codex-pro-2",
        },
      );
      expect(postProbeRes.status).toBe(201);
      expect((postProbeRes.json.record as { summary: string }).summary).toBe(
        "Testing candidate codex-pro-2",
      );
    } finally {
      await broker.close();
    }

    // Verify `trustTier: "regulated"` on `startSandboxBrokerProxy` automatically implies `requireZeroDataRetention: true`
    await hive.post(
      {
        workspaceId,
        kind: "domain_rule",
        title: "Regulated chart rule",
        summary: "REGULATED_SANDBOX_VISIBLE_RULE",
        trustTier: "regulated",
        verificationStatus: "verified",
        provenance: { origin: "human" },
      },
      NOW,
    );
    const regShortDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-br-"));
    scratchDirs.push(regShortDir);
    const regBroker = await startSandboxBrokerProxy({
      socketPath: path.join(regShortDir, "r.sock"),
      headraceHome: home,
      accounts: baseAccounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      trustTier: "regulated", // Omit explicit requireZeroDataRetention -> must default to true!
      hiveStore: hive,
      workspaceId,
      nowMs: () => NOW + 2000,
    });
    try {
      const healthRes = await unixSocketJsonRequest(
        regBroker.socketPath,
        "GET",
        "/health",
        regBroker.sandboxToken,
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.json.requireZeroDataRetention).toBe(true);
      const regQueryRes = await unixSocketJsonRequest(
        regBroker.socketPath,
        "POST",
        "/v1/hive/query",
        regBroker.sandboxToken,
        { query: "REGULATED_SANDBOX_VISIBLE_RULE" },
      );
      expect(regQueryRes.status).toBe(200);
      expect((regQueryRes.json.hits as unknown[]).length).toBe(1);
    } finally {
      await regBroker.close();
    }
  });
});
