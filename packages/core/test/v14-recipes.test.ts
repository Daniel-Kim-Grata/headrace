import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_SWARM_RECIPES,
  HeadraceStore,
  MAX_RECIPE_TEMPLATE_CHARS,
  MAX_RECIPE_VARIABLES,
  MAX_RECIPE_VAR_VALUE_CHARS,
  MAX_RECIPE_WORKERS,
  MAX_USER_RECIPES,
  RecipeConflictError,
  RecipeValidationError,
  assertSafeRecipeId,
  assertSafeRecipeVarName,
  compileSwarmRecipe,
  deleteUserSwarmRecipe,
  extractTemplateVariables,
  formatRecipeDetail,
  formatRecipesTable,
  getSwarmRecipe,
  listSwarmRecipes,
  loadUserSwarmRecipes,
  renderRecipeTemplate,
  saveUserSwarmRecipe,
  validateSwarmRecipeInput,
} from "../src/index.js";

const NOW = Date.parse("2026-12-29T18:00:00.000Z");
const tempDirs: string[] = [];

function makeTempHome(prefix = "headrace-v14-recipes-"): string {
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

describe("Headrace v1.4.0 Core Swarm Recipes", () => {
  it("exposes all 5 immutable curated built-in recipes that validate and compile cleanly", () => {
    expect(BUILTIN_SWARM_RECIPES).toHaveLength(5);
    expect(Object.isFrozen(BUILTIN_SWARM_RECIPES)).toBe(true);

    const byId = new Map(BUILTIN_SWARM_RECIPES.map((r) => [r.id, r]));
    expect([...byId.keys()]).toEqual([
      "pr-adversarial-review",
      "architecture-debate",
      "incident-root-cause",
      "security-audit",
      "doc-spec-synthesis",
    ]);

    const pr = byId.get("pr-adversarial-review");
    expect(pr?.topology).toBe("fanout");
    expect(pr?.preset).toBe("quality_first");
    expect(pr?.workers).toHaveLength(3);
    expect(pr?.workers?.every((w) => w.readOnly === true)).toBe(true);
    expect(pr?.runSynthesizer).toBe(true);

    const debate = byId.get("architecture-debate");
    expect(debate?.topology).toBe("debate");
    expect(debate?.debateRounds).toBe(2);
    expect(debate?.fanoutCount).toBe(3);
    expect(debate?.preset).toBe("quality_first");
    expect(debate?.runSynthesizer).toBe(true);

    const rca = byId.get("incident-root-cause");
    expect(rca?.topology).toBe("pipeline");
    expect(rca?.preset).toBe("balanced");
    expect(rca?.workers).toHaveLength(4);
    expect(rca?.workers?.find((w) => w.id === "remediation-review")?.crossFamilyReviewOf).toBe(
      "root-cause",
    );

    const sec = byId.get("security-audit");
    expect(sec?.topology).toBe("fanout");
    expect(sec?.preset).toBe("quality_first");
    expect(sec?.workers).toHaveLength(3);
    expect(sec?.workers?.every((w) => w.readOnly === true)).toBe(true);

    const doc = byId.get("doc-spec-synthesis");
    expect(doc?.topology).toBe("pipeline");
    expect(doc?.preset).toBe("balanced");
    expect(doc?.workers).toHaveLength(3);
    expect(doc?.workers?.find((w) => w.id === "adversarial-editor")?.crossFamilyReviewOf).toBe(
      "spec-author",
    );

    for (const builtin of BUILTIN_SWARM_RECIPES) {
      expect(builtin.source).toBe("builtin");
      expect(Object.isFrozen(builtin)).toBe(true);
      // Structurally passes the same validator used for user recipes.
      const validated = validateSwarmRecipeInput({ ...builtin });
      expect(validated.id).toBe(builtin.id);

      const compiled = compileSwarmRecipe(builtin, {
        goal: "Audit gateway auth boundaries",
        workspace: "headrace-repo",
      });
      expect(compiled.recipeId).toBe(builtin.id);
      expect(compiled.source).toBe("builtin");
      expect(compiled.swarmInput.goal).toContain("headrace-repo");
      expect(compiled.swarmInput.goal).toContain("Audit gateway auth boundaries");
      expect(compiled.swarmInput.workspaceId).toBe("headrace-repo");
      if (builtin.workers) {
        expect(compiled.swarmInput.workers).toHaveLength(builtin.workers.length);
        for (const w of compiled.swarmInput.workers ?? []) {
          expect(w.prompt).toContain("headrace-repo");
          expect(w.prompt).toContain("Audit gateway auth boundaries");
        }
      }
    }
  });

  it("performs strictly single-pass template substitution without recursive expansion or prototype access", () => {
    expect(extractTemplateVariables("Audit {{ workspace }}: {{goal}} and {{goal}}")).toEqual([
      "workspace",
      "goal",
    ]);

    const rendered = renderRecipeTemplate(
      "Goal={{goal}} | Workspace={{workspace}} | Proto={{toString}}",
      {
        goal: "{{workspace}}",
        workspace: "secret-repo",
      },
    );
    expect(rendered).toBe("Goal={{workspace}} | Workspace=secret-repo | Proto={{toString}}");

    const pr = BUILTIN_SWARM_RECIPES.find((r) => r.id === "pr-adversarial-review");
    expect(pr).toBeDefined();
    if (!pr) throw new Error("expected pr-adversarial-review");
    const compiled = compileSwarmRecipe(pr, {
      goal: "Inspect {{workspace}} token handling",
      workspace: "billing-service",
    });
    expect(compiled.swarmInput.goal).toBe(
      "Adversarial PR review for billing-service: Inspect {{workspace}} token handling",
    );
    expect(compiled.swarmInput.workers?.[0]?.prompt).toContain(
      "Inspect {{workspace}} token handling",
    );
    expect(compiled.swarmInput.workers?.[0]?.prompt).not.toContain(
      "Inspect billing-service token handling",
    );
  });

  it("enforces required variables, safe workspace IDs, value length limits, and override validation", () => {
    const pr = BUILTIN_SWARM_RECIPES.find((r) => r.id === "pr-adversarial-review");
    if (!pr) throw new Error("expected pr-adversarial-review");

    // Missing required `goal`
    expect(() => compileSwarmRecipe(pr, {})).toThrow(RecipeValidationError);
    expect(() => compileSwarmRecipe(pr, { goal: "   " })).toThrow(RecipeValidationError);

    // Optional `workspace` defaults to "default-workspace" or uses workspaceId override
    const defaulted = compileSwarmRecipe(pr, { goal: "Review diff" });
    expect(defaulted.resolvedVariables.workspace).toBe("default-workspace");
    expect(defaulted.swarmInput.workspaceId).toBe("default-workspace");

    const withOverride = compileSwarmRecipe(
      pr,
      { goal: "Review diff" },
      { workspaceId: "payments-api", preset: "drain_first", maxParallel: 2 },
    );
    expect(withOverride.resolvedVariables.workspace).toBe("payments-api");
    expect(withOverride.swarmInput.workspaceId).toBe("payments-api");
    expect(withOverride.swarmInput.preset).toBe("drain_first");
    expect(withOverride.swarmInput.maxParallel).toBe(2);

    // Unsafe workspace values rejected
    for (const badWs of ["../etc", "/Users/alice/repo", "alice@example.com", "repo;rm -rf /"]) {
      expect(() => compileSwarmRecipe(pr, { goal: "ok", workspace: badWs })).toThrow(
        RecipeValidationError,
      );
      expect(() => compileSwarmRecipe(pr, { goal: "ok" }, { workspaceId: badWs })).toThrow(
        RecipeValidationError,
      );
    }

    // Overlong variable value rejected
    expect(() =>
      compileSwarmRecipe(pr, { goal: "x".repeat(MAX_RECIPE_VAR_VALUE_CHARS + 1) }),
    ).toThrow(RecipeValidationError);

    // debateRounds override rejected on non-debate recipe
    expect(() => compileSwarmRecipe(pr, { goal: "ok" }, { debateRounds: 3 })).toThrow(
      RecipeValidationError,
    );

    // Forbidden keys in vars rejected
    const protoVars = JSON.parse('{"__proto__":{"polluted":true},"goal":"ok"}') as Record<
      string,
      string
    >;
    expect(() => compileSwarmRecipe(pr, protoVars)).toThrow(RecipeValidationError);
    expect(() => compileSwarmRecipe(pr, { goal: "ok", cwd: "/tmp" })).toThrow(
      RecipeValidationError,
    );

    // Conflicting vars.workspace vs overrides.workspaceId MUST be rejected
    expect(() =>
      compileSwarmRecipe(
        pr,
        { goal: "Review diff", workspace: "repo-a" },
        { workspaceId: "repo-b" },
      ),
    ).toThrow(/Conflicting workspace values/i);

    // Matching vars.workspace and overrides.workspaceId succeeds consistently
    const matchingWs = compileSwarmRecipe(
      pr,
      { goal: "Review diff", workspace: "repo-a" },
      { workspaceId: "repo-a" },
    );
    expect(matchingWs.resolvedVariables.workspace).toBe("repo-a");
    expect(matchingWs.swarmInput.workspaceId).toBe("repo-a");
  });

  it("emits rendered swarmInput.synthesizer for recipes with synthesizerPromptTemplate and omits it when disabled or absent", () => {
    const byId = new Map(BUILTIN_SWARM_RECIPES.map((r) => [r.id, r]));

    // All three built-in recipes with synthesizerPromptTemplate emit a rendered Judge spec
    for (const [id, expectedPhrase] of [
      ["pr-adversarial-review", "deduplicated P0/P1/P2 severity verdict"],
      ["architecture-debate", "battle-tested consensus decision"],
      ["security-audit", "prioritized remediation plan"],
    ] as const) {
      const recipe = byId.get(id);
      expect(recipe).toBeDefined();
      if (!recipe) throw new Error(`expected built-in recipe ${id}`);

      const compiled = compileSwarmRecipe(
        recipe,
        { goal: "Verify {{workspace}} auth tokens" },
        { workspaceId: "payments-core" },
      );
      expect(compiled.resolvedVariables.workspace).toBe("payments-core");
      expect(compiled.swarmInput.workspaceId).toBe("payments-core");
      expect(compiled.swarmInput.synthesizer).toEqual({
        title: `${recipe.name} Judge`,
        prompt: expect.stringContaining(expectedPhrase),
        readOnly: true,
      });
      // Single-pass rendering preserved inside synthesizer prompt as well!
      expect(compiled.swarmInput.synthesizer?.prompt).toContain("payments-core");
      expect(compiled.swarmInput.synthesizer?.prompt).toContain("Verify {{workspace}} auth tokens");
      expect(compiled.swarmInput.synthesizer?.prompt).not.toContain(
        "Verify payments-core auth tokens",
      );
    }

    // Built-in recipes without synthesizerPromptTemplate omit swarmInput.synthesizer
    for (const id of ["incident-root-cause", "doc-spec-synthesis"] as const) {
      const recipe = byId.get(id);
      if (!recipe) throw new Error(`expected built-in recipe ${id}`);
      const compiled = compileSwarmRecipe(recipe, { goal: "Investigate outage" });
      expect(compiled.swarmInput.synthesizer).toBeUndefined();
    }

    // User recipe with runSynthesizer: false omits swarmInput.synthesizer even with template
    const noSynthUser = validateSwarmRecipeInput({
      id: "no-synth-recipe",
      name: "No Synth",
      topology: "fanout",
      runSynthesizer: false,
      variables: [{ name: "goal", description: "Goal", required: true }],
      goalTemplate: "Check {{goal}}",
      synthesizerPromptTemplate: "Judge {{goal}}",
    });
    const compiledNoSynth = compileSwarmRecipe(noSynthUser, { goal: "token refresh" });
    expect(compiledNoSynth.swarmInput.runSynthesizer).toBe(false);
    expect(compiledNoSynth.swarmInput.synthesizer).toBeUndefined();
  });

  it("rejects forbidden shell/exec/path/prototype keys, unknown keys, dangling placeholders, limits, and worker cycles", () => {
    const baseValid = {
      id: "custom-audit",
      name: "Custom Audit",
      topology: "fanout",
      variables: [{ name: "goal", description: "Goal", required: true }],
      goalTemplate: "Audit {{goal}}",
    };

    // Every forbidden execution / host-path / prototype key must be rejected
    for (const badKey of [
      "command",
      "shell",
      "script",
      "exec",
      "args",
      "env",
      "cwd",
      "repoDir",
      "workspacePath",
      "hook",
      "hooks",
      "constructor",
      "prototype",
      "unknownField",
    ]) {
      const payload = Object.assign({}, baseValid, { [badKey]: "evil" });
      expect(() => validateSwarmRecipeInput(payload)).toThrow(RecipeValidationError);
    }

    // Own __proto__ from JSON.parse rejected
    const withOwnProto = JSON.parse(
      JSON.stringify(baseValid).replace("{", '{"__proto__":{"admin":true},'),
    ) as unknown;
    expect(() => validateSwarmRecipeInput(withOwnProto)).toThrow(RecipeValidationError);

    // Forbidden key nested inside worker rejected
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        workers: [
          {
            id: "w1",
            role: "reviewer",
            title: "W1",
            promptTemplate: "Check {{goal}}",
            command: "rm -rf /",
          },
        ],
      }),
    ).toThrow(RecipeValidationError);

    // Undeclared template variable rejected in goalTemplate, worker promptTemplate, synthesizerPromptTemplate
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        goalTemplate: "Audit {{goal}} in {{undeclared}}",
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        workers: [
          {
            id: "w1",
            role: "reviewer",
            title: "W1",
            promptTemplate: "Check {{missingVar}}",
          },
        ],
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        synthesizerPromptTemplate: "Judge {{mystery}}",
      }),
    ).toThrow(RecipeValidationError);

    // Malformed mustache expression rejected
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        goalTemplate: "Run {{$(whoami)}}",
      }),
    ).toThrow(RecipeValidationError);

    // Worker limits, variable limits, template char limits
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        workers: Array.from({ length: MAX_RECIPE_WORKERS + 1 }, (_, i) => ({
          id: `w${i + 1}`,
          role: "reviewer",
          title: `Worker ${i + 1}`,
          promptTemplate: "Review {{goal}}",
        })),
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        variables: Array.from({ length: MAX_RECIPE_VARIABLES + 1 }, (_, i) => ({
          name: `var_${i}`,
          description: "d",
          required: false,
        })),
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        goalTemplate: "a".repeat(MAX_RECIPE_TEMPLATE_CHARS + 1),
      }),
    ).toThrow(RecipeValidationError);

    // debateRounds rejected on non-debate topology
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        topology: "fanout",
        debateRounds: 2,
      }),
    ).toThrow(RecipeValidationError);

    // Worker DAG errors: self-dep, unknown dep, unknown crossFamilyReviewOf, cycle
    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        topology: "dag",
        workers: [
          { id: "a", role: "architect", title: "A", promptTemplate: "{{goal}}", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        topology: "dag",
        workers: [
          {
            id: "a",
            role: "architect",
            title: "A",
            promptTemplate: "{{goal}}",
            dependsOn: ["ghost"],
          },
        ],
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        topology: "dag",
        workers: [
          {
            id: "a",
            role: "reviewer",
            title: "A",
            promptTemplate: "{{goal}}",
            crossFamilyReviewOf: "ghost",
          },
        ],
      }),
    ).toThrow(RecipeValidationError);

    expect(() =>
      validateSwarmRecipeInput({
        ...baseValid,
        topology: "dag",
        workers: [
          { id: "a", role: "architect", title: "A", promptTemplate: "{{goal}}", dependsOn: ["b"] },
          { id: "b", role: "reviewer", title: "B", promptTemplate: "{{goal}}", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(RecipeValidationError);

    // Invalid IDs & variable names
    expect(() => assertSafeRecipeId("A")).toThrow(RecipeValidationError);
    expect(() => assertSafeRecipeId("../escape")).toThrow(RecipeValidationError);
    expect(() => assertSafeRecipeId("constructor")).toThrow(RecipeValidationError);
    expect(() => assertSafeRecipeVarName("123bad")).toThrow(RecipeValidationError);
    expect(() => assertSafeRecipeVarName("cwd")).toThrow(RecipeValidationError);
    expect(() => assertSafeRecipeVarName("prototype")).toThrow(RecipeValidationError);
  });

  it("persists user recipes atomically with 0600 permissions, blocks built-in mutation, enforces 64 cap, and rejects symlinks", async () => {
    const home = makeTempHome();
    const store = new HeadraceStore(home);

    // Built-ins always listed even before recipes.json exists
    expect(listSwarmRecipes(store)).toHaveLength(5);
    expect(loadUserSwarmRecipes(store)).toEqual([]);
    expect(getSwarmRecipe(store, "pr-adversarial-review")?.source).toBe("builtin");

    // Cannot overwrite or delete built-in recipes
    await expect(
      saveUserSwarmRecipe(
        store,
        {
          id: "pr-adversarial-review",
          name: "Hijack",
          topology: "fanout",
          variables: [{ name: "goal", description: "Goal", required: true }],
          goalTemplate: "{{goal}}",
        },
        NOW,
      ),
    ).rejects.toThrow(RecipeConflictError);

    await expect(deleteUserSwarmRecipe(store, "security-audit", NOW)).rejects.toThrow(
      RecipeValidationError,
    );

    // Save a user recipe and verify 0600 permissions
    const saved = await saveUserSwarmRecipe(
      store,
      {
        id: "release-readiness",
        name: "Release Readiness Check",
        description: "Verify changelog, tests, and rollout plan.",
        topology: "pipeline",
        preset: "quality_first",
        maxParallel: 2,
        variables: [
          { name: "goal", description: "Release version & scope", required: true },
          {
            name: "workspace",
            description: "Repo workspace",
            required: false,
            defaultValue: "headrace",
          },
        ],
        goalTemplate: "Release check for {{workspace}}: {{goal}}",
        workers: [
          {
            id: "check-diff",
            role: "researcher",
            title: "Diff & Changelog Check",
            promptTemplate: "Inspect {{workspace}} changes: {{goal}}",
            readOnly: true,
          },
          {
            id: "challenge-rollout",
            role: "reviewer",
            title: "Rollout Risk Challenge",
            promptTemplate: "Challenge rollout for {{workspace}}: {{goal}}",
            dependsOn: ["check-diff"],
            crossFamilyReviewOf: "check-diff",
            readOnly: true,
          },
        ],
        tags: ["release", "qa"],
      },
      NOW,
    );
    expect(saved.source).toBe("user");
    expect(saved.createdAt).toBe(new Date(NOW).toISOString());

    const st = fs.lstatSync(store.recipesPath);
    expect(st.mode & 0o777).toBe(0o600);
    expect(listSwarmRecipes(store)).toHaveLength(6);
    expect(getSwarmRecipe(store, "release-readiness")?.name).toBe("Release Readiness Check");

    // Table & detail formatting
    const table = formatRecipesTable(listSwarmRecipes(store));
    expect(table).toContain("pr-adversarial-review");
    expect(table).toContain("release-readiness");
    const detail = formatRecipeDetail(saved);
    expect(detail).toContain("Release Readiness Check");
    expect(detail).toContain("crossFamilyReviewOf=check-diff");

    // Update preserves createdAt and updates updatedAt
    const updated = await saveUserSwarmRecipe(
      store,
      {
        id: "release-readiness",
        name: "Release Readiness v2",
        topology: "fanout",
        variables: [{ name: "goal", description: "Goal", required: true }],
        goalTemplate: "V2: {{goal}}",
      },
      NOW + 60_000,
    );
    expect(updated.createdAt).toBe(new Date(NOW).toISOString());
    expect(updated.updatedAt).toBe(new Date(NOW + 60_000).toISOString());

    // Delete works and returns deleted: false when already removed
    expect(await deleteUserSwarmRecipe(store, "release-readiness", NOW + 120_000)).toEqual({
      deleted: true,
      id: "release-readiness",
    });
    expect(await deleteUserSwarmRecipe(store, "release-readiness", NOW + 120_000)).toEqual({
      deleted: false,
      id: "release-readiness",
    });

    // Enforce MAX_USER_RECIPES = 64
    for (let i = 0; i < MAX_USER_RECIPES; i += 1) {
      await saveUserSwarmRecipe(
        store,
        {
          id: `user-rec-${String(i).padStart(2, "0")}`,
          name: `Recipe ${i}`,
          topology: "fanout",
          variables: [{ name: "goal", description: "Goal", required: true }],
          goalTemplate: "Run {{goal}}",
        },
        NOW + i,
      );
    }
    expect(loadUserSwarmRecipes(store)).toHaveLength(MAX_USER_RECIPES);
    await expect(
      saveUserSwarmRecipe(
        store,
        {
          id: "user-rec-overflow",
          name: "Overflow",
          topology: "fanout",
          variables: [{ name: "goal", description: "Goal", required: true }],
          goalTemplate: "Run {{goal}}",
        },
        NOW + 1000,
      ),
    ).rejects.toThrow(RecipeValidationError);

    // Updating an existing recipe at cap still succeeds
    const updatedAtCap = await saveUserSwarmRecipe(
      store,
      {
        id: "user-rec-00",
        name: "Updated At Cap",
        topology: "fanout",
        variables: [{ name: "goal", description: "Goal", required: true }],
        goalTemplate: "Run {{goal}}",
      },
      NOW + 2000,
    );
    expect(updatedAtCap.name).toBe("Updated At Cap");

    // Corrupt recipes.json recovers gracefully
    fs.writeFileSync(store.recipesPath, "{corrupt json", { mode: 0o600 });
    expect(loadUserSwarmRecipes(store)).toEqual([]);

    // Symlinked recipes.json is rejected on load and save
    const decoy = path.join(home, "decoy.json");
    fs.writeFileSync(decoy, '{"schemaVersion":1,"recipes":[]}', { mode: 0o600 });
    fs.unlinkSync(store.recipesPath);
    fs.symlinkSync(decoy, store.recipesPath);

    expect(() => loadUserSwarmRecipes(store)).toThrow(/symlink/i);
    await expect(
      saveUserSwarmRecipe(
        store,
        {
          id: "sym-test",
          name: "Sym Test",
          topology: "fanout",
          variables: [{ name: "goal", description: "Goal", required: true }],
          goalTemplate: "Run {{goal}}",
        },
        NOW,
      ),
    ).rejects.toThrow(/symlink/i);
  });
});
