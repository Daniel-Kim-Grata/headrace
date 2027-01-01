import { assertSafeWorkspaceId } from "./hiveMemory.js";
import { assertSafeAccountId } from "./poolOps.js";
import {
  type HeadraceStore,
  assertNotSymlink,
  readJsonIfExists,
  writeJsonAtomic,
} from "./store.js";
import type {
  EffortLevel,
  ProviderKind,
  RoutingPreset,
  SwarmAgentRole,
  SwarmTopology,
  SwarmWorkerSpec,
  TaskClass,
  TaskWeight,
  TrustTier,
  WorkflowPackId,
} from "./types.js";
import { withVaultLock } from "./vaultLock.js";
import { WORKFLOW_PACKS } from "./workflows.js";

export const MAX_USER_RECIPES = 64;
export const MAX_RECIPE_WORKERS = 8;
export const MAX_RECIPE_VARIABLES = 16;
export const MAX_RECIPE_TEMPLATE_CHARS = 8_000;
export const MAX_RECIPE_VAR_VALUE_CHARS = 8_000;

const MAX_RECIPE_NAME_CHARS = 120;
const MAX_RECIPE_DESC_CHARS = 1_000;
const MAX_VAR_DESC_CHARS = 400;
const MAX_WORKER_TITLE_CHARS = 160;
const MAX_RECIPE_TAGS = 16;
const MAX_TAG_CHARS = 40;

export class RecipeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeValidationError";
  }
}

export class RecipeConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeConflictError";
  }
}

export class RecipeNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeNotFoundError";
  }
}

export interface SwarmRecipeVariable {
  name: string;
  description: string;
  required: boolean;
  defaultValue?: string;
}

export interface SwarmRecipeWorkerTemplate {
  id: string;
  role: SwarmAgentRole;
  title: string;
  promptTemplate: string;
  taskClass?: TaskClass;
  weight?: TaskWeight;
  dependsOn?: string[];
  preferredProvider?: ProviderKind;
  preferredModel?: string;
  preferredAccountId?: string;
  effort?: EffortLevel;
  readOnly?: boolean;
  crossFamilyReviewOf?: string;
}

export interface SwarmRecipe {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user";
  topology: SwarmTopology;
  preset: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  maxParallel?: number;
  fanoutCount?: number;
  debateRounds?: number;
  crossFamily: boolean;
  runSynthesizer: boolean;
  packId?: WorkflowPackId;
  variables: SwarmRecipeVariable[];
  goalTemplate: string;
  workers?: SwarmRecipeWorkerTemplate[];
  synthesizerPromptTemplate?: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SwarmRecipeSaveInput {
  id: string;
  name: string;
  description?: string;
  topology: SwarmTopology;
  preset?: RoutingPreset;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  maxParallel?: number;
  fanoutCount?: number;
  debateRounds?: number;
  crossFamily?: boolean;
  runSynthesizer?: boolean;
  packId?: WorkflowPackId;
  variables?: SwarmRecipeVariable[];
  goalTemplate: string;
  workers?: SwarmRecipeWorkerTemplate[];
  synthesizerPromptTemplate?: string;
  tags?: string[];
}

export interface CompiledSwarmRecipe {
  recipeId: string;
  recipeName: string;
  source: "builtin" | "user";
  resolvedVariables: Record<string, string>;
  swarmInput: {
    goal: string;
    topology: SwarmTopology;
    preset: RoutingPreset;
    workspaceId?: string;
    trustTier: TrustTier;
    requireZeroDataRetention: boolean;
    maxParallel?: number;
    fanoutCount?: number;
    debateRounds?: number;
    packId?: WorkflowPackId;
    crossFamily: boolean;
    runSynthesizer: boolean;
    workers?: SwarmWorkerSpec[];
    synthesizer?: {
      title: string;
      prompt: string;
      readOnly?: boolean;
    };
  };
}

interface PersistedUserRecipesFile {
  schemaVersion: 1;
  updatedAt: string;
  recipes: SwarmRecipe[];
}

const SAFE_RECIPE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SAFE_RECIPE_VAR_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const SAFE_WORKER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const SAFE_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;
const TEMPLATE_VAR_GLOBAL_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_-]{0,31})\s*\}\}/g;
const ANY_MUSTACHE_RE = /\{\{([^}]*)\}\}/g;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_HOST_PATH_KEYS = new Set(["cwd", "repoDir", "workspacePath"]);
const FORBIDDEN_EXEC_AND_PATH_KEYS = new Set([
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
  "__proto__",
  "constructor",
  "prototype",
]);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  "id",
  "name",
  "description",
  "source",
  "topology",
  "preset",
  "trustTier",
  "requireZeroDataRetention",
  "maxParallel",
  "fanoutCount",
  "debateRounds",
  "crossFamily",
  "runSynthesizer",
  "packId",
  "variables",
  "goalTemplate",
  "workers",
  "synthesizerPromptTemplate",
  "tags",
  "createdAt",
  "updatedAt",
]);

const ALLOWED_VARIABLE_KEYS = new Set(["name", "description", "required", "defaultValue"]);

const ALLOWED_WORKER_KEYS = new Set([
  "id",
  "role",
  "title",
  "promptTemplate",
  "taskClass",
  "weight",
  "dependsOn",
  "preferredProvider",
  "preferredModel",
  "preferredAccountId",
  "effort",
  "readOnly",
  "crossFamilyReviewOf",
]);

const VALID_TOPOLOGIES: ReadonlySet<SwarmTopology> = new Set([
  "dag",
  "fanout",
  "pipeline",
  "debate",
]);

const VALID_PRESETS: ReadonlySet<RoutingPreset> = new Set([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_TRUST_TIERS: ReadonlySet<TrustTier> = new Set(["public", "private", "regulated"]);

const VALID_ROLES: ReadonlySet<SwarmAgentRole> = new Set([
  "architect",
  "implementer",
  "reviewer",
  "qa",
  "researcher",
  "verifier",
  "synthesizer",
]);

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);

const VALID_PROVIDERS: ReadonlySet<ProviderKind> = new Set([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

const VALID_EFFORTS: ReadonlySet<EffortLevel> = new Set([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return value;
}

function cloneRecipe(recipe: SwarmRecipe): SwarmRecipe {
  return {
    schemaVersion: 1,
    id: recipe.id,
    name: recipe.name,
    description: recipe.description,
    source: recipe.source,
    topology: recipe.topology,
    preset: recipe.preset,
    ...(recipe.trustTier !== undefined ? { trustTier: recipe.trustTier } : {}),
    ...(recipe.requireZeroDataRetention !== undefined
      ? { requireZeroDataRetention: recipe.requireZeroDataRetention }
      : {}),
    ...(recipe.maxParallel !== undefined ? { maxParallel: recipe.maxParallel } : {}),
    ...(recipe.fanoutCount !== undefined ? { fanoutCount: recipe.fanoutCount } : {}),
    ...(recipe.debateRounds !== undefined ? { debateRounds: recipe.debateRounds } : {}),
    crossFamily: recipe.crossFamily,
    runSynthesizer: recipe.runSynthesizer,
    ...(recipe.packId !== undefined ? { packId: recipe.packId } : {}),
    variables: recipe.variables.map((v) => ({
      name: v.name,
      description: v.description,
      required: v.required,
      ...(v.defaultValue !== undefined ? { defaultValue: v.defaultValue } : {}),
    })),
    goalTemplate: recipe.goalTemplate,
    ...(recipe.workers !== undefined
      ? {
          workers: recipe.workers.map((w) => ({
            id: w.id,
            role: w.role,
            title: w.title,
            promptTemplate: w.promptTemplate,
            ...(w.taskClass !== undefined ? { taskClass: w.taskClass } : {}),
            ...(w.weight !== undefined ? { weight: w.weight } : {}),
            ...(w.dependsOn !== undefined ? { dependsOn: [...w.dependsOn] } : {}),
            ...(w.preferredProvider !== undefined
              ? { preferredProvider: w.preferredProvider }
              : {}),
            ...(w.preferredModel !== undefined ? { preferredModel: w.preferredModel } : {}),
            ...(w.preferredAccountId !== undefined
              ? { preferredAccountId: w.preferredAccountId }
              : {}),
            ...(w.effort !== undefined ? { effort: w.effort } : {}),
            ...(w.readOnly !== undefined ? { readOnly: w.readOnly } : {}),
            ...(w.crossFamilyReviewOf !== undefined
              ? { crossFamilyReviewOf: w.crossFamilyReviewOf }
              : {}),
          })),
        }
      : {}),
    ...(recipe.synthesizerPromptTemplate !== undefined
      ? { synthesizerPromptTemplate: recipe.synthesizerPromptTemplate }
      : {}),
    ...(recipe.tags !== undefined ? { tags: [...recipe.tags] } : {}),
    ...(recipe.createdAt !== undefined ? { createdAt: recipe.createdAt } : {}),
    ...(recipe.updatedAt !== undefined ? { updatedAt: recipe.updatedAt } : {}),
  };
}

export const BUILTIN_SWARM_RECIPES: readonly SwarmRecipe[] = deepFreeze<SwarmRecipe[]>([
  {
    schemaVersion: 1,
    id: "pr-adversarial-review",
    name: "PR Adversarial Review",
    description:
      "Three cross-family read-only specialists (behavior, security, test gaps) followed by a Judge synthesizing a deduplicated P0/P1/P2 verdict.",
    source: "builtin",
    topology: "fanout",
    preset: "quality_first",
    maxParallel: 3,
    crossFamily: true,
    runSynthesizer: true,
    variables: [
      {
        name: "goal",
        description: "Pull request, diff summary, or change scope to review",
        required: true,
      },
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
    ],
    goalTemplate: "Adversarial PR review for {{workspace}}: {{goal}}",
    workers: [
      {
        id: "behavior-reviewer",
        role: "reviewer",
        title: "Behavior & Concurrency Reviewer",
        taskClass: "adversarial_code_review",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Audit workspace '{{workspace}}' changes for functional bugs, edge cases, concurrency races, and backward-compatibility regressions. Cite concrete failure scenarios:\n\n{{goal}}",
      },
      {
        id: "security-reviewer",
        role: "reviewer",
        title: "Security, Auth & Privacy Reviewer",
        taskClass: "adversarial_code_review",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Audit workspace '{{workspace}}' changes for authentication/authorization bypasses, injection/XSS vectors, secret or PII leakage, and fail-closed invariants:\n\n{{goal}}",
      },
      {
        id: "test-gap-verifier",
        role: "verifier",
        title: "Test Gaps & Rollout Verifier",
        taskClass: "bug_triage_debugging",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Identify missing unit/integration tests, rollback hazards, and unverified failure modes for workspace '{{workspace}}':\n\n{{goal}}",
      },
    ],
    synthesizerPromptTemplate:
      "Synthesize the three specialist reviews for {{workspace}} into a deduplicated P0/P1/P2 severity verdict with concrete remediation actions for: {{goal}}",
    tags: ["review", "pr", "adversarial", "cross-family"],
  },
  {
    schemaVersion: 1,
    id: "architecture-debate",
    name: "Architecture Debate",
    description:
      "Two-round blind cross-family adversarial debate (3 debaters drafting independently, critiquing blindly, then judged for consensus & dissent).",
    source: "builtin",
    topology: "debate",
    preset: "quality_first",
    maxParallel: 3,
    fanoutCount: 3,
    debateRounds: 2,
    crossFamily: true,
    runSynthesizer: true,
    variables: [
      {
        name: "goal",
        description: "Architectural decision, trade-off, or system design question to debate",
        required: true,
      },
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
    ],
    goalTemplate: "Multi-round cross-family architecture debate for {{workspace}}: {{goal}}",
    synthesizerPromptTemplate:
      "Synthesize the multi-round blind cross-family architecture debate for {{workspace}} into a battle-tested consensus decision, trade-off matrix, and explicit dissent log for: {{goal}}",
    tags: ["architecture", "debate", "cross-family", "design"],
  },
  {
    schemaVersion: 1,
    id: "incident-root-cause",
    name: "Incident Root-Cause Analysis",
    description:
      "Four-stage ordered pipeline (triage -> root cause -> cross-family remediation challenge -> verification & rollback plan).",
    source: "builtin",
    topology: "pipeline",
    preset: "balanced",
    maxParallel: 2,
    crossFamily: true,
    runSynthesizer: true,
    variables: [
      {
        name: "goal",
        description: "Incident symptoms, timeline, logs summary, or failure report",
        required: true,
      },
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
    ],
    goalTemplate: "Incident root-cause investigation for {{workspace}}: {{goal}}",
    workers: [
      {
        id: "triage",
        role: "researcher",
        title: "Incident Triage & Signal Extraction",
        taskClass: "bug_triage_debugging",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Triage the incident in workspace '{{workspace}}'. Reconstruct the timeline, blast radius, failing invariants, and concrete evidence:\n\n{{goal}}",
      },
      {
        id: "root-cause",
        role: "architect",
        title: "Root-Cause Hypothesis & Remediation",
        taskClass: "architecture_planning",
        weight: "heavy",
        dependsOn: ["triage"],
        readOnly: true,
        promptTemplate:
          "Identify the underlying root cause and design a safe, minimal remediation for workspace '{{workspace}}':\n\n{{goal}}",
      },
      {
        id: "remediation-review",
        role: "reviewer",
        title: "Cross-Family Remediation Challenge",
        taskClass: "adversarial_code_review",
        weight: "medium",
        dependsOn: ["root-cause"],
        crossFamilyReviewOf: "root-cause",
        readOnly: true,
        promptTemplate:
          "Adversarially challenge the root-cause hypothesis and proposed remediation for workspace '{{workspace}}' to catch alternative causes, hidden regressions, or data hazards:\n\n{{goal}}",
      },
      {
        id: "verification-plan",
        role: "verifier",
        title: "Verification & Rollback Plan",
        taskClass: "bug_triage_debugging",
        weight: "medium",
        dependsOn: ["remediation-review"],
        readOnly: true,
        promptTemplate:
          "Produce a concrete post-fix verification checklist, monitoring alerts, and rollback triggers for workspace '{{workspace}}':\n\n{{goal}}",
      },
    ],
    tags: ["incident", "rca", "debugging", "pipeline"],
  },
  {
    schemaVersion: 1,
    id: "security-audit",
    name: "Security & Privacy Audit",
    description:
      "Three cross-family read-only security auditors (threat modeling, privacy/secrets/XSS, abuse/DoS/fail-closed) synthesized into a prioritized remediation plan.",
    source: "builtin",
    topology: "fanout",
    preset: "quality_first",
    maxParallel: 3,
    crossFamily: true,
    runSynthesizer: true,
    variables: [
      {
        name: "goal",
        description: "Service, endpoint, module, or threat surface to audit",
        required: true,
      },
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
    ],
    goalTemplate: "Security and privacy audit for {{workspace}}: {{goal}}",
    workers: [
      {
        id: "threat-modeler",
        role: "reviewer",
        title: "Threat Modeler (SSRF, Auth & Priv-Esc)",
        taskClass: "adversarial_code_review",
        weight: "heavy",
        readOnly: true,
        promptTemplate:
          "Perform threat modeling for workspace '{{workspace}}' focusing on SSRF, authentication, authorization, privilege escalation, and trust boundary violations:\n\n{{goal}}",
      },
      {
        id: "data-privacy-auditor",
        role: "reviewer",
        title: "Data Privacy, Secrets, FS & XSS Auditor",
        taskClass: "adversarial_code_review",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Audit workspace '{{workspace}}' for PII exposure, secret leakage, symlink or filesystem traversal, and XSS/template injection vectors:\n\n{{goal}}",
      },
      {
        id: "abuse-resilience-auditor",
        role: "verifier",
        title: "Abuse, DoS, Races & Fail-Closed Auditor",
        taskClass: "bug_triage_debugging",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Audit workspace '{{workspace}}' for resource exhaustion, race conditions, partial-write corruption, and fail-closed error handling:\n\n{{goal}}",
      },
    ],
    synthesizerPromptTemplate:
      "Consolidate all security audit findings for {{workspace}} into a prioritized remediation plan ordered by exploitability and impact for: {{goal}}",
    tags: ["security", "audit", "privacy", "cross-family"],
  },
  {
    schemaVersion: 1,
    id: "doc-spec-synthesis",
    name: "Doc & Spec Synthesis",
    description:
      "Three-stage pipeline (requirements research -> technical spec authoring -> cross-family adversarial editing) for implementation-ready specs.",
    source: "builtin",
    topology: "pipeline",
    preset: "balanced",
    maxParallel: 2,
    crossFamily: true,
    runSynthesizer: true,
    variables: [
      {
        name: "goal",
        description: "Feature, API contract, RFC, or documentation topic to specify",
        required: true,
      },
      {
        name: "workspace",
        description: "Safe workspace or repository identifier",
        required: false,
        defaultValue: "default-workspace",
      },
    ],
    goalTemplate: "Technical specification synthesis for {{workspace}}: {{goal}}",
    workers: [
      {
        id: "outline-research",
        role: "researcher",
        title: "Requirements & Context Research",
        taskClass: "architecture_planning",
        weight: "medium",
        readOnly: true,
        promptTemplate:
          "Extract scope, user requirements, invariants, interfaces, and open questions for workspace '{{workspace}}':\n\n{{goal}}",
      },
      {
        id: "spec-author",
        role: "architect",
        title: "Technical Specification Author",
        taskClass: "copy_and_scriptwriting",
        weight: "heavy",
        dependsOn: ["outline-research"],
        readOnly: true,
        promptTemplate:
          "Draft an implementation-ready technical specification with exact contracts, failure modes, security boundaries, and test matrix for workspace '{{workspace}}':\n\n{{goal}}",
      },
      {
        id: "adversarial-editor",
        role: "reviewer",
        title: "Cross-Family Adversarial Editor",
        taskClass: "adversarial_code_review",
        weight: "medium",
        dependsOn: ["spec-author"],
        crossFamilyReviewOf: "spec-author",
        readOnly: true,
        promptTemplate:
          "Adversarially edit the technical specification for workspace '{{workspace}}' to flag ambiguities, missing edge cases, contradictions, and unverified assumptions:\n\n{{goal}}",
      },
    ],
    tags: ["docs", "spec", "writing", "pipeline"],
  },
]);

const BUILTIN_RECIPE_IDS = new Set(BUILTIN_SWARM_RECIPES.map((r) => r.id));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedObjectKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_EXEC_AND_PATH_KEYS.has(key)) {
      throw new RecipeValidationError(`Forbidden key '${key}' in ${context}.`);
    }
    if (!allowedKeys.has(key)) {
      throw new RecipeValidationError(`Unknown key '${key}' in ${context}.`);
    }
  }
}

export function assertSafeRecipeId(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecipeValidationError(
      "Invalid recipe ID: expected 2..64 lowercase letters, digits, '-' or '_'.",
    );
  }
  const trimmed = raw.trim();
  if (!SAFE_RECIPE_ID_RE.test(trimmed) || FORBIDDEN_PROTO_KEYS.has(trimmed)) {
    throw new RecipeValidationError(
      "Invalid recipe ID: expected 2..64 lowercase letters, digits, '-' or '_'.",
    );
  }
  return trimmed;
}

export function assertSafeRecipeVarName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new RecipeValidationError("Invalid recipe variable name.");
  }
  const trimmed = raw.trim();
  if (
    !SAFE_RECIPE_VAR_RE.test(trimmed) ||
    FORBIDDEN_PROTO_KEYS.has(trimmed) ||
    FORBIDDEN_HOST_PATH_KEYS.has(trimmed)
  ) {
    throw new RecipeValidationError(`Invalid recipe variable name '${trimmed}'.`);
  }
  return trimmed;
}

export function extractTemplateVariables(template: string): string[] {
  if (typeof template !== "string" || !template) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  TEMPLATE_VAR_GLOBAL_RE.lastIndex = 0;
  for (let match = TEMPLATE_VAR_GLOBAL_RE.exec(template); match !== null; ) {
    const varName = match[1];
    if (varName && !seen.has(varName)) {
      seen.add(varName);
      ordered.push(varName);
    }
    match = TEMPLATE_VAR_GLOBAL_RE.exec(template);
  }
  return ordered;
}

/**
 * Single-pass safe `{{var}}` substitution (never re-scans substituted values, zero eval/shell).
 */
export function renderRecipeTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): string {
  if (typeof template !== "string") {
    throw new RecipeValidationError("Recipe template must be a string.");
  }
  return template.replace(TEMPLATE_VAR_GLOBAL_RE, (fullMatch, varName: string) => {
    if (Object.hasOwn(values, varName)) {
      return values[varName] ?? "";
    }
    return fullMatch;
  });
}

function validateTemplatePlaceholders(
  template: string,
  declaredVars: ReadonlySet<string>,
  fieldLabel: string,
): void {
  ANY_MUSTACHE_RE.lastIndex = 0;
  for (let match = ANY_MUSTACHE_RE.exec(template); match !== null; ) {
    const inner = (match[1] ?? "").trim();
    if (
      !SAFE_RECIPE_VAR_RE.test(inner) ||
      FORBIDDEN_PROTO_KEYS.has(inner) ||
      FORBIDDEN_HOST_PATH_KEYS.has(inner)
    ) {
      throw new RecipeValidationError(
        `Invalid template placeholder '{{${inner.slice(0, 48)}}}' in ${fieldLabel}.`,
      );
    }
    if (!declaredVars.has(inner)) {
      throw new RecipeValidationError(
        `Undeclared template variable '{{${inner}}}' in ${fieldLabel}; declare it in 'variables'.`,
      );
    }
    match = ANY_MUSTACHE_RE.exec(template);
  }
}

function validateSafeWorkspaceValue(raw: string, fieldLabel: string): string {
  try {
    return assertSafeWorkspaceId(raw);
  } catch (err) {
    throw new RecipeValidationError(
      `Invalid '${fieldLabel}': ${err instanceof Error ? err.message : "expected safe workspace ID."}`,
    );
  }
}

function validateSafeModelIdInRecipe(raw: unknown, fieldLabel: string): string {
  if (typeof raw !== "string") {
    throw new RecipeValidationError(`Field '${fieldLabel}' must be a string.`);
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !SAFE_MODEL_ID_RE.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.includes("@")
  ) {
    throw new RecipeValidationError(`Invalid model identifier in '${fieldLabel}'.`);
  }
  return trimmed;
}

function validateOptionalInt(
  raw: unknown,
  fieldLabel: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new RecipeValidationError(
      `Field '${fieldLabel}' must be an integer between ${min} and ${max}.`,
    );
  }
  return raw;
}

function validateOptionalBool(raw: unknown, fieldLabel: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new RecipeValidationError(`Field '${fieldLabel}' must be a boolean.`);
  }
  return raw;
}

function assertWorkerGraphAcyclic(workers: readonly SwarmRecipeWorkerTemplate[]): void {
  const byId = new Map<string, SwarmRecipeWorkerTemplate>();
  for (const w of workers) {
    byId.set(w.id, w);
  }

  for (const w of workers) {
    if (w.dependsOn) {
      for (const dep of w.dependsOn) {
        if (dep === w.id) {
          throw new RecipeValidationError(`Worker '${w.id}' cannot depend on itself.`);
        }
        if (!byId.has(dep)) {
          throw new RecipeValidationError(
            `Worker '${w.id}' references unknown dependency '${dep}' in 'dependsOn'.`,
          );
        }
      }
    }
    if (w.crossFamilyReviewOf !== undefined) {
      if (w.crossFamilyReviewOf === w.id) {
        throw new RecipeValidationError(
          `Worker '${w.id}' cannot set 'crossFamilyReviewOf' to itself.`,
        );
      }
      if (!byId.has(w.crossFamilyReviewOf)) {
        throw new RecipeValidationError(
          `Worker '${w.id}' references unknown worker '${w.crossFamilyReviewOf}' in 'crossFamilyReviewOf'.`,
        );
      }
    }
  }

  // 3-color DFS cycle check (0 = unvisited, 1 = visiting, 2 = visited) over dependsOn + crossFamilyReviewOf
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const cur = state.get(id) ?? 0;
    if (cur === 1) {
      throw new RecipeValidationError(`Cycle detected in recipe worker graph involving '${id}'.`);
    }
    if (cur === 2) return;
    state.set(id, 1);
    const worker = byId.get(id);
    if (worker) {
      const deps = new Set<string>(worker.dependsOn ?? []);
      if (worker.crossFamilyReviewOf) deps.add(worker.crossFamilyReviewOf);
      for (const dep of deps) {
        visit(dep);
      }
    }
    state.set(id, 2);
  };

  for (const w of workers) {
    visit(w.id);
  }
}

export function validateSwarmRecipeInput(raw: unknown): SwarmRecipe {
  if (!isPlainObject(raw)) {
    throw new RecipeValidationError("Swarm recipe must be a plain JSON object.");
  }
  assertAllowedObjectKeys(raw, ALLOWED_TOP_LEVEL_KEYS, "recipe");

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    throw new RecipeValidationError("Field 'schemaVersion' must be 1.");
  }
  if (raw.source !== undefined && raw.source !== "user" && raw.source !== "builtin") {
    throw new RecipeValidationError("Field 'source' must be 'user' or 'builtin'.");
  }

  const id = assertSafeRecipeId(raw.id);

  if (typeof raw.name !== "string") {
    throw new RecipeValidationError("Field 'name' must be a non-empty string.");
  }
  const name = raw.name.trim();
  if (!name || name.length > MAX_RECIPE_NAME_CHARS) {
    throw new RecipeValidationError(`Field 'name' must be 1..${MAX_RECIPE_NAME_CHARS} characters.`);
  }

  let description = "";
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new RecipeValidationError("Field 'description' must be a string.");
    }
    description = raw.description.trim();
    if (description.length > MAX_RECIPE_DESC_CHARS) {
      throw new RecipeValidationError(
        `Field 'description' must be <= ${MAX_RECIPE_DESC_CHARS} characters.`,
      );
    }
  }

  if (typeof raw.topology !== "string" || !VALID_TOPOLOGIES.has(raw.topology as SwarmTopology)) {
    throw new RecipeValidationError(
      `Field 'topology' must be one of: ${[...VALID_TOPOLOGIES].join(", ")}.`,
    );
  }
  const topology = raw.topology as SwarmTopology;

  let preset: RoutingPreset = "balanced";
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !VALID_PRESETS.has(raw.preset as RoutingPreset)) {
      throw new RecipeValidationError(
        `Field 'preset' must be one of: ${[...VALID_PRESETS].join(", ")}.`,
      );
    }
    preset = raw.preset as RoutingPreset;
  }

  let trustTier: TrustTier | undefined;
  if (raw.trustTier !== undefined) {
    if (typeof raw.trustTier !== "string" || !VALID_TRUST_TIERS.has(raw.trustTier as TrustTier)) {
      throw new RecipeValidationError(
        `Field 'trustTier' must be one of: ${[...VALID_TRUST_TIERS].join(", ")}.`,
      );
    }
    trustTier = raw.trustTier as TrustTier;
  }

  const requireZeroDataRetention = validateOptionalBool(
    raw.requireZeroDataRetention,
    "requireZeroDataRetention",
  );
  const maxParallel = validateOptionalInt(raw.maxParallel, "maxParallel", 1, MAX_RECIPE_WORKERS);
  const fanoutCount = validateOptionalInt(raw.fanoutCount, "fanoutCount", 1, MAX_RECIPE_WORKERS);
  const debateRounds = validateOptionalInt(raw.debateRounds, "debateRounds", 1, 4);
  if (debateRounds !== undefined && topology !== "debate") {
    throw new RecipeValidationError(
      "Field 'debateRounds' is only supported when topology is 'debate'.",
    );
  }

  const crossFamily = validateOptionalBool(raw.crossFamily, "crossFamily") ?? true;
  const runSynthesizer = validateOptionalBool(raw.runSynthesizer, "runSynthesizer") ?? true;

  let packId: WorkflowPackId | undefined;
  if (raw.packId !== undefined) {
    if (typeof raw.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, raw.packId)) {
      throw new RecipeValidationError(`Unknown workflow pack '${String(raw.packId)}' in 'packId'.`);
    }
    packId = raw.packId as WorkflowPackId;
  }

  if (typeof raw.goalTemplate !== "string") {
    throw new RecipeValidationError("Field 'goalTemplate' must be a non-empty string.");
  }
  const goalTemplate = raw.goalTemplate.trim();
  if (!goalTemplate || goalTemplate.length > MAX_RECIPE_TEMPLATE_CHARS) {
    throw new RecipeValidationError(
      `Field 'goalTemplate' must be 1..${MAX_RECIPE_TEMPLATE_CHARS} characters.`,
    );
  }

  let synthesizerPromptTemplate: string | undefined;
  if (raw.synthesizerPromptTemplate !== undefined) {
    if (typeof raw.synthesizerPromptTemplate !== "string") {
      throw new RecipeValidationError("Field 'synthesizerPromptTemplate' must be a string.");
    }
    const trimmedSynth = raw.synthesizerPromptTemplate.trim();
    if (trimmedSynth.length > MAX_RECIPE_TEMPLATE_CHARS) {
      throw new RecipeValidationError(
        `Field 'synthesizerPromptTemplate' must be <= ${MAX_RECIPE_TEMPLATE_CHARS} characters.`,
      );
    }
    if (trimmedSynth) {
      synthesizerPromptTemplate = trimmedSynth;
    }
  }

  // Variables validation
  const variables: SwarmRecipeVariable[] = [];
  const declaredVarNames = new Set<string>();
  if (raw.variables !== undefined) {
    if (!Array.isArray(raw.variables)) {
      throw new RecipeValidationError("Field 'variables' must be an array.");
    }
    if (raw.variables.length > MAX_RECIPE_VARIABLES) {
      throw new RecipeValidationError(
        `Field 'variables' exceeds maximum of ${MAX_RECIPE_VARIABLES} variables.`,
      );
    }
    for (let i = 0; i < raw.variables.length; i += 1) {
      const item = raw.variables[i];
      if (!isPlainObject(item)) {
        throw new RecipeValidationError(`Variable at index ${i} must be a plain object.`);
      }
      assertAllowedObjectKeys(item, ALLOWED_VARIABLE_KEYS, `variables[${i}]`);
      const varName = assertSafeRecipeVarName(item.name);
      if (declaredVarNames.has(varName)) {
        throw new RecipeValidationError(`Duplicate recipe variable '${varName}'.`);
      }
      declaredVarNames.add(varName);

      let varDesc = "";
      if (item.description !== undefined) {
        if (typeof item.description !== "string") {
          throw new RecipeValidationError(`Field 'variables[${i}].description' must be a string.`);
        }
        varDesc = item.description.trim();
        if (varDesc.length > MAX_VAR_DESC_CHARS) {
          throw new RecipeValidationError(
            `Field 'variables[${i}].description' must be <= ${MAX_VAR_DESC_CHARS} characters.`,
          );
        }
      }

      if (typeof item.required !== "boolean") {
        throw new RecipeValidationError(`Field 'variables[${i}].required' must be a boolean.`);
      }

      let defaultValue: string | undefined;
      if (item.defaultValue !== undefined) {
        if (typeof item.defaultValue !== "string") {
          throw new RecipeValidationError(`Field 'variables[${i}].defaultValue' must be a string.`);
        }
        if (item.defaultValue.length > MAX_RECIPE_VAR_VALUE_CHARS) {
          throw new RecipeValidationError(
            `Field 'variables[${i}].defaultValue' exceeds ${MAX_RECIPE_VAR_VALUE_CHARS} characters.`,
          );
        }
        if (varName === "workspace" && item.defaultValue !== "") {
          defaultValue = validateSafeWorkspaceValue(
            item.defaultValue,
            `variables[${i}].defaultValue`,
          );
        } else {
          defaultValue = item.defaultValue;
        }
      }

      variables.push({
        name: varName,
        description: varDesc,
        required: item.required,
        ...(defaultValue !== undefined ? { defaultValue } : {}),
      });
    }
  }

  // Validate goalTemplate & synthesizerPromptTemplate placeholders
  validateTemplatePlaceholders(goalTemplate, declaredVarNames, "goalTemplate");
  if (synthesizerPromptTemplate !== undefined) {
    validateTemplatePlaceholders(
      synthesizerPromptTemplate,
      declaredVarNames,
      "synthesizerPromptTemplate",
    );
  }

  // Workers validation
  let workers: SwarmRecipeWorkerTemplate[] | undefined;
  if (raw.workers !== undefined) {
    if (!Array.isArray(raw.workers)) {
      throw new RecipeValidationError("Field 'workers' must be an array.");
    }
    if (raw.workers.length === 0 || raw.workers.length > MAX_RECIPE_WORKERS) {
      throw new RecipeValidationError(
        `Field 'workers' must contain between 1 and ${MAX_RECIPE_WORKERS} workers.`,
      );
    }
    const seenWorkerIds = new Set<string>();
    const parsedWorkers: SwarmRecipeWorkerTemplate[] = [];

    for (let i = 0; i < raw.workers.length; i += 1) {
      const item = raw.workers[i];
      if (!isPlainObject(item)) {
        throw new RecipeValidationError(`Worker at index ${i} must be a plain object.`);
      }
      assertAllowedObjectKeys(item, ALLOWED_WORKER_KEYS, `workers[${i}]`);

      if (typeof item.id !== "string") {
        throw new RecipeValidationError(`Field 'workers[${i}].id' must be a string.`);
      }
      const workerId = item.id.trim();
      if (!SAFE_WORKER_ID_RE.test(workerId) || FORBIDDEN_PROTO_KEYS.has(workerId)) {
        throw new RecipeValidationError(`Invalid worker ID '${workerId}' at workers[${i}].`);
      }
      if (seenWorkerIds.has(workerId)) {
        throw new RecipeValidationError(`Duplicate worker ID '${workerId}' in recipe.`);
      }
      seenWorkerIds.add(workerId);

      if (typeof item.role !== "string" || !VALID_ROLES.has(item.role as SwarmAgentRole)) {
        throw new RecipeValidationError(
          `Invalid role '${String(item.role)}' at workers[${i}]; expected one of: ${[...VALID_ROLES].join(", ")}.`,
        );
      }
      const role = item.role as SwarmAgentRole;

      if (typeof item.title !== "string") {
        throw new RecipeValidationError(`Field 'workers[${i}].title' must be a string.`);
      }
      const title = item.title.trim();
      if (!title || title.length > MAX_WORKER_TITLE_CHARS) {
        throw new RecipeValidationError(
          `Field 'workers[${i}].title' must be 1..${MAX_WORKER_TITLE_CHARS} characters.`,
        );
      }

      if (typeof item.promptTemplate !== "string") {
        throw new RecipeValidationError(`Field 'workers[${i}].promptTemplate' must be a string.`);
      }
      const promptTemplate = item.promptTemplate.trim();
      if (!promptTemplate || promptTemplate.length > MAX_RECIPE_TEMPLATE_CHARS) {
        throw new RecipeValidationError(
          `Field 'workers[${i}].promptTemplate' must be 1..${MAX_RECIPE_TEMPLATE_CHARS} characters.`,
        );
      }
      validateTemplatePlaceholders(
        promptTemplate,
        declaredVarNames,
        `workers[${i}].promptTemplate`,
      );

      let taskClass: TaskClass | undefined;
      if (item.taskClass !== undefined) {
        if (
          typeof item.taskClass !== "string" ||
          !VALID_TASK_CLASSES.has(item.taskClass as TaskClass)
        ) {
          throw new RecipeValidationError(
            `Invalid taskClass '${String(item.taskClass)}' at workers[${i}].`,
          );
        }
        taskClass = item.taskClass as TaskClass;
      }

      let weight: TaskWeight | undefined;
      if (item.weight !== undefined) {
        if (typeof item.weight !== "string" || !VALID_WEIGHTS.has(item.weight as TaskWeight)) {
          throw new RecipeValidationError(
            `Invalid weight '${String(item.weight)}' at workers[${i}].`,
          );
        }
        weight = item.weight as TaskWeight;
      }

      let dependsOn: string[] | undefined;
      if (item.dependsOn !== undefined) {
        if (!Array.isArray(item.dependsOn)) {
          throw new RecipeValidationError(`Field 'workers[${i}].dependsOn' must be an array.`);
        }
        const dedupedDeps: string[] = [];
        const depSeen = new Set<string>();
        for (const depRaw of item.dependsOn) {
          if (typeof depRaw !== "string" || !depRaw.trim()) {
            throw new RecipeValidationError(
              `Field 'workers[${i}].dependsOn' must contain non-empty worker IDs.`,
            );
          }
          const dep = depRaw.trim();
          if (!depSeen.has(dep)) {
            depSeen.add(dep);
            dedupedDeps.push(dep);
          }
        }
        if (dedupedDeps.length > 0) {
          dependsOn = dedupedDeps;
        }
      }

      let preferredProvider: ProviderKind | undefined;
      if (item.preferredProvider !== undefined) {
        if (
          typeof item.preferredProvider !== "string" ||
          !VALID_PROVIDERS.has(item.preferredProvider as ProviderKind)
        ) {
          throw new RecipeValidationError(
            `Invalid preferredProvider '${String(item.preferredProvider)}' at workers[${i}].`,
          );
        }
        preferredProvider = item.preferredProvider as ProviderKind;
      }

      const preferredModel =
        item.preferredModel !== undefined
          ? validateSafeModelIdInRecipe(item.preferredModel, `workers[${i}].preferredModel`)
          : undefined;

      let preferredAccountId: string | undefined;
      if (item.preferredAccountId !== undefined) {
        if (typeof item.preferredAccountId !== "string") {
          throw new RecipeValidationError(
            `Field 'workers[${i}].preferredAccountId' must be a string.`,
          );
        }
        try {
          preferredAccountId = assertSafeAccountId(item.preferredAccountId);
        } catch (err) {
          throw new RecipeValidationError(
            `Invalid 'workers[${i}].preferredAccountId': ${err instanceof Error ? err.message : "invalid account ID."}`,
          );
        }
      }

      let effort: EffortLevel | undefined;
      if (item.effort !== undefined) {
        if (typeof item.effort !== "string" || !VALID_EFFORTS.has(item.effort as EffortLevel)) {
          throw new RecipeValidationError(
            `Invalid effort '${String(item.effort)}' at workers[${i}].`,
          );
        }
        effort = item.effort as EffortLevel;
      }

      const readOnly = validateOptionalBool(item.readOnly, `workers[${i}].readOnly`);

      let crossFamilyReviewOf: string | undefined;
      if (item.crossFamilyReviewOf !== undefined) {
        if (typeof item.crossFamilyReviewOf !== "string" || !item.crossFamilyReviewOf.trim()) {
          throw new RecipeValidationError(
            `Field 'workers[${i}].crossFamilyReviewOf' must be a non-empty worker ID.`,
          );
        }
        crossFamilyReviewOf = item.crossFamilyReviewOf.trim();
      }

      parsedWorkers.push({
        id: workerId,
        role,
        title,
        promptTemplate,
        ...(taskClass !== undefined ? { taskClass } : {}),
        ...(weight !== undefined ? { weight } : {}),
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        ...(preferredProvider !== undefined ? { preferredProvider } : {}),
        ...(preferredModel !== undefined ? { preferredModel } : {}),
        ...(preferredAccountId !== undefined ? { preferredAccountId } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
        ...(crossFamilyReviewOf !== undefined ? { crossFamilyReviewOf } : {}),
      });
    }

    assertWorkerGraphAcyclic(parsedWorkers);
    workers = parsedWorkers;
  }

  // Tags validation
  let tags: string[] | undefined;
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      throw new RecipeValidationError("Field 'tags' must be an array of strings.");
    }
    if (raw.tags.length > MAX_RECIPE_TAGS) {
      throw new RecipeValidationError(`Field 'tags' exceeds maximum of ${MAX_RECIPE_TAGS} tags.`);
    }
    const cleanTags: string[] = [];
    const seenTags = new Set<string>();
    for (const rawTag of raw.tags) {
      if (typeof rawTag !== "string") {
        throw new RecipeValidationError("Field 'tags' must contain only strings.");
      }
      const trimmedTag = rawTag.trim().toLowerCase();
      if (!trimmedTag || trimmedTag.length > MAX_TAG_CHARS || !SAFE_TAG_RE.test(trimmedTag)) {
        throw new RecipeValidationError(
          `Invalid tag '${trimmedTag.slice(0, 48)}' in recipe 'tags'.`,
        );
      }
      if (!seenTags.has(trimmedTag)) {
        seenTags.add(trimmedTag);
        cleanTags.push(trimmedTag);
      }
    }
    if (cleanTags.length > 0) {
      tags = cleanTags;
    }
  }

  let createdAt: string | undefined;
  if (raw.createdAt !== undefined) {
    if (typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt))) {
      throw new RecipeValidationError("Field 'createdAt' must be a valid ISO timestamp.");
    }
    createdAt = raw.createdAt;
  }

  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined) {
    if (typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) {
      throw new RecipeValidationError("Field 'updatedAt' must be a valid ISO timestamp.");
    }
    updatedAt = raw.updatedAt;
  }

  return {
    schemaVersion: 1,
    id,
    name,
    description,
    source: "user",
    topology,
    preset,
    ...(trustTier !== undefined ? { trustTier } : {}),
    ...(requireZeroDataRetention !== undefined ? { requireZeroDataRetention } : {}),
    ...(maxParallel !== undefined ? { maxParallel } : {}),
    ...(fanoutCount !== undefined ? { fanoutCount } : {}),
    ...(debateRounds !== undefined ? { debateRounds } : {}),
    crossFamily,
    runSynthesizer,
    ...(packId !== undefined ? { packId } : {}),
    variables,
    goalTemplate,
    ...(workers !== undefined ? { workers } : {}),
    ...(synthesizerPromptTemplate !== undefined ? { synthesizerPromptTemplate } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function compileSwarmRecipe(
  recipe: SwarmRecipe,
  vars?: Readonly<Record<string, string>>,
  overrides?: {
    preset?: RoutingPreset;
    workspaceId?: string;
    trustTier?: TrustTier;
    requireZeroDataRetention?: boolean;
    maxParallel?: number;
    debateRounds?: number;
  },
): CompiledSwarmRecipe {
  const safeVars: Record<string, string> = Object.create(null);
  if (vars !== undefined) {
    if (!isPlainObject(vars)) {
      throw new RecipeValidationError("Recipe variables must be a plain key-value string object.");
    }
    for (const key of Object.getOwnPropertyNames(vars)) {
      if (FORBIDDEN_PROTO_KEYS.has(key) || FORBIDDEN_HOST_PATH_KEYS.has(key)) {
        throw new RecipeValidationError(`Forbidden variable key '${key}'.`);
      }
      assertSafeRecipeVarName(key);
      const val = vars[key];
      if (typeof val !== "string") {
        throw new RecipeValidationError(`Recipe variable '${key}' must be a string.`);
      }
      if (val.length > MAX_RECIPE_VAR_VALUE_CHARS) {
        throw new RecipeValidationError(
          `Recipe variable '${key}' exceeds ${MAX_RECIPE_VAR_VALUE_CHARS} characters.`,
        );
      }
      safeVars[key] = val;
    }
  }

  // Validate overrides
  let overridePreset: RoutingPreset | undefined;
  if (overrides?.preset !== undefined) {
    if (!VALID_PRESETS.has(overrides.preset)) {
      throw new RecipeValidationError(`Invalid preset override '${String(overrides.preset)}'.`);
    }
    overridePreset = overrides.preset;
  }

  let overrideWorkspaceId: string | undefined;
  if (overrides?.workspaceId !== undefined) {
    if (typeof overrides.workspaceId !== "string") {
      throw new RecipeValidationError("Override 'workspaceId' must be a string.");
    }
    overrideWorkspaceId = validateSafeWorkspaceValue(overrides.workspaceId, "workspaceId");
  }

  let overrideTrustTier: TrustTier | undefined;
  if (overrides?.trustTier !== undefined) {
    if (!VALID_TRUST_TIERS.has(overrides.trustTier)) {
      throw new RecipeValidationError(
        `Invalid trustTier override '${String(overrides.trustTier)}'.`,
      );
    }
    overrideTrustTier = overrides.trustTier;
  }

  let overrideZdr: boolean | undefined;
  if (overrides?.requireZeroDataRetention !== undefined) {
    if (typeof overrides.requireZeroDataRetention !== "boolean") {
      throw new RecipeValidationError("Override 'requireZeroDataRetention' must be a boolean.");
    }
    overrideZdr = overrides.requireZeroDataRetention;
  }

  const overrideMaxParallel = validateOptionalInt(
    overrides?.maxParallel,
    "maxParallel",
    1,
    MAX_RECIPE_WORKERS,
  );
  const overrideDebateRounds = validateOptionalInt(overrides?.debateRounds, "debateRounds", 1, 4);
  if (overrideDebateRounds !== undefined && recipe.topology !== "debate") {
    throw new RecipeValidationError(
      "Override 'debateRounds' is only supported when recipe topology is 'debate'.",
    );
  }

  // Validate explicit vars.workspace even if the recipe doesn't declare a `workspace` variable
  if (Object.hasOwn(safeVars, "workspace")) {
    const explicitWorkspace = safeVars.workspace;
    if (explicitWorkspace !== undefined && explicitWorkspace !== "") {
      safeVars.workspace = validateSafeWorkspaceValue(explicitWorkspace, "workspace");
      if (overrideWorkspaceId !== undefined && safeVars.workspace !== overrideWorkspaceId) {
        throw new RecipeValidationError(
          `Conflicting workspace values: vars.workspace ('${safeVars.workspace}') does not match workspaceId override ('${overrideWorkspaceId}').`,
        );
      }
    }
  }

  const resolvedVariables: Record<string, string> = {};
  for (const decl of recipe.variables) {
    let rawVal: string | undefined;
    if (Object.hasOwn(safeVars, decl.name) && safeVars[decl.name] !== "") {
      rawVal = safeVars[decl.name];
    } else if (decl.name === "workspace" && overrideWorkspaceId !== undefined) {
      rawVal = overrideWorkspaceId;
    } else if (decl.defaultValue !== undefined) {
      rawVal = decl.defaultValue;
    }

    if (rawVal === undefined || (decl.required && !rawVal.trim())) {
      if (decl.required) {
        throw new RecipeValidationError(`Missing required recipe variable '${decl.name}'.`);
      }
      rawVal = "";
    }

    if (decl.name === "workspace" && rawVal !== "") {
      rawVal = validateSafeWorkspaceValue(rawVal, "workspace");
    }
    resolvedVariables[decl.name] = rawVal;
  }

  const goal = renderRecipeTemplate(recipe.goalTemplate, resolvedVariables).trim();
  if (!goal) {
    throw new RecipeValidationError("Compiled recipe goal cannot be empty.");
  }

  const compiledWorkers: SwarmWorkerSpec[] | undefined =
    recipe.workers && recipe.workers.length > 0
      ? recipe.workers.map((w) => ({
          id: w.id,
          role: w.role,
          title: w.title,
          prompt: renderRecipeTemplate(w.promptTemplate, resolvedVariables),
          ...(w.taskClass !== undefined ? { taskClass: w.taskClass } : {}),
          ...(w.weight !== undefined ? { weight: w.weight } : {}),
          ...(w.dependsOn && w.dependsOn.length > 0 ? { dependsOn: [...w.dependsOn] } : {}),
          ...(w.preferredProvider !== undefined ? { preferredProvider: w.preferredProvider } : {}),
          ...(w.preferredModel !== undefined ? { preferredModel: w.preferredModel } : {}),
          ...(w.preferredAccountId !== undefined
            ? { preferredAccountId: w.preferredAccountId }
            : {}),
          ...(w.effort !== undefined ? { effort: w.effort } : {}),
          ...(w.readOnly !== undefined ? { readOnly: w.readOnly } : {}),
          ...(w.crossFamilyReviewOf !== undefined
            ? { crossFamilyReviewOf: w.crossFamilyReviewOf }
            : {}),
        }))
      : undefined;

  const compiledSynthesizer =
    recipe.synthesizerPromptTemplate && recipe.runSynthesizer !== false
      ? {
          title: `${recipe.name} Judge`,
          prompt: renderRecipeTemplate(recipe.synthesizerPromptTemplate, resolvedVariables),
          readOnly: true,
        }
      : undefined;

  const effectiveWorkspaceId =
    overrideWorkspaceId ??
    (resolvedVariables.workspace && resolvedVariables.workspace.length > 0
      ? resolvedVariables.workspace
      : safeVars.workspace && safeVars.workspace.length > 0
        ? safeVars.workspace
        : undefined);

  const effectiveMaxParallel = overrideMaxParallel ?? recipe.maxParallel;
  const effectiveDebateRounds =
    recipe.topology === "debate" ? (overrideDebateRounds ?? recipe.debateRounds) : undefined;

  return {
    recipeId: recipe.id,
    recipeName: recipe.name,
    source: recipe.source,
    resolvedVariables,
    swarmInput: {
      goal,
      topology: recipe.topology,
      preset: overridePreset ?? recipe.preset,
      ...(effectiveWorkspaceId !== undefined ? { workspaceId: effectiveWorkspaceId } : {}),
      trustTier: overrideTrustTier ?? recipe.trustTier ?? "private",
      requireZeroDataRetention: overrideZdr ?? recipe.requireZeroDataRetention ?? false,
      ...(effectiveMaxParallel !== undefined ? { maxParallel: effectiveMaxParallel } : {}),
      ...(recipe.fanoutCount !== undefined ? { fanoutCount: recipe.fanoutCount } : {}),
      ...(effectiveDebateRounds !== undefined ? { debateRounds: effectiveDebateRounds } : {}),
      ...(recipe.packId !== undefined ? { packId: recipe.packId } : {}),
      crossFamily: recipe.crossFamily,
      runSynthesizer: recipe.runSynthesizer,
      ...(compiledWorkers !== undefined ? { workers: compiledWorkers } : {}),
      ...(compiledSynthesizer !== undefined ? { synthesizer: compiledSynthesizer } : {}),
    },
  };
}

export function loadUserSwarmRecipes(store: HeadraceStore): SwarmRecipe[] {
  assertNotSymlink(store.homeDir);
  assertNotSymlink(store.recipesPath);

  let raw: unknown;
  try {
    raw = readJsonIfExists<unknown>(store.recipesPath, null);
  } catch (err) {
    if (err instanceof SyntaxError) return [];
    throw err;
  }

  if (!isPlainObject(raw)) return [];
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.recipes)) return [];

  const valid: SwarmRecipe[] = [];
  const seen = new Set<string>();
  for (const item of raw.recipes) {
    if (valid.length >= MAX_USER_RECIPES) break;
    try {
      const validated = validateSwarmRecipeInput(item);
      if (BUILTIN_RECIPE_IDS.has(validated.id) || seen.has(validated.id)) {
        continue;
      }
      seen.add(validated.id);
      valid.push({ ...validated, source: "user" });
    } catch {
      // Skip malformed persisted user entries gracefully.
    }
  }
  return valid;
}

export function listSwarmRecipes(store: HeadraceStore): SwarmRecipe[] {
  return [...BUILTIN_SWARM_RECIPES.map(cloneRecipe), ...loadUserSwarmRecipes(store)];
}

export function getSwarmRecipe(store: HeadraceStore, recipeId: string): SwarmRecipe | null {
  const safeId = assertSafeRecipeId(recipeId);
  const builtin = BUILTIN_SWARM_RECIPES.find((r) => r.id === safeId);
  if (builtin) return cloneRecipe(builtin);
  const userRecipes = loadUserSwarmRecipes(store);
  const found = userRecipes.find((r) => r.id === safeId);
  return found ? cloneRecipe(found) : null;
}

export async function saveUserSwarmRecipe(
  store: HeadraceStore,
  rawInput: unknown,
  nowMs = Date.now(),
): Promise<SwarmRecipe> {
  const validated = validateSwarmRecipeInput(rawInput);
  if (BUILTIN_RECIPE_IDS.has(validated.id)) {
    throw new RecipeConflictError(
      `Cannot overwrite immutable built-in recipe '${validated.id}'. Save under a new recipe ID instead.`,
    );
  }

  store.initDirs();
  return withVaultLock(store.locksDir, "swarm-recipes", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.recipesPath);

    const existing = loadUserSwarmRecipes(store);
    const existingIdx = existing.findIndex((r) => r.id === validated.id);
    if (existingIdx < 0 && existing.length >= MAX_USER_RECIPES) {
      throw new RecipeValidationError(
        `Maximum of ${MAX_USER_RECIPES} user recipes reached; delete an unused recipe before saving another.`,
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const prior = existingIdx >= 0 ? existing[existingIdx] : undefined;
    const saved: SwarmRecipe = {
      ...validated,
      source: "user",
      createdAt: prior?.createdAt ?? validated.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    const nextRecipes =
      existingIdx >= 0
        ? existing.map((r, i) => (i === existingIdx ? saved : r))
        : [...existing, saved];
    nextRecipes.sort((a, b) => a.id.localeCompare(b.id));

    const filePayload: PersistedUserRecipesFile = {
      schemaVersion: 1,
      updatedAt: nowIso,
      recipes: nextRecipes,
    };
    writeJsonAtomic(store.recipesPath, filePayload);
    return cloneRecipe(saved);
  });
}

export async function deleteUserSwarmRecipe(
  store: HeadraceStore,
  recipeId: string,
  nowMs = Date.now(),
): Promise<{ deleted: boolean; id: string }> {
  const safeId = assertSafeRecipeId(recipeId);
  if (BUILTIN_RECIPE_IDS.has(safeId)) {
    throw new RecipeValidationError(`Cannot delete immutable built-in recipe '${safeId}'.`);
  }

  store.initDirs();
  return withVaultLock(store.locksDir, "swarm-recipes", async () => {
    assertNotSymlink(store.homeDir);
    assertNotSymlink(store.recipesPath);

    const existing = loadUserSwarmRecipes(store);
    const remaining = existing.filter((r) => r.id !== safeId);
    if (remaining.length === existing.length) {
      return { deleted: false, id: safeId };
    }

    const filePayload: PersistedUserRecipesFile = {
      schemaVersion: 1,
      updatedAt: new Date(nowMs).toISOString(),
      recipes: remaining,
    };
    writeJsonAtomic(store.recipesPath, filePayload);
    return { deleted: true, id: safeId };
  });
}

export function formatRecipesTable(recipes: readonly SwarmRecipe[]): string {
  if (recipes.length === 0) {
    return "No swarm recipes found.";
  }

  const lines: string[] = [
    `HEADRACE SWARM RECIPES (${recipes.length} total)`,
    "─".repeat(104),
    `${"ID".padEnd(24)} ${"SOURCE".padEnd(9)} ${"TOPOLOGY".padEnd(10)} ${"PRESET".padEnd(14)} ${"WORKERS".padEnd(8)} ${"VARS".padEnd(6)} NAME`,
  ];

  for (const r of recipes) {
    const workerCount =
      r.workers && r.workers.length > 0
        ? String(r.workers.length)
        : r.topology === "debate"
          ? `${r.fanoutCount ?? 3}x${r.debateRounds ?? 2}`
          : "auto";
    lines.push(
      `${r.id.slice(0, 23).padEnd(24)} ${r.source.padEnd(9)} ${r.topology.padEnd(10)} ${r.preset.padEnd(14)} ${workerCount.padEnd(8)} ${String(r.variables.length).padEnd(6)} ${r.name}`,
    );
  }
  return lines.join("\n");
}

export function formatRecipeDetail(recipe: SwarmRecipe): string {
  const lines: string[] = [
    `SWARM RECIPE: ${recipe.name} (${recipe.id})`,
    "═".repeat(88),
    `  Source:        ${recipe.source}`,
    `  Topology:      ${recipe.topology}${recipe.debateRounds !== undefined ? ` (${recipe.debateRounds} rounds)` : ""}${recipe.fanoutCount !== undefined ? ` · fanout=${recipe.fanoutCount}` : ""}`,
    `  Preset:        ${recipe.preset}`,
    `  Parallelism:   ${recipe.maxParallel ?? "auto"} · Cross-Family: ${recipe.crossFamily ? "yes" : "no"} · Synthesizer: ${recipe.runSynthesizer ? "yes" : "no"}`,
  ];
  if (recipe.trustTier || recipe.requireZeroDataRetention) {
    lines.push(
      `  Governance:    trustTier=${recipe.trustTier ?? "private"} · ZDR=${recipe.requireZeroDataRetention ? "required" : "optional"}`,
    );
  }
  if (recipe.packId) {
    lines.push(`  Workflow Pack: ${recipe.packId}`);
  }
  if (recipe.tags && recipe.tags.length > 0) {
    lines.push(`  Tags:          ${recipe.tags.join(", ")}`);
  }
  if (recipe.description) {
    lines.push(`  Description:   ${recipe.description}`);
  }
  lines.push("");
  lines.push(`Goal Template:\n  ${recipe.goalTemplate}`);

  lines.push("");
  if (recipe.variables.length === 0) {
    lines.push("Variables: (none)");
  } else {
    lines.push(`Variables (${recipe.variables.length}):`);
    for (const v of recipe.variables) {
      const reqTag = v.required ? "required" : "optional";
      const defPart = v.defaultValue !== undefined ? `, default="${v.defaultValue}"` : "";
      lines.push(
        `  • {{${v.name}}} (${reqTag}${defPart})${v.description ? ` — ${v.description}` : ""}`,
      );
    }
  }

  if (recipe.workers && recipe.workers.length > 0) {
    lines.push("");
    lines.push(`Workers (${recipe.workers.length}):`);
    for (const w of recipe.workers) {
      const extras: string[] = [];
      if (w.taskClass) extras.push(`class=${w.taskClass}`);
      if (w.dependsOn && w.dependsOn.length > 0)
        extras.push(`dependsOn=[${w.dependsOn.join(",")}]`);
      if (w.crossFamilyReviewOf) extras.push(`crossFamilyReviewOf=${w.crossFamilyReviewOf}`);
      if (w.readOnly) extras.push("readOnly");
      const meta = extras.length > 0 ? ` (${extras.join(", ")})` : "";
      lines.push(`  • ${w.id.padEnd(24)} [${w.role}] ${w.title}${meta}`);
    }
  }

  if (recipe.synthesizerPromptTemplate) {
    lines.push("");
    lines.push(`Synthesizer Prompt Template:\n  ${recipe.synthesizerPromptTemplate}`);
  }

  return lines.join("\n");
}
