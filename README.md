# Headrace

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Release v0.6.0](https://img.shields.io/badge/Release-v0.6.0-38bdf8.svg)](https://github.com/Daniel-Kim-Grata/headrace/releases)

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
5. **Workload-Matched Execution Sandboxes (Tiers 0–5) & Human-Grade QA**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox in v0.5) to Tier 1 rootless OCI containers (with opt-in zero-credential Unix-socket broker mounting via `runContainerWithBroker`), Tier 2 MicroVMs (gVisor/Tart/Firecracker), Playwright Browser QA with SHA-256 **QA Evidence Packs**, Mobile Maestro iOS/Android runs, and FFmpeg creative sensory checks.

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

- Open **`http://127.0.0.1:7842`** for the interactive Reservoir Dashboard (with Spillover-Rescue Savings KPIs, Routing Simulator, Auto-Composer DAG Visualizer, and interactive **Hive Blackboard & Consolidated Memory** panel).
- Point any **OpenAI-compatible** client/SDK at **`http://127.0.0.1:7842/v1`** (`POST /v1/chat/completions` with `stream: true|false`, `GET /v1/models`).
- Point **Anthropic Messages API** clients at **`http://127.0.0.1:7842`** (`POST /v1/messages` with `stream: true|false`) — both protocols share spillover routing, pre-commit `429`/`401`/`529` failover, pacing, ZDR gates, Spillover Savings Ledger recording, and `X-Headrace-*` provenance headers.
- Connect any **MCP** client (Claude Code, Codex, Cursor) to **`http://127.0.0.1:7842/mcp`** (see [examples/mcp-client-config.json](examples/mcp-client-config.json)) to invoke all 15 tools: `headrace_pool_status`, `headrace_routing_trajectories`, `headrace_route_task`, `headrace_compose_goal`, `headrace_session_radar`, `headrace_spillover_savings`, `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, `headrace_memory_consolidate`, `headrace_hive_claim`, `headrace_hive_release`, `headrace_hive_signal`, and `headrace_hive_poll`.
- Query, coordinate, or stream live zero-token updates via **`/v1/hive/blackboard`**, **`/v1/hive/memory/query`**, **`/v1/hive/leases/*`**, **`/v1/hive/signals`**, **`/v1/hive/events` (SSE)**, **`/api/auth/health`**, and **`/api/routing/trajectories`**.
- Or run the self-contained local walkthrough (`bash examples/hive-demo.sh`) inside an ephemeral `$HEADRACE_HOME`.

### 6. Run Tier 0–5 Verification, Hive Blackboard, Handoff Capsules, Resumable DAGs & Session Radar

```bash
# Add a CLI subscription account and inspect its isolated 0700 vault login plan (never touches ~/.codex or ~/.claude)
npm run headrace -- pool add --id my-codex --provider openai --adapter codex_cli --models gpt-5.3-codex
npm run headrace -- auth login my-codex --dry-run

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

## Current Status (v0.6.0 Shipped vs Roadmap)

| Layer | v0.6.0 (Shipped Today) | Roadmap (v0.7+) |
|---|---|---|
| **Trajectory, Reservation & Benchmark Quota Router** | Multi-horizon urgency math + **`QuotaTrajectoryTracker` burn-velocity forecasting**, **synchronous in-flight `QuotaReservationBook`** preventing concurrent burst thundering-herds (`GET /api/routing/reservations`), `$HEADRACE_HOME/models.json` custom catalog/priors, recency & workspace-weighted empirical Bayesian calibration, 4 presets, ZDR/regulated gates, **Spillover-Rescue Savings Ledger** + **independent `auditSpilloverLedger()` verifier** (`headrace savings --audit`, `headrace pool trajectories`, `GET /api/routing/trajectories`) | Multi-week trend charts & exportable CSV/Parquet billing reports |
| **Hybrid RRF Hive Memory & Zero-Waste Coordination** | Generation-cached **Hybrid RRF RAG** (BM25 + char n-gram fuzzy + optional dense vectors + 1-hop graph links + MMR diversity), contradiction detection, `file:line` git staleness, sandbox quarantine, **cooperative scope intent leases**, bounded **delta-only signal bus**, zero-token **`GET /v1/hive/events` SSE**, **ContextCompiler** peer-delta piggybacking with strict adversarial review stripping, Handoff Capsules, and spillover consolidation | Cross-machine encrypted CRDT memory sync |
| **Persistent Auth Reliability & Live CLI Adapters** | Persistent **`$HEADRACE_HOME/state/auth-state.json`** FSM/circuit/outage/trajectory recovery across restarts, half-open circuit escalation with backoff, proactive `>= 70%` TTL refresh + background zero-burn probe self-healing (`headrace auth health`, `POST /api/auth/probe`, `--probe-interval`), real-CLI signed-out classification & CommonMark-safe Gemini JSON parsing, single-flight + cross-process locks, isolated-vault Codex/Claude/Gemini/OpenAI adapters | OS Keychain / SecretService vault envelope encryption |
| **Auto-Composer & Resumable DAG Runner** | Pool inventory, 6 Workflow Packs, topological DAG planning, cross-family adversarial review, `ContextCompiler` + coordination-aware `executeComposedPlan` with workspace/latency empirical telemetry, crash-safe resumable runs (`headrace compose --run`, `headrace runs list/show/approve/resume [--force]`) | Parallel multi-worker stage fan-out across remote nodes |
| **Sandboxes, Headroom Gate & Blind-Control QA** | `@headrace/sandboxes`: SHA-256 QA Evidence Packs, **machine-wide `withHostHeadroomGate()` RAM/swap/disk admission gate & heavy-job serialization lock** (`headrace doctor --json` live headroom), **deterministic `buildBlindEvalPacket()` / `gradeBlindEval()` blind-control QA harness** (`headrace eval blind`), scoped `0600` Unix-socket Auth Broker Proxy (`/v1/chat/completions`, `/v1/hive/*`), opt-in Tier 1 UDS broker mounting (`runContainerWithBroker`), Tiers 0–5 drivers | Warm pre-booted Firecracker snapshot pool daemon & live WebRTC browser takeover console |
| **Gateway, MCP, Radar & CLI** | Hardened loopback OpenAI + Anthropic **SSE streaming** failover gateway, **15-tool MCP JSON-RPC endpoint (`POST /mcp`)**, Hive REST + **SSE (`/v1/hive/events`)**, Session Radar, dark-mode Reservoir Dashboard with burn trajectories, auth probe, contradictions & live leases, full `headrace` CLI | Tailscale home-lab worker mesh & signed remote evidence attestation |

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
