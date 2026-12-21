import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry } from "@headrace/adapters";
import {
  type ComposedPlan,
  QuotaReservationBook,
  buildSandboxLaunchSpec,
  createDemoPool,
  routeTask,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureEvidenceAttestationKey,
  executeComposedPlan,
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

    // 4. Unsigned pack passes when requireSigned=false, FAILS when requireSigned=true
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
    } finally {
      reservations.release(hold.id);
      await broker.close();
    }
  });
});
