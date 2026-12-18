import { lookupModelSpec } from "./benchmarks.js";
import { isTrustTierAllowed } from "./hiveMemory.js";
import type {
  CompiledContextPacket,
  HiveRecord,
  HiveScopeLease,
  HiveSearchHit,
  HiveSignal,
} from "./hiveTypes.js";
import type { ComposedNode, ModelFamily, ModelSpec, TrustTier } from "./types.js";

const DEFAULT_CONTEXT_TOKEN_BUDGET = 6_000;
const MIN_CONTEXT_TOKEN_BUDGET = 400;
const MAX_CONTEXT_TOKEN_BUDGET = 16_000;

export interface StageDependencyInput {
  nodeId: string;
  output: string;
  authorModelId?: string;
  authorFamily?: ModelFamily;
}

export interface CompileStageContextInput {
  goal: string;
  runId?: string;
  stage: Pick<ComposedNode, "id" | "title" | "description" | "taskClass" | "crossFamilyReviewOf">;
  targetModelId?: string;
  trustTier?: TrustTier;
  /** When false, records flagged `requireZeroDataRetention: true` are withheld from the compiled prompt. */
  accountZeroDataRetention?: boolean;
  dependencies: StageDependencyInput[];
  hiveHits?: HiveSearchHit[];
  /** Active peer scope leases (non-disruptive awareness; strictly stripped on adversarial review stages). */
  peerLeases?: HiveScopeLease[];
  /** Unseen compact peer coordination signals (piggybacked at turn boundaries; strictly stripped on adversarial review stages). */
  unreadSignals?: HiveSignal[];
  /** Author model family of `stage.crossFamilyReviewOf`, used for adversarial isolation. */
  reviewedAuthorFamily?: ModelFamily;
  /** Author account ID of `stage.crossFamilyReviewOf`, used for adversarial isolation. */
  reviewedAuthorAccountId?: string;
  /** Reviewer account ID executing this stage, used to prevent self-authoring bias across runs. */
  reviewerAccountId?: string;
  /** Override token budget for compiled prompt context. */
  tokenBudget?: number;
  /** Optional custom model catalog from `$HEADRACE_HOME/models.json`. */
  customModelCatalog?: Record<string, ModelSpec>;
}

/**
 * Deterministic token estimator tuned slightly conservative for mixed prose + code.
 */
export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

export function deriveStageTokenBudget(
  targetModelId?: string,
  override?: number,
  customModelCatalog?: Record<string, ModelSpec>,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.max(
      MIN_CONTEXT_TOKEN_BUDGET,
      Math.min(Math.floor(override), MAX_CONTEXT_TOKEN_BUDGET),
    );
  }
  const spec = targetModelId ? lookupModelSpec(targetModelId, customModelCatalog) : undefined;
  if (!spec) return DEFAULT_CONTEXT_TOKEN_BUDGET;
  const scaled = Math.floor(spec.contextWindow * 0.08);
  return Math.max(MIN_CONTEXT_TOKEN_BUDGET, Math.min(scaled, 12_000));
}

const HIGH_SIGNAL_LINE_REGEX =
  /^(?:#{1,4}\s|[-*]\s|\d+\.\s|(?:ERROR|FAIL|FAILED|PASS|PASSED|VERDICT|WARNING|P[0-3]\b|BUG|FIX|DECISION|CONTRACT|BLOCKED)\b)|(?:error|failed|exception|assert|verdict|sha256|packages\/|src\/|test\/)/i;

/**
 * Slices a JavaScript string without splitting a UTF-16 surrogate pair (`0xD800..0xDBFF`
 * followed by `0xDC00..0xDFFF`), preventing lone surrogates in JSON payloads.
 */
export function sliceUtf16Safe(text: string, start: number, end = text.length): string {
  let s = Math.max(0, Math.min(start, text.length));
  let e = Math.max(s, Math.min(end, text.length));
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) {
      s += 1;
    }
  }
  if (e > s && e < text.length) {
    const prev = text.charCodeAt(e - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      e -= 1;
    }
  }
  return s >= e ? "" : text.slice(s, e);
}

/**
 * Deterministically compacts an oversized upstream output while preserving opening context,
 * high-signal headings/errors/findings/file paths, and the closing conclusion without ever
 * truncating the closing tail or emitting lone UTF-16 surrogates.
 */
export function compactTextToCharBudget(
  text: string,
  maxChars: number,
  pointerLabel?: string,
): { text: string; compacted: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, compacted: false };
  }

  const marker = pointerLabel
    ? `\n\n[...compacted from ${trimmed.length} chars; full artifact stored at ${pointerLabel}...]\n\n`
    : `\n\n[...compacted from ${trimmed.length} chars...]\n\n`;

  if (maxChars <= marker.length + 80) {
    return { text: sliceUtf16Safe(trimmed, 0, Math.max(0, maxChars)), compacted: true };
  }

  const singleMarkerUsable = maxChars - marker.length;
  const headBudget = Math.max(30, Math.floor(singleMarkerUsable * 0.36));
  const tailBudget = Math.max(30, Math.floor(singleMarkerUsable * 0.28));

  const head = sliceUtf16Safe(trimmed, 0, headBudget).trimEnd();
  const tailStart = Math.max(headBudget, trimmed.length - tailBudget);
  const tail = sliceUtf16Safe(trimmed, tailStart, trimmed.length).trimStart();

  const midHeader = "[Key extracted lines]\n";
  // Account for the SECOND marker and midHeader before budgeting signalLines so tail is NEVER truncated.
  const midBudget = maxChars - head.length - tail.length - marker.length * 2 - midHeader.length;

  const signalLines: string[] = [];
  if (midBudget >= 32 && tailStart > headBudget) {
    const middleSlice = sliceUtf16Safe(trimmed, headBudget, tailStart);
    let midLen = 0;
    for (const rawLine of middleSlice.split("\n")) {
      const line = rawLine.trim();
      if (!line || !HIGH_SIGNAL_LINE_REGEX.test(line)) continue;
      const clipped = line.length > 220 ? `${sliceUtf16Safe(line, 0, 217)}...` : line;
      const sepLen = signalLines.length > 0 ? 1 : 0;
      if (midLen + sepLen + clipped.length > midBudget) break;
      signalLines.push(clipped);
      midLen += sepLen + clipped.length;
    }
  }

  if (signalLines.length > 0) {
    return {
      text: `${head}${marker}${midHeader}${signalLines.join("\n")}${marker}${tail}`,
      compacted: true,
    };
  }
  return {
    text: `${head}${marker}${tail}`,
    compacted: true,
  };
}

const NARRATIVE_RATIONALE_KINDS = new Set<HiveRecord["kind"]>([
  "decision",
  "handoff_note",
  "open_question",
]);

/**
 * Enforces the cross-family adversarial isolation invariant:
 * An adversarial review stage (`crossFamilyReviewOf`) MUST NEVER receive author rationale,
 * decisions, handoff narratives, open questions, consolidated narrative rationale, unattributed
 * agent posts, reviewer-self-authored stage posts, or any unverified blackboard claims.
 * Records originating from the reviewed stage, author family, or author account are withheld
 * unless they are verified `artifact_ref` pointers backed by a SHA-256 `evidencePackId` from
 * trusted `"dag"` or `"human"` provenance.
 */
export function isIsolatedFromAdversarialReview(
  record: HiveRecord,
  stage: Pick<ComposedNode, "crossFamilyReviewOf">,
  _runId?: string,
  reviewedAuthorFamily?: ModelFamily,
  reviewedAuthorAccountId?: string,
  reviewerFamily?: ModelFamily,
  reviewerAccountId?: string,
): boolean {
  if (!stage.crossFamilyReviewOf) return false;

  if (
    NARRATIVE_RATIONALE_KINDS.has(record.kind) ||
    record.provenance.containsNarrativeRationale === true
  ) {
    return true;
  }
  if (record.verificationStatus !== "verified") {
    return true;
  }

  const prov = record.provenance;
  // Always isolate records from the reviewed stage ID across ALL runs (prevents cross-run stage leakage).
  if (
    prov.stageId === stage.crossFamilyReviewOf ||
    prov.sourceStageIds?.includes(stage.crossFamilyReviewOf)
  ) {
    return true;
  }

  const isObjectiveVerifiedEvidenceRef =
    record.kind === "artifact_ref" &&
    Boolean(prov.evidencePackId) &&
    (prov.origin === "dag" || prov.origin === "human") &&
    !prov.containsNarrativeRationale &&
    prov.unattributedSource !== true;
  if (isObjectiveVerifiedEvidenceRef) {
    return false;
  }

  // Isolate author model family & author account (including consolidated/deduplicated source provenance).
  if (
    reviewedAuthorFamily &&
    (prov.modelFamily === reviewedAuthorFamily ||
      prov.sourceFamilies?.includes(reviewedAuthorFamily))
  ) {
    return true;
  }
  if (
    reviewedAuthorAccountId &&
    (prov.accountId === reviewedAuthorAccountId ||
      prov.sourceAccountIds?.includes(reviewedAuthorAccountId))
  ) {
    return true;
  }

  // Prevent reviewer self-authoring bias from non-human records (or human records merged with agent provenance).
  const hasAutomatedFamilyTaint =
    prov.origin !== "human" ||
    Boolean(prov.modelFamily) ||
    Boolean(prov.sourceFamilies && prov.sourceFamilies.length > 0) ||
    Boolean(prov.sourceAccountIds && prov.sourceAccountIds.length > 0) ||
    Boolean(prov.sourceStageIds && prov.sourceStageIds.length > 0);
  if (hasAutomatedFamilyTaint) {
    if (
      reviewerFamily &&
      (prov.modelFamily === reviewerFamily || prov.sourceFamilies?.includes(reviewerFamily))
    ) {
      return true;
    }
    if (
      reviewerAccountId &&
      ((prov.origin !== "human" && prov.accountId === reviewerAccountId) ||
        prov.sourceAccountIds?.includes(reviewerAccountId))
    ) {
      return true;
    }
  }
  if (prov.unattributedSource === true) {
    return true;
  }
  if (prov.origin !== "human") {
    // Unattributed agent/radar/consolidation records without family provenance cannot prove cross-family independence.
    const hasFamilyAttribution =
      Boolean(prov.modelFamily) || Boolean(prov.sourceFamilies && prov.sourceFamilies.length > 0);
    if (!hasFamilyAttribution) {
      return true;
    }
  }

  return false;
}

function formatHiveRecordBullet(record: HiveRecord, maxChars: number): string {
  const badges: string[] = [record.kind];
  if (record.verificationStatus === "verified") badges.push("verified");
  if (record.staleness === "potentially_stale") badges.push("STALE-CHECK-NEEDED");
  if (record.confirmations > 1) badges.push(`x${record.confirmations}`);
  const filesPart =
    record.relatedFiles.length > 0 ? ` | files: ${record.relatedFiles.slice(0, 4).join(", ")}` : "";
  const header = `- [${badges.join(", ")}] ${record.title} (${record.id}${filesPart}): `;
  const staleNote =
    record.staleness === "potentially_stale" && record.staleReason
      ? ` [Caution: ${sliceUtf16Safe(record.staleReason, 0, 80)}]`
      : "";
  const remaining = Math.max(32, maxChars - header.length - staleNote.length);
  const body =
    record.summary.length > remaining
      ? `${sliceUtf16Safe(record.summary, 0, Math.max(8, remaining - 3)).trimEnd()}...`
      : record.summary;
  return `${header}${body}${staleNote}`;
}

/**
 * Budget-aware Hive Context Compiler for Auto-Composer DAG stages and multi-agent runs.
 * Packs:
 *  1. Stage objective & constraints (never truncated),
 *  2. Direct upstream dependencies (deterministically compacted if oversized),
 *  3. High-priority Hive contracts & failed attempts (preventing repeated dead ends),
 *  4. Relevant workspace blackboard & consolidated memory records.
 * Enforces strict trust-tier bounds and cross-family adversarial review isolation.
 */
export function compileStageContext(input: CompileStageContextInput): CompiledContextPacket {
  const tokenBudget = deriveStageTokenBudget(
    input.targetModelId,
    input.tokenBudget,
    input.customModelCatalog,
  );
  const charBudget = Math.floor(tokenBudget * 3.8);
  const maxTrustTier: TrustTier = input.trustTier ?? "private";
  const adversarialIsolationActive = Boolean(input.stage.crossFamilyReviewOf);
  const reviewerFamily = input.targetModelId
    ? lookupModelSpec(input.targetModelId, input.customModelCatalog).family
    : undefined;

  const headerLines = [
    `Goal: ${input.goal}`,
    `Stage (${input.stage.id}): ${input.stage.title}`,
    input.stage.description,
  ];
  if (adversarialIsolationActive) {
    headerLines.push(
      `Isolation Mode: Adversarial cross-family review of '${input.stage.crossFamilyReviewOf}'. Author rationale and unverified author notes have been withheld; judge strictly against objective specs, diffs, and verified evidence.`,
    );
  }
  const headerBlock = headerLines.filter(Boolean).join("\n");

  const sections: string[] = [headerBlock];
  let usedChars = headerBlock.length;
  const compactedDependencies: string[] = [];

  // 2. Pack direct upstream dependencies (up to 55% of remaining budget).
  if (input.dependencies.length > 0) {
    const depBudgetTotal = Math.max(
      400,
      Math.floor(
        (charBudget - usedChars) * (input.hiveHits && input.hiveHits.length > 0 ? 0.55 : 0.9),
      ),
    );
    const perDepBudget = Math.max(240, Math.floor(depBudgetTotal / input.dependencies.length));
    const depChunks: string[] = [];

    for (const dep of input.dependencies) {
      const rawOutput = dep.output || "(empty)";
      const pointer = input.runId ? `run:${input.runId}/${dep.nodeId}` : `stage:${dep.nodeId}`;
      const { text, compacted } = compactTextToCharBudget(rawOutput, perDepBudget, pointer);
      if (compacted) compactedDependencies.push(dep.nodeId);
      depChunks.push(`## Output of ${dep.nodeId}\n${text}`);
    }

    const depSection = `\nContext from prior stages:\n${depChunks.join("\n\n")}`;
    sections.push(depSection);
    usedChars += depSection.length;
  }

  // 3. Filter and pack Hive Blackboard & Consolidated Memory hits within remaining budget.
  const includedRecordIds: string[] = [];
  const includedSignalSeqs: number[] = [];
  const staleWarnings: string[] = [];
  let excludedForIsolationCount = 0;
  let excludedForTrustTierCount = 0;
  let includedZeroDataRetentionRecord = false;

  // 2.5. Non-disruptive Peer Coordination Delta (compact leases + unread signals).
  // Strictly withheld on adversarial cross-family review stages so reviewers never see peer chatter.
  const rawPeerLeases = input.peerLeases ?? [];
  const rawUnreadSignals = input.unreadSignals ?? [];
  if (adversarialIsolationActive) {
    excludedForIsolationCount += rawPeerLeases.length + rawUnreadSignals.length;
  } else if (rawPeerLeases.length > 0 || rawUnreadSignals.length > 0) {
    const coordBudget = Math.min(640, charBudget - usedChars - 160);
    if (coordBudget >= 96) {
      const coordLines: string[] = [];
      let coordChars = 0;
      const pushCoordLine = (line: string): boolean => {
        if (coordChars + line.length + 1 > coordBudget) return false;
        coordLines.push(line);
        coordChars += line.length + 1;
        return true;
      };

      let includedLeases = 0;
      for (const lease of rawPeerLeases) {
        if (lease.quarantined || lease.origin === "sandbox") continue;
        const leaseTier: TrustTier = lease.trustTier ?? "private";
        const leaseRequiresZdr =
          lease.requireZeroDataRetention === true || leaseTier === "regulated";
        if (
          !isTrustTierAllowed(leaseTier, maxTrustTier) ||
          (leaseRequiresZdr && input.accountZeroDataRetention !== true)
        ) {
          excludedForTrustTierCount += 1;
          continue;
        }
        if (includedLeases >= 3) break;
        const paths = lease.scopePaths.slice(0, 3).join(", ");
        const intent = sliceUtf16Safe(lease.intent, 0, 80);
        if (pushCoordLine(`- [lease:${lease.mode}] ${lease.agentId} holds ${paths} (${intent})`)) {
          includedLeases += 1;
          if (leaseRequiresZdr) {
            includedZeroDataRetentionRecord = true;
          }
        }
      }

      for (const sig of rawUnreadSignals) {
        if (sig.quarantined || sig.origin === "sandbox") continue;
        const sigRequiresZdr =
          sig.requireZeroDataRetention === true || sig.trustTier === "regulated";
        if (
          !isTrustTierAllowed(sig.trustTier, maxTrustTier) ||
          (sigRequiresZdr && input.accountZeroDataRetention !== true)
        ) {
          excludedForTrustTierCount += 1;
          continue;
        }
        if (includedSignalSeqs.length >= 4) break;
        const filesTag =
          sig.scopeFiles.length > 0 ? ` [${sig.scopeFiles.slice(0, 2).join(", ")}]` : "";
        const refTag = sig.refRecordId ? ` ref:${sig.refRecordId}` : "";
        const summary = sliceUtf16Safe(sig.summary, 0, 120);
        if (
          !pushCoordLine(
            `- [signal#${sig.seq}:${sig.kind}] ${sig.fromAgentId}${filesTag}: ${summary}${refTag}`,
          )
        ) {
          // Stop on first budget-clipped signal so `includedSignalSeqs` is always a contiguous FIFO prefix
          // and callers advancing a monotonic cursor never skip over an unread signal.
          break;
        }
        includedSignalSeqs.push(sig.seq);
        if (sigRequiresZdr) {
          includedZeroDataRetentionRecord = true;
        }
      }

      if (coordLines.length > 0) {
        const coordSection = `\nPeer Coordination Delta (avoid conflicting edits; no reply needed unless blocked):\n${coordLines.join("\n")}`;
        sections.push(coordSection);
        usedChars += coordSection.length;
      }
    }
  }

  const filteredHits: HiveSearchHit[] = [];
  for (const hit of input.hiveHits ?? []) {
    const rec = hit.record;
    if (rec.verificationStatus === "quarantined" || rec.status !== "active") {
      continue;
    }
    if (
      !isTrustTierAllowed(rec.trustTier, maxTrustTier) ||
      ((rec.requireZeroDataRetention === true || rec.trustTier === "regulated") &&
        input.accountZeroDataRetention !== true)
    ) {
      excludedForTrustTierCount += 1;
      continue;
    }
    if (
      isIsolatedFromAdversarialReview(
        rec,
        input.stage,
        input.runId,
        input.reviewedAuthorFamily,
        input.reviewedAuthorAccountId,
        reviewerFamily,
        input.reviewerAccountId,
      )
    ) {
      excludedForIsolationCount += 1;
      continue;
    }
    filteredHits.push(hit);
  }

  // Prioritize contracts, failed attempts, and known pitfalls first so agents never repeat dead ends.
  const priorityKinds = new Set([
    "failed_attempt",
    "known_pitfall",
    "interface_contract",
    "architecture_invariant",
  ]);
  const orderedHits = [
    ...filteredHits.filter((h) => priorityKinds.has(h.record.kind)),
    ...filteredHits.filter((h) => !priorityKinds.has(h.record.kind)),
  ];

  const remainingForHive = charBudget - usedChars - 80;
  if (orderedHits.length > 0 && remainingForHive >= 160) {
    const hiveLines: string[] = [];
    let hiveChars = 0;
    for (const hit of orderedHits) {
      const budgetLeft = remainingForHive - hiveChars;
      if (budgetLeft < 96) break;
      const line = formatHiveRecordBullet(hit.record, Math.min(budgetLeft - 1, 480));
      if (hiveChars + line.length + 1 > remainingForHive) continue;
      hiveLines.push(line);
      hiveChars += line.length + 1;
      includedRecordIds.push(hit.record.id);
      if (hit.record.requireZeroDataRetention === true || hit.record.trustTier === "regulated") {
        includedZeroDataRetentionRecord = true;
      }
      if (hit.record.staleness === "potentially_stale") {
        staleWarnings.push(
          `${hit.record.id} (${hit.record.title}): ${hit.record.staleReason ?? "referenced file changed"}`,
        );
      }
    }

    if (hiveLines.length > 0) {
      const label = adversarialIsolationActive
        ? "\nVerified Hive Constraints & Known Pitfalls (adversarially isolated):"
        : "\nShared Hive Context (Workspace Blackboard & Consolidated Memory):";
      sections.push(`${label}\n${hiveLines.join("\n")}`);
    }
  }

  const prompt = sections.join("\n");
  return {
    stageId: input.stage.id,
    prompt,
    estimatedTokens: estimateContextTokens(prompt),
    tokenBudget,
    includedRecordIds,
    ...(includedSignalSeqs.length > 0 ? { includedSignalSeqs } : {}),
    includedZeroDataRetentionRecord,
    compactedDependencies,
    excludedForIsolationCount,
    excludedForTrustTierCount,
    staleWarnings,
    adversarialIsolationActive,
  };
}
