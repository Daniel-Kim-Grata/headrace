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
  /** Optional explicit 1-hop knowledge graph links to related contract/invariant/pitfall record IDs. */
  linkedRecordIds?: string[];
  /** Optional bounded dense embedding vector for pluggable hybrid semantic search. */
  embedding?: number[];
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
  linkedRecordIds?: string[];
  embedding?: number[];
  ttlMs?: number;
  provenance: HiveProvenance;
}

export interface HiveQueryOptions {
  workspaceId: string;
  query?: string;
  /** Optional dense embedding vector for the query (blended via Reciprocal Rank Fusion when present). */
  queryEmbedding?: number[];
  scope?: HiveScope | "all";
  kinds?: HiveRecordKind[];
  focusFiles?: string[];
  /** Upper bound on returned record trust tier (default "private"). */
  maxTrustTier?: TrustTier;
  /** Allow sticky-ZDR (`requireZeroDataRetention` / `regulated`) records. Defaults to `maxTrustTier === "regulated"`. */
  allowZeroDataRetention?: boolean;
  includeStale?: boolean;
  includeQuarantined?: boolean;
  includeInactive?: boolean;
  /** Enable Maximal Marginal Relevance diversity re-ranking (default true). */
  diverse?: boolean;
  /** MMR relevance-vs-diversity trade-off in [0.3, 1.0] (default 0.72). */
  mmrLambda?: number;
  /** Enable 1-hop knowledge graph expansion over eligible linked/co-file records (default true). */
  enableGraphExpansion?: boolean;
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
  bm25Score?: number;
  ngramSimilarity?: number;
  denseSimilarity?: number;
  graphBoost?: number;
}

export interface HiveContradiction {
  recordAId: string;
  recordBId: string;
  recordATitle: string;
  recordBTitle: string;
  sharedFiles: string[];
  reason: string;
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
  potentialContradictionCount?: number;
  contradictions?: HiveContradiction[];
  byKind: Record<string, number>;
}

export interface CompiledContextPacket {
  stageId: string;
  prompt: string;
  estimatedTokens: number;
  tokenBudget: number;
  includedRecordIds: string[];
  /** Sequence numbers of compact peer coordination signals folded into this prompt. */
  includedSignalSeqs?: number[];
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
  fromTool: "claude" | "codex" | "antigravity" | "dag" | "manual";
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

export type HiveLeaseMode = "exclusive_write" | "shared_read";

export interface HiveScopeLease {
  leaseId: string;
  workspaceId: string;
  origin: HiveSourceOrigin;
  quarantined: boolean;
  agentId: string;
  role?: string;
  runId?: string;
  stageId?: string;
  modelFamily?: ModelFamily;
  mode: HiveLeaseMode;
  /** Sanitized repo-relative paths or directory prefixes claimed by this lease. */
  scopePaths: string[];
  intent: string;
  expectedDeliverable?: string;
  trustTier: TrustTier;
  requireZeroDataRetention?: boolean;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface HiveLeaseConflict {
  leaseId: string;
  ownerAgentId: string;
  mode: HiveLeaseMode;
  overlappingPaths: string[];
  intent: string;
  expiresAt: string;
}

export interface HiveLeaseClaimInput {
  workspaceId: string;
  origin?: HiveSourceOrigin;
  /** Explicitly mark lease as quarantined (always forced true when origin === "sandbox"). */
  quarantined?: boolean;
  agentId: string;
  role?: string;
  runId?: string;
  stageId?: string;
  modelFamily?: ModelFamily;
  mode?: HiveLeaseMode;
  scopePaths: string[];
  intent: string;
  expectedDeliverable?: string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  ttlMs?: number;
  /** When false (default), refuses exclusive/conflicting claims rather than colliding silently. */
  allowConflict?: boolean;
}

export interface HiveLeaseClaimResult {
  granted: boolean;
  renewed: boolean;
  lease: HiveScopeLease | null;
  conflicts: HiveLeaseConflict[];
}

export type HiveSignalKind =
  | "blocker"
  | "contract_ready"
  | "file_conflict"
  | "handoff_ready"
  | "verification_result"
  | "question"
  | "answer";

export interface HiveSignal {
  seq: number;
  signalId: string;
  workspaceId: string;
  kind: HiveSignalKind;
  origin: HiveSourceOrigin;
  quarantined: boolean;
  fromAgentId: string;
  fromRole?: string;
  fromModelFamily?: ModelFamily;
  runId?: string;
  stageId?: string;
  toAgentId?: string;
  toRole?: string;
  scopeFiles: string[];
  summary: string;
  refRecordId?: string;
  refLeaseId?: string;
  idempotencyKey?: string;
  trustTier: TrustTier;
  requireZeroDataRetention?: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface HiveSignalEmitInput {
  workspaceId: string;
  kind: HiveSignalKind;
  origin?: HiveSourceOrigin;
  fromAgentId: string;
  fromRole?: string;
  fromModelFamily?: ModelFamily;
  runId?: string;
  stageId?: string;
  toAgentId?: string;
  toRole?: string;
  scopeFiles?: string[];
  summary: string;
  refRecordId?: string;
  refLeaseId?: string;
  idempotencyKey?: string;
  trustTier?: TrustTier;
  requireZeroDataRetention?: boolean;
  ttlMs?: number;
}

export interface HiveDeltaPollOptions {
  workspaceId: string;
  agentId?: string;
  role?: string;
  focusFiles?: string[];
  sinceSeq?: number;
  maxTrustTier?: TrustTier;
  allowZeroDataRetention?: boolean;
  includeQuarantined?: boolean;
  limit?: number;
  nowMs?: number;
  transformSignal?: (signal: HiveSignal) => HiveSignal;
  transformLease?: (lease: HiveScopeLease) => HiveScopeLease;
}

export interface HiveDeltaPollResult {
  workspaceId: string;
  cursor: number;
  latestSeq: number;
  signals: HiveSignal[];
  activePeerLeases: HiveScopeLease[];
}

export interface HiveCoordinationSnapshot {
  schemaVersion: 1;
  workspaceId: string;
  updatedAt: string;
  nextSeq: number;
  leases: HiveScopeLease[];
  signals: HiveSignal[];
}
