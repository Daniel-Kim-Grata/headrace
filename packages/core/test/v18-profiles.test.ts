import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AccountRecord,
  BUILTIN_ROUTING_PROFILES,
  CANONICAL_TASK_CLASSES,
  DEFAULT_MODEL_CATALOG,
  type EmpiricalObservation,
  HeadraceStore,
  MAX_USER_PROFILES,
  ProfileConflictError,
  ProfileValidationError,
  type RoutingProfile,
  SAFE_PROFILE_ID_RE,
  applyProfileToRoutingRequest,
  assertSafeCatalogModelId,
  assertSafeProfileId,
  buildModelCatalogMatrix,
  deleteUserRoutingProfile,
  formatModelCatalogDetail,
  formatModelCatalogTable,
  formatProfileDetail,
  formatProfilesTable,
  getModelCatalogEntry,
  listRoutingProfiles,
  projectSafeModelCatalogMatrix,
  projectSafeRoutingProfile,
  resolveRoutingProfile,
  routeTask,
  saveUserRoutingProfile,
  scrubProfileText,
  validateRoutingProfileInput,
} from "../src/index.js";

const HOUR_MS = 3_600_000;
const BASE_NOW = Date.parse("2026-12-29T21:00:00.000Z");

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v18-profiles-core-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(): { dir: string; store: HeadraceStore } {
  const dir = makeTempDir();
  const store = new HeadraceStore(dir);
  return { dir, store };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTestAccounts(nowMs = BASE_NOW): AccountRecord[] {
  const capturedAt = new Date(nowMs).toISOString();
  return [
    {
      id: "claude-main",
      label: "Claude Max #1",
      provider: "anthropic",
      planName: "claude-max-20x",
      billingKind: "subscription",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      unsupportedModels: ["claude-haiku-4-5"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.99,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.82,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 36 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "codex-pro",
      label: "Codex Pro",
      provider: "openai",
      planName: "chatgpt-pro",
      billingKind: "subscription",
      models: ["gpt-5.3-codex", "gpt-5.4"],
      maxConcurrency: 4,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.97,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "weekly",
            remainingFraction: 0.65,
            windowDurationMs: 7 * 24 * HOUR_MS,
            resetsAt: new Date(nowMs + 48 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "agy-dual",
      label: "Antigravity Ultra",
      provider: "antigravity",
      planName: "ultra",
      billingKind: "subscription",
      quotaPools: {
        gemini: { label: "Gemini Pool", modelPatterns: ["gemini-*"] },
        "3p": { label: "3P Pool", modelPatterns: ["claude-*", "gpt-*"] },
      },
      models: ["gemini-4-neon-high", "claude-opus-5-5-high"],
      maxConcurrency: 3,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "healthy",
      reliabilityScore: 0.98,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            poolId: "gemini",
            remainingFraction: 0.9,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 4 * HOUR_MS).toISOString(),
          },
          {
            kind: "burst_5h",
            poolId: "3p",
            remainingFraction: 0.01,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + 2 * HOUR_MS).toISOString(),
          },
        ],
      },
    },
    {
      id: "ollama-local",
      label: "Ollama Local",
      provider: "local",
      planName: "local",
      billingKind: "local_free",
      models: ["qwen3-coder-local", "llama3.3-local:latest"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: true,
      allowedTrustTiers: ["public", "private", "regulated"],
      health: "healthy",
      reliabilityScore: 0.96,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [],
      },
    },
    {
      id: "openai-throttled",
      label: "Codex Backup",
      provider: "openai",
      planName: "chatgpt-plus",
      planGroup: "openai:sub-backup123456",
      billingKind: "subscription",
      models: ["gpt-5-mini"],
      maxConcurrency: 2,
      activeTasks: 0,
      zeroDataRetention: false,
      allowedTrustTiers: ["public", "private"],
      health: "throttled_burst",
      cooldownUntil: new Date(nowMs + HOUR_MS).toISOString(),
      reliabilityScore: 0.9,
      quota: {
        capturedAt,
        source: "local_telemetry",
        windows: [
          {
            kind: "burst_5h",
            remainingFraction: 0.0,
            windowDurationMs: 5 * HOUR_MS,
            resetsAt: new Date(nowMs + HOUR_MS).toISOString(),
          },
        ],
      },
    },
  ];
}

describe("v1.8.0 Pillar 1 Core — Model Catalog Matrix & Named Routing Profiles", () => {
  it("builds unified model catalog with customModels, account-only models, dual-pool runway, empirical scores across all 11 canonical TaskClasses, filtering, and deterministic sorting", () => {
    expect(CANONICAL_TASK_CLASSES).toHaveLength(11);
    const accounts = makeTestAccounts();
    const observations: EmpiricalObservation[] = [
      {
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        successes: 20,
        trials: 20,
        updatedAt: new Date(BASE_NOW - HOUR_MS).toISOString(),
      },
      {
        modelId: "claude-opus-4-6",
        taskClass: "backend_implementation",
        successes: 2,
        trials: 10,
        updatedAt: new Date(BASE_NOW - HOUR_MS).toISOString(),
      },
    ];

    const matrix = buildModelCatalogMatrix(accounts, {
      taskClass: "backend_implementation",
      observations,
      customModels: {
        models: {
          "custom-reasoner-v1": {
            id: "custom-reasoner-v1",
            displayName: "Custom Reasoner V1",
            provider: "custom",
            family: "open_weights",
            contextWindow: 256_000,
            capabilities: ["tool_use", "extended_thinking"],
            paygBlendedCostPer1M: 2.0,
            latencyTier: 2,
          },
        },
        benchmarkPriors: {
          "custom-reasoner-v1": { backend_implementation: 0.91 },
        },
      },
      nowMs: BASE_NOW,
    });

    expect(matrix.schemaVersion).toBe(1);
    expect(matrix.summary.totalModels).toBeGreaterThanOrEqual(
      Object.keys(DEFAULT_MODEL_CATALOG).length + 2,
    );

    // Every entry exposes all 11 canonical TaskClass scores in [0, 1]
    for (const entry of matrix.entries) {
      expect(Object.keys(entry.scores).sort()).toEqual([...CANONICAL_TASK_CLASSES].sort());
      for (const tc of CANONICAL_TASK_CLASSES) {
        expect(entry.scores[tc]).toBeGreaterThanOrEqual(0);
        expect(entry.scores[tc]).toBeLessThanOrEqual(1);
      }
    }

    // Account-only local model & customModels entry are both present
    const localOnly = matrix.entries.find((e) => e.modelId === "llama3.3-local:latest");
    expect(localOnly).toBeDefined();
    expect(localOnly?.providers).toEqual(["local"]);
    expect(localOnly?.available).toBe(true);

    const customEntry = matrix.entries.find((e) => e.modelId === "custom-reasoner-v1");
    expect(customEntry).toBeDefined();
    expect(customEntry?.scores.backend_implementation).toBeCloseTo(0.91, 4);
    expect(customEntry?.available).toBe(false);

    // Empirical calibration boosts gpt-5.3-codex above degraded claude-opus-4-6 on backend_implementation
    const codex = matrix.entries.find((e) => e.modelId === "gpt-5.3-codex");
    const opus = matrix.entries.find((e) => e.modelId === "claude-opus-4-6");
    expect(codex?.empiricalTrials).toBe(20);
    expect(opus?.empiricalTrials).toBe(10);
    expect(codex && opus && codex.rankScore > opus.rankScore).toBe(true);

    // Dual-pool isolation: antigravity gemini pool is available (90%), 3p pool is exhausted (1%)
    const agyGemini = matrix.entries.find((e) => e.modelId === "gemini-4-neon-high");
    const agy3p = matrix.entries.find((e) => e.modelId === "claude-opus-5-5-high");
    expect(agyGemini?.available).toBe(true);
    expect(agyGemini?.accounts[0]?.poolId).toBe("gemini");
    expect(agyGemini?.accounts[0]?.remainingPercent).toBe(90);
    expect(agyGemini?.accounts[0]?.hoursUntilReset).toBeCloseTo(4, 1);

    expect(agy3p?.available).toBe(false);
    expect(agy3p?.accounts[0]?.poolId).toBe("3p");
    expect(agy3p?.accounts[0]?.reason).toBe("quota_exhausted");
    expect(agy3p?.accounts[0]?.paceStatus).toBe("exhausted");

    // Throttled account reports unavailable reason
    const mini = matrix.entries.find((e) => e.modelId === "gpt-5-mini");
    expect(mini?.available).toBe(false);
    expect(mini?.accounts[0]?.reason).toBe("health_throttled_burst");

    // Sorting order: all available entries strictly precede unavailable entries, then rankScore desc
    let seenUnavailable = false;
    for (let i = 0; i < matrix.entries.length; i += 1) {
      const cur = matrix.entries[i];
      if (!cur) continue;
      if (!cur.available) {
        seenUnavailable = true;
      } else {
        expect(seenUnavailable).toBe(false);
      }
      if (i > 0) {
        const prev = matrix.entries[i - 1];
        if (prev && prev.available === cur.available) {
          expect(prev.rankScore).toBeGreaterThanOrEqual(cur.rankScore);
        }
      }
    }

    // Provider + availableOnly filtering
    const filtered = buildModelCatalogMatrix(accounts, {
      provider: "openai",
      availableOnly: true,
      nowMs: BASE_NOW,
    });
    expect(filtered.filter).toEqual({ provider: "openai", availableOnly: true });
    expect(filtered.entries.length).toBe(2);
    expect(filtered.entries.every((e) => e.available && e.providers.includes("openai"))).toBe(true);

    // Single lookup
    const lookedUp = getModelCatalogEntry(accounts, "gpt-5.3-codex", { nowMs: BASE_NOW });
    expect(lookedUp?.modelId).toBe("gpt-5.3-codex");
    expect(getModelCatalogEntry(accounts, "no-such-model-999", { nowMs: BASE_NOW })).toBeNull();
    expect(() => assertSafeCatalogModelId("../etc/passwd")).toThrow(ProfileValidationError);
  });

  it("exposes 4 immutable built-in profiles and supports atomic 0600 CRUD, conflict 409 semantics, symlink refusal, and max 64 user cap", async () => {
    expect(BUILTIN_ROUTING_PROFILES.map((p) => p.id)).toEqual([
      "default-balanced",
      "surplus-drain",
      "regulated-zdr",
      "local-conserve",
    ]);
    expect(Object.isFrozen(BUILTIN_ROUTING_PROFILES)).toBe(true);
    for (const p of BUILTIN_ROUTING_PROFILES) {
      expect(Object.isFrozen(p)).toBe(true);
      expect(p.source).toBe("builtin");
    }

    const { store } = makeStore();
    expect(listRoutingProfiles(store)).toHaveLength(4);
    expect(resolveRoutingProfile(store, "regulated-zdr")?.requireZeroDataRetention).toBe(true);
    expect(resolveRoutingProfile(store, "regulated-zdr")?.trustTier).toBe("regulated");
    expect(resolveRoutingProfile(store, "nonexistent-prof")).toBeNull();

    // Built-in mutation and delete throw ProfileConflictError
    await expect(
      saveUserRoutingProfile(store, { id: "default-balanced", preset: "drain_first" }, BASE_NOW),
    ).rejects.toBeInstanceOf(ProfileConflictError);
    await expect(deleteUserRoutingProfile(store, "regulated-zdr", BASE_NOW)).rejects.toBeInstanceOf(
      ProfileConflictError,
    );

    // Save user profile -> 0600 atomic write
    const created = await saveUserRoutingProfile(
      store,
      {
        id: "fast-anthropic",
        description: "Prefer Anthropic for fast backend reviews",
        preset: "quality_first",
        taskClass: "adversarial_code_review",
        weight: "medium",
        trustTier: "private",
        preferredProviders: ["anthropic"],
        excludedProviders: ["custom"],
        excludedFamilies: ["open_weights"],
        trafficClass: "interactive",
      },
      BASE_NOW,
    );
    expect(created.source).toBe("user");
    expect(created.createdAt).toBe(new Date(BASE_NOW).toISOString());
    expect(created.updatedAt).toBe(new Date(BASE_NOW).toISOString());

    if (process.platform !== "win32") {
      const stat = fs.lstatSync(store.profilesPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // Update preserves createdAt and bumps updatedAt
    const updated = await saveUserRoutingProfile(
      store,
      {
        id: "fast-anthropic",
        preset: "drain_first",
        preferredProviders: ["anthropic", "openai"],
      },
      BASE_NOW + 60_000,
    );
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBe(new Date(BASE_NOW + 60_000).toISOString());
    expect(listRoutingProfiles(store)).toHaveLength(5);

    // Delete user profile
    const delOk = await deleteUserRoutingProfile(store, "fast-anthropic", BASE_NOW + 120_000);
    expect(delOk).toEqual({ deleted: true, id: "fast-anthropic" });
    const delMiss = await deleteUserRoutingProfile(store, "fast-anthropic", BASE_NOW + 120_000);
    expect(delMiss).toEqual({ deleted: false, id: "fast-anthropic" });

    // Max 64 user profiles cap
    for (let i = 0; i < MAX_USER_PROFILES; i += 1) {
      await saveUserRoutingProfile(
        store,
        { id: `user-prof-${String(i).padStart(2, "0")}`, preset: "balanced" },
        BASE_NOW + i,
      );
    }
    expect(listRoutingProfiles(store)).toHaveLength(4 + MAX_USER_PROFILES);
    await expect(
      saveUserRoutingProfile(store, { id: "user-prof-64-overflow", preset: "balanced" }, BASE_NOW),
    ).rejects.toBeInstanceOf(ProfileValidationError);

    // Updating an existing profile while at cap still succeeds
    const updatedAtCap = await saveUserRoutingProfile(
      store,
      { id: "user-prof-00", preset: "conserve_cost" },
      BASE_NOW + 999,
    );
    expect(updatedAtCap.preset).toBe("conserve_cost");

    // Symlink refusal on profiles.json and homeDir
    const { dir: symDir, store: symStore } = makeStore();
    const decoy = path.join(makeTempDir("headrace-decoy-"), "decoy.json");
    fs.writeFileSync(decoy, "{}", { mode: 0o600 });
    fs.symlinkSync(decoy, symStore.profilesPath);
    expect(() => listRoutingProfiles(symStore)).toThrow(/symlink/i);
    await expect(
      saveUserRoutingProfile(symStore, { id: "ok-prof", preset: "balanced" }),
    ).rejects.toThrow(/symlink/i);
    await expect(deleteUserRoutingProfile(symStore, "ok-prof")).rejects.toThrow(/symlink/i);
    expect(symDir.length).toBeGreaterThan(0);

    const realHome = makeTempDir("headrace-real-home-");
    const symHome = path.join(makeTempDir("headrace-sym-home-"), "linked-home");
    fs.symlinkSync(realHome, symHome);
    const linkedStore = new HeadraceStore(symHome);
    await expect(
      saveUserRoutingProfile(linkedStore, { id: "ok-prof", preset: "balanced" }),
    ).rejects.toThrow(/symlink/i);
  });

  it("enforces strict profile ID and input validation (rejects secrets, proto/host-path/exec keys, provider overlap)", async () => {
    expect(SAFE_PROFILE_ID_RE.test("my-profile_01")).toBe(true);
    const syntheticHr = ["hr", "SecretToken12345"].join("_");
    const syntheticSk = ["sk", "ant", "SyntheticKey1234567890"].join("-");
    const syntheticAcct = ["acct", "1234567890"].join("_");
    for (const badId of [
      "",
      "a",
      "UpperCase",
      "has space",
      "../escape",
      "__proto__",
      "constructor",
      syntheticHr.toLowerCase(),
      syntheticSk.toLowerCase(),
      syntheticAcct,
      "550e8400-e29b-41d4-a716-446655440000",
      "a".repeat(32),
    ]) {
      expect(() => assertSafeProfileId(badId), `expected reject for '${badId}'`).toThrow(
        ProfileValidationError,
      );
    }

    const { store } = makeStore();
    const badPayloads: unknown[] = [
      null,
      [],
      { id: "bad-proto", preset: "balanced", ...JSON.parse('{"__proto__":{"polluted":true}}') },
      { id: "bad-cwd", preset: "balanced", cwd: "/tmp" },
      { id: "bad-exec", preset: "balanced", command: "rm -rf /" },
      { id: "bad-unknown", preset: "balanced", extraField: 123 },
      { id: "bad-preset", preset: "turbo" },
      { id: "bad-source", preset: "balanced", source: "builtin" },
      {
        id: "bad-overlap",
        preset: "balanced",
        preferredProviders: ["openai"],
        excludedProviders: ["openai"],
      },
    ];
    for (const payload of badPayloads) {
      await expect(saveUserRoutingProfile(store, payload, BASE_NOW)).rejects.toBeInstanceOf(
        ProfileValidationError,
      );
    }
  });

  it("enforces monotonic security in applyProfileToRoutingRequest and integrates excludedProviders + preferredProviders (+0.08 boost) with routeTask", () => {
    const regulatedZdr = BUILTIN_ROUTING_PROFILES.find((p) => p.id === "regulated-zdr");
    expect(regulatedZdr).toBeDefined();
    if (!regulatedZdr) return;

    // Profile fills omitted fields
    const applied = applyProfileToRoutingRequest(
      { promptSummary: "audit billing", taskClass: "backend_implementation" },
      regulatedZdr,
    );
    expect(applied.preset).toBe("quality_first");
    expect(applied.trustTier).toBe("regulated");
    expect(applied.requireZeroDataRetention).toBe(true);

    // Monotonic security: explicit ZDR=false or trustTier downgrade throws ProfileValidationError
    expect(() =>
      applyProfileToRoutingRequest(
        {
          promptSummary: "audit",
          taskClass: "backend_implementation",
          requireZeroDataRetention: false,
        },
        regulatedZdr,
      ),
    ).toThrow(ProfileValidationError);

    expect(() =>
      applyProfileToRoutingRequest(
        { promptSummary: "audit", taskClass: "backend_implementation", trustTier: "private" },
        regulatedZdr,
      ),
    ).toThrow(ProfileValidationError);

    expect(() =>
      applyProfileToRoutingRequest(
        { promptSummary: "audit", taskClass: "backend_implementation", trustTier: "public" },
        regulatedZdr,
      ),
    ).toThrow(ProfileValidationError);

    // Non-explicit default flags (explicit.trustTier === false, explicit.requireZeroDataRetention === false) let profile upgrade cleanly
    const filledFromDefaults = applyProfileToRoutingRequest(
      {
        promptSummary: "audit",
        taskClass: "backend_implementation",
        trustTier: "private",
        requireZeroDataRetention: false,
      },
      regulatedZdr,
      { trustTier: false, requireZeroDataRetention: false },
    );
    expect(filledFromDefaults.trustTier).toBe("regulated");
    expect(filledFromDefaults.requireZeroDataRetention).toBe(true);

    // Upgrading trustTier above a private profile IS allowed, and exclusions merge as unions
    const customPrivate: RoutingProfile = {
      schemaVersion: 1,
      id: "team-priv",
      source: "user",
      preset: "balanced",
      trustTier: "private",
      preferredProviders: ["openai"],
      excludedProviders: ["antigravity"],
      excludedFamilies: ["open_weights"],
    };
    const merged = applyProfileToRoutingRequest(
      {
        promptSummary: "design api",
        taskClass: "architecture_planning",
        trustTier: "regulated",
        excludedProviders: ["local"],
        excludeFamilies: ["google"],
      },
      customPrivate,
    );
    expect(merged.trustTier).toBe("regulated");
    expect(merged.excludedProviders).toEqual(["antigravity", "local"]);
    expect(merged.excludeFamilies).toEqual(["open_weights", "google"]);
    expect(merged.preferredProviders).toEqual(["openai"]);

    // Verify routeTask honors excludedProviders (disqualification) & preferredProviders (+0.08 boost)
    const accounts = makeTestAccounts();
    const baseDecision = routeTask(
      accounts,
      { promptSummary: "implement endpoint", taskClass: "backend_implementation" },
      { nowMs: BASE_NOW },
    );
    const boostedDecision = routeTask(
      accounts,
      {
        promptSummary: "implement endpoint",
        taskClass: "backend_implementation",
        preferredProviders: ["openai"],
        excludedProviders: ["antigravity"],
      },
      { nowMs: BASE_NOW },
    );

    expect(
      boostedDecision.disqualified.some(
        (d) => d.accountId === "agy-dual" && d.reasonCode === "provider_excluded",
      ),
    ).toBe(true);

    const baseCodex = baseDecision.rankedCandidates.find(
      (c) => c.accountId === "codex-pro" && c.modelId === "gpt-5.3-codex",
    );
    const boostedCodex = boostedDecision.rankedCandidates.find(
      (c) => c.accountId === "codex-pro" && c.modelId === "gpt-5.3-codex",
    );
    expect(baseCodex).toBeDefined();
    expect(boostedCodex).toBeDefined();
    if (baseCodex && boostedCodex) {
      expect(boostedCodex.breakdown.totalScore - baseCodex.breakdown.totalScore).toBeCloseTo(
        0.08,
        4,
      );
      expect(boostedCodex.reasons).toContain("preferred provider 'openai'");
    }
  });

  it("rejects host OS usernames, embedded secrets/opaque tokens, embedded 32-hex/UUIDs, and untrimmed IDs in assertSafeProfileId, projectSafeRoutingProfile, and CRUD paths while preserving built-ins and normal slugs", async () => {
    const fakeHome = "/Users/alicedev";

    // Built-in IDs and normal user slugs MUST pass both assertSafeProfileId and projectSafeRoutingProfile
    const validIds = [
      "default-balanced",
      "surplus-drain",
      "regulated-zdr",
      "local-conserve",
      "my-profile",
      "custom-fast",
      "anthropic-only",
      "debug-triage",
      "task-class",
    ];
    for (const okId of validIds) {
      expect(assertSafeProfileId(okId, fakeHome), `expected pass for '${okId}'`).toBe(okId);
      const projected = projectSafeRoutingProfile(
        {
          schemaVersion: 1,
          id: okId,
          source: "user",
          preset: "balanced",
        },
        fakeHome,
      );
      expect(projected.id, `expected projected pass for '${okId}'`).toBe(okId);
    }

    // Untrimmed IDs must be rejected by assertSafeProfileId
    for (const untrimmed of [" my-profile", "my-profile ", " my-profile ", "\tmy-profile"]) {
      expect(
        () => assertSafeProfileId(untrimmed, fakeHome),
        `expected untrimmed reject for '${untrimmed}'`,
      ).toThrow(ProfileValidationError);
    }

    // Host OS usernames, embedded secrets/opaque tokens, embedded 32-hex & UUIDs (all synthetic tokens built dynamically)
    const embeddedHex32 = `p-${"0123456789abcdef".repeat(2)}`;
    const embeddedUuid = "p-550e8400-e29b-41d4-a716-446655440000";
    const blockedIds = [
      "alicedev",
      "team-alicedev",
      "alicedev_work",
      ["p-hr", "secret123456"].join("_"),
      ["p-hrgw", "token123456"].join("_"),
      ["p-glpat", "secret123456"].join("-"),
      ["p-sk", "secret1234"].join("-"),
      ["p-sk", "live", "secret1234"].join("_"),
      ["p-sk", "test", "secret1234"].join("_"),
      ["p-rk", "secret1234"].join("_"),
      ["p-pk", "secret1234"].join("_"),
      ["p-ghp", "synthetic12345678"].join("_"),
      ["p-github", "pat", "synthetic12345678"].join("_"),
      ["p-xoxb", "synthetic1234"].join("-"),
      ["p-xai", "synthetic1234"].join("-"),
      ["p-gsk", "synthetic1234"].join("_"),
      ["p-hf", "synthetic1234"].join("_"),
      ["p", "aiza12345678"].join("-"),
      ["p", "akia12345678"].join("-"),
      ["p", "asia12345678"].join("-"),
      ["p", "eyjhbgci1234"].join("-"),
      ["p-acct", "12345"].join("_"),
      ["p-account", "12345"].join("_"),
      ["p-org", "12345"].join("_"),
      ["p-usr", "12345"].join("_"),
      ["p-user", "12345"].join("_"),
      ["p-sub", "12345"].join("_"),
      ["p-cus", "12345"].join("_"),
      ["p-proj", "12345"].join("_"),
      ["p-sess", "12345"].join("_"),
      ["p-workspace", "12345"].join("_"),
      embeddedHex32,
      embeddedUuid,
    ];

    for (const badId of blockedIds) {
      expect(
        () => assertSafeProfileId(badId, fakeHome),
        `expected assertSafeProfileId reject for '${badId}'`,
      ).toThrow(ProfileValidationError);

      const projected = projectSafeRoutingProfile(
        {
          schemaVersion: 1,
          id: badId,
          source: "user",
          preset: "balanced",
        },
        fakeHome,
      );
      expect(projected.id, `expected projectSafeRoutingProfile redact for '${badId}'`).toBe(
        "redacted-profile",
      );
    }

    // Verify homeDir forwarding through save/resolve/delete/list
    const { store } = makeStore();
    await expect(
      saveUserRoutingProfile(
        store,
        { id: "team-alicedev", preset: "balanced" },
        BASE_NOW,
        fakeHome,
      ),
    ).rejects.toBeInstanceOf(ProfileValidationError);
    expect(() => resolveRoutingProfile(store, "team-alicedev", fakeHome)).toThrow(
      ProfileValidationError,
    );
    await expect(
      deleteUserRoutingProfile(store, "team-alicedev", BASE_NOW, fakeHome),
    ).rejects.toBeInstanceOf(ProfileValidationError);

    // Malicious persisted entries containing host OS username or embedded secret are dropped by load/list
    store.initDirs();
    fs.writeFileSync(
      store.profilesPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(BASE_NOW).toISOString(),
        profiles: [
          { schemaVersion: 1, id: "team-alicedev", source: "user", preset: "balanced" },
          {
            schemaVersion: 1,
            id: ["p-hr", "secret123456"].join("_"),
            source: "user",
            preset: "balanced",
          },
          { schemaVersion: 1, id: "custom-fast", source: "user", preset: "balanced" },
        ],
      }),
      { mode: 0o600 },
    );
    const loadedUserIds = listRoutingProfiles(store, fakeHome)
      .filter((p) => p.source === "user")
      .map((p) => p.id);
    expect(loadedUserIds).toEqual(["custom-fast"]);
  });

  it("scrubs bare homeDir/tmpdir followed by trailing sentence or bracket punctuation and paths containing brackets", () => {
    const customHome = "/opt/custom-home";
    expect(scrubProfileText("Failed at /opt/custom-home.", customHome)).toBe(
      "Failed at <redacted-path>.",
    );
    expect(scrubProfileText("Failed at /opt/custom-home. Retry now.", customHome)).toBe(
      "Failed at <redacted-path>. Retry now.",
    );
    expect(
      scrubProfileText(
        "Paths: [/opt/custom-home] {/opt/custom-home} /opt/custom-home! /opt/custom-home?",
        customHome,
      ),
    ).toBe("Paths: [<redacted-path>] {<redacted-path>} <redacted-path>! <redacted-path>?");
    // Sibling path names with dot/hyphen suffix are NOT falsely truncated
    expect(
      scrubProfileText("Keep /opt/custom-home.bak and /opt/custom-home-other", customHome),
    ).toBe("Keep /opt/custom-home.bak and /opt/custom-home-other");

    // Bracketed temp filenames must be scrubbed completely rather than stopping at '['
    expect(scrubProfileText("/tmp/secret-dir/file[1].txt", customHome)).toBe("<redacted-path>");
    expect(scrubProfileText("Failed reading /tmp/secret-dir/file[1].txt today", customHome)).toBe(
      "Failed reading <redacted-path> today",
    );

    // Bare os.tmpdir() with trailing sentence period
    const bareTmp = os.tmpdir().replace(/[\\/]+$/, "");
    expect(scrubProfileText(`Failed at ${bareTmp}.`, customHome)).toBe(
      "Failed at <redacted-path>.",
    );
  });

  it("scrubs 7-bit CSI/OSC/DCS/APC, 8-bit C1 escapes, PII, synthetic secrets, host paths, tmp paths, and bare host OS usernames", () => {
    const fakeHome = "/Users/carolynx";
    const tmpSample = path.join(os.tmpdir(), "headrace-leak-dir", "secret.json");
    const glpatTok = ["glpat", "SyntheticTest12345678"].join("-");
    const ghpTok = ["ghp", "SyntheticTest1234567890abcd"].join("_");
    const skAntTok = ["sk", "ant", "SyntheticTest1234567890"].join("-");
    const hrTok = ["hr", "SyntheticGatewayToken1234"].join("_");
    const jwtTok = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0In0",
      "SflKxwRJSMeKKF2QT4fwpMeJf36",
    ].join(".");
    const hex32 = "deadbeef".repeat(4);

    const dirty = [
      "\u001b[31mRED\u001b[0m",
      "\u001b]0;Title\u0007",
      "\u001bP1$r\u001b\\",
      "\u001b_APC\u001b\\",
      "\u009b32mC1CSI\u009b0m",
      "\u009d0;C1OSC\u009c",
      `home=${fakeHome}/vault/key.pem`,
      `tmp=${tmpSample}`,
      "uri=file:///Users/carolynx/proj",
      "win=C:\\Users\\carolynx\\secret.txt",
      "email=carolyn@example.com",
      "uuid=550e8400-e29b-41d4-a716-446655440000",
      `opaque=${["acct", "Sensitive9999"].join("_")}`,
      `tokens=${glpatTok} ${ghpTok} ${skAntTok} ${hrTok} ${jwtTok} ${hex32}`,
      "owner=carolynx",
    ].join(" ");

    const clean = scrubProfileText(dirty, fakeHome);
    for (const ctrl of ["\u001b", "\u009b", "\u009d", "\u0090", "\u009c", "\u0007"]) {
      expect(clean).not.toContain(ctrl);
    }
    expect(clean).not.toContain("carolynx");
    expect(clean).not.toContain("carolyn@example.com");
    expect(clean).not.toContain("headrace-leak-dir");
    expect(clean).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(clean).not.toContain("Sensitive9999");
    expect(clean).not.toContain(glpatTok);
    expect(clean).not.toContain(ghpTok);
    expect(clean).not.toContain(skAntTok);
    expect(clean).not.toContain(hrTok);
    expect(clean).not.toContain(jwtTok);
    expect(clean).not.toContain(hex32);
    expect(clean).toContain("RED");
    expect(clean).toContain("C1CSI");

    // Verify matrix, profile projection, and CLI formatters emit zero leaks
    const poisonedAccounts = makeTestAccounts();
    const firstAcc = poisonedAccounts[0];
    if (firstAcc) {
      firstAcc.label = `Claude ${fakeHome}/creds \u001b[31m${glpatTok}\u001b[0m carolyn@example.com carolynx`;
    }
    const matrix = buildModelCatalogMatrix(poisonedAccounts, {
      nowMs: BASE_NOW,
      homeDir: fakeHome,
    });
    const safeMatrix = projectSafeModelCatalogMatrix(matrix, fakeHome);
    const tableOut = formatModelCatalogTable(safeMatrix, fakeHome);
    const detailEntry = safeMatrix.entries.find((e) => e.modelId === "claude-opus-4-6");
    expect(detailEntry).toBeDefined();
    const detailOut = detailEntry ? formatModelCatalogDetail(detailEntry, fakeHome) : "";
    const serialized = `${JSON.stringify(safeMatrix)}\n${tableOut}\n${detailOut}`;
    expect(serialized).not.toContain("carolynx");
    expect(serialized).not.toContain("carolyn@example.com");
    expect(serialized).not.toContain(glpatTok);
    expect(serialized).not.toContain("\u001b");
    expect(serialized).not.toContain("\u009b");

    const safeProfile = projectSafeRoutingProfile(
      {
        schemaVersion: 1,
        id: "safe-profile",
        source: "user",
        preset: "balanced",
        description: `Owned by carolynx at ${fakeHome}/cfg with ${skAntTok} \u009b31m`,
      },
      fakeHome,
    );
    const profRendered = `${formatProfilesTable([safeProfile], fakeHome)}\n${formatProfileDetail(safeProfile, fakeHome)}`;
    expect(profRendered).not.toContain("carolynx");
    expect(profRendered).not.toContain(skAntTok);
    expect(profRendered).not.toContain("\u001b");
    expect(profRendered).not.toContain("\u009b");
  });

  it("masks unknown keys and omits raw invalid enum values in validateRoutingProfileInput and rejects host OS usernames in assertSafeCatalogModelId", () => {
    const fakeHome = "/Users/alicedev";
    const synSkShort = ["sk", "custom", "1234"].join("_");
    const synGhShort = ["ghp", "1234"].join("_");
    const synSkProj = ["sk", "proj", "secret123456"].join("-");

    expect(() => assertSafeCatalogModelId("alicedev", fakeHome)).toThrow(ProfileValidationError);
    expect(() => assertSafeCatalogModelId("team-alicedev", fakeHome)).toThrow(
      ProfileValidationError,
    );

    const invalidInputs: Array<{ input: Record<string, unknown>; forbidden: string }> = [
      { input: { id: "custom-a", preset: "balanced", [synSkProj]: true }, forbidden: synSkProj },
      { input: { id: "custom-a", preset: "balanced", alicedev: true }, forbidden: "alicedev" },
      {
        input: { id: "custom-a", preset: "balanced", taskClass: synSkShort },
        forbidden: synSkShort,
      },
      { input: { id: "custom-a", preset: "balanced", weight: synGhShort }, forbidden: synGhShort },
      {
        input: { id: "custom-a", preset: "balanced", trustTier: "alicedev" },
        forbidden: "alicedev",
      },
      {
        input: {
          id: "custom-a",
          preset: "balanced",
          trafficClass: `\u001b[31m${synSkShort}\u001b[0m`,
        },
        forbidden: synSkShort,
      },
      {
        input: { id: "custom-a", preset: "balanced", preferredProviders: [synSkShort] },
        forbidden: synSkShort,
      },
      {
        input: { id: "custom-a", preset: "balanced", excludedFamilies: [synGhShort] },
        forbidden: synGhShort,
      },
    ];

    for (const tc of invalidInputs) {
      let caught: unknown;
      try {
        validateRoutingProfileInput(tc.input, fakeHome);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProfileValidationError);
      const message = (caught as Error).message;
      expect(message).not.toContain(tc.forbidden);
      expect(message).not.toContain("\u001b");
    }
  });
});
