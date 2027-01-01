import os from "node:os";
import path from "node:path";
import { assertSafeModelId } from "@headrace/adapters";
import {
  type AccountRecord,
  type AuthBroker,
  type AutoSyncStatus,
  type ComposedPlan,
  type ConsolidationCompleter,
  type CustomModelCatalogConfig,
  HEADRACE_VERSION,
  HIVE_LEASE_MODES,
  HIVE_RECORD_KINDS,
  HIVE_SIGNAL_KINDS,
  HandoffSessionNotFoundError,
  type HeadraceStore,
  HiveCoordinationStore,
  type HiveLeaseMode,
  type HiveMemoryStore,
  HiveNotFoundError,
  type HiveRecord,
  type HiveRecordKind,
  type HiveScope,
  type HiveScopeLease,
  type HiveSignal,
  type HiveSignalKind,
  type HiveSourceOrigin,
  HiveValidationError,
  type HiveVerificationStatus,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  type ModelFamily,
  type ProviderKind,
  type QuotaReservationBook,
  QuotaTrajectoryTracker,
  type RadarReport,
  type RoutingPreset,
  type SwarmRunRecord,
  type SwarmTopology,
  type SwarmWorkerSpec,
  type TaskClass,
  type TaskWeight,
  type TrafficClass,
  type TrustTier,
  VaultLockTimeoutError,
  WORKFLOW_PACKS,
  type WorkflowPackId,
  assertSafeAccountId,
  assertSafeRecipeId,
  assertSafeRecordId,
  assertSafeWorkspaceId,
  auditStoreLedger,
  buildHandoffCapsule,
  buildUsageReportPayload,
  collectHostInfraHealth,
  collectLocalTelemetry,
  compileSwarmRecipe,
  composeGoal,
  computeAccountSpilloverUrgency,
  computeCurrentSpendFromStore,
  computePoolRunwayReport,
  consolidateHiveMemory,
  extractSafeRepoName,
  getSwarmRecipe,
  loadGuardrailsConfig,
  lookupModelSpec,
  normalizePlanGroup,
  parseSafeRepoFilter,
  parseVirtualModelAlias,
  projectSafeInfraHealth,
  redactLocalPathsInTelemetryText,
  routeTask,
  sanitizeSafeRepoName,
  scrubSensitiveTelemetryText,
  summarizePoolSpillover,
  summarizeStoreLedger,
} from "@headrace/core";
import {
  type HostHeadroomSnapshot,
  type SwarmDryRunPlan,
  assertSafeSwarmId,
  evaluateHostHeadroom,
  executeSwarm,
  probeHostHeadroom,
} from "@headrace/sandboxes";
import {
  type AlertService,
  AlertsMcpParamError,
  HEADRACE_ALERTS_MCP_TOOL,
  handleAlertsMcpCall,
} from "./alertService.js";
import { type ArenaService, HEADRACE_ARENA_MCP_TOOL, handleArenaMcpCall } from "./arenaService.js";
import type { GuardrailsService } from "./guardrailsService.js";
import {
  HEADRACE_SESSION_HANDOFF_MCP_TOOL,
  type HandoffService,
  SessionHandoffMcpParamError,
  handleSessionHandoffMcpCall,
} from "./handoffService.js";
import {
  HEADRACE_HISTORY_MCP_TOOL,
  HistoryMcpParamError,
  type HistoryService,
  handleHistoryMcpCall,
} from "./historyService.js";

export interface SanitizedHostHeadroomReport {
  snapshot: Omit<HostHeadroomSnapshot, "diskPath">;
  evaluation: {
    admitted: boolean;
    reasons: string[];
  };
}

export type HiveLiveEvent =
  | { type: "hive_signal"; workspaceId: string; signal: HiveSignal }
  | {
      type: "hive_lease";
      action: "claimed" | "renewed" | "released";
      workspaceId: string;
      lease?: HiveScopeLease;
      leaseId?: string;
      quarantined?: boolean;
      trustTier?: TrustTier;
      requireZeroDataRetention?: boolean;
    }
  | {
      type: "hive_blackboard";
      action: "posted" | "promoted" | "rejected";
      workspaceId: string;
      record: HiveRecord;
    };

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpSwarmStartInput {
  goal: string;
  topology: SwarmTopology;
  preset: RoutingPreset;
  workspaceId?: string;
  packId?: WorkflowPackId;
  maxParallel?: number;
  fanoutCount?: number;
  rounds?: number;
  tasks?: string[];
  workers?: SwarmWorkerSpec[];
  synthesizer?: {
    title: string;
    prompt: string;
    readOnly?: boolean;
  };
  crossFamily: boolean;
  runSynthesizer: boolean;
  judgeModel?: string;
  judgeAccountId?: string;
  trustTier: TrustTier;
  requireZeroDataRetention: boolean;
  dryRun: boolean;
}

export interface McpContext {
  accounts: AccountRecord[];
  authBroker: AuthBroker;
  store: HeadraceStore;
  hiveStore: HiveMemoryStore;
  coordStore?: HiveCoordinationStore;
  trajectoryTracker?: QuotaTrajectoryTracker;
  quotaReservations?: QuotaReservationBook;
  customModels?: CustomModelCatalogConfig;
  onHiveEvent?: (event: HiveLiveEvent) => void;
  consolidationCompleter?: ConsolidationCompleter;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  headraceHome?: string;
  nowMs: number;
  getCachedRadar: (nowMs: number) => RadarReport;
  getCachedHostHeadroom?: (nowMs: number) => SanitizedHostHeadroomReport;
  getLocalTelemetry?: (options?: {
    refresh?: boolean;
    windowHours?: number;
  }) => Promise<LocalTelemetrySnapshot>;
  getUsageReport?: (opts: {
    refresh?: boolean;
    windowHours?: number;
    provider?: ProviderKind;
    repo?: string;
  }) => Promise<unknown>;
  getAutoSyncStatus?: () => AutoSyncStatus;
  getInfraHealth?: (options?: { refresh?: boolean }) => Promise<HostInfraHealthSnapshot>;
  startSwarm?: (input: McpSwarmStartInput) => Promise<Record<string, unknown>>;
  getSwarmStatus?: (swarmId: string) => Record<string, unknown> | null;
  listSwarms?: (limit: number) => Record<string, unknown>;
  arenaService?: ArenaService;
  alertService?: AlertService;
  handoffService?: HandoffService;
  historyService?: HistoryService;
  guardrailsService?: GuardrailsService;
  assertPoolAdminAuthorized?: () => void;
  projectSafeAccount: (account: AccountRecord) => Record<string, unknown>;
}

const VALID_TASK_CLASSES = new Set<TaskClass>([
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

const VALID_PRESETS = new Set<RoutingPreset>([
  "balanced",
  "drain_first",
  "quality_first",
  "conserve_cost",
]);

const VALID_WEIGHTS = new Set<TaskWeight>(["light", "medium", "heavy"]);
const VALID_TRUST_TIERS = new Set<TrustTier>(["public", "private", "regulated"]);
const VALID_HIVE_SCOPES = new Set<HiveScope | "all">(["all", "blackboard", "memory"]);
const VALID_HIVE_POST_SCOPES = new Set<HiveScope>(["blackboard", "memory"]);
const VALID_HIVE_VERIFICATION = new Set<HiveVerificationStatus>([
  "verified",
  "unverified",
  "quarantined",
]);
const VALID_HIVE_ORIGINS = new Set<HiveSourceOrigin>(["agent", "sandbox", "radar"]);
const VALID_MODEL_FAMILIES = new Set<ModelFamily>([
  "openai",
  "anthropic",
  "google",
  "open_weights",
]);
const VALID_HANDOFF_TOOLS = new Set<"claude" | "codex" | "antigravity" | "dag" | "manual">([
  "claude",
  "codex",
  "antigravity",
  "dag",
  "manual",
]);
const VALID_CONSOLIDATE_MODES = new Set<"auto" | "local" | "spillover">([
  "auto",
  "local",
  "spillover",
]);
const VALID_SWARM_TOPOLOGIES = new Set<SwarmTopology>(["dag", "fanout", "pipeline", "debate"]);
const VALID_PROVIDERS = new Set<ProviderKind>([
  "openai",
  "anthropic",
  "google",
  "antigravity",
  "openrouter",
  "local",
  "custom",
]);

class McpParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpParamError";
  }
}

export const HEADRACE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "headrace_pool_status",
    description:
      "Return live AI subscription/API reservoir health, reset-window urgency ratios, and expiring spillover warnings.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_route_task",
    description:
      "Explain and simulate the optimal (account, model) selection for a task using reset-window urgency, benchmarks, and ZDR trust gates.",
    inputSchema: {
      type: "object",
      properties: {
        promptSummary: { type: "string", description: "Short summary of the task." },
        taskClass: { type: "string", enum: [...VALID_TASK_CLASSES] },
        preset: { type: "string", enum: [...VALID_PRESETS] },
        weight: { type: "string", enum: [...VALID_WEIGHTS] },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        preferredModel: { type: "string" },
        trafficClass: { type: "string", enum: ["interactive", "background", "swarm", "arena"] },
      },
      required: ["promptSummary"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_compose_goal",
    description:
      "Compile a benchmark-driven Auto-Composer multi-agent DAG with workload-matched sandbox tiers (T0-T5) and cross-family adversarial review.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Engineering, QA, or creative goal to decompose." },
        packId: { type: "string", enum: Object.keys(WORKFLOW_PACKS) },
        preset: { type: "string", enum: [...VALID_PRESETS] },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_session_radar",
    description:
      "Scan recent local Claude Code and Codex session tails read-only for 429 burst/weekly stalls or auth_expired sessions and recommend expiring surplus handoffs.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_spillover_savings",
    description:
      "Summarize the Headrace Spillover-Rescue Savings Ledger (tokens drained from expiring windows and estimated avoided PAYG USD cost).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_memory_query",
    description:
      "Search repo-scoped Hive Blackboard and Consolidated Memory using code-aware BM25, focus-file overlap, freshness decay, and trust-tier isolation.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string", description: "Safe workspace/repo identifier." },
        repoId: { type: "string", description: "Alias for workspaceId." },
        query: { type: "string", description: "Keywords, symbols, error strings, or file names." },
        scope: { type: "string", enum: ["all", "blackboard", "memory"] },
        kinds: { type: "array", items: { type: "string", enum: [...HIVE_RECORD_KINDS] } },
        focusFiles: { type: "array", items: { type: "string" } },
        maxTrustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        allowZeroDataRetention: { type: "boolean" },
        includeStale: { type: "boolean" },
        includeQuarantined: { type: "boolean" },
        diverse: { type: "boolean" },
        enableGraphExpansion: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_blackboard_post",
    description:
      "Post a structured finding, decision, interface_contract, failed_attempt, open_question, or artifact_ref to the repo Hive Blackboard with automatic secret redaction and sandbox quarantine.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        scope: { type: "string", enum: ["blackboard", "memory"] },
        kind: { type: "string", enum: [...HIVE_RECORD_KINDS] },
        title: { type: "string" },
        summary: { type: "string" },
        details: { type: "string" },
        relatedFiles: {
          type: "array",
          items: { type: "string" },
          description: "Repo-relative paths with optional :line or :start-end anchors.",
        },
        tags: { type: "array", items: { type: "string" } },
        linkedRecordIds: { type: "array", items: { type: "string" } },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        verificationStatus: { type: "string", enum: [...VALID_HIVE_VERIFICATION] },
        origin: { type: "string", enum: [...VALID_HIVE_ORIGINS] },
        agentId: { type: "string" },
        accountId: { type: "string" },
        modelId: { type: "string" },
        modelFamily: { type: "string", enum: [...VALID_MODEL_FAMILIES] },
        runId: { type: "string" },
        stageId: { type: "string" },
        commitSha: { type: "string" },
        evidencePackId: { type: "string" },
        supersedesId: { type: "string" },
        ttlMs: { type: "integer", minimum: 60000, maximum: 31536000000 },
      },
      required: ["kind", "title", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_blackboard_read",
    description:
      "Read active repo Hive Blackboard entries and workspace summary statistics within the caller's trust-tier ceiling.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        kinds: { type: "array", items: { type: "string", enum: [...HIVE_RECORD_KINDS] } },
        focusFiles: { type: "array", items: { type: "string" } },
        maxTrustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        allowZeroDataRetention: { type: "boolean" },
        includeStale: { type: "boolean" },
        includeQuarantined: { type: "boolean" },
        runId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_handoff_capsule",
    description:
      "Compile a token-budgeted Failover Handoff Capsule combining stalled Claude/Codex session progress, Hive context, failed attempts, and optimal expiring-surplus replacement account.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        sessionId: { type: "string" },
        transcriptText: { type: "string" },
        fromTool: { type: "string", enum: ["claude", "codex", "antigravity", "dag", "manual"] },
        goal: { type: "string" },
        maxTrustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        tokenBudget: { type: "integer", minimum: 400, maximum: 6000 },
        recordOnBlackboard: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_memory_consolidate",
    description:
      "Run Hive Memory Consolidation: prune expired entries, promote multi-confirmed verified blackboard findings, and distill working notes into durable memory using expiring spillover subscription capacity.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        mode: { type: "string", enum: ["auto", "local", "spillover"] },
        dryRun: { type: "boolean" },
        minSpilloverPaceRatio: { type: "number", minimum: 0.1, maximum: 10 },
        minRecordsForLlm: { type: "integer", minimum: 1, maximum: 50 },
        allowPayg: { type: "boolean" },
        requireZeroDataRetention: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_routing_trajectories",
    description:
      "Return per-account quota burn velocity, projected remaining unused spillover at reset, and early exhaustion ETAs across all connected accounts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_hive_claim",
    description:
      "Acquire or renew a cooperative TTL-bounded file/scope intent lease (`exclusive_write` or `shared_read`) to avoid parallel edit conflicts in zero LLM tokens.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        agentId: { type: "string" },
        role: { type: "string" },
        runId: { type: "string" },
        stageId: { type: "string" },
        mode: { type: "string", enum: [...HIVE_LEASE_MODES] },
        origin: { type: "string", enum: [...VALID_HIVE_ORIGINS] },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        scopePaths: { type: "array", items: { type: "string" } },
        intent: { type: "string" },
        expectedDeliverable: { type: "string" },
        ttlMs: { type: "integer", minimum: 30000, maximum: 7200000 },
        allowConflict: { type: "boolean" },
      },
      required: ["agentId", "scopePaths", "intent"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_hive_release",
    description: "Release an active cooperative scope lease owned by an agent.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        leaseId: { type: "string" },
        agentId: { type: "string" },
      },
      required: ["leaseId", "agentId"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_hive_signal",
    description:
      "Emit a compact (<=600 char), typed, idempotent cross-agent coordination signal (blocker, contract_ready, file_conflict, handoff_ready, verification_result, question, answer).",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        kind: { type: "string", enum: [...HIVE_SIGNAL_KINDS] },
        origin: { type: "string", enum: [...VALID_HIVE_ORIGINS] },
        fromAgentId: { type: "string" },
        fromRole: { type: "string" },
        fromModelFamily: { type: "string", enum: [...VALID_MODEL_FAMILIES] },
        toAgentId: { type: "string" },
        toRole: { type: "string" },
        scopeFiles: { type: "array", items: { type: "string" } },
        summary: { type: "string" },
        refRecordId: { type: "string" },
        refLeaseId: { type: "string" },
        idempotencyKey: { type: "string" },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        ttlMs: { type: "integer", minimum: 60000, maximum: 604800000 },
      },
      required: ["kind", "fromAgentId", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_hive_poll",
    description:
      "Turn-boundary delta pull: return ONLY unseen peer signals (seq > sinceSeq) relevant to this agent/role/files plus currently active peer scope leases.",
    inputSchema: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        agentId: { type: "string" },
        role: { type: "string" },
        focusFiles: { type: "array", items: { type: "string" } },
        sinceSeq: { type: "integer", minimum: 0 },
        maxTrustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        allowZeroDataRetention: { type: "boolean" },
        includeQuarantined: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_savings_audit",
    description:
      "Independently audit the Spillover-Rescue Savings Ledger for corrupt lines, schema tampering, token arithmetic mismatches, timestamp regressions, and billing-kind anomalies.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_host_headroom",
    description:
      "Check live host CPU load, free RAM, swap pressure, free disk GiB, and sandbox headroom admission verdict before launching heavy builds, browsers, or renders.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "headrace_local_telemetry",
    description:
      "Return live local subscription quotas (Antigravity dual-pool, Claude Max profiles, Codex, Gemini CLI, Ollama), active/stalled sessions, and usage summary with zero secrets or PII.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Bypass the short 10s cache and run a fresh local telemetry probe.",
        },
        windowHours: {
          type: "integer",
          minimum: 1,
          maximum: 720,
          description: "Usage aggregation window in hours (default 24).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_infra_health",
    description:
      "Return cross-harness agentic infrastructure health across installed CLIs (agy, claude, codex, gemini, ollama), agswitch, work-radar, agent-sync, LaunchAgent daemon, and host RAM/disk/swap headroom.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Bypass the short 15s cache and run a fresh host infra health probe.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_swarm_start",
    description:
      "Launch or dry-run a multi-model swarm (fanout, debate, dag, or pipeline topology) across pooled accounts with cross-family diversity, dual-pool failover, and synthesis; returns swarmId and summary/plan.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Goal for the multi-model swarm." },
        topology: { type: "string", enum: ["fanout", "debate", "dag", "pipeline"] },
        rounds: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          description: "Number of debate rounds (1-4, default 2) when topology is 'debate'.",
        },
        preset: { type: "string", enum: [...VALID_PRESETS] },
        workspaceId: { type: "string" },
        repoId: { type: "string" },
        packId: { type: "string", enum: Object.keys(WORKFLOW_PACKS) },
        maxParallel: { type: "integer", minimum: 1, maximum: 8 },
        fanoutCount: { type: "integer", minimum: 1, maximum: 8 },
        tasks: { type: "array", items: { type: "string" } },
        crossFamily: { type: "boolean" },
        runSynthesizer: { type: "boolean" },
        judgeModel: { type: "string" },
        judgeAccountId: { type: "string" },
        recipeId: {
          type: "string",
          description:
            "Optional built-in or user-saved Swarm Recipe ID (e.g. 'pr-adversarial-review', 'architecture-debate').",
        },
        recipeVars: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Optional template variables for the selected Swarm Recipe (goal/workspace default from top-level args).",
        },
        trustTier: { type: "string", enum: [...VALID_TRUST_TIERS] },
        requireZeroDataRetention: { type: "boolean" },
        dryRun: {
          type: "boolean",
          description: "Simulate routing, families, and cost/spillover without invoking providers.",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
  },
  {
    name: "headrace_swarm_status",
    description:
      "Retrieve full status, per-worker results, and synthesis of a swarm run by swarmId, or list recent persisted and active swarm runs when swarmId is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        swarmId: {
          type: "string",
          description: "Swarm run ID to inspect; omit to list recent swarms.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max recent swarms to return when swarmId is omitted (default 20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "headrace_usage",
    description:
      "Return combined local subscription/CLI token usage, Spillover-Rescue savings ledger, live quotas, active/stalled sessions, and per-account quota runway forecasts with pace classification and shift recommendations.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Bypass the short 10s cache and run a fresh local telemetry probe.",
        },
        windowHours: {
          type: "integer",
          minimum: 1,
          maximum: 720,
          description: "Usage aggregation window in hours (default 24).",
        },
        provider: {
          type: "string",
          enum: [...VALID_PROVIDERS],
          description: "Optional provider filter to narrow usage, quotas, sessions, and runway.",
        },
        repo: {
          type: "string",
          description:
            "Optional safe repository basename filter to narrow per-repo spend attribution.",
        },
      },
      additionalProperties: false,
    },
  },
  HEADRACE_ARENA_MCP_TOOL,
  HEADRACE_ALERTS_MCP_TOOL,
  HEADRACE_SESSION_HANDOFF_MCP_TOOL,
  HEADRACE_HISTORY_MCP_TOOL,
];

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  };
}

function parseOptionalEnum<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<T>,
  field: string,
  fallback: T,
): T {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !allowed.has(raw as T)) {
    throw new McpParamError(`Invalid MCP parameter '${field}': '${String(raw)}'`);
  }
  return raw as T;
}

function parseMcpWorkspaceField(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new McpParamError(`MCP parameter '${field}' must be a string.`);
  }
  try {
    return assertSafeWorkspaceId(raw);
  } catch (err) {
    throw new McpParamError(err instanceof Error ? err.message : `Invalid '${field}'.`);
  }
}

function parseMcpWorkspaceAndRepo(args: Record<string, unknown>): {
  workspaceId: string;
  repoId: string;
} {
  const ws = parseMcpWorkspaceField(args.workspaceId, "workspaceId");
  const repo = parseMcpWorkspaceField(args.repoId, "repoId");
  const workspaceId = ws ?? repo ?? "default-workspace";
  const repoId = repo ?? workspaceId;
  return { workspaceId, repoId };
}

function parseMcpOptionalString(raw: unknown, field: string, maxLen: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new McpParamError(`MCP parameter '${field}' must be a string.`);
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function parseMcpStringArray(raw: unknown, field: string, maxItems = 32): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new McpParamError(`MCP parameter '${field}' must be an array of strings.`);
  }
  return (raw as string[]).slice(0, maxItems);
}

function parseMcpKinds(raw: unknown): HiveRecordKind[] | undefined {
  const list = parseMcpStringArray(raw, "kinds", 20);
  if (!list) return undefined;
  for (const k of list) {
    if (!HIVE_RECORD_KINDS.has(k as HiveRecordKind)) {
      throw new McpParamError(`Invalid Hive record kind '${k}' in 'kinds'.`);
    }
  }
  return list as HiveRecordKind[];
}

function parseMcpOptionalBool(raw: unknown, field: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== "boolean") {
    throw new McpParamError(`MCP parameter '${field}' must be a boolean.`);
  }
  return raw;
}

function parseMcpOptionalInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new McpParamError(
      `MCP parameter '${field}' must be an integer between ${min} and ${max}.`,
    );
  }
  return raw;
}

/**
 * Redacts absolute host paths from ComposedPlan sandbox specs before returning
 * over HTTP or MCP (e.g. replaces full `$HEADRACE_HOME/run/broker.sock` with basename).
 */
export function projectSafeComposedPlan(plan: ComposedPlan): ComposedPlan {
  return {
    ...plan,
    nodes: plan.nodes.map((node) => ({
      ...node,
      sandbox: {
        ...node.sandbox,
        proxySocketPath: node.sandbox.proxySocketPath
          ? path.basename(node.sandbox.proxySocketPath)
          : node.sandbox.proxySocketPath,
      },
    })),
  };
}

/**
 * Redacts absolute host paths inside a `SwarmDryRunPlan` (such as `composedPlan.nodes[].sandbox.proxySocketPath`)
 * before returning over HTTP or MCP.
 */
export function projectSafeSwarmDryRunPlan(plan: SwarmDryRunPlan): SwarmDryRunPlan {
  return {
    ...plan,
    ...(plan.composedPlan ? { composedPlan: projectSafeComposedPlan(plan.composedPlan) } : {}),
  };
}

/**
 * Strips absolute host paths (`configDir`, full `cwd`) and scrubs any residual
 * sensitive strings from a `LocalTelemetrySnapshot` before returning over HTTP or MCP.
 */
export function projectSafeLocalTelemetry(
  snapshot: LocalTelemetrySnapshot,
): LocalTelemetrySnapshot {
  const homeDir = os.homedir();
  const scrubModelList = (models: readonly string[] | undefined): string[] =>
    Array.isArray(models)
      ? models
          .map((m) => scrubSensitiveTelemetryText(redactLocalPathsInTelemetryText(m)).trim())
          .filter(
            (m) =>
              Boolean(m) &&
              !/\[redacted|<redacted/i.test(m) &&
              !m.includes("@") &&
              !m.includes("\\") &&
              !m.includes("~/") &&
              !/^(?:[A-Za-z]:[\\/~]|\/|file:\/\/)/i.test(m) &&
              !/(?:^|\/)(?:Users|home)\//i.test(m),
          )
      : [];

  const scrubRepoRows = (rows: LocalTelemetrySnapshot["usageByRepo"]) =>
    Array.isArray(rows)
      ? rows.map((r) => ({
          ...r,
          repo: sanitizeSafeRepoName(r.repo),
          topModels: scrubModelList(r.topModels),
          byProvider: Array.isArray(r.byProvider)
            ? r.byProvider.map((share) => {
                const safeShareModels = Array.isArray(share.topModels)
                  ? scrubModelList(share.topModels)
                  : undefined;
                const { topModels: _omitted, ...restShare } = share;
                return {
                  ...restShare,
                  ...(safeShareModels && safeShareModels.length > 0
                    ? { topModels: safeShareModels }
                    : {}),
                };
              })
            : [],
        }))
      : undefined;

  return {
    capturedAt: snapshot.capturedAt,
    providers: snapshot.providers.map((p) => {
      const { configDir: _omittedConfigDir, planGroup: rawPlanGroup, ...rest } = p;
      const safePlanGroup = normalizePlanGroup(rawPlanGroup);
      const safeProviderRepos = scrubRepoRows(p.usageByRepo);
      return {
        ...rest,
        ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
        label: scrubSensitiveTelemetryText(p.label) || p.accountId,
        activeSessions: p.activeSessions.map((s) => ({
          ...s,
          accountLabel: scrubSensitiveTelemetryText(s.accountLabel) || p.accountId,
          ...(s.cwd ? { cwd: extractSafeRepoName(s.cwd, homeDir) } : {}),
        })),
        usage: p.usage.map((u) => ({
          ...u,
          accountLabel: scrubSensitiveTelemetryText(u.accountLabel) || p.accountId,
        })),
        ...(safeProviderRepos ? { usageByRepo: safeProviderRepos } : {}),
        advisories: p.advisories.map((a) => redactLocalPathsInTelemetryText(a)),
      };
    }),
    activeSessions: snapshot.activeSessions.map((s) => ({
      ...s,
      accountLabel: scrubSensitiveTelemetryText(s.accountLabel) || s.provider,
      ...(s.cwd ? { cwd: extractSafeRepoName(s.cwd, homeDir) } : {}),
    })),
    stalledSessions: snapshot.stalledSessions.map((s) => ({
      ...s,
      ...(s.cwd ? { cwd: extractSafeRepoName(s.cwd, homeDir) } : {}),
      detail: redactLocalPathsInTelemetryText(s.detail),
    })),
    usageByModel: snapshot.usageByModel.map((u) => ({
      ...u,
      accountLabel: scrubSensitiveTelemetryText(u.accountLabel) || u.provider,
    })),
    ...(snapshot.usageByRepo ? { usageByRepo: scrubRepoRows(snapshot.usageByRepo) } : {}),
    totalEstimatedCostUsd: snapshot.totalEstimatedCostUsd,
    ollamaModels: snapshot.ollamaModels,
    ollamaLoadedModels: snapshot.ollamaLoadedModels,
    advisories: snapshot.advisories.map((a) => redactLocalPathsInTelemetryText(a)),
  };
}

/**
 * Strips absolute host workspace/worktree paths from a `SwarmRunRecord` before
 * returning over HTTP or MCP.
 */
export function projectSafeSwarmRecord(record: SwarmRunRecord): SwarmRunRecord {
  const { workspacePath: _omittedWsPath, ...restRecord } = record;
  const { workspacePath: _omittedSpecWsPath, ...restSpec } = record.spec;
  return {
    ...restRecord,
    spec: restSpec,
    results: record.results.map((r) => ({
      ...r,
      ...(r.worktreePath ? { worktreePath: path.basename(r.worktreePath) } : {}),
    })),
    ...(record.synthesis
      ? {
          synthesis: {
            ...record.synthesis,
            ...(record.synthesis.worktreePath
              ? { worktreePath: path.basename(record.synthesis.worktreePath) }
              : {}),
          },
        }
      : {}),
  };
}

/**
 * MCP protocol revisions this server implements, newest first. Only 2025-06-18 is listed:
 * 2025-03-26 also requires JSON-RPC batches and 2024-11-05 used the older HTTP+SSE transport,
 * neither of which this endpoint provides.
 */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18"];

/**
 * Handles a single JSON-RPC 2.0 Streamable-HTTP MCP request (`initialize`,
 * notifications, `ping`, `tools/list`, `tools/call`).
 */
export async function handleMcpJsonRpcRequest(
  body: Record<string, unknown>,
  ctx: McpContext,
): Promise<{ statusCode: number; response: Record<string, unknown> | null }> {
  const hasId = Object.hasOwn(body, "id");
  const rawId = hasId ? body.id : undefined;
  const method = body.method;

  // JSON-RPC 2.0 §4: an id is a string, a number, or null; never an object or array.
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== "string" &&
    !(typeof rawId === "number" && Number.isFinite(rawId))
  ) {
    return {
      statusCode: 400,
      response: jsonRpcError(null, -32600, "Invalid JSON-RPC 2.0 request id."),
    };
  }
  const id = rawId;

  // A client's JSON-RPC *response* (result/error, no method) is accepted without a reply.
  if (
    body.jsonrpc === "2.0" &&
    method === undefined &&
    (Object.hasOwn(body, "result") || Object.hasOwn(body, "error"))
  ) {
    return { statusCode: 202, response: null };
  }

  if (body.jsonrpc !== "2.0" || typeof method !== "string" || !method.trim()) {
    return {
      statusCode: 400,
      response: jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request."),
    };
  }

  // Per JSON-RPC 2.0 §4.1 and MCP Streamable HTTP: any valid message without an `id`
  // is a notification and MUST NOT produce a JSON-RPC response body (HTTP 202 empty).
  if (!hasId) {
    return { statusCode: 202, response: null };
  }

  if (method === "ping") {
    return { statusCode: 200, response: jsonRpcResult(id, {}) };
  }

  if (method === "initialize") {
    const params =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as { protocolVersion?: unknown })
        : {};
    // Echo the client's version when we support it, otherwise offer our latest (MCP lifecycle).
    const protocolVersion =
      typeof params.protocolVersion === "string" &&
      SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(params.protocolVersion)
        ? params.protocolVersion
        : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
    return {
      statusCode: 200,
      response: jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "headrace",
          version: HEADRACE_VERSION,
        },
      }),
    };
  }

  if (method === "tools/list") {
    return {
      statusCode: 200,
      response: jsonRpcResult(id, { tools: HEADRACE_MCP_TOOLS }),
    };
  }

  if (method === "tools/call") {
    if (!body.params || typeof body.params !== "object" || Array.isArray(body.params)) {
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32602, "Method 'tools/call' requires an object 'params'."),
      };
    }
    const params = body.params as Record<string, unknown>;
    if (typeof params.name !== "string" || !params.name.trim()) {
      return {
        statusCode: 200,
        response: jsonRpcError(
          id,
          -32602,
          "Method 'tools/call' requires non-empty string 'params.name'.",
        ),
      };
    }
    if (
      params.arguments !== undefined &&
      (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))
    ) {
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32602, "Parameter 'params.arguments' must be a JSON object."),
      };
    }

    const toolName = params.name;
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};

    try {
      ctx.authBroker.reconcileClock(ctx.accounts, ctx.nowMs);
      const coordStore = ctx.coordStore ?? new HiveCoordinationStore(ctx.store);
      const trajectories = ctx.trajectoryTracker?.forecastPool(ctx.accounts, ctx.nowMs);
      const customModels = ctx.customModels ?? ctx.store.loadCustomModels();
      let payload: unknown;

      if (toolName === "headrace_pool_status") {
        payload = {
          summary: summarizePoolSpillover(ctx.accounts, ctx.nowMs, trajectories),
          accounts: ctx.accounts.map((account) => {
            const spillover = computeAccountSpilloverUrgency(
              account,
              ctx.nowMs,
              trajectories?.[account.id],
            );
            return {
              account: ctx.projectSafeAccount(account),
              spilloverUrgency: spillover.score,
              windowUrgencies: spillover.metrics,
              ...(trajectories?.[account.id] ? { trajectory: trajectories[account.id] } : {}),
            };
          }),
        };
      } else if (toolName === "headrace_route_task") {
        const promptSummary =
          typeof args.promptSummary === "string" ? args.promptSummary.trim() : "";
        if (!promptSummary) {
          throw new McpParamError(
            "Tool 'headrace_route_task' requires non-empty string 'promptSummary'.",
          );
        }
        if (args.preferredModel !== undefined && typeof args.preferredModel !== "string") {
          throw new McpParamError("MCP parameter 'preferredModel' must be a string.");
        }
        let parsedPreferred: ReturnType<typeof parseVirtualModelAlias>;
        try {
          parsedPreferred = parseVirtualModelAlias(args.preferredModel);
        } catch (err) {
          throw new McpParamError(
            err instanceof Error ? err.message : "Invalid MCP parameter 'preferredModel'.",
          );
        }
        const taskClass = parseOptionalEnum(
          args.taskClass,
          VALID_TASK_CLASSES,
          "taskClass",
          parsedPreferred.taskClass ?? "backend_implementation",
        );
        const preset = parseOptionalEnum(
          args.preset,
          VALID_PRESETS,
          "preset",
          parsedPreferred.preset ?? "balanced",
        );
        const weight = parseOptionalEnum(args.weight, VALID_WEIGHTS, "weight", "medium");
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        if (
          args.requireZeroDataRetention !== undefined &&
          typeof args.requireZeroDataRetention !== "boolean"
        ) {
          throw new McpParamError("MCP parameter 'requireZeroDataRetention' must be a boolean.");
        }
        const trafficClass = parseOptionalEnum<TrafficClass>(
          args.trafficClass,
          new Set<TrafficClass>(["interactive", "background", "swarm", "arena"]),
          "trafficClass",
          "interactive",
        );
        const guardrailsCfg = ctx.guardrailsService
          ? ctx.guardrailsService.getConfig()
          : loadGuardrailsConfig(ctx.store);
        const currentSpend = guardrailsCfg.enabled
          ? ctx.guardrailsService
            ? ctx.guardrailsService.getCurrentSpend(ctx.nowMs)
            : computeCurrentSpendFromStore(ctx.store, ctx.nowMs)
          : undefined;
        payload = routeTask(
          ctx.accounts,
          {
            promptSummary,
            taskClass,
            preset,
            weight,
            trustTier,
            requireZeroDataRetention: args.requireZeroDataRetention as boolean | undefined,
            preferredModel: parsedPreferred.concreteModel,
            trafficClass,
          },
          {
            nowMs: ctx.nowMs,
            observations: ctx.store.loadObservations(),
            customModelCatalog: customModels.models,
            customBenchmarkPriors: customModels.benchmarkPriors,
            trajectories,
            providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(ctx.nowMs),
            quotaReservations: ctx.quotaReservations,
            guardrails: guardrailsCfg,
            trafficClass,
            ...(currentSpend ? { currentSpend } : {}),
          },
        );
      } else if (toolName === "headrace_compose_goal") {
        const goal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!goal) {
          throw new McpParamError("Tool 'headrace_compose_goal' requires non-empty string 'goal'.");
        }
        let packId: WorkflowPackId | undefined;
        if (args.packId !== undefined) {
          if (typeof args.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, args.packId)) {
            throw new McpParamError(`Unknown workflow pack '${String(args.packId)}'.`);
          }
          packId = args.packId as WorkflowPackId;
        }
        const preset =
          args.preset !== undefined
            ? parseOptionalEnum(args.preset, VALID_PRESETS, "preset", "balanced")
            : undefined;
        const trustTier =
          args.trustTier !== undefined
            ? parseOptionalEnum(args.trustTier, VALID_TRUST_TIERS, "trustTier", "private")
            : undefined;
        if (
          args.requireZeroDataRetention !== undefined &&
          typeof args.requireZeroDataRetention !== "boolean"
        ) {
          throw new McpParamError("MCP parameter 'requireZeroDataRetention' must be a boolean.");
        }
        const plan = composeGoal(goal, ctx.accounts, {
          nowMs: ctx.nowMs,
          packId,
          preset,
          trustTier,
          requireZeroDataRetention: args.requireZeroDataRetention as boolean | undefined,
          headraceHome: ctx.headraceHome,
          observations: ctx.store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories,
          providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(ctx.nowMs),
          quotaReservations: ctx.quotaReservations,
        });
        payload = projectSafeComposedPlan(plan);
      } else if (toolName === "headrace_session_radar") {
        const report = ctx.getCachedRadar(ctx.nowMs);
        payload = {
          scannedAt: report.scannedAt,
          scannedFiles: report.scannedFiles,
          stalledSessions: report.stalledSessions.map((s) => ({
            ...s,
            cwd: s.cwd ? path.basename(s.cwd) : undefined,
          })),
        };
      } else if (toolName === "headrace_spillover_savings") {
        payload = summarizeStoreLedger(ctx.store, ctx.nowMs);
      } else if (toolName === "headrace_savings_audit") {
        payload = auditStoreLedger(ctx.store, { accounts: ctx.accounts, nowMs: ctx.nowMs });
      } else if (toolName === "headrace_host_headroom") {
        if (ctx.getCachedHostHeadroom) {
          payload = ctx.getCachedHostHeadroom(ctx.nowMs);
        } else {
          const snap = probeHostHeadroom(os.tmpdir(), ctx.nowMs);
          const { diskPath: _omitted, ...safeSnapshot } = snap;
          const evaluation = evaluateHostHeadroom(safeSnapshot);
          payload = {
            snapshot: safeSnapshot,
            evaluation: { admitted: evaluation.admitted, reasons: evaluation.reasons },
          };
        }
      } else if (toolName === "headrace_memory_query") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        if (args.query !== undefined && typeof args.query !== "string") {
          throw new McpParamError("MCP parameter 'query' must be a string.");
        }
        const scope = parseOptionalEnum(args.scope, VALID_HIVE_SCOPES, "scope", "all");
        const kinds = parseMcpKinds(args.kinds);
        const focusFiles = parseMcpStringArray(args.focusFiles, "focusFiles", 32);
        const maxTrustTier = parseOptionalEnum(
          args.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseMcpOptionalBool(
          args.allowZeroDataRetention,
          "allowZeroDataRetention",
          maxTrustTier === "regulated",
        );
        const includeStale = parseMcpOptionalBool(args.includeStale, "includeStale", true);
        const includeQuarantined = parseMcpOptionalBool(
          args.includeQuarantined,
          "includeQuarantined",
          false,
        );
        const diverse = parseMcpOptionalBool(args.diverse, "diverse", true);
        const enableGraphExpansion = parseMcpOptionalBool(
          args.enableGraphExpansion,
          "enableGraphExpansion",
          true,
        );
        const limit = parseMcpOptionalInt(args.limit, "limit", 1, 100) ?? 15;
        const hits = ctx.hiveStore.query({
          workspaceId,
          query: args.query as string | undefined,
          scope,
          kinds,
          focusFiles,
          maxTrustTier,
          allowZeroDataRetention,
          includeStale,
          includeQuarantined,
          diverse,
          enableGraphExpansion,
          limit,
          nowMs: ctx.nowMs,
        });
        payload = {
          workspaceId,
          summary: ctx.hiveStore.summarize(workspaceId, {
            nowMs: ctx.nowMs,
            maxTrustTier,
            allowZeroDataRetention,
          }),
          hits,
        };
      } else if (toolName === "headrace_blackboard_post") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId, repoId } = parseMcpWorkspaceAndRepo(args);
        const kind = parseOptionalEnum(args.kind, HIVE_RECORD_KINDS, "kind", "fact");
        if (typeof args.kind !== "string") {
          throw new McpParamError("Tool 'headrace_blackboard_post' requires string 'kind'.");
        }
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!title || !summary) {
          throw new McpParamError(
            "Tool 'headrace_blackboard_post' requires non-empty string 'title' and 'summary'.",
          );
        }
        if (args.details !== undefined && typeof args.details !== "string") {
          throw new McpParamError("MCP parameter 'details' must be a string.");
        }
        // Validate optional `scope` enum if provided, then clamp external MCP posts to "blackboard"
        // so durable `scope: "memory"` requires explicit `/promote` or `consolidateHiveMemory()`.
        parseOptionalEnum(args.scope, VALID_HIVE_POST_SCOPES, "scope", "blackboard");
        const scope: HiveScope = "blackboard";
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const origin = parseOptionalEnum(args.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        parseOptionalEnum(
          args.verificationStatus,
          VALID_HIVE_VERIFICATION,
          "verificationStatus",
          "unverified",
        );
        const agentId = parseMcpOptionalString(args.agentId, "agentId", 80);
        const accountId = parseMcpOptionalString(args.accountId, "accountId", 80);
        const modelId = parseMcpOptionalString(args.modelId, "modelId", 80);
        const explicitFamily =
          args.modelFamily !== undefined
            ? parseOptionalEnum(args.modelFamily, VALID_MODEL_FAMILIES, "modelFamily", "openai")
            : undefined;
        const modelFamily =
          explicitFamily ?? (modelId ? lookupModelSpec(modelId).family : undefined);
        const runId = parseMcpOptionalString(args.runId, "runId", 80);
        const stageId = parseMcpOptionalString(args.stageId, "stageId", 80);
        const commitSha = parseMcpOptionalString(args.commitSha, "commitSha", 40);
        const relatedFiles = parseMcpStringArray(args.relatedFiles, "relatedFiles", 32);
        const tags = parseMcpStringArray(args.tags, "tags", 20);
        const rawLinks = parseMcpStringArray(args.linkedRecordIds, "linkedRecordIds", 16);
        const linkedRecordIds = rawLinks?.map((linkId) => {
          try {
            return assertSafeRecordId(linkId);
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid linkedRecordId.");
          }
        });
        const ttlMs = parseMcpOptionalInt(args.ttlMs, "ttlMs", 60_000, 365 * 24 * 60 * 60 * 1000);
        let supersedesId: string | undefined;
        if (args.supersedesId !== undefined) {
          if (typeof args.supersedesId !== "string") {
            throw new McpParamError("MCP parameter 'supersedesId' must be a string.");
          }
          try {
            supersedesId = assertSafeRecordId(args.supersedesId);
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid supersedesId.");
          }
        }
        if (args.evidencePackId !== undefined) {
          if (typeof args.evidencePackId !== "string") {
            throw new McpParamError("MCP parameter 'evidencePackId' must be a string.");
          }
          try {
            assertSafeRecordId(args.evidencePackId);
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid evidencePackId.");
          }
        }
        // External MCP callers may only post as "agent", "sandbox", or "radar" (never "human"/"dag")
        // and cannot self-attest "verified" or attach a verified `evidencePackId` at post time —
        // promotion and evidence-pack linkage require explicit `/promote`.
        const effectiveVerification: HiveVerificationStatus =
          origin === "sandbox" ? "quarantined" : "unverified";

        const posted = await ctx.hiveStore.post(
          {
            workspaceId,
            repoId,
            scope,
            kind,
            title,
            summary,
            details: args.details as string | undefined,
            relatedFiles,
            tags,
            linkedRecordIds,
            trustTier,
            requireZeroDataRetention,
            verificationStatus: effectiveVerification,
            supersedesId,
            ttlMs,
            provenance: {
              origin,
              agentId,
              accountId,
              modelId,
              modelFamily,
              runId,
              stageId,
              commitSha,
            },
          },
          ctx.nowMs,
        );
        ctx.onHiveEvent?.({
          type: "hive_blackboard",
          action: "posted",
          workspaceId,
          record: posted.record,
        });
        payload = posted;
      } else if (toolName === "headrace_blackboard_read") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const kinds = parseMcpKinds(args.kinds);
        const focusFiles = parseMcpStringArray(args.focusFiles, "focusFiles", 32);
        const maxTrustTier = parseOptionalEnum(
          args.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseMcpOptionalBool(
          args.allowZeroDataRetention,
          "allowZeroDataRetention",
          maxTrustTier === "regulated",
        );
        const includeStale = parseMcpOptionalBool(args.includeStale, "includeStale", true);
        const includeQuarantined = parseMcpOptionalBool(
          args.includeQuarantined,
          "includeQuarantined",
          false,
        );
        const runId = parseMcpOptionalString(args.runId, "runId", 80);
        const limit = parseMcpOptionalInt(args.limit, "limit", 1, 100) ?? 30;
        const hits = ctx.hiveStore.query({
          workspaceId,
          scope: "blackboard",
          kinds,
          focusFiles,
          maxTrustTier,
          allowZeroDataRetention,
          includeStale,
          includeQuarantined,
          runId,
          limit,
          nowMs: ctx.nowMs,
        });
        payload = {
          workspaceId,
          summary: ctx.hiveStore.summarize(workspaceId, {
            nowMs: ctx.nowMs,
            maxTrustTier,
            allowZeroDataRetention,
          }),
          records: hits.map((h) => h.record),
          hits,
        };
      } else if (toolName === "headrace_handoff_capsule") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const ws = parseMcpWorkspaceField(args.workspaceId, "workspaceId");
        const repo = parseMcpWorkspaceField(args.repoId, "repoId");
        const workspaceId = ws ?? repo;
        if (args.sessionId !== undefined && typeof args.sessionId !== "string") {
          throw new McpParamError("MCP parameter 'sessionId' must be a string.");
        }
        if (args.transcriptText !== undefined && typeof args.transcriptText !== "string") {
          throw new McpParamError("MCP parameter 'transcriptText' must be a string.");
        }
        if (args.goal !== undefined && typeof args.goal !== "string") {
          throw new McpParamError("MCP parameter 'goal' must be a string.");
        }
        const fromTool = parseOptionalEnum(
          args.fromTool,
          VALID_HANDOFF_TOOLS,
          "fromTool",
          "manual",
        );
        const maxTrustTier = parseOptionalEnum(
          args.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const tokenBudget = parseMcpOptionalInt(args.tokenBudget, "tokenBudget", 400, 6000);
        const recordOnBlackboard = parseMcpOptionalBool(
          args.recordOnBlackboard,
          "recordOnBlackboard",
          false,
        );
        const sessionId =
          typeof args.sessionId === "string" && args.sessionId.trim()
            ? args.sessionId.trim()
            : undefined;
        const goalOverride =
          typeof args.goal === "string" && args.goal.trim() ? args.goal.trim() : undefined;
        payload = await buildHandoffCapsule({
          workspaceId,
          sessionId,
          transcriptText: args.transcriptText as string | undefined,
          fromTool,
          goalOverride,
          pool: ctx.accounts,
          hiveStore: ctx.hiveStore,
          maxTrustTier,
          requireZeroDataRetention,
          tokenBudget,
          scanRoots: ctx.radarScanRoots,
          routerOptions: {
            observations: ctx.store.loadObservations(),
            providerHealthMultipliers: ctx.authBroker.getProviderHealthMultipliers(ctx.nowMs),
            quotaReservations: ctx.quotaReservations,
          },
          recordOnBlackboard,
          requireSession: Boolean(sessionId && args.transcriptText === undefined && !goalOverride),
          allowTranscriptCwd: false,
          nowMs: ctx.nowMs,
        });
      } else if (toolName === "headrace_memory_consolidate") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const mode = parseOptionalEnum(args.mode, VALID_CONSOLIDATE_MODES, "mode", "auto");
        const dryRun = parseMcpOptionalBool(args.dryRun, "dryRun", false);
        const allowPayg = parseMcpOptionalBool(args.allowPayg, "allowPayg", false);
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        let minSpilloverPaceRatio: number | undefined;
        if (args.minSpilloverPaceRatio !== undefined) {
          if (
            typeof args.minSpilloverPaceRatio !== "number" ||
            !Number.isFinite(args.minSpilloverPaceRatio) ||
            args.minSpilloverPaceRatio < 0.1 ||
            args.minSpilloverPaceRatio > 10
          ) {
            throw new McpParamError(
              "MCP parameter 'minSpilloverPaceRatio' must be a number in [0.1, 10].",
            );
          }
          minSpilloverPaceRatio = args.minSpilloverPaceRatio;
        }
        const minRecordsForLlm = parseMcpOptionalInt(
          args.minRecordsForLlm,
          "minRecordsForLlm",
          1,
          50,
        );
        payload = await consolidateHiveMemory({
          workspaceId,
          hiveStore: ctx.hiveStore,
          store: ctx.store,
          mode,
          dryRun,
          accounts: ctx.accounts,
          authBroker: ctx.authBroker,
          quotaReservations: ctx.quotaReservations,
          completer: ctx.consolidationCompleter,
          minSpilloverPaceRatio,
          minRecordsForLlm,
          allowPayg,
          requireZeroDataRetention,
          nowMs: ctx.nowMs,
        });
      } else if (toolName === "headrace_routing_trajectories") {
        const tracker = ctx.trajectoryTracker ?? new QuotaTrajectoryTracker();
        if (!ctx.trajectoryTracker) {
          tracker.recordPool(ctx.accounts, ctx.nowMs);
        }
        const forecast = tracker.forecastPool(ctx.accounts, ctx.nowMs);
        payload = {
          capturedAt: new Date(ctx.nowMs).toISOString(),
          summary: summarizePoolSpillover(ctx.accounts, ctx.nowMs, forecast),
          trajectories: forecast,
        };
      } else if (toolName === "headrace_hive_claim") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const agentId = parseMcpOptionalString(args.agentId, "agentId", 80);
        // Validate string without pre-redaction truncation so long JWTs / URL creds redact cleanly in coordStore.
        if (args.intent !== undefined && typeof args.intent !== "string") {
          throw new McpParamError("MCP parameter 'intent' must be a string.");
        }
        const intent = typeof args.intent === "string" ? args.intent.trim() : "";
        if (intent.length > 65_536) {
          throw new McpParamError("MCP parameter 'intent' exceeds maximum 65536 character length.");
        }
        if (
          args.expectedDeliverable !== undefined &&
          typeof args.expectedDeliverable !== "string"
        ) {
          throw new McpParamError("MCP parameter 'expectedDeliverable' must be a string.");
        }
        const expectedDeliverableRaw =
          typeof args.expectedDeliverable === "string"
            ? args.expectedDeliverable.trim() || undefined
            : undefined;
        if (expectedDeliverableRaw && expectedDeliverableRaw.length > 65_536) {
          throw new McpParamError(
            "MCP parameter 'expectedDeliverable' exceeds maximum 65536 character length.",
          );
        }
        const scopePaths = parseMcpStringArray(args.scopePaths, "scopePaths", 32);
        if (!agentId || !intent || !scopePaths || scopePaths.length === 0) {
          throw new McpParamError(
            "Tool 'headrace_hive_claim' requires non-empty 'agentId', 'scopePaths', and 'intent'.",
          );
        }
        const mode = parseOptionalEnum(args.mode, HIVE_LEASE_MODES, "mode", "exclusive_write");
        const origin = parseOptionalEnum(args.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const ttlMs = parseMcpOptionalInt(args.ttlMs, "ttlMs", 30_000, 7_200_000);
        const allowConflict = parseMcpOptionalBool(args.allowConflict, "allowConflict", false);
        const claim = await coordStore.claimLease(
          {
            workspaceId,
            origin,
            trustTier,
            requireZeroDataRetention,
            agentId,
            role: parseMcpOptionalString(args.role, "role", 64),
            runId: parseMcpOptionalString(args.runId, "runId", 80),
            stageId: parseMcpOptionalString(args.stageId, "stageId", 80),
            mode,
            scopePaths,
            intent,
            expectedDeliverable: expectedDeliverableRaw,
            ttlMs,
            allowConflict,
          },
          ctx.nowMs,
        );
        if (claim.granted && claim.lease) {
          ctx.onHiveEvent?.({
            type: "hive_lease",
            action: claim.renewed ? "renewed" : "claimed",
            workspaceId,
            lease: claim.lease,
          });
        }
        payload = claim;
      } else if (toolName === "headrace_hive_release") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const leaseIdRaw = parseMcpOptionalString(args.leaseId, "leaseId", 96);
        const agentId = parseMcpOptionalString(args.agentId, "agentId", 80);
        if (!leaseIdRaw || !agentId) {
          throw new McpParamError(
            "Tool 'headrace_hive_release' requires non-empty 'leaseId' and 'agentId'.",
          );
        }
        const leaseId = assertSafeRecordId(leaseIdRaw);
        const released = await coordStore.releaseLease({
          workspaceId,
          leaseId,
          agentId,
          nowMs: ctx.nowMs,
        });
        if (released.released) {
          ctx.onHiveEvent?.({
            type: "hive_lease",
            action: "released",
            workspaceId,
            leaseId,
            quarantined: released.releasedLease?.quarantined,
            trustTier: released.releasedLease?.trustTier,
            requireZeroDataRetention: released.releasedLease?.requireZeroDataRetention,
          });
        }
        payload = { released: released.released, leaseId: released.leaseId };
      } else if (toolName === "headrace_hive_signal") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const kind = parseOptionalEnum(args.kind, HIVE_SIGNAL_KINDS, "kind", "blocker");
        if (typeof args.kind !== "string") {
          throw new McpParamError("Tool 'headrace_hive_signal' requires string 'kind'.");
        }
        const fromAgentId = parseMcpOptionalString(args.fromAgentId, "fromAgentId", 80);
        // Validate string without pre-redaction truncation so long JWTs / multi-KB PEM keys redact cleanly.
        if (args.summary !== undefined && typeof args.summary !== "string") {
          throw new McpParamError("MCP parameter 'summary' must be a string.");
        }
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (summary.length > 65_536) {
          throw new McpParamError(
            "MCP parameter 'summary' exceeds maximum 65536 character length.",
          );
        }
        if (!fromAgentId || !summary) {
          throw new McpParamError(
            "Tool 'headrace_hive_signal' requires non-empty 'fromAgentId' and 'summary'.",
          );
        }
        const origin = parseOptionalEnum(args.origin, VALID_HIVE_ORIGINS, "origin", "agent");
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const fromModelFamily =
          args.fromModelFamily !== undefined
            ? parseOptionalEnum(
                args.fromModelFamily,
                VALID_MODEL_FAMILIES,
                "fromModelFamily",
                "openai",
              )
            : undefined;
        const ttlMs = parseMcpOptionalInt(args.ttlMs, "ttlMs", 60_000, 604_800_000);
        const refRecordIdRaw = parseMcpOptionalString(args.refRecordId, "refRecordId", 96);
        const refLeaseIdRaw = parseMcpOptionalString(args.refLeaseId, "refLeaseId", 96);
        const emitted = await coordStore.emitSignal(
          {
            workspaceId,
            kind,
            origin,
            fromAgentId,
            fromRole: parseMcpOptionalString(args.fromRole, "fromRole", 64),
            fromModelFamily,
            toAgentId: parseMcpOptionalString(args.toAgentId, "toAgentId", 80),
            toRole: parseMcpOptionalString(args.toRole, "toRole", 64),
            scopeFiles: parseMcpStringArray(args.scopeFiles, "scopeFiles", 32),
            summary,
            refRecordId: refRecordIdRaw ? assertSafeRecordId(refRecordIdRaw) : undefined,
            refLeaseId: refLeaseIdRaw ? assertSafeRecordId(refLeaseIdRaw) : undefined,
            idempotencyKey: parseMcpOptionalString(args.idempotencyKey, "idempotencyKey", 96),
            trustTier,
            requireZeroDataRetention,
            ttlMs,
          },
          ctx.nowMs,
        );
        if (!emitted.deduplicated) {
          ctx.onHiveEvent?.({
            type: "hive_signal",
            workspaceId,
            signal: emitted.signal,
          });
        }
        payload = emitted;
      } else if (toolName === "headrace_hive_poll") {
        if (Object.hasOwn(args, "cwd") || Object.hasOwn(args, "repoDir")) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const { workspaceId } = parseMcpWorkspaceAndRepo(args);
        const sinceSeq = parseMcpOptionalInt(args.sinceSeq, "sinceSeq", 0, 1_000_000_000) ?? 0;
        const maxTrustTier = parseOptionalEnum(
          args.maxTrustTier,
          VALID_TRUST_TIERS,
          "maxTrustTier",
          "private",
        );
        const allowZeroDataRetention = parseMcpOptionalBool(
          args.allowZeroDataRetention,
          "allowZeroDataRetention",
          false,
        );
        const includeQuarantined = parseMcpOptionalBool(
          args.includeQuarantined,
          "includeQuarantined",
          false,
        );
        const limit = parseMcpOptionalInt(args.limit, "limit", 1, 100) ?? 20;
        payload = coordStore.pollDelta({
          workspaceId,
          agentId: parseMcpOptionalString(args.agentId, "agentId", 80),
          role: parseMcpOptionalString(args.role, "role", 64),
          focusFiles: parseMcpStringArray(args.focusFiles, "focusFiles", 32),
          sinceSeq,
          maxTrustTier,
          allowZeroDataRetention,
          includeQuarantined,
          limit,
          nowMs: ctx.nowMs,
        });
      } else if (toolName === "headrace_local_telemetry") {
        const refresh = parseMcpOptionalBool(args.refresh, "refresh", false);
        const windowHours = parseMcpOptionalInt(args.windowHours, "windowHours", 1, 720);
        const rawSnapshot = ctx.getLocalTelemetry
          ? await ctx.getLocalTelemetry({ refresh, windowHours })
          : await collectLocalTelemetry({
              nowMs: ctx.nowMs,
              pool: ctx.accounts,
              ...(windowHours !== undefined ? { windowHours } : {}),
            });
        const safeSnapshot = projectSafeLocalTelemetry(rawSnapshot);
        const spilloverSavings = summarizeStoreLedger(ctx.store, ctx.nowMs);
        payload = {
          ...safeSnapshot,
          spilloverSavings,
          ...(ctx.getAutoSyncStatus ? { autoSync: ctx.getAutoSyncStatus() } : {}),
        };
      } else if (toolName === "headrace_usage") {
        const refresh = parseMcpOptionalBool(args.refresh, "refresh", false);
        const windowHours = parseMcpOptionalInt(args.windowHours, "windowHours", 1, 720) ?? 24;
        const provider =
          args.provider !== undefined
            ? parseOptionalEnum(args.provider, VALID_PROVIDERS, "provider", "openai")
            : undefined;
        let repoFilter: string | undefined;
        if (args.repo !== undefined) {
          if (typeof args.repo !== "string") {
            throw new McpParamError("MCP parameter 'repo' must be a safe repository basename.");
          }
          try {
            repoFilter = parseSafeRepoFilter(args.repo);
          } catch (err) {
            throw new McpParamError(
              err instanceof Error ? err.message : "Invalid MCP parameter 'repo'.",
            );
          }
        }
        if (ctx.getUsageReport) {
          payload = await ctx.getUsageReport({
            refresh,
            windowHours,
            ...(provider ? { provider } : {}),
            ...(repoFilter ? { repo: repoFilter } : {}),
          });
        } else {
          const rawSnapshot = ctx.getLocalTelemetry
            ? await ctx.getLocalTelemetry({ refresh, windowHours })
            : await collectLocalTelemetry({
                nowMs: ctx.nowMs,
                pool: ctx.accounts,
                windowHours,
              });
          const safeTelemetry = projectSafeLocalTelemetry(rawSnapshot);
          const savings = summarizeStoreLedger(ctx.store, ctx.nowMs);
          const runway = computePoolRunwayReport({
            accounts: ctx.accounts,
            telemetry: rawSnapshot,
            trajectories,
            windowHours,
            nowMs: ctx.nowMs,
          });
          payload = buildUsageReportPayload({
            safeTelemetry,
            savings,
            runway,
            windowHours,
            ...(provider ? { providerFilter: provider } : {}),
            ...(repoFilter ? { repoFilter } : {}),
          });
        }
      } else if (toolName === "headrace_infra_health") {
        const refresh = parseMcpOptionalBool(args.refresh, "refresh", false);
        const rawInfra = ctx.getInfraHealth
          ? await ctx.getInfraHealth({ refresh })
          : await collectHostInfraHealth({ nowMs: ctx.nowMs });
        payload = projectSafeInfraHealth(rawInfra);
      } else if (toolName === "headrace_swarm_start") {
        if (
          Object.hasOwn(args, "cwd") ||
          Object.hasOwn(args, "repoDir") ||
          Object.hasOwn(args, "workspacePath")
        ) {
          throw new McpParamError("Host filesystem paths are not accepted over MCP.");
        }
        const goal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!goal || goal.length > 16_000) {
          throw new McpParamError(
            "Tool 'headrace_swarm_start' requires non-empty string 'goal' (<= 16000 chars).",
          );
        }
        const topology = parseOptionalEnum(
          args.topology,
          VALID_SWARM_TOPOLOGIES,
          "topology",
          "fanout",
        );
        const preset = parseOptionalEnum(args.preset, VALID_PRESETS, "preset", "balanced");
        const trustTier = parseOptionalEnum(
          args.trustTier,
          VALID_TRUST_TIERS,
          "trustTier",
          "private",
        );
        const requireZeroDataRetention = parseMcpOptionalBool(
          args.requireZeroDataRetention,
          "requireZeroDataRetention",
          false,
        );
        const dryRun = parseMcpOptionalBool(args.dryRun, "dryRun", false);
        const ws = parseMcpWorkspaceField(args.workspaceId, "workspaceId");
        const repo = parseMcpWorkspaceField(args.repoId, "repoId");
        const workspaceId = ws ?? repo;
        let packId: WorkflowPackId | undefined;
        if (args.packId !== undefined) {
          if (typeof args.packId !== "string" || !Object.hasOwn(WORKFLOW_PACKS, args.packId)) {
            throw new McpParamError(`Unknown workflow pack '${String(args.packId)}'.`);
          }
          packId = args.packId as WorkflowPackId;
        }
        const maxParallel = parseMcpOptionalInt(args.maxParallel, "maxParallel", 1, 8);
        const fanoutCount = parseMcpOptionalInt(args.fanoutCount, "fanoutCount", 1, 8);
        const rounds = parseMcpOptionalInt(args.rounds, "rounds", 1, 4);
        if (rounds !== undefined && args.recipeId === undefined && topology !== "debate") {
          throw new McpParamError(
            "MCP parameter 'rounds' is only supported when topology is 'debate'.",
          );
        }
        const rawTasks = parseMcpStringArray(args.tasks, "tasks", 16);
        const tasks = rawTasks?.map((t) => t.trim().slice(0, 8_000)).filter((t) => t.length > 0);
        if (rawTasks !== undefined && (!tasks || tasks.length === 0)) {
          throw new McpParamError("MCP parameter 'tasks' must contain non-empty strings.");
        }
        const crossFamily = parseMcpOptionalBool(args.crossFamily, "crossFamily", true);
        const runSynthesizer = parseMcpOptionalBool(args.runSynthesizer, "runSynthesizer", true);
        let judgeModel: string | undefined;
        if (args.judgeModel !== undefined) {
          if (typeof args.judgeModel !== "string" || !args.judgeModel.trim()) {
            throw new McpParamError("MCP parameter 'judgeModel' must be a non-empty string.");
          }
          try {
            judgeModel = assertSafeModelId(args.judgeModel.trim());
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid judgeModel.");
          }
        }
        let judgeAccountId: string | undefined;
        if (args.judgeAccountId !== undefined) {
          if (typeof args.judgeAccountId !== "string" || !args.judgeAccountId.trim()) {
            throw new McpParamError("MCP parameter 'judgeAccountId' must be a non-empty string.");
          }
          try {
            judgeAccountId = assertSafeAccountId(args.judgeAccountId.trim());
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid judgeAccountId.");
          }
        }

        let startInput: McpSwarmStartInput = {
          goal,
          topology,
          preset,
          ...(workspaceId ? { workspaceId } : {}),
          ...(packId ? { packId } : {}),
          ...(maxParallel !== undefined ? { maxParallel } : {}),
          ...(fanoutCount !== undefined ? { fanoutCount } : {}),
          ...(rounds !== undefined ? { rounds } : {}),
          ...(tasks ? { tasks } : {}),
          crossFamily,
          runSynthesizer,
          ...(judgeModel ? { judgeModel } : {}),
          ...(judgeAccountId ? { judgeAccountId } : {}),
          trustTier,
          requireZeroDataRetention,
          dryRun,
        };

        if (args.recipeId !== undefined) {
          let safeRecipeId: string;
          try {
            safeRecipeId = assertSafeRecipeId(args.recipeId);
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid recipeId.");
          }
          const recipe = getSwarmRecipe(ctx.store, safeRecipeId);
          if (!recipe) {
            throw new McpParamError(`Swarm recipe '${safeRecipeId}' not found.`);
          }
          const mergedVars: Record<string, string> = Object.create(null);
          mergedVars.goal = goal;
          if (workspaceId) {
            mergedVars.workspace = workspaceId;
          }
          if (args.recipeVars !== undefined) {
            const varsProto =
              args.recipeVars && typeof args.recipeVars === "object"
                ? Object.getPrototypeOf(args.recipeVars)
                : undefined;
            if (
              !args.recipeVars ||
              typeof args.recipeVars !== "object" ||
              Array.isArray(args.recipeVars) ||
              (varsProto !== Object.prototype && varsProto !== null)
            ) {
              throw new McpParamError("MCP parameter 'recipeVars' must be a plain string map.");
            }
            const rawVars = args.recipeVars as Record<string, unknown>;
            for (const k of Object.getOwnPropertyNames(rawVars)) {
              if (
                k === "__proto__" ||
                k === "constructor" ||
                k === "prototype" ||
                k === "cwd" ||
                k === "repoDir" ||
                k === "workspacePath"
              ) {
                throw new McpParamError(`Forbidden key '${k}' in 'recipeVars'.`);
              }
              const v = rawVars[k];
              if (typeof v !== "string" || v.length > 8_000) {
                throw new McpParamError(
                  `MCP parameter 'recipeVars.${k}' must be a string (<= 8000 chars).`,
                );
              }
              mergedVars[k] = v;
            }
          }
          try {
            const compiled = compileSwarmRecipe(recipe, mergedVars, {
              ...(args.preset !== undefined ? { preset } : {}),
              ...(workspaceId ? { workspaceId } : {}),
              ...(args.trustTier !== undefined ? { trustTier } : {}),
              ...(args.requireZeroDataRetention !== undefined ? { requireZeroDataRetention } : {}),
              ...(maxParallel !== undefined ? { maxParallel } : {}),
              ...(rounds !== undefined ? { debateRounds: rounds } : {}),
            });
            const si = compiled.swarmInput;
            if (rounds !== undefined && si.topology !== "debate") {
              throw new McpParamError(
                "MCP parameter 'rounds' is only supported when recipe topology is 'debate'.",
              );
            }
            const effectiveRunSynthesizer =
              args.runSynthesizer !== undefined ? runSynthesizer : si.runSynthesizer;
            startInput = {
              goal: si.goal,
              topology: si.topology,
              preset: si.preset,
              ...(si.workspaceId ? { workspaceId: si.workspaceId } : {}),
              ...(si.packId ? { packId: si.packId } : {}),
              ...(si.maxParallel !== undefined ? { maxParallel: si.maxParallel } : {}),
              ...(si.fanoutCount !== undefined ? { fanoutCount: si.fanoutCount } : {}),
              ...(si.debateRounds !== undefined ? { rounds: si.debateRounds } : {}),
              ...(si.workers ? { workers: si.workers } : {}),
              ...(effectiveRunSynthesizer && si.synthesizer ? { synthesizer: si.synthesizer } : {}),
              ...(tasks ? { tasks } : {}),
              crossFamily: args.crossFamily !== undefined ? crossFamily : si.crossFamily,
              runSynthesizer: effectiveRunSynthesizer,
              ...(judgeModel ? { judgeModel } : {}),
              ...(judgeAccountId ? { judgeAccountId } : {}),
              trustTier: si.trustTier,
              requireZeroDataRetention: si.requireZeroDataRetention,
              dryRun,
            };
          } catch (e) {
            if (e instanceof McpParamError) throw e;
            throw new McpParamError(
              e instanceof Error ? e.message : "Failed to compile swarm recipe.",
            );
          }
        }

        if (ctx.startSwarm) {
          payload = await ctx.startSwarm(startInput);
        } else if (dryRun) {
          const dryRes = await executeSwarm(
            {
              goal: startInput.goal,
              topology: startInput.topology,
              preset: startInput.preset,
              ...(startInput.rounds !== undefined ? { debateRounds: startInput.rounds } : {}),
              ...(startInput.workspaceId ? { workspaceId: startInput.workspaceId } : {}),
              ...(startInput.workers ? { workers: startInput.workers } : {}),
              ...(startInput.synthesizer ? { synthesizer: startInput.synthesizer } : {}),
              trustTier: startInput.trustTier,
              requireZeroDataRetention: startInput.requireZeroDataRetention,
            },
            {
              accounts: ctx.accounts,
              store: ctx.store,
              authBroker: ctx.authBroker,
              quotaReservations: ctx.quotaReservations,
              trajectoryTracker: ctx.trajectoryTracker,
              hiveStore: ctx.hiveStore,
              coordinationStore: coordStore,
              workspaceId: startInput.workspaceId,
              dryRun: true,
              maxParallel: startInput.maxParallel,
              fanoutCount: startInput.fanoutCount,
              ...(startInput.rounds !== undefined ? { debateRounds: startInput.rounds } : {}),
              tasks: startInput.tasks,
              crossFamily: startInput.crossFamily,
              runSynthesizer: startInput.runSynthesizer,
              judgeModel: startInput.judgeModel,
              judgeAccountId: startInput.judgeAccountId,
              packId: startInput.packId,
              ...(ctx.guardrailsService
                ? (() => {
                    const grSvc = ctx.guardrailsService;
                    return {
                      getGuardrailsConfig: () => grSvc.getConfig(),
                      getCurrentSpend: (t?: number) => grSvc.getCurrentSpend(t),
                    };
                  })()
                : {}),
              trafficClass: "swarm",
              nowMs: () => ctx.nowMs,
            },
          );
          payload = {
            swarmId: dryRes.record.swarmId,
            dryRun: true,
            status: dryRes.record.status,
            topology: dryRes.record.topology,
            preset: dryRes.record.preset,
            summary: dryRes.record.summary,
            plan: dryRes.dryRunPlan ? projectSafeSwarmDryRunPlan(dryRes.dryRunPlan) : undefined,
            record: projectSafeSwarmRecord(dryRes.record),
          };
        } else {
          throw new McpParamError(
            "Live swarm execution requires a running Headrace gateway runtime; pass dryRun: true for simulation.",
          );
        }
      } else if (toolName === "headrace_swarm_status") {
        if (args.swarmId !== undefined) {
          if (typeof args.swarmId !== "string" || !args.swarmId.trim()) {
            throw new McpParamError("MCP parameter 'swarmId' must be a non-empty string.");
          }
          let safeId: string;
          try {
            safeId = assertSafeSwarmId(args.swarmId);
          } catch (e) {
            throw new McpParamError(e instanceof Error ? e.message : "Invalid swarmId.");
          }
          const found = ctx.getSwarmStatus
            ? ctx.getSwarmStatus(safeId)
            : (() => {
                const persisted = ctx.store.loadSwarmRun(safeId);
                return persisted ? { ...projectSafeSwarmRecord(persisted), active: false } : null;
              })();
          if (!found) {
            throw new McpParamError(`Swarm '${safeId}' not found.`);
          }
          payload = found;
        } else {
          const limit = parseMcpOptionalInt(args.limit, "limit", 1, 100) ?? 20;
          if (ctx.listSwarms) {
            payload = ctx.listSwarms(limit);
          } else {
            const runs = ctx.store.listSwarmRuns(limit);
            payload = {
              activeCount: 0,
              maxActiveSwarms: 4,
              swarms: runs.map((r) => ({
                swarmId: r.swarmId,
                goal: r.goal,
                topology: r.topology,
                status: r.status,
                preset: r.preset,
                workspaceId: r.workspaceId,
                createdAt: r.createdAt,
                updatedAt: r.updatedAt,
                completedAt: r.completedAt,
                workerCount: r.results.length,
                completedWorkers: r.results.filter((w) => w.status === "completed").length,
                failedWorkers: r.results.filter((w) => w.status === "failed").length,
                active: false,
                hasSynthesis: Boolean(r.synthesis?.output),
                summary: r.summary ? r.summary.slice(0, 240) : undefined,
                error: r.error,
              })),
            };
          }
        }
      } else if (toolName === "headrace_arena") {
        try {
          payload = await handleArenaMcpCall(args, {
            arenaService: ctx.arenaService,
            accounts: ctx.accounts,
            store: ctx.store,
            authBroker: ctx.authBroker,
            quotaReservations: ctx.quotaReservations,
            trajectoryTracker: ctx.trajectoryTracker,
            customModels,
            nowMs: ctx.nowMs,
            assertAuthorizedLive: ctx.assertPoolAdminAuthorized,
          });
        } catch (arenaErr) {
          if (
            !ctx.arenaService &&
            arenaErr instanceof Error &&
            !("statusCode" in arenaErr) &&
            arenaErr.message.includes("Live arena execution requires")
          ) {
            throw new McpParamError(arenaErr.message);
          }
          throw arenaErr;
        }
      } else if (toolName === "headrace_alerts") {
        payload = await handleAlertsMcpCall(args, {
          alertService: ctx.alertService,
          store: ctx.store,
          accounts: ctx.accounts,
          getRunwayReport: async (atMs) => {
            const evalMs = atMs ?? ctx.nowMs;
            const rawSnapshot = ctx.getLocalTelemetry
              ? await ctx.getLocalTelemetry({ refresh: false }).catch(() => undefined)
              : undefined;
            return computePoolRunwayReport({
              accounts: ctx.accounts,
              telemetry: rawSnapshot,
              trajectories: ctx.trajectoryTracker?.forecastPool(ctx.accounts, evalMs),
              nowMs: evalMs,
            });
          },
          nowMs: ctx.nowMs,
          homeDir: ctx.headraceHome ?? ctx.store.homeDir,
          assertAdminAuthorized: ctx.assertPoolAdminAuthorized,
        });
      } else if (toolName === "headrace_session_handoff") {
        try {
          payload = await handleSessionHandoffMcpCall(args, {
            handoffService: ctx.handoffService,
            accounts: ctx.accounts,
            store: ctx.store,
            hiveStore: ctx.hiveStore,
            authBroker: ctx.authBroker,
            quotaReservations: ctx.quotaReservations,
            trajectoryTracker: ctx.trajectoryTracker,
            getLocalTelemetry: ctx.getLocalTelemetry,
            radarScanRoots: ctx.radarScanRoots,
            antigravityBrainRoots: ctx.antigravityBrainRoots,
            homeDir: os.homedir(),
            nowMs: ctx.nowMs,
            assertAdminAuthorized: ctx.assertPoolAdminAuthorized,
          });
        } catch (handoffErr) {
          if (
            !ctx.handoffService &&
            handoffErr instanceof Error &&
            !("statusCode" in handoffErr) &&
            handoffErr.message.includes("Live session handoff execution requires")
          ) {
            throw new McpParamError(handoffErr.message);
          }
          throw handoffErr;
        }
      } else if (toolName === "headrace_history") {
        payload = await handleHistoryMcpCall(args, {
          historyService: ctx.historyService,
          store: ctx.store,
          nowMs: ctx.nowMs,
        });
      } else {
        return {
          statusCode: 200,
          response: jsonRpcError(id, -32602, `Unknown Headrace MCP tool '${toolName}'.`),
        };
      }

      return {
        statusCode: 200,
        response: jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }),
      };
    } catch (err) {
      if (
        err instanceof McpParamError ||
        err instanceof AlertsMcpParamError ||
        err instanceof SessionHandoffMcpParamError ||
        err instanceof HistoryMcpParamError ||
        err instanceof HiveValidationError ||
        err instanceof HiveNotFoundError ||
        err instanceof HandoffSessionNotFoundError
      ) {
        return {
          statusCode: 200,
          response: jsonRpcError(id, -32602, err.message),
        };
      }
      if (err instanceof VaultLockTimeoutError) {
        return {
          statusCode: 200,
          response: jsonRpcError(id, -32000, "Hive workspace is temporarily busy; retry shortly."),
        };
      }
      const httpStatus = (err as { statusCode?: unknown }).statusCode;
      if (typeof httpStatus === "number" && err instanceof Error) {
        const rpcCode =
          httpStatus === 400 || httpStatus === 404 || httpStatus === 409 ? -32602 : -32000;
        return {
          statusCode: 200,
          response: jsonRpcError(id, rpcCode, err.message),
        };
      }
      return {
        statusCode: 200,
        response: jsonRpcError(id, -32603, "Internal server error."),
      };
    }
  }

  return {
    statusCode: 200,
    response: jsonRpcError(id, -32601, `Unsupported MCP method '${method}'.`),
  };
}
