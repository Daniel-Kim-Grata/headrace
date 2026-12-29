import { createHash } from "node:crypto";
import path from "node:path";
import { AuthBroker } from "./authBroker.js";
import { lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./handoffCapsule.js";
import {
  HIVE_MEMORY_KINDS,
  type HiveMemoryStore,
  TRUST_TIER_RANK,
  assertSafeWorkspaceId,
  hiveWorkspaceConsolidateLockKey,
  maxTrustTierOf,
  sanitizeRelatedFiles,
  sanitizeTags,
} from "./hiveMemory.js";
import type {
  ConsolidationCompleter,
  ConsolidationReport,
  HiveMemoryKind,
  HiveRecord,
} from "./hiveTypes.js";
import { buildSpilloverLedgerEntry } from "./ledger.js";
import type { QuotaReservationBook } from "./quotaReservation.js";
import { resolveModelQuotaPool } from "./quotaWindow.js";
import {
  UNAVAILABLE_HEALTH_STATES,
  computeAccountSpilloverUrgency,
  computeBurstHeadroomScore,
  effectiveHealthState,
  findPlanLimitedProviders,
  resolvePlanLimitScopeKey,
} from "./router.js";
import { type HeadraceStore, ensurePrivateDir } from "./store.js";
import type { AccountRecord, ModelFamily, TrustTier } from "./types.js";
import { withVaultLock } from "./vaultLock.js";

const DEFAULT_MIN_SPILLOVER_PACE_RATIO = 1.15;
const MAX_LLM_DISTILLED_MEMORIES = 12;

export interface ConsolidateHiveOptions {
  workspaceId: string;
  hiveStore: HiveMemoryStore;
  store?: HeadraceStore;
  repoDir?: string;
  mode?: "local" | "spillover" | "auto";
  dryRun?: boolean;
  /** Pool accounts eligible for expiring-spillover consolidation. */
  accounts?: AccountRecord[];
  authBroker?: AuthBroker;
  /**
   * Optional in-flight quota reservation book so background consolidation avoids burst-exhausted accounts.
   * Note: direct library callers supplying a custom `completer` should reserve `"light"` capacity inside
   * `completer` (and release in `finally`) if multiple consolidations may run concurrently.
   */
  quotaReservations?: QuotaReservationBook;
  /** Injected completion callback (wired to AdapterRegistry by gateway/sandboxes/cli). */
  completer?: ConsolidationCompleter;
  /** Minimum spillover pace ratio required to trigger background LLM consolidation (default 1.15). */
  minSpilloverPaceRatio?: number;
  /** Minimum eligible unconsolidated records before spending LLM spillover tokens (default 2). */
  minRecordsForLlm?: number;
  /** Never spend PAYG API dollars on background consolidation unless explicitly enabled (default false). */
  allowPayg?: boolean;
  /** Enforce zero-data-retention accounts for all Phase 2 spillover distillation calls. */
  requireZeroDataRetention?: boolean;
  /** Maximum trust tier reflected in the returned consolidation summary (defaults to "private"). */
  maxTrustTier?: TrustTier;
  nowMs?: number;
  signal?: AbortSignal;
}

interface DistilledMemoryCandidate {
  kind: HiveMemoryKind;
  title: string;
  summary: string;
  relatedFiles: string[];
  tags: string[];
  supersedesIds: string[];
}

function mapBlackboardToMemoryKind(kind: HiveRecord["kind"]): HiveMemoryKind {
  switch (kind) {
    case "interface_contract":
      return "architecture_invariant";
    case "failed_attempt":
    case "known_pitfall":
      return "known_pitfall";
    case "decision":
    case "domain_rule":
      return "domain_rule";
    case "build_test_quirk":
      return "build_test_quirk";
    default:
      return "verified_pattern";
  }
}

interface RankedSpilloverCandidate {
  account: AccountRecord;
  modelId: string;
  paceRatio: number;
  urgencyScore: number;
  allowedTrustTiers: ReadonlySet<TrustTier>;
}

const NARRATIVE_KINDS = new Set<HiveRecord["kind"]>(["decision", "handoff_note", "open_question"]);

function isConsolidationRecordExpired(record: HiveRecord, nowMs: number): boolean {
  if (record.status === "expired" || record.staleness === "expired") return true;
  if (!record.expiresAt) return false;
  const expMs = Date.parse(record.expiresAt);
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function rankExpiringSpilloverAccounts(
  accounts: AccountRecord[],
  nowMs: number,
  minPaceRatio: number,
  allowPayg: boolean,
  requireZdr: boolean,
  quotaReservations?: QuotaReservationBook,
): RankedSpilloverCandidate[] {
  const candidates: RankedSpilloverCandidate[] = [];
  const planLimited = findPlanLimitedProviders(accounts, nowMs);

  for (const account of accounts) {
    const health = effectiveHealthState(account, nowMs);
    if (UNAVAILABLE_HEALTH_STATES.has(health)) continue;
    const planScope = resolvePlanLimitScopeKey(account);
    if (account.billingKind === "subscription" && planLimited.has(planScope)) continue;
    if (account.activeTasks >= account.maxConcurrency) continue;
    if (!allowPayg && account.billingKind === "api_payg") continue;
    if (requireZdr && !account.zeroDataRetention) continue;

    const burst = computeBurstHeadroomScore(account, "light", nowMs, undefined, quotaReservations);
    if (burst.exhausted) continue;

    const urgency = computeAccountSpilloverUrgency(account, nowMs, undefined, quotaReservations);
    const longHorizon = urgency.metrics.filter(
      (m) =>
        m.kind === "weekly" || m.kind === "monthly" || m.kind === "credits" || m.kind === "daily",
    );
    const relevantMetrics = longHorizon.length > 0 ? longHorizon : urgency.metrics;
    const maxPaceRatio =
      relevantMetrics.length > 0 ? Math.max(...relevantMetrics.map((m) => m.paceRatio)) : 0;

    const eligibleBySpillover =
      account.billingKind === "local_free" ||
      maxPaceRatio >= minPaceRatio ||
      (allowPayg && account.billingKind === "api_payg");
    if (!eligibleBySpillover) continue;

    const usableModels = account.models.filter((m) => {
      if (account.unsupportedModels?.includes(m)) return false;
      if (account.billingKind === "subscription") {
        const poolId = resolveModelQuotaPool(account, m);
        if (poolId && planLimited.has(resolvePlanLimitScopeKey(account, poolId))) return false;
      }
      return true;
    });
    const modelId = usableModels[0];
    if (!modelId) continue;

    // Enforce discrete allowedTrustTiers membership + strict ZDR ceiling for `regulated`.
    const allowedSet = new Set<TrustTier>();
    for (const tier of account.allowedTrustTiers) {
      if (!Object.hasOwn(TRUST_TIER_RANK, tier)) continue;
      if (tier === "regulated" && !account.zeroDataRetention) continue;
      allowedSet.add(tier);
    }
    if (allowedSet.size === 0) continue;

    candidates.push({
      account,
      modelId,
      paceRatio: maxPaceRatio,
      urgencyScore: urgency.score,
      allowedTrustTiers: allowedSet,
    });
  }

  candidates.sort((a, b) => {
    if (b.urgencyScore !== a.urgencyScore) return b.urgencyScore - a.urgencyScore;
    return b.account.reliabilityScore - a.account.reliabilityScore;
  });

  return candidates;
}

export function parseDistilledMemoriesJson(rawContent: string): DistilledMemoryCandidate[] {
  let cleaned = rawContent.trim();
  if (cleaned.startsWith("```")) {
    const firstNewline = cleaned.indexOf("\n");
    const afterOpen =
      firstNewline >= 0 ? cleaned.slice(firstNewline + 1) : cleaned.replace(/^```(?:json)?/i, "");
    cleaned = (afterOpen.endsWith("```") ? afterOpen.slice(0, -3) : afterOpen).trim();
  }
  const startBrace = cleaned.indexOf("{");
  const endBrace = cleaned.lastIndexOf("}");
  if (startBrace >= 0 && endBrace > startBrace) {
    cleaned = cleaned.slice(startBrace, endBrace + 1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rawList = (parsed as { memories?: unknown }).memories;
  if (!Array.isArray(rawList)) return [];

  const results: DistilledMemoryCandidate[] = [];
  for (const item of rawList) {
    if (results.length >= MAX_LLM_DISTILLED_MEMORIES) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "verified_pattern";
    const kind: HiveMemoryKind = HIVE_MEMORY_KINDS.has(rawKind as HiveMemoryKind)
      ? (rawKind as HiveMemoryKind)
      : "verified_pattern";
    const title =
      typeof obj.title === "string" ? redactPotentialSecrets(obj.title).trim().slice(0, 160) : "";
    const summary =
      typeof obj.summary === "string"
        ? redactPotentialSecrets(obj.summary).trim().slice(0, 1200)
        : "";
    if (!title || !summary) continue;
    const relatedFiles = sanitizeRelatedFiles(
      Array.isArray(obj.relatedFiles) ? (obj.relatedFiles as string[]) : undefined,
    );
    const tags = sanitizeTags(Array.isArray(obj.tags) ? (obj.tags as string[]) : undefined);
    const supersedesIds = Array.isArray(obj.supersedesIds)
      ? obj.supersedesIds
          .filter((x): x is string => typeof x === "string" && /^hive_[a-f0-9]{12}$/.test(x.trim()))
          .map((x) => x.trim())
          .slice(0, 6)
      : [];
    results.push({ kind, title, summary, relatedFiles, tags, supersedesIds });
  }
  return results;
}

/**
 * Runs Hive Memory Consolidation for a workspace:
 *  - Phase 1 (Deterministic Local, zero tokens): expires TTL records, reconciles git staleness,
 *    ingests failed/completed DAG outcomes for the workspace, and auto-promotes multi-confirmed
 *    verified blackboard entries into durable memory.
 *  - Phase 2 (Spillover-Draining LLM Distillation): when an urgent expiring subscription account
 *    is available (`paceRatio >= minSpilloverPaceRatio`), distills active non-quarantined
 *    blackboard records into deduplicated long-term memory while enforcing strict trust-tier
 *    supremum taint tracking and ZDR gating, and records rescued tokens in the Savings Ledger.
 */
export async function consolidateHiveMemory(
  options: ConsolidateHiveOptions,
): Promise<ConsolidationReport> {
  const workspaceId = assertSafeWorkspaceId(options.workspaceId);
  ensurePrivateDir(options.hiveStore.homeDir);
  ensurePrivateDir(path.dirname(options.hiveStore.locksDir));
  ensurePrivateDir(options.hiveStore.locksDir);
  return withVaultLock(
    options.hiveStore.locksDir,
    hiveWorkspaceConsolidateLockKey(workspaceId),
    () => runConsolidationLocked(workspaceId, options),
    { timeoutMs: 15_000 },
  );
}

async function runConsolidationLocked(
  workspaceId: string,
  options: ConsolidateHiveOptions,
): Promise<ConsolidationReport> {
  const mode = options.mode ?? "auto";
  const dryRun = options.dryRun === true;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const minPaceRatio = options.minSpilloverPaceRatio ?? DEFAULT_MIN_SPILLOVER_PACE_RATIO;
  const minRecordsForLlm = options.minRecordsForLlm ?? 2;
  const allowPayg = options.allowPayg === true;
  const requireZdrOption = options.requireZeroDataRetention === true;

  let expiredPruned = 0;
  let staleMarked = 0;
  let dagOutcomesIngested = 0;
  let autoPromotedCount = 0;

  // Phase 1a: Expire TTL records & auto-promote verified multi-confirmed blackboard items.
  if (!dryRun) {
    await options.hiveStore.withWorkspaceWrite(
      workspaceId,
      (snapshot) => {
        for (const r of snapshot.records) {
          if (r.status === "active" && r.expiresAt) {
            const expMs = Date.parse(r.expiresAt);
            if (Number.isFinite(expMs) && expMs <= nowMs) {
              r.status = "expired";
              r.staleness = "expired";
              r.updatedAt = nowIso;
              expiredPruned += 1;
            }
          }
        }
      },
      nowMs,
    );

    // Phase 1b: Reconcile git staleness if repoDir supplied.
    if (options.repoDir) {
      const gitRes = await options.hiveStore.reconcileGitStaleness(
        workspaceId,
        options.repoDir,
        nowMs,
      );
      staleMarked = gitRes.markedStale;
    }

    // Phase 1c: Ingest persisted DAG runs belonging to this workspace strictly once per (runId, nodeId).
    if (options.store) {
      const runs = options.store.listDagRuns(50).filter((r) => r.workspaceId === workspaceId);
      const snapForDagCheck = options.hiveStore.loadWorkspace(workspaceId);
      const alreadyIngestedKeys = new Set<string>(snapForDagCheck.ingestedDagFailureKeys ?? []);
      for (const rec of snapForDagCheck.records) {
        if (rec.provenance.origin === "dag" && rec.provenance.runId && rec.provenance.stageId) {
          alreadyIngestedKeys.add(`${rec.provenance.runId}:${rec.provenance.stageId}`);
        }
      }
      const newlyIngestedKeys: string[] = [];

      for (const run of runs) {
        const trustTier: TrustTier = run.plan.trustTier ?? "private";
        const runRequireZdr =
          run.plan.requireZeroDataRetention === true || trustTier === "regulated";
        for (const outcome of run.outcomes) {
          if (outcome.status === "failed" && outcome.error) {
            const failureKey = `${run.runId}:${outcome.nodeId}`;
            if (alreadyIngestedKeys.has(failureKey)) {
              continue;
            }
            alreadyIngestedKeys.add(failureKey);
            newlyIngestedKeys.push(failureKey);

            const outcomeRequireZdr = runRequireZdr || outcome.compiledContext?.zdrTainted === true;
            const res = await options.hiveStore.post(
              {
                workspaceId,
                scope: "blackboard",
                kind: "failed_attempt",
                title: `Stage '${outcome.nodeId}' failed (${run.runId})`.slice(0, 140),
                summary: redactPotentialSecrets(outcome.error).slice(0, 1200),
                tags: ["dag", "failed-stage", outcome.nodeId],
                trustTier,
                requireZeroDataRetention: outcomeRequireZdr,
                verificationStatus: "verified",
                provenance: {
                  origin: "dag",
                  runId: run.runId,
                  stageId: outcome.nodeId,
                  accountId: outcome.accountId,
                  modelId: outcome.modelId,
                  modelFamily: outcome.modelId
                    ? lookupModelSpec(outcome.modelId)?.family
                    : undefined,
                },
              },
              nowMs,
            );
            if (!res.deduplicated) dagOutcomesIngested += 1;
          }
        }
      }

      if (newlyIngestedKeys.length > 0) {
        await options.hiveStore.withWorkspaceWrite(
          workspaceId,
          (snap) => {
            snap.ingestedDagFailureKeys = [
              ...new Set([...(snap.ingestedDagFailureKeys ?? []), ...newlyIngestedKeys]),
            ].slice(-400);
          },
          nowMs,
        );
      }
    }

    // Phase 1d: Auto-promote fresh, verified, multi-confirmed objective blackboard items into durable memory.
    // `decision` rationale is excluded from auto-promotion so author rationale is never laundered into `domain_rule`.
    const snapBeforePromote = options.hiveStore.loadWorkspace(workspaceId);
    const promotable = snapBeforePromote.records.filter(
      (r) =>
        r.scope === "blackboard" &&
        r.status === "active" &&
        !isConsolidationRecordExpired(r, nowMs) &&
        r.verificationStatus === "verified" &&
        r.staleness === "fresh" &&
        r.confirmations >= 2 &&
        (r.kind === "fact" || r.kind === "interface_contract" || r.kind === "failed_attempt"),
    );
    for (const candidate of promotable) {
      await options.hiveStore.promote({
        workspaceId,
        recordId: candidate.id,
        targetScope: "memory",
        targetKind: mapBlackboardToMemoryKind(candidate.kind),
        maxTrustTier: candidate.trustTier,
        nowMs,
      });
      autoPromotedCount += 1;
    }
  }

  // Phase 2: Spillover-Powered LLM Consolidation.
  let llmConsolidationRan = false;
  let llmSkippedReason: string | undefined;
  let spilloverAccountId: string | undefined;
  let spilloverModelId: string | undefined;
  let spilloverPaceRatio: number | undefined;
  let llmMemoriesCreated = 0;
  let llmMemoriesDeduplicated = 0;
  let rescuedTokens = 0;

  if (mode === "local") {
    llmSkippedReason = "Mode set to 'local' (deterministic zero-token consolidation only).";
  } else if (!options.accounts || options.accounts.length === 0 || !options.completer) {
    llmSkippedReason =
      "No live account pool or adapter completer supplied for spillover consolidation.";
  } else {
    const authBroker = options.authBroker ?? new AuthBroker();
    authBroker.reconcileClock(options.accounts, nowMs);

    const rankedCandidates = rankExpiringSpilloverAccounts(
      options.accounts,
      nowMs,
      minPaceRatio,
      allowPayg,
      requireZdrOption,
      options.quotaReservations,
    );

    if (rankedCandidates.length === 0) {
      llmSkippedReason = requireZdrOption
        ? `No healthy expiring Zero-Data-Retention (ZDR) account found with spillover paceRatio >= ${minPaceRatio.toFixed(2)}x.`
        : `No healthy expiring subscription account found with spillover paceRatio >= ${minPaceRatio.toFixed(2)}x.`;
    } else {
      const snapshot = options.hiveStore.loadWorkspace(workspaceId);

      // Gather active, non-expired, non-quarantined, non-narrative, non-artifact_ref blackboard items.
      const activeNonQuarantined = snapshot.records
        .filter(
          (r) =>
            r.scope === "blackboard" &&
            r.status === "active" &&
            r.verificationStatus !== "quarantined" &&
            !isConsolidationRecordExpired(r, nowMs) &&
            !NARRATIVE_KINDS.has(r.kind) &&
            r.kind !== "artifact_ref" &&
            !r.provenance.containsNarrativeRationale,
        )
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

      let chosen = rankedCandidates[0];
      let eligibleInputs: HiveRecord[] = [];
      for (const candidate of rankedCandidates) {
        const permittedAll = activeNonQuarantined.filter(
          (r) =>
            candidate.allowedTrustTiers.has(r.trustTier) &&
            !(r.requireZeroDataRetention && !candidate.account.zeroDataRetention),
        );
        // Partition inputs into homogeneous (verificationStatus, trustTier, requireZdr) buckets so
        // unverified notes never downgrade verified contracts and regulated/ZDR notes never pull
        // public or non-ZDR private blackboard entries into regulated/ZDR-only memory.
        const buckets = new Map<string, HiveRecord[]>();
        for (const r of permittedAll) {
          const effZdr = r.requireZeroDataRetention === true || r.trustTier === "regulated";
          const bucketKey = `${r.verificationStatus}|${r.trustTier}|${effZdr ? "zdr" : "std"}`;
          const list = buckets.get(bucketKey) ?? [];
          if (list.length < 30) {
            list.push(r);
            buckets.set(bucketKey, list);
          }
        }
        const orderedBuckets = [...buckets.values()].sort((a, b) => {
          const aReady = a.length >= minRecordsForLlm ? 1 : 0;
          const bReady = b.length >= minRecordsForLlm ? 1 : 0;
          if (aReady !== bReady) return bReady - aReady;
          const aVer = a[0]?.verificationStatus === "verified" ? 1 : 0;
          const bVer = b[0]?.verificationStatus === "verified" ? 1 : 0;
          if (aVer !== bVer) return bVer - aVer;
          return b.length - a.length;
        });
        const permitted = orderedBuckets[0] ?? [];
        if (permitted.length >= minRecordsForLlm) {
          chosen = candidate;
          eligibleInputs = permitted;
          break;
        }
        if (candidate === rankedCandidates[0]) {
          eligibleInputs = permitted;
        }
      }

      if (chosen) {
        spilloverAccountId = chosen.account.id;
        spilloverModelId = chosen.modelId;
        spilloverPaceRatio = chosen.paceRatio;
      }

      const inputBatchDigest =
        eligibleInputs.length > 0
          ? createHash("sha256")
              .update(
                eligibleInputs
                  .map((r) => `${r.id}:${r.updatedAt}:${r.confirmations}:${r.contentHash}`)
                  .join("|"),
                "utf8",
              )
              .digest("hex")
          : "";

      if (!chosen || eligibleInputs.length < minRecordsForLlm) {
        llmSkippedReason = `Only ${eligibleInputs.length} eligible blackboard record(s) permitted by expiring pool accounts (minimum ${minRecordsForLlm} required before spending spillover tokens).`;
      } else if (inputBatchDigest && snapshot.lastEmptyConsolidationDigest === inputBatchDigest) {
        llmSkippedReason =
          "Exact eligible blackboard batch already evaluated with zero durable memories; skipping redundant LLM distillation.";
      } else if (dryRun) {
        llmSkippedReason = `Dry run: would distill ${eligibleInputs.length} blackboard records using expiring account '${chosen.account.id}' (${chosen.modelId}, ${chosen.paceRatio.toFixed(2)}x urgency).`;
      } else {
        // Supremum trust-tier, ZDR, and provenance taint tracking across all inputs sent to the LLM.
        let outputTrustTier: TrustTier = "public";
        let outputRequireZdr = requireZdrOption;
        let allInputsVerified = true;
        let anyInputUnattributed = false;
        const sourceFamiliesSet = new Set<ModelFamily>();
        const sourceAccountsSet = new Set<string>();
        const sourceStagesSet = new Set<string>();

        for (const r of eligibleInputs) {
          outputTrustTier = maxTrustTierOf(outputTrustTier, r.trustTier);
          if (r.requireZeroDataRetention || r.trustTier === "regulated") {
            outputRequireZdr = true;
          }
          if (r.verificationStatus !== "verified") {
            allInputsVerified = false;
          }
          if (
            r.provenance.unattributedSource === true ||
            (r.provenance.origin !== "human" &&
              !r.provenance.modelFamily &&
              !(r.provenance.sourceFamilies && r.provenance.sourceFamilies.length > 0))
          ) {
            anyInputUnattributed = true;
          }
          if (r.provenance.modelFamily) sourceFamiliesSet.add(r.provenance.modelFamily);
          for (const f of r.provenance.sourceFamilies ?? []) sourceFamiliesSet.add(f);
          if (r.provenance.accountId) sourceAccountsSet.add(r.provenance.accountId);
          for (const a of r.provenance.sourceAccountIds ?? []) sourceAccountsSet.add(a);
          if (r.provenance.stageId) sourceStagesSet.add(r.provenance.stageId);
          for (const s of r.provenance.sourceStageIds ?? []) sourceStagesSet.add(s);
        }

        const serializedInputs = eligibleInputs
          .map(
            (r) =>
              `- id=${r.id} kind=${r.kind} verified=${r.verificationStatus} files=[${r.relatedFiles.join(",")}] title=${JSON.stringify(r.title)} summary=${JSON.stringify(r.summary.slice(0, 400))}`,
          )
          .join("\n");

        const messages: Array<{ role: "system" | "user"; content: string }> = [
          {
            role: "system",
            content:
              'You are Headrace Hive Consolidator. Distill redundant working-memory blackboard notes into concise, durable engineering memories. Respond ONLY with strict JSON matching {"memories":[{"kind":"architecture_invariant"|"build_test_quirk"|"known_pitfall"|"verified_pattern"|"domain_rule","title":"...","summary":"...","relatedFiles":["relative/path"],"tags":["tag"],"supersedesIds":["hive_..."]}]}. Never include secrets or absolute host paths.',
          },
          {
            role: "user",
            content: `Workspace: ${workspaceId}\nConsolidate these ${eligibleInputs.length} blackboard notes into reusable long-term memories:\n${serializedInputs}`,
          },
        ];

        const initialUpdatedAtById = new Map(eligibleInputs.map((r) => [r.id, r.updatedAt]));
        const completion = await options.completer(
          chosen.account.id,
          chosen.modelId,
          messages,
          options.signal,
        );

        if (!completion.ok) {
          llmSkippedReason = `Spillover consolidation model call failed: ${completion.error}`;
        } else {
          llmConsolidationRan = true;
          const ledgerEntry = buildSpilloverLedgerEntry({
            account: chosen.account,
            modelId: chosen.modelId,
            taskClass: "fast_indexing_grep",
            promptTokens: completion.promptTokens,
            completionTokens: completion.completionTokens,
            nowMs,
          });
          rescuedTokens = ledgerEntry.rescuedSpillover ? ledgerEntry.totalTokens : 0;
          const distilled = parseDistilledMemoriesJson(completion.content);
          const consolidatorFamily = lookupModelSpec(chosen.modelId)?.family;
          if (consolidatorFamily) sourceFamiliesSet.add(consolidatorFamily);
          sourceAccountsSet.add(chosen.account.id);

          const eligibleInputIdSet = new Set(eligibleInputs.map((r) => r.id));
          const createdMemories: Array<{ memoryId: string; requestedSupersedes: string[] }> = [];

          // Post distilled memories WITHOUT `supersedesIds` first, then link `supersedesIds` and
          // mark eligible blackboard inputs `superseded` atomically inside one `withWorkspaceWrite`
          // critical section so concurrent `promote()` mutations between lock cycles are never overwritten.
          for (const item of distilled) {
            const posted = await options.hiveStore.post(
              {
                workspaceId,
                scope: "memory",
                kind: item.kind,
                title: item.title,
                summary: item.summary,
                relatedFiles: item.relatedFiles,
                tags: [...item.tags, "consolidated"],
                trustTier: outputTrustTier,
                requireZeroDataRetention: outputRequireZdr,
                verificationStatus: allInputsVerified ? "verified" : "unverified",
                provenance: {
                  origin: "consolidation",
                  accountId: chosen.account.id,
                  modelId: chosen.modelId,
                  modelFamily: consolidatorFamily,
                  sourceFamilies: [...sourceFamiliesSet],
                  sourceAccountIds: [...sourceAccountsSet],
                  ...(sourceStagesSet.size > 0 ? { sourceStageIds: [...sourceStagesSet] } : {}),
                  ...(anyInputUnattributed ? { unattributedSource: true } : {}),
                },
              },
              nowMs,
            );
            createdMemories.push({
              memoryId: posted.record.id,
              requestedSupersedes: item.supersedesIds.filter((id) => eligibleInputIdSet.has(id)),
            });
            if (posted.deduplicated) llmMemoriesDeduplicated += 1;
            else llmMemoriesCreated += 1;
          }

          const primaryMemoryId = createdMemories[0]?.memoryId;
          await options.hiveStore.withWorkspaceWrite(
            workspaceId,
            (snapAfter) => {
              if (primaryMemoryId) {
                const supersededInputIds = new Set<string>();
                for (const r of snapAfter.records) {
                  if (
                    eligibleInputIdSet.has(r.id) &&
                    r.status === "active" &&
                    r.scope === "blackboard" &&
                    r.updatedAt === initialUpdatedAtById.get(r.id) &&
                    (allInputsVerified || r.verificationStatus !== "verified")
                  ) {
                    const specificOwner = createdMemories.find((m) =>
                      m.requestedSupersedes.includes(r.id),
                    );
                    r.status = "superseded";
                    r.supersededById = specificOwner?.memoryId ?? primaryMemoryId;
                    r.updatedAt = nowIso;
                    supersededInputIds.add(r.id);
                  }
                }
                for (const created of createdMemories) {
                  const memRec = snapAfter.records.find((r) => r.id === created.memoryId);
                  if (!memRec) continue;
                  const confirmedSup = created.requestedSupersedes.filter(
                    (id) => id !== memRec.id && supersededInputIds.has(id),
                  );
                  if (confirmedSup.length > 0) {
                    const merged = [...new Set([...(memRec.supersedesIds ?? []), ...confirmedSup])];
                    memRec.supersedesIds = merged;
                    memRec.supersedesId = memRec.supersedesId ?? merged[0];
                  }
                }
                snapAfter.lastEmptyConsolidationDigest = undefined;
              } else {
                snapAfter.lastEmptyConsolidationDigest = inputBatchDigest;
              }
            },
            nowMs,
          );

          if (options.store) {
            try {
              options.store.appendLedgerEntry(ledgerEntry);
            } catch {
              // Ledger append failure must not discard consolidated memories.
            }
          }
        }
      }
    }
  }

  if (!dryRun) {
    await options.hiveStore.withWorkspaceWrite(
      workspaceId,
      (snapshot) => {
        snapshot.lastConsolidatedAt = nowIso;
      },
      nowMs,
    );
  }

  return {
    workspaceId,
    mode,
    dryRun,
    ranAt: nowIso,
    expiredPruned,
    staleMarked,
    dagOutcomesIngested,
    autoPromotedCount,
    llmConsolidationRan,
    llmSkippedReason,
    spilloverAccountId,
    spilloverModelId,
    spilloverPaceRatio,
    llmMemoriesCreated,
    llmMemoriesDeduplicated,
    rescuedTokens,
    summary: options.hiveStore.summarize(workspaceId, {
      nowMs,
      maxTrustTier: options.maxTrustTier ?? "private",
      allowZeroDataRetention: requireZdrOption || options.maxTrustTier === "regulated",
    }),
  };
}
