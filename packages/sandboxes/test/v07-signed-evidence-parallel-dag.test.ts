import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry } from "@headrace/adapters";
import {
  type ComposedPlan,
  HeadraceStore,
  HiveMemoryStore,
  QuotaReservationBook,
  buildSandboxLaunchSpec,
  createDemoPool,
  routeTask,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  approveAndResumeDagRun,
  ensureEvidenceAttestationKey,
  executeComposedPlan,
  resumeDagRun,
  startPersistedDagRun,
  startSandboxBrokerProxy,
  verifyEvidencePack,
  writeEvidencePack,
} from "../src/index.js";

const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.7.0 Ed25519 Signed QA Evidence Packs, Parallel DAG Waves & Broker Reservations", () => {
  it("signs QA Evidence Packs with Ed25519 and rejects tampered manifests, forged keys, or unsigned packs when requireSigned=true", () => {
    const home = makeTmp("headrace-v07-evidence-");
    const hostKey = ensureEvidenceAttestationKey(home);
    expect(hostKey.keyId).toMatch(/^[0-9a-f]{16}$/);

    const pack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 42,
      command: ["npm", "test"],
      stdout: "all tests passed",
      stderr: "",
      extraFiles: [{ relativePath: "report.txt", content: "ok-original" }],
    });
    expect(pack.manifest.attestation?.algorithm).toBe("ed25519");
    expect(pack.manifest.attestation?.keyId).toBe(hostKey.keyId);

    // 1. Trusted verification via headraceHome & explicit trustedPublicKeysPem passes
    const vHome = verifyEvidencePack(pack.packDir, { requireSigned: true, headraceHome: home });
    expect(vHome.valid).toBe(true);
    expect(vHome.signed).toBe(true);
    expect(vHome.signatureVerified).toBe(true);
    expect(vHome.trustedSigner).toBe(true);

    const vPub = verifyEvidencePack(pack.packDir, {
      requireSigned: true,
      trustedPublicKeysPem: [hostKey.publicKeyPem],
    });
    expect(vPub.valid).toBe(true);
    expect(vPub.trustedSigner).toBe(true);

    // 2. Rewriting an artifact AND updating its SHA-256 in manifest.json without the private key FAILS!
    const reportPath = path.join(pack.packDir, "report.txt");
    const forgedContent = Buffer.from("tampered-report", "utf8");
    fs.writeFileSync(reportPath, forgedContent);
    const rewrittenManifest = JSON.parse(fs.readFileSync(pack.manifestPath, "utf8")) as {
      artifacts: Array<{ relativePath: string; sizeBytes: number; sha256: string }>;
    };
    const reportEntry = rewrittenManifest.artifacts.find((a) => a.relativePath === "report.txt");
    if (!reportEntry) throw new Error("Missing report.txt entry");
    reportEntry.sizeBytes = forgedContent.byteLength;
    reportEntry.sha256 = createHash("sha256").update(forgedContent).digest("hex");
    fs.writeFileSync(pack.manifestPath, JSON.stringify(rewrittenManifest, null, 2));

    const vTampered = verifyEvidencePack(pack.packDir, {
      requireSigned: true,
      headraceHome: home,
    });
    expect(vTampered.valid).toBe(false);
    expect(vTampered.signatureVerified).toBe(false);
    expect(vTampered.errors.some((e) => /signature verification failed/i.test(e))).toBe(true);

    // 3. Forging a brand-new pack signed with an attacker's own Ed25519 key FAILS trusted verification!
    const attackerKeys = generateKeyPairSync("ed25519");
    const attackerPack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 10,
      command: ["echo", "forged"],
      stdout: "forged",
      stderr: "",
      signingKey: {
        privateKeyPem: attackerKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
    });
    const vAttacker = verifyEvidencePack(attackerPack.packDir, {
      requireSigned: true,
      headraceHome: home,
    });
    expect(vAttacker.valid).toBe(false);
    expect(vAttacker.trustedSigner).toBe(false);
    expect(vAttacker.errors.some((e) => /not in the trusted signer key set/i.test(e))).toBe(true);

    // 4. Unsigned pack passes when requireSigned=false with no trust allowlist,
    // FAILS when requireSigned=true AND FAILS when explicit trustedPublicKeysPem is supplied (anti-downgrade)
    const unsignedPack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 5,
      command: ["echo", "unsigned"],
      stdout: "ok",
      stderr: "",
      sign: false,
    });
    expect(verifyEvidencePack(unsignedPack.packDir).valid).toBe(true);
    const vUnsignedReq = verifyEvidencePack(unsignedPack.packDir, {
      requireSigned: true,
      headraceHome: home,
    });
    expect(vUnsignedReq.valid).toBe(false);
    expect(vUnsignedReq.errors.some((e) => /unsigned/i.test(e))).toBe(true);

    const vDowngrade = verifyEvidencePack(unsignedPack.packDir, {
      trustedPublicKeysPem: [hostKey.publicKeyPem],
    });
    expect(vDowngrade.valid).toBe(false);
    expect(vDowngrade.errors.some((e) => /unsigned/i.test(e))).toBe(true);

    // 5. Malformed artifacts: [null] + injected unauthenticated fields fail cleanly without crashing
    const cleanPack = writeEvidencePack({
      headraceHome: home,
      sandboxTier: "tier0_worktree",
      driver: "git_worktree",
      verdict: "passed",
      exitCode: 0,
      durationMs: 7,
      command: ["echo", "clean"],
      stdout: "clean",
      stderr: "",
    });
    const malformedDir = path.join(home, "artifacts", "malformed-null-art");
    fs.cpSync(cleanPack.packDir, malformedDir, { recursive: true });
    const malManPath = path.join(malformedDir, "manifest.json");
    const malMan = JSON.parse(fs.readFileSync(malManPath, "utf8")) as Record<string, unknown>;
    malMan.artifacts = [null];
    fs.writeFileSync(malManPath, JSON.stringify(malMan, null, 2));
    expect(verifyEvidencePack(malformedDir, { headraceHome: home }).valid).toBe(false);

    const extraDir = path.join(home, "artifacts", "extra-field-pack");
    fs.cpSync(cleanPack.packDir, extraDir, { recursive: true });
    const extraManPath = path.join(extraDir, "manifest.json");
    const extraMan = JSON.parse(fs.readFileSync(extraManPath, "utf8")) as Record<string, unknown>;
    extraMan.injectedNote = "forged-unauthenticated-metadata";
    fs.writeFileSync(extraManPath, JSON.stringify(extraMan, null, 2));
    const extraRes = verifyEvidencePack(extraDir, { headraceHome: home });
    expect(extraRes.valid).toBe(false);
    expect(extraRes.errors.join(" ")).toMatch(/unauthenticated/i);

    // 5b. Non-string, empty, missing, and preamble-padded attestation.publicKeyPem are ALL rejected
    const badPemVariants: unknown[] = [
      undefined,
      "",
      "   ",
      12345,
      { injected: "payload" },
      `UNAUTHENTICATED PREAMBLE\n${hostKey.publicKeyPem}TRAILING DATA\n`,
    ];
    for (let i = 0; i < badPemVariants.length; i += 1) {
      const badDir = path.join(home, "artifacts", `bad-pem-${i}`);
      fs.cpSync(cleanPack.packDir, badDir, { recursive: true });
      const mp = path.join(badDir, "manifest.json");
      const m = JSON.parse(fs.readFileSync(mp, "utf8")) as {
        attestation: Record<string, unknown>;
      };
      if (badPemVariants[i] === undefined) {
        Reflect.deleteProperty(m.attestation, "publicKeyPem");
      } else {
        m.attestation.publicKeyPem = badPemVariants[i];
      }
      fs.writeFileSync(mp, JSON.stringify(m, null, 2));
      const rHome = verifyEvidencePack(badDir, { requireSigned: true, headraceHome: home });
      expect(rHome.valid).toBe(false);
      const rPub = verifyEvidencePack(badDir, {
        requireSigned: true,
        trustedPublicKeysPem: [hostKey.publicKeyPem],
      });
      expect(rPub.valid).toBe(false);
    }

    // 6. Permissive 0644 evidence-signing.pem fails closed on POSIX
    if (process.platform !== "win32" && hostKey.privateKeyPath) {
      fs.chmodSync(hostKey.privateKeyPath, 0o644);
      expect(() => ensureEvidenceAttestationKey(home)).toThrow(/chmod 600/i);
      fs.chmodSync(hostKey.privateKeyPath, 0o600);
    }
  });

  it("fans out independent DAG wave stages concurrently while sharing QuotaReservationBook to avoid burst stacking", async () => {
    const pool = createDemoPool(NOW);
    const accA = structuredClone(pool[0]);
    const accB = structuredClone(pool[1]);
    if (!accA || !accB) throw new Error("Missing demo accounts");
    const model = "gpt-5.3-codex";
    for (const a of [accA, accB]) {
      a.models = [model];
      a.health = "healthy";
      a.cooldownUntil = undefined;
      a.billingKind = "subscription";
      a.maxConcurrency = 4;
      a.minPacingMs = 0;
      a.allowedTrustTiers = ["public", "private"];
    }
    // accA has only 0.09 burst remaining; first medium stage reserves 0.08 -> 0.01 <= 0.02 floor!
    accA.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.09,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.98,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 12 * 3_600_000).toISOString(),
        },
      ],
    };
    accB.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.8,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.3,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 144 * 3_600_000).toISOString(),
        },
      ],
    };

    const routingInitial = routeTask(
      [accA, accB],
      {
        promptSummary: "Parallel work",
        taskClass: "backend_implementation",
        preset: "drain_first",
      },
      { nowMs: NOW },
    );
    expect(routingInitial.selected?.accountId).toBe(accA.id);

    const sandbox = buildSandboxLaunchSpec("tier0_worktree");
    const plan: ComposedPlan = {
      planId: "plan_parallel_v07",
      createdAt: new Date(NOW).toISOString(),
      goal: "Parallel wave fan-out test",
      packId: "backend-cicd",
      packName: "Parallel Test",
      preset: "drain_first",
      trustTier: "private",
      inventory: {
        connectedAccounts: 2,
        dispatchableAccounts: 2,
        providers: ["openai", "anthropic"],
        modelFamilies: ["openai", "anthropic"],
        models: [model],
        hasCrossFamilyDiversity: true,
        hasMultimodalVision: false,
        hasMultimodalVideoAudio: false,
        advisories: [],
      },
      nodes: [
        {
          id: "wave1-a",
          title: "Parallel Stage A",
          description: "Independent work A",
          taskClass: "backend_implementation",
          weight: "medium",
          dependsOn: [],
          requiresHumanApproval: false,
          routing: structuredClone(routingInitial),
          sandbox,
        },
        {
          id: "wave1-b",
          title: "Parallel Stage B",
          description: "Independent work B",
          taskClass: "backend_implementation",
          weight: "medium",
          dependsOn: [],
          requiresHumanApproval: false,
          routing: structuredClone(routingInitial),
          sandbox,
        },
        {
          id: "wave2-join",
          title: "Join Stage",
          description: "Depends on both parallel stages",
          taskClass: "architecture_planning",
          weight: "light",
          dependsOn: ["wave1-a", "wave1-b"],
          requiresHumanApproval: false,
          routing: structuredClone(routingInitial),
          sandbox,
        },
      ],
      advisories: [],
    };

    let activeConcurrent = 0;
    let maxConcurrentSeen = 0;
    let releaseBarrier!: () => void;
    const bothInFlight = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const reservations = new QuotaReservationBook();
    let maxAccAResSeen = 0;

    const report = await executeComposedPlan(plan, {
      accounts: [accA, accB],
      quotaReservations: reservations,
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "parallel-dag-mock",
          supports: () => true,
          complete: async (account, req) => {
            maxAccAResSeen = Math.max(maxAccAResSeen, reservations.activeCount(accA.id, NOW));
            const isWave1 = req.messages[0]?.content.includes("Parallel Stage");
            if (isWave1) {
              activeConcurrent += 1;
              maxConcurrentSeen = Math.max(maxConcurrentSeen, activeConcurrent);
              if (activeConcurrent === 2) {
                releaseBarrier();
              } else {
                await Promise.race([
                  bothInFlight,
                  new Promise((_, rej) =>
                    setTimeout(() => rej(new Error("Expected wave1 stages to overlap")), 2000),
                  ),
                ]);
              }
              activeConcurrent -= 1;
            }
            return {
              ok: true,
              response: {
                id: `cmpl_${account.id}`,
                model: req.model,
                content: `done:${account.id}`,
                finishReason: "stop",
                usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
              },
            };
          },
        },
      ]),
    });

    expect(report.status).toBe("completed");
    expect(maxConcurrentSeen).toBe(2);
    expect(maxAccAResSeen).toBe(1);
    expect(reservations.activeCount(undefined, NOW)).toBe(0);

    const w1Accounts = report.outcomes
      .filter((o) => o.nodeId === "wave1-a" || o.nodeId === "wave1-b")
      .map((o) => o.accountId)
      .sort();
    expect(w1Accounts).toEqual([accA.id, accB.id].sort());

    // Invalid maxParallelStages throws immediately
    await expect(
      executeComposedPlan(plan, {
        accounts: [accA, accB],
        adapters: new AdapterRegistry([]),
        maxParallelStages: 0,
      }),
    ).rejects.toThrow(/maxParallelStages/);
  });

  it("wires shared QuotaReservationBook into startSandboxBrokerProxy so sandbox requests avoid burst-exhausted accounts", async () => {
    const udsDir = fs.mkdtempSync(path.join("/tmp", "hr-v07-uds-"));
    tempDirs.push(udsDir);
    const pool = createDemoPool(NOW);
    const accA = structuredClone(pool[0]);
    const accB = structuredClone(pool[1]);
    if (!accA || !accB) throw new Error("Missing demo accounts");
    const model = "gpt-5.3-codex";
    for (const a of [accA, accB]) {
      a.models = [model];
      a.health = "healthy";
      a.cooldownUntil = undefined;
      a.billingKind = "subscription";
      a.maxConcurrency = 4;
      a.minPacingMs = 0;
      a.allowedTrustTiers = ["public", "private"];
    }
    accA.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.09,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.98,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 12 * 3_600_000).toISOString(),
        },
      ],
    };
    accB.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.3,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 144 * 3_600_000).toISOString(),
        },
      ],
    };

    const unreservedRoute = routeTask(
      [accA, accB],
      {
        promptSummary: "sandbox check",
        taskClass: "backend_implementation",
        preferredModel: model,
        preset: "drain_first",
      },
      { nowMs: NOW },
    );
    expect(unreservedRoute.selected?.accountId).toBe(accA.id);

    const reservations = new QuotaReservationBook();
    const hold = reservations.reserveForTaskWeight(accA.id, "medium", 60_000, NOW);
    const seenAccounts: string[] = [];

    const broker = await startSandboxBrokerProxy({
      socketPath: path.join(udsDir, "b.sock"),
      accounts: [accA, accB],
      quotaReservations: reservations,
      preset: "drain_first",
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "uds-res-mock",
          supports: () => true,
          complete: async (account, req) => {
            seenAccounts.push(account.id);
            expect(reservations.activeCount(account.id, NOW)).toBe(1);
            return {
              ok: true,
              response: {
                id: "cmpl_uds_res",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });

    try {
      const payload = JSON.stringify({
        model,
        messages: [{ role: "user", content: "from sandbox" }],
      });
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            socketPath: broker.socketPath,
            path: "/v1/chat/completions",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
              authorization: `Bearer ${broker.sandboxToken}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(payload);
      });
      expect(status).toBe(200);
      expect(seenAccounts).toEqual([accB.id]);
      expect(reservations.activeCount(accB.id, NOW)).toBe(0);

      // Broker releases reservation when adapter throws
      const failBroker = await startSandboxBrokerProxy({
        socketPath: path.join(udsDir, "b-fail.sock"),
        accounts: [accB],
        quotaReservations: reservations,
        nowMs: () => NOW,
        adapters: new AdapterRegistry([
          {
            name: "uds-throw-mock",
            supports: () => true,
            complete: async () => {
              throw new Error("boom-adapter");
            },
          },
        ]),
      });
      try {
        const errStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              socketPath: failBroker.socketPath,
              path: "/v1/chat/completions",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
                authorization: `Bearer ${failBroker.sandboxToken}`,
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", reject);
          req.end(payload);
        });
        expect(errStatus).toBeGreaterThanOrEqual(500);
        expect(reservations.activeCount(accB.id, NOW)).toBe(0);
      } finally {
        await failBroker.close();
      }
    } finally {
      reservations.release(hold.id);
      await broker.close();
    }
  });

  it("settles siblings cleanly when a parallel worker throws, waits on slot contention, serializes observations, resumes partial wave failures, and handles AbortSignal", async () => {
    const home = makeTmp("headrace-v07-dag-hard-");
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(home);
    const pool = createDemoPool(NOW);
    const acc = structuredClone(pool[0]);
    if (!acc) throw new Error("Missing demo account");
    const model = "gpt-5.3-codex";
    acc.models = [model];
    acc.health = "healthy";
    acc.cooldownUntil = undefined;
    acc.billingKind = "subscription";
    acc.maxConcurrency = 1; // Tight concurrency cap to prove parallel wave slot-wait!
    acc.minPacingMs = 0;
    acc.allowedTrustTiers = ["public", "private"];
    acc.quota = {
      capturedAt: new Date(NOW).toISOString(),
      source: "cli_rpc",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.9,
          windowDurationMs: 5 * 3_600_000,
          resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(),
        },
        {
          kind: "weekly",
          remainingFraction: 0.95,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW + 12 * 3_600_000).toISOString(),
        },
      ],
    };

    const routing = routeTask(
      [acc],
      { promptSummary: "Work", taskClass: "backend_implementation", preset: "drain_first" },
      { nowMs: NOW },
    );
    const sandbox = buildSandboxLaunchSpec("tier0_worktree");
    const makeWavePlan = (planId: string, nodeIds: string[]): ComposedPlan => ({
      planId,
      createdAt: new Date(NOW).toISOString(),
      goal: "Parallel resilience test",
      packId: "backend-cicd",
      packName: "Resilience",
      preset: "drain_first",
      trustTier: "private",
      inventory: {
        connectedAccounts: 1,
        dispatchableAccounts: 1,
        providers: ["openai"],
        modelFamilies: ["openai"],
        models: [model],
        hasCrossFamilyDiversity: false,
        hasMultimodalVision: false,
        hasMultimodalVideoAudio: false,
        advisories: [],
      },
      nodes: nodeIds.map((id) => ({
        id,
        title: `Stage ${id}`,
        description: `Work ${id}`,
        taskClass: "backend_implementation",
        weight: "medium",
        dependsOn: [],
        requiresHumanApproval: false,
        routing: structuredClone(routing),
        sandbox,
      })),
      advisories: [],
    });

    // 1. Concurrency saturation (maxParallelStages=2 on maxConcurrency=1 account) waits cleanly + serializes observations + asserts consolidation light quota reservation
    await hiveStore.post(
      {
        workspaceId: "ws-sat",
        scope: "blackboard",
        kind: "fact",
        title: "Existing fact for spillover consolidation",
        summary:
          "Seeded blackboard fact so post-DAG spillover consolidation invokes the LLM completer.",
        provenance: { origin: "human" },
      },
      NOW - 10_000,
    );
    const reservations1 = new QuotaReservationBook();
    let consolidationObservedReservation = 0;
    const planSat = makeWavePlan("plan_sat", ["s1", "s2"]);
    const satReport = await executeComposedPlan(planSat, {
      accounts: [acc],
      store,
      hiveStore,
      workspaceId: "ws-sat",
      quotaReservations: reservations1,
      maxParallelStages: 2,
      consolidateOnComplete: "auto",
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "sat-mock",
          supports: () => true,
          complete: async (account, req) => {
            const fullText = req.messages.map((m) => m.content).join("\n");
            if (fullText.includes("Existing fact for spillover consolidation")) {
              consolidationObservedReservation = reservations1.activeCount(account.id, NOW);
              return {
                ok: true,
                response: {
                  id: "cmpl_cons",
                  model: req.model,
                  content: JSON.stringify({ memories: [] }),
                  finishReason: "stop",
                  usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
                },
              };
            }
            await new Promise((r) => setTimeout(r, 15));
            return {
              ok: true,
              response: {
                id: `cmpl_${Date.now()}`,
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              },
            };
          },
        },
      ]),
    });
    expect(satReport.status).toBe("completed");
    expect(satReport.outcomes).toHaveLength(2);
    expect(consolidationObservedReservation).toBe(1);
    expect(reservations1.activeCount(undefined, NOW)).toBe(0);
    expect(acc.activeTasks).toBe(0);
    const savedObs = store.loadObservations().find((o) => o.modelId === model);
    expect(savedObs?.trials).toBe(2);

    // 1b. Reservation-induced burst_exhausted slot-wait on single maxConcurrency=2 account with tight burst_5h=0.09
    acc.maxConcurrency = 2;
    const origBurst = acc.quota.windows[0]?.remainingFraction ?? 0.9;
    if (acc.quota.windows[0]) acc.quota.windows[0].remainingFraction = 0.09;
    const burstWaitRes = new QuotaReservationBook();
    const burstPlan = makeWavePlan("plan_burst_wait", ["b1", "b2"]);
    const burstReport = await executeComposedPlan(burstPlan, {
      accounts: [acc],
      quotaReservations: burstWaitRes,
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "burst-wait-mock",
          supports: () => true,
          complete: async (_account, req) => {
            await new Promise((r) => setTimeout(r, 15));
            return {
              ok: true,
              response: {
                id: "cmpl_bw",
                model: req.model,
                content: "ok-burst-wait",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    expect(burstReport.status).toBe("completed");
    expect(burstReport.outcomes).toHaveLength(2);
    expect(burstWaitRes.activeCount(undefined, NOW)).toBe(0);
    if (acc.quota.windows[0]) acc.quota.windows[0].remainingFraction = origBurst;

    // 1c. Parked slot-waiter woken by sibling failure does NOT dispatch post-abort or emit bogus unassigned/Hive failure
    acc.maxConcurrency = 1;
    const parkedDispatched: string[] = [];
    const parkedPlan = makeWavePlan("plan_parked_abort", ["p1", "p2"]);
    const parkedReport = await executeComposedPlan(parkedPlan, {
      accounts: [acc],
      hiveStore,
      workspaceId: "ws-parked-abort",
      maxParallelStages: 2,
      nowMs: () => NOW,
      verifyStage: async (node) => node.id !== "p1",
      adapters: new AdapterRegistry([
        {
          name: "parked-abort-mock",
          supports: () => true,
          complete: async (_account, req) => {
            const txt = req.messages[0]?.content ?? "";
            if (txt.includes("Stage p1")) parkedDispatched.push("p1");
            if (txt.includes("Stage p2")) parkedDispatched.push("p2");
            await new Promise((r) => setTimeout(r, 20));
            return {
              ok: true,
              response: {
                id: "cmpl_pa",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    expect(parkedReport.status).toBe("failed");
    expect(parkedDispatched).toEqual(["p1"]);
    expect(parkedReport.outcomes.some((o) => o.nodeId === "p2" && o.status === "unassigned")).toBe(
      false,
    );
    const parkedHive = hiveStore.loadWorkspace("ws-parked-abort").records;
    expect(parkedHive.some((r) => r.title.includes("'p2'"))).toBe(false);

    // 1d. Pre-wave human approval gate pauses before launching parallel siblings, then approveAndResumeDagRun completes with maxParallelStages=2
    acc.maxConcurrency = 2;
    const approvalPlan = makeWavePlan("plan_par_approval", ["a1", "a2"]);
    if (approvalPlan.nodes[1]) approvalPlan.nodes[1].requiresHumanApproval = true;
    const approvalDispatched: string[] = [];
    const pausedApproval = await startPersistedDagRun(store, approvalPlan, {
      accounts: [acc],
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "approval-mock",
          supports: () => true,
          complete: async (_account, req) => {
            approvalDispatched.push(req.messages[0]?.content ?? "");
            return {
              ok: true,
              response: {
                id: "cmpl_app",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    expect(pausedApproval.status).toBe("paused_for_approval");
    expect(approvalDispatched).toHaveLength(0);
    const digest = pausedApproval.outcomes.find((o) => o.nodeId === "a2")?.approvalDigest;
    expect(digest).toBeTruthy();
    const approvedReport = await approveAndResumeDagRun(store, pausedApproval.runId, digest ?? "", {
      accounts: [acc],
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "approval-resume-mock",
          supports: () => true,
          complete: async (_account, req) => ({
            ok: true,
            response: {
              id: "cmpl_app2",
              model: req.model,
              content: "approved-ok",
              finishReason: "stop",
              usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
            },
          }),
        },
      ]),
    });
    expect(approvedReport.status).toBe("completed");
    expect(approvedReport.outcomes.filter((o) => o.status === "completed")).toHaveLength(2);

    // 2. Worker throws in verifyStage while sibling is in flight -> waits for sibling settle, does NOT dispatch s3, persists status="failed"
    acc.maxConcurrency = 4;
    let siblingSettledBeforeReject = false;
    let stage3Dispatched = false;
    const reservations2 = new QuotaReservationBook();
    const planThrow = makeWavePlan("plan_throw", ["s1", "s2", "s3"]);
    const throwRunPromise = startPersistedDagRun(store, planThrow, {
      accounts: [acc],
      quotaReservations: reservations2,
      maxParallelStages: 2,
      nowMs: () => NOW,
      verifyStage: async (node) => {
        if (node.id === "s1") {
          throw new Error("fatal-verify-crash");
        }
        return true;
      },
      adapters: new AdapterRegistry([
        {
          name: "throw-mock",
          supports: () => true,
          complete: async (_account, req) => {
            const txt = req.messages[0]?.content ?? "";
            if (txt.includes("Stage s3")) {
              stage3Dispatched = true;
            }
            if (txt.includes("Stage s2")) {
              await new Promise((r) => setTimeout(r, 60));
              siblingSettledBeforeReject = true;
            }
            return {
              ok: true,
              response: {
                id: "cmpl_t",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    await expect(throwRunPromise).rejects.toThrow(/fatal-verify-crash/);
    expect(siblingSettledBeforeReject).toBe(true);
    expect(stage3Dispatched).toBe(false);
    expect(acc.activeTasks).toBe(0);
    expect(reservations2.activeCount(undefined, NOW)).toBe(0);
    const crashedRun = store.listDagRuns(10).find((r) => r.plan.planId === "plan_throw");
    expect(crashedRun?.status).toBe("failed");

    // 3. Partial wave failure (s1 passes, s2 fails) -> resumeDagRun skips s1 and completes s2
    let s1Calls = 0;
    let failS2Once = true;
    const planPartial = makeWavePlan("plan_partial", ["s1", "s2"]);
    const partialRun = await startPersistedDagRun(store, planPartial, {
      accounts: [acc],
      maxParallelStages: 2,
      nowMs: () => NOW,
      verifyStage: async (node) => {
        if (node.id === "s2" && failS2Once) {
          failS2Once = false;
          return false;
        }
        return true;
      },
      adapters: new AdapterRegistry([
        {
          name: "partial-mock",
          supports: () => true,
          complete: async (_account, req) => {
            if ((req.messages[0]?.content ?? "").includes("Stage s1")) s1Calls += 1;
            return {
              ok: true,
              response: {
                id: "cmpl_p",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    expect(partialRun.status).toBe("failed");
    expect(s1Calls).toBe(1);

    const resumed = await resumeDagRun(store, partialRun.runId, {
      accounts: [acc],
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "partial-resume-mock",
          supports: () => true,
          complete: async (_account, req) => {
            if ((req.messages[0]?.content ?? "").includes("Stage s1")) s1Calls += 1;
            return {
              ok: true,
              response: {
                id: "cmpl_p2",
                model: req.model,
                content: "ok-resumed",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    expect(resumed.status).toBe("completed");
    expect(s1Calls).toBe(1);

    // 4. AbortSignal mid-parallel-wave (including a stage parked in waitForSlotRelease) releases all reservations & activeTasks cleanly
    acc.maxConcurrency = 1;
    const abortCtrl = new AbortController();
    const reservations3 = new QuotaReservationBook();
    const abortPlan = makeWavePlan("plan_abort", ["s1", "s2"]);
    const abortReport = await executeComposedPlan(abortPlan, {
      accounts: [acc],
      quotaReservations: reservations3,
      maxParallelStages: 2,
      signal: abortCtrl.signal,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "abort-mock",
          supports: () => true,
          complete: async (_account, req, sig) => {
            setTimeout(() => abortCtrl.abort(), 15);
            return await new Promise((resolve) => {
              sig?.addEventListener(
                "abort",
                () =>
                  resolve({
                    ok: false,
                    error: {
                      accountId: acc.id,
                      provider: acc.provider,
                      modelId: req.model,
                      aborted: true,
                      message: "Aborted",
                    },
                  }),
                { once: true },
              );
            });
          },
        },
      ]),
    });
    expect(abortReport.status).toBe("failed");
    expect(acc.activeTasks).toBe(0);
    expect(reservations3.activeCount(undefined, NOW)).toBe(0);

    // 5. Pacing-queued sibling (minPacingMs > 0) cancels immediately on wave abort without post-abort dispatch or Hive pollution
    acc.maxConcurrency = 2;
    acc.minPacingMs = 300;
    const pacingDispatched: string[] = [];
    const pacingRes = new QuotaReservationBook();
    const pacingPlan = makeWavePlan("plan_pacing_abort", ["m1", "m2"]);
    const pacingStart = Date.now();
    const pacingReport = await executeComposedPlan(pacingPlan, {
      accounts: [acc],
      hiveStore,
      workspaceId: "ws-pacing-abort",
      quotaReservations: pacingRes,
      maxParallelStages: 2,
      nowMs: () => NOW,
      verifyStage: async (node) => node.id !== "m1",
      adapters: new AdapterRegistry([
        {
          name: "pacing-abort-mock",
          supports: () => true,
          complete: async (_account, req) => {
            const txt = req.messages[0]?.content ?? "";
            if (txt.includes("Stage m1")) pacingDispatched.push("m1");
            if (txt.includes("Stage m2")) pacingDispatched.push("m2");
            return {
              ok: true,
              response: {
                id: "cmpl_pm",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
              },
            };
          },
        },
      ]),
    });
    const pacingElapsed = Date.now() - pacingStart;
    acc.minPacingMs = 0;
    expect(pacingReport.status).toBe("failed");
    expect(pacingDispatched).toEqual(["m1"]);
    expect(pacingElapsed).toBeLessThan(260);
    expect(pacingReport.outcomes.some((o) => o.nodeId === "m2")).toBe(false);
    expect(pacingRes.activeCount(undefined, NOW)).toBe(0);
    expect(acc.activeTasks).toBe(0);
    expect(
      hiveStore.loadWorkspace("ws-pacing-abort").records.some((r) => r.title.includes("'m2'")),
    ).toBe(false);

    // 6. Large heterogeneous wave (>24 fast sibling completions) does not falsely evict a parked slot-waiter
    const accSpecial = structuredClone(acc);
    accSpecial.id = "special-video-1";
    accSpecial.provider = "google";
    accSpecial.maxConcurrency = 1;
    accSpecial.models = ["gemini-2.5-pro"];
    const accFast = structuredClone(acc);
    accFast.id = "fast-worker-1";
    accFast.maxConcurrency = 2;
    accFast.models = ["gpt-5-mini"];
    const routeSpec = routeTask(
      [accSpecial, accFast],
      {
        promptSummary: "Deep reasoning",
        taskClass: "architecture_planning",
        requiredCapabilities: ["extended_thinking"],
      },
      { nowMs: NOW },
    );
    const routeFast = routeTask(
      [accSpecial, accFast],
      {
        promptSummary: "Fast",
        taskClass: "fast_indexing_grep",
        preferredModel: "gpt-5-mini",
      },
      { nowMs: NOW },
    );
    const heteroNodes = [
      {
        id: "spec-1",
        title: "Special 1",
        description: "Slow special stage 1",
        taskClass: "architecture_planning" as const,
        weight: "light" as const,
        requiredCapabilities: ["extended_thinking" as const],
        dependsOn: [],
        requiresHumanApproval: false,
        routing: structuredClone(routeSpec),
        sandbox,
      },
      {
        id: "spec-2",
        title: "Special 2",
        description: "Waiting special stage 2",
        taskClass: "architecture_planning" as const,
        weight: "light" as const,
        requiredCapabilities: ["extended_thinking" as const],
        dependsOn: [],
        requiresHumanApproval: false,
        routing: structuredClone(routeSpec),
        sandbox,
      },
      ...Array.from({ length: 26 }, (_, idx) => ({
        id: `fast-${idx + 1}`,
        title: `Fast ${idx + 1}`,
        description: `Fast stage ${idx + 1}`,
        taskClass: "fast_indexing_grep" as const,
        weight: "light" as const,
        dependsOn: [],
        requiresHumanApproval: false,
        routing: structuredClone(routeFast),
        sandbox,
      })),
    ];
    let releaseSpec1!: () => void;
    const spec1Done = new Promise<void>((r) => {
      releaseSpec1 = r;
    });
    let fastCompleted = 0;
    const heteroPlan: ComposedPlan = {
      ...makeWavePlan("plan_hetero_28", []),
      nodes: heteroNodes,
    };
    const heteroReport = await executeComposedPlan(heteroPlan, {
      accounts: [accSpecial, accFast],
      maxParallelStages: 3,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "hetero-mock",
          supports: () => true,
          complete: async (account, req) => {
            const txt = req.messages[0]?.content ?? "";
            if (txt.includes("Special 1")) {
              await spec1Done;
            } else if (account.id === accFast.id) {
              fastCompleted += 1;
              if (fastCompleted >= 26) releaseSpec1();
            }
            return {
              ok: true,
              response: {
                id: "cmpl_h",
                model: req.model,
                content: "ok",
                finishReason: "stop",
                usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
              },
            };
          },
        },
      ]),
    });
    expect(heteroReport.status).toBe("completed");
    expect(heteroReport.outcomes.filter((o) => o.status === "completed")).toHaveLength(28);
    expect(heteroReport.outcomes.find((o) => o.nodeId === "spec-2")?.accountId).toBe(accSpecial.id);
  });

  it("preserves attempt-1 failure summary when a retrying sibling is aborted in pacer wait by waveAborted", async () => {
    const basePool = createDemoPool(NOW);
    const seedA = basePool[0];
    const seedB = basePool[2];
    if (!seedA || !seedB) throw new Error("expected demo pool seeds");
    const accA = {
      ...seedA,
      id: "retry-a",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      minPacingMs: 0,
    };
    const accB = {
      ...seedB,
      id: "retry-b",
      models: ["gpt-5.3-codex"],
      maxConcurrency: 2,
      minPacingMs: 400,
    };
    const rA = routeTask(
      [accA],
      { promptSummary: "A", taskClass: "backend_implementation" },
      { nowMs: NOW },
    );
    const rB = routeTask(
      [accB],
      { promptSummary: "B", taskClass: "backend_implementation" },
      { nowMs: NOW },
    );
    const sandbox = buildSandboxLaunchSpec("tier0_worktree");
    const plan: ComposedPlan = {
      planId: "plan_preserve_attempt1_err",
      createdAt: new Date(NOW).toISOString(),
      goal: "Preserve attempt-1 failure summary on sibling wave abort",
      packId: "backend-cicd",
      packName: "Backend CI/CD",
      preset: "balanced",
      trustTier: "private",
      requireZeroDataRetention: false,
      inventory: {
        providers: ["openai"],
        families: ["openai"],
        models: ["gpt-5.3-codex"],
        dispatchableAccounts: 2,
        hasCrossFamilyDiversity: false,
        hasVision: true,
        hasVideoAudio: false,
      },
      advisories: [],
      nodes: [
        {
          id: "retry-node",
          title: "Retry Node",
          description: "Fails attempt 1 then queues for paced retry",
          taskClass: "backend_implementation",
          weight: "light",
          dependsOn: [],
          requiresHumanApproval: false,
          routing: rA,
          sandbox,
        },
        {
          id: "fatal-node",
          title: "Fatal Node",
          description: "Triggers wave abort while retry-node is waiting in pacer",
          taskClass: "backend_implementation",
          weight: "light",
          dependsOn: [],
          requiresHumanApproval: false,
          routing: rB,
          sandbox,
        },
      ],
    };

    const report = await executeComposedPlan(plan, {
      accounts: [accA, accB],
      maxParallelStages: 2,
      nowMs: () => NOW,
      adapters: new AdapterRegistry([
        {
          name: "preserve-err-mock",
          supports: () => true,
          complete: async (account, req) => {
            const txt = req.messages[0]?.content ?? "";
            if (txt.includes("Retry Node")) {
              return {
                ok: false,
                error: {
                  accountId: account.id,
                  provider: account.provider,
                  httpStatus: 503,
                  message: "attempt-1 upstream 503 overloaded sentinel",
                },
              };
            }
            // Wait briefly so retry-node finishes attempt 1 and enters accB's 400ms pacer queue
            await new Promise((r) => setTimeout(r, 60));
            return {
              ok: false,
              error: {
                accountId: account.id,
                provider: account.provider,
                httpStatus: 400,
                message: "fatal invalid request",
              },
            };
          },
        },
      ]),
    });

    expect(report.status).toBe("failed");
    const retryOutcome = report.outcomes.find((o) => o.nodeId === "retry-node");
    expect(retryOutcome?.status).toBe("failed");
    expect(retryOutcome?.attempts).toBe(1);
    expect(retryOutcome?.error).toContain("provider_outage");
    expect(retryOutcome?.error).not.toContain("Aborted while waiting for pacing slot");
  });
});
