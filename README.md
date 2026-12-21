# Headrace

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Release v0.8.0](https://img.shields.io/badge/Release-v0.8.0-38bdf8.svg)](https://github.com/Daniel-Kim-Grata/headrace/releases)

**Pool every AI subscription and API plan you pay for. Route work by quota burn trajectories, reset-window urgency, and live benchmarks so zero paid capacity expires unused. Coordinate multi-agent swarms via Hybrid RRF Hive Memory, cooperative scope leases, and zero-token SSE delta signals without groupthink or chatter waste.**

> In hydropower engineering, a **headrace** channels water from multiple upstream reservoirs into working turbines at optimal pressure so zero capacity spills over unused.
> **Headrace** does the same for AI engineering capacity.

---

## Why Headrace Exists

Heavy AI builders routinely pay for overlapping plans — Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local models — and hit two opposite walls every week:

1. **Mid-task throttling (`429`) & flaky auth**: Long agent loops slam into rolling 5-hour caps, collide on concurrent OAuth token refreshes, or stall silently overnight on expired sessions.
2. **Spillover waste**: Another subscription resets its weekly quota in 3 days with **100% usage still sitting untouched**.
3. **Single-model blind spots & unsafe local execution**: Most routers just round-robin HTTP requests. They don't know *which* connected model family excels at backend refactors vs visual QA vs security review, and they execute untrusted agent code directly on your laptop next to your SSH keys and OAuth tokens.

Headrace combines five layers into one clean, local-first, open-source platform:

1. **Zero-Spillover, Trajectory-Aware Quota Router**: Models every account's multi-horizon clocks (5-hour burst, 7-day weekly, 30-day billing/credits) **plus observed burn velocity** (`QuotaTrajectoryTracker`). Proactively drains accounts forecasted to waste unused quota at reset (`will_spillover`) while conserving accounts racing toward early lockouts (`will_exhaust_early`), combined with user-overridable `$HEADRACE_HOME/models.json` benchmark priors and recency/workspace-weighted empirical outcomes.
2. **Auto-Composer (Benchmark-Driven Multi-Agent DAGs)**: Inspects *which* subscriptions you actually have connected, maps sub-tasks to live capability benchmarks (recalibrated by your own repo's verified pass/fail + latency outcomes), splits goals into typed DAGs, and **automatically enforces cross-family adversarial review** (e.g., Codex implements -> Claude audits).
3. **Hybrid RRF Hive Memory & Non-Disruptive Cross-Agent Coordination**: Repo-scoped shared working memory with generation-cached **Hybrid Reciprocal Rank Fusion** (code-aware BM25 + per-word character n-gram fuzzy search + optional dense embeddings + 1-hop knowledge graph links + MMR diversity), normative contradiction detection, `git diff` auto-staleness, sandbox quarantine, **cooperative TTL scope intent leases** (`exclusive_write` / `shared_read`), strictly bounded delta-only signals, zero-token **`GET /v1/hive/events` SSE**, token-budgeted DAG context compilation (strictly stripping author rationale and peer chatter on adversarial reviews), 2K-token **Failover Handoff Capsules**, and spillover-powered memory consolidation.
4. **Persistent Single-Writer Auth Broker & 7-State Health FSM**: Isolates every account in its own `0700` vault home, persists runtime FSM states, cooldowns, half-open circuit breakers, outages, and trajectories across restarts (`$HEADRACE_HOME/state/auth-state.json`), serializes proactive pre-expiry (`>= 70%` TTL) OAuth refreshes under cross-process locks, runs zero-burn background telemetry probes, and generates portable **Handoff Checkpoints** for mid-task failover.
5. **Workload-Matched Execution Sandboxes (Tiers 0–5) & Human-Grade QA**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox in v0.8) to Tier 1 rootless OCI containers (with opt-in zero-credential Unix-socket broker mounting via `runContainerWithBroker`), Tier 2 MicroVMs (gVisor/Tart/Firecracker), Playwright Browser QA with Ed25519-signed SHA-256 **QA Evidence Packs**, Mobile Maestro iOS/Android runs, and FFmpeg creative sensory checks.

---

## Architecture at a Glance

```mermaid
flowchart TB
    CLI["CLI / Control Plane UI / OpenAI-Compatible Gateway (:7842)"]
    Core["Headrace Control Plane\nReset-Urgency Router · Auto-Composer · Workflow Packs · Audit Ledger"]
    Auth["Split-Plane Auth Broker\nSingle-Writer Refresh Lock · 7-State FSM · Zero-Burn Telemetry · Isolated Vault"]
    Providers["Connected Reservoir Pool\nCodex / ChatGPT · Claude Code · Gemini · OpenAI-Compat APIs · Local Ollama/MLX"]
    Sandboxes["Workload-Matched Execution Plane (Zero Credentials Inside)\nT0 Worktree · T1 Container · T2 MicroVM · T3 Browser QA · T4 iOS/Android · T5 Creative GPU"]

    CLI --> Core
    Core --> Auth
    Auth --> Providers
    Core --> Sandboxes
    Sandboxes -. "Scoped proxy socket" .-> Auth
```

---

## Quick Start

Requires **Node.js 22+**. Zero third-party runtime dependencies in core packages.

```bash
git clone https://github.com/Daniel-Kim-Grata/headrace.git
cd headrace
npm install
npm run build
npm test
```

### 1. Load a realistic multi-subscription demo pool and inspect spillover urgency

```bash
npm run headrace -- pool demo
npm run headrace -- pool status
```

Example output:

```text
HEADRACE RESERVOIR POOL (5 accounts: 4 healthy, 1 throttled_burst)
──────────────────────────────────────────────────────────────────────────────────────────
ACCOUNT            PROVIDER    PLAN         WEEKLY       RESET     URGENCY  BURST    STATE
codex-pro-2        openai      chatgpt-pro  100% ██████  2d 18h    2.55x!!  100%     healthy
gemini-pro-1       google      ai-pro        92% █████▌  2d 04h    2.97x!!   95%     healthy
claude-max-1       anthropic   claude-max    38% ██▎     5d 12h    0.48x     72%     healthy
codex-pro-1        openai      chatgpt-pro   84% █████   6d 16h    0.88x     14%     throttled_burst
enterprise-zdr-1   openai      api_payg      —         0.00x     100%    healthy
```

### 2. Explain an intelligent routing decision

```bash
npm run headrace -- route "Refactor Stripe webhook idempotency and add Postgres migration" \
  --class backend_implementation \
  --weight heavy
```

Headrace prints the winning `(account, model)`, exact score breakdown (`eval`, `spillover`, `headroom`, `affinity`, `health`, `cost`), runner-ups, and exact disqualification reasons for gated accounts.

### 3. Run Auto-Composer on a multi-step goal

```bash
npm run headrace -- compose "Ship subscription checkout flow with backend CI and human-grade QA" \
  --pack web-human-qa
```

Auto-Composer decomposes the goal into a typed DAG, assigns each node to the optimal connected account/model + sandbox tier (T0–T5), and enforces cross-family adversarial review automatically.

### 4. Probe local execution & QA capabilities

```bash
npm run headrace -- doctor
```

Detects Docker/Colima, KVM/Firecracker, Xcode `simctl` (iOS Simulators), Android `adb`/emulator, Playwright, FFmpeg, Blender, Codex CLI, Claude CLI, and Gemini CLI on your machine.

### 5. Launch the local OpenAI + Anthropic SSE Gateway, MCP Endpoint & Reservoir Dashboard

```bash
npm run headrace -- serve --port 7842
```

- Open **`http://127.0.0.1:7842`** for the interactive Reservoir Dashboard (with in-memory Bearer token unlock when `--require-auth` is enabled, optional separated `X-Headrace-Admin-Token` via `--admin-token-file` / `HEADRACE_ADMIN_TOKEN`, visual **Add / Pause / Enable / Set Quota / Reset Health / Remove** pool controls for local subscription/demo entries, **Live Routed SSE Chat Playground** with `X-Headrace-*` provenance badges, one-click **Connect Local Tools / SDKs / MCP** snippets, persisted **Recent DAG Runs**, Spillover-Rescue Savings KPIs, Ledger Audit Integrity + CSV Export, Daily Spillover Trends, In-Flight Reservations, Live Host Headroom Telemetry, Routing Simulator, Auto-Composer DAG Visualizer, and interactive **Hive Blackboard & Consolidated Memory** panel).
- Point any **OpenAI-compatible** client/SDK at **`http://127.0.0.1:7842/v1`** (`POST /v1/chat/completions` with `stream: true|false`, `role: "developer"`, structured text content arrays, `max_completion_tokens`, and virtual smart-routing model aliases `auto`, `headrace/balanced`, `headrace/drain_first`, `headrace/quality_first`, `headrace/conserve_cost`, or `headrace/<preset>/<taskClass>`; `GET /v1/models`).
- Point **Anthropic Messages API** clients at **`http://127.0.0.1:7842`** (`POST /v1/messages` with `stream: true|false` and virtual aliases) — both protocols share spillover routing, pre-commit `429`/`401`/`529` failover, pacing, ZDR gates, Spillover Savings Ledger recording, and `X-Headrace-*` provenance headers.
- Generate ready-to-paste local configs with **`npm run headrace -- connect`** (`env`, `openai`, `anthropic`, `claude-code`, `codex`, `cursor`, `mcp`), probe gateway health with **`npm run headrace -- ping`**, or send prompts directly from the shell with **`npm run headrace -- ask "<prompt>" --model headrace/drain_first --stream`**.
- Connect any **MCP** client (Claude Code, Codex, Cursor) to **`http://127.0.0.1:7842/mcp`** (see [examples/mcp-client-config.json](examples/mcp-client-config.json)) to invoke all 17 tools: `headrace_pool_status`, `headrace_routing_trajectories`, `headrace_route_task`, `headrace_compose_goal`, `headrace_session_radar`, `headrace_spillover_savings`, `headrace_savings_audit`, `headrace_host_headroom`, `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, `headrace_memory_consolidate`, `headrace_hive_claim`, `headrace_hive_release`, `headrace_hive_signal`, and `headrace_hive_poll`.
- Query, coordinate, or stream live zero-token updates via **`/v1/hive/blackboard`**, **`/v1/hive/memory/query`**, **`/v1/hive/leases/*`**, **`/v1/hive/signals`**, **`/v1/hive/events` (SSE)**, **`/api/auth/health`**, **`/api/routing/trajectories`**, **`/api/routing/reservations`**, **`/api/host/headroom`**, and **`/api/savings/{audit,series,export}`**.
- Or run the self-contained local walkthrough (`bash examples/hive-demo.sh`) inside an ephemeral `$HEADRACE_HOME`.

### 6. Run Tier 0–5 Verification, Hive Blackboard, Handoff Capsules, Resumable DAGs & Session Radar

```bash
# Add a CLI subscription account, update its weekly reset quota, pause/resume, or inspect its isolated 0700 vault login plan
npm run headrace -- pool add --id my-codex --provider openai --adapter codex_cli --models gpt-5.3-codex
npm run headrace -- pool quota my-codex --window weekly --remaining 100 --resets-in 3d
npm run headrace -- auth login my-codex --dry-run

# Dispatch a prompt directly from the terminal (locally or via a running gateway) and print client setup snippets
npm run headrace -- ask "Audit our Stripe webhook handler" --model headrace/drain_first/adversarial_code_review --stream
npm run headrace -- connect claude-code --require-auth
npm run headrace -- ping

# Post to the repo Hive Blackboard, query via BM25, compile a Failover Handoff Capsule, and consolidate via expiring spillover
npm run headrace -- hive post --kind interface_contract --title "Webhook Idempotency" --summary "Deduplicate on event.id before side effects" --files src/webhooks.ts:42-68 --verified
npm run headrace -- hive query "webhook idempotency"
npm run headrace -- hive handoff --goal "Resume Stripe webhook rollout"
npm run headrace -- hive consolidate --mode auto

# Execute and persist a composed DAG; resume any human approval gate with its SHA-256 digest
npm run headrace -- compose "Ship mobile release" --pack mobile-app-qa --run
npm run headrace -- runs list

# Run a Tier 0-5 verification check and emit a SHA-256 verified QA Evidence Pack
npm run headrace -- verify --tier 0 -- node -e "console.log('verified')"

# Inspect the Spillover-Rescue Savings Ledger and Session Radar
npm run headrace -- savings
npm run headrace -- radar
```

---

## Current Status (v0.8.0 Shipped vs Roadmap)

| Layer | v0.8.0 (Shipped Today) | Roadmap (v0.9+) |
|---|---|---|
| **Trajectory, Reservation & Benchmark Quota Router** | Multi-horizon urgency math + **`QuotaTrajectoryTracker` burn-velocity forecasting**, **synchronous in-flight `QuotaReservationBook`** across gateway, MCP, Hive consolidation, parallel DAGs, CLI `ask`, and UDS broker proxy (`GET /api/routing/reservations`), **full local pool lifecycle CRUD & manual/webhook quota window updates** (`pool add/remove/enable/disable/reset-health/quota`, `POST/PATCH/DELETE /api/pool/accounts`), **virtual routing model aliases** (`auto`, `headrace/<preset>`, `headrace/<taskClass>`, `headrace/<preset>/<taskClass>`), `$HEADRACE_HOME/models.json` custom catalog/priors, recency & workspace-weighted empirical Bayesian calibration, **Spillover-Rescue Savings Ledger** + **independent `auditSpilloverLedger()` verifier**, **multi-bucket `buildSpilloverTimeSeries()` analytics**, and **constant-memory formula-safe RFC-4180 CSV/NDJSON exports** (`headrace savings --audit/--series/--export`, `/api/savings/{audit,series,export}`) | Parquet exports & multi-host aggregated budget federation |
| **Hybrid RRF Hive Memory & Zero-Waste Coordination** | Generation-cached **Hybrid RRF RAG** (BM25 + char n-gram fuzzy + optional dense vectors + 1-hop graph links + MMR diversity), contradiction detection, `file:line` git staleness, sandbox quarantine, **cooperative scope intent leases**, bounded **delta-only signal bus**, zero-token **`GET /v1/hive/events` SSE**, **ContextCompiler** peer-delta piggybacking with strict adversarial review stripping, Handoff Capsules, and reservation-aware spillover consolidation | Cross-machine encrypted CRDT memory sync |
| **Persistent Auth Reliability, Encrypted Secrets & Live CLI Adapters** | Persistent **`$HEADRACE_HOME/state/auth-state.json`** FSM/circuit/outage/trajectory recovery, proactive `>= 70%` TTL refresh + background zero-burn probe self-healing, **AES-256-GCM + HKDF-SHA256 encrypted vault secrets** (`apiKeySecretRef`, `headrace auth set-secret|list-secrets|delete-secret`), **per-install `0600` gateway auth tokens** (`headrace auth init-token`, `headrace serve --require-auth`), isolated-vault Codex/Claude/Gemini/OpenAI adapters | OS Keychain / SecretService master-key wrapping |
| **Auto-Composer & Parallel Resumable DAG Runner** | Pool inventory, 6 Workflow Packs, topological DAG planning (with rolled-over window simulated drain), cross-family adversarial review, **parallel multi-stage wave execution (`maxParallelStages` / `--parallel <n>`)** with shared `QuotaReservationBook`, `ContextCompiler` + coordination-aware `executeComposedPlan`, crash-safe resumable runs (`headrace compose --run`, `headrace runs list/show/approve/resume [--force]`) | Remote multi-node worker fan-out |
| **Sandboxes, Signed Evidence, Headroom Gate & Blind-Control QA** | `@headrace/sandboxes`: **Ed25519 cryptographically signed QA Evidence Packs** (`headrace evidence keygen|verify --require-signed`), **machine-wide `withHostHeadroomGate()` RAM/swap/disk admission gate & heavy-job serialization lock** (`headrace doctor --json`, `GET /api/host/headroom`, MCP `headrace_host_headroom`), **deterministic `buildBlindEvalPacket()` / `gradeBlindEval()` blind-control QA harness** (`headrace eval blind`), scoped `0600` Unix-socket Auth Broker Proxy with shared quota reservations, opt-in Tier 1 UDS broker mounting, Tiers 0–5 drivers | Warm pre-booted Firecracker snapshot pool daemon & live WebRTC browser takeover console |
| **Gateway, MCP, Radar & CLI** | Hardened loopback OpenAI + Anthropic **SSE streaming** failover gateway (supporting `developer` role, structured text content arrays, `max_completion_tokens`, virtual routing aliases, and loopback `--require-auth` Dashboard in-memory token unlock), **17-tool MCP JSON-RPC endpoint (`POST /mcp`)**, Hive REST + **SSE (`/v1/hive/events`)**, Session Radar, dark-mode Reservoir Dashboard with visual pool CRUD/quota controls, live SSE Chat Playground, client setup copy snippets, persisted DAG run status, burn trajectories, live reservations, host headroom, ledger integrity, CSV export, daily trends, contradictions & live leases, plus **`headrace ask` / `connect` / `ping`** CLI | Tailscale home-lab worker mesh & remote evidence verification |

---

## Documentation & Design RFCs

Headrace's architecture is fully specified in `docs/`:

- [**Architecture Overview**](docs/ARCHITECTURE.md) — Control plane, split-plane Auth Broker, Hive Memory plane, zero-credential sandbox boundaries, and state layout.
- [**Hive Blackboard, Context Compiler & Memory Consolidation**](docs/HIVE_MEMORY.md) — Repo-scoped shared working memory, `file:line` git-diff auto-staleness, sandbox quarantine, Okapi BM25 ranking, cross-family adversarial isolation, Failover Handoff Capsules, and spillover-draining memory consolidation.
- [**Routing Math & Zero-Spillover Optimization**](docs/ROUTING_MATH.md) — Multi-horizon drain urgency math, composite scoring, prompt-cache stickiness, and empirical recalibration.
- [**Auth Reliability & Uptime Engineering**](docs/AUTH_RELIABILITY.md) — Single-writer refresh locks, 7-state FSM, typed error taxonomy, provider-wide incident dampening, and mid-task Handoff Checkpoints.
- [**Execution Sandboxes, VMs & Human-Grade QA**](docs/EXECUTION_SANDBOXES.md) — Deep guide to Tiers 0–5 (Worktree, Container, MicroVM, Headed Browser VM, Warm iOS/Android Device Pools, Creative GPU Workers) and QA Evidence Packs.
- [**Auto-Composer & Benchmark Orchestration**](docs/AUTO_COMPOSER.md) — Connected-plan discovery, capability matrices, cross-family adversarial review, and dynamic mid-DAG replanning.
- [**Workflow Packs & Application Layers**](docs/WORKFLOW_PACKS.md) — Blueprints for Backend CI/CD, Web Human-Grade QA, Mobile App QA, Automated Content/Creative Pipelines, Quant Research Labs, and Ops Preflight.

---

## Security & Responsible Use

Headrace is local-first software for managing accounts and API budgets you legitimately own or are authorized to operate. It uses official CLI/OAuth/API interfaces, enforces per-account concurrency and pacing guards, isolates credentials in `0700`/`0600` vault storage outside sandboxes, and blocks regulated/zero-retention workloads from consumer training plans. See [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE) (see [NOTICE](NOTICE)).
