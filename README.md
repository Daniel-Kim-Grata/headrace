# Headrace

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Release v0.4.1](https://img.shields.io/badge/Release-v0.4.1-38bdf8.svg)](https://github.com/Daniel-Kim-Grata/headrace/releases)

**Pool every AI subscription and API plan you pay for. Route work by quota-reset urgency and live benchmarks so zero paid capacity expires unused. Share repo-scoped Hive memory across agents without groupthink. Execute multi-agent workflows inside workload-matched QA and runtime sandboxes.**

> In hydropower engineering, a **headrace** channels water from multiple upstream reservoirs into working turbines at optimal pressure so zero capacity spills over unused.
> **Headrace** does the same for AI engineering capacity.

---

## Why Headrace Exists

Heavy AI builders routinely pay for overlapping plans — Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local models — and hit two opposite walls every week:

1. **Mid-task throttling (`429`) & flaky auth**: Long agent loops slam into rolling 5-hour caps, collide on concurrent OAuth token refreshes, or stall silently overnight on expired sessions.
2. **Spillover waste**: Another subscription resets its weekly quota in 3 days with **100% usage still sitting untouched**.
3. **Single-model blind spots & unsafe local execution**: Most routers just round-robin HTTP requests. They don't know *which* connected model family excels at backend refactors vs visual QA vs security review, and they execute untrusted agent code directly on your laptop next to your SSH keys and OAuth tokens.

Headrace combines five layers into one clean, local-first, open-source platform:

1. **Zero-Spillover, Reset-Aware Quota Router**: Models every account's multi-horizon clocks (5-hour burst, 7-day weekly, 30-day billing/credits). If `codex-pro-2` has 100% weekly quota remaining and resets in 3 days (`2.33x` drain urgency), Headrace actively prioritizes draining it before expiry — while conserving accounts that are burning ahead of pace.
2. **Auto-Composer (Benchmark-Driven Multi-Agent DAGs)**: Inspects *which* subscriptions you actually have connected, maps sub-tasks to live capability benchmarks (recalibrated by your own repo's verified pass/fail outcomes), splits goals into typed DAGs, and **automatically enforces cross-family adversarial review** (e.g., Codex implements -> Claude audits).
3. **Hive Blackboard, Context Compiler, Handoff Capsules & Spillover Memory Consolidation**: Repo-scoped shared working memory (`fact`, `decision`, `interface_contract`, `failed_attempt`, `open_question`, `artifact_ref`, `handoff_note`) with `file:line` anchors, `git diff` auto-staleness detection, sandbox write quarantine, code-aware BM25 retrieval, token-budgeted DAG context compilation (with strict **adversarial isolation** withholding author rationale from cross-family reviewers), 2K-token **Failover Handoff Capsules**, and background memory distillation powered by expiring spillover subscription surplus.
4. **Single-Writer Auth Broker & 7-State Health FSM**: Isolates every account in its own `0700` vault home, serializes OAuth refreshes to eliminate refresh storms, reads quota with **zero-token telemetry**, dampens provider-wide `529` outages, and generates portable **Handoff Checkpoints** for mid-task failover without burning logical retry attempts.
5. **Workload-Matched Execution Sandboxes (Tiers 0–5) & Human-Grade QA**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox in v0.4) to Tier 1 rootless OCI containers, Tier 2 MicroVMs (gVisor/Tart/Firecracker), Playwright Browser QA with SHA-256 **QA Evidence Packs**, Mobile Maestro iOS/Android runs, and FFmpeg creative sensory checks.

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
- Connect any **MCP** client (Claude Code, Codex, Cursor) to **`http://127.0.0.1:7842/mcp`** (see [examples/mcp-client-config.json](examples/mcp-client-config.json)) to invoke all 10 tools: `headrace_pool_status`, `headrace_route_task`, `headrace_compose_goal`, `headrace_session_radar`, `headrace_spillover_savings`, `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, and `headrace_memory_consolidate`.
- Query or post to the **Hive Blackboard & Memory REST API** at **`/v1/hive/blackboard`**, **`/v1/hive/memory/query`**, **`/v1/hive/handoff`**, and **`/v1/hive/consolidate`**.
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

## Current Status (v0.4.1 Shipped vs Roadmap)

| Layer | v0.4.1 (Shipped Today) | Roadmap (v0.5+) |
|---|---|---|
| **Spillover & Reset-Urgency Router** | Multi-horizon math, 4 presets, sticky cache affinity, ZDR/regulated gates, online Bayesian recalibration, **Spillover-Rescue Savings Ledger** (`headrace savings` & `GET /api/savings`) | Multi-week trend charts & exportable CSV/Parquet billing reports |
| **Hive Blackboard, Context Compiler & Consolidation** | Repo-scoped **Hive Blackboard & Consolidated Memory** (`HiveMemoryStore`), `file:line` git-diff staleness invalidation, sandbox write quarantine (`promote`/`reject`), code-aware Okapi BM25 + file-overlap search, **ContextCompiler** with strict cross-family adversarial isolation, **Failover Handoff Capsules**, and **Spillover-Draining Memory Consolidation** (`headrace hive ...`, `/v1/hive/*`, 5 MCP tools) | Cross-machine encrypted CRDT memory sync |
| **Auth Reliability & Live CLI Adapters** | 7-state FSM, single-flight + cross-process vault locks, active `RequestPacer`, typed error classifier, outage dampening, Handoff Checkpoints, isolated-vault `CodexCliAdapter` (tool-less + zero-burn `app-server` probe), `ClaudeCliAdapter`, `GeminiCliAdapter`, `OpenAICompatibleAdapter` (with live SSE streaming), **interactive `headrace auth login`** | OS Keychain / SecretService vault envelope encryption |
| **Auto-Composer & Resumable DAG Runner** | Pool inventory, 6 Workflow Packs, topological DAG planning, cross-family adversarial review, `ContextCompiler`-powered `executeComposedPlan` + **`approveAndResumeDagRun`** / **`resumeDagRun`** persisted runs that resume after a crash, kill or Ctrl-C (`headrace compose --run`, `headrace runs list/show/approve/resume [--force]`, `GET /api/runs`) | Parallel multi-worker stage fan-out across remote nodes |
| **Sandboxes & Human-Grade QA** | `@headrace/sandboxes`: SHA-256 QA Evidence Packs, **scoped `0600` Unix-socket Auth Broker Proxy** (`startSandboxBrokerProxy`, supporting `/v1/chat/completions`, `/v1/hive/query`, and quarantined `/v1/hive/post`), Tier 0 worktree, Tier 1 rootless OCI container, **Tier 2 MicroVM (`gvisor`/`tart`/`firecracker`)**, **Tier 3 Playwright QA**, **Tier 4 Mobile Maestro QA**, **Tier 5 FFmpeg Creative Sensory QA** (`headrace verify --tier 0..5`) | Warm pre-booted Firecracker snapshot pool daemon & live WebRTC browser takeover console |
| **Gateway, MCP, Radar & CLI** | Hardened loopback OpenAI + Anthropic **SSE streaming** failover gateway, **10-tool MCP JSON-RPC endpoint (`POST /mcp`)**, **Hive REST API (`/v1/hive/*`)**, Cross-Tool Session Radar (`headrace radar` & `/api/radar`), dark-mode Reservoir Dashboard with Hive + savings KPIs, full `headrace` CLI | Tailscale home-lab worker mesh & signed remote evidence attestation |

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
