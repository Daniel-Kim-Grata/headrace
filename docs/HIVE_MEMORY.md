# Hive Blackboard, Context Compiler, Handoff Capsules & Spillover Memory Consolidation

Headrace's Hive layer lets heterogeneous agents (Claude Code, Codex, Gemini, OpenAI-compatible SDKs, and Auto-Composer DAG stages) share high-signal engineering context **without** causing groupthink during adversarial review, leaking secrets, poisoning memory from untrusted sandboxes, or letting stale notes mislead later runs.

---

## 1. Architecture Overview

```mermaid
flowchart LR
    subgraph Producers["Agents & Pipelines"]
        MCP["External Agents via POST /mcp\n(Claude Code · Codex · Cursor)"]
        DAG["Auto-Composer DAG Runner\n(executeComposedPlan)"]
        Sandbox["Untrusted Sandboxes\n(Unix Broker Proxy /v1/hive/*)"]
        Radar["Cross-Tool Session Radar\n(Stalled 429 / 401 Tails)"]
    end

    subgraph Hive["Hive Memory Plane ($HEADRACE_HOME/state/hive/<workspaceId>.json, 0600)"]
        BB["Working Blackboard\n(TTL-bounded, file:line anchored)"]
        Q["Sandbox Quarantine\n(excluded from default queries)"]
        MEM["Consolidated Memory\n(long-lived invariants & pitfalls)"]
        BM25["Code-Aware Okapi BM25\n+ Focus-File Overlap + Decay"]
        Git["git diff / status -z\nAuto-Staleness Reconciler"]
    end

    subgraph Consumers["Context Consumers"]
        CC["Budget-Aware Context Compiler\n(Adversarial Isolation for crossFamilyReviewOf)"]
        HC["Failover Handoff Capsules\n(2K-token Secret-Redacted Resume Brief)"]
        SC["Spillover Memory Consolidator\n(Phase 1 Zero-Token + Phase 2 Expiring Surplus)"]
    end

    MCP --> BB
    DAG --> BB
    Sandbox --> Q
    Q -. "Explicit promote() / reject()" .-> BB
    Radar --> HC
    BB --> BM25
    MEM --> BM25
    Git --> BB
    Git --> MEM
    BM25 --> CC
    BM25 --> HC
    BB --> SC
    SC --> MEM
```

---

## 2. Repo-Scoped Workspace Anchoring

`resolveWorkspaceId(cwd)` (`packages/core/src/hiveMemory.ts`) anchors every local directory to `git rev-parse --git-common-dir` when inside a git repository, then formats `<sanitized-basename>-<sha256-prefix-8>`.

- **Parallel worktrees share one hive**: Tier 0 read-only worktrees, feature worktrees, and the primary checkout all resolve to the same `workspaceId` without exposing absolute host filesystem paths over HTTP or MCP.
- **Crash-safe private storage**: Snapshots are stored under `$HEADRACE_HOME/state/hive/<workspaceId>.json` (`0700` dirs, `0600` files, `O_NOFOLLOW`, `O_EXCL` atomic temp rename) serialized by cross-process hashed lock keys (`hiveWorkspaceWriteLockKey` / `hiveWorkspaceConsolidateLockKey` via `withVaultLock`).

---

## 3. Typed Records, Quarantine & Trust-Tier Lattice

Every record belongs to one of two scopes:

| Scope | Record Kinds | Default Retention |
|---|---|---|
| `blackboard` | `fact`, `decision`, `interface_contract`, `failed_attempt`, `open_question`, `artifact_ref`, `handoff_note` | 14-day TTL (configurable `ttlMs`) |
| `memory` | `architecture_invariant`, `build_test_quirk`, `known_pitfall`, `verified_pattern`, `domain_rule` | Persistent until superseded or rejected |

### Security & Integrity Invariants

1. **Trust-tier lattice (`public < private < regulated`)**: Queries specify `maxTrustTier` (default `"private"`). Content-hash deduplication is partitioned by `trustTier`, `requireZeroDataRetention`, and quarantine state so `regulated` or ZDR-tainted facts can never bleed into `public`/`private` callers or merge across privacy boundaries.
2. **Unconditional sandbox quarantine**: Any write with `provenance.origin === "sandbox"` (including every call to `POST /v1/hive/post` over the `0600` Unix-socket sandbox broker proxy) is forced to `scope: "blackboard"` and `verificationStatus: "quarantined"`. Quarantined records are excluded from default queries, DAG Context Compilation, Handoff Capsules, and LLM Consolidation until explicitly approved via `promote()` (`headrace hive promote` / `POST /v1/hive/blackboard/promote`) or discarded via `reject()`.
3. **Automatic secret redaction**: `redactPotentialSecrets()` strips common API key and Bearer token formats (`sk-*`, `gh[pousr]_*`, `AIza*`, `xox*-*`, `Bearer ...`) before records or Handoff Capsules hit disk.
4. **No external host-path probing**: HTTP (`/v1/hive/*`) and MCP (`/mcp`) handlers reject raw `cwd`/`repoDir` fields and set `allowTranscriptCwd: false` during handoff capsule generation so remote/local HTTP callers cannot probe arbitrary host directories.
5. **Repo-relative `file:line` anchors & git auto-staleness**: `relatedFiles` accepts only sanitized repo-relative paths (with optional `:line` or `:start-end` anchors). `reconcileGitStaleness()` inspects `git status --porcelain -z` and `git diff --name-only <commitSha>..HEAD` and marks records whose cited files changed as `potentially_stale` with an explicit `staleReason`.

---

## 4. Hybrid RRF Retrieval (`HiveMemoryStore.query`)

`HiveMemoryStore.query()` uses a single-fd nanosecond generation-keyed LRU workspace index cache (`dev:ino:mtimeNs:ctimeNs:size`, cloning returned records and bypassing raw cached features whenever `transformRecord` scrubbing is active) paired with `packages/core/src/hiveRag.ts` (**Hybrid Reciprocal Rank Fusion**):

- **Code-aware tokenization & Okapi BM25** (`k1 = 1.2`, `b = 0.75`): Splits `camelCase`, `snake_case`, `kebab-case`, and repo paths (`packages/sandboxes/src/qaDrivers.ts`), weighting `title` (`3x`), `relatedFiles` + `tags` (`2x`), and `summary` + `details` (`1x`).
- **Zero-dependency per-word character 3/4-gram fuzzy recall**: Activates additively for unmatched query terms (catching typos like `authBrokr` and partial symbols like `throttl` without introducing query-length normalization side channels).
- **Optional pluggable dense embeddings**: Records and queries may carry bounded finite float vectors (`embedding` / `queryEmbedding`, `<= 2048` dims) fused via competition-ranked RRF.
- **1-hop knowledge graph expansion**: Propagates bounded relevance boosts across strictly **post-filter eligible** records linked via `linkedRecordIds`, `supersedesIds`, or shared `relatedFiles` (never crossing trust-tier, ZDR, quarantine, or adversarial isolation boundaries).
- **Maximal Marginal Relevance (MMR) diversity re-ranking**: Enabled by default (`mmrLambda = 0.72`) so near-duplicate notes do not crowd out distinct contracts or known pitfalls within top-K.
- **Normative contradiction detection**: `detectHiveContradictions()` flags conflicting active directives sharing `relatedFiles` without supersession in `HiveWorkspaceSummary` and the Dashboard UI.

---

## 4.5 Non-Disruptive Cross-Agent Coordination (`HiveCoordinationStore`)

To keep multi-agent swarms fast and token-efficient without chatty broadcast loops or parallel merge conflicts, `$HEADRACE_HOME/state/hive-coord/<workspaceId>.json` (`0600`, `O_NOFOLLOW`, hashed `hive-co-*` VaultLock) provides:

- **Cooperative Scope Intent Leases (`exclusive_write` | `shared_read`)**: TTL-bounded repo-relative path claims detecting exact and parent/child directory prefix overlaps (`409 Conflict` on write collision) in zero LLM tokens.
- **Bounded, Typed Delta Signal Bus**: Compact (`<= 600` chars), secret-redacted, idempotent, monotonic-`seq` signals (`blocker`, `contract_ready`, `file_conflict`, `handoff_ready`, `verification_result`, `question`, `answer`) with unconditional sandbox quarantine (`origin === "sandbox"` -> `quarantined: true`).
- **Turn-Boundary Delta Pull & Zero-Token SSE (`GET /v1/hive/events`)**: Agents pull only unseen relevant deltas (`sinceSeq`) or subscribe over SSE (capped at 64 clients, `Last-Event-ID` catch-up, strict per-subscriber trust/ZDR/quarantine gating) instead of burning LLM turns polling.
- **Adversarial Isolation**: `compileStageContext()` folds up to 640 chars of active peer leases and unread signals into normal DAG stages, and **strictly strips all peer chatter and leases** on `crossFamilyReviewOf` adversarial review stages.

---

## 5. Budget-Aware Context Compiler & Adversarial Review Isolation

`compileStageContext()` (`packages/core/src/contextCompiler.ts`) powers `executeComposedPlan()` in `@headrace/sandboxes`:

1. **Deterministic token budgeting**: Derives a stage context budget from the target model's context window (auto-derived budgets clamp to `400..12,000` tokens; explicit overrides clamp to `400..16,000`) and deterministically compacts oversized upstream stage outputs (`compactTextToCharBudget()`) while preserving opening context, high-signal error/verdict/path lines, closing conclusions, and a `run:<runId>/<stageId>` pointer.
2. **Priority injection**: Injects `failed_attempt`, `known_pitfall`, `interface_contract`, and `architecture_invariant` entries ahead of general notes so agents do not repeat dead ends across branches or retries.
3. **Strict Cross-Family Adversarial Isolation (`isIsolatedFromAdversarialReview`)**: When a DAG stage defines `crossFamilyReviewOf` (e.g., Claude reviewing Codex's implementation), the Context Compiler automatically **withholds**:
   - All records authored by the reviewed stage, the author's model family/account, or unattributed provenance,
   - Persuasive rationale and narrative kinds (`decision`, `handoff_note`, `open_question`), and
   - Any unverified claims.
   Only independently authored, verified records (objective facts, constraints, pitfalls, patterns, and verified `evidencePackId`-backed `artifact_ref` pointers from non-reviewed stages) pass through, preserving genuine reviewer independence.
4. **Sticky ZDR taint tracking**: If a stage reads a `requireZeroDataRetention` Hive record, the stage's output and downstream dependencies inherit sticky ZDR taint and replan onto ZDR-capable accounts automatically.

---

## 6. Failover Handoff Capsules

When an agent stalls on a 5-hour burst limit (`429`), weekly quota cap, or expired auth session, `buildHandoffCapsule()` (`packages/core/src/handoffCapsule.ts`) compiles a token-budgeted (`400..6,000` tokens, default `2,000`) resume brief combining:

- Secret-redacted digest of the stalled Claude Code / Codex JSONL session tail (goal, touched files, recent errors, completed steps, stop reason),
- Read-only git working-tree state (branch, short `HEAD` SHA, dirty files),
- Relevant trust-scoped Hive pitfalls and verified contracts, and
- Live `drain_first` replacement `(accountId, modelId)` selection targeting urgent expiring surplus capacity.

---

## 7. Spillover-Powered Memory Consolidation

`consolidateHiveMemory()` (`packages/core/src/consolidation.ts`) turns idle expiring subscription capacity into durable repository intelligence:

- **Phase 1 — Deterministic Zero-Token Maintenance**:
  1. Expires TTL-elapsed blackboard entries.
  2. Reconciles git staleness when a local `repoDir` is supplied.
  3. Ingests failed persisted DAG stage outcomes for the workspace (idempotently deduplicated).
  4. Auto-promotes fresh, verified, multi-confirmed (`confirmations >= 2`) blackboard findings into long-term `memory`.
- **Phase 2 — Expiring-Spillover LLM Distillation**:
  - Selects a healthy subscription/local-free account with urgent expiring quota (`paceRatio >= 1.15x` by default; `api_payg` is skipped unless `--allow-payg` is explicitly set).
  - Enforces strict ZDR/trust-tier filtering (non-ZDR accounts never see `regulated` or `requireZeroDataRetention` records) and **supremum trust-tier taint tracking** on all distilled output memories.
  - Records rescued prompt/completion tokens in the Spillover-Rescue Savings Ledger (`$HEADRACE_HOME/state/spillover-ledger.ndjson`).

---

## 8. Interfaces (CLI, MCP, REST & Unix Broker Proxy)

- **CLI**:
  - `headrace hive blackboard [--workspace <id>] [--cwd <dir>] [--kind <k1,k2>] [--trust <tier>] [--include-quarantined] [--json]`
  - `headrace hive query "<query>" [--scope all|blackboard|memory] [--files <f1,f2>] [--trust <tier>] [--json]`
  - `headrace hive post --kind <kind> --title "<title>" --summary "<summary>" [--files <f1:line>] [--tags <t1,t2>] [--trust <tier>] [--verified] [--evidence <packId>] [--json]`
  - `headrace hive promote <recordId> [--to-memory] [--memory-kind <kind>] [--evidence <packId>] [--json]`
  - `headrace hive reject <recordId> [--reason "<why>"] [--json]`
  - `headrace hive handoff [--session <sessionId>] [--goal "<goal>"] [--budget <tokens>] [--record] [--json]`
  - `headrace hive consolidate [--mode auto|local|spillover] [--dry-run] [--allow-payg] [--json]`
  - `headrace hive claim --agent <id> --paths <p1,p2> --intent "<msg>" [--mode exclusive_write|shared_read] [--ttl-sec <n>] [--json]`
  - `headrace hive release <leaseId> --agent <id> [--force] [--json]`
  - `headrace hive leases [--workspace <id>] [--trust <tier>] [--include-quarantined] [--json]`
  - `headrace hive signal --kind <kind> --agent <from> --summary "<msg>" [--to <agent>] [--to-role <role>] [--files <f1,f2>] [--ref-record <id>] [--json]`
  - `headrace hive poll [--agent <id>] [--role <role>] [--files <f1,f2>] [--since <seq>] [--limit <n>] [--trust <tier>] [--json]`
- **MCP (`POST /mcp` — 15 total tools; 10 Hive + trajectory tools)**:
  - `headrace_memory_query`
  - `headrace_blackboard_post`
  - `headrace_blackboard_read`
  - `headrace_handoff_capsule`
  - `headrace_memory_consolidate`
  - `headrace_routing_trajectories`
  - `headrace_hive_claim`
  - `headrace_hive_release`
  - `headrace_hive_signal`
  - `headrace_hive_poll`
- **Gateway REST & SSE API**:
  - `GET /api/hive/status`
  - `GET` / `POST /v1/hive/blackboard`
  - `POST /v1/hive/blackboard/promote`
  - `POST /v1/hive/blackboard/reject`
  - `GET` / `POST /v1/hive/memory/query`
  - `POST /v1/hive/handoff`
  - `POST /v1/hive/consolidate`
  - `GET /v1/hive/leases`, `POST /v1/hive/leases/claim`, `POST /v1/hive/leases/renew`, `POST /v1/hive/leases/release`
  - `GET` / `POST /v1/hive/signals`
  - `GET /v1/hive/events` (zero-token SSE delta hub with `Last-Event-ID` catch-up and per-subscriber trust/ZDR/quarantine filtering)
- **Scoped Unix-Socket Sandbox Broker Proxy (`startSandboxBrokerProxy`)**:
  - `POST /v1/hive/query` (trust-clamped, ZDR-enforced, account-ID scrubbed with recomputed `contentHash`, adversarially isolated)
  - `POST /v1/hive/post` (unconditionally quarantined on `blackboard`)
  - `POST /v1/hive/leases/claim` & `POST /v1/hive/leases/release` (unconditionally quarantined & partitioned from host leases; returns `403` under adversarial isolation)
  - `POST /v1/hive/signals/poll` (trust/ZDR-filtered, account-ID scrubbed; returns empty under adversarial isolation)
  - `POST /v1/hive/signals/emit` (unconditionally quarantined)
