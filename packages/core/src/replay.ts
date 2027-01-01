import os from "node:os";
import path from "node:path";
import type { ArenaRunRecord } from "./arena.js";
import { lookupModelSpec } from "./benchmarks.js";
import { redactPotentialSecrets } from "./hiveMemory.js";
import { redactLocalPathsInTelemetryText, scrubSensitiveTelemetryText } from "./liveTelemetry.js";
import type {
  ModelFamily,
  ProviderKind,
  RoutingPreset,
  SwarmRunRecord,
  SwarmTopology,
  SwarmWorkerResult,
  TaskClass,
} from "./types.js";

const SAFE_REPLAY_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const WORKER_ROUND_SLOT_REGEX = /^debate-r(\d+)-d(\d+)$/;

const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}\b/gi;
const OPAQUE_ID_REGEX =
  /\b(?:(?:acct|org|cus)_[A-Za-z0-9_-]{4,}|(?:account|user|sub|proj|workspace)_(?:(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{4,}|[A-Za-z0-9_-]{6,}))\b/gi;
const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const FILE_URI_REGEX = /file:\/\/(?:[^\s"'`<>|;:,)]|:(?![\s"'`<>|;,)]|$))+/gi;
const POSIX_USER_PATH_REGEX = /(?:\/Users|\/home)\/[^\s"'`<>|;:,)]+/g;
const WINDOWS_USER_PATH_REGEX = /[A-Za-z]:[\\/]Users[\\/][^\s"'`<>|;:,)]+/gi;

const DEFAULT_MAX_SUMMARY_CHARS = 1_200;
const MAX_HIGHLIGHTS_PER_BUCKET = 6;
const WATERFALL_BAR_WIDTH = 30;

const KIND_ORDER: Record<ReplaySpan["kind"], number> = {
  worker: 0,
  contestant: 0,
  synthesizer: 1,
  judge: 1,
};

export interface ReplaySpan {
  id: string;
  label: string;
  kind: "worker" | "synthesizer" | "contestant" | "judge";
  role?: string;
  round?: number;
  debaterSlot?: number;
  status: string;
  provider?: ProviderKind;
  family?: ModelFamily;
  modelId?: string;
  accountLabel?: string;
  startOffsetMs: number;
  durationMs: number;
  ttftMs?: number | null;
  attempts?: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  estimatedAvoidedPaygUsd: number;
  errorSummary?: string;
}

export interface ReplayDocument {
  schemaVersion: 1;
  kind: "swarm" | "arena";
  id: string;
  status: string;
  title: string;
  topology?: SwarmTopology;
  taskClass?: TaskClass;
  preset: RoutingPreset;
  createdAt: string;
  completedAt?: string;
  totalDurationMs: number;
  totals: {
    spanCount: number;
    completedCount: number;
    failedCount: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    estimatedAvoidedPaygUsd: number;
    failoverCount: number;
  };
  waterfall: ReplaySpan[];
  modelSummary: Array<{
    modelId: string;
    family?: ModelFamily;
    provider?: ProviderKind;
    spans: number;
    completed: number;
    avgDurationMs: number;
    totalTokens: number;
    estimatedCostUsd: number;
    estimatedAvoidedPaygUsd: number;
  }>;
  debate?: {
    rounds: Array<{
      round: number;
      participants: number;
      completed: number;
      avgDurationMs: number;
    }>;
    highlights: {
      consensus: string[];
      blindSpots: string[];
      dissent: string[];
      provenance: string[];
    };
  };
  judge?: {
    status: string;
    judgeModelId?: string;
    judgeFamily?: ModelFamily;
    crossFamily: boolean;
    winnerModelId?: string;
    verdictSummary: string;
    scores: Array<{
      label: string;
      modelId: string;
      overallScore: number;
      accuracy: number;
      completeness: number;
      clarity: number;
      conciseness: number;
      rationale: string;
    }>;
  };
  synthesisSummary?: string;
}

export interface ReplayBuildOptions {
  homeDir?: string;
  maxSummaryChars?: number;
}

/**
 * Strict safe identifier check shared across replay HTTP exports and CLI lookup.
 */
export function assertSafeReplayId(raw: string, label = "replay ID"): string {
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${label}: must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    UNSAFE_KEYS.has(trimmed) ||
    trimmed.includes("\r") ||
    trimmed.includes("\n") ||
    !SAFE_REPLAY_ID_REGEX.test(trimmed)
  ) {
    throw new Error(
      `Invalid ${label} '${raw.slice(0, 64)}': must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$.`,
    );
  }
  return trimmed;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10_000) / 10_000;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFinite(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return Math.round(ms);
  }
  return null;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Strips 7-bit and 8-bit C1 ANSI CSI/OSC/ESC terminal sequences and non-printable control characters in O(n) time.
 */
export function stripAnsiAndControlChars(raw: string): string {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? raw.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // 7-bit CSI sequence: ESC [ [0-?]* [ -/]* [@-~]
        i += 2;
        while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d) {
        // 7-bit OSC sequence: ESC ] ... (BEL | 8-bit ST | ESC \)
        i += 2;
        while (i < len) {
          const c = raw.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      // 2-byte ESC sequence
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      // 8-bit C1 CSI sequence: 0x9B [0-?]* [ -/]* [@-~]
      i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x30 && raw.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && raw.charCodeAt(i) >= 0x20 && raw.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && raw.charCodeAt(i) >= 0x40 && raw.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d) {
      // 8-bit C1 OSC sequence: 0x9D ... (BEL | 8-bit ST | ESC \)
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      i += 1;
      continue;
    }
    out += raw.charAt(i);
    i += 1;
  }
  return out;
}

function redactHostUserPaths(text: string, homeDir: string): string {
  let out = text
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]");
  const resolvedHome = path.resolve(homeDir);
  if (resolvedHome && resolvedHome !== "/" && resolvedHome.length > 1) {
    out = out.replace(
      new RegExp(`${escapeRegex(resolvedHome)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
      "[redacted-path]",
    );
  }
  if (homeDir && homeDir !== resolvedHome && homeDir !== "/" && homeDir.length > 1) {
    out = out.replace(
      new RegExp(`${escapeRegex(homeDir)}(?:[\\\\/][^\\s"'\`<>|;:,)]*)?`, "g"),
      "[redacted-path]",
    );
  }
  out = out.replace(POSIX_USER_PATH_REGEX, "[redacted-path]");
  return out;
}

/**
 * Strict zero-PII / zero-host-path / zero-secret scrubber applied to every replay text field.
 */
export function scrubReplayText(
  raw: string | undefined,
  opts?: { homeDir?: string; maxChars?: number },
): string {
  if (typeof raw !== "string" || !raw) return "";
  const homeDir = opts?.homeDir ?? os.homedir();
  let text = stripAnsiAndControlChars(raw);
  // Redact multiline PEM private keys & tokens before line collapsing.
  text = redactPotentialSecrets(text);
  text = redactHostUserPaths(text, homeDir);
  text = redactLocalPathsInTelemetryText(text, homeDir);
  text = scrubSensitiveTelemetryText(text);
  text = redactPotentialSecrets(text);
  text = text
    .replace(FILE_URI_REGEX, "[redacted-path]")
    .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
    .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
    .replace(EMAIL_REGEX, "[redacted-email]")
    .replace(OPAQUE_ID_REGEX, "[redacted-id]")
    .replace(UUID_REGEX, "[redacted-uuid]")
    .replace(/\s+/g, " ")
    .trim();
  if (opts?.maxChars !== undefined && opts.maxChars > 0) {
    return truncateText(text, opts.maxChars);
  }
  return text;
}

function scrubMultilineRawForParsing(raw: string, homeDir: string): string {
  if (!raw) return "";
  let text = stripAnsiAndControlChars(raw);
  text = redactPotentialSecrets(text);
  text = redactHostUserPaths(text, homeDir);
  return text
    .split(/\r?\n/)
    .map((line) => {
      const cleaned = redactPotentialSecrets(
        scrubSensitiveTelemetryText(redactLocalPathsInTelemetryText(line, homeDir)),
      );
      return cleaned
        .replace(FILE_URI_REGEX, "[redacted-path]")
        .replace(WINDOWS_USER_PATH_REGEX, "[redacted-path]")
        .replace(POSIX_USER_PATH_REGEX, "[redacted-path]")
        .replace(EMAIL_REGEX, "[redacted-email]")
        .replace(OPAQUE_ID_REGEX, "[redacted-id]")
        .replace(UUID_REGEX, "[redacted-uuid]");
    })
    .join("\n");
}

function resolveMaxSummaryChars(opts?: ReplayBuildOptions): number {
  const raw = opts?.maxSummaryChars;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 32) {
    return Math.min(8_000, Math.floor(raw));
  }
  return DEFAULT_MAX_SUMMARY_CHARS;
}

function inferRoundAndSlot(result: SwarmWorkerResult): { round?: number; debaterSlot?: number } {
  const match = WORKER_ROUND_SLOT_REGEX.exec(result.workerId);
  const parsedRound = match ? Number(match[1]) : undefined;
  const parsedSlot = match ? Number(match[2]) : undefined;
  const round =
    typeof result.round === "number" && Number.isInteger(result.round) && result.round >= 1
      ? result.round
      : parsedRound;
  const debaterSlot =
    typeof result.debaterSlot === "number" &&
    Number.isInteger(result.debaterSlot) &&
    result.debaterSlot >= 1
      ? result.debaterSlot
      : parsedSlot;
  return { round, debaterSlot };
}

function anonymizeSlotLabel(slot: number): string {
  const idx = Math.max(1, Math.min(26, Math.floor(slot))) - 1;
  return `Debater ${String.fromCharCode(65 + idx)}`;
}

function estimateSwarmSpanCosts(
  result: SwarmWorkerResult,
  totalTokens: number,
): { estimatedCostUsd: number; estimatedAvoidedPaygUsd: number } {
  const directCost = round4(nonNegFinite(result.usage?.estimatedCostUsd));
  let paygEquiv = 0;
  if (totalTokens > 0 && result.modelId) {
    const spec = lookupModelSpec(result.modelId);
    if (spec.paygBlendedCostPer1M > 0 && result.provider !== "local") {
      paygEquiv = round4((totalTokens / 1_000_000) * spec.paygBlendedCostPer1M);
    }
  }
  const avoided =
    directCost === 0 ? paygEquiv : paygEquiv > directCost ? round4(paygEquiv - directCost) : 0;
  return { estimatedCostUsd: directCost, estimatedAvoidedPaygUsd: avoided };
}

function sortWaterfallSpans(spans: ReplaySpan[]): ReplaySpan[] {
  return spans.slice().sort((a, b) => {
    if (a.startOffsetMs !== b.startOffsetMs) return a.startOffsetMs - b.startOffsetMs;
    if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (a.round !== undefined && b.round !== undefined && a.round !== b.round) {
      return a.round - b.round;
    }
    return a.id.localeCompare(b.id);
  });
}

function computeModelSummary(spans: readonly ReplaySpan[]): ReplayDocument["modelSummary"] {
  const grouped = new Map<
    string,
    {
      modelId: string;
      family?: ModelFamily;
      provider?: ProviderKind;
      spans: number;
      completed: number;
      sumDurationMs: number;
      totalTokens: number;
      estimatedCostUsd: number;
      estimatedAvoidedPaygUsd: number;
    }
  >();

  for (const span of spans) {
    const modelId = span.modelId?.trim() || "unassigned";
    const entry = grouped.get(modelId) ?? {
      modelId,
      ...(span.family ? { family: span.family } : {}),
      ...(span.provider ? { provider: span.provider } : {}),
      spans: 0,
      completed: 0,
      sumDurationMs: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      estimatedAvoidedPaygUsd: 0,
    };
    if (!entry.family && span.family) entry.family = span.family;
    if (!entry.provider && span.provider) entry.provider = span.provider;
    entry.spans += 1;
    if (span.status === "completed") entry.completed += 1;
    entry.sumDurationMs += span.durationMs;
    entry.totalTokens += span.totalTokens;
    entry.estimatedCostUsd = round4(entry.estimatedCostUsd + span.estimatedCostUsd);
    entry.estimatedAvoidedPaygUsd = round4(
      entry.estimatedAvoidedPaygUsd + span.estimatedAvoidedPaygUsd,
    );
    grouped.set(modelId, entry);
  }

  return [...grouped.values()]
    .map((entry) => ({
      modelId: entry.modelId,
      ...(entry.family ? { family: entry.family } : {}),
      ...(entry.provider ? { provider: entry.provider } : {}),
      spans: entry.spans,
      completed: entry.completed,
      avgDurationMs: entry.spans > 0 ? Math.round(entry.sumDurationMs / entry.spans) : 0,
      totalTokens: entry.totalTokens,
      estimatedCostUsd: entry.estimatedCostUsd,
      estimatedAvoidedPaygUsd: entry.estimatedAvoidedPaygUsd,
    }))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      if (b.spans !== a.spans) return b.spans - a.spans;
      return a.modelId.localeCompare(b.modelId);
    });
}

function computeTotals(spans: readonly ReplaySpan[]): ReplayDocument["totals"] {
  let completedCount = 0;
  let failedCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;
  let estimatedAvoidedPaygUsd = 0;
  let failoverCount = 0;

  for (const span of spans) {
    if (span.status === "completed") {
      completedCount += 1;
    } else if (
      span.status === "failed" ||
      span.status === "timed_out" ||
      span.status === "cancelled"
    ) {
      failedCount += 1;
    }
    inputTokens += span.inputTokens;
    outputTokens += span.outputTokens;
    totalTokens += span.totalTokens;
    estimatedCostUsd = round4(estimatedCostUsd + span.estimatedCostUsd);
    estimatedAvoidedPaygUsd = round4(estimatedAvoidedPaygUsd + span.estimatedAvoidedPaygUsd);
    failoverCount += Math.max(0, (span.attempts ?? 1) - 1);
  }

  return {
    spanCount: spans.length,
    completedCount,
    failedCount,
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    estimatedAvoidedPaygUsd,
    failoverCount,
  };
}

type DebateHighlightBucket = "consensus" | "blindSpots" | "dissent" | "provenance";

function classifyDebateHeading(headingText: string): DebateHighlightBucket | null {
  const lower = headingText.toLowerCase();
  if (/provenance|round\s*matrix|attribution/.test(lower)) return "provenance";
  if (/dissent|minority|unresolved|disagree|rebuttal|concession/.test(lower)) return "dissent";
  if (/blind\s*spots?|edge\s*cases?|flaws?|risks?|pitfalls?/.test(lower)) return "blindSpots";
  if (/consensus|final\s+answer|unified\s+recommendation|revised\s+position|verdict/.test(lower)) {
    return "consensus";
  }
  return null;
}

function pushBoundedUnique(target: string[], candidate: string, homeDir: string): void {
  if (target.length >= MAX_HIGHLIGHTS_PER_BUCKET) return;
  const cleaned = scrubReplayText(candidate, { homeDir, maxChars: 240 });
  if (!cleaned || cleaned.length < 4) return;
  if (!target.includes(cleaned)) {
    target.push(cleaned);
  }
}

function parseDebateSectionsFromText(
  rawText: string,
  homeDir: string,
  buckets: Record<DebateHighlightBucket, string[]>,
  allowedBuckets?: ReadonlySet<DebateHighlightBucket>,
): void {
  if (!rawText) return;
  const scrubbed = scrubMultilineRawForParsing(rawText, homeDir);
  const lines = scrubbed.split("\n");
  let activeBucket: DebateHighlightBucket | null = null;
  let tableHeaderSeen = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Markdown heading: # Heading
    const mdHeading = /^#{1,6}\s+(.+)$/.exec(line);
    if (mdHeading) {
      const heading = (mdHeading[1] ?? "").replace(/\*\*/g, "").trim();
      const matched = classifyDebateHeading(heading);
      activeBucket = matched && (!allowedBuckets || allowedBuckets.has(matched)) ? matched : null;
      tableHeaderSeen = false;
      continue;
    }

    // Bold numbered or standalone heading: 1. **Blind Spots** — optional inline text
    const boldHeading = /^(?:\d+[.)]\s*)?\*\*([^*]{3,90})\*\*(?:\s*[-—:]\s*(.*))?$/.exec(line);
    if (boldHeading) {
      const matched = classifyDebateHeading(boldHeading[1] ?? "");
      if (matched) {
        activeBucket = !allowedBuckets || allowedBuckets.has(matched) ? matched : null;
        tableHeaderSeen = false;
        const inlineRemainder = (boldHeading[2] ?? "").trim();
        if (activeBucket && inlineRemainder) {
          pushBoundedUnique(buckets[activeBucket], inlineRemainder, homeDir);
        }
        continue;
      }
    }

    if (!activeBucket) continue;

    // Markdown table row inside Provenance or similar section
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-+:?$/.test(c) || c === "")) {
        tableHeaderSeen = true;
        continue;
      }
      if (!tableHeaderSeen && /debater|worker|model|round/i.test(cells.join(" "))) {
        tableHeaderSeen = true;
        continue;
      }
      const compactRow = cells.filter((c) => c.length > 0).join(" · ");
      if (compactRow) {
        pushBoundedUnique(buckets[activeBucket], compactRow, homeDir);
      }
      continue;
    }

    // Bullet / numbered list item
    const bullet = /^(?:[-*+•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet?.[1]) {
      pushBoundedUnique(buckets[activeBucket], bullet[1].replace(/\*\*/g, ""), homeDir);
      continue;
    }

    // Plain substantive line inside active section
    pushBoundedUnique(buckets[activeBucket], line.replace(/\*\*/g, ""), homeDir);
  }
}

function buildDebateSection(
  record: SwarmRunRecord,
  workerSpans: readonly ReplaySpan[],
  homeDir: string,
): NonNullable<ReplayDocument["debate"]> {
  const byRound = new Map<number, ReplaySpan[]>();
  for (const span of workerSpans) {
    const r = span.round ?? 1;
    const list = byRound.get(r) ?? [];
    list.push(span);
    byRound.set(r, list);
  }

  const rounds = [...byRound.keys()]
    .sort((a, b) => a - b)
    .map((round) => {
      const list = byRound.get(round) ?? [];
      const completed = list.filter((s) => s.status === "completed");
      const latencyPool = completed.length > 0 ? completed : list;
      const avgDurationMs =
        latencyPool.length > 0
          ? Math.round(latencyPool.reduce((sum, s) => sum + s.durationMs, 0) / latencyPool.length)
          : 0;
      return {
        round,
        participants: list.length,
        completed: completed.length,
        avgDurationMs,
      };
    });

  const highlights: Record<DebateHighlightBucket, string[]> = {
    consensus: [],
    blindSpots: [],
    dissent: [],
    provenance: [],
  };

  // Primary extraction from synthesis / judge output
  if (record.synthesis?.output) {
    parseDebateSectionsFromText(record.synthesis.output, homeDir, highlights);
  }

  // Fallback extraction from completed worker outputs for any empty bucket
  const missingBuckets = new Set<DebateHighlightBucket>();
  if (highlights.consensus.length === 0) missingBuckets.add("consensus");
  if (highlights.blindSpots.length === 0) missingBuckets.add("blindSpots");
  if (highlights.dissent.length === 0) missingBuckets.add("dissent");

  if (missingBuckets.size > 0) {
    const orderedResults = record.results
      .filter((r) => r.status === "completed" && typeof r.output === "string" && r.output.trim())
      .slice()
      .sort((a, b) => (inferRoundAndSlot(b).round ?? 1) - (inferRoundAndSlot(a).round ?? 1));
    for (const res of orderedResults) {
      if (res.output) {
        parseDebateSectionsFromText(res.output, homeDir, highlights, missingBuckets);
      }
    }
  }

  // Consensus fallback from synthesis/summary prose if headings were omitted
  if (highlights.consensus.length === 0) {
    const fallbackText = record.synthesis?.output || record.summary || "";
    if (fallbackText) {
      const scrubbed = scrubMultilineRawForParsing(fallbackText, homeDir);
      for (const line of scrubbed.split("\n")) {
        const trimmed = line
          .replace(/^#{1,6}\s+/, "")
          .replace(/^(?:[-*+•]|\d+[.)])\s+/, "")
          .trim();
        if (trimmed && !trimmed.startsWith("|")) {
          pushBoundedUnique(highlights.consensus, trimmed, homeDir);
        }
        if (highlights.consensus.length >= 3) break;
      }
    }
  }

  // Provenance deterministic fallback from worker results
  if (highlights.provenance.length === 0) {
    const bySlot = new Map<
      number,
      { rounds: number[]; completed: number; modelId: string; family: string; provider: string }
    >();
    for (const res of record.results) {
      const { round, debaterSlot } = inferRoundAndSlot(res);
      const slotKey = debaterSlot ?? 0;
      const entry = bySlot.get(slotKey) ?? {
        rounds: [],
        completed: 0,
        modelId: res.modelId ?? "unassigned",
        family: res.family ?? "unknown",
        provider: res.provider ?? "unknown",
      };
      if (round !== undefined && !entry.rounds.includes(round)) entry.rounds.push(round);
      if (res.status === "completed") entry.completed += 1;
      bySlot.set(slotKey, entry);
    }
    const sortedSlots = [...bySlot.keys()].sort((a, b) => a - b);
    for (const slot of sortedSlots) {
      const info = bySlot.get(slot);
      if (!info) continue;
      const label = slot >= 1 ? anonymizeSlotLabel(slot) : "Worker";
      const roundsTag =
        info.rounds.length > 0
          ? info.rounds
              .sort((a, b) => a - b)
              .map((r) => `R${r}`)
              .join("/")
          : "R1";
      pushBoundedUnique(
        highlights.provenance,
        `${label} (${roundsTag}): ${info.modelId} [${info.family}/${info.provider}] — ${info.completed}/${Math.max(1, info.rounds.length)} completed`,
        homeDir,
      );
    }
    if (record.synthesis?.modelId) {
      pushBoundedUnique(
        highlights.provenance,
        `Judge/Synthesizer: ${record.synthesis.modelId} [${record.synthesis.family ?? "unknown"}/${record.synthesis.provider ?? "unknown"}] (${record.synthesis.status})`,
        homeDir,
      );
    }
  }

  return { rounds, highlights };
}

/**
 * Builds a deterministic, zero-PII `ReplayDocument` from a `SwarmRunRecord`.
 */
export function buildSwarmReplay(
  record: SwarmRunRecord,
  opts?: ReplayBuildOptions,
): ReplayDocument {
  const homeDir = opts?.homeDir ?? os.homedir();
  const maxSummaryChars = resolveMaxSummaryChars(opts);
  const createdMs = parseTimestampMs(record.createdAt);
  const completedMs = parseTimestampMs(record.completedAt);

  // Collect all valid raw start timestamps so baseMs handles out-of-order/skewed timestamps deterministically.
  const startCandidates: number[] = [];
  if (createdMs !== null) startCandidates.push(createdMs);

  const workerMeta = (record.results ?? []).map((result) => {
    const startedMs = parseTimestampMs(result.startedAt);
    const endedMs = parseTimestampMs(result.completedAt);
    const durationMs =
      typeof result.durationMs === "number" &&
      Number.isFinite(result.durationMs) &&
      result.durationMs >= 0
        ? Math.round(result.durationMs)
        : startedMs !== null && endedMs !== null
          ? Math.max(0, endedMs - startedMs)
          : 0;
    const inferredStartMs =
      startedMs ?? (endedMs !== null ? Math.max(0, endedMs - durationMs) : null);
    if (inferredStartMs !== null) startCandidates.push(inferredStartMs);
    return { result, inferredStartMs, durationMs };
  });

  let synthMeta: {
    result: SwarmWorkerResult;
    inferredStartMs: number | null;
    durationMs: number;
  } | null = null;
  if (record.synthesis) {
    const s = record.synthesis;
    const startedMs = parseTimestampMs(s.startedAt);
    const endedMs = parseTimestampMs(s.completedAt);
    const durationMs =
      typeof s.durationMs === "number" && Number.isFinite(s.durationMs) && s.durationMs >= 0
        ? Math.round(s.durationMs)
        : startedMs !== null && endedMs !== null
          ? Math.max(0, endedMs - startedMs)
          : 0;
    const inferredStartMs =
      startedMs ?? (endedMs !== null ? Math.max(0, endedMs - durationMs) : null);
    if (inferredStartMs !== null) startCandidates.push(inferredStartMs);
    synthMeta = { result: s, inferredStartMs, durationMs };
  }

  const baseMs = startCandidates.length > 0 ? Math.min(...startCandidates) : 0;

  // Compute worker spans; for debate rounds with missing timestamps, anchor cleanly to prior round end.
  const roundEndMs = new Map<number, number>();
  const rawWorkerSpans: ReplaySpan[] = [];
  const orderedMeta = workerMeta.slice().sort((a, b) => {
    const ra = inferRoundAndSlot(a.result).round ?? 0;
    const rb = inferRoundAndSlot(b.result).round ?? 0;
    return ra - rb;
  });

  for (const item of orderedMeta) {
    const { result, inferredStartMs, durationMs } = item;
    const { round, debaterSlot } =
      record.topology === "debate"
        ? inferRoundAndSlot(result)
        : { round: result.round, debaterSlot: result.debaterSlot };
    let startOffsetMs: number;
    if (inferredStartMs !== null) {
      startOffsetMs = Math.max(0, inferredStartMs - baseMs);
    } else if (round !== undefined && round > 1) {
      let priorEnd = 0;
      for (const [r, end] of roundEndMs.entries()) {
        if (r < round && end > priorEnd) priorEnd = end;
      }
      startOffsetMs = priorEnd;
    } else {
      startOffsetMs = 0;
    }

    if (round !== undefined) {
      const spanEnd = startOffsetMs + durationMs;
      roundEndMs.set(round, Math.max(roundEndMs.get(round) ?? 0, spanEnd));
    }

    const inputTokens = nonNegInt(result.usage?.inputTokens);
    const outputTokens = nonNegInt(result.usage?.outputTokens);
    const thinkingTokens = nonNegInt(result.usage?.thinkingTokens);
    const totalTokens =
      nonNegInt(result.usage?.totalTokens) || inputTokens + outputTokens + thinkingTokens;
    const costs = estimateSwarmSpanCosts(result, totalTokens);
    const cleanId = scrubReplayText(result.workerId, { homeDir, maxChars: 96 }) || "worker";
    const safeLabel =
      scrubReplayText(result.title || cleanId, { homeDir, maxChars: 140 }) || cleanId;
    const safeModelId = scrubReplayText(result.modelId, { homeDir, maxChars: 120 });
    const safeAccountLabel = scrubReplayText(result.accountLabel, { homeDir, maxChars: 96 });
    const safeError = scrubReplayText(result.error, { homeDir, maxChars: 240 });

    rawWorkerSpans.push({
      id: cleanId,
      label: safeLabel,
      kind: "worker",
      role: result.role,
      ...(round !== undefined ? { round } : {}),
      ...(debaterSlot !== undefined ? { debaterSlot } : {}),
      status: result.status,
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.family ? { family: result.family } : {}),
      ...(safeModelId ? { modelId: safeModelId } : {}),
      ...(safeAccountLabel ? { accountLabel: safeAccountLabel } : {}),
      startOffsetMs,
      durationMs,
      attempts:
        typeof result.attempts === "number" &&
        Number.isFinite(result.attempts) &&
        result.attempts >= 0
          ? Math.floor(result.attempts)
          : 1,
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: costs.estimatedCostUsd,
      estimatedAvoidedPaygUsd: costs.estimatedAvoidedPaygUsd,
      ...(safeError ? { errorSummary: safeError } : {}),
    });
  }

  const maxWorkerEnd = rawWorkerSpans.reduce(
    (max, span) => Math.max(max, span.startOffsetMs + span.durationMs),
    0,
  );

  const allSpans: ReplaySpan[] = [...rawWorkerSpans];

  if (synthMeta) {
    const { result: s, inferredStartMs, durationMs } = synthMeta;
    const startOffsetMs =
      inferredStartMs !== null ? Math.max(0, inferredStartMs - baseMs) : maxWorkerEnd;
    const inputTokens = nonNegInt(s.usage?.inputTokens);
    const outputTokens = nonNegInt(s.usage?.outputTokens);
    const thinkingTokens = nonNegInt(s.usage?.thinkingTokens);
    const totalTokens =
      nonNegInt(s.usage?.totalTokens) || inputTokens + outputTokens + thinkingTokens;
    const costs = estimateSwarmSpanCosts(s, totalTokens);
    const cleanId =
      scrubReplayText(s.workerId || "synthesizer", { homeDir, maxChars: 96 }) || "synthesizer";
    const safeLabel =
      scrubReplayText(s.title || "Synthesizer / Judge", { homeDir, maxChars: 140 }) ||
      "Synthesizer / Judge";
    const safeModelId = scrubReplayText(s.modelId, { homeDir, maxChars: 120 });
    const safeAccountLabel = scrubReplayText(s.accountLabel, { homeDir, maxChars: 96 });
    const safeError = scrubReplayText(s.error, { homeDir, maxChars: 240 });

    allSpans.push({
      id: cleanId,
      label: safeLabel,
      kind: "synthesizer",
      role: s.role || "synthesizer",
      status: s.status,
      ...(s.provider ? { provider: s.provider } : {}),
      ...(s.family ? { family: s.family } : {}),
      ...(safeModelId ? { modelId: safeModelId } : {}),
      ...(safeAccountLabel ? { accountLabel: safeAccountLabel } : {}),
      startOffsetMs,
      durationMs,
      attempts:
        typeof s.attempts === "number" && Number.isFinite(s.attempts) && s.attempts >= 0
          ? Math.floor(s.attempts)
          : 1,
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: costs.estimatedCostUsd,
      estimatedAvoidedPaygUsd: costs.estimatedAvoidedPaygUsd,
      ...(safeError ? { errorSummary: safeError } : {}),
    });
  }

  const waterfall = sortWaterfallSpans(allSpans);
  const maxSpanEnd = waterfall.reduce(
    (max, span) => Math.max(max, span.startOffsetMs + span.durationMs),
    0,
  );
  const wallDelta =
    completedMs !== null && startCandidates.length > 0 && completedMs >= baseMs
      ? completedMs - baseMs
      : 0;
  const totalDurationMs = Math.max(maxSpanEnd, wallDelta);

  const safeTitle =
    scrubReplayText(record.goal, { homeDir, maxChars: 300 }) || "Swarm execution replay";
  const rawSynthSummary = record.synthesis?.output || record.summary || record.error;
  const synthesisSummary = rawSynthSummary
    ? scrubReplayText(rawSynthSummary, { homeDir, maxChars: maxSummaryChars })
    : undefined;

  const debate =
    record.topology === "debate" ? buildDebateSection(record, rawWorkerSpans, homeDir) : undefined;

  return {
    schemaVersion: 1,
    kind: "swarm",
    id: stripAnsiAndControlChars(record.swarmId).trim(),
    status: record.status,
    title: safeTitle,
    topology: record.topology,
    preset: record.preset,
    createdAt: record.createdAt,
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    totalDurationMs,
    totals: computeTotals(waterfall),
    waterfall,
    modelSummary: computeModelSummary(waterfall),
    ...(debate ? { debate } : {}),
    ...(synthesisSummary ? { synthesisSummary } : {}),
  };
}

/**
 * Builds a deterministic, zero-PII `ReplayDocument` from an `ArenaRunRecord`.
 */
export function buildArenaReplay(
  record: ArenaRunRecord,
  opts?: ReplayBuildOptions,
): ReplayDocument {
  const homeDir = opts?.homeDir ?? os.homedir();
  const maxSummaryChars = resolveMaxSummaryChars(opts);
  const createdMs = parseTimestampMs(record.createdAt);
  const completedMs = parseTimestampMs(record.completedAt);

  const startCandidates: number[] = [];
  if (createdMs !== null) startCandidates.push(createdMs);

  const contestantMeta = (record.contestants ?? []).map((contestant) => {
    const startedMs = parseTimestampMs(contestant.startedAt);
    const endedMs = parseTimestampMs(contestant.completedAt);
    const durationMs =
      typeof contestant.durationMs === "number" &&
      Number.isFinite(contestant.durationMs) &&
      contestant.durationMs >= 0
        ? Math.round(contestant.durationMs)
        : startedMs !== null && endedMs !== null
          ? Math.max(0, endedMs - startedMs)
          : 0;
    const inferredStartMs =
      startedMs ?? (endedMs !== null ? Math.max(0, endedMs - durationMs) : null);
    if (inferredStartMs !== null) startCandidates.push(inferredStartMs);
    return { contestant, inferredStartMs, durationMs };
  });

  const baseMs = startCandidates.length > 0 ? Math.min(...startCandidates) : 0;

  const spans: ReplaySpan[] = contestantMeta.map(({ contestant, inferredStartMs, durationMs }) => {
    const startOffsetMs = inferredStartMs !== null ? Math.max(0, inferredStartMs - baseMs) : 0;
    const inputTokens = nonNegInt(contestant.usage?.promptTokens);
    const outputTokens = nonNegInt(contestant.usage?.completionTokens);
    const totalTokens = nonNegInt(contestant.usage?.totalTokens) || inputTokens + outputTokens;
    const apiEquiv = round4(nonNegFinite(contestant.estimatedApiEquivalentUsd));
    const avoided = round4(nonNegFinite(contestant.estimatedAvoidedPaygUsd));
    const directCost =
      contestant.billingKind === "api_payg" ? apiEquiv : round4(Math.max(0, apiEquiv - avoided));
    const safeModelId = scrubReplayText(contestant.modelId, { homeDir, maxChars: 120 });
    const safeLabel =
      scrubReplayText(
        `#${contestant.slotIndex + 1} ${safeModelId || contestant.modelId}${contestant.poolId ? ` [${contestant.poolId}]` : ""}`,
        { homeDir, maxChars: 140 },
      ) || `contestant-${contestant.slotIndex + 1}`;
    const safeAccountLabel = scrubReplayText(contestant.accountLabel, { homeDir, maxChars: 96 });
    const safeError = scrubReplayText(contestant.error, { homeDir, maxChars: 240 });
    const ttftMs =
      typeof contestant.ttftMs === "number" &&
      Number.isFinite(contestant.ttftMs) &&
      contestant.ttftMs >= 0
        ? Math.round(contestant.ttftMs)
        : null;

    return {
      id: `contestant-${contestant.slotIndex + 1}`,
      label: safeLabel,
      kind: "contestant",
      role: "contestant",
      status: contestant.status,
      provider: contestant.provider,
      family: contestant.family,
      ...(safeModelId ? { modelId: safeModelId } : {}),
      ...(safeAccountLabel ? { accountLabel: safeAccountLabel } : {}),
      startOffsetMs,
      durationMs,
      ttftMs,
      attempts: 1,
      inputTokens,
      outputTokens,
      totalTokens,
      estimatedCostUsd: directCost,
      estimatedAvoidedPaygUsd: avoided,
      ...(safeError ? { errorSummary: safeError } : {}),
    };
  });

  const maxContestantEnd = spans.reduce(
    (max, span) => Math.max(max, span.startOffsetMs + span.durationMs),
    0,
  );

  let judgeSection: ReplayDocument["judge"] | undefined;
  if (record.judge) {
    const j = record.judge;
    const safeJudgeModelId = j.judgeModelId
      ? scrubReplayText(j.judgeModelId, { homeDir, maxChars: 120 }) || undefined
      : undefined;
    if (j.status !== "skipped" || safeJudgeModelId) {
      const judgeDurationMs = nonNegInt(j.durationMs);
      const safeJudgeAccount = scrubReplayText(j.judgeAccountLabel, { homeDir, maxChars: 96 });
      const safeJudgeError = scrubReplayText(j.error, { homeDir, maxChars: 240 });
      spans.push({
        id: "judge",
        label:
          scrubReplayText(`Blind Judge${safeJudgeModelId ? ` (${safeJudgeModelId})` : ""}`, {
            homeDir,
            maxChars: 140,
          }) || "Blind Judge",
        kind: "judge",
        role: "judge",
        status: j.status,
        ...(j.judgeProvider ? { provider: j.judgeProvider } : {}),
        ...(j.judgeFamily ? { family: j.judgeFamily } : {}),
        ...(safeJudgeModelId ? { modelId: safeJudgeModelId } : {}),
        ...(safeJudgeAccount ? { accountLabel: safeJudgeAccount } : {}),
        startOffsetMs: maxContestantEnd,
        durationMs: judgeDurationMs,
        attempts: 1,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        estimatedAvoidedPaygUsd: 0,
        ...(safeJudgeError ? { errorSummary: safeJudgeError } : {}),
      });
    }

    const rawWinnerModelId =
      j.winnerModelId ??
      record.winners?.highestQuality?.modelId ??
      record.winners?.bestQuality?.modelId;
    const safeWinnerModelId = scrubReplayText(rawWinnerModelId, { homeDir, maxChars: 120 });

    judgeSection = {
      status: j.status,
      ...(safeJudgeModelId ? { judgeModelId: safeJudgeModelId } : {}),
      ...(j.judgeFamily ? { judgeFamily: j.judgeFamily } : {}),
      crossFamily: Boolean(j.judgeCrossFamily),
      ...(safeWinnerModelId ? { winnerModelId: safeWinnerModelId } : {}),
      verdictSummary: scrubReplayText(j.verdictSummary, { homeDir, maxChars: maxSummaryChars }),
      scores: (j.scores ?? []).map((s) => ({
        label: scrubReplayText(s.label, { homeDir, maxChars: 16 }) || "?",
        modelId: scrubReplayText(s.modelId, { homeDir, maxChars: 120 }) || "unknown",
        overallScore: round2(s.overallScore),
        accuracy: round2(s.accuracy),
        completeness: round2(s.completeness),
        clarity: round2(s.clarity),
        conciseness: round2(s.conciseness),
        rationale: scrubReplayText(s.rationale, { homeDir, maxChars: 300 }),
      })),
    };
  }

  const waterfall = sortWaterfallSpans(spans);
  const maxSpanEnd = waterfall.reduce(
    (max, span) => Math.max(max, span.startOffsetMs + span.durationMs),
    0,
  );
  const wallDelta =
    completedMs !== null && startCandidates.length > 0 && completedMs >= baseMs
      ? completedMs - baseMs
      : 0;
  const totalDurationMs = Math.max(nonNegInt(record.totalDurationMs), maxSpanEnd, wallDelta);
  const safeTitle =
    scrubReplayText(record.prompt, { homeDir, maxChars: 300 }) || "Arena comparison replay";

  return {
    schemaVersion: 1,
    kind: "arena",
    id: stripAnsiAndControlChars(record.arenaId).trim(),
    status: record.status,
    title: safeTitle,
    taskClass: record.taskClass,
    preset: record.preset,
    createdAt: record.createdAt,
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    totalDurationMs,
    totals: computeTotals(waterfall),
    waterfall,
    modelSummary: computeModelSummary(waterfall),
    ...(judgeSection ? { judge: judgeSection } : {}),
  };
}

function escapeMdCell(raw: string | undefined): string {
  if (!raw) return "-";
  const cleaned = stripAnsiAndControlChars(raw)
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
  return cleaned || "-";
}

function formatOffsetSec(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatSecCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.0000";
  return `$${usd.toFixed(4)}`;
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return Math.round(n).toLocaleString("en-US");
}

function truncateFixed(text: string, width: number): string {
  const clean = stripAnsiAndControlChars(text)
    .replace(/[\r\n\t]+/g, " ")
    .trim();
  if (clean.length <= width) return clean.padEnd(width, " ");
  if (width <= 3) return clean.slice(0, width);
  return `${clean.slice(0, width - 3)}...`;
}

function renderWaterfallAsciiLines(doc: ReplayDocument): string[] {
  if (doc.waterfall.length === 0) {
    return ["(no spans recorded)"];
  }
  const maxEnd = Math.max(
    1,
    doc.totalDurationMs,
    ...doc.waterfall.map((s) => s.startOffsetMs + s.durationMs),
  );

  return doc.waterfall.map((span) => {
    const startCol = Math.min(
      WATERFALL_BAR_WIDTH - 1,
      Math.max(0, Math.floor((span.startOffsetMs / maxEnd) * WATERFALL_BAR_WIDTH)),
    );
    const rawEndCol = Math.ceil(
      ((span.startOffsetMs + span.durationMs) / maxEnd) * WATERFALL_BAR_WIDTH,
    );
    const endCol = Math.min(WATERFALL_BAR_WIDTH, Math.max(startCol + 1, rawEndCol));
    const segLen = Math.max(1, endCol - startCol);
    const isFailed =
      span.status === "failed" || span.status === "timed_out" || span.status === "cancelled";
    const tip = isFailed ? "x" : ">";
    const fillChar = span.kind === "synthesizer" || span.kind === "judge" ? "#" : "=";
    const segment = segLen === 1 ? tip : `${fillChar.repeat(segLen - 1)}${tip}`;
    const bar = `[${" ".repeat(startCol)}${segment}${" ".repeat(WATERFALL_BAR_WIDTH - startCol - segLen)}]`;

    const roundPrefix = span.round !== undefined ? `R${span.round} ` : "";
    const labelCol = truncateFixed(`${roundPrefix}${span.label}`, 26);
    const offsetStr = `+${formatOffsetSec(span.startOffsetMs)}`.padStart(7, " ");
    const durStr = formatSecCompact(span.durationMs).padStart(6, " ");
    const ttftPart =
      span.ttftMs !== null && span.ttftMs !== undefined
        ? ` ttft=${formatSecCompact(span.ttftMs)}`
        : "";
    const modelPart = span.modelId ? ` ${span.modelId}` : "";
    const failoverPart =
      span.attempts !== undefined && span.attempts > 1 ? ` (retries=${span.attempts - 1})` : "";
    return `${labelCol} ${bar} ${offsetStr} ${durStr}  [${span.status}]${ttftPart}${modelPart}${failoverPart}`;
  });
}

/**
 * Formats a `ReplayDocument` as GitHub-Flavored Markdown with escaped tables, a 30-char
 * ASCII latency waterfall, KPI summary, model efficiency breakdown, and Debate/Judge sections.
 */
export function formatReplayMarkdown(doc: ReplayDocument): string {
  const lines: string[] = [];
  const kindTitle = doc.kind === "swarm" ? "Swarm" : "Arena";
  const safeId = stripAnsiAndControlChars(doc.id);
  lines.push(`# Headrace ${kindTitle} Replay: \`${safeId}\``);
  lines.push("");
  lines.push(`> ${escapeMdCell(doc.title)}`);
  lines.push("");

  // Summary KPIs table
  lines.push("## Summary");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Kind | ${escapeMdCell(doc.kind)} |`);
  if (doc.topology) {
    lines.push(`| Topology | ${escapeMdCell(doc.topology)} |`);
  }
  if (doc.taskClass) {
    lines.push(`| Task Class | ${escapeMdCell(doc.taskClass)} |`);
  }
  lines.push(`| Preset | ${escapeMdCell(doc.preset)} |`);
  lines.push(`| Status | ${escapeMdCell(doc.status)} |`);
  lines.push(`| Created | ${escapeMdCell(doc.createdAt)} |`);
  if (doc.completedAt) {
    lines.push(`| Completed | ${escapeMdCell(doc.completedAt)} |`);
  }
  lines.push(
    `| Wall Duration | ${formatSecCompact(doc.totalDurationMs)} (${doc.totalDurationMs}ms) |`,
  );
  lines.push(
    `| Spans | ${doc.totals.completedCount}/${doc.totals.spanCount} completed (${doc.totals.failedCount} failed) |`,
  );
  lines.push(`| Failovers | ${doc.totals.failoverCount} |`);
  lines.push(
    `| Tokens | ${formatTokens(doc.totals.totalTokens)} (${formatTokens(doc.totals.inputTokens)} in / ${formatTokens(doc.totals.outputTokens)} out) |`,
  );
  lines.push(`| Estimated PAYG Cost | ${formatUsd(doc.totals.estimatedCostUsd)} |`);
  lines.push(`| Avoided PAYG Savings | ${formatUsd(doc.totals.estimatedAvoidedPaygUsd)} |`);
  lines.push("");

  // Latency Waterfall
  lines.push("## Latency Waterfall");
  lines.push("");
  lines.push("```text");
  for (const wfLine of renderWaterfallAsciiLines(doc)) {
    lines.push(wfLine);
  }
  lines.push("```");
  lines.push("");

  // Span Details Table
  if (doc.waterfall.length > 0) {
    const includeTtft = doc.kind === "arena";
    lines.push(
      includeTtft
        ? "| Span | Kind | Model | Family | Status | Offset | Duration | TTFT | Tokens | Cost | Avoided PAYG |"
        : "| Span | Kind | Model | Family | Status | Offset | Duration | Tokens | Cost | Avoided PAYG |",
    );
    lines.push(
      includeTtft
        ? "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
        : "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const s of doc.waterfall) {
      const spanName = s.round !== undefined ? `R${s.round} ${s.label}` : s.label;
      const baseCols = [
        escapeMdCell(spanName),
        escapeMdCell(s.kind),
        escapeMdCell(s.modelId ?? "unassigned"),
        escapeMdCell(s.family ?? "-"),
        escapeMdCell(s.errorSummary ? `${s.status}: ${s.errorSummary}` : s.status),
        `+${formatOffsetSec(s.startOffsetMs)}`,
        formatSecCompact(s.durationMs),
      ];
      if (includeTtft) {
        baseCols.push(
          s.ttftMs !== null && s.ttftMs !== undefined ? formatSecCompact(s.ttftMs) : "-",
        );
      }
      baseCols.push(
        formatTokens(s.totalTokens),
        formatUsd(s.estimatedCostUsd),
        formatUsd(s.estimatedAvoidedPaygUsd),
      );
      lines.push(`| ${baseCols.join(" | ")} |`);
    }
    lines.push("");
  }

  // Model Efficiency Summary
  if (doc.modelSummary.length > 0) {
    lines.push("## Model Efficiency");
    lines.push("");
    lines.push(
      "| Model | Family | Provider | Spans | Completed | Avg Latency | Tokens | Est. Cost | Avoided PAYG |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const m of doc.modelSummary) {
      lines.push(
        `| ${[
          escapeMdCell(m.modelId),
          escapeMdCell(m.family ?? "-"),
          escapeMdCell(m.provider ?? "-"),
          String(m.spans),
          String(m.completed),
          formatSecCompact(m.avgDurationMs),
          formatTokens(m.totalTokens),
          formatUsd(m.estimatedCostUsd),
          formatUsd(m.estimatedAvoidedPaygUsd),
        ].join(" | ")} |`,
      );
    }
    lines.push("");
  }

  // Debate Highlights
  if (doc.debate) {
    lines.push("## Debate Rounds & Highlights");
    lines.push("");
    if (doc.debate.rounds.length > 0) {
      lines.push("| Round | Participants | Completed | Avg Latency |");
      lines.push("| --- | --- | --- | --- |");
      for (const r of doc.debate.rounds) {
        lines.push(
          `| R${r.round} | ${r.participants} | ${r.completed} | ${formatSecCompact(r.avgDurationMs)} |`,
        );
      }
      lines.push("");
    }
    const renderBullets = (heading: string, items: readonly string[]) => {
      if (items.length === 0) return;
      lines.push(`### ${heading}`);
      lines.push("");
      for (const item of items) {
        lines.push(`- ${escapeMdCell(item)}`);
      }
      lines.push("");
    };
    renderBullets("Consensus", doc.debate.highlights.consensus);
    renderBullets("Blind Spots & Edge Cases", doc.debate.highlights.blindSpots);
    renderBullets("Dissent Log", doc.debate.highlights.dissent);
    renderBullets("Provenance", doc.debate.highlights.provenance);
  }

  // Blind Judge Rubric
  if (doc.judge) {
    lines.push("## Blind Judge Rubric");
    lines.push("");
    lines.push(
      `- **Status:** ${escapeMdCell(doc.judge.status)} · **Judge:** ${escapeMdCell(doc.judge.judgeModelId ?? "none")}${doc.judge.judgeFamily ? ` (${escapeMdCell(doc.judge.judgeFamily)})` : ""} · **Cross-Family:** ${doc.judge.crossFamily ? "yes" : "no"}`,
    );
    if (doc.judge.winnerModelId) {
      lines.push(`- **Winner:** \`${escapeMdCell(doc.judge.winnerModelId)}\``);
    }
    if (doc.judge.verdictSummary) {
      lines.push(`- **Verdict:** ${escapeMdCell(doc.judge.verdictSummary)}`);
    }
    lines.push("");
    if (doc.judge.scores.length > 0) {
      lines.push(
        "| Candidate | Model | Overall | Accuracy | Completeness | Clarity | Conciseness | Rationale |",
      );
      lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
      for (const s of doc.judge.scores) {
        lines.push(
          `| ${[
            escapeMdCell(s.label),
            escapeMdCell(s.modelId),
            `${s.overallScore.toFixed(1)}/10`,
            s.accuracy.toFixed(1),
            s.completeness.toFixed(1),
            s.clarity.toFixed(1),
            s.conciseness.toFixed(1),
            escapeMdCell(s.rationale),
          ].join(" | ")} |`,
        );
      }
      lines.push("");
    }
  }

  // Synthesis Summary
  if (doc.synthesisSummary) {
    lines.push("## Synthesis Summary");
    lines.push("");
    lines.push(stripAnsiAndControlChars(doc.synthesisSummary));
    lines.push("");
  }

  return `${stripAnsiAndControlChars(lines.join("\n").trimEnd())}\n`;
}

/**
 * Formats a compact, deterministic terminal replay with zero ANSI escape sequences.
 */
export function formatReplayText(doc: ReplayDocument): string {
  const lines: string[] = [];
  const metaPart = doc.topology
    ? `topology=${doc.topology}`
    : doc.taskClass
      ? `class=${doc.taskClass}`
      : "";
  lines.push(
    `HEADRACE ${doc.kind.toUpperCase()} REPLAY ${stripAnsiAndControlChars(doc.id)} [${doc.status.toUpperCase()}]${metaPart ? ` | ${metaPart}` : ""} | preset=${doc.preset} | wall=${formatSecCompact(doc.totalDurationMs)}`,
  );
  lines.push(`Title: ${stripAnsiAndControlChars(doc.title)}`);
  lines.push(
    `KPIs: spans=${doc.totals.completedCount}/${doc.totals.spanCount} (failed=${doc.totals.failedCount}) | failovers=${doc.totals.failoverCount} | tokens=${formatTokens(doc.totals.totalTokens)} | cost=${formatUsd(doc.totals.estimatedCostUsd)} | avoided=${formatUsd(doc.totals.estimatedAvoidedPaygUsd)}`,
  );
  lines.push("");
  lines.push("Latency Waterfall:");
  for (const wfLine of renderWaterfallAsciiLines(doc)) {
    lines.push(`  ${wfLine}`);
  }

  if (doc.modelSummary.length > 0) {
    lines.push("");
    lines.push("Model Efficiency:");
    for (const m of doc.modelSummary) {
      lines.push(
        `  ${truncateFixed(m.modelId, 24)} spans=${m.completed}/${m.spans} avg=${formatSecCompact(m.avgDurationMs).padStart(6)} tokens=${formatTokens(m.totalTokens).padStart(8)} cost=${formatUsd(m.estimatedCostUsd)} avoided=${formatUsd(m.estimatedAvoidedPaygUsd)}`,
      );
    }
  }

  if (doc.debate) {
    lines.push("");
    lines.push("Debate Rounds:");
    for (const r of doc.debate.rounds) {
      lines.push(
        `  R${r.round}: ${r.completed}/${r.participants} completed | avg=${formatSecCompact(r.avgDurationMs)}`,
      );
    }
    const pushBucket = (title: string, items: readonly string[]) => {
      if (items.length === 0) return;
      lines.push(`${title}:`);
      for (const item of items) {
        lines.push(`  - ${stripAnsiAndControlChars(item)}`);
      }
    };
    pushBucket("Consensus", doc.debate.highlights.consensus);
    pushBucket("Blind Spots", doc.debate.highlights.blindSpots);
    pushBucket("Dissent", doc.debate.highlights.dissent);
    pushBucket("Provenance", doc.debate.highlights.provenance);
  }

  if (doc.judge) {
    lines.push("");
    lines.push(
      `Blind Judge [${doc.judge.status}] ${doc.judge.judgeModelId ?? "none"}${doc.judge.crossFamily ? " (cross-family)" : ""}${doc.judge.winnerModelId ? ` | winner=${doc.judge.winnerModelId}` : ""}`,
    );
    if (doc.judge.verdictSummary) {
      lines.push(`  Verdict: ${stripAnsiAndControlChars(doc.judge.verdictSummary)}`);
    }
    for (const s of doc.judge.scores) {
      lines.push(
        `  [${s.label}] ${truncateFixed(s.modelId, 22)} ${s.overallScore.toFixed(1)}/10 (acc=${s.accuracy.toFixed(1)} comp=${s.completeness.toFixed(1)} clar=${s.clarity.toFixed(1)} conc=${s.conciseness.toFixed(1)})${s.rationale ? ` - ${stripAnsiAndControlChars(s.rationale)}` : ""}`,
      );
    }
  }

  if (doc.synthesisSummary) {
    lines.push("");
    lines.push(`Summary: ${stripAnsiAndControlChars(doc.synthesisSummary)}`);
  }

  return `${stripAnsiAndControlChars(lines.join("\n").trimEnd())}\n`;
}
