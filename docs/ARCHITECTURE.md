# Headrace Architecture

> **In hydropower engineering**, a *headrace* channels water from multiple upstream reservoirs into working turbines at optimal head pressure so zero capacity spills over unused.
> **In AI engineering**, Headrace pools your AI subscriptions, CLI plans, and API budgets, routes work by live benchmarks and quota-reset urgency so zero capacity expires unused, shares repo-scoped Hive memory across agents, and executes multi-agent tasks inside workload-matched isolated sandboxes.

---

## 1. Design Thesis

Most teams and heavy builders already pay for several overlapping AI plans — Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local models — yet suffer three coupled failures simultaneously:

1. **Mid-task throttling (`429`)** when one active agent loop burns through a rolling 5-hour window or silently loses OAuth session health.
2. **Spillover waste** when another subscription resets its weekly or monthly allocation with 60–100% quota unused.
3. **Context amnesia & siloed runs** when separate Claude Code, Codex, Gemini, and sub-agent runs repeat codebase scans, retry failed fixes, or lose working state on failover.

Headrace unifies **four tightly integrated planes** in one local-first platform:

```mermaid
flowchart TB
    subgraph Clients["Clients & Entry Points"]
        CLI["headrace CLI"]
        UI["Control Plane & Hive Web Dashboard (/)"]
        Tools["OpenAI (/v1/chat/completions, /v1/responses) & Anthropic (/v1/messages)\nSSE Streaming Clients & SDKs"]
        MCP["MCP JSON-RPC 2.0 Clients (POST /mcp)\n10 Tools: Routing, Compose, Radar, Savings & Hive"]
    end

    subgraph ControlPlane["1. Control Plane & Hive Memory (Host-Owned, Single-Writer)"]
        Router["Reset-Urgency + Eval Router\n(Spillover Math + Benchmarks + Cache Affinity + ZDR Gates)"]
        Composer["Auto-Composer & Resumable DAG Engine\n(Goal -> Typed DAG + Cross-Family Adversarial Review)"]
        Hive["Hive Blackboard, Context Compiler & Consolidator\n(Okapi BM25 · git Staleness · Quarantine · Handoff Capsules)"]
        Store["Durable Local State & Spillover Savings Ledger\n(0700/0600 Atomic JSON + NDJSON + Cross-Process Locks)"]
        Radar["Cross-Tool Session Radar\n(Stalled Claude/Codex Detection + Handoff Recovery)"]
    end

    subgraph AuthPlane["2. Split-Plane Auth & Telemetry Broker"]
        Broker["Auth Broker FSM\n(Cross-Process Vault Locks + 7-State FSM + RequestPacer)"]
        Vault["Isolated Vault ($HEADRACE_HOME/vault, 0700)\nPer-Account CODEX_HOME / CLAUDE_CONFIG_DIR / GEMINI_CLI_HOME"]
        Adapters["Provider Adapters\nCodex | Claude | Gemini | OpenAI-Compat SSE | Mock"]
    end

    subgraph ExecPlane["3. Execution & Human-Grade QA Plane"]
        T0["Tier 0: Scrubbed Worktree Check"]
        T1["Tier 1: Rootless OCI Container (--network=none, UID 65534)"]
        T2["Tier 2: Ephemeral MicroVM (gVisor / Tart / Firecracker)"]
        T3["Tier 3: Playwright Browser QA + Nested Traces/Screenshots"]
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

1. **Zero-Credential Sandbox Boundary**: Execution environments (Tier 1 containers, Tier 2 MicroVMs, QA harnesses) **never** hold raw subscription OAuth tokens, `~/.codex/auth.json`, `~/.claude` credentials, SSH keys, or production deploy secrets. `startSandboxBrokerProxy()` exposes a scoped `0600` Unix domain socket with a random per-sandbox Bearer token, fixed trust-tier/ZDR ceiling, and hard request budgets.
2. **Zero-Burn Quota Telemetry**: Quota headroom is read directly from provider rate-limit RPCs (`codex app-server`), CLI auth status (`claude auth status --json`), and HTTP `x-ratelimit-*` headers. Headrace never wastes tokens on synthetic keep-alive prompts.
3. **Explainable, Deterministic Routing**: Every routing choice emits a structured `RoutingDecision` receipt recording each candidate's spillover urgency, benchmark score, burst headroom, cache affinity, health factor, marginal cost, and exact disqualification reasons for gated accounts.
4. **Cross-Family Adversarial Isolation**: When 2+ distinct model families are connected (e.g., Anthropic + OpenAI or Google), Auto-Composer automatically routes independent review stages (`crossFamilyReviewOf`) to a *different* model family than the implementer, and the **Context Compiler** withholds author rationale, unverified claims, and author-family blackboard notes so shared memory never induces groupthink.
5. **Quarantined Sandbox Memory & Trust-Tier Lattice**: All `origin: "sandbox"` writes to the Hive Blackboard are unconditionally quarantined until explicitly promoted, `regulated` / ZDR-tainted data never leaks to non-ZDR accounts or lower trust tiers, and referenced repo files are checked against `git diff` for automatic staleness warnings.
6. **Crash-Safe Resumable Execution**: Persisted DAG runs hold cross-process run locks (`ownerPid` + `ownerSinceMs`), resume safely after crashes or Ctrl-C (`headrace runs resume`), and enforce exact SHA-256 dependency digests on human approval gates (`headrace runs approve`).

---

## 3. Package Layout

| Package | Responsibility | Runtime Dependencies |
|---|---|---|
| `@headrace/core` | Types, `HEADRACE_VERSION`, Reset-Urgency Router, Spillover Savings Ledger, Auth Reliability FSM, Vault Locks, Request Pacer, Session Radar, Auto-Composer DAG Engine, Sandbox Tier Planner, Workflow Packs, `HeadraceStore`, `HiveMemoryStore`, `ContextCompiler`, `HandoffCapsule`, `consolidateHiveMemory` | Zero (Node 22 stdlib only) |
| `@headrace/adapters` | Isolated-vault `CodexCliAdapter`, `ClaudeCliAdapter`, `GeminiCliAdapter`, `OpenAICompatibleAdapter` (with SSE streaming), `MockProviderAdapter`, vault login plans, and quota parsers | `@headrace/core` |
| `@headrace/sandboxes` | Tier 0–5 sandbox execution drivers, `startSandboxBrokerProxy()` (`0600` Unix socket with `/v1/chat/completions` + trust-clamped `/v1/hive/query` + quarantined `/v1/hive/post`), SHA-256 QA Evidence Packs, and persistent resumable `executeComposedPlan()` DAG runner | `@headrace/core`, `@headrace/adapters` |
| `@headrace/gateway` | Loopback-hardened OpenAI + Anthropic SSE streaming proxy, 17-tool MCP JSON-RPC endpoint (`POST /mcp`), Hive REST API (`/v1/hive/*`), Control Plane REST API (`/api/*`), and interactive dark-mode Reservoir & Hive Dashboard (`/`) | `@headrace/core`, `@headrace/adapters` |
| `@headrace/cli` | `headrace` CLI (`pool`, `auth`, `route`, `compose`, `runs`, `hive`, `verify`, `savings`, `radar`, `workflows`, `doctor`, `serve`, `version`) | `@headrace/core`, `@headrace/adapters`, `@headrace/sandboxes`, `@headrace/gateway` |

---

## 4. State Layout (`$HEADRACE_HOME`, default `~/.headrace`)

```text
~/.headrace/                          (0700)
├── pool.json                         # Account registry (0600; no raw API keys inline)
├── eval-overrides.json               # Local empirical pass/fail model calibrations (0600)
├── run/                              (0700)
│   └── broker-<id>.sock              # Ephemeral 0600 Unix-socket Auth Broker proxies
├── vault/                            (0700)
│   ├── accounts/<id>/                (0700) Isolated CODEX_HOME / CLAUDE_CONFIG_DIR / GEMINI_CLI_HOME
│   └── locks/<name>.lock             # Cross-process O_CREAT|O_EXCL vault, run, and hive locks
├── state/                            (0700)
│   ├── audit.ndjson                  # Append-only routing & failover receipts (0600)
│   ├── spillover-ledger.ndjson       # Whole-history Spillover-Rescue Savings Ledger (0600)
│   ├── runs/<runId>.json             # Crash-safe persisted DAG runs & approval digests (0600)
│   └── hive/<workspaceId>.json       # Repo-scoped Hive Blackboard & Consolidated Memory (0600)
└── artifacts/                        (0700)
    └── <runId>/                      # SHA-256 QA Evidence Packs (manifest.json, console.ndjson, traces, reports)
```

---

## 5. Related Specifications

- [Hive Blackboard, Context Compiler & Memory Consolidation](./HIVE_MEMORY.md)
- [Routing Math & Zero-Spillover Optimization](./ROUTING_MATH.md)
- [Auth Reliability & Uptime Engineering](./AUTH_RELIABILITY.md)
- [Execution Sandboxes, VMs & Human-Grade QA](./EXECUTION_SANDBOXES.md)
- [Auto-Composer & Benchmark-Driven Orchestration](./AUTO_COMPOSER.md)
- [Workflow Packs & Application Layers](./WORKFLOW_PACKS.md)
