import path from "node:path";
import type { HiveContradiction, HiveRecord, HiveRecordKind, HiveSearchHit } from "./hiveTypes.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_NGRAMS_PER_WORD = 64;
const MAX_FUZZY_WORDS_PER_DOC = 96;
const MAX_EMBEDDING_DIMS = 2048;
const RRF_K = 60;
const MIN_WORD_NGRAM_SIMILARITY = 0.42;
const MIN_DENSE_SIMILARITY = 0.2;
const DEFAULT_MMR_LAMBDA = 0.72;

export interface PrecomputedHiveFeatures {
  id: string;
  tf: Map<string, number>;
  docLen: number;
  uniqueTokens: Set<string>;
  /** Precomputed L2-normalized character 3/4-gram vectors per distinct document token for high-precision fuzzy/typo matching. */
  wordNgrams: Array<{ word: string; vec: Map<string, number> }>;
  /** Inverted 3-gram index into `wordNgrams` so fuzzy query matching only evaluates candidate doc words sharing at least one 3-gram. */
  ngramIndex: Map<string, number[]>;
  baseFiles: string[];
  baseFileSet: Set<string>;
  baseDirs: Set<string>;
}

/**
 * Validates and bounds an optional dense embedding vector.
 * Returns undefined if missing or invalid (all-zero, NaN/Infinity, > 2048 dims).
 */
export function sanitizeEmbeddingVector(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EMBEDDING_DIMS) {
    return undefined;
  }
  const vec: number[] = [];
  let normSq = 0;
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    vec.push(item);
    normSq += item * item;
  }
  if (normSq <= 0) return undefined;
  return vec;
}

/**
 * Extracts an L2-normalized sparse character 3-gram + 4-gram vector over alphanumeric
 * words so RAG catches typos, partial symbols (`throttl` -> `throttled_burst`),
 * and morphological variants with zero native dependencies.
 */
export function extractCharNgrams(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!text) return counts;
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

  for (const word of words) {
    const padded = `_${word}_`;
    for (let i = 0; i <= padded.length - 3; i += 1) {
      const g3 = padded.slice(i, i + 3);
      counts.set(g3, (counts.get(g3) ?? 0) + 1);
      if (counts.size >= MAX_NGRAMS_PER_WORD * 4) break;
    }
    if (word.length >= 4) {
      for (let i = 0; i <= word.length - 4; i += 1) {
        const g4 = word.slice(i, i + 4);
        counts.set(g4, (counts.get(g4) ?? 0) + 1.25);
        if (counts.size >= MAX_NGRAMS_PER_WORD * 4) break;
      }
    }
    if (counts.size >= MAX_NGRAMS_PER_WORD * 4) break;
  }

  let normSq = 0;
  for (const v of counts.values()) {
    normSq += v * v;
  }
  if (normSq <= 0) return counts;
  const invNorm = 1 / Math.sqrt(normSq);
  for (const [k, v] of counts.entries()) {
    counts.set(k, v * invNorm);
  }
  return counts;
}

function extractWordNgramVec(word: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (word.length < 3) return counts;
  const padded = `_${word}_`;
  for (let i = 0; i <= padded.length - 3 && counts.size < MAX_NGRAMS_PER_WORD; i += 1) {
    const g3 = padded.slice(i, i + 3);
    counts.set(g3, (counts.get(g3) ?? 0) + 1);
  }
  if (word.length >= 4) {
    for (let i = 0; i <= word.length - 4 && counts.size < MAX_NGRAMS_PER_WORD; i += 1) {
      const g4 = word.slice(i, i + 4);
      counts.set(g4, (counts.get(g4) ?? 0) + 1.25);
    }
  }
  let normSq = 0;
  for (const v of counts.values()) normSq += v * v;
  if (normSq <= 0) return counts;
  const invNorm = 1 / Math.sqrt(normSq);
  for (const [k, v] of counts.entries()) counts.set(k, v * invNorm);
  return counts;
}

export function cosineSparse(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [k, v] of small.entries()) {
    const other = large.get(k);
    if (other !== undefined) {
      dot += v * other;
    }
  }
  return Math.max(0, Math.min(1, dot));
}

export function cosineDense(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

function kindPriorityMultiplier(kind: HiveRecordKind): number {
  switch (kind) {
    case "failed_attempt":
    case "known_pitfall":
    case "interface_contract":
    case "architecture_invariant":
      return 1.18;
    case "build_test_quirk":
    case "verified_pattern":
    case "domain_rule":
      return 1.1;
    default:
      return 1.0;
  }
}

export function precomputeHiveFeatures(
  record: HiveRecord,
  tokenize: (text: string) => string[],
  stripLineAnchor: (relPath: string) => string,
): PrecomputedHiveFeatures {
  const tf = new Map<string, number>();
  const addWeighted = (tokens: string[], weight: number) => {
    for (const t of tokens) {
      tf.set(t, (tf.get(t) ?? 0) + weight);
    }
  };
  addWeighted(tokenize(record.title), 3);
  addWeighted(tokenize(`${record.relatedFiles.join(" ")} ${record.tags.join(" ")}`), 2);
  addWeighted(tokenize(`${record.summary} ${record.details ?? ""}`), 1);

  let docLen = 0;
  for (const count of tf.values()) {
    docLen += count;
  }

  const baseFiles = record.relatedFiles.map(stripLineAnchor);
  const baseFileSet = new Set(baseFiles);
  const baseDirs = new Set(baseFiles.map((f) => path.posix.dirname(f)).filter((d) => d !== "."));
  const uniqueTokens = new Set(tf.keys());
  const wordNgrams: Array<{ word: string; vec: Map<string, number> }> = [];
  const ngramIndex = new Map<string, number[]>();
  for (const word of uniqueTokens) {
    if (word.length < 3) continue;
    const vec = extractWordNgramVec(word);
    const wordIdx = wordNgrams.length;
    wordNgrams.push({ word, vec });
    for (const gram of vec.keys()) {
      if (gram.length !== 3) continue;
      let posting = ngramIndex.get(gram);
      if (!posting) {
        posting = [];
        ngramIndex.set(gram, posting);
      }
      posting.push(wordIdx);
    }
    if (wordNgrams.length >= MAX_FUZZY_WORDS_PER_DOC) break;
  }

  return {
    id: record.id,
    tf,
    docLen: Math.max(1, docLen),
    uniqueTokens,
    wordNgrams,
    ngramIndex,
    baseFiles,
    baseFileSet,
    baseDirs,
  };
}

function computeFileOverlapFast(
  focusBaseFiles: readonly string[],
  focusDirs: readonly string[],
  feat: PrecomputedHiveFeatures,
): { exact: number; dir: number } {
  if (focusBaseFiles.length === 0 || feat.baseFileSet.size === 0) return { exact: 0, dir: 0 };
  let exact = 0;
  let dir = 0;
  for (let i = 0; i < focusBaseFiles.length; i += 1) {
    const f = focusBaseFiles[i];
    if (!f) continue;
    if (feat.baseFileSet.has(f)) {
      exact += 1;
    } else {
      const d = focusDirs[i];
      if (d && d !== "." && feat.baseDirs.has(d)) {
        dir += 1;
      }
    }
  }
  return { exact, dir };
}

function pairwiseRecordSimilarity(a: PrecomputedHiveFeatures, b: PrecomputedHiveFeatures): number {
  let tokenInter = 0;
  const [smallTok, largeTok] =
    a.uniqueTokens.size <= b.uniqueTokens.size
      ? [a.uniqueTokens, b.uniqueTokens]
      : [b.uniqueTokens, a.uniqueTokens];
  for (const tok of smallTok) {
    if (largeTok.has(tok)) tokenInter += 1;
  }
  const tokenUnion = a.uniqueTokens.size + b.uniqueTokens.size - tokenInter;
  const tokenJaccard = tokenUnion > 0 ? tokenInter / tokenUnion : 0;

  let fileInter = 0;
  for (const f of a.baseFileSet) {
    if (b.baseFileSet.has(f)) fileInter += 1;
  }
  const fileUnion = a.baseFileSet.size + b.baseFileSet.size - fileInter;
  const fileJaccard = fileUnion > 0 ? fileInter / fileUnion : 0;

  return fileUnion > 0 ? 0.65 * tokenJaccard + 0.35 * fileJaccard : tokenJaccard;
}

export interface HybridRankOptions {
  queryText: string;
  queryTerms: string[];
  queryEmbedding?: number[];
  focusFiles: string[];
  limit: number;
  nowMs: number;
  diverse: boolean;
  mmrLambda: number;
  enableGraphExpansion: boolean;
  stripLineAnchor: (relPath: string) => string;
}

interface CandidateScoring {
  index: number;
  record: HiveRecord;
  feat: PrecomputedHiveFeatures;
  bm25: number;
  matchedTerms: string[];
  ngramSim: number;
  denseSim: number;
  fileBoost: number;
  fileOverlapCount: number;
  qualityMult: number;
  seedScore: number;
  graphBoost: number;
  finalScore: number;
}

/**
 * Hybrid Reciprocal Rank Fusion (RRF) ranking engine combining:
 * 1. Code-aware field-weighted Okapi BM25,
 * 2. Zero-dependency character n-gram sparse cosine similarity,
 * 3. Optional pluggable dense embedding cosine similarity,
 * 4. Focus-file exact & directory overlap,
 * 5. 1-hop knowledge graph expansion over strictly eligible records,
 * 6. Maximal Marginal Relevance (MMR) diversity re-ranking.
 */
export function rankHiveRecordsHybrid(
  eligible: readonly HiveRecord[],
  features: readonly PrecomputedHiveFeatures[],
  opts: HybridRankOptions,
): HiveSearchHit[] {
  if (eligible.length === 0) return [];

  const totalDocs = eligible.length;
  const docFreq = new Map<string, number>();
  let totalDocLen = 0;
  for (const feat of features) {
    totalDocLen += feat.docLen;
    for (const term of feat.tf.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  const avgDocLen = totalDocLen / Math.max(1, totalDocs);
  const k1 = 1.2;
  const b = 0.75;

  const focusBaseFiles = opts.focusFiles.map(opts.stripLineAnchor);
  const focusDirs = focusBaseFiles.map((f) => path.posix.dirname(f));
  const hasLexicalQuery = opts.queryTerms.length > 0 || opts.queryText.trim().length >= 3;
  const queryWordVecs = hasLexicalQuery
    ? opts.queryTerms
        .filter((w) => w.length >= 3)
        .slice(0, 24)
        .map((word) => ({ word, vec: extractWordNgramVec(word) }))
    : [];
  const queryEmbedding = sanitizeEmbeddingVector(opts.queryEmbedding);
  const hasQuery = hasLexicalQuery || Boolean(queryEmbedding);

  const scored: CandidateScoring[] = [];
  for (let i = 0; i < eligible.length; i += 1) {
    const record = eligible[i];
    const feat = features[i];
    if (!record || !feat) continue;

    let bm25 = 0;
    const matchedTerms: string[] = [];
    for (const term of opts.queryTerms) {
      const f = feat.tf.get(term) ?? 0;
      if (f <= 0) continue;
      matchedTerms.push(term);
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (feat.docLen / avgDocLen))));
    }

    // Per-word fuzzy n-gram recall for unmatched query terms (additive like BM25 so unrelated
    // query terms never penalize matched terms or create length-norm side channels), prefiltered
    // via `feat.ngramIndex` to avoid scanning completely disjoint vocabulary words.
    let ngramSim = 0;
    if (queryWordVecs.length > 0 && feat.wordNgrams.length > 0) {
      const matchedSet = new Set(matchedTerms);
      for (const qItem of queryWordVecs) {
        if (matchedSet.has(qItem.word)) continue;
        const candidateIdxs = new Set<number>();
        for (const gram of qItem.vec.keys()) {
          if (gram.length !== 3) continue;
          const posting = feat.ngramIndex.get(gram);
          if (!posting) continue;
          for (const idx of posting) {
            candidateIdxs.add(idx);
          }
        }
        let bestWordSim = 0;
        for (const idx of candidateIdxs) {
          const docItem = feat.wordNgrams[idx];
          if (!docItem) continue;
          const sim = cosineSparse(qItem.vec, docItem.vec);
          if (sim > bestWordSim) bestWordSim = sim;
        }
        if (bestWordSim >= MIN_WORD_NGRAM_SIMILARITY) {
          ngramSim += bestWordSim;
        }
      }
    }

    let denseSim = 0;
    if (queryEmbedding && record.embedding && record.embedding.length === queryEmbedding.length) {
      const rawDense = cosineDense(queryEmbedding, record.embedding);
      if (rawDense >= MIN_DENSE_SIMILARITY) {
        denseSim = rawDense;
      }
    }

    const overlap = computeFileOverlapFast(focusBaseFiles, focusDirs, feat);
    const fileBoost = overlap.exact * 1.2 + overlap.dir * 0.45;

    const updatedAtMs = Date.parse(record.updatedAt);
    const ageMs = Number.isFinite(updatedAtMs) ? Math.max(0, opts.nowMs - updatedAtMs) : 0;
    const ageDays = ageMs / DAY_MS;
    const halfLifeDays = record.scope === "memory" ? 90 : 14;
    const recencyMult = 0.65 + 0.35 * Math.exp((-Math.LN2 * ageDays) / halfLifeDays);

    const verMult =
      record.verificationStatus === "verified"
        ? 1.25
        : record.verificationStatus === "quarantined"
          ? 0.2
          : 1.0;
    const staleMult = record.staleness === "potentially_stale" ? 0.45 : 1.0;
    const confirmMult = 1 + Math.min(0.3, Math.max(0, record.confirmations - 1) * 0.08);
    const kindMult = kindPriorityMultiplier(record.kind);
    const qualityMult = recencyMult * verMult * staleMult * confirmMult * kindMult;

    scored.push({
      index: i,
      record,
      feat,
      bm25,
      matchedTerms,
      ngramSim,
      denseSim,
      fileBoost,
      fileOverlapCount: overlap.exact + overlap.dir,
      qualityMult,
      seedScore: 0,
      graphBoost: 0,
      finalScore: 0,
    });
  }

  // Assign competition-ranked Reciprocal Rank Fusion contributions per active signal channel
  // so equal signal values always receive identical ranks with zero insertion-order bias.
  const addRrfRanks = (
    items: CandidateScoring[],
    getter: (c: CandidateScoring) => number,
    weight: number,
    into: Map<number, number>,
  ) => {
    const active = items.filter((c) => getter(c) > 0).sort((a, b) => getter(b) - getter(a));
    let effectiveRank = 0;
    let prevVal: number | undefined;
    for (let rank = 0; rank < active.length; rank += 1) {
      const item = active[rank];
      if (!item) continue;
      const val = getter(item);
      if (prevVal === undefined || Math.abs(val - prevVal) > 1e-9) {
        effectiveRank = rank;
        prevVal = val;
      }
      into.set(item.index, (into.get(item.index) ?? 0) + weight / (RRF_K + effectiveRank + 1));
    }
  };

  const rrfScores = new Map<number, number>();
  if (hasQuery) {
    addRrfRanks(scored, (c) => c.bm25, 1.0, rrfScores);
    addRrfRanks(scored, (c) => c.ngramSim, 0.65, rrfScores);
    if (queryEmbedding) {
      addRrfRanks(scored, (c) => c.denseSim, 0.9, rrfScores);
    }
    addRrfRanks(scored, (c) => c.fileBoost, 0.8, rrfScores);
  }

  for (const c of scored) {
    if (!hasQuery) {
      c.seedScore = (1.0 + c.fileBoost) * c.qualityMult;
    } else {
      const rrf = rrfScores.get(c.index) ?? 0;
      if (rrf > 0) {
        // Combine smooth RRF rank consensus with direct lexical/semantic/file magnitude
        // so strong multi-term BM25 or exact file matches decisively outrank weak fuzzy hits.
        const magnitude = c.bm25 + c.ngramSim * 1.4 + c.denseSim * 2.0 + c.fileBoost;
        c.seedScore = (magnitude + rrf * 28) * c.qualityMult;
      }
    }
  }

  // 1-Hop Knowledge Graph Expansion over strictly eligible records only (never crosses
  // trust-tier, ZDR, quarantine, or adversarial isolation filters).
  if (hasQuery && opts.enableGraphExpansion) {
    const seeds = scored
      .filter((c) => c.seedScore > 0)
      .sort((a, b) => b.seedScore - a.seedScore)
      .slice(0, 5);

    if (seeds.length > 0) {
      const byId = new Map<string, CandidateScoring>();
      const byFile = new Map<string, CandidateScoring[]>();
      const newestFirst = [...scored].sort(
        (a, b) => Date.parse(b.record.updatedAt) - Date.parse(a.record.updatedAt),
      );
      for (const c of newestFirst) {
        byId.set(c.record.id, c);
        for (const f of c.feat.baseFileSet) {
          let list = byFile.get(f);
          if (!list) {
            list = [];
            byFile.set(f, list);
          }
          if (list.length < 16) {
            list.push(c);
          }
        }
      }

      for (const seed of seeds) {
        // Explicit linkedRecordIds & supersedesIds edges (bidirectional 1-hop)
        const explicitTargets = new Set<string>([
          ...(seed.record.linkedRecordIds ?? []),
          ...(seed.record.supersedesIds ?? []),
          ...(seed.record.supersedesId ? [seed.record.supersedesId] : []),
        ]);
        for (const c of scored) {
          if (c.record.linkedRecordIds?.includes(seed.record.id)) {
            explicitTargets.add(c.record.id);
          }
        }
        for (const targetId of explicitTargets) {
          if (targetId === seed.record.id) continue;
          const neighbor = byId.get(targetId);
          if (!neighbor) continue;
          const boost = Math.min(0.9, seed.seedScore * 0.25);
          if (boost > neighbor.graphBoost) {
            neighbor.graphBoost = boost;
          }
        }

        // Shared relatedFiles co-occurrence edges
        for (const f of seed.feat.baseFiles) {
          const peers = byFile.get(f);
          if (!peers) continue;
          for (const neighbor of peers) {
            if (neighbor.record.id === seed.record.id) continue;
            const boost = Math.min(0.45, seed.seedScore * 0.14);
            if (boost > neighbor.graphBoost) {
              neighbor.graphBoost = boost;
            }
          }
        }
      }
    }
  }

  const matched: CandidateScoring[] = [];
  for (const c of scored) {
    if (hasQuery && c.seedScore <= 0 && c.graphBoost < 0.08) {
      continue;
    }
    const graphContribution = c.graphBoost * c.qualityMult;
    c.finalScore = Number((c.seedScore + graphContribution).toFixed(4));
    if (c.finalScore > 0) {
      matched.push(c);
    }
  }

  matched.sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    return Date.parse(b.record.updatedAt) - Date.parse(a.record.updatedAt);
  });

  // Maximal Marginal Relevance (MMR) diversity selection so redundant near-duplicate
  // records don't crowd out distinct contracts or known pitfalls within top-K.
  let chosen: CandidateScoring[];
  if (opts.diverse && matched.length > 1 && opts.limit > 1) {
    const lambda = Math.max(0.3, Math.min(1.0, opts.mmrLambda || DEFAULT_MMR_LAMBDA));
    const pool = matched.slice(0, Math.min(matched.length, Math.max(opts.limit * 3, 24)));
    const firstItem = pool[0];
    if (!firstItem) {
      chosen = [];
    } else {
      const maxScore = Math.max(1e-6, firstItem.finalScore);
      const selected: CandidateScoring[] = [firstItem];
      const remaining = pool.slice(1);

      while (selected.length < opts.limit && remaining.length > 0) {
        let bestIdx = 0;
        let bestMmr = Number.NEGATIVE_INFINITY;
        for (let i = 0; i < remaining.length; i += 1) {
          const cand = remaining[i];
          if (!cand) continue;
          const normRel = cand.finalScore / maxScore;
          let maxSim = 0;
          for (const picked of selected) {
            const sim = pairwiseRecordSimilarity(cand.feat, picked.feat);
            if (sim > maxSim) maxSim = sim;
          }
          const mmr = lambda * normRel - (1 - lambda) * maxSim;
          if (mmr > bestMmr) {
            bestMmr = mmr;
            bestIdx = i;
          }
        }
        const next = remaining.splice(bestIdx, 1)[0];
        if (next) selected.push(next);
      }
      chosen = selected;
    }
  } else {
    chosen = matched.slice(0, opts.limit);
  }

  return chosen.map((c) => ({
    record: c.record,
    score: c.finalScore,
    matchedTerms: c.matchedTerms,
    fileOverlapCount: c.fileOverlapCount,
    ...(c.bm25 > 0 ? { bm25Score: Number(c.bm25.toFixed(4)) } : {}),
    ...(c.ngramSim > 0 ? { ngramSimilarity: Number(c.ngramSim.toFixed(4)) } : {}),
    ...(c.denseSim > 0 ? { denseSimilarity: Number(c.denseSim.toFixed(4)) } : {}),
    ...(c.graphBoost > 0 ? { graphBoost: Number(c.graphBoost.toFixed(4)) } : {}),
  }));
}

const NORMATIVE_KINDS: ReadonlySet<HiveRecordKind> = new Set([
  "decision",
  "interface_contract",
  "domain_rule",
  "architecture_invariant",
]);

const NEGATED_POSITIVE_NORM_REGEX =
  /\b(?:never|do\s+not|don't|must\s+not|cannot|can't|avoid|stop)\s+(?:always\s+)?(?:require|requiring|enforce|enforcing|enable|enabling|allow|allowing|use|using)\b/gi;
const NEGATIVE_NORM_REGEX =
  /\b(?:never|must\s+not|do\s+not|don't|disallow|disallowed|forbid|forbidden|disable|disabled|prohibit|prohibited|avoid|reject)\b/i;
const POSITIVE_NORM_REGEX =
  /\b(?:always|must(?!\s+not)|require|required|enforce|enforced|enable|enabled|allow|allowed|use\s+only)\b/i;

/**
 * Deterministic contradiction detector flagging active, non-expired normative records
 * that share `relatedFiles` and express conflicting polarity or competing decisions
 * without a `supersedesId` relationship.
 */
export function detectHiveContradictions(
  records: readonly HiveRecord[],
  tokenize: (text: string) => string[],
  stripLineAnchor: (relPath: string) => string,
  nowMs = Date.now(),
  maxContradictions = 10,
): HiveContradiction[] {
  const activeNormative = records
    .filter((r) => {
      if (r.status !== "active") return false;
      if (r.verificationStatus === "quarantined") return false;
      if (!NORMATIVE_KINDS.has(r.kind)) return false;
      if (r.relatedFiles.length === 0) return false;
      if (r.expiresAt) {
        const exp = Date.parse(r.expiresAt);
        if (Number.isFinite(exp) && exp <= nowMs) return false;
      }
      return true;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 200);

  if (activeNormative.length < 2) return [];

  const meta = activeNormative.map((r) => {
    const text = `${r.title} ${r.summary}`;
    NEGATED_POSITIVE_NORM_REGEX.lastIndex = 0;
    const hasNegatedPos = NEGATED_POSITIVE_NORM_REGEX.test(text);
    const withoutNegatedPos = hasNegatedPos ? text.replace(NEGATED_POSITIVE_NORM_REGEX, " ") : text;
    const hasNeg = hasNegatedPos || NEGATIVE_NORM_REGEX.test(text);
    const hasPos = POSITIVE_NORM_REGEX.test(withoutNegatedPos);
    return {
      record: r,
      files: new Set(r.relatedFiles.map(stripLineAnchor)),
      tokens: new Set(tokenize(text)),
      polarity: hasNeg && !hasPos ? -1 : hasPos && !hasNeg ? 1 : 0,
      supersedes: new Set([
        ...(r.supersedesId ? [r.supersedesId] : []),
        ...(r.supersedesIds ?? []),
      ]),
    };
  });

  const contradictions: HiveContradiction[] = [];
  for (let i = 0; i < meta.length && contradictions.length < maxContradictions; i += 1) {
    const a = meta[i];
    if (!a) continue;
    for (let j = i + 1; j < meta.length && contradictions.length < maxContradictions; j += 1) {
      const b = meta[j];
      if (!b) continue;
      if (a.supersedes.has(b.record.id) || b.supersedes.has(a.record.id)) continue;

      const sharedFiles: string[] = [];
      for (const f of a.files) {
        if (b.files.has(f)) sharedFiles.push(f);
      }
      if (sharedFiles.length === 0) continue;

      let sharedTokens = 0;
      for (const tok of a.tokens) {
        if (b.tokens.has(tok)) sharedTokens += 1;
      }
      const minTok = Math.min(a.tokens.size, b.tokens.size);
      const overlapRatio = minTok > 0 ? sharedTokens / minTok : 0;

      if (a.polarity !== 0 && b.polarity !== 0 && a.polarity !== b.polarity && sharedTokens >= 2) {
        contradictions.push({
          recordAId: a.record.id,
          recordBId: b.record.id,
          recordATitle: a.record.title,
          recordBTitle: b.record.title,
          sharedFiles: sharedFiles.slice(0, 4),
          reason: `Conflicting normative directives on ${sharedFiles[0]} without supersession.`,
        });
      } else if (
        a.record.kind === "decision" &&
        b.record.kind === "decision" &&
        overlapRatio >= 0.45 &&
        sharedTokens >= 3 &&
        a.record.contentHash !== b.record.contentHash
      ) {
        contradictions.push({
          recordAId: a.record.id,
          recordBId: b.record.id,
          recordATitle: a.record.title,
          recordBTitle: b.record.title,
          sharedFiles: sharedFiles.slice(0, 4),
          reason: `Competing active decisions targeting ${sharedFiles[0]} without supersession.`,
        });
      }
    }
  }

  return contradictions;
}
