# Changelog

All notable changes to Headrace are documented in this file.

## Unreleased

- `POST /v1/responses` answers the OpenAI Responses API, which Codex needs. It takes function, custom, namespaced and tool search tools, images, structured output and streaming. OpenAI's own web search and image generation are left out, and stored responses are not supported.
- Images work through the gateway. `/v1/chat/completions` and `/v1/messages` pass images in messages and tool results to API-key and local accounts, on a model that can read them. Before, one screenshot made every later request in that conversation fail with `400`.
- Open models with a name such as `qwen2.5vl` or `llava` count as able to read images. Set the `vision` capability in `models.json` for others.
- When a model refuses an image, the gateway tries the next one that can read images. The refusal does not count as an outage. When no connected model reads images, older ones and those from tools become a note, so one screenshot does not end a conversation.

## [0.8.0] - 2026-12-28

- Coding agents can use their tools through the gateway. `/v1/chat/completions` and `/v1/messages` now carry tool definitions, tool calls and tool results, streaming included, to API-key and local accounts. Before, tools were dropped without an error.
- **Changed:** A request with `tools` or `response_format` now returns `400` when only Codex, Claude or Gemini logins are connected, instead of a plain text answer.
- Accept `developer` messages, text content parts, `max_completion_tokens` and `null` options from OpenAI clients, and request bodies up to 32 MiB on both completion routes.
- Send `max_completion_tokens` to `api.openai.com`, whose reasoning models reject `max_tokens`.
- Try routing and a simulated retry with `headrace demo`. This runs entirely in memory.
- `headrace pool demo` now requires `--force` to replace a saved pool or reset existing account state. Scripts that reuse a demo directory can pass `--force` or use a fresh `--home`.
- **Changed:** `headrace serve` with no saved accounts now returns `503` instead of synthetic answers. Pass `--demo` for the old behavior.
- **Changed:** New Codex accounts run one request at a time, because parallel runs share one login file. A second request goes to another account, or gets `503` when there is none.
- **Changed:** When one subscription reaches its limit, Headrace no longer moves to another subscription at the same provider. Work goes to another provider, an API key or a local model until the limit resets. When the provider names no reset time, the pause is 15 minutes, or an hour for a weekly limit. Set `HEADRACE_RESPECT_PLAN_LIMITS=false` for the old behavior.
- `headrace auth reset <id>` returns an API account to rotation. A running gateway now picks up `auth reset`, `auth login` and `pool add` without a restart.
- The dashboard works with `--require-auth`. It asks for the token instead of failing to load.
- Guess the task class from whole words in the last user message. "axios" no longer routes as iOS work, or "framework" as video work.
- Recognize Claude and Codex limit, sign-in and prompt-too-long messages. An oversized prompt no longer trips the circuit breaker on every account, and "try again in 3 days" sets a three-day cooldown.
- A prompt blocked by a content filter (`403`) or a missing API key variable no longer signs the account out.
- `pool add` refuses an id that differs from a saved one only by case, and `auth login` no longer re-enables a disabled account. `auth set-secret` refuses such a name too.
- An account's own API key, and other text in a common key format, is removed from a provider or CLI error before the message is saved or shown.
- Reset times in CLI limit messages ("resets Jan 3, 9am") set the length of the pause. A busy-service notice no longer counts as a plan limit.
- When no account is left because of a plan limit, the error names the provider and the reset time.
- Compare routing with round-robin on synthetic workloads with `node examples/routing-benchmark.mjs`, including a case where round-robin serves more tasks.
- The background quota check skips a Codex account while it is answering a request.
- Docs: Headrace leaves OAuth refreshes to each official CLI. The earlier text said the gateway did them itself.

## [0.7.0] - 2026-12-20

### Added
- **Ed25519 Cryptographically Signed QA Evidence Packs (`@headrace/sandboxes`, `@headrace/cli`)**: Upgraded `writeEvidencePack()` and `verifyEvidencePack()` (`packages/sandboxes/src/evidencePack.ts`) with pure-Node Ed25519 attestation (`ensureEvidenceAttestationKey()`, `readEvidencePublicKey()`, `computeEd25519KeyId()`). Packs are signed atomically by default using `$HEADRACE_HOME/vault/keys/evidence-signing.pem` (`0600`, `O_NOFOLLOW`, hardlink-atomic generation), and `verifyEvidencePack(..., { requireSigned: true, headraceHome | trustedPublicKeysPem })` rejects forged manifests, artifact rewrites, untrusted key substitution, and unsigned packs. Added `headrace evidence keygen` and `headrace evidence verify <packDir> [--require-signed] [--pubkey <pem>]`.
- **Authenticated AES-256-GCM Secret Vault & Per-Install Gateway Auth Token (`@headrace/core`, `@headrace/adapters`, `@headrace/cli`)**: Added `packages/core/src/vaultCrypto.ts` (`sealVaultEnvelope`, `openVaultEnvelope`, `saveVaultSecret`, `loadVaultSecret`, `listVaultSecrets`, `deleteVaultSecret`, `ensureGatewayTokenFile`) using HKDF-SHA256 per-secret subkeys + AES-256-GCM AAD binding (`secret:<name>`) under `0600` `O_NOFOLLOW` storage with optional `HEADRACE_VAULT_KEY` override. Wired `AccountRecord.apiKeySecretRef` into `OpenAICompatibleAdapter` (`complete` and `completeStream`), plus stdin-only `headrace auth set-secret|list-secrets|delete-secret`, `headrace auth init-token`, and one-flag `headrace serve --require-auth`.
- **Parallel Multi-Stage DAG Fan-Out & Shared Broker Quota Reservations (`@headrace/sandboxes`, `@headrace/cli`)**: Upgraded `executeComposedPlan()` (`packages/sandboxes/src/dagRunner.ts`) with opt-in `maxParallelStages` (`1..16`, `headrace compose --run --parallel <n>`) and shared `QuotaReservationBook` plumbing so independent stages within a topological wave run concurrently while reserving burst quota synchronously, preserving active sibling assignments during dynamic replanning, and honoring pre-wave human approval gates. Wired optional `quotaReservations` into `startSandboxBrokerProxy()` (`packages/sandboxes/src/brokerProxy.ts`) as well.
- **Spillover Time-Series Analytics, Formula-Safe Billing CSV Export & Host Headroom API (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**: Added `buildSpilloverTimeSeries()` (`hour`/`day`/`week` UTC buckets) and RFC-4180 formula-neutralized `exportSpilloverLedgerCsv()` (`packages/core/src/ledger.ts`); gateway `GET /api/savings/audit`, `GET /api/savings/series`, `GET /api/savings/export?format=csv|ndjson`, and sanitized `GET /api/host/headroom`; 2 new MCP tools (`headrace_savings_audit`, `headrace_host_headroom` — 17 tools total); CLI `headrace savings --series <bucket>` and `--export csv|ndjson [--out <file>]`; and interactive Reservoir Dashboard panels for live In-Flight Reservations, Ledger Integrity + CSV Export, Daily Spillover Trends, and Host Headroom Telemetry.

### Fixed
- **Rolled-Over Window Simulated Drain in Auto-Composer (`@headrace/core`)**: `applySimulatedDrain()` (`packages/core/src/composer.ts`) now resets `remainingFraction` from `1.0` and advances `resetsAt` via `getQuotaWindowDurationMs()` when simulating multi-stage drain on an already-rolled-over window.
- **Prototype-Safe Window Fallback, Untyped Ledger Guard & Gemini Scan Exit (`@headrace/core`, `@headrace/adapters`)**: Hardened `getQuotaWindowDurationMs()` with `Object.hasOwn()`, deduplicated `trajectory.ts` onto `getQuotaWindowDurationMs()`, added a non-object guard inside `ledger.ts:inspectEntry()`, and exited the inner Gemini fallback parse loop early (`break`) once cumulative bytes exceed `MAX_FALLBACK_PARSE_BYTES`.

## [0.6.0] - 2026-12-18

### Added
- **In-Flight Pre-Dispatch Quota Reservations (`@headrace/core`, `@headrace/gateway`)**: Added `QuotaReservationBook` (`packages/core/src/quotaReservation.ts`) wired into `routeTask()`, `computeBurstHeadroomScore()`, `computeAccountSpilloverUrgency()`, and gateway `/v1/chat/completions`, `/v1/messages`, `/api/route/explain`, and MCP `headrace_route_task` dispatch. Concurrent parallel requests reserve estimated fractional window capacity synchronously before upstream execution (with TTL auto-expiry, rollover-aware window scoping, and guaranteed `finally` release) so parallel agents spread smoothly across healthy accounts instead of thundering-herding a near-empty 5-hour burst window. Exposed via `GET /api/routing/reservations`.
- **Independent Spillover Ledger Auditor (`@headrace/core`, `@headrace/cli`)**: Added `auditSpilloverLedger()` (`packages/core/src/ledger.ts`) and `headrace savings --audit [--json]` to verify persisted ledger timestamp monotonicity, token arithmetic, urgency bounds, PAYG avoided-cost invariants, rescued-spillover billing eligibility, and pool metadata consistency without calling router admission logic.
- **Machine-Wide Host Headroom Admission Gate (`@headrace/sandboxes`, `@headrace/cli`)**: Added `probeHostHeadroom()`, `evaluateHostHeadroom()`, `withHostHeadroomGate()`, and retryable `HeadroomDeferredError` (`packages/sandboxes/src/headroomGate.ts`), optionally wired into Tier 1–5 sandbox runners (`runContainerVerification`, `runMicroVmVerification`, `runPlaywrightQa`, `runMobileQa`, `runCreativeSensoryCheck`) with RAM/swap/disk/load thresholds, cross-process `VaultLock` serialization, and re-entrant `AsyncLocalStorage` + owner-verified `HEADRACE_HEADROOM_HELD` lock-token deadlock protection. Surfaced live headroom telemetry in `headrace doctor [--json]`.
- **Blind-Control QA Evaluator Harness (`@headrace/sandboxes`, `@headrace/cli`)**: Added `buildBlindEvalPacket()`, `gradeBlindEval()`, and `blindEvalScorecardToObservation()` (`packages/sandboxes/src/blindEval.ts`) plus `headrace eval blind --fixtures <json> [--verdicts <json>] [--seed <seed>] [--json]` for deterministic seeded randomization, label/filename stripping, fail-closed answer-leak detection, strict recall/false-positive gating, and empirical benchmark calibration.

### Fixed
- **Real-CLI Signed-Out Classification (`@headrace/core`)**: Extended `classifyProviderError()` CLI fallback matching for exact signed-out and unauthenticated errors observed against live Codex CLI (`0.179+`), Claude Code (`2.1+`), and Gemini CLI (`0.46+`) binaries (`not logged in`, `authentication required`, `not authenticated`, `login required`, `signed out`, `please run /login`, `run \`codex login\``, `please set an auth method`) so signed-out vaults transition immediately to `auth_expired` instead of retrying as transient network faults.
- **Structured Gemini CLI JSON Error Parsing (`@headrace/adapters`)**: Added `parseGeminiJsonOutput()` in `GeminiCliAdapter` with CommonMark fenced-code-block skipping, O(k) binary-search column-0 scanning, cumulative 8 MiB fallback parse budgeting, value-validated primary/stats selection (ignoring trailing `"error": null` / `"response": null` / `"stats": null` objects), and exit-0 empty-stdout/empty-response `stderr` error surfacing.
- **Proactive Zero-Burn Probe Self-Healing & Auth Loop Prevention (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**: Background `probePoolNow()` (`POST /api/auth/probe`) and `headrace pool probe` now detect `auth_expired` errors during zero-burn quota probes—automatically triggering one proactive `refreshAccountFn` recovery + re-probe when configured, quarantining post-heal failures as `auth_expired`, excluding `auth_expired` from `needsProactiveRefresh()`, preserving prior health and concurrent diagnostics on retryable lock contention, skipping `disabled` accounts in CLI probes and `auth_refreshing` accounts in gateway probes, and never baking lockouts into `pool.json`.
- **Disk Outage Reset Filtering (`@headrace/core`)**: `AuthBroker.hydrateState()` now filters disk-loaded `state.providerOutages` against `max(state.resetAtMs, observedResetAtMs)` so pre-reset outage records cannot survive manual edits or direct state hydration.

## [0.5.0] - 2026-12-18

### Added
- **Persistent Self-Healing Auth & Proactive Quota Supervision (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**:
  - `AuthBroker.exportState()`, `hydrateState()`, `loadFromStore()`, and `saveToStore()` persist runtime account health FSM states, cooldown timers, circuit-breaker counters (with half-open escalation & exponential backoff), provider-wide outage windows, refreshed quota snapshots, `tokenIssuedAt`/`tokenExpiresAt`, and quota trajectories to `$HEADRACE_HOME/state/auth-state.json` (`0600`, `O_NOFOLLOW`, atomic rename, cross-process `withVaultLock`). Transient `auth_refreshing` is never persisted across crashes and operator `disabled` flags are always preserved.
  - `AuthBroker.getDiagnostics()` exposes effective FSM state, cooldown remaining, proactive token refresh readiness (`>= 70%` TTL elapsed), half-open circuit status, and provider health multipliers via `GET /api/auth/health` and `headrace auth health [--json]`.
  - Gateway debounced serialized auth-state persistence (flushed cleanly on `close()`) plus optional background zero-burn quota + proactive refresh supervisor (`probeIntervalMs` / `headrace serve --probe-interval <sec>`, `POST /api/auth/probe`).
- **Trajectory-Aware & Multi-Benchmark Model Routing (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**:
  - `QuotaTrajectoryTracker` (`packages/core/src/trajectory.ts`) maintains bounded per-account quota sample history (automatically resetting on cycle rollover) and computes recency-weighted burn velocity (`burnRateFractionPerHour`), `projectedRemainingAtReset`, `projectedExhaustionMs`, and `trajectoryState` (`will_spillover`, `on_pace`, `will_exhaust_early`, `exhausted`, `idle`).
  - `routeTask()`, `computeWindowUrgency()`, and `computeBurstHeadroomScore()` integrate trajectory forecasts to aggressively drain true projected spillover while conserving accounts racing toward early burst/weekly exhaustion.
  - `HeadraceStore.loadCustomModels()` loads user-overridable model specs and benchmark priors from `$HEADRACE_HOME/models.json`; `computeEvalScore()` and `recordEmpiricalOutcome()` now support 30-day exponential recency decay, `1.6x` workspace-calibrated weighting, and latency calibration on latency-sensitive task classes.
  - Exposed via `GET /api/routing/trajectories`, MCP `headrace_routing_trajectories`, and `headrace pool trajectories [--json]`.
- **Hybrid Reciprocal Rank Fusion (RRF) Collective Memory & RAG (`@headrace/core`)**:
  - Dedicated zero-dependency `packages/core/src/hiveRag.ts` combining code-aware Okapi BM25, per-word character 3/4-gram fuzzy similarity (catching typos and partial identifiers without query-length side channels), optional pluggable dense embedding vectors (`embedding` / `queryEmbedding`), focus-file overlap, competition-ranked RRF, 1-hop knowledge graph expansion (`linkedRecordIds`, `supersedesIds`, shared `relatedFiles` strictly over post-filter eligible records), and Maximal Marginal Relevance (MMR) diversity re-ranking (`diverse`, `mmrLambda`).
  - Generation-keyed LRU workspace index cache (single-fd nanosecond `dev:ino:mtimeNs:ctimeNs:size` with cloned returned records) in `HiveMemoryStore` for sub-millisecond repeated queries while invalidating immediately on cross-process writes (and bypassing raw cached features when `transformRecord` account scrubbing is active).
  - Deterministic contradiction detection (`detectHiveContradictions()`) with negated-positive polarity parsing and strict trust-tier/ZDR filtering in `HiveMemoryStore.summarize()`, surfacing conflicting active normative rules on shared `relatedFiles` in `HiveWorkspaceSummary` and the Dashboard UI.
- **Non-Disruptive, Zero-Waste Cross-Agent Coordination (`@headrace/core`, `@headrace/sandboxes`, `@headrace/gateway`, `@headrace/cli`)**:
  - `HiveCoordinationStore` (`$HEADRACE_HOME/state/hive-coord/<workspaceId>.json`, `0600`, `O_NOFOLLOW`, `hive-co-*` VaultLock) providing cooperative TTL-bounded scope intent leases (`exclusive_write` / `shared_read` with quarantine partitioning, trust-tier/ZDR filtering, explicit capacity limits without silent eviction, directory-prefix overlap conflict detection, path traversal rejection, and secret redaction) and a strictly bounded (`<= 600` chars), typed, idempotent, monotonic-`seq` delta signal bus (`blocker`, `contract_ready`, `file_conflict`, `handoff_ready`, `verification_result`, `question`, `answer`) with directed-target isolation and unconditional sandbox quarantine.
  - Turn-boundary delta pull (`pollDelta({ sinceSeq, agentId, role, focusFiles })`) and zero-token real-time SSE hub (`GET /v1/hive/events`, capped at 64 subscribers with `256 KiB` per-subscriber backpressure eviction, full-ring `Last-Event-ID` catch-up replay, trust/ZDR/quarantine filtering per subscriber, 15s keepalive, clean shutdown teardown).
  - `compileStageContext()` folds compact unread peer signals and active trusted peer leases into a <= 640-char **Peer Coordination Delta** block on normal DAG stages while **strictly stripping all peer chatter, quarantined leases, and scope leases** on `crossFamilyReviewOf` adversarial review stages.
  - `startSandboxBrokerProxy()` adds trust-clamped, budget-counted `/v1/hive/leases/claim` and `/v1/hive/leases/release` (unconditionally quarantined; `403` under adversarial isolation), `/v1/hive/signals/poll` (returning empty under adversarial isolation), and quarantined `/v1/hive/signals/emit`, with allowlist account-ID scrubbing and recomputed `contentHash`.
  - Tier 1 `buildContainerArgs()` / `runContainerWithBroker()` adds opt-in validated Unix-domain-socket broker proxy mounting (`--network=none` preserved, `HEADRACE_BROKER_TOKEN` passed via private subprocess environment rather than CLI argv and scrubbed from evidence logs).
  - Added 5 MCP tools (`headrace_routing_trajectories`, `headrace_hive_claim`, `headrace_hive_release`, `headrace_hive_signal`, `headrace_hive_poll` — 15 total), Dashboard trajectory/auth/lease/contradiction views, and CLI subcommands (`headrace auth health`, `headrace pool trajectories`, `headrace hive claim|release|leases|signal|poll`).

## [0.4.1] - 2026-12-18

### Added
- **Interactive Hive Blackboard & Memory Dashboard Panel (`@headrace/gateway`)**: Added a dark-mode, strictly DOM-safe (`createElement`/`textContent`, zero `innerHTML`) Hive panel to `/` supporting live workspace discovery, scope & trust-tier filtered BM25 search, quick blackboard posting, inline Verify / Promote-to-Memory / Reject controls (gating Reject strictly to unverified/quarantined blackboard entries), one-click Auto Consolidation, Handoff Capsule compilation, and resilient network/error handling via `fetchJsonSafe`.
- **Canonical Workspace Version Constant (`@headrace/core`)**: Exported `HEADRACE_VERSION` from `@headrace/core` and wired it across `@headrace/adapters`, `@headrace/gateway`, and `@headrace/cli` with a workspace sync test to prevent version drift.
- **Open-Source Documentation, Examples & Community Templates**:
  - Added [`docs/HIVE_MEMORY.md`](docs/HIVE_MEMORY.md) specifying the Hive Blackboard, quarantine, BM25 retrieval, adversarial Context Compiler isolation, Handoff Capsules, and spillover consolidation architecture.
  - Updated [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`README.md`](README.md), and [`CONTRIBUTING.md`](CONTRIBUTING.md) to reflect all 5 packages, the Hive Memory plane, 10-tool MCP endpoint, and exact `$HEADRACE_HOME` state layout.
  - Added [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), GitHub issue/PR templates, [`examples/mcp-client-config.json`](examples/mcp-client-config.json), [`examples/hive-demo.sh`](examples/hive-demo.sh), and full OSS repository/homepage/bugs/keywords metadata across all package manifests.

## [0.4.0] - 2026-12-08

### Added
- **Hive Blackboard & Consolidated Memory (`@headrace/core`)**:
  - `HiveMemoryStore` storing crash-safe `0600` (`O_NOFOLLOW`, cross-process `withVaultLock`) repo-scoped snapshots under `$HEADRACE_HOME/state/hive/<workspaceId>.json`, anchored via `resolveWorkspaceId()` (`git rev-parse --git-common-dir`) so parallel git worktrees share one repository memory.
  - Typed working-memory blackboard records (`fact`, `decision`, `interface_contract`, `failed_attempt`, `open_question`, `artifact_ref`, `handoff_note`) and consolidated long-term memories (`architecture_invariant`, `build_test_quirk`, `known_pitfall`, `verified_pattern`, `domain_rule`) with `repoId`, `commitSha`, `file:line` anchors, `evidencePackId` provenance, and `trustTier` (`public` / `private` / `regulated`) isolation.
  - Code-aware Okapi BM25 + `file:line` focus-file overlap + exponential freshness decay + confirmation boost search (`HiveMemoryStore.query()`), automatic secret redaction (`redactPotentialSecrets()`), `git diff` / `git status -z` auto-staleness detection (`reconcileGitStaleness()`), and unconditional sandbox write quarantine (`promote()` / `reject()`).
- **Budget-Aware Context Compiler & Cross-Family Adversarial Isolation (`@headrace/core`, `@headrace/sandboxes`)**:
  - `compileStageContext()` upgrades `executeComposedPlan()` DAG stage handoffs from raw string concatenation to token-budgeted packets with deterministic dependency compaction (`compactTextToCharBudget()` with `run:<runId>/<stageId>` artifact pointers), stale-file warnings, and automatic stage blackboard capture (`failed_attempt` on failure, `interface_contract`/`fact` on completion).
  - Strict adversarial isolation (`isIsolatedFromAdversarialReview()`): cross-family review stages (`crossFamilyReviewOf`) automatically withhold author `decision`, `handoff_note`, `open_question`, unverified claims, and reviewed-stage/author-family blackboard narratives (allowing only objective verified constraints and SHA-256 `evidencePackId`-backed `artifact_ref` pointers) so shared memory never induces groupthink.
  - `startSandboxBrokerProxy()` now optionally exposes trust-clamped `/v1/hive/query` (with account-ID scrubbing and adversarial isolation) and quarantined `/v1/hive/post` over its `0600` Unix domain socket.
- **Failover Handoff Capsules & Spillover-Powered Memory Consolidation (`@headrace/core`)**:
  - `buildHandoffCapsule()` distills stalled Claude Code / Codex transcripts, working-tree git state, Hive pitfalls/contracts, and `drain_first` expiring-surplus replacement recommendations into a bounded resume prompt (`allowTranscriptCwd: false` over untrusted HTTP/MCP).
  - `consolidateHiveMemory()` runs Phase 1 zero-token TTL pruning, git-staleness checks, failed-DAG ingestion, and multi-confirmed auto-promotion, plus Phase 2 LLM distillation routed exclusively onto urgent expiring subscription surplus (`paceRatio >= 1.15x`) with ZDR/regulated account filtering, supremum trust-tier taint tracking, and Spillover Savings Ledger accounting.
- **Hive MCP Tools, Gateway REST API, Dashboard KPIs & CLI (`@headrace/gateway`, `@headrace/cli`)**:
  - 5 new MCP JSON-RPC tools on `POST /mcp`: `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, and `headrace_memory_consolidate`.
  - Hardened REST endpoints: `GET`/`POST /v1/hive/blackboard`, `POST /v1/hive/blackboard/promote`, `POST /v1/hive/blackboard/reject`, `GET`/`POST /v1/hive/memory/query`, `POST /v1/hive/handoff`, `POST /v1/hive/consolidate`, `GET /api/hive/status`, plus Reservoir Dashboard Hive KPIs.
  - Composable CLI subcommands: `headrace hive <blackboard|query|post|promote|reject|handoff|consolidate>` and `headrace version` with `--json` support.
- `headrace serve --auth-token-file <path>` reads the gateway token from a private (`0600`) regular file, so it no longer has to appear in the process list; `--auth-token` now prints a warning.
- Each package now ships `LICENSE` and `NOTICE` in its published files.

### Fixed
- Local configuration faults (`account_misconfigured`, e.g. Gemini system policies overriding the deny-all policy) and empty assistant answers (`empty_response`) get their own error classes: they reroute without lowering the account's reliability score or dampening the whole provider (no provider-outage penalty). A misconfigured account cools down for 5 minutes and recovers automatically instead of being marked `auth_expired`. These classes are set only by Headrace's own adapters (`localCode`), never copied from upstream error bodies (Gemini's policy check reads the CLI's own stderr). Repeated empty answers still take the account out of rotation: degraded after 2 in a row, cooled down after 4.
- `AuthBroker.refreshAccount()` treats any failure to acquire the refresh lock (not only a timeout) as retryable and keeps the account's prior health.
- The DAG runner retries a stage after a `RequestPacer.reset()` instead of failing the whole run; a real caller abort still fails fast.
- Sandbox runners reject `timeoutSec` values (0, negative, NaN, more than 7 days) that would make Node fire the timeout immediately and report a spurious `timed_out`.
- `ensurePrivateCliHome` verifies and tightens the private CLI home through a no-follow directory descriptor, refuses homes owned by another user, and no longer ignores real `chmod` permission errors.
- `/v1/*` routes return OpenAI-style `{ "error": { "message", "type" } }` envelopes for validation and not-found errors.
- **Streaming no longer cuts off long generations.** The request deadline now covers only the wait for response headers; a live stream is bounded by an idle timeout (re-armed on every chunk) and a 30-minute total cap. A stream that ends without `[DONE]` or a `finish_reason` now fails as retryable instead of being reported as a complete answer.
- **DAG runs resume after a crash, kill or Ctrl-C.** New `headrace runs resume <runId>` / `resumeDagRun()` resumes runs left `failed` or `running` (when the owning process is gone), reusing completed stages and already-approved digests; `compose --run`, `runs approve` and `runs resume` hold the run lock for the whole run (it is reclaimed early only if its owner process is dead or the lock file is not a small regular file with a parseable record (a regular file that cannot be opened is never reclaimed), or via `--force` when that PID was provably reused by a process started after the lock was taken) and a process cannot execute the same run twice; Ctrl-C saves the run as resumable; resumes keep the original `createdAt`; a digest mismatch no longer prints the expected digest. `headrace runs resume <runId> --force` takes over a run whose crashed owner process ID was reused by an unrelated process: the PID's current process must have started more than 2s after the lock was taken (read from `/proc` on Linux, so images without `ps` work, and from `ps -o etime=` elsewhere; time zones do not matter), and the stale lock is removed only under the lock's reclaim guard and only if it is still the one inspected. Runs record the real wall-clock time their owner took them (`ownerSinceMs`); a lock or run record carrying this process's own PID counts as abandoned only if it was written before this process started (a restarted container), so a run another thread or module copy of the same process is executing, with or without the run lock, is not resumed twice (barring wall-clock steps; see SECURITY.md). It refuses while the original owner is still running, or when it cannot determine the start time. Run stores shared between machines or containers with separate PID namespaces are not supported.
- **Savings totals cover the whole ledger.** `/api/savings`, `headrace savings` and the MCP savings tool stream the full ledger instead of the last 2,000 entries, and per-account amounts are rounded once so they add up to the totals.
- Tier 3 Playwright QA passes the real `PLAYWRIGHT_BROWSERS_PATH`, so installed browsers are found under the isolated `HOME`.
- Sandbox broker proxy: rejects a non-integer `maxRequests` (which previously disabled the budget), refuses to replace a socket a live broker is serving, no longer chmods a caller's existing socket directory, keeps pooled account labels out of sandbox error replies, and never fails a paid completion because of a ledger write error (the DAG runner likewise); it now refuses any socket directory (including one it creates) that is not owned by the current user or is group/other-writable, and serializes concurrent starts on the same socket path.
- MCP endpoint: `GET`/`DELETE /mcp` return `405` with `Allow: POST`, `initialize` answers with the protocol revision it implements (`2025-06-18`), object/array request ids are rejected, and client JSON-RPC responses are accepted with `202`.
- Anthropic-format streams report `input_tokens` in `message_delta`.

### Documentation
- SECURITY.md and README now say plainly that the sandbox broker proxy is a library primitive not yet wired into sandbox runs, that the Tier 2 `tart` driver is unverified, and that FFmpeg's `-protocol_whitelist file` still allows local playlists.

## [0.3.0] - 2026-12-07

### Added
- **Streaming SSE Gateway & Adapter Support (`@headrace/adapters`, `@headrace/gateway`)**:
  - `OpenAICompatibleAdapter.completeStream()` with bounded upstream SSE parsing (`data:` chunks, `[DONE]`, `stream_options.include_usage`), `MockProviderAdapter.completeStream()`, and `AdapterRegistry.completeStream()` fallback so CLI adapters also interoperate with streaming clients.
  - Full SSE streaming on both `POST /v1/chat/completions` (`chat.completion.chunk` + optional `usage` + `[DONE]`) and `POST /v1/messages` (`message_start`, `content_block_start`, `content_block_delta`, `content_block_stop`, `message_delta`, `message_stop`).
  - Pre-commit failover guarantees: HTTP `429`/`401`/`529` or connection errors before the first byte commits seamlessly fail over to another pooled account; mid-stream failures emit a clean terminal `event: error` frame without double-writing HTTP headers.
- **Spillover-Rescue Savings Ledger (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**:
  - `buildSpilloverLedgerEntry()` and `summarizeSpilloverLedger()` persisted to `$HEADRACE_HOME/state/spillover-ledger.ndjson` (`0600`, `O_NOFOLLOW`, bounded tail reads).
  - Tracks tokens drained from high-urgency expiring subscription/prepaid windows and estimates equivalent avoided PAYG USD cost.
  - Exposed via `GET /api/savings`, live Reservoir Dashboard savings KPIs, and `headrace savings [--json]`.
- **Crash-Safe Persisted Resumable DAG Runs (`@headrace/core`, `@headrace/sandboxes`, `@headrace/gateway`, `@headrace/cli`)**:
  - `HeadraceStore.saveDagRun()` / `loadDagRun()` / `listDagRuns()` under `$HEADRACE_HOME/state/runs/<runId>.json` (`0700`/`0600`, strict safe `runId` validation, atomic writes).
  - `executeComposedPlan()` persists stage-by-stage state, empirical observations, and ledger entries when given a `store`; `approveAndResumeDagRun()` verifies the exact SHA-256 human approval digest and resumes without re-running completed upstream stages.
  - Exposed via `headrace compose ... --run`, `headrace runs list|show|approve`, and `GET /api/runs` / `GET /api/runs/:id`.
- **Isolated-Vault Interactive Auth Login (`@headrace/adapters`, `@headrace/cli`)**:
  - `buildVaultLoginPlan()` and `runInteractiveVaultLogin()` for `codex_cli`, `claude_cli`, and `gemini_cli`, launching official CLI login inside isolated `0700` vaults with scrubbed host API keys.
  - Exposed via `headrace auth login <accountId> [--dry-run]` and `headrace auth status [accountId]`.
- **Scoped Unix-Socket Auth Broker Proxy & Tier 2–5 Execution Drivers (`@headrace/sandboxes`, `@headrace/cli`)**:
  - `startSandboxBrokerProxy()`: binds a `0600` Unix domain socket with a random per-sandbox Bearer token (`timingSafeEqual`), strict `maxRequests` budget, fixed `trustTier`/`ZDR` floor, and optional `allowedTaskClasses`, letting sandboxes call models without ever holding provider credentials.
  - Tier 2 MicroVM driver (`buildMicroVmArgs` / `runMicroVmVerification`): `gvisor` (`docker --runtime=runsc` with `--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, `65534:65534`, PID/RAM/CPU caps, and optional `$HEADRACE_HOME/run` broker socket mount), macOS `tart` (`--no-graphics`, `--no-clipboard`, `--no-net`, read-only `--dir`), and `firecracker` wrapper CLI args, all with explicit timeout stop commands.
  - Live Tier 3 Browser QA (`runPlaywrightQa`), Tier 4 Mobile QA (`runMobileQa` for iOS/Android Maestro), and Tier 5 Creative Sensory QA (`runCreativeSensoryCheck` with FFmpeg `-protocol_whitelist file`), all collecting non-symlink artifacts into SHA-256 verified QA Evidence Packs (`headrace verify --tier 0..5`).
- **MCP JSON-RPC Proxy Endpoint (`@headrace/gateway`)**:
  - `POST /mcp` implementing Streamable-HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`) protected by the gateway's loopback DNS-rebinding/CSRF and Bearer/`x-api-key` auth guards, exposing `headrace_pool_status`, `headrace_route_task`, `headrace_compose_goal`, `headrace_session_radar`, and `headrace_spillover_savings`.

### Fixed
- Stabilized the load-sensitive post-exit timer test in `packages/adapters/test/cliFinal.test.ts` by using a fast POSIX `/bin/sh` child rather than nested Node VMs racing a `400ms` timeout under parallel test load.
- Tightened `HeadraceStore.readRecentAudit` to slice `buf.subarray(0, bytesRead)` on partial tail reads.

## [0.2.0] - 2026-12-07

### Added
- **Isolated-Vault Subscription CLI Adapters (`@headrace/adapters`)**:
  - `CodexCliAdapter` (`codex exec --json` + zero-burn `codex app-server` `account/rateLimits/read` quota probe) isolated in `$HEADRACE_HOME/vault/accounts/<id>/codex` (`0700`).
  - `ClaudeCliAdapter` (`claude -p --output-format json` + zero-burn `claude auth status --json` probe) isolated in `$HEADRACE_HOME/vault/accounts/<id>/claude` (`0700`).
  - `GeminiCliAdapter` (`gemini --output-format json`) isolated in `$HEADRACE_HOME/vault/accounts/<id>/gemini` (`0700`).
  - Scrubbed subprocess environments that strip ambient host API keys and cloud secrets.
- **Cross-Process Vault Locks & Active Request Pacing (`@headrace/core`)**:
  - `acquireVaultLock` / `withVaultLock` (`O_CREAT | O_EXCL | O_NOFOLLOW` advisory lockfiles with owner-token verification and dead-PID stale reclamation), wired into `AuthBroker.refreshAccount()`.
  - `RequestPacer` enforcing per-account `minPacingMs` across concurrent requests in both the gateway and live DAG runner.
- **Execution & Human-Grade QA Sandboxes Package (`@headrace/sandboxes`)**:
  - `writeEvidencePack` / `verifyEvidencePack`: SHA-256-indexed, integrity-checked (unsigned) QA Evidence Packs (`manifest.json`, `console.ndjson`, custom artifacts).
  - `runContainerVerification` / `buildContainerArgs`: Tier 1 rootless OCI container runner (`--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, UID `65534:65534`, credential-directory mount blocking, strict `infra_error` vs `failed` classification).
  - `runWorktreeCheck`: Tier 0 scrubbed worktree runner with isolated temporary `$HOME`.
  - Zero-shell-interpolation QA command compilers for Tier 3 Playwright, Tier 4 Mobile Maestro (iOS/Android), and Tier 5 Creative FFmpeg sensory storyboards.
  - `executeComposedPlan`: Live Auto-Composer DAG runner with dynamic mid-DAG `replanRemainingNodes`, SHA-256 digest-bound human approval gates, and online Bayesian benchmark recalibration.
- **Cross-Tool Session Radar (`@headrace/core`, `@headrace/gateway`, `@headrace/cli`)**:
  - `scanStalledSessions` + `headrace radar` + `GET /api/radar`: read-only scan of recent Claude Code & Codex session tails to detect `429` burst/weekly caps or `auth_expired` stalls and recommend expiring surplus pool handoffs.
- **Anthropic Messages API Gateway Compatibility (`@headrace/gateway`)**:
  - `POST /v1/messages` supporting non-streaming Anthropic Messages API payloads (`stream: false`) alongside OpenAI `POST /v1/chat/completions`, sharing the same spillover router, failover FSM, ZDR gates, pacing, and audit ledger.
- **New CLI Commands (`@headrace/cli`)**:
  - `headrace pool add`, `headrace pool probe`, `headrace radar`, `headrace verify`.

### Security
- Codex gateway completions no longer expose shell, file-reading or connector tools: `codex exec` runs `--ephemeral` with `--disable` for `shell_tool`, `view_image`, `apps`, `plugins`, `image_generation`, `browser_use` and `computer_use`. Prompts sent to the gateway can no longer have the model read host files (such as `~/.ssh`, images, or other accounts' vault tokens). A zero-token test renders the installed Codex CLI's model-visible tool list to verify this.
- Gemini gateway completions run with a deny-all tool policy passed via `--admin-policy` (and `--policy` as a fallback), so the model cannot read files, search the web, or call MCP servers. Headrace refuses to run Gemini when system-level Gemini policies would make the CLI ignore `--admin-policy`, and discards any response whose stderr reports a skipped or broken policy.
- Codex runs with a private vault-local `HOME`, so host dotfiles such as `~/.agents/skills` (your personal skill catalogue) no longer appear in prompts sent to a pooled account. Codex still shows the model its vault skills root under `CODEX_HOME`, which by default sits under `~/.headrace` and so includes your home path. Vaults that store Codex credentials in the OS keyring (`cli_auth_credentials_store = "keyring"`) are not supported under the private `HOME`; the default file-based store works.
- Timed-out or aborted Tier 1 container runs now stop the named container explicitly instead of relying on the `docker run` client's signal forwarding.
- Documentation now states plainly that Tier 0 worktree runs are not an OS sandbox, and SECURITY.md lists known v0.2.0 limitations.

### Fixed
- CLI subprocesses (completions and quota probes) now reap their whole process group before resolving, so SIGTERM-ignoring or background descendants cannot outlive a request, including in short-lived hosts such as `headrace pool probe`.
- `AuthBroker.refreshAccount()` treats a cross-process lock timeout as retryable contention and keeps the account's prior health instead of marking it `auth_expired`.
- CLI output truncated at the 4 MiB capture cap now fails with a `502`-class error instead of being returned as a successful completion (stderr-only overflow no longer fails a good response).
- A CLI that exits successfully while a background descendant still holds or writes to its stdio no longer waits out the full timeout and gets reported as a `504`; it stops waiting for output once stdout is quiet (at most 3s after exit, plus up to 2.5s of process-group teardown) and reports its real exit code. Output still streaming at that cap is flagged as truncated and fails with a `502`.
- A CLI run that produces no assistant text (empty stdout, only lifecycle events, or an empty result) now fails with a `502` so the gateway can reroute, instead of returning an empty completion or raw event stream.
- `VaultLock.release()` no longer leaks a live lock for the full `staleMs` window when the reclaim guard is orphaned or contended; it falls back to an owner-verified unlink while the lock is safely inside `staleMs`.
- The gateway now answers (retry, then `503`) when `RequestPacer.reset()` interrupts a pacing wait, instead of leaving the HTTP client hanging.
- `CodexCliAdapter.probeQuota()` keeps its `SIGKILL` escalation armed after the app-server exits, so SIGTERM-ignoring process-group descendants cannot leak.

### Changed
- Relicensed project to **Apache License 2.0** (with `NOTICE`) for explicit patent grant, patent retaliation protection, and trademark protection suitable for enterprise and open-source adoption.

## [0.1.0] - 2026-12-06

### Added
- Initial release of `@headrace/core`, `@headrace/adapters`, `@headrace/gateway`, and `@headrace/cli`.
- Multi-horizon reset-urgency and spillover-prevention routing engine with 4 presets, prompt-cache stickiness, ZDR/regulated trust gates, and online empirical recalibration.
- 7-state `AuthBroker` FSM, single-flight refresh lock, typed error classifier, provider outage dampening, and mid-task Handoff Checkpoints.
- Auto-Composer DAG planner, 6 built-in Workflow Packs, Tier 0–5 sandbox spec compiler, host capability doctor, hardened loopback OpenAI gateway, and dark-mode Reservoir Dashboard.
- Six architectural design RFCs in `docs/`.
