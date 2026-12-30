import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type AccountRecord,
  HeadraceStore,
  MAX_BATCH_BYTES,
  saveGuardrailsConfig,
} from "@headrace/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBatchCommand } from "../src/batchCommand.js";
import { runCli } from "../src/index.js";

const NOW_MS = Date.parse("2026-12-30T15:00:00.000Z");

function makeSyntheticToken(prefix: string, parts: string[], sep = ""): string {
  return `${prefix}${parts.join(sep)}`;
}

function makeAccount(id: string): AccountRecord {
  const resetsAt = new Date(NOW_MS + 4 * 3_600_000).toISOString();
  return {
    id,
    label: id,
    provider: "anthropic",
    planName: "Claude Pro",
    billingKind: "subscription",
    adapterKind: "mock",
    models: ["claude-sonnet-4-6"],
    maxConcurrency: 4,
    activeTasks: 0,
    zeroDataRetention: true,
    allowedTrustTiers: ["public", "private", "regulated"],
    health: "healthy",
    reliabilityScore: 0.99,
    quota: {
      capturedAt: new Date(NOW_MS).toISOString(),
      source: "mock",
      windows: [
        {
          kind: "burst_5h",
          remainingFraction: 0.85,
          windowDurationMs: 5 * 3_600_000,
          resetsAt,
        },
        {
          kind: "weekly",
          remainingFraction: 0.8,
          windowDurationMs: 7 * 24 * 3_600_000,
          resetsAt: new Date(NOW_MS + 3 * 24 * 3_600_000).toISOString(),
        },
      ],
    },
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo(stdinText?: string, signal?: AbortSignal) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
      ...(stdinText !== undefined ? { stdin: async () => stdinText } : {}),
      ...(signal ? { signal } : {}),
    },
  };
}

describe("v2.0.0 CLI batch command (packages/cli/src/batchCommand.ts + runCli)", () => {
  it("supports end-to-end runCli(['batch', 'plan', ...]) and run --dry-run offline with 0600 JSONL --out", async () => {
    const homeDir = makeTempDir("headrace-batch-cli-home-");
    const workDir = makeTempDir("headrace-batch-cli-work-");
    const store = new HeadraceStore(homeDir);
    store.initDirs();
    store.savePool([makeAccount("claude-main")]);

    const inputPath = path.join(workDir, "jobs.jsonl");
    fs.writeFileSync(
      inputPath,
      ['{"id":"job-a","prompt":"Review auth module"}', "Summarize recent migrations"].join("\n"),
      "utf8",
    );

    // 1. --help via runCli and direct runBatchCommand
    const helpCap = makeIo();
    const helpCode = await runCli(["batch", "--help"], helpCap.io, { nowMs: () => NOW_MS });
    expect(helpCode).toBe(0);
    expect(helpCap.stdout.join("\n")).toContain("headrace batch [plan | run]");

    const directHelpCap = makeIo();
    const directHelpCode = await runBatchCommand({
      positionals: [],
      flags: { help: true },
      store,
      nowMs: NOW_MS,
      io: directHelpCap.io,
    });
    expect(directHelpCode).toBe(0);
    expect(directHelpCap.stdout.join("\n")).toContain("headrace batch [plan|run]");

    const okDeps = {
      nowMs: () => NOW_MS,
      probeHostHeadroom: () => ({ admitted: true, reasons: [] }),
    } as Parameters<typeof runCli>[2];

    // 2. Offline plan via runCli (--json)
    const planCap = makeIo();
    const planCode = await runCli(
      [
        "batch",
        "plan",
        "--input",
        inputPath,
        "--concurrency",
        "2",
        "--profile",
        "regulated-zdr",
        "--home",
        homeDir,
        "--json",
      ],
      planCap.io,
      okDeps,
    );
    expect(planCode).toBe(0);
    const planObj = JSON.parse(planCap.stdout.join("\n")) as {
      totalItems: number;
      plannedCount: number;
      planItems: Array<{ id: string; accountId?: string; requireZeroDataRetention: boolean }>;
    };
    expect(planObj.totalItems).toBe(2);
    expect(planObj.plannedCount).toBe(2);
    expect(planObj.planItems[0]?.id).toBe("job-a");
    expect(planObj.planItems[0]?.accountId).toBe("claude-main");
    expect(planObj.planItems[0]?.requireZeroDataRetention).toBe(true);

    // 3. Offline run --dry-run with --out atomic 0600 JSONL write
    const outPath = path.join(workDir, "results.jsonl");
    const dryCap = makeIo();
    const dryCode = await runCli(
      [
        "batch",
        "run",
        "--dry-run",
        "--input",
        inputPath,
        "--out",
        outPath,
        "--home",
        homeDir,
        "--json",
      ],
      dryCap.io,
      okDeps,
    );
    expect(dryCode).toBe(0);
    expect(fs.existsSync(outPath)).toBe(true);
    const stat = fs.lstatSync(outPath);
    expect(stat.mode & 0o777).toBe(0o600);
    const outLines = fs
      .readFileSync(outPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; status: string });
    expect(outLines).toHaveLength(3);
    expect(outLines[0]?.type).toBe("item");
    expect(outLines[0]?.status).toBe("dry_run");
    expect(outLines[2]?.type).toBe("summary");
    expect(outLines[2]?.status).toBe("dry_run");

    // 4. Offline stdin (`--input -`) and headroom denial reporting
    const stdinCap = makeIo('[{"id":"stdin-1","prompt":"From stdin"}]');
    const stdinCode = await runCli(
      ["batch", "plan", "--input", "-", "--home", homeDir],
      stdinCap.io,
      okDeps,
    );
    expect(stdinCode).toBe(0);
    expect(stdinCap.stdout.join("\n")).toContain("stdin-1");

    const blockedCap = makeIo();
    const blockedCode = await runCli(
      ["batch", "plan", "--input", inputPath, "--home", homeDir, "--json"],
      blockedCap.io,
      {
        nowMs: () => NOW_MS,
        probeHostHeadroom: () => ({ admitted: false, reasons: ["Low host memory"] }),
      } as Parameters<typeof runCli>[2],
    );
    expect(blockedCode).toBe(0);
    const blockedPlan = JSON.parse(blockedCap.stdout.join("\n")) as {
      headroomBlocked: boolean;
      effectiveConcurrency: number;
      blockedHeadroomCount: number;
    };
    expect(blockedPlan.headroomBlocked).toBe(true);
    expect(blockedPlan.effectiveConcurrency).toBe(0);
    expect(blockedPlan.blockedHeadroomCount).toBe(2);

    // 5. Live run without --gateway exits 1
    const liveNoGw = makeIo();
    const liveNoGwCode = await runCli(
      ["batch", "run", "--input", inputPath, "--home", homeDir],
      liveNoGw.io,
      okDeps,
    );
    expect(liveNoGwCode).toBe(1);
    expect(liveNoGw.stderr.join("\n")).toContain("--gateway");
  });

  it("refuses symlink --input and symlink --out, oversized inputs, and invalid/boolean-assigned flags", async () => {
    const homeDir = makeTempDir("headrace-batch-sym-home-");
    const workDir = makeTempDir("headrace-batch-sym-work-");
    const store = new HeadraceStore(homeDir);
    store.initDirs();
    store.savePool([makeAccount("claude-main")]);

    const realInput = path.join(workDir, "real.jsonl");
    fs.writeFileSync(realInput, '{"prompt":"hello"}\n', "utf8");
    const symlinkInput = path.join(workDir, "link.jsonl");
    fs.symlinkSync(realInput, symlinkInput);

    // Symlink --input refused
    const symInCap = makeIo();
    const symInCode = await runCli(
      ["batch", "plan", "--input", symlinkInput, "--home", homeDir],
      symInCap.io,
      { nowMs: () => NOW_MS },
    );
    expect(symInCode).toBe(1);
    expect(symInCap.stderr.join("\n")).toMatch(/symlink/i);

    // Symlink --out refused before writing
    const realOut = path.join(workDir, "victim.txt");
    fs.writeFileSync(realOut, "ORIGINAL_CONTENT", "utf8");
    const symlinkOut = path.join(workDir, "out-link.jsonl");
    fs.symlinkSync(realOut, symlinkOut);

    const symOutCap = makeIo();
    const symOutCode = await runCli(
      ["batch", "plan", "--input", realInput, "--out", symlinkOut, "--home", homeDir],
      symOutCap.io,
      { nowMs: () => NOW_MS },
    );
    expect(symOutCode).toBe(1);
    expect(symOutCap.stderr.join("\n")).toMatch(/symlink/i);
    expect(fs.readFileSync(realOut, "utf8")).toBe("ORIGINAL_CONTENT");

    // Oversized > 512 KiB input file refused
    const bigInput = path.join(workDir, "big.jsonl");
    fs.writeFileSync(bigInput, "x".repeat(MAX_BATCH_BYTES + 128), "utf8");
    const bigCap = makeIo();
    const bigCode = await runCli(
      ["batch", "plan", "--input", bigInput, "--home", homeDir],
      bigCap.io,
      { nowMs: () => NOW_MS },
    );
    expect(bigCode).toBe(1);
    expect(bigCap.stderr.join("\n")).toMatch(/limit/i);

    // Direct runBatchCommand rejects unknown flags and boolean-assigned string flags
    const badFlagCap = makeIo();
    const badFlagCode = await runBatchCommand({
      positionals: ["plan"],
      flags: { input: realInput, "dry-run": "yes" },
      store,
      nowMs: NOW_MS,
      io: badFlagCap.io,
    });
    expect(badFlagCode).toBe(1);
    expect(badFlagCap.stderr.join("\n")).toMatch(/boolean/i);

    const unknownFlagCap = makeIo();
    const unknownFlagCode = await runBatchCommand({
      positionals: ["plan"],
      flags: { input: realInput, "bogus-flag": "1" },
      store,
      nowMs: NOW_MS,
      io: unknownFlagCap.io,
    });
    expect(unknownFlagCode).toBe(1);
    expect(unknownFlagCap.stderr.join("\n")).toMatch(/Unknown or unsupported flag/i);
  });

  it("refuses non-loopback token file attachment BEFORE reading disk and scrubs gateway errors before truncating", async () => {
    const homeDir = makeTempDir("headrace-batch-gwcli-home-");
    const workDir = makeTempDir("headrace-batch-gwcli-work-");
    const store = new HeadraceStore(homeDir);
    store.initDirs();

    const inputPath = path.join(workDir, "jobs.jsonl");
    fs.writeFileSync(inputPath, '{"id":"j1","prompt":"hello"}\n', "utf8");

    const authTokenFile = path.join(workDir, "auth.token");
    const adminTokenFile = path.join(workDir, "admin.token");
    const synthAuth = makeSyntheticToken("hrgw_", ["auth", "tok12345"]);
    const synthAdmin = makeSyntheticToken("hrgw_", ["admin", "tok67890"]);
    fs.writeFileSync(authTokenFile, synthAuth, { mode: 0o600 });
    fs.writeFileSync(adminTokenFile, synthAdmin, { mode: 0o600 });

    const readTokenSpy = vi.fn((p: string) => fs.readFileSync(p, "utf8").trim());
    const fetchSpy = vi.fn();

    // Non-loopback URL + auth-token-file -> refused BEFORE reading disk or calling fetch!
    const nonLoopCap = makeIo();
    const nonLoopCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: inputPath,
        gateway: "https://remote.example.com",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
      },
      store,
      nowMs: NOW_MS,
      io: nonLoopCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: fetchSpy as unknown as typeof fetch },
    });
    expect(nonLoopCode).toBe(1);
    expect(nonLoopCap.stderr.join("\n")).toMatch(/non-loopback/i);
    expect(readTokenSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Loopback gateway NDJSON live run sends Bearer + Admin tokens and redirect: "error"
    const ndjsonLines = [
      JSON.stringify({
        type: "start",
        schemaVersion: 1,
        batchId: "batch_live01",
        startedAt: new Date(NOW_MS).toISOString(),
        totalItems: 1,
        requestedConcurrency: 4,
        effectiveConcurrency: 4,
        trafficClass: "background",
        dryRun: false,
      }),
      JSON.stringify({
        type: "item",
        index: 0,
        id: "j1",
        status: "completed",
        taskClass: "backend_implementation",
        weight: "medium",
        accountId: "claude-main",
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        latencyMs: 55,
        queueWaitMs: 0,
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        estimatedUsd: 0,
        estimatedAvoidedPaygUsd: 0.0002,
        output: "Clean result",
      }),
      JSON.stringify({
        type: "summary",
        schemaVersion: 1,
        batchId: "batch_live01",
        status: "completed",
        dryRun: false,
        startedAt: new Date(NOW_MS).toISOString(),
        completedAt: new Date(NOW_MS + 60).toISOString(),
        durationMs: 60,
        totalItems: 1,
        completedCount: 1,
        failedCount: 0,
        timedOutCount: 0,
        dryRunCount: 0,
        unroutableCount: 0,
        skippedGuardrailCount: 0,
        skippedHeadroomCount: 0,
        skippedFailFastCount: 0,
        cancelledCount: 0,
        requestedConcurrency: 4,
        effectiveConcurrency: 4,
        trafficClass: "background",
        totalPromptTokens: 10,
        totalCompletionTokens: 20,
        totalTokens: 30,
        totalEstimatedUsd: 0,
        totalEstimatedAvoidedPaygUsd: 0.0002,
        advisories: [],
      }),
    ].join("\n");

    const okFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe(`Bearer ${synthAuth}`);
      expect(headers["x-headrace-admin-token"]).toBe(synthAdmin);
      return new Response(`${ndjsonLines}\n`, {
        status: 200,
        headers: { "content-type": "application/x-ndjson; charset=utf-8" },
      });
    });

    const outPath = path.join(workDir, "gw-out.jsonl");
    const gwCap = makeIo();
    const gwCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: inputPath,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
        stream: true,
        out: outPath,
        json: true,
      },
      store,
      nowMs: NOW_MS,
      io: gwCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: okFetch as unknown as typeof fetch },
    });
    expect(gwCode).toBe(0);
    expect(okFetch).toHaveBeenCalledTimes(1);
    const parsedOut = JSON.parse(gwCap.stdout.join("\n")) as {
      batchId: string;
      summary: { completedCount: number };
    };
    expect(parsedOut.batchId).toBe("batch_live01");
    expect(parsedOut.summary.completedCount).toBe(1);
    expect(fs.readFileSync(outPath, "utf8")).toContain("batch_live01");

    // Scrub-before-truncate on HTTP error bodies straddling 400-char boundary
    const boundarySecret = makeSyntheticToken("hrgw_", ["boundary", "leak9999"]);
    const longErrBody = `${"E".repeat(390)} ${boundarySecret} ${synthAuth} /Users/alexsample/vault`;
    const errFetch = vi.fn(async () => new Response(longErrBody, { status: 400 }));
    const errCap = makeIo();
    const errCode = await runBatchCommand({
      positionals: ["plan"],
      flags: {
        input: inputPath,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
      },
      store,
      nowMs: NOW_MS,
      io: errCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: {
        fetch: errFetch as unknown as typeof fetch,
        watchEnv: { HOME: "/Users/alexsample" },
      },
    });
    expect(errCode).toBe(1);
    const errText = errCap.stderr.join("\n");
    expect(errText).not.toContain("hrgw_");
    expect(errText).not.toContain("alexsample");
    expect(errText).not.toContain(synthAuth);

    // Caller io.signal abort propagates to fetch
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error("User cancelled"));
    const abortFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal?.aborted).toBe(true);
      throw new Error("Request aborted");
    });
    const abortCap = makeIo(undefined, abortCtrl.signal);
    const abortCode = await runBatchCommand({
      positionals: ["plan"],
      flags: {
        input: inputPath,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
      },
      store,
      nowMs: NOW_MS,
      io: abortCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: abortFetch as unknown as typeof fetch },
    });
    expect(abortCode).toBe(1);
    expect(abortFetch).toHaveBeenCalledTimes(1);
  });

  it("P1 & P2: preserves JSON batch-request defaults/options end-to-end, rejects CLI weakening, and aligns blocked/cancelled exit codes", async () => {
    const homeDir = makeTempDir("headrace-batch-p2-home-");
    const workDir = makeTempDir("headrace-batch-p2-work-");
    const store = new HeadraceStore(homeDir);
    store.initDirs();
    store.savePool([makeAccount("claude-zdr")]);

    const okDeps = {
      nowMs: () => NOW_MS,
      probeHostHeadroom: () => ({ admitted: true, reasons: [] }),
    } as Parameters<typeof runCli>[2];

    // 1. JSON batch-request file preserves defaults (trustTier, ZDR, profile), maxConcurrency, failFast
    const regulatedJsonPath = path.join(workDir, "regulated-batch.json");
    fs.writeFileSync(
      regulatedJsonPath,
      JSON.stringify({
        defaults: {
          trustTier: "regulated",
          requireZeroDataRetention: true,
          profile: "regulated-zdr",
        },
        maxConcurrency: 2,
        failFast: true,
        items: [
          { id: "phi-1", prompt: "Analyze clinical note 1" },
          { id: "phi-2", prompt: "Analyze clinical note 2" },
        ],
      }),
      "utf8",
    );

    const planCap = makeIo();
    const planCode = await runCli(
      ["batch", "plan", "--input", regulatedJsonPath, "--home", homeDir, "--json"],
      planCap.io,
      okDeps,
    );
    expect(planCode).toBe(0);
    const planObj = JSON.parse(planCap.stdout.join("\n")) as {
      requestedConcurrency: number;
      planItems: Array<{
        id: string;
        trustTier: string;
        requireZeroDataRetention: boolean;
        profile?: string;
      }>;
    };
    expect(planObj.requestedConcurrency).toBe(2);
    expect(planObj.planItems[0]?.trustTier).toBe("regulated");
    expect(planObj.planItems[0]?.requireZeroDataRetention).toBe(true);
    expect(planObj.planItems[0]?.profile).toBe("regulated-zdr");

    // Gateway mode sends preserved defaults + maxConcurrency + failFast (and allows non-security CLI overrides)
    const authTokenFile = path.join(workDir, "auth.token");
    const adminTokenFile = path.join(workDir, "admin.token");
    fs.writeFileSync(authTokenFile, makeSyntheticToken("hrgw_", ["auth", "p2tok01"]), {
      mode: 0o600,
    });
    fs.writeFileSync(adminTokenFile, makeSyntheticToken("hrgw_", ["admin", "p2tok02"]), {
      mode: 0o600,
    });
    const readTokenSpy = vi.fn((p: string) => fs.readFileSync(p, "utf8").trim());

    let capturedPayload: Record<string, unknown> | undefined;
    const captureFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          batchId: "batch_p2_gw",
          results: [],
          summary: {
            type: "summary",
            schemaVersion: 1,
            batchId: "batch_p2_gw",
            status: "completed",
            dryRun: false,
            startedAt: new Date(NOW_MS).toISOString(),
            completedAt: new Date(NOW_MS + 10).toISOString(),
            durationMs: 10,
            totalItems: 2,
            completedCount: 2,
            failedCount: 0,
            timedOutCount: 0,
            dryRunCount: 0,
            unroutableCount: 0,
            skippedGuardrailCount: 0,
            skippedHeadroomCount: 0,
            skippedFailFastCount: 0,
            cancelledCount: 0,
            requestedConcurrency: 2,
            effectiveConcurrency: 2,
            trafficClass: "background",
            totalPromptTokens: 20,
            totalCompletionTokens: 20,
            totalTokens: 40,
            totalEstimatedUsd: 0,
            totalEstimatedAvoidedPaygUsd: 0.001,
            advisories: [],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const gwCap = makeIo();
    const gwCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: regulatedJsonPath,
        preset: "drain_first",
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
        json: true,
      },
      store,
      nowMs: NOW_MS,
      io: gwCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: captureFetch as unknown as typeof fetch },
    });
    expect(gwCode).toBe(0);
    expect(capturedPayload?.maxConcurrency).toBe(2);
    expect(capturedPayload?.failFast).toBe(true);
    expect(capturedPayload?.defaults).toEqual({
      trustTier: "regulated",
      requireZeroDataRetention: true,
      profile: "regulated-zdr",
      preset: "drain_first",
    });

    // Rejects weakening file compliance via CLI --trust public (exits 1 before calling gateway!)
    const weakenTrustFetch = vi.fn();
    const weakenTrustCap = makeIo();
    const weakenTrustCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: regulatedJsonPath,
        trust: "public",
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
      },
      store,
      nowMs: NOW_MS,
      io: weakenTrustCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: weakenTrustFetch as unknown as typeof fetch },
    });
    expect(weakenTrustCode).toBe(1);
    expect(weakenTrustCap.stderr.join("\n")).toMatch(/cannot weaken/i);
    expect(weakenTrustFetch).not.toHaveBeenCalled();

    // Rejects weakening file compliance via CLI --profile default-balanced
    const weakenProfileCap = makeIo();
    const weakenProfileCode = await runCli(
      [
        "batch",
        "plan",
        "--input",
        regulatedJsonPath,
        "--profile",
        "default-balanced",
        "--home",
        homeDir,
      ],
      weakenProfileCap.io,
      okDeps,
    );
    expect(weakenProfileCode).toBe(1);
    expect(weakenProfileCap.stderr.join("\n")).toMatch(/cannot weaken|cannot replace/i);

    // 2. P1-1 end-to-end: item.profile="default-balanced" under defaults.profile="regulated-zdr" exits 1
    const p1BypassPath = path.join(workDir, "p1-bypass.json");
    fs.writeFileSync(
      p1BypassPath,
      JSON.stringify({
        defaults: { profile: "regulated-zdr" },
        items: [{ prompt: "phi", profile: "default-balanced" }],
      }),
      "utf8",
    );
    const p1Cap = makeIo();
    const p1Code = await runCli(
      ["batch", "plan", "--input", p1BypassPath, "--home", homeDir],
      p1Cap.io,
      okDeps,
    );
    expect(p1Code).toBe(1);
    expect(p1Cap.stderr.join("\n")).toMatch(/cannot downgrade/i);

    // 3. Offline batch run --dry-run exits 1 when headroomBlocked OR guardrailBlocked
    const blockedDryCap = makeIo();
    const blockedDryCode = await runCli(
      ["batch", "run", "--dry-run", "--input", regulatedJsonPath, "--home", homeDir, "--json"],
      blockedDryCap.io,
      {
        nowMs: () => NOW_MS,
        probeHostHeadroom: () => ({ admitted: false, reasons: ["Host memory critically low"] }),
      } as Parameters<typeof runCli>[2],
    );
    expect(blockedDryCode).toBe(1);

    const grHomeDir = makeTempDir("headrace-batch-gr-home-");
    const grStore = new HeadraceStore(grHomeDir);
    grStore.initDirs();
    const lowAcc = makeAccount("claude-low");
    const firstWindow = lowAcc.quota.windows[0];
    if (firstWindow) firstWindow.remainingFraction = 0.1;
    grStore.savePool([lowAcc]);
    await saveGuardrailsConfig(grStore, {
      enabled: true,
      defaultReserveFloorPct: 25,
      onBudgetExceeded: "block_non_free",
      nowMs: NOW_MS,
    });
    const grDryCap = makeIo();
    const grDryCode = await runCli(
      ["batch", "run", "--dry-run", "--input", regulatedJsonPath, "--home", grHomeDir, "--json"],
      grDryCap.io,
      okDeps,
    );
    expect(grDryCode).toBe(1);

    // 4. Gateway batch run returns exit code 1 when summary.status === "cancelled" (JSON & NDJSON)
    const cancelledSummary = {
      type: "summary",
      schemaVersion: 1,
      batchId: "batch_cancel01",
      status: "cancelled",
      dryRun: false,
      startedAt: new Date(NOW_MS).toISOString(),
      completedAt: new Date(NOW_MS + 10).toISOString(),
      durationMs: 10,
      totalItems: 2,
      completedCount: 0,
      failedCount: 0,
      timedOutCount: 0,
      dryRunCount: 0,
      unroutableCount: 0,
      skippedGuardrailCount: 0,
      skippedHeadroomCount: 0,
      skippedFailFastCount: 0,
      cancelledCount: 2,
      requestedConcurrency: 2,
      effectiveConcurrency: 2,
      trafficClass: "background",
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalEstimatedUsd: 0,
      totalEstimatedAvoidedPaygUsd: 0,
      advisories: [],
    };

    const cancelJsonFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            schemaVersion: 1,
            batchId: "batch_cancel01",
            results: [],
            summary: cancelledSummary,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const cancelJsonCap = makeIo();
    const cancelJsonCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: regulatedJsonPath,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
        json: true,
      },
      store,
      nowMs: NOW_MS,
      io: cancelJsonCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: cancelJsonFetch as unknown as typeof fetch },
    });
    expect(cancelJsonCode).toBe(1);

    const cancelNdjsonFetch = vi.fn(
      async () =>
        new Response(`${JSON.stringify(cancelledSummary)}\n`, {
          status: 200,
          headers: { "content-type": "application/x-ndjson; charset=utf-8" },
        }),
    );
    const cancelNdjsonCap = makeIo();
    const cancelNdjsonCode = await runBatchCommand({
      positionals: ["run"],
      flags: {
        input: regulatedJsonPath,
        gateway: "http://127.0.0.1:7842",
        "auth-token-file": authTokenFile,
        "admin-token-file": adminTokenFile,
        stream: true,
        json: true,
      },
      store,
      nowMs: NOW_MS,
      io: cancelNdjsonCap.io,
      helpers: { readGatewayTokenFile: readTokenSpy },
      deps: { fetch: cancelNdjsonFetch as unknown as typeof fetch },
    });
    expect(cancelNdjsonCode).toBe(1);
  });
});
