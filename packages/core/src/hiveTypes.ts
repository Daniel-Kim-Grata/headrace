import type { ModelFamily, StalledStopReason, TrustTier } from "./types.js";

export type HiveScope = "blackboard" | "memory";

export type HiveBlackboardKind =
  | "fact"
  | "decision"
  | "interface_contract"
  | "failed_attempt"
  | "open_question"
  | "artifact_ref"
  | "handoff_note";

export type HiveMemoryKind =
  | "architecture_invariant"
  | "build_test_quirk"
  | "known_pitfall"
  | "verified_pattern"
  | "domain_rule";

export type HiveRecordKind = HiveBlackboardKind | HiveMemoryKind;

export type HiveVerificationStatus = "verified" | "unverified" | "quarantined";

export type HiveRecordStatus = "active" | "superseded" | "resolved" | "expired" | "rejected";

export type HiveStalenessState = "fresh" | "potentially_stale" | "expired";

export type HiveSourceOrigin = "agent" | "dag" | "human" | "sandbox" | "consolidation" | "radar";

export interface HiveProvenance {
  origin: HiveSourceOrigin;
  agentId?: string;
  accountId?: string;
  modelId?: string;
  modelFamily?: ModelFamily;
  runId?: string;
  stageId?: string;
  evidencePackId?: string;
  commitSha?: string;
  /** Union of source model families when distilled via consolidation (prevents provenance laundering). */
  sourceFamilies?: ModelFamily[];
  /** Union of source account IDs when distilled via consolidation. */
  sourceAccountIds?: string[];
  /** Union of source DAG stage IDs when distilled via consolidation. */
  sourceStageIds?: string[];
  /** True if record was derived from narrative rationale (`decision` / `handoff_note` / `open_question`). */
  containsNarrativeRationale?: boolean;
  /** True when any contributing non-human source lacked model-family attribution (prevents laundering via consolidation or merge). */
  unattributedSource?: boolean;
}

export interface HiveRecord {
  schemaVersion: 1;
  id: string;
  workspaceId: string;
  repoId: string;
  scope: HiveScope;
  kind: HiveRecordKind;
  title: string;
  summary: string;
  details?: string;
  /** Repo-relative paths only (never absolute host paths). */
  relatedFiles: string[];
  tags: string[];
  trustTier: TrustTier;
  /** Sticky zero-data-retention flag preventing spillover consolidation or handoff onto non-ZDR accounts. */
  requireZeroDataRetention?: boolean;
  verificationStatus: HiveVerificationStatus;
  status: HiveRecordStatus;
  staleness: HiveStalenessState;
  staleReason?: string;
  /** Deterministic SHA-256 content hash for idempotent deduplication. */
  contentHash: string;
  confirmations: number;
  supersedesId?: string;
  supersedesIds?: string[];
  supersededById?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
  provenance: HiveProvenance;
}

export interface HiveWorkspaceSnapshot {
  schemaVersion: 1;
  workspaceId: string;
  updatedAt: string;
  lastConsolidatedAt?: string;
  /** SHA-256 fingerprint of the last blackboard batch where LLM consolidation produced 0 memories. */
  lastEmptyConsolidationDigest?: string;
  /** Bounded history of `${runId}:${nodeId}` DAG failure keys already ingested by consolidation. */
  ingestedDagFailureKeys?: string[];
  records: HiveRecord[];
}

export interface HivePostInput {
  workspaceId: string;
  repoId?: string;
  scope?: HiveScope;
  kind: HiveRecordKind;
  title: string;
  summary: string;
  details?: string;
  relatedFiles?: string[];
  tags?: string[];
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  verificationStatus?: HiveVerificationStatus;
  supersedesId?: string;
  supersedesIds?: string[];
  ttlMs?: number;
  provenance: HiveProvenance;
}

export interface HiveQueryOptions {
  workspaceId: string;
  query?: string;
  scope?: HiveScope | "all";
  kinds?: HiveRecordKind[];
  focusFiles?: string[];
  /** Upper bound on returned record trust tier (default "private"). */
  maxTrustTier?: TrustTier;
  includeStale?: boolean;
  includeQuarantined?: boolean;
  includeInactive?: boolean;
  runId?: string;
  /** Optional pre-limit predicate (e.g. adversarial isolation filter) evaluated before top-K slicing. */
  filter?: (record: HiveRecord) => boolean;
  /** Optional pre-BM25 record projection (e.g. sandbox broker account scrubbing before scoring). */
  transformRecord?: (record: HiveRecord) => HiveRecord;
  limit?: number;
  nowMs?: number;
}

export interface HiveSearchHit {
  record: HiveRecord;
  score: number;
  matchedTerms: string[];
  fileOverlapCount: number;
}

export interface HiveWorkspaceSummary {
  workspaceId: string;
  updatedAt: string | null;
  lastConsolidatedAt?: string;
  totalRecords: number;
  activeBlackboardCount: number;
  activeMemoryCount: number;
  verifiedCount: number;
  quarantinedCount: number;
  potentiallyStaleCount: number;
  supersededCount: number;
  rejectedCount: number;
  expiredCount: number;
  byKind: Record<string, number>;
}

export interface CompiledContextPacket {
  stageId: string;
  prompt: string;
  estimatedTokens: number;
  tokenBudget: number;
  includedRecordIds: string[];
  /** True when at least one included Hive record carried `requireZeroDataRetention` / `regulated` taint. */
  includedZeroDataRetentionRecord?: boolean;
  compactedDependencies: string[];
  excludedForIsolationCount: number;
  excludedForTrustTierCount: number;
  staleWarnings: string[];
  adversarialIsolationActive: boolean;
}

export interface HandoffCapsule {
  schemaVersion: 1;
  capsuleId: string;
  createdAt: string;
  workspaceId: string;
  fromTool: "claude" | "codex" | "dag" | "manual";
  sessionId?: string;
  stopReason: StalledStopReason;
  resetsAt?: string;
  recommendedAccountId?: string;
  recommendedModelId?: string;
  goal: string;
  branch?: string;
  headSha?: string;
  touchedFiles: string[];
  recentErrors: string[];
  completedSteps: string[];
  verifiedFacts: string[];
  failedAttempts: string[];
  nextStep: string;
  hiveRecordIds: string[];
  estimatedTokens: number;
  tokenBudget: number;
  resumePrompt: string;
}

export interface ConsolidationCompleterResult {
  ok: true;
  content: string;
  promptTokens: number;
  completionTokens: number;
}

export interface ConsolidationCompleterFailure {
  ok: false;
  error: string;
}

export type ConsolidationCompleter = (
  accountId: string,
  modelId: string,
  messages: Array<{ role: "system" | "user"; content: string }>,
  signal?: AbortSignal,
) => Promise<ConsolidationCompleterResult | ConsolidationCompleterFailure>;

export interface ConsolidationReport {
  workspaceId: string;
  mode: "local" | "spillover" | "auto";
  dryRun: boolean;
  ranAt: string;
  expiredPruned: number;
  staleMarked: number;
  dagOutcomesIngested: number;
  autoPromotedCount: number;
  llmConsolidationRan: boolean;
  llmSkippedReason?: string;
  spilloverAccountId?: string;
  spilloverModelId?: string;
  spilloverPaceRatio?: number;
  llmMemoriesCreated: number;
  llmMemoriesDeduplicated: number;
  rescuedTokens: number;
  summary: HiveWorkspaceSummary;
}
