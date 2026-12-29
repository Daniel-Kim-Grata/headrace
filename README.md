# Headrace

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Release v1.0.0](https://img.shields.io/badge/Release-v1.0.0-38bdf8.svg)](https://github.com/Daniel-Kim-Grata/headrace/releases)

**Headrace picks an account and model for each coding task.** It weighs model performance, remaining quota and reset times. If your first choice is unavailable, it can reroute the work to another account.

## Try it offline

Use Node.js 24 or 26 for the source checkout. The demo runs in memory on five synthetic accounts and leaves your configuration alone. No API keys or subscriptions are needed.

```bash
git clone https://github.com/Daniel-Kim-Grata/headrace.git
cd headrace
npm ci
npm run build
npm run headrace -- demo
```

```text
Offline demo · backend_implementation · 5 synthetic accounts
First choice: codex-pro-2 / gpt-5.3-codex
  100% weekly quota resets in 2d 18h (2.55x drain urgency), eval(backend_implementation)=0.95
Retry without codex-pro-2: gemini-pro-1 / gemini-2.5-pro
  92% weekly quota resets in 2d 3h (3.00x drain urgency), eval(backend_implementation)=0.88
No provider requests or changes to saved accounts. Use --json for full rankings.
```

The second pass excludes the first account and ranks the remaining options for the same task. Try `npm run headrace -- demo --class multimodal_creative_review` to see how the choice changes for a different task. Use `npm run --silent headrace -- demo --json` to pipe the pool summary and both decisions to another program.

---

## v1.0.0 Highlights & Daily Driver Workflow

v1.0.0 turns Headrace into a complete local-first daily driver across all your subscriptions, local models, and coding harnesses (see the [**Daily Driver Operator Handbook**](docs/DAILY_DRIVER.md) for the full setup guide):

- **Live 6-Panel Terminal Monitor (`headrace watch` / `headrace top`)**: Real-time ANSI monitor tracking dual-pool quotas, multi-account Claude `planGroup` buckets, Ollama VRAM, quota runway advisories, 6-class Best Model routing matrix, daemon/auto-sync/host infra health, and recent routing/swarm events (`r` refresh, `q` quit, `--once`, `--json`, `--gateway`).
- **Zero-Secret-Leak Stdio MCP Bridge (`headrace mcp`, 22 Tools)**: Drop `{"command": "headrace", "args": ["mcp"]}` into Antigravity, Claude Code, Codex CLI, Cursor, or Gemini CLI with **zero tokens in config files**. Auto-discovers loopback `0600` vault tokens, retries once on `401` token rotation, fails closed on `401`/`403`, falls back cleanly to in-process direct mode when offline, keeps admin authority separated (`--allow-live-swarms` opt-in), and exposes all **22 MCP tools** including **`headrace_usage`**.
- **Quota Runway Forecasting & Background Auto-Sync**: Classifies every account and dual-pool bucket into `surplus_expiring`, `on_pace`, `burning_fast`, or `exhausted` with exhaustion ETAs and shift target recommendations across `headrace usage`, `headrace watch`, Cockpit UI, `/api/usage`, and `headrace_usage`. Background auto-sync (`HEADRACE_AUTOSYNC_INTERVAL_MS`, default 5 min / `--autosync-interval`) keeps local subscriptions synced automatically inside `headrace serve` and the macOS LaunchAgent daemon.
- **Multi-Subscription `planGroup` & Antigravity Dual-Pool Failover**: Scopes plan limits to `(planGroup ?? provider, poolId)` using salted SHA-256 `planGroup` hashes for independent Claude Max subscriptions (`anthropic:sub-<12hex>`, zero PII) and independent `gemini` + `3p` pools on Antigravity, plus Codex ProMax, Gemini CLI, and Ollama local fallback.
- **Cockpit Shortcuts & `headrace open`**: Launch the Cockpit in one command (`headrace open`), track live Auto-Sync & active `agswitch`/Claude profiles in the toolbar, and navigate with keyboard shortcuts (`K`/`Cmd+K` Quick-Action Drawer for Ask/Route/Swarm, `R` Refresh, `S` Sync Local Now, `1`–`5` section jump, `?` help, `Esc` close).

### CLI Quick Reference

| Command | Purpose |
|---|---|
| `headrace daemon install --require-auth` | Install & start the macOS LaunchAgent (`com.headrace.gateway`, Interactive/Aqua QoS) with separate `0600` auth & admin token files and 5-min auto-sync (`status`, `start`, `stop`, `restart`, `logs`, `uninstall`). |
| `headrace watch` / `headrace top` | Live 6-panel terminal monitor (`--interval`, `--once`, `--gateway`, `--preset`, `--hours`, `--json`). |
| `headrace mcp` | Zero-secret-leak NDJSON stdio MCP server/bridge for all 22 tools (`--mode auto\|gateway\|direct`, `--standalone`, `--allow-live-swarms`). |
| `headrace open` | Open the local Cockpit Dashboard in your browser (`--gateway`, `--print-only`, `--json`). |
| `headrace usage` | Live ASCII quota bars, runway pace badges & shift recommendations, token/USD burn, spillover savings, and active sessions (`--provider`, `--hours`, `--json`). |
| `headrace discover` / `headrace sync-local --apply` | Zero-PII discovery and sync of Antigravity dual-pool, multi-account Claude Max, Codex, Gemini CLI, and Ollama VRAM models. |
| `headrace swarm run "<goal>"` | Launch, stream, inspect (`list`/`show`), or `cancel` multi-model `fanout`, `dag`, or `pipeline` swarms (`--cross-family`, `--parallel`, `--dry-run`, `--gateway`). |
| `headrace infra` | Cross-harness health matrix: AI CLIs, `agswitch`, `work-radar`, `agent-sync`, LaunchAgent, and host RAM/APFS disk/swap headroom. |
| `headrace connect [target]` | Print secret-free setup snippets (`mcp-stdio`, `mcp`, `claude-code`, `codex`, `cursor`, `openai`, `anthropic`, `env`). |
| `headrace ask` / `route` / `compose` / `hive` / `serve` | Direct routed prompt dispatch, route explanation, Auto-Composer DAGs, Hive Blackboard/memory/leases, and foreground gateway server. |

---

## Why Headrace Exists

Heavy AI builders routinely pay for overlapping plans — Antigravity (dual-pool Gemini + Claude/GPT), Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local Ollama models — and hit two opposite walls every week:

1. **Mid-task throttling (`429`) & flaky auth**: Long agent loops slam into rolling 5-hour caps, collide on concurrent OAuth token refreshes, or stall silently overnight on expired sessions.
2. **Spillover waste**: Another subscription resets its weekly quota in 3 days with **100% usage still sitting untouched**.
3. **Single-model blind spots & unsafe local execution**: Most routers just round-robin HTTP requests. They don't know *which* connected model family excels at backend refactors vs visual QA vs security review, and they execute untrusted agent code directly on your laptop next to your SSH keys and OAuth tokens.

Headrace combines six layers into one clean, local-first, open-source platform:

1. **Zero-Spillover, Dual-Pool, Multi-Subscription & Runway-Aware Quota Router**: Models every account's multi-horizon clocks (5-hour burst, 7-day weekly, 30-day billing/credits), **independent per-pool quota buckets** (Antigravity's separate `gemini` and `3p` Claude/GPT pools), **salted SHA-256 `planGroup` isolation** (independent multi-account Claude Max failover with `(planGroup ?? provider, poolId)` plan-limit scoping), **observed burn velocity** (`QuotaTrajectoryTracker`), and **quota runway forecasts** (`surplus_expiring`, `on_pace`, `burning_fast`, `exhausted` with shift targets). Proactively drains expiring surplus while conserving accounts racing toward early lockouts, combined with user-overridable `$HEADRACE_HOME/models.json` benchmark priors and recency/workspace-weighted empirical outcomes.
2. **Live Local Telemetry, Background Auto-Sync, Ollama Discovery & Cross-Harness Infra Health**: Zero-PII local extractors (`headrace discover`, `headrace sync-local`, `headrace usage`, `headrace watch`/`top`, `headrace infra`) read live Antigravity dual-pool quotas (`agy usage --json`), multi-profile Claude Max usage & 429 `quotaLimits`, bounded Codex rollouts & `app-server --stdio` RPC, Gemini CLI sessions, and local **Ollama** `/api/tags` + `/api/ps` VRAM status—kept fresh automatically via background auto-sync (`HEADRACE_AUTOSYNC_INTERVAL_MS`, default 5 min)—plus cross-harness health across AI CLIs, `agswitch`, `work-radar`, `agent-sync`, macOS LaunchAgent daemon, and host APFS disk/RAM/swap headroom.
3. **Auto-Composer & Multi-Model Swarm Engine**: Inspects *which* subscriptions you actually have connected, maps sub-tasks to live capability benchmarks (recalibrated by your own repo's verified pass/fail + latency outcomes), and executes typed **Auto-Composer DAGs** or **Multi-Model Swarms** (`fanout` parallel workers + synthesizer/judge, `dag`, and `pipeline` role chains) with cross-family adversarial review (e.g., Codex/Gemini implements -> Claude audits), mid-swarm dual-pool `3p -> gemini` failover, cooperative scope leases, and real-time SSE streaming (`headrace swarm run`, `/api/swarms/*`).
4. **Hybrid RRF Hive Memory & Non-Disruptive Cross-Agent Coordination**: Repo-scoped shared working memory with generation-cached **Hybrid Reciprocal Rank Fusion** (code-aware BM25 + per-word character n-gram fuzzy search + optional dense embeddings + 1-hop knowledge graph links + MMR diversity), normative contradiction detection, `git diff` auto-staleness, sandbox quarantine, **cooperative TTL scope intent leases** (`exclusive_write` / `shared_read`), strictly bounded delta-only signals, zero-token **`GET /v1/hive/events` SSE**, token-budgeted DAG context compilation (strictly stripping author rationale and peer chatter on adversarial reviews), 2K-token **Failover Handoff Capsules**, and spillover-powered memory consolidation.
5. **Persistent Single-Writer Auth Broker & 7-State Health FSM**: Isolates every account in its own `0700` vault home (or validated host profile `configDir` / `useHostHome`), persists runtime FSM states, cooldowns, half-open circuit breakers, outages, and pool-scoped trajectories across restarts (`$HEADRACE_HOME/state/auth-state.json`), leaves OAuth refreshes to each official CLI, runs zero-burn background telemetry probes, and generates portable **Handoff Checkpoints** for mid-task failover.
6. **Workload-Matched Execution Sandboxes (Tiers 0–5), Human-Grade QA & macOS Daemon**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox in v1.0) to Tier 1 rootless OCI containers (with opt-in zero-credential Unix-socket broker mounting via `runContainerWithBroker`), Tier 2 MicroVMs (gVisor/Tart/Firecracker), Playwright Browser QA with Ed25519-signed SHA-256 **QA Evidence Packs**, Mobile Maestro iOS/Android runs, and FFmpeg creative sensory checks—all backed by an optional one-command macOS LaunchAgent (`headrace daemon install`) with `0600` file-based auth & admin tokens.

---

## Architecture at a Glance

```mermaid
flowchart TB
    CLI["CLI (watch/top, open) / Unified Cockpit UI / OpenAI + Anthropic SSE Gateway (:7842) / 22-Tool MCP (Stdio + HTTP)"]
    Core["Headrace Control Plane\nDual-Pool Router · Live Local Telemetry · Auto-Composer · Swarm Orchestrator · Hive Memory"]
    Auth["Split-Plane Auth Broker & Daemon\nIsolated Vaults / Host Profiles · 7-State FSM · Zero-Burn Telemetry · macOS LaunchAgent"]
    Providers["Connected Reservoir Pool\nAntigravity (gemini + 3p) · Codex · Claude Code · Gemini · Ollama Local · OpenAI-Compat APIs"]
    Sandboxes["Workload-Matched Execution Plane (Zero Credentials Inside)\nT0 Worktree · T1 Container · T2 MicroVM · T3 Browser QA · T4 iOS/Android · T5 Creative GPU"]

    CLI --> Core
    Core --> Auth
    Auth --> Providers
    Core --> Sandboxes
    Sandboxes -. "Scoped proxy socket" .-> Auth
```

---

## Explore a saved demo pool

After building the CLI above, use a separate shell and a fresh directory for the rest of this walkthrough. `pool demo` saves synthetic accounts on disk. It refuses to replace a saved pool or reset existing account state unless you explicitly pass `--force`.

### 1. Load a realistic multi-subscription demo pool and inspect spillover urgency

```bash
HEADRACE_HOME=$(mktemp -d) || exit 1
export HEADRACE_HOME
npm run headrace -- pool demo
npm run headrace -- pool status
```

The first table shows the remaining quota and reset time for each account.

```text
HEADRACE RESERVOIR POOL (5 accounts: 4 healthy, 0 throttled, 0 auth_expired)
────────────────────────────────────────────────────────────────────────────────────────────────
ACCOUNT            PROVIDER    WEEKLY          RESETS    URGENCY    BURST    STATE
codex-pro-2        openai      100% ██████     2d 18h    2.55x!!    100%     healthy
claude-max-1       anthropic    38% ██░░░░     5d 12h    0.48x      72%      healthy
gemini-pro-1       google       92% ██████     2d 3h     3.00x!!    95%      healthy
codex-pro-1        openai       84% █████░     6d 15h    0.88x      90%      circuit_open
enterprise-zdr-1   openai      api_payg        —         0.00x      100%     healthy
```

### 2. Explain an intelligent routing decision

```bash
npm run headrace -- route "Refactor Stripe webhook idempotency and add Postgres migration" \
  --class backend_implementation \
  --weight heavy
```

Headrace explains the winning account and model, ranks the alternatives and lists excluded accounts. Add `--json` for the full score breakdown.

### 3. Run Auto-Composer on a multi-step goal

```bash
npm run headrace -- compose "Ship subscription checkout flow with backend CI and human-grade QA" \
  --pack web-human-qa
```

Auto-Composer decomposes the goal into a typed DAG, assigns each node to the optimal connected account/model + sandbox tier (T0–T5), and enforces cross-family adversarial review automatically.

### 4. Discover local subscriptions, monitor live quotas & probe host infrastructure

```bash
npm run headrace -- discover               # Inspect Antigravity dual-pool, Claude Max, Codex, Gemini CLI & Ollama (read-only)
npm run headrace -- sync-local --apply     # Sync discovered local accounts & live quotas into pool.json
npm run headrace -- usage                  # Live ASCII quota bars, runway forecasts, reset countdowns, token/USD burn & active sessions
npm run headrace -- watch                  # Interactive 6-panel terminal monitor (alias: headrace top; r refresh, q quit)
npm run headrace -- infra                  # Cross-harness matrix: AI CLIs, agswitch, work-radar, agent-sync, LaunchAgent, RAM/disk/swap
npm run headrace -- doctor                 # Execution & QA probe: Docker/Colima, KVM, Xcode simctl, adb, Playwright, FFmpeg, agy, Ollama & daemon
```

### 5. Launch the Unified Cockpit Dashboard, Gateway, Swarms SSE & 22-Tool MCP (Stdio + HTTP)

```bash
npm run headrace -- serve --port 7842
# Or install as a background macOS LaunchAgent (com.headrace.gateway) with 0600 file-based auth/admin tokens & 5-min auto-sync:
npm run headrace -- daemon install --require-auth
npm run headrace -- daemon status
npm run headrace -- open                   # Launch the Cockpit UI in your default browser
```

- Open **`http://127.0.0.1:7842`** (or run `headrace open`) for the interactive **Unified Model & Subscription Cockpit Dashboard** (strictly DOM-safe zero-`innerHTML`, with in-memory Bearer token unlock when `--require-auth` is enabled and separated `X-Headrace-Admin-Token` via `--admin-token-file` / `HEADRACE_ADMIN_TOKEN`):
  - **Cockpit Toolbar & Keyboard Shortcuts**: Live **Auto-Sync** status pill, active `agswitch`/Claude profile badges, one-click **Sync Local Now** (`S`), **Quick-Action Drawer** (`K` / `Cmd+K`) with **Ask**, **Route**, and **Swarm** tabs, `R` Refresh, `1`–`5` section jump, `?` shortcuts bar, and `Esc` close.
  - **Cross-Harness Infrastructure Health** strip (`agy`, `claude`, `codex`, `gemini`, `ollama`, `agswitch`, `work-radar`, `agent-sync`, LaunchAgent, host RAM/APFS disk/swap headroom).
  - **Live Subscriptions & Dual-Pool Telemetry** cards showing Antigravity's separate `gemini` and `3p` (Claude/GPT) buckets, multi-account Claude Max `planGroup` profiles, Codex, Gemini CLI, and Ollama VRAM models with per-pool runway pace badges and one-click **Sync Local Subscriptions**.
  - **Usage, Cost-Equivalent, Quota Runway & Active Sessions Radar** with runway forecasts (`surplus_expiring`, `on_pace`, `burning_fast`, `exhausted`), shift target recommendations, recent token burn, avoided PAYG spend, and active/stalled CLI/IDE sessions.
  - **Multi-Model Swarm Mission Control** to launch, dry-run, stream via SSE, and cancel `fanout`, `dag`, or `pipeline` swarms across distinct model families with live per-worker cards and synthesizer output.
  - **Reservoir Pool CRUD & Controls** (visual Add/Pause/Enable/Set Quota/Reset Health/Remove for subscription/local/demo accounts), **Live Routed SSE Chat Playground** with `X-Headrace-*` provenance badges, one-click **Connect Local Tools / SDKs / MCP (22 Tools, Stdio & HTTP)** snippets, persisted **Recent DAG Runs**, Spillover-Rescue Savings KPIs, Ledger Audit Integrity + CSV Export, Daily Spillover Trends, In-Flight Reservations, Live Host Headroom Telemetry, Routing Simulator, Auto-Composer DAG Visualizer, and interactive **Hive Blackboard & Consolidated Memory** panel.
- Point any **OpenAI-compatible** client/SDK at **`http://127.0.0.1:7842/v1`** (`POST /v1/chat/completions` and `POST /v1/responses` with `stream: true|false`, `role: "developer"`, structured text/image content arrays, `max_completion_tokens`, and virtual smart-routing model aliases `auto`, `headrace/balanced`, `headrace/drain_first`, `headrace/quality_first`, `headrace/conserve_cost`, or `headrace/<preset>/<taskClass>`; `GET /v1/models`).
- Point **Anthropic Messages API** clients at **`http://127.0.0.1:7842`** (`POST /v1/messages` with `stream: true|false` and virtual aliases) — all protocols share dual-pool spillover routing, pre-commit `429`/`401`/`529` failover, pacing, ZDR gates, Spillover Savings Ledger recording, and `X-Headrace-*` provenance headers.
- Generate ready-to-paste local configs with **`npm run headrace -- connect`** (`mcp-stdio`, `mcp`, `env`, `openai`, `anthropic`, `claude-code`, `codex`, `cursor`), probe gateway health with **`npm run headrace -- ping`**, or send prompts directly from the shell with **`npm run headrace -- ask "<prompt>" --model headrace/drain_first --stream`**.
- Connect any **MCP** client (Antigravity, Claude Code, Codex CLI, Cursor, Gemini CLI) using zero-secret-leak **`headrace mcp`** stdio (recommended) or Streamable HTTP **`http://127.0.0.1:7842/mcp`** (see [examples/mcp-client-config.json](examples/mcp-client-config.json) and [docs/DAILY_DRIVER.md](docs/DAILY_DRIVER.md#4-zero-secret-leak-cross-harness-mcp-setup-headrace-mcp)) to invoke all **22 tools**: `headrace_pool_status`, `headrace_routing_trajectories`, `headrace_route_task`, `headrace_compose_goal`, `headrace_usage`, `headrace_session_radar`, `headrace_spillover_savings`, `headrace_savings_audit`, `headrace_host_headroom`, `headrace_local_telemetry`, `headrace_infra_health`, `headrace_swarm_start`, `headrace_swarm_status`, `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, `headrace_memory_consolidate`, `headrace_hive_claim`, `headrace_hive_release`, `headrace_hive_signal`, and `headrace_hive_poll`.
- Query, orchestrate, or stream live zero-token updates via **`/api/telemetry/local`**, **`/api/telemetry/sync`**, **`/api/usage`**, **`/api/infra`**, **`/api/swarms`** + **`/api/swarms/:id/events` (SSE)** + **`/api/swarms/:id/cancel`**, **`/v1/hive/blackboard`**, **`/v1/hive/memory/query`**, **`/v1/hive/leases/*`**, **`/v1/hive/signals`**, **`/v1/hive/events` (SSE)**, **`/api/auth/health`**, **`/api/routing/trajectories`**, **`/api/routing/reservations`**, **`/api/host/headroom`**, and **`/api/savings/{audit,series,export}`**.
- Or run the self-contained local walkthrough (`bash examples/hive-demo.sh`) inside an ephemeral `$HEADRACE_HOME`.

**Tools work through accounts that use an API key or a local server** (`--adapter openai_compat` or `--adapter ollama`), so a coding agent can run on the gateway. Antigravity, Codex, Claude and Gemini CLI logins only exchange text here, so requests with `tools` or `response_format` skip them. If no connected account can carry the tools, the gateway answers `400` and says why.

**Images** in a message or a tool result go to the same accounts, on a model that can read them. That covers current GPT, Claude and Gemini models, and open models with a name such as `qwen2.5vl` or `llava`. If a model refuses the image, the gateway tries the next one. If none is left, it answers `400` when the image is in your newest message, and replaces older images and those from tools with a note. PDFs are not supported. For a model it doesn't recognize, add an entry to `$HEADRACE_HOME/models.json` (by default `~/.headrace/models.json`):

```json
{
  "models": {
    "my-model": {
      "id": "my-model",
      "displayName": "My model",
      "provider": "local",
      "family": "open_weights",
      "contextWindow": 128000,
      "capabilities": ["tool_use", "structured_output", "vision"],
      "paygBlendedCostPer1M": 0
    }
  }
}
```

To run Claude Code through the gateway:

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:7842 ANTHROPIC_API_KEY=<gateway token, or any text without one> claude
```

To run Codex through it, you need an account with an API key or a local server. Put this in `~/.codex/config.toml`, with the first three lines above any `[section]`:

```toml
model = "gpt-5.4" # a model of one of your connected accounts
model_provider = "headrace"
web_search = "disabled"

[model_providers.headrace]
name = "Headrace"
base_url = "http://127.0.0.1:7842/v1"
wire_api = "responses"
# env_key = "HEADRACE_GATEWAY_TOKEN" # with --require-auth
```

OpenAI's own web search and image generation are left out, because other accounts do not have them. The reasoning effort setting has no effect. Headrace stores no responses, so a request with `previous_response_id` gets `400`. If you resume a session that OpenAI has already compacted, the model does not see the compacted part.

The gateway starts with the accounts you saved and picks up any you add later. With none saved it answers `503` and says so. Pass `--demo` to get synthetic answers instead. With `--require-auth`, the dashboard asks for the token, which is in the file that the command prints.

If an account drops out of rotation, fix it and run `headrace auth login <id>` for a CLI account or `headrace auth reset <id>` for an API key. A running gateway picks up either one, unless the key comes from an environment variable. Then restart it. A restart is also needed after you change an account that is already loaded.

When one subscription reaches its limit, Headrace stops using other subscriptions in the same plan scope until the limit resets: `(planGroup ?? provider, poolId)`. For dual-pool providers like Antigravity, exhausting the `3p` Claude/GPT pool never blocks the `gemini` pool (and vice versa), and independent Claude Max subscriptions with distinct salted SHA-256 `planGroup` fingerprints fail over cleanly while directories sharing one org stay plan-limited together. If the provider names no reset time, Headrace waits 15 minutes, or an hour for a weekly limit, before it tries a subscription in that scope again. Work moves to another provider, another independent plan group, an API key, or a local Ollama model. If you have none of those, requests fail until reset. `HEADRACE_RESPECT_PLAN_LIMITS=false` turns it off. [Check the provider's terms](SECURITY.md#responsible-usage--provider-terms) first.

### 6. Run Multi-Model Swarms, Live Telemetry Sync, LaunchAgent Daemon, Hive Blackboard & Tier 0–5 Verification

```bash
# Discover, sync, monitor live quotas & inspect infra
npm run headrace -- discover
npm run headrace -- sync-local --apply
npm run headrace -- usage --hours 24
npm run headrace -- watch --interval 5
npm run headrace -- open
npm run headrace -- infra

# Register an Antigravity dual-pool CLI account, local Ollama daemon, or isolated-vault CLI account
npm run headrace -- pool add --id agy-primary --provider antigravity --adapter agy_cli --models gemini-4-neon-high,claude-opus-5-5-high
npm run headrace -- pool add --id local-ollama --provider local --adapter ollama --models qwen2.5-coder:32b --billing local_free
npm run headrace -- pool add --id my-codex --provider openai --adapter codex_cli --models gpt-5.3-codex
npm run headrace -- pool quota my-codex --window weekly --remaining 100 --resets-in 3d
npm run headrace -- auth login my-codex --dry-run

# Launch, dry-run, inspect, or cancel multi-model swarms (fanout, dag, or pipeline)
npm run headrace -- swarm run "Audit auth failover & dual-pool routing" --mode fanout --parallel 3 --cross-family --dry-run
npm run headrace -- swarm run "Ship checkout idempotency" --mode pipeline --cross-family
npm run headrace -- swarm list

# Manage the macOS LaunchAgent daemon (com.headrace.gateway) with 0600 auth & admin token files
npm run headrace -- daemon install --require-auth --port 7842
npm run headrace -- daemon status
npm run headrace -- daemon logs --lines 50

# Dispatch a prompt directly from the terminal (locally or via a running gateway) and print client setup snippets
npm run headrace -- ask "Audit our Stripe webhook handler" --model headrace/drain_first/adversarial_code_review --stream
npm run headrace -- connect mcp-stdio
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

# Run a Tier 0-5 verification check and emit a SHA-256 + Ed25519 attested QA Evidence Pack
npm run headrace -- verify --tier 0 -- node -e "console.log('verified')"

# Inspect the Spillover-Rescue Savings Ledger and Session Radar
npm run headrace -- savings
npm run headrace -- radar
```

---

## Current Status (v1.0.0 Shipped vs Roadmap)

| Layer | v1.0.0 (Shipped Today) | Roadmap (v1.1+) |
|---|---|---|
| **Dual-Pool, Multi-Subscription & Runway-Aware Quota Router** | Multi-horizon urgency math + **Antigravity dual-pool (`gemini` + `3p`) per-pool windows**, **multi-account Claude Max salted SHA-256 `planGroup` isolation** (`(planGroup ?? provider, poolId)` plan limits), **`QuotaTrajectoryTracker` burn-velocity forecasting**, **Quota Runway Forecaster** (`surplus_expiring`, `on_pace`, `burning_fast`, `exhausted` + shift target recommendations), **synchronous in-flight `QuotaReservationBook`** (`GET /api/routing/reservations`), **full local pool lifecycle CRUD & manual/webhook quota window updates**, **virtual routing model aliases** (`auto`, `headrace/<preset>`, `headrace/<taskClass>`, `headrace/<preset>/<taskClass>`), `$HEADRACE_HOME/models.json` custom catalog/priors, recency & workspace-weighted empirical Bayesian calibration, **Spillover-Rescue Savings Ledger** + **independent `auditSpilloverLedger()` verifier**, **multi-bucket `buildSpilloverTimeSeries()` analytics**, and **formula-safe RFC-4180 CSV/NDJSON exports** | Parquet exports & multi-host aggregated budget federation |
| **Live Local Telemetry, Background Auto-Sync & Cross-Harness Infra** | Zero-PII local extractors (`collectLocalTelemetry`, `syncLocalTelemetryToPool`, `collectHostInfraHealth`) for **Antigravity dual-pool (`agy usage --json`)**, multi-profile **Claude Max** (salted SHA-256 `planGroup` + realpath-deduped 512 KiB 429 `quotaLimits`), **Codex** (`app-server --stdio` + bounded 256 KiB rollout tailing), **Gemini CLI**, and **Ollama** (`/api/tags` + `/api/ps` VRAM), **automatic background auto-sync** (`HEADRACE_AUTOSYNC_INTERVAL_MS`, default 5 min, `--autosync-interval`), plus cross-harness checks for installed AI CLIs, `agswitch`, `work-radar`, `agent-sync`, macOS LaunchAgent (`Interactive`/Aqua), and APFS disk/RAM/swap headroom (`headrace discover`, `sync-local`, `usage`, `watch`/`top`, `infra`) | Windows/Linux systemd user daemon parity & remote telemetry collectors |
| **Hybrid RRF Hive Memory & Zero-Waste Coordination** | Generation-cached **Hybrid RRF RAG** (BM25 + char n-gram fuzzy + optional dense vectors + 1-hop graph links + MMR diversity), contradiction detection, `file:line` git staleness, sandbox quarantine, **cooperative scope intent leases**, bounded **delta-only signal bus**, zero-token **`GET /v1/hive/events` SSE**, **ContextCompiler** peer-delta piggybacking with strict adversarial review stripping, Handoff Capsules, and reservation-aware spillover consolidation | Cross-machine encrypted CRDT memory sync |
| **Persistent Auth Reliability, Encrypted Secrets & Live Adapters** | Persistent **`$HEADRACE_HOME/state/auth-state.json`** FSM/circuit/outage/pool-scoped trajectory recovery, background zero-burn probes, serialized refresh hook (`refreshAccountFn`), **AES-256-GCM + HKDF-SHA256 encrypted vault secrets** (`apiKeySecretRef`), **separate `0600` gateway auth (`vault/gateway-auth.token`) & admin (`vault/gateway-admin.token`) tokens**, **`AgyCliAdapter`** (clamped `--effort`, `stream-json` NDJSON, dual-pool probe), **`OllamaAdapter`** (keyless loopback/HTTPS + `/api/tags` & `/api/ps` discovery), and enhanced isolated-vault or validated host-profile **Codex/Claude/Gemini/OpenAI-Compat** adapters (carrying tool calls and vision/images) | OS Keychain / SecretService master-key wrapping |
| **Multi-Model Swarm Engine & Resumable DAG Runner** | `@headrace/sandboxes`: **`executeSwarm()` multi-model swarm orchestrator** (`fanout` parallel workers + synthesizer/judge, `dag`, `pipeline` with structured Handoff Capsules, cross-family diversity, mid-swarm dual-pool `3p -> gemini` failover, Hive scope leases, `AbortSignal` cancellation cleanup, `--dry-run`, persisted `$HEADRACE_HOME/state/swarms/<swarmId>.json`), plus Auto-Composer pool inventory, 6 Workflow Packs, topological DAG planning, **parallel multi-stage wave execution (`--parallel <n>`)** with shared `QuotaReservationBook`, `ContextCompiler`, and crash-safe resumable runs | Remote multi-node worker fan-out |
| **Sandboxes, Signed Evidence, Headroom Gate & Blind-Control QA** | `@headrace/sandboxes`: **Ed25519 cryptographically signed QA Evidence Packs** (`headrace evidence keygen\|verify --require-signed`), **machine-wide `withHostHeadroomGate()` RAM/swap/disk admission gate & heavy-job serialization lock**, **deterministic blind-control QA harness** (`headrace eval blind`), scoped `0600` Unix-socket Auth Broker Proxy with shared quota reservations, opt-in Tier 1 UDS broker mounting, Tiers 0–5 drivers | Warm pre-booted Firecracker snapshot pool daemon & live WebRTC browser takeover console |
| **Unified Cockpit, Gateway, 22-Tool MCP (Stdio + HTTP) & macOS Daemon** | Hardened loopback OpenAI + Anthropic **SSE streaming** failover gateway (carrying **tool calls and images** to API-key and Ollama accounts, virtual routing aliases, and in-memory-only loopback Dashboard unlock), **zero-secret-leak `headrace mcp` stdio bridge** (loopback auto-auth, `401` token rotation retry, fail-closed auth, offline direct fallback, `--allow-live-swarms` least-privilege admin separation) + Streamable HTTP `POST /mcp` exposing **22 tools including `headrace_usage`**, **Swarm SSE (`/api/swarms/*`)**, **Telemetry/Usage/Runway/Infra APIs**, **Unified Cockpit Dashboard** with toolbar Auto-Sync pill, active profiles strip, runway pace badges, and keyboard shortcuts (`K`/`Cmd+K`, `R`, `S`, `1`–`5`, `?`, `Esc`), **`headrace watch`/`top` 6-panel terminal monitor**, **`headrace open`**, and **`headrace daemon`** macOS LaunchAgent (`Interactive`/Aqua) | Tailscale home-lab worker mesh & remote evidence verification |

---

## Documentation & Design RFCs

Headrace's operator workflows and architecture are documented in `docs/`:

- [**Daily Driver Operator Handbook**](docs/DAILY_DRIVER.md) — Quick-start daily workflow (`daemon`, `watch`/`top`, `usage`, `open`, `swarm`), multi-subscription & dual-pool routing, quota runway forecasting, background auto-sync, zero-secret-leak `headrace mcp` setup across 5 harnesses, Cockpit shortcuts & security model, and troubleshooting.
- [**Architecture Overview**](docs/ARCHITECTURE.md) — Control plane, split-plane Auth Broker, Hive Memory plane, zero-credential sandbox boundaries, and state layout.
- [**Hive Blackboard, Context Compiler & Memory Consolidation**](docs/HIVE_MEMORY.md) — Repo-scoped shared working memory, `file:line` git-diff auto-staleness, sandbox quarantine, Okapi BM25 ranking, cross-family adversarial isolation, Failover Handoff Capsules, and spillover-draining memory consolidation.
- [**Routing Math & Zero-Spillover Optimization**](docs/ROUTING_MATH.md) — Multi-horizon drain urgency math, composite scoring, prompt-cache stickiness, and empirical recalibration.
- [**Routing benchmark**](docs/ROUTING_BENCHMARK.md) — Replay the same synthetic workloads through Headrace and round-robin, including an outage and a case where round-robin serves more tasks.
- [**Auth Reliability & Uptime Engineering**](docs/AUTH_RELIABILITY.md) — Single-writer refresh locks, 7-state FSM, typed error taxonomy, provider-wide incident dampening, and mid-task Handoff Checkpoints.
- [**Execution Sandboxes, VMs & Human-Grade QA**](docs/EXECUTION_SANDBOXES.md) — Deep guide to Tiers 0–5 (Worktree, Container, MicroVM, Headed Browser VM, Warm iOS/Android Device Pools, Creative GPU Workers) and QA Evidence Packs.
- [**Auto-Composer & Benchmark Orchestration**](docs/AUTO_COMPOSER.md) — Connected-plan discovery, capability matrices, cross-family adversarial review, and dynamic mid-DAG replanning.
- [**Workflow Packs & Application Layers**](docs/WORKFLOW_PACKS.md) — Blueprints for Backend CI/CD, Web Human-Grade QA, Mobile App QA, Automated Content/Creative Pipelines, Quant Research Labs, and Ops Preflight.

---

## Security & Responsible Use

Headrace is local-first software for managing accounts and API budgets you legitimately own or are authorized to operate. It uses official CLI/OAuth/API interfaces, enforces per-account concurrency and pacing guards, stops at a provider's plan limit instead of switching to a second subscription there, isolates credentials in `0700`/`0600` vault storage outside sandboxes, and blocks regulated/zero-retention workloads from consumer training plans. See [SECURITY.md](SECURITY.md).

## License

Licensed under the [Apache License, Version 2.0](LICENSE) (see [NOTICE](NOTICE)).
