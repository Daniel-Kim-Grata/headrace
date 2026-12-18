import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import {
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  composeGoal,
  createDemoPool,
} from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { buildContainerArgs, executeComposedPlan, startSandboxBrokerProxy } from "../src/index.js";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

function unixSocketJsonRequest(
  socketPath: string,
  method: string,
  reqPath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const serialized = body !== undefined ? JSON.stringify(body) : "";
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(serialized),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    if (serialized) req.write(serialized);
    req.end();
  });
}

describe("@headrace/sandboxes v0.5.0 broker coordination, container socket mount, and DAG coordination", () => {
  it("mounts only the validated UDS socket in Tier 1 container args while keeping --network=none", async () => {
    const home = makeTempDir("hr-c-");
    const checkout = makeTempDir("hr-w-");
    const outsideDir = makeTempDir("hr-out-");
    const pool = createDemoPool(NOW);
    const broker = await startSandboxBrokerProxy({
      headraceHome: home,
      socketPath: path.join(home, "run", "b.sock"),
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
    });
    const outsideBroker = await startSandboxBrokerProxy({
      headraceHome: home,
      socketPath: path.join(outsideDir, "x.sock"),
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
    });

    try {
      const args = buildContainerArgs({
        image: "node:22-alpine",
        checkoutDir: checkout,
        headraceHome: home,
        brokerProxy: { socketPath: broker.socketPath, sandboxToken: broker.sandboxToken },
        command: ["node", "-v"],
      });
      expect(args).toContain("--network=none");
      expect(args).toContain("--read-only");
      expect(args).toContain("HEADRACE_BROKER_SOCKET=/run/headrace/broker.sock");
      // Secret bearer token must be inherited via key-only `-e HEADRACE_BROKER_TOKEN`, never raw in argv
      expect(args).toContain("HEADRACE_BROKER_TOKEN");
      expect(args.some((a) => a.includes(broker.sandboxToken))).toBe(false);
      expect(args.some((a) => a.endsWith(":/run/headrace/broker.sock:rw"))).toBe(true);

      // Socket outside $HEADRACE_HOME/run must be rejected (blocks /var/run/docker.sock, $SSH_AUTH_SOCK)
      expect(() =>
        buildContainerArgs({
          image: "node:22-alpine",
          checkoutDir: checkout,
          headraceHome: home,
          brokerProxy: {
            socketPath: outsideBroker.socketPath,
            sandboxToken: outsideBroker.sandboxToken,
          },
          command: ["node", "-v"],
        }),
      ).toThrow(/outside Headrace run directory/);

      // Regular non-socket file must be rejected
      const fakeFile = path.join(home, "run", "not-a-socket");
      fs.writeFileSync(fakeFile, "x", "utf8");
      expect(() =>
        buildContainerArgs({
          image: "node:22-alpine",
          checkoutDir: checkout,
          headraceHome: home,
          brokerProxy: { socketPath: fakeFile, sandboxToken: "tok" },
          command: ["node", "-v"],
        }),
      ).toThrow(/Unix domain socket/);
    } finally {
      await outsideBroker.close();
      await broker.close();
    }
  });

  it("enforces trust clamping, ownership, quarantine, account scrubbing, and adversarial isolation on broker coordination routes", async () => {
    const home = makeTempDir("hr-b-");
    const store = new HeadraceStore(home);
    const coord = new HiveCoordinationStore(store);
    const pool = createDemoPool(NOW);
    const ws = "broker-coord-ws";

    // Host agent claims a lease mentioning a pooled account ID to test conflict scrubbing
    const hostLease = await coord.claimLease(
      {
        workspaceId: ws,
        agentId: "host-codex-pro-2",
        scopePaths: ["packages/core/src/router.ts"],
        intent: "Updating router on Codex Pro #2 (Expiring Surplus)",
      },
      NOW,
    );
    await coord.emitSignal(
      {
        workspaceId: ws,
        kind: "contract_ready",
        fromAgentId: "host-claude",
        summary: "API contract frozen",
        trustTier: "private",
      },
      NOW + 100,
    );

    const broker = await startSandboxBrokerProxy({
      headraceHome: home,
      socketPath: path.join(home, "coord.sock"),
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      coordinationStore: coord,
      workspaceId: ws,
      sandboxAgentId: "sandbox-worker-1",
      trustTier: "private",
      nowMs: () => NOW + 500,
    });

    try {
      // Conflicting claim returns 409 and scrubs pooled account IDs/labels
      const conflictRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker.sandboxToken,
        { scopePaths: ["packages/core/src/router.ts"], intent: "Sandbox edit" },
      );
      expect(conflictRes.status).toBe(409);
      const conflicts = conflictRes.json.conflicts as Array<{
        ownerAgentId: string;
        intent: string;
      }>;
      expect(conflicts[0]?.ownerAgentId).not.toContain("codex-pro-2");
      expect(conflicts[0]?.intent).not.toContain("Codex Pro #2");

      // Sandbox cannot release host-owned lease and error must not leak host agent ID / pooled account
      const stealRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/release",
        broker.sandboxToken,
        { leaseId: hostLease.lease?.leaseId ?? "" },
      );
      expect(stealRes.status).toBe(400);
      expect(String(stealRes.json.error ?? "")).not.toContain("codex-pro-2");

      // Sandbox claim on unheld file is quarantined and NEVER blocks a subsequent trusted host claim
      const sbOwnClaim = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker.sandboxToken,
        { scopePaths: ["packages/core/src/trajectory.ts"], intent: "Sandbox draft edit" },
      );
      expect(sbOwnClaim.status).toBe(201);
      expect((sbOwnClaim.json.lease as { quarantined: boolean }).quarantined).toBe(true);
      const hostAfterSandbox = await coord.claimLease(
        {
          workspaceId: ws,
          origin: "agent",
          agentId: "host-lead",
          scopePaths: ["packages/core/src/trajectory.ts"],
          intent: "Trusted host edit unaffected by sandbox lease",
        },
        NOW + 600,
      );
      expect(hostAfterSandbox.granted).toBe(true);

      // Regulated host AND regulated sandbox leases are completely invisible to private sandbox
      await coord.claimLease(
        {
          workspaceId: ws,
          origin: "agent",
          agentId: "host-phi",
          trustTier: "regulated",
          scopePaths: ["packages/core/src/phi.ts"],
          intent: "Regulated PHI secret work",
        },
        NOW + 650,
      );
      await coord.claimLease(
        {
          workspaceId: ws,
          origin: "sandbox",
          agentId: "sandbox-phi",
          trustTier: "regulated",
          scopePaths: ["packages/core/src/phi-sandbox.ts"],
          intent: "Regulated sandbox secret work",
        },
        NOW + 655,
      );
      const probeRegLease = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker.sandboxToken,
        { scopePaths: ["packages/core/src/phi.ts"], intent: "Probe regulated path" },
      );
      expect(probeRegLease.status).toBe(201);
      expect(probeRegLease.json.conflicts).toEqual([]);

      const probeRegSandboxLease = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker.sandboxToken,
        {
          scopePaths: ["packages/core/src/phi-sandbox.ts"],
          // Also verify NO echoed-redaction oracle on sandbox's own submitted intent
          intent: "Self intent mentioning codex-pro-2",
        },
      );
      expect(probeRegSandboxLease.status).toBe(201);
      expect(probeRegSandboxLease.json.conflicts).toEqual([]);
      expect((probeRegSandboxLease.json.lease as { intent: string }).intent).toBe(
        "Self intent mentioning codex-pro-2",
      );

      // Malformed leaseId on /leases/release returns static error (no echoed-redaction oracle)
      const badRelRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/release",
        broker.sandboxToken,
        { leaseId: "bad codex-pro-2!" },
      );
      expect(badRelRes.status).toBe(400);
      expect(JSON.stringify(badRelRes.json)).not.toContain("[•••]");
      expect(JSON.stringify(badRelRes.json)).not.toContain("codex-pro-2");

      // Sandbox signal emit is unconditionally quarantined
      const emitRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/signals/emit",
        broker.sandboxToken,
        { kind: "blocker", summary: "Need fixture update" },
      );
      expect(emitRes.status).toBe(201);
      expect((emitRes.json.signal as { quarantined: boolean }).quarantined).toBe(true);

      // Normal sandbox poll sees trusted host signals & leases (but NOT its own quarantined signal)
      const pollRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/signals/poll",
        broker.sandboxToken,
        { sinceSeq: 0 },
      );
      expect(pollRes.status).toBe(200);
      const signals = pollRes.json.signals as Array<{ summary: string }>;
      expect(signals).toHaveLength(1);
      expect(signals[0]?.summary).toBe("API contract frozen");

      // Invalid lease mode truncates oversized reflected input to 48 chars
      const badModeRes = await unixSocketJsonRequest(
        broker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker.sandboxToken,
        { mode: "X".repeat(120), scopePaths: ["src/a.ts"], intent: "test" },
      );
      expect(badModeRes.status).toBe(400);
      expect(
        String((badModeRes.json.error as { message?: string })?.message ?? "").length,
      ).toBeLessThan(90);
    } finally {
      await broker.close();
    }

    // Second sandbox session claiming a path held ONLY by sandbox-worker-1's quarantined lease
    // must succeed without conflict or echoing Session 1's intent through host account scrubbing.
    const broker2 = await startSandboxBrokerProxy({
      headraceHome: home,
      socketPath: path.join(home, "coord-2.sock"),
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      coordinationStore: coord,
      workspaceId: ws,
      sandboxAgentId: "sandbox-worker-2",
      trustTier: "private",
      nowMs: () => NOW + 700,
    });
    try {
      const sb2Claim = await unixSocketJsonRequest(
        broker2.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        broker2.sandboxToken,
        { scopePaths: ["packages/core/src/phi-sandbox.ts"], intent: "Session 2 claim" },
      );
      expect(sb2Claim.status).toBe(201);
      expect(sb2Claim.json.conflicts).toEqual([]);
      expect(JSON.stringify(sb2Claim.json)).not.toContain("[•••]");
      expect(JSON.stringify(sb2Claim.json)).not.toContain("codex-pro-2");
    } finally {
      await broker2.close();
    }

    // Adversarially isolated broker proxy returns ZERO peer signals and ZERO peer leases
    const isoBroker = await startSandboxBrokerProxy({
      headraceHome: home,
      socketPath: path.join(home, "iso.sock"),
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      coordinationStore: coord,
      workspaceId: ws,
      adversarialIsolation: { reviewedStageId: "implement" },
      nowMs: () => NOW + 500,
    });
    try {
      const isoPoll = await unixSocketJsonRequest(
        isoBroker.socketPath,
        "POST",
        "/v1/hive/signals/poll",
        isoBroker.sandboxToken,
        { sinceSeq: 0 },
      );
      expect(isoPoll.status).toBe(200);
      expect(isoPoll.json.signals).toEqual([]);
      expect(isoPoll.json.activePeerLeases).toEqual([]);

      // Adversarially isolated broker proxy also hard-blocks lease claim & release (403)
      const isoClaim = await unixSocketJsonRequest(
        isoBroker.socketPath,
        "POST",
        "/v1/hive/leases/claim",
        isoBroker.sandboxToken,
        { scopePaths: ["packages/core/src/router.ts"], intent: "Probe host lease" },
      );
      expect(isoClaim.status).toBe(403);
      const isoRelease = await unixSocketJsonRequest(
        isoBroker.socketPath,
        "POST",
        "/v1/hive/leases/release",
        isoBroker.sandboxToken,
        { leaseId: hostLease.lease?.leaseId ?? "" },
      );
      expect(isoRelease.status).toBe(403);
    } finally {
      await isoBroker.close();
    }
  });

  it("emits DAG coordination signals and records workspace + latency observations during execution", async () => {
    const home = makeTempDir("hr-dag-");
    const store = new HeadraceStore(home);
    const hiveStore = new HiveMemoryStore(store);
    const coordStore = new HiveCoordinationStore(store);
    const pool = createDemoPool(NOW);
    const plan = composeGoal("Add billing idempotency endpoint", pool, {
      packId: "backend-cicd",
      nowMs: NOW,
    });
    // Remove human approval gate for automated end-to-end execution test
    const autoPlan = {
      ...plan,
      nodes: plan.nodes.slice(0, 2).map((n) => ({ ...n, requiresHumanApproval: false })),
    };

    let tick = NOW;
    const report = await executeComposedPlan(autoPlan, {
      store,
      hiveStore,
      coordinationStore: coordStore,
      workspaceId: "dag-v05-ws",
      accounts: pool,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => {
        tick += 250;
        return tick;
      },
    });

    expect(report.status).toBe("completed");
    expect(
      report.updatedObservations.some(
        (o) => o.workspaceId === "dag-v05-ws" && (o.avgLatencyMs ?? 0) > 0,
      ),
    ).toBe(true);

    const delta = coordStore.pollDelta({
      workspaceId: "dag-v05-ws",
      sinceSeq: 0,
      nowMs: tick + 100,
    });
    expect(delta.signals.length).toBeGreaterThanOrEqual(2);
    expect(delta.signals.some((s) => s.kind === "contract_ready")).toBe(true);
  });
});
