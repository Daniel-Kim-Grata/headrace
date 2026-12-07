import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { HeadraceStore, composeGoal, createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type RunningSandboxBrokerProxy,
  approveAndResumeDagRun,
  buildMicroVmArgs,
  executeComposedPlan,
  runCreativeSensoryCheck,
  runMicroVmVerification,
  runMobileQa,
  runPlaywrightQa,
  startSandboxBrokerProxy,
  verifyEvidencePack,
} from "../src/index.js";

const NOW = Date.parse("2026-12-07T00:30:00.000Z");

function unixRequest(
  socketPath: string,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers: {
          ...headers,
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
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
    if (payload) req.write(payload);
    req.end();
  });
}

describe("v0.3.0 Unix Broker Proxy, Persistent DAG Resume, and Tier 2-5 Drivers", () => {
  let tmpDir = "";
  let broker: RunningSandboxBrokerProxy | null = null;

  afterEach(async () => {
    if (broker) {
      await broker.close();
      broker = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it("enforces token auth, task-class allowlist, and request budget on Unix-socket Broker Proxy", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hr-brk-"));
    const sockPath = path.join(tmpDir, "b.sock");
    const store = new HeadraceStore(path.join(tmpDir, "home"));
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));

    broker = await startSandboxBrokerProxy({
      socketPath: sockPath,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      store,
      maxRequests: 1,
      allowedTaskClasses: ["backend_implementation"],
      nowMs: () => NOW,
    });

    // Missing token -> 401
    const unauth = await unixRequest(sockPath, "GET", "/health", {});
    expect(unauth.status).toBe(401);

    // Invalid prototype-key task_class rejected with 400
    const badClass = await unixRequest(
      sockPath,
      "POST",
      "/v1/chat/completions",
      { authorization: `Bearer ${broker.sandboxToken}` },
      {
        model: "auto",
        task_class: "toString",
        messages: [{ role: "user", content: "proto test" }],
      },
    );
    expect(badClass.status).toBe(400);

    // Disallowed task class -> 403
    const forbidden = await unixRequest(
      sockPath,
      "POST",
      "/v1/chat/completions",
      { authorization: `Bearer ${broker.sandboxToken}` },
      {
        model: "auto",
        task_class: "copy_and_scriptwriting",
        messages: [{ role: "user", content: "write poem" }],
      },
    );
    expect(forbidden.status).toBe(403);

    // Concurrent burst of 4 requests against maxRequests: 1 -> EXACTLY 1 returns 200, 3 return 429
    const burst = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        unixRequest(
          sockPath,
          "POST",
          "/v1/chat/completions",
          { authorization: `Bearer ${broker.sandboxToken}` },
          {
            model: "auto",
            task_class: "backend_implementation",
            messages: [{ role: "user", content: `burst req ${i}` }],
          },
        ),
      ),
    );
    expect(burst.filter((r) => r.status === 200)).toHaveLength(1);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(3);
    expect(broker.getRequestsUsed()).toBe(1);
    expect(store.readLedgerEntries()).toHaveLength(1);

    await broker.close();
    broker = null;
    expect(fs.existsSync(sockPath)).toBe(false);
  });

  it("persists paused DAG runs across restarts and enforces exact SHA-256 digest on approveAndResumeDagRun", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-dag-persist-"));
    const store = new HeadraceStore(tmpDir);
    const accounts = createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 }));
    const plan = composeGoal("Produce mobile app release with StoreKit QA", accounts, {
      nowMs: NOW,
      packId: "mobile-app-qa",
    });

    const paused = await executeComposedPlan(plan, {
      runId: "run-mobile-persist",
      store,
      accounts,
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    expect(paused.status).toBe("paused_for_approval");
    expect(store.loadDagRun("run-mobile-persist")?.status).toBe("paused_for_approval");
    const gate = paused.outcomes.find((o) => o.status === "awaiting_approval");
    expect(gate?.approvalDigest).toMatch(/^[a-f0-9]{64}$/);

    // Wrong digest fails closed
    await expect(
      approveAndResumeDagRun(store, "run-mobile-persist", "0".repeat(64), {
        accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        nowMs: () => NOW,
      }),
    ).rejects.toThrow(/digest mismatch/i);

    // Exact digest resumes ONLY the final stage and persists completed state
    const resumeMock = new MockProviderAdapter();
    const completed = await approveAndResumeDagRun(
      store,
      "run-mobile-persist",
      gate?.approvalDigest ?? "",
      {
        accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
        adapters: new AdapterRegistry([resumeMock]),
        nowMs: () => NOW,
      },
    );

    expect(completed.status).toBe("completed");
    expect(resumeMock.callLog).toHaveLength(1);
    expect(store.loadDagRun("run-mobile-persist")?.status).toBe("completed");
    expect(store.readLedgerEntries().length).toBeGreaterThanOrEqual(plan.nodes.length);

    // A throwing verifyStage must mark persisted run "failed" (never stuck "running")
    // and must never wipe previously saved on-disk observations.
    const priorObsCount = store.loadObservations().length;
    await expect(
      executeComposedPlan(plan, {
        runId: "run-throwing-verifier",
        store,
        observations: [],
        accounts: createDemoPool(NOW).map((a) => ({ ...a, minPacingMs: 0 })),
        adapters: new AdapterRegistry([new MockProviderAdapter()]),
        verifyStage: async () => {
          throw new Error("verifier exploded");
        },
        nowMs: () => NOW,
      }),
    ).rejects.toThrow(/verifier exploded/);
    expect(store.loadDagRun("run-throwing-verifier")?.status).toBe("failed");
    expect(store.loadObservations().length).toBe(priorObsCount);
  });

  it("executes Tier 2 MicroVM, Tier 3 Playwright, Tier 4 Maestro, and Tier 5 FFmpeg drivers emitting SHA-256 Evidence Packs", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-t25-"));
    const home = path.join(tmpDir, "home");
    const checkout = path.join(tmpDir, "repo");
    fs.mkdirSync(checkout, { recursive: true });

    // Tier 2: gVisor args include --runtime=runsc and --network=none
    const gvisor = buildMicroVmArgs({
      runtime: "gvisor",
      imageOrVm: "node:22-alpine",
      checkoutDir: checkout,
      command: ["npm", "test"],
      headraceHome: home,
    });
    expect(gvisor.args).toContain("--runtime=runsc");
    expect(gvisor.args).toContain("--network=none");

    const fakeVm = path.join(tmpDir, "fake-vm.mjs");
    fs.writeFileSync(fakeVm, '#!/usr/bin/env node\nconsole.log("microvm ok");\n', { mode: 0o755 });
    const t2 = await runMicroVmVerification({
      runtime: "tart",
      runtimeBinary: fakeVm,
      imageOrVm: "ubuntu-ci",
      checkoutDir: checkout,
      command: ["pytest"],
      headraceHome: home,
    });
    expect(t2.verdict).toBe("passed");
    expect(t2.manifest.sandboxTier).toBe("tier2_microvm");
    expect(verifyEvidencePack(t2.packDir).valid).toBe(true);

    // Tier 2: Tart uses --no-net and Firecracker provides stopCommand
    const tartArgs = buildMicroVmArgs({
      runtime: "tart",
      imageOrVm: "ubuntu-ci",
      checkoutDir: checkout,
      command: ["pytest"],
      headraceHome: home,
    });
    expect(tartArgs.args).toContain("--no-net");

    const fcArgs = buildMicroVmArgs(
      {
        runtime: "firecracker",
        imageOrVm: "ubuntu-ci",
        checkoutDir: checkout,
        command: ["pytest"],
        headraceHome: home,
      },
      "hr-fc-1",
    );
    expect(fcArgs.stopCommand?.args).toEqual(["stop", "hr-fc-1"]);

    // Tier 3: Playwright stub writes trace.zip + reserved console.ndjson -> both hashed cleanly
    const fakePw = path.join(tmpDir, "fake-pw.mjs");
    fs.writeFileSync(
      fakePw,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const outArg = process.argv.find((a) => a.startsWith("--output="));
if (outArg) {
  const dir = outArg.slice("--output=".length);
  fs.writeFileSync(path.join(dir, "trace.zip"), "fake-trace");
  fs.writeFileSync(path.join(dir, "console.ndjson"), "custom-console-log");
}
console.log('{"status":"passed"}');
`,
      { mode: 0o755 },
    );
    const t3 = await runPlaywrightQa({
      binary: fakePw,
      baseUrl: "http://127.0.0.1:3000",
      persona: "admin",
      project: "chromium",
      headraceHome: home,
    });
    expect(t3.verdict).toBe("passed");
    expect(t3.manifest.artifacts.some((a) => a.relativePath === "trace.zip")).toBe(true);
    expect(t3.manifest.artifacts.some((a) => a.relativePath === "artifacts/console.ndjson")).toBe(
      true,
    );
    expect(verifyEvidencePack(t3.packDir).valid).toBe(true);

    // Tier 4: Maestro stub writes maestro-report.xml -> hashed into Evidence Pack
    const fakeMaestro = path.join(tmpDir, "fake-maestro.mjs");
    fs.writeFileSync(
      fakeMaestro,
      `#!/usr/bin/env node
import fs from "node:fs";
const idx = process.argv.indexOf("--output");
if (idx >= 0 && process.argv[idx + 1]) fs.writeFileSync(process.argv[idx + 1], "<testsuite tests='1'/>");
console.log("Flow passed");
`,
      { mode: 0o755 },
    );
    const t4 = await runMobileQa({
      binary: fakeMaestro,
      platform: "ios",
      deviceId: "SIM-UDID-1234",
      flowPath: "flows/checkout.yaml",
      headraceHome: home,
    });
    expect(t4.verdict).toBe("passed");
    expect(t4.manifest.artifacts.some((a) => a.relativePath === "maestro-report.xml")).toBe(true);
    expect(verifyEvidencePack(t4.packDir).valid).toBe(true);

    // Tier 5: FFmpeg stub writes storyboard.png -> hashed into Evidence Pack
    const sampleMp4 = path.join(tmpDir, "sample.mp4");
    fs.writeFileSync(sampleMp4, "fake-mp4-bytes");
    const fakeFfmpeg = path.join(tmpDir, "fake-ffmpeg.mjs");
    fs.writeFileSync(
      fakeFfmpeg,
      `#!/usr/bin/env node
import fs from "node:fs";
const outFile = process.argv[process.argv.length - 1];
fs.writeFileSync(outFile, "PNG-FAKE-STORYBOARD");
`,
      { mode: 0o755 },
    );
    const t5 = await runCreativeSensoryCheck({
      binary: fakeFfmpeg,
      inputVideoPath: sampleMp4,
      fps: 0.5,
      headraceHome: home,
    });
    expect(t5.verdict).toBe("passed");
    expect(t5.manifest.artifacts.some((a) => a.relativePath === "storyboard.png")).toBe(true);
    expect(verifyEvidencePack(t5.packDir).valid).toBe(true);
  });
});
