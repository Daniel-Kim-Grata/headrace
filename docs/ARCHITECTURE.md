# Headrace Architecture

> **In hydropower engineering**, a *headrace* channels water from multiple upstream reservoirs into working turbines at optimal head pressure so zero capacity spills over unused.
> **In AI engineering**, Headrace pools your AI subscriptions, CLI plans, and API budgets, routes work by live benchmarks and quota-reset urgency so zero capacity expires unused, shares repo-scoped Hive memory across agents, and executes multi-agent tasks inside workload-matched isolated sandboxes.

---

## 1. Design Thesis

Most teams and heavy builders already pay for several overlapping AI plans — Antigravity (dual-pool Gemini + Claude/GPT), Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local Ollama models — yet suffer three coupled failures simultaneously:

1. **Mid-task throttling (`429`)** when one active agent loop burns through a rolling 5-hour window or silently loses OAuth session health.
2. **Spillover waste** when another subscription resets its weekly or monthly allocation with 60–100% quota unused.
3. **Context amnesia & siloed runs** when separate Antigravity, Claude Code, Codex, Gemini, and sub-agent runs repeat codebase scans, retry failed fixes, or lose working state on failover.

Headrace unifies **four tightly integrated planes** in one local-first platform:

```mermaid
flowchart TB
    subgraph Clients["Clients & Entry Points"]
        CLI["headrace CLI & macOS LaunchAgent Daemon (com.headrace.gateway)"]
        UI["Unified Model & Subscription Cockpit Dashboard (/)"]
        Tools["OpenAI (/v1/chat/completions, /v1/responses) & Anthropic (/v1/messages)\nSSE Streaming, Tool Calls & Vision Clients"]
        MCP["MCP JSON-RPC 2.0 Clients (POST /mcp)\n21 Tools: Routing, Telemetry, Infra, Swarms, Compose, Radar, Savings & Hive"]
    end

    subgraph ControlPlane["1. Control Plane, Live Telemetry, Swarms & Hive Memory (Host-Owned, Single-Writer)"]
        Router["Dual-Pool Reset-Urgency + Trajectory + Eval Router\n(Spillover Math + Antigravity gemini/3p Pools + Reservations + ZDR Gates)"]
        Telemetry["Live Local Telemetry & Cross-Harness Infra Collector\n(Antigravity · Claude Max · Codex · Gemini · Ollama · Host Headroom)"]
        Composer["Auto-Composer DAG & Multi-Model Swarm Engine\n(Fan-Out + Judge · DAG · Pipeline · Cross-Family Adversarial Review · SSE)"]
        Hive["Hive Blackboard, Hybrid RRF RAG, Coordination & Consolidator\n(BM25+Fuzzy+Graph · Scope Leases · Signals · /v1/hive/events SSE · Handoff Capsules)"]
        Store["Durable Local State, Swarm Runs & Spillover Savings Ledger\n(0700/0600 Atomic JSON + NDJSON + Cross-Process Locks)"]
        Radar["Cross-Tool Session Radar\n(Stalled Claude/Codex/Antigravity Detection + Handoff Recovery)"]
    end

    subgraph AuthPlane["2. Split-Plane Auth & Telemetry Broker"]
        Broker["Auth Broker FSM\n(Cross-Process Vault Locks + 7-State FSM + Pool-Scoped Plan Limits + RequestPacer)"]
        Vault["Isolated Vault ($HEADRACE_HOME/vault, 0700) & Validated Host Profiles\nPer-Account Vault Homes · AES-256-GCM Secrets · 0600 Gateway/Admin Tokens"]
        Adapters["Provider Adapters\nAntigravity (agy) | Codex | Claude | Gemini | Ollama | OpenAI-Compat SSE | Mock"]
    end

    subgraph ExecPlane["3. Execution & Human-Grade QA Plane"]
        T0["Tier 0: Scrubbed Worktree Check"]
        T1["Tier 1: Rootless OCI Container (--network=none, UID 65534)"]
        T2["Tier 2: Ephemeral MicroVM (gVisor / Tart / Firecracker)"]
        T3["Tier 3: Playwright Browser QA + Ed25519-Signed Traces/Screenshots"]
        T4["Tier 4: Mobile QA (Maestro iOS Simulator / Android AVD)"]
        T5["Tier 5: Creative Sensory QA (FFmpeg Storyboard Check)"]
    end

    Clients --> ControlPlane
    ControlPlane --> Broker
    Broker --> Vault
    Broker --> Adapters
    ControlPlane --> ExecPlane
    ExecPlane -. "0600 Unix Broker Proxy\n(/v1/chat/completions, /v1/hive/*)" .-> Broker
```

---

## 2. Core Invariants

1. **Zero-Credential Sandbox Boundary**: Execution environments (Tier 1 containers, Tier 2 MicroVMs, QA harnesses) **never** hold raw subscription OAuth tokens, `~/.codex/auth.json`, `~/.claude` credentials, SSH keys, or production deploy secrets. `startSandboxBrokerProxy()` exposes a scoped `0600` Unix domain socket with a random per-sandbox Bearer token, fixed trust-tier/ZDR ceiling, shared `QuotaReservationBook`, and hard request budgets.
2. **Zero-Burn Quota Telemetry & Dual-Pool Isolation**: Quota headroom is read directly from provider rate-limit RPCs (`agy usage --json`, `codex app-server --stdio` + bounded rollout tails, `claude auth status --json` + realpath-deduped 429 `quotaLimits`), Ollama `/api/tags` + `/api/ps`, and HTTP `x-ratelimit-*` headers without burning prompts or leaking PII. Dual-pool subscriptions such as Antigravity partition `gemini` (`gemini-*`) and `3p` (`claude-*`, `gpt-*`) windows, reservations, trajectories, and plan-limit gates by `(provider, poolId)` so exhausting one pool never blocks the other.
3. **Explainable, Deterministic Routing**: Every routing choice emits a structured `RoutingDecision` receipt recording each candidate's spillover urgency, burn trajectory, benchmark score, burst headroom (minus active reservations), cache affinity, health factor, marginal cost, and exact disqualification reasons for gated accounts.
4. **Cross-Family Adversarial Isolation & Multi-Model Swarms**: When 2+ distinct model families are connected (including `google` vs `anthropic` models across Antigravity's dual pools, or separate provider accounts), Auto-Composer and `executeSwarm()` (`fanout`, `dag`, `pipeline`) automatically route independent review stages (`crossFamilyReviewOf`) and fan-out workers across distinct families. The **Context Compiler** withholds author rationale, peer chatter, scope leases, unverified claims, and author-family blackboard notes on adversarial review stages so shared memory never induces groupthink.
5. **Quarantined Sandbox Memory & Trust-Tier Lattice**: All `origin: "sandbox"` writes, leases, and signals to the Hive plane are unconditionally quarantined until explicitly promoted, `regulated` / ZDR-tainted data never leaks to non-ZDR accounts or lower trust tiers, and referenced repo files are checked against `git diff` for automatic staleness warnings.
6. **Crash-Safe Resumable Execution & Daemon Security**: Persisted DAG runs hold cross-process run locks (`ownerPid` + `ownerSinceMs`), resume safely after crashes or Ctrl-C (`headrace runs resume`), and enforce exact SHA-256 dependency digests on human approval gates (`headrace runs approve`). Swarm runs persist atomically under `state/swarms/<swarmId>.json` with clean `AbortSignal` release of reservations and leases. On macOS, `headrace daemon install` manages `com.headrace.gateway` via `~/Library/LaunchAgents/com.headrace.gateway.plist` (validated with `plutil`) using separate `0600` token files (`vault/gateway.token` and `vault/admin.token`, never embedded in XML).

---

## 3. Package Layout

| Package | Responsibility | Runtime Dependencies |
|---|---|---|
| `@headrace/core` | Types, `HEADRACE_VERSION`, Dual-Pool Reset-Urgency & Trajectory Router, `QuotaReservationBook`, Live Local Telemetry & Cross-Harness Infra Health (`liveTelemetry.ts`), Spillover Savings Ledger + Auditor + CSV/Time-Series, Auth Reliability FSM, AES-256-GCM Secret Vault, Vault Locks, Request Pacer, Session Radar, Auto-Composer DAG Engine, Sandbox Tier Planner, Workflow Packs, `HeadraceStore`, `HiveMemoryStore` + Hybrid RRF RAG, `HiveCoordinationStore`, `ContextCompiler`, `HandoffCapsule`, `consolidateHiveMemory` | Zero (Node 22 stdlib only) |
| `@headrace/adapters` | Isolated-vault and validated host-profile (`configDir`/`useHostHome`) `AgyCliAdapter` (effort clamping, `stream-json`, dual-pool probe), `OllamaAdapter` (keyless loopback/HTTPS + `/api/tags` & `/api/ps` discovery), `CodexCliAdapter` (`app-server --stdio` + rollout fallback), `ClaudeCliAdapter` (token TTL + realpath-deduped 429 `quotaLimits`), `GeminiCliAdapter`, `OpenAICompatibleAdapter` (SSE streaming, tool calls, vision), `MockProviderAdapter`, vault login plans, and quota parsers | `@headrace/core` |
| `@headrace/sandboxes` | Tier 0–5 sandbox execution drivers, opt-in Tier 1 UDS broker mounting (`runContainerWithBroker`), `startSandboxBrokerProxy()` (`0600` Unix socket with `/v1/chat/completions` + trust-clamped `/v1/hive/{query,leases,signals}` + quarantined `/v1/hive/post`), Ed25519-signed SHA-256 QA Evidence Packs, host headroom admission gate (`withHostHeadroomGate`), blind-eval harness, parallel resumable `executeComposedPlan()` DAG runner, and multi-model `executeSwarm()` orchestrator (`fanout`, `dag`, `pipeline`) | `@headrace/core`, `@headrace/adapters` |
| `@headrace/gateway` | Loopback-hardened OpenAI + Anthropic SSE streaming proxy (tool calls + vision failover + virtual model aliases), **21-tool MCP JSON-RPC endpoint (`POST /mcp`)**, live telemetry/usage/infra APIs (`/api/telemetry/*`, `/api/usage`, `/api/infra`), multi-model Swarm SSE orchestrator (`/api/swarms/*`), Hive REST + SSE API (`/v1/hive/*`), Pool CRUD + separated admin token auth, persistent auth supervisor, spillover analytics/CSV export, and zero-`innerHTML` **Unified Model & Subscription Cockpit Dashboard (`/`)** | `@headrace/core`, `@headrace/adapters`, `@headrace/sandboxes` |
| `@headrace/cli` | `headrace` CLI (`discover`, `sync-local`, `usage`, `swarm`, `infra`, `daemon`, `pool`, `auth`, `route`, `ask`, `connect`, `ping`, `demo`, `compose`, `runs`, `hive`, `verify`, `eval`, `evidence`, `savings`, `radar`, `workflows`, `doctor`, `serve`, `version`) and macOS LaunchAgent daemon manager (`daemon.ts`) | `@headrace/core`, `@headrace/adapters`, `@headrace/sandboxes`, `@headrace/gateway` |

---

## 4. State Layout (`$HEADRACE_HOME`, default `~/.headrace`)

```text
~/.headrace/                          (0700)
├── pool.json                         # Account registry (0600; no raw API keys inline)
├── models.json                       # Optional user model catalog & benchmark prior overrides (0600)
├── eval-overrides.json               # Local empirical pass/fail model calibrations (0600)
├── logs/                             (0700)
│   └── gateway.log                   # LaunchAgent daemon stdout/stderr log (macOS)
├── run/                              (0700)
│   └── broker-<id>.sock              # Ephemeral 0600 Unix-socket Auth Broker proxies
├── vault/                            (0700)
│   ├── gateway.token                 # Per-install 0600 gateway Bearer token (--require-auth / daemon)
│   ├── admin.token                   # Distinct 0600 pool/swarm admin token (X-Headrace-Admin-Token)
│   ├── keys/
│   │   ├── master.key                # 0600 local master key for HKDF-SHA256 + AES-256-GCM secrets
│   │   └── evidence-signing.pem      # 0600 local Ed25519 keypair for QA Evidence Pack attestation
│   ├── secrets/<name>.enc.json       # Encrypted API keys referenced via apiKeySecretRef (0600)
│   ├── accounts/<id>/                (0700) Isolated CODEX_HOME / CLAUDE_CONFIG_DIR / GEMINI_CLI_HOME
│   └── locks/<name>.lock             # Cross-process O_CREAT|O_EXCL vault, run, pool, and hive locks
├── state/                            (0700)
│   ├── auth-state.json               # Persistent AuthBroker FSM, cooldowns, outages & pool trajectories (0600)
│   ├── audit.ndjson                  # Append-only routing & failover receipts (0600)
│   ├── spillover-ledger.ndjson       # Whole-history Spillover-Rescue Savings Ledger (0600)
│   ├── runs/<runId>.json             # Crash-safe persisted DAG runs & approval digests (0600)
│   ├── swarms/<swarmId>.json         # Persisted multi-model swarm runs, workers, synthesis & events (0600)
│   ├── hive/<workspaceId>.json       # Repo-scoped Hive Blackboard & Consolidated Memory (0600)
│   └── hive-coord/<workspaceId>.json # Cooperative scope leases & bounded delta signals (0600)
└── artifacts/                        (0700)
    └── <runId>/                      # Ed25519-signed SHA-256 QA Evidence Packs (manifest.json, console.ndjson, traces, reports)
```

On macOS, `headrace daemon install` additionally writes `~/Library/LaunchAgents/com.headrace.gateway.plist` pointing at the compiled `@headrace/cli` binary and `$HEADRACE_HOME/vault/{gateway,admin}.token` via file-path flags (no secrets embedded in plist XML).

---

## 5. Related Specifications

- [Hive Blackboard, Context Compiler & Memory Consolidation](./HIVE_MEMORY.md)
- [Routing Math & Zero-Spillover Optimization](./ROUTING_MATH.md)
- [Auth Reliability & Uptime Engineering](./AUTH_RELIABILITY.md)
- [Execution Sandboxes, VMs & Human-Grade QA](./EXECUTION_SANDBOXES.md)
- [Auto-Composer & Benchmark-Driven Orchestration](./AUTO_COMPOSER.md)
- [Workflow Packs & Application Layers](./WORKFLOW_PACKS.md)
