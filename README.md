# Headrace

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Release v2.2.0](https://img.shields.io/badge/Release-v2.2.0-38bdf8.svg)](https://github.com/Daniel-Kim-Grata/headrace/releases)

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

## v2.2.0 Highlights & Daily Driver Workflow

v2.2.0 brings **Cockpit Failover Chaos Drill & Executive Report Studios**, **Deterministic Operational Playbooks (`headrace playbooks`)**, and a **Multi-Model Prompt Benchmark Suite (`headrace bench`)** — building on `v1.5.0`–`v2.1.0` capabilities including autonomous quota/spend guardrails, zero-PII swarm/arena replay, one-command cross-harness MCP auto-setup, unified sessions explorer, self-healing `doctor --fix` & diagnostic bundles, auth health supervisor, quota-reset autopilot, prompt-cache efficiency telemetry, unified model catalog & named routing profiles, headroom-aware scheduler, upgraded `headrace ask --consensus`, multi-subscription burn forecasts, cross-harness workspace handoff dossiers, parallel batch execution, SSRF-safe notification rules, failover chaos drills, and zero-PII executive reports (see the [**Daily Driver Operator Handbook**](docs/DAILY_DRIVER.md) for the full setup guide):

- **Cockpit Failover Chaos Drill & Executive Report Studios (`#drill-studio-section`, `#report-studio-section`)**: Run zero-mutation failover readiness drills (`GET /api/drill/scenarios`, `POST /api/drill`) and inspect or export zero-PII executive reports (`GET /api/report?days=7..90&format=json|markdown`) directly inside the pure-DOM Cockpit under standard Bearer auth with zero admin escalation and linear `O(N)` client-side scrubbing.
- **Deterministic Operational Playbooks (`headrace playbooks [list|show|preview|apply]`)**: Evaluate 6 zero-LLM-call operational playbooks (`drain_expiring_surplus`, `mitigate_burn_fast`, `remediate_auth_expiry`, `close_failover_spof`, `reclaim_rollover_waste`, `boost_cache_efficiency`) across `/api/playbooks*` with safe config diff previews and pre-parse admin-gated atomic application.
- **Multi-Model Prompt Benchmark Suite (`headrace bench [list|plan|run]`)**: Plan and execute repeatable prompt benchmark suites (`coding_correctness`, `architecture_synthesis`, `fast_triage_latency`, or custom `--file` JSON specs) across connected accounts via `/api/benchmarks*` with deterministic assertions (`contains`, `not_contains`, `json_object`, `min_chars`, `max_latency_ms`), `QuotaReservationBook`/`RequestPacer`/dual-pool failover accounting, and opt-in `--record-calibration` persistence into `eval-overrides.json`.
- **Failover Chaos Drills, Executive Reports, Batch Runner & Notification Rules (`v2.0`–`v2.1`)**: Simulate multi-account failure modes (`headrace drill`), generate 7–90 day zero-PII executive summaries (`headrace report`), execute parallel quota-aware JSONL/JSON batches (`headrace batch`), and configure up to 16 SSRF-hardened macOS/webhook notification rules (`headrace notify`)—all backed by dedicated pure-DOM Cockpit panels.
- **Forecasting, Workspaces, Profiles, Scheduler, Guardrails & Diagnostics (`v1.5`–`v1.9`)**: Forecast multi-subscription burn & tier sizing (`headrace forecast`), build redacted cross-harness workspace handoff dossiers (`headrace workspace`), manage named routing profiles & model catalogs (`headrace profiles`, `headrace models`), schedule headroom- and guardrail-aware tasks (`headrace schedule`), run cross-family `headrace ask --consensus`, monitor auth health / autopilot / prompt-cache efficiency (`headrace auth`, `autopilot`, `efficiency`), enforce autonomous quota & spend guardrails (`headrace guardrails`), export zero-PII replays (`headrace replay`) and diagnostic bundles (`headrace bundle`), and auto-configure MCP across 5 harnesses (`headrace setup`, `headrace doctor --fix`).

### Earlier Daily Driver Foundations (`v1.0`–`v1.4`)

- **Interactive 5-Tab `headrace watch` TUI**: Navigate live terminal panels with `1`–`5` (`All`, `Quotas+Runway`, `Burn+Repos`, `Alerts`, `Sessions+Infra`) or Left/Right arrows, trigger single-flight local/gateway subscription sync (`s`), acknowledge active quota alerts (`a`), toggle color (`c`) or inline keybar (`?`), refresh (`r`), or exit cleanly (`q`/`Ctrl+C`) with guaranteed raw-mode restoration.
- **Empirical Model Auto-Calibration (`headrace calibrate`)**: Aggregates real persisted Cross-Model Arena verdicts, Swarm worker success/latency records, and Spillover Ledger outcomes into `p50`/`p95` latency, win-rate, failure-rate, and quality-delta metrics (`headrace calibrate [show|apply|reset]`, `GET/POST /api/calibration`, Cockpit section `9`), writing atomic `0600` updates into `eval-overrides.json` so `routeTask()` continuously adapts to how models actually perform on your workload.
- **Reusable Parameterized Swarm Recipes (`headrace recipe`)**: Launch proven multi-model templates (`pr-adversarial-review`, `architecture-debate`, `incident-root-cause`, `security-audit`, `doc-spec-synthesis`) or save your own reusable recipes (`$HEADRACE_HOME/recipes.json`, `0600`, strict single-pass `{{var}}` substitution, zero shell fields) from CLI (`headrace recipe list|show|save|delete|run`), `/api/recipes`, MCP `headrace_swarm_start` (`recipeId`/`recipeVars`), or the Cockpit Recipe Picker.

- **Subscription Cost & Plan Configurator (`headrace costs` & Cockpit inline editor)**: Configure exact monthly subscription prices (`$0–$10,000`) per account, `planGroup`, or provider via `headrace costs [show|set|reset]`, admin-gated `GET/PUT /api/costs`, or the collapsible Cost Editor inside Cockpit section `8` (History & ROI). Persists atomically to `$HEADRACE_HOME/subscription-costs.json` (`0600`, `withVaultLock`) and recalculates subscription ROI & net savings live.
- **Multi-Round Adversarial Debate Swarms (`headrace swarm run --mode debate --rounds 2`)**: Pit 2–4 distinct model families against each other across 1–4 structured rounds: Round 1 independent drafts -> Round `2..R` blind-anonymized cross-family critiques and rebuttals (`Debater A/B/C` with zero model/provider identity leaks) -> Final Judge delivering a Battle-Tested Consensus, Blind Spots Caught, Dissent Log, and Provenance Matrix across CLI, `/api/swarms`, MCP `headrace_swarm_start`, and Cockpit Mission Control.
- **Per-Workspace / Per-Repo Spend Attribution (`headrace usage --by-repo`)**: Break down token burn, USD-equivalent value, turns, and active/stalled sessions by repository across Claude Code, Codex CLI, Antigravity, and Gemini CLI—using strictly redacted safe repo basenames (zero OS usernames, home paths, or UUIDs) in CLI, `/api/usage?repo=`, MCP `headrace_usage`, and Cockpit proportional bar meters.

- **One-Command Failover Proxy Launcher (`headrace wrap claude|codex` & `headrace env`)**: Launch interactive Claude Code or Codex CLI sessions routed through your local Headrace gateway with automatic **Claude Max #1 -> Claude Max #2 -> Antigravity `3p`** failover and zero copied tokens. `headrace wrap claude --resume abc -p "..."` forwards all trailing tool flags verbatim, loads your `0600` vault bearer token strictly into child process memory (never printed to stdout/stderr/logs), unsets ambient `ANTHROPIC_API_KEY` to prevent dual-header `401` mismatches, runs a fast `/health` preflight, and refuses to transmit local vault tokens to non-loopback URLs. Use `eval "$(headrace env)"` (`--target all|claude|codex`, `--shell sh|bash|zsh|fish|powershell`, `--unset`) for shell-wide setup.
- **Stalled Session Recovery & Handoff Engine (`headrace handoff`)**: Automatically scans stalled Claude Code, Codex CLI, and Antigravity Brain sessions (`rate_limit_burst`, `rate_limit_weekly`, `auth_expired`, `needs_human`), isolates the stalled source account and any sibling profile sharing its `planGroup`, compiles a bounded secret/PII/host-path-redacted `HandoffCapsule` with copy-pasteable continuation prompts, or executes a live continuation directly onto the healthiest replacement subscription (`headrace handoff [sessionId] --run --stream`, `GET`/`POST /api/sessions/handoff`, MCP `headrace_session_handoff`, and Cockpit stalled-session Handoff modal).
- **Telemetry History Ring Buffer & Subscription ROI Analytics (`headrace history`)**: Automatically appends compact zero-PII snapshots to `$HEADRACE_HOME/state/telemetry-history.jsonl` (`0600`, `O_NOFOLLOW`, bounded to 2,016 points = 7 days @ 5-min intervals) on every `autoSyncNow()`, manual sync, and `headrace discover --apply` / `sync-local --apply`. Deduplicates fixed subscription costs across dual pools (`gemini` + `3p`) and shared `planGroup`s, deduplicates rolling 24h burn per UTC day, computes honest ROI multiples, net value saved, weekly utilization, realized/projected reset waste, and peak UTC burn hours across `headrace history [--days 7]`, `GET /api/history`, MCP `headrace_history`, and pure-DOM SVG sparklines in Cockpit section `8`.
- **Cross-Model Live A/B Arena (`headrace arena "<prompt>"`)**: Competes 2–4 models concurrently across distinct families (or explicit `--models` / `--accounts` `accountId:poolId` pins) on live TTFT, wall duration, tokens/sec, PAYG-equivalent USD, avoided PAYG savings, and per-pool quota impact. Runs an optional prompt-injection-hardened **blind 3rd-family rubric judge** (shuffled `Candidate A..D`) to crown Fastest, Best Quality, and Best Quota Value winners with atomic `0600` persistence in `$HEADRACE_HOME/state/arenas.json` (`--dry-run`, `--judge|--no-judge`, `--judge-model`, `--full`, `list`, `show <id>`, Cockpit Arena card & Quick-Action tab).
- **Proactive Quota Alerting Engine (`headrace alerts`)**: Evaluates live `PoolRunwayReport` after every background auto-sync and probe cycle for `low_quota_warning` (`<= 20%`), `low_quota_critical` (`<= 5%`), `quota_exhausted`, `reset_recovered`, and `surplus_expiring` (`<= 18h` & `>= 25%`) episodes with `0600` deduplication in `$HEADRACE_HOME/state/alerts.json`, real-time **`GET /api/alerts/events` SSE** (`Last-Event-ID` replay & backpressure eviction), opt-in injection-proof macOS desktop notifications (`headrace daemon install --notify-macos` / `HEADRACE_NOTIFY_MACOS=1` via `osascript` `on run argv`), and opt-in **SSRF-hardened** rate-limited webhooks (`HEADRACE_ALERT_WEBHOOK_URL`).
- **Claude Code Multi-Subscription Failover (`headrace wrap claude` / `ANTHROPIC_BASE_URL=http://127.0.0.1:7842`)**: Complete `/v1/messages` + zero-burn `POST /v1/messages/count_tokens` parity (`thinking`, `output_config.effort`, `stop_sequences`, `top_p`, `cache_control`, empty `tool_result.content: []`, plain-text `document` blocks, hashed `metadata.user_id` sticky sessions, `request-id` & `stop_sequence` echo), dated & `[1m]` Claude model aliasing (`claude-opus-4-6-20260205`, `opus`, `sonnet`, `haiku`), automatic failover (**Claude Max #1 -> Claude Max #2 -> Antigravity `3p`** or native `anthropic_compat` accounts), and **native Claude CLI NDJSON streaming** (`--output-format stream-json --verbose --include-partial-messages`) with `--effort` clamping and pre-first-token failover.
- **Zero-Secret-Leak Stdio MCP Bridge (`headrace mcp`, 26 Tools)**: Drop `{"command": "headrace", "args": ["mcp"]}` into Antigravity, Claude Code, Codex CLI, Cursor, or Gemini CLI with **zero tokens in config files**. Auto-discovers loopback `0600` vault tokens, retries once on `401` token rotation, fails closed on `401`/`403`, falls back cleanly to in-process direct mode when offline, keeps admin authority separated (`--allow-live-swarms` for live `headrace_swarm_start`, `headrace_arena`, & `headrace_session_handoff` `execute`; `--allow-admin` for alert mutations), and exposes all **26 MCP tools** including **`headrace_usage`**, **`headrace_arena`**, **`headrace_alerts`**, **`headrace_session_handoff`**, and **`headrace_history`**.
- **Live 6-Panel Terminal Monitor (`headrace watch` / `headrace top`)**: Real-time ANSI monitor tracking dual-pool quotas, multi-account Claude `planGroup` buckets, Ollama VRAM, quota runway advisories, 6-class Best Model routing matrix, daemon/auto-sync/host infra health, and recent routing/swarm events (`r` refresh, `q` quit, `--once`, `--no-color`, `--json`, `--gateway`).
- **Quota Runway Forecasting, Background Auto-Sync & Cockpit Shortcuts**: Classifies every account and dual-pool bucket into `surplus_expiring`, `on_pace`, `burning_fast`, or `exhausted` with exhaustion ETAs and shift target recommendations; keeps subscriptions fresh automatically via 5-minute background auto-sync (`HEADRACE_AUTOSYNC_INTERVAL_MS`); and launches the Cockpit in one command (`headrace open`) with live Alerts banner, **Quick-Action Drawer** (`K`/`Cmd+K` with **Ask**, **Route**, **Swarm**, and **Arena** tabs), `R` Refresh, `S` Sync Local Now, `1`–`8` section jump (`6` Arena, `7` Alerts, `8` History & ROI), `?` help, and `Esc` close.

### CLI Quick Reference

| Command | Purpose |
|---|---|
| `headrace playbooks [list\|show\|preview\|apply]` | Evaluate, preview config diffs, and apply 6 deterministic operational playbooks (`drain_expiring_surplus`, `mitigate_burn_fast`, `remediate_auth_expiry`, `close_failover_spof`, `reclaim_rollover_waste`, `boost_cache_efficiency`). |
| `headrace bench [list\|plan\|run]` | Run built-in (`coding_correctness`, `architecture_synthesis`, `fast_triage_latency`) or custom (`--file`) multi-model prompt benchmark suites with deterministic assertions and optional `--record-calibration` (`--targets`, `--dry-run`, `--zdr`). |
| `headrace drill [run\|scenarios]` | Run zero-mutation failover chaos & readiness drills (`provider_outage`, `account_exhausted`, `auth_expired`, `rate_limit_storm`, `host_memory_pressure`, `zdr_strict_fallback`, or `all`). |
| `headrace report [--days 7..90]` | Synthesize zero-PII executive Markdown or JSON reports across usage, ROI, forecasts, guardrails, efficiency, auth health, and failover drills (`--format md\|json`, `--out <path>`). |
| `headrace batch [plan\|run] --input <file>` | Plan or run parallel quota-aware JSONL/JSON prompt batches with monotonic `--profile` constraints, guardrails, and bounded output (`--concurrency 1..16`, `--dry-run`, `--out`). |
| `headrace notify [status\|rules\|add\|remove\|enable\|disable\|test\|history]` | Manage up to 16 SSRF-safe macOS/webhook outbound notification rules with host allowlists, cooldowns, and rate limits. |
| `headrace forecast [--days 7..90]` | Project multi-subscription burn velocity, rollover waste, and tier-sizing recommendations (`--gateway`, `--json`). |
| `headrace workspace [list\|show\|handoff]` | Inspect cross-harness per-repo sessions/burn and compile redacted workspace handoff dossiers (`--hours`, `--format markdown\|json`). |
| `headrace models` / `headrace profiles` | Browse the unified model catalog (`list\|show`) and manage named routing profiles (`list\|show\|save\|delete`) including `default-balanced`, `surplus-drain`, `regulated-zdr`, and `local-conserve`. |
| `headrace schedule [list\|show\|create\|enable\|disable\|delete\|run]` | Manage headroom- and guardrail-aware interval/daily UTC gateway schedules (`alerts_evaluate`, `autopilot_tick`, `diagnostic_snapshot`, `recipe_dry_run`, opt-in `recipe_live`). |
| `headrace auth` / `autopilot` / `efficiency` | Run 6-state auth health checks & guided recovery, configure opt-in quota-reset autopilot & auto-calibration, and inspect prompt-cache stickiness & token efficiency telemetry. |
| `headrace guardrails` / `replay` / `setup` / `sessions` / `bundle` / `doctor --fix` | Configure autonomous reserve/spend guardrails, export zero-PII swarm/arena replays & diagnostic bundles, auto-configure MCP across 5 harnesses, explore unified sessions, and self-heal configs. |
| `headrace wrap <claude\|codex> [args...]` | Launch Claude Code or Codex CLI pointed at the local failover gateway with automatic `0600` vault token loading, ambient `ANTHROPIC_API_KEY` unset, `/health` preflight, and verbatim arg forwarding (`--preset`, `--model`, `--dry-run`, `--no-health-check`). |
| `headrace env [--target all\|claude\|codex]` | Print eval-safe shell export/unset statements (`eval "$(headrace env)"`, `--shell sh\|bash\|zsh\|fish\|powershell`, `--unset`, `--json`) with zero raw secrets printed. |
| `headrace handoff [sessionId] [--list\|--run]` | List stalled Claude/Codex/Antigravity sessions, generate redacted `planGroup`-aware failover handoff plans, or run live continuation (`--run --stream`, `--preset`, `--account`, `--model`, `--record`, `--gateway`, `--json`). |
| `headrace history [--days 7]` | Show persisted telemetry history & subscription ROI analytics with Unicode sparklines, reset waste, and peak UTC burn hours (`--days 1..30`, `--provider`, `--account`, `--gateway`, `--json`). |
| `headrace daemon install --require-auth [--notify-macos]` | Install & start the macOS LaunchAgent (`com.headrace.gateway`, Interactive/Aqua QoS) with separate `0600` auth & admin token files, 5-min auto-sync, and optional macOS quota alert notifications (`status`, `start`, `stop`, `restart`, `logs`, `uninstall`). |
| `headrace arena "<prompt>"` | Cross-Model Live A/B Arena comparing 2–4 models concurrently on TTFT, tok/s, USD equivalent & quota impact with blind 3rd-family rubric judging (`--models`, `--accounts`, `--count`, `--judge|--no-judge`, `--dry-run`, `--full`, `list`, `show <id>`). |
| `headrace alerts` | Inspect, evaluate, and acknowledge proactive quota alerts (`--evaluate`, `--ack <id>`, `--ack-all`, `--severity`, `--warn`, `--critical`, `--surplus-hours`, `--all`, `--resolved`, `--gateway`, `--json`). |
| `headrace calibrate [show\|apply\|reset]` | Aggregate real Arena, Swarm, and Spillover Ledger outcomes into empirical model calibration scores and apply them to `routeTask()` priors (`--min-samples`, `--days`, `--model`, `--class`, `--dry-run`, `--gateway`, `--json`). |
| `headrace recipe <list\|show\|save\|delete\|run>` | List, inspect, save, delete, and run built-in or user-saved multi-model Swarm Recipes (`--goal`, `--workspace`, `--vars`, `--file`, `--dry-run`, `--gateway`, `--json`). |
| `headrace watch` / `headrace top` | Interactive 5-tab live terminal cockpit (`1`–`5` tabs, `r` refresh, `s` sync, `a` ack alerts, `c` color, `?` keybar, `q` quit; `--tab`, `--interval`, `--once`, `--no-color`, `--gateway`, `--json`). |
| `headrace mcp` | Zero-secret-leak NDJSON stdio MCP server/bridge for all 26 tools (`--mode auto\|gateway\|direct`, `--standalone`, `--allow-live-swarms`, `--allow-admin`). |
| `headrace open` | Open the local Cockpit Dashboard in your browser (`--gateway`, `--print-only`, `--json`). |
| `headrace costs [show\|set\|reset]` | View and configure monthly subscription cost overrides (`$0–$10,000`) per account, `planGroup`, or provider (`--scope`, `--gateway`, `--json`). |
| `headrace usage [--by-repo] [--repo <name>]` | Live ASCII quota bars, runway pace badges & shift recommendations, token/USD burn, per-repo spend attribution, spillover savings, and active sessions (`--provider`, `--hours`, `--json`). |
| `headrace discover` / `headrace sync-local --apply` | Zero-PII discovery and sync of Antigravity dual-pool, multi-account Claude Max, Codex, Gemini CLI, and Ollama VRAM models. |
| `headrace swarm run "<goal>"` | Launch, stream, inspect (`list`/`show`), or `cancel` multi-model `fanout`, `debate` (`--rounds 1..4`), `dag`, or `pipeline` swarms (`--cross-family`, `--parallel`, `--dry-run`, `--gateway`). |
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
6. **Workload-Matched Execution Sandboxes (Tiers 0–5), Human-Grade QA & macOS Daemon**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox) to Tier 1 rootless OCI containers (with opt-in zero-credential Unix-socket broker mounting via `runContainerWithBroker`), Tier 2 MicroVMs (gVisor/Tart/Firecracker), Playwright Browser QA with Ed25519-signed SHA-256 **QA Evidence Packs**, Mobile Maestro iOS/Android runs, and FFmpeg creative sensory checks—all backed by an optional one-command macOS LaunchAgent (`headrace daemon install`) with `0600` file-based auth & admin tokens.

---

## Architecture at a Glance

```mermaid
flowchart TB
    CLI["CLI (wrap, env, handoff, history, arena, alerts, watch/top, open) / Unified Cockpit UI / OpenAI + Anthropic SSE & count_tokens Gateway (:7842) / 26-Tool MCP (Stdio + HTTP)"]
    Core["Headrace Control Plane\nDual-Pool Router · Live Local Telemetry · History & ROI · Session Handoff · Live A/B Arena · Quota Alerts · Auto-Composer · Swarm Orchestrator · Hive Memory"]
    Auth["Split-Plane Auth Broker & Daemon\nIsolated Vaults / Host Profiles · 7-State FSM · Zero-Burn Telemetry · macOS LaunchAgent"]
    Providers["Connected Reservoir Pool\nAntigravity (gemini + 3p) · Codex · Claude Code (Streaming) · Gemini · Ollama Local · OpenAI/Anthropic-Compat APIs"]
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

### 5. Launch the Unified Cockpit Dashboard, Gateway, Handoff, History/ROI, Arena, Alerts/Swarms SSE & 26-Tool MCP (Stdio + HTTP)

```bash
npm run headrace -- serve --port 7842
# Or install as a background macOS LaunchAgent (com.headrace.gateway) with 0600 file-based auth/admin tokens, 5-min auto-sync & optional macOS quota alert notifications:
npm run headrace -- daemon install --require-auth --notify-macos
npm run headrace -- daemon status
npm run headrace -- open                   # Launch the Cockpit UI in your default browser
```

- Open **`http://127.0.0.1:7842`** (or run `headrace open`) for the interactive **Unified Model & Subscription Cockpit Dashboard** (strictly DOM-safe zero-`innerHTML`, with in-memory Bearer token unlock when `--require-auth` is enabled and separated `X-Headrace-Admin-Token` via `--admin-token-file` / `HEADRACE_ADMIN_TOKEN`):
  - **Cockpit Toolbar, Live Alerts Banner & Keyboard Shortcuts**: Live **Auto-Sync** status pill, active `agswitch`/Claude profile badges, live **Quota Alerts** banner driven by `/api/alerts/events` SSE, one-click **Sync Local Now** (`S`), **Quick-Action Drawer** (`K` / `Cmd+K`) with **Ask**, **Route**, **Swarm**, and **Arena** tabs, `R` Refresh, `1`–`8` section jump (`6` Arena, `7` Alerts, `8` History & ROI), `?` shortcuts bar, and `Esc` close.
  - **Cross-Harness Infrastructure Health** strip (`agy`, `claude`, `codex`, `gemini`, `ollama`, `agswitch`, `work-radar`, `agent-sync`, LaunchAgent, host RAM/APFS disk/swap headroom).
  - **Live Subscriptions & Dual-Pool Telemetry** cards showing Antigravity's separate `gemini` and `3p` (Claude/GPT) buckets, multi-account Claude Max `planGroup` profiles, Codex, Gemini CLI, and Ollama VRAM models with per-pool runway pace badges and one-click **Sync Local Subscriptions**.
  - **Usage, Cost-Equivalent, Quota Runway & Active Sessions Radar** with runway forecasts (`surplus_expiring`, `on_pace`, `burning_fast`, `exhausted`), shift target recommendations, recent token burn, avoided PAYG spend, active/stalled CLI/IDE sessions, and one-click **Handoff** recovery modals on stalled sessions.
  - **Cross-Model Live A/B Arena** (`6`), **Proactive Quota Alerts** (`7`), and **Telemetry History & Subscription ROI** (`8`, pure-DOM SVG sparklines, 24h burn timeline, UTC hourly burn profile, and deduplicated ROI table).
  - **Multi-Model Swarm Mission Control** to launch, dry-run, stream via SSE, and cancel `fanout`, `dag`, or `pipeline` swarms across distinct model families with live per-worker cards and synthesizer output.
  - **Reservoir Pool CRUD & Controls** (visual Add/Pause/Enable/Set Quota/Reset Health/Remove for subscription/local/demo accounts), **Live Routed SSE Chat Playground** with `X-Headrace-*` provenance badges, one-click **Connect Local Tools / SDKs / MCP (26 Tools, Stdio & HTTP)** snippets, persisted **Recent DAG Runs**, Spillover-Rescue Savings KPIs, Ledger Audit Integrity + CSV Export, Daily Spillover Trends, In-Flight Reservations, Live Host Headroom Telemetry, Routing Simulator, Auto-Composer DAG Visualizer, and interactive **Hive Blackboard & Consolidated Memory** panel.
- Point any **OpenAI-compatible** client/SDK at **`http://127.0.0.1:7842/v1`** (or launch Codex CLI in one command via **`headrace wrap codex`** / **`eval "$(headrace env --target codex)"`**).
- Point **Claude Code** or any **Anthropic Messages API** client at **`http://127.0.0.1:7842`** (or launch Claude Code in one command via **`headrace wrap claude [args...]`** / **`eval "$(headrace env --target claude)"`**) for full `/v1/messages` + zero-burn **`POST /v1/messages/count_tokens`** parity (`thinking`, `output_config.effort`, `stop_sequences`, `top_p`, `cache_control`, empty `tool_result.content: []`, plain-text `document` blocks, hashed `metadata.user_id` sticky sessions, `request-id` & `stop_sequence` echo, dated/`[1m]` Claude model aliasing, and virtual aliases). Requests fail over automatically across **Claude Max #1 -> Claude Max #2 -> Antigravity `3p`** (or native `--adapter anthropic_compat` accounts) with **native `ClaudeCliAdapter` NDJSON streaming** (`stream-json --verbose --include-partial-messages`) and pre-first-token `429`/`401`/`529` failover, while sharing pacing, ZDR gates, Spillover Savings Ledger recording, and `X-Headrace-*` provenance headers.
- Generate ready-to-paste local configs with **`npm run headrace -- connect`** (`mcp-stdio`, `mcp`, `env`, `openai`, `anthropic`, `claude-code`, `codex`, `cursor`), probe gateway health with **`npm run headrace -- ping`**, or send prompts directly from the shell with **`npm run headrace -- ask "<prompt>" --model headrace/drain_first --stream`**.
- Connect any **MCP** client (Antigravity, Claude Code, Codex CLI, Cursor, Gemini CLI) using zero-secret-leak **`headrace mcp`** stdio (recommended) or Streamable HTTP **`http://127.0.0.1:7842/mcp`** (see [examples/mcp-client-config.json](examples/mcp-client-config.json) and [docs/DAILY_DRIVER.md](docs/DAILY_DRIVER.md#4-zero-secret-leak-cross-harness-mcp-setup-headrace-mcp)) to invoke all **26 tools**: `headrace_pool_status`, `headrace_routing_trajectories`, `headrace_route_task`, `headrace_compose_goal`, `headrace_usage`, `headrace_history`, `headrace_session_handoff`, `headrace_arena`, `headrace_alerts`, `headrace_session_radar`, `headrace_spillover_savings`, `headrace_savings_audit`, `headrace_host_headroom`, `headrace_local_telemetry`, `headrace_infra_health`, `headrace_swarm_start`, `headrace_swarm_status`, `headrace_memory_query`, `headrace_blackboard_post`, `headrace_blackboard_read`, `headrace_handoff_capsule`, `headrace_memory_consolidate`, `headrace_hive_claim`, `headrace_hive_release`, `headrace_hive_signal`, and `headrace_hive_poll`.
- Query, orchestrate, or stream live zero-token updates via **`/api/sessions/handoff`**, **`/api/history`**, **`/api/arena`** + **`/api/arena/:id`**, **`/api/alerts`** + **`/api/alerts/events` (SSE)** + **`/api/alerts/evaluate`** + **`/api/alerts/:id/ack`** + **`/api/alerts/ack-all`**, **`/v1/messages/count_tokens`**, **`/api/telemetry/local`**, **`/api/telemetry/sync`**, **`/api/usage`**, **`/api/infra`**, **`/api/swarms`** + **`/api/swarms/:id/events` (SSE)** + **`/api/swarms/:id/cancel`**, **`/v1/hive/blackboard`**, **`/v1/hive/memory/query`**, **`/v1/hive/leases/*`**, **`/v1/hive/signals`**, **`/v1/hive/events` (SSE)**, **`/api/auth/health`**, **`/api/routing/trajectories`**, **`/api/routing/reservations`**, **`/api/host/headroom`**, and **`/api/savings/{audit,series,export}`**.
- Or run the self-contained local walkthrough (`bash examples/hive-demo.sh`) inside an ephemeral `$HEADRACE_HOME`.

**Tools work through accounts that use an API key or a local server** (`--adapter openai_compat`, `--adapter anthropic_compat`, or `--adapter ollama`), so a coding agent can run on the gateway. Antigravity, Codex, Claude and Gemini CLI logins only exchange text here, so requests with `tools` or `response_format` skip them. If no connected account can carry the tools, the gateway answers `400` and says why.

**Images** in a message or a tool result go to the same accounts, on a model that can read them. That covers current GPT, Claude and Gemini models, and open models with a name such as `qwen2.5vl` or `llava`. If a model refuses the image, the gateway tries the next one. If none fits, it answers `400`. PDFs are not supported. For a model it doesn't recognize, add an entry to `$HEADRACE_HOME/models.json` (by default `~/.headrace/models.json`):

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

To run Claude Code through the gateway with automatic multi-subscription failover (`Claude Max #1 -> Claude Max #2 -> Antigravity 3p`, full `/v1/messages` + `/v1/messages/count_tokens`, and native Claude CLI streaming):

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:7842 \
ANTHROPIC_AUTH_TOKEN="$(cat ~/.headrace/vault/gateway-auth.token)" \
claude
```

(When running without `--require-auth`, pass `ANTHROPIC_AUTH_TOKEN=headrace-local` or `ANTHROPIC_API_KEY=headrace-local`.)

The gateway starts with the accounts you saved and picks up any you add later. With none saved it answers `503` and says so. Pass `--demo` to get synthetic answers instead. With `--require-auth`, the dashboard asks for the token, which is in the file that the command prints.

If an account drops out of rotation, fix it and run `headrace auth login <id>` for a CLI account or `headrace auth reset <id>` for an API key. A running gateway picks up either one, unless the key comes from an environment variable. Then restart it. A restart is also needed after you change an account that is already loaded.

When one subscription reaches its limit, Headrace stops using other subscriptions in the same plan scope until the limit resets: `(planGroup ?? provider, poolId)`. For dual-pool providers like Antigravity, exhausting the `3p` Claude/GPT pool never blocks the `gemini` pool (and vice versa), and independent Claude Max subscriptions with distinct salted SHA-256 `planGroup` fingerprints fail over cleanly while directories sharing one org stay plan-limited together. If the provider names no reset time, Headrace waits 15 minutes, or an hour for a weekly limit, before it tries a subscription in that scope again. Work moves to another provider, another independent plan group, an API key, or a local Ollama model. If you have none of those, requests fail until reset. `HEADRACE_RESPECT_PLAN_LIMITS=false` turns it off. [Check the provider's terms](SECURITY.md#responsible-usage--provider-terms) first.

### 6. Run Live A/B Arena, Quota Alerts, Multi-Model Swarms, LaunchAgent Daemon, Hive Blackboard & Tier 0–5 Verification

```bash
# Discover, sync, monitor live quotas & inspect infra
npm run headrace -- discover
npm run headrace -- sync-local --apply
npm run headrace -- usage --hours 24
npm run headrace -- watch --interval 5
npm run headrace -- open
npm run headrace -- infra

# Run a Cross-Model Live A/B Arena with blind 3rd-family rubric judging (or dry-run plan)
npm run headrace -- arena "Compare lock-free ring buffer designs in TypeScript" --count 3 --dry-run
npm run headrace -- arena "Design idempotent Stripe webhook retries" --models claude-opus-4-6,gpt-5.3-codex,gemini-2.5-pro
npm run headrace -- arena list

# Evaluate, inspect, and acknowledge proactive quota alerts
npm run headrace -- alerts --evaluate
npm run headrace -- alerts --severity warning
npm run headrace -- alerts --ack-all

# Register an Antigravity dual-pool CLI account, native Anthropic API account, Ollama daemon, or isolated-vault CLI account
npm run headrace -- pool add --id agy-primary --provider antigravity --adapter agy_cli --models gemini-4-neon-high,claude-opus-5-5-high
npm run headrace -- pool add --id anthropic-api --provider anthropic --adapter anthropic_compat --models claude-opus-4-6,claude-sonnet-4-6 --api-key-env ANTHROPIC_API_KEY --billing api_payg
npm run headrace -- pool add --id local-ollama --provider local --adapter ollama --models qwen2.5-coder:32b --billing local_free
npm run headrace -- pool add --id my-codex --provider openai --adapter codex_cli --models gpt-5.3-codex
npm run headrace -- pool quota my-codex --window weekly --remaining 100 --resets-in 3d
npm run headrace -- auth login my-codex --dry-run

# Launch, dry-run, inspect, or cancel multi-model swarms (fanout, dag, or pipeline)
npm run headrace -- swarm run "Audit auth failover & dual-pool routing" --mode fanout --parallel 3 --cross-family --dry-run
npm run headrace -- swarm run "Ship checkout idempotency" --mode pipeline --cross-family
npm run headrace -- swarm list

# Manage the macOS LaunchAgent daemon (com.headrace.gateway) with 0600 auth & admin token files and optional macOS alerts
npm run headrace -- daemon install --require-auth --port 7842 --notify-macos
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

## Current Status (v2.2.0 Shipped vs Roadmap)

| Layer | v2.2.0 (Shipped Today) | Roadmap (v2.3+) |
|---|---|---|
| **Dual-Pool, Multi-Subscription & Runway-Aware Quota Router** | Multi-horizon urgency math + **Antigravity dual-pool (`gemini` + `3p`) per-pool windows**, **multi-account Claude Max salted SHA-256 `planGroup` isolation** (`(planGroup ?? provider, poolId)` plan limits), **Claude Code dated/`[1m]` model aliasing & tier-matched failover (`Claude Max #1 -> Claude Max #2 -> Antigravity 3p`)**, **`QuotaTrajectoryTracker` burn-velocity forecasting**, **Quota Runway Forecaster** (`surplus_expiring`, `on_pace`, `burning_fast`, `exhausted` + shift target recommendations), **synchronous in-flight `QuotaReservationBook`** (`GET /api/routing/reservations`), **full local pool lifecycle CRUD & manual/webhook quota window updates**, **virtual routing model aliases** (`auto`, `headrace/<preset>`, `headrace/<taskClass>`, `headrace/<preset>/<taskClass>`), `$HEADRACE_HOME/models.json` custom catalog/priors, recency & workspace-weighted empirical Bayesian calibration, **Spillover-Rescue Savings Ledger** + **independent `auditSpilloverLedger()` verifier**, **multi-bucket `buildSpilloverTimeSeries()` analytics**, and **formula-safe RFC-4180 CSV/NDJSON exports** | Parquet exports & multi-host aggregated budget federation |
| **Live Local Telemetry, Proactive Alerts & Cross-Harness Infra** | Zero-PII local extractors (`collectLocalTelemetry`, `syncLocalTelemetryToPool`, `collectHostInfraHealth`) for **Antigravity dual-pool (`agy usage --json`)**, multi-profile **Claude Max** (salted SHA-256 `planGroup` + realpath-deduped 512 KiB 429 `quotaLimits`), **Codex** (`app-server --stdio` + bounded 256 KiB rollout tailing), **Gemini CLI**, and **Ollama** (`/api/tags` + `/api/ps` VRAM), **automatic background auto-sync** (`HEADRACE_AUTOSYNC_INTERVAL_MS`, default 5 min, `--autosync-interval`), **Proactive Quota Alerting Engine** (`headrace alerts`, `/api/alerts/*`, `/api/alerts/events` SSE with `Last-Event-ID` replay, `$HEADRACE_HOME/state/alerts.json`, opt-in injection-proof macOS `--notify-macos` notifications & SSRF-hardened rate-limited webhooks), plus cross-harness checks for installed AI CLIs, `agswitch`, `work-radar`, `agent-sync`, macOS LaunchAgent (`Interactive`/Aqua), and APFS disk/RAM/swap headroom (`headrace discover`, `sync-local`, `usage`, `watch`/`top` with `--no-color`, `infra`) | Windows/Linux systemd user daemon parity & remote telemetry collectors |
| **Cross-Model Live A/B Arena & Multi-Model Swarm Engine** | **Cross-Model Live A/B Arena** (`headrace arena`, `POST/GET /api/arena`, `headrace_arena` MCP tool, Cockpit Arena card + Quick-Action tab) competing 2–4 models concurrently on TTFT, latency, tok/s, PAYG-equivalent USD & quota impact with prompt-injection-hardened **blind 3rd-family rubric judging** (Fastest / Best Quality / Best Quota Value) and atomic `0600` persistence in `$HEADRACE_HOME/state/arenas.json`; plus `@headrace/sandboxes` **`executeSwarm()` multi-model swarm orchestrator** (`fanout` parallel workers + synthesizer/judge, `dag`, `pipeline` with structured Handoff Capsules, cross-family diversity, mid-swarm dual-pool `3p -> gemini` failover, Hive scope leases, `AbortSignal` cancellation cleanup, `--dry-run`, persisted `$HEADRACE_HOME/state/swarms/<swarmId>.json`), Auto-Composer pool inventory, 6 Workflow Packs, topological DAG planning, **parallel multi-stage wave execution (`--parallel <n>`)** with shared `QuotaReservationBook`, `ContextCompiler`, and crash-safe resumable runs | Remote multi-node worker fan-out |
| **Hybrid RRF Hive Memory & Zero-Waste Coordination** | Generation-cached **Hybrid RRF RAG** (BM25 + char n-gram fuzzy + optional dense vectors + 1-hop graph links + MMR diversity), contradiction detection, `file:line` git staleness, sandbox quarantine, **cooperative scope intent leases**, bounded **delta-only signal bus**, zero-token **`GET /v1/hive/events` SSE**, **ContextCompiler** peer-delta piggybacking with strict adversarial review stripping, Handoff Capsules, and reservation-aware spillover consolidation | Cross-machine encrypted CRDT memory sync |
| **Persistent Auth Reliability, Encrypted Secrets & Live Adapters** | Persistent **`$HEADRACE_HOME/state/auth-state.json`** FSM/circuit/outage/pool-scoped trajectory recovery, background zero-burn probes, serialized refresh hook (`refreshAccountFn`), **AES-256-GCM + HKDF-SHA256 encrypted vault secrets** (`apiKeySecretRef`), **separate `0600` gateway auth (`vault/gateway-auth.token`) & admin (`vault/gateway-admin.token`) tokens**, native **`AnthropicCompatAdapter`** (`anthropic_compat`), **`ClaudeCliAdapter` native NDJSON streaming (`stream-json --include-partial-messages`) + `--effort` clamping**, **`AgyCliAdapter`** (clamped `--effort`, `stream-json` NDJSON, dual-pool probe), **`OllamaAdapter`** (keyless loopback/HTTPS + `/api/tags` & `/api/ps` discovery), and isolated-vault or validated host-profile **Codex/Gemini/OpenAI-Compat** adapters (carrying tool calls and vision/images) | OS Keychain / SecretService master-key wrapping |
| **Sandboxes, Signed Evidence, Headroom Gate & Blind-Control QA** | `@headrace/sandboxes`: **Ed25519 cryptographically signed QA Evidence Packs** (`headrace evidence keygen\|verify --require-signed`), **machine-wide `withHostHeadroomGate()` RAM/swap/disk admission gate & heavy-job serialization lock**, **deterministic blind-control QA harness** (`headrace eval blind`), scoped `0600` Unix-socket Auth Broker Proxy with shared quota reservations, opt-in Tier 1 UDS broker mounting, Tiers 0–5 drivers | Warm pre-booted Firecracker snapshot pool daemon & live WebRTC browser takeover console |
| **Unified Cockpit, Gateway, 26-Tool MCP (Stdio + HTTP), Playbooks, Benchmarks & macOS Daemon** | Hardened loopback OpenAI + Anthropic **SSE streaming** failover gateway (**`/v1/messages` + zero-burn `/v1/messages/count_tokens`**, carrying **tool calls and images** to API-key and Ollama accounts, virtual routing aliases, named routing profiles, and in-memory-only loopback Dashboard unlock), **zero-secret-leak `headrace mcp` stdio bridge** + Streamable HTTP `POST /mcp` exposing **26 tools**, **Operational Playbooks** (`headrace playbooks`, `/api/playbooks*`), **Multi-Model Prompt Benchmark Suite** (`headrace bench`, `/api/benchmarks*`), **Failover Chaos Drills & Zero-PII Executive Reports** (`headrace drill`, `headrace report`, Cockpit Drill & Report Studios), **Parallel Batch Runner & SSRF-Safe Notification Rules** (`headrace batch`, `headrace notify`), **Forecasting, Workspaces, Scheduler, Guardrails, Auth Health, Autopilot & Efficiency Telemetry**, **Unified Cockpit Dashboard** with pure-DOM sections, Quick-Action Drawer, and keyboard shortcuts, **`headrace watch`/`top` 5-tab interactive terminal TUI**, **`headrace open`**, and **`headrace daemon`** macOS LaunchAgent (`Interactive`/Aqua, `--notify-macos`) | Tailscale home-lab worker mesh & remote evidence verification |

---

## Documentation & Design RFCs

Headrace's operator workflows and architecture are documented in `docs/`:

- [**Daily Driver Operator Handbook**](docs/DAILY_DRIVER.md) — Quick-start daily workflow (`daemon`, `arena`, `alerts`, `watch`/`top`, `usage`, `open`, `swarm`), multi-subscription & dual-pool routing, Claude Code `ANTHROPIC_BASE_URL` multi-subscription failover, quota runway forecasting, proactive alerting (SSE, macOS `--notify-macos`, SSRF-hardened webhooks), background auto-sync, zero-secret-leak 26-tool `headrace mcp` setup across 5 harnesses, Cockpit shortcuts & security model, and troubleshooting.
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
