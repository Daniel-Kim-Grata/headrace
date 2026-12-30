# Headrace Daily Driver Handbook

An operator guide for running Headrace v1.4.0 day to day across multiple AI subscriptions, local models, interactive 5-tab terminal monitoring, empirical model auto-calibration, reusable Swarm Recipes, configurable subscription budgets, multi-round adversarial debate swarms, per-repo spend attribution, one-command failover proxy launches, stalled session recovery, telemetry history & ROI analytics, live A/B evaluation, proactive quota alerts, and cross-harness MCP clients.

---

## 1. Quick-Start Daily Workflow

### Install and start the local daemon (once)

On macOS, install Headrace as a background LaunchAgent (`com.headrace.gateway`) with `0600` file-based authentication, 5-minute background subscription sync, and optional macOS desktop quota alerts (`--notify-macos`):

```bash
headrace daemon install --require-auth --notify-macos
headrace daemon status
```

This creates two distinct `0600` 256-bit token files under `$HEADRACE_HOME/vault/` (default `~/.headrace/vault/`)—never embedded in plist XML—and runs the gateway in the `Aqua` session with `ProcessType=Interactive` so Keychain-backed CLI probes stay fast and responsive.

On Linux or foreground terminals, run the equivalent directly (export `HEADRACE_NOTIFY_MACOS=1` on macOS or `HEADRACE_ALERT_WEBHOOK_URL=https://...` to enable proactive alert delivery):

```bash
headrace serve --require-auth
```

Sync your installed subscriptions immediately on first boot (background auto-sync keeps them fresh every 5 minutes afterward):

```bash
headrace discover
headrace sync-local --apply
```

### Daily operator commands

| Step | Command | What it gives you |
|---|---|---|
| **Launch via failover proxy** | `headrace wrap claude` / `headrace wrap codex` | Launches Claude Code or Codex CLI pointed at the local failover gateway, auto-loading your `0600` vault bearer token into child memory only, unsetting ambient `ANTHROPIC_API_KEY`, and forwarding all trailing CLI flags verbatim (or run `eval "$(headrace env)"`). |
| **Recover stalled sessions** | `headrace handoff [--list\|--run]` | Discovers stalled Claude Code, Codex CLI, and Antigravity Brain sessions, builds `planGroup`-aware redacted failover handoff plans/capsules, or executes live continuation onto a healthy subscription (`--run --stream`). |
| **Configure plan budgets** | `headrace costs [show\|set\|reset]` | Views and edits exact monthly subscription prices (`$0–$10,000`) per account, `planGroup`, or provider in `$HEADRACE_HOME/subscription-costs.json`, updating History & ROI calculations immediately. |
| **Inspect history & ROI** | `headrace history [--days 7]` | Displays persisted telemetry history ring-buffer analytics: subscription ROI, net value saved, weekly utilization, realized/projected reset waste, peak UTC burn hours, and Unicode sparklines. |
| **Auto-calibrate routing priors** | `headrace calibrate [show\|apply\|reset]` | Aggregates real Arena, Swarm, and Spillover Ledger outcomes into empirical `p50`/`p95` latencies, win rates, and quality deltas, atomically updating `eval-overrides.json` so `routeTask()` adapts to real performance. |
| **Run reusable Swarm Recipes** | `headrace recipe <list\|show\|save\|delete\|run>` | Runs curated multi-model templates (`pr-adversarial-review`, `architecture-debate`, `incident-root-cause`, `security-audit`, `doc-spec-synthesis`) or user-saved recipes with safe single-pass `{{var}}` substitution. |
| **Monitor live (5-tab TUI)** | `headrace watch` (or `headrace top`) | Interactive 5-tab ANSI terminal cockpit (`1`–`5` tabs: All / Quotas+Runway / Burn+Repos / Alerts / Sessions+Infra; `s` sync, `a` ack alerts, `c` color, `?` keybar, `r` refresh, `q` quit, `--tab`, `--no-color`). |
| **Snapshot usage & repo spend** | `headrace usage [--by-repo] [--repo <name>]` | ASCII quota bars, runway pace badges (`[SURPLUS]`, `[ON PACE]`, `[BURN FAST]`, `[EXHAUSTED]`), reset countdowns, 24h token/USD-equivalent burn, redacted per-repo spend attribution, Spillover-Rescue savings, and active/stalled sessions. |
| **Compare models live** | `headrace arena "<prompt>"` | Cross-Model Live A/B Arena comparing 2–4 models concurrently on TTFT, wall duration, tok/s, PAYG-equivalent USD, and quota impact, with optional blind 3rd-family rubric judging (`--models`, `--accounts`, `--dry-run`, `list`, `show <id>`). |
| **Inspect & ack alerts** | `headrace alerts` | List, evaluate (`--evaluate`), filter (`--severity`, `--all`, `--resolved`), and acknowledge (`--ack <id>`, `--ack-all`) proactive quota alerts. |
| **Open Cockpit UI** | `headrace open` | Opens `http://127.0.0.1:7842/` (or the port configured in your LaunchAgent plist) in your browser and prints the auth token path when `--require-auth` is enabled. Use `--print-only` to print without launching a browser. |
| **Launch a multi-model swarm** | `headrace swarm run "<goal>" --mode debate --rounds 2` | Runs parallel `fanout` workers + Judge, multi-round blind-anonymized cross-family `debate` swarms (`--rounds 1..4`) with Judge consensus & dissent log, `dag`, or `pipeline` chains with live failover and `--dry-run` preview. |

Useful daily flags:

```bash
headrace wrap claude --resume <sessionId> -p "Continue the migration"
eval "$(headrace env --target all)"   # undo anytime with: eval "$(headrace env --unset)"
headrace handoff --list
headrace handoff --run --stream
headrace history --days 7
headrace watch --interval 10 --preset drain_first --no-color
headrace watch --gateway http://127.0.0.1:7842 --once --json
headrace usage --hours 168 --provider antigravity
headrace arena "Design idempotent Stripe webhook retries" --count 3 --dry-run
headrace alerts --evaluate --severity warning
headrace calibrate show
headrace recipe list
headrace recipe run architecture-debate --goal "Design multi-region rate limiter" --dry-run
headrace watch --tab alerts --once
headrace costs show
headrace costs set antigravity-host 250
headrace usage --by-repo --hours 168
headrace swarm run "Audit auth failover and dual-pool routing" --mode debate --rounds 2 --parallel 3 --cross-family --dry-run
```

**Typical daily loop:**
1. Glance at `headrace watch` (or `headrace usage` / `headrace alerts`) to spot any `[SURPLUS]` windows expiring soon or `[BURN FAST]` pools nearing exhaustion.
2. Point Claude Code at `ANTHROPIC_BASE_URL=http://127.0.0.1:7842` or route heavy sessions with `headrace/drain_first` so expiring subscription quota gets used before reset instead of spilling over.
3. Run `headrace arena "<prompt>"` when picking between competing model families on a tricky task, and let background auto-sync + proactive alerts keep `pool.json` and your notification channels current every 5 minutes.

---

## 2. Multi-Subscription & Dual-Pool Routing

Headrace probes your local environment with zero-PII extractors (`headrace discover` / `headrace sync-local`) and isolates plan limits at the exact scope enforced by each provider:

| Provider / Runtime | Adapter | Discovery Source | Quota & Plan-Limit Isolation |
|---|---|---|---|
| **Antigravity** (`antigravity`) | `agy_cli` | `agy usage --json` + `~/.gemini/antigravity*/brain` sessions | **Dual-pool (`gemini` + `3p`)**: separate quota windows and `(planGroup ?? provider, poolId)` plan limits. Exhausting the `3p` Claude/GPT bucket never blocks the `gemini` bucket (and vice versa). Cross-family adversarial review between `google` and `anthropic` models still works on the same account. Model effort is automatically clamped (`gemini-*` <= `xhigh`, Claude 5.5 <= `high`). |
| **Claude Max / Pro (multi-account)** (`anthropic`) | `claude_cli` | `~/.claude`, `~/.claude-account1`, `~/.claude-account2` (plus configured `configDir`) via `claude auth status --json` and bounded 512 KiB session/429 tailing | **Salted SHA-256 `planGroup` failover & native NDJSON streaming**: hashes the org/account ID into an opaque fingerprint `anthropic:sub-<12hex>` without ever storing emails or UUIDs. Separate paid subscriptions get distinct `planGroup` values and fail over cleanly; two local profile directories sharing the *same* org still respect their shared plan limit. Streams live deltas via `claude -p --output-format stream-json --verbose --include-partial-messages` with `--effort` clamping (`low\|medium\|high\|max`) and pre-first-token failover. |
| **Anthropic API** (`anthropic`) | `anthropic_compat` | Registered via local CLI (`headrace pool add --adapter anthropic_compat --api-key-env ANTHROPIC_API_KEY` or `--api-key-secret <vaultName>`) | Native Anthropic Messages API adapter supporting full tool calls, vision/images, extended `thinking`, `output_config.effort`, and prompt caching. Blocked from unprivileged HTTP Pool CRUD (same security boundary as `openai_compat`). |
| **Codex ProMax / Plus** (`openai`) | `codex_cli` | `codex app-server --stdio` (`rateLimitsByLimitId.codex`), bounded 256 KiB rollout tailing under `~/.codex/sessions`, stat-only `~/.codex/auth.json` check | Tracks 5-hour burst + weekly windows and `plan_type`. Defaults to `maxConcurrency: 1` so parallel runs do not collide on one auth file. |
| **Gemini CLI** (`google`) | `gemini_cli` | Stat-only `~/.gemini/oauth_creds.json` check + `~/.gemini/tmp/*/chats` usage scan | Runs gateway completions with a deny-all `--admin-policy` tool guard so prompts never trigger unintended local tool execution. |
| **Ollama Local** (`local`, `local_free`) | `ollama` | Loopback `GET /api/tags` (installed models) & `GET /api/ps` (loaded VRAM) at `http://127.0.0.1:11434` (or `OLLAMA_HOST`, loopback HTTP/HTTPS only) | Unlimited local fallback (`billingKind: "local_free"`). Supports OpenAI-compatible tool calls and vision models (`qwen2.5vl`, `llava`, etc.) when cloud subscriptions are throttled or offline. |

### Claude Code & Codex One-Command Failover Proxy (`headrace wrap` & `headrace env`)

Launch Claude Code or Codex CLI through your local Headrace failover gateway in one command—without copying vault token paths or colliding on ambient `ANTHROPIC_API_KEY` headers:

```bash
# One-command wrapper (forwards all trailing flags verbatim, loads 0600 vault token into child env only)
headrace wrap claude --resume abc -p "Continue the refactor"
headrace wrap --preset drain_first codex

# Or export into your current shell (reads the 0600 token file at eval time; never prints raw secrets)
eval "$(headrace env --target claude)"
eval "$(headrace env --unset)"
```

*(Manual equivalent when you prefer explicit env vars: `unset ANTHROPIC_API_KEY && ANTHROPIC_BASE_URL=http://127.0.0.1:7842 ANTHROPIC_AUTH_TOKEN="$(cat ~/.headrace/vault/gateway-auth.token)" claude`. Run `headrace connect claude-code` anytime to print a ready-to-paste snippet for your current gateway setup.)*

What Headrace v1.2.0 handles transparently on the Anthropic Messages API path:

- **Full `/v1/messages` + zero-burn `POST /v1/messages/count_tokens` parity**: Validates and serves `/v1/messages/count_tokens` locally with zero upstream quota burn, and forwards or normalizes Claude Code request features including `thinking`, `output_config.effort`, `stop_sequences`, `top_p`, `cache_control`, empty `tool_result.content: []`, plain-text `document` blocks, hashed `metadata.user_id` sticky sessions, `request-id` (`req_headrace_*`), and `stop_sequence` echo.
- **Dated & `[1m]` model aliasing + automatic failover chain (`Claude Max #1 -> Claude Max #2 -> Antigravity 3p`)**: Normalizes Claude Code short aliases (`opus`, `sonnet`, `haiku`), dated snapshots (`claude-opus-4-6-20260205`, `claude-sonnet-4-6-20260205`), and context-window suffixes (`[1m]`) into tier-matched failover candidates across independent `planGroup` Claude Max subscriptions, native `anthropic_compat` accounts, and Antigravity `3p` equivalents (`claude-opus-5-5-high`, `claude-sonnet-5-5-high`).
- **Native Claude CLI streaming with pre-first-token failover**: `ClaudeCliAdapter.completeStream()` streams incremental NDJSON partial text deltas via `claude -p --output-format stream-json --verbose --include-partial-messages` (with `--effort` clamping) and defers committing the SSE stream until the first text delta arrives—so `429`, `401`, or `529` failures on Claude Max #1 fail over cleanly to Claude Max #2 or Antigravity `3p` mid-session. *(Note: requests carrying client `tools` or `response_format` require an API-key or local server account such as `anthropic_compat`, `openai_compat`, or `ollama`.)*

### Virtual Routing Aliases & Plan-Limit Policy

Use virtual model names from any OpenAI/Anthropic client, `headrace ask`, or the Cockpit Quick-Action Drawer:

- `auto` / `headrace/balanced` — balances benchmark quality, spillover drain urgency, and burst headroom.
- `headrace/drain_first` — aggressively prioritizes `surplus_expiring` accounts/pools before reset.
- `headrace/quality_first` — picks the highest-ranked model family for the task class.
- `headrace/conserve_cost` — prefers subscriptions and `local_free` Ollama before PAYG API keys.
- `headrace/<preset>/<taskClass>` — pins both preset and task class (for example `headrace/drain_first/adversarial_code_review`).

By default (`HEADRACE_RESPECT_PLAN_LIMITS=true`), when a subscription hits a rate limit, Headrace pauses sibling subscriptions in the same `(planGroup ?? provider, poolId)` scope until reset and moves traffic to another provider, another independent `planGroup`, an API key, or local Ollama. See [SECURITY.md](../SECURITY.md#responsible-usage--provider-terms) before changing `HEADRACE_RESPECT_PLAN_LIMITS`.

---

## 3. Quota Runway Forecasting & Background Auto-Sync

### Runway Forecasting

Headrace computes a per-account (and per-pool for dual-pool accounts) runway forecast across `headrace usage`, `headrace watch`, `GET /api/usage`, the Cockpit Dashboard, and the `headrace_usage` MCP tool.

Burn velocity prefers observed `QuotaTrajectoryTracker` samples (`trajectory`, `>= 2` samples) and falls back to elapsed window consumption (`window_elapsed`, dampened when no turns occurred in the last 24h) or `idle`. Each account/pool is classified into one of four pace states:

| Pace State | CLI / UI Badge | Meaning | Recommended Action |
|---|---|---|---|
| `surplus_expiring` | `[SURPLUS]` | Projected to leave `>= 20%` unused at reset (within `<= 72h` or `<= 65%` of window duration), or `paceRatio >= 1.3` with `>= 25%` left. | Drain first with `headrace/drain_first` or move heavy batch/swarm work here before quota expires. |
| `on_pace` | `[ON PACE]` | Current burn matches remaining time-to-reset (or window just rolled over / PAYG / `local_free`). | Continue normal `balanced` routing. |
| `burning_fast` | `[BURN FAST ~<eta>]` | Projected to exhaust in `< 85%` of time until reset, or `paceRatio < 0.7` with `< 45%` left. | Conserve heavy tasks and shift traffic to the listed `shiftTargets` (other healthy pools, independent `planGroup` accounts, or Ollama). |
| `exhausted` | `[EXHAUSTED]` | `<= 2%` remaining or currently throttled (`throttled_burst` / `throttled_weekly`). | Shift traffic immediately to non-plan-limited fallback targets until reset. |

### Background Auto-Sync (`HEADRACE_AUTOSYNC_INTERVAL_MS`)

Both `headrace serve` and `headrace daemon install` run a background local telemetry sync loop so pool quotas, newly logged-in profiles, and Ollama models stay current without manual refreshes.

- **Default interval:** `300000` ms (**5 minutes**).
- **Configure via env:** `HEADRACE_AUTOSYNC_INTERVAL_MS=600000` (milliseconds; `0` disables; positive values clamp to `>= 100` ms).
- **Configure via CLI:**
  ```bash
  headrace daemon install --require-auth --autosync-interval 300   # seconds (0 disables)
  headrace serve --require-auth --autosync-interval 180
  ```
- **Inspect live status:** exposed in `GET /health`, `GET /api/telemetry/local`, `POST /api/telemetry/sync`, `headrace daemon status`, `headrace watch`, and the **Auto-Sync** pill in the Cockpit toolbar (showing `enabled`, `intervalMs`, `runsTotal`, `lastSuccessAt`, and any scrubbed `lastError`).
- **Trigger immediately:** press `S` (or click **Sync Local Now**) in the Cockpit, run `headrace sync-local --apply`, or call `POST /api/telemetry/sync` with `X-Headrace-Admin-Token`.

*(Note: isolated `--demo` and test runs disable background auto-sync by default so they never touch your live accounts.)*

---

## 4. Zero-Secret-Leak Cross-Harness MCP Setup (`headrace mcp`)

`headrace mcp` provides a local NDJSON stdio MCP bridge that keeps **zero secrets in MCP client configuration files**.

### How `headrace mcp` works

1. **Loopback-only auto-auth:** Reads the LaunchAgent plist (`host`, `port`, `--auth-token-file`) or `$HEADRACE_HOME/vault/gateway-auth.token` (falling back to `vault/gateway.token`) at runtime and sends `Authorization: Bearer ...` **only** to loopback targets (`127.0.0.1`, `localhost`, `::1`). It refuses to send local vault tokens to non-loopback URLs.
2. **Zero-downtime token rotation:** On HTTP `401`, reloads the token file from disk and retries once.
3. **Fail-closed auth vs offline fallback:**
   - `--mode auto` (default): forwards to the running local gateway; if the gateway is unreachable (`ECONNREFUSED` / network error), seamlessly falls back to direct in-process MCP execution against `$HEADRACE_HOME`. If the gateway responds `401` or `403`, it **fails closed** and never bypasses authentication via direct mode.
   - `--mode gateway`: always require the running gateway.
   - `--mode direct` (or `--standalone`): run purely in-process without contacting HTTP.
4. **Least-privilege admin separation:** By default, `headrace mcp` never loads or sends `gateway-admin.token`. Pass `--allow-live-swarms` only when you explicitly want an MCP client to launch live (non-`dryRun`) runs via `headrace_swarm_start`, `headrace_arena`, or `headrace_session_handoff` (`action: "execute"`) (attaching `X-Headrace-Admin-Token` *only* on those calls). Read-only `headrace_session_handoff` (`list`/`plan`) and `headrace_history` work without admin tokens (and offline in direct mode), while alert mutations (`headrace_alerts` with `action: "evaluate" | "ack" | "ack_all"`) and other admin calls require explicit `--allow-admin` (or `--admin-token-file <path>`) for trusted admin tooling.

Print ready-to-paste configs anytime with `headrace connect mcp-stdio` (or see [examples/mcp-client-config.json](../examples/mcp-client-config.json)).

### Client Configuration Across Harnesses

#### Antigravity (`~/.gemini/antigravity/mcp_config.json`)
```json
{
  "mcpServers": {
    "headrace": {
      "command": "headrace",
      "args": ["mcp"]
    }
  }
}
```

#### Claude Code
```bash
claude mcp add headrace -- headrace mcp
# Optional: permit live (non-dry-run) swarm execution via MCP
claude mcp add headrace -- headrace mcp --allow-live-swarms
```
Or in project `.mcp.json` / `~/.claude.json` using the same `mcpServers.headrace` JSON block above.

#### Codex CLI (`~/.codex/config.toml`)
```toml
[mcp_servers.headrace]
command = "headrace"
args = ["mcp"]
```

#### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "headrace": {
      "command": "headrace",
      "args": ["mcp"]
    }
  }
}
```

#### Gemini CLI (`~/.gemini/settings.json`)
```json
{
  "mcpServers": {
    "headrace": {
      "command": "headrace",
      "args": ["mcp"]
    }
  }
}
```

#### Authenticated Streamable HTTP Fallback

If a client cannot spawn stdio commands, export `HEADRACE_GATEWAY_TOKEN` from `$HEADRACE_HOME/vault/gateway-auth.token` in your shell and point the client at `http://127.0.0.1:7842/mcp` with `Authorization: Bearer ${HEADRACE_GATEWAY_TOKEN}` (never hardcode the raw token in JSON). See `httpFallback` in [examples/mcp-client-config.json](../examples/mcp-client-config.json).

### All 26 MCP Tools

- **Pool, Routing, Runway, History/ROI, Arena & Alerts (9):**
  - `headrace_pool_status` — Live account pool status, health states, and spillover urgency.
  - `headrace_route_task` — Explain the optimal `(account, model)` choice and score breakdown for a task.
  - `headrace_routing_trajectories` — Per-account/per-pool burn velocity and projected spillover/exhaustion ETAs.
  - `headrace_compose_goal` — Generate a typed multi-model Auto-Composer DAG for a goal.
  - `headrace_usage` — Combined local subscription/CLI token burn, Spillover-Rescue savings ledger, live quotas, active/stalled sessions, and **quota runway forecasts** with pace classification and shift recommendations (`refresh`, `windowHours`, `provider`).
  - `headrace_history` — Query the persisted zero-PII telemetry history ring buffer (`days`, `provider`, `accountId`, `includeSeries`, `maxSeriesPoints`) for deduplicated subscription ROI, net value saved, weekly utilization, reset waste, peak UTC burn hours, and downsampled quota sparklines (works live and offline).
  - `headrace_local_telemetry` — Live zero-PII local subscription & Ollama telemetry snapshot plus `autoSync` status.
  - `headrace_arena` — Run or dry-run a Cross-Model Live A/B Arena across 2–4 models concurrently with TTFT, latency, tok/s, USD equivalent, quota impact, and optional blind 3rd-family rubric judging (`prompt`, `models`, `accounts`, `count`, `taskClass`, `preset`, `weight`, `judge`, `judgeModel`, `dryRun`; live runs require admin scope / `--allow-live-swarms`).
  - `headrace_alerts` — List, evaluate, or acknowledge proactive quota alerts (`action: list|evaluate|ack|ack_all`, `status`, `severity`, `evaluate`, `alertId`/`ackAlertId`, `limit`; read-only `list` works with Bearer auth, mutations require admin scope / `--allow-admin`).
- **Swarms, Session Recovery & Host Infrastructure (6):**
  - `headrace_swarm_start` — Launch or dry-run a `fanout`, `dag`, or `pipeline` multi-model swarm (live execution requires admin scope / `--allow-live-swarms`).
  - `headrace_swarm_status` — Poll status, worker outputs, and synthesis for a swarm run.
  - `headrace_session_handoff` — Discover stalled Claude Code, Codex CLI, and Antigravity Brain sessions, build redacted `planGroup`-aware failover handoff plans/capsules (`action: "list" | "plan"`, works live and offline), or execute a live continuation onto a healthy replacement subscription (`action: "execute"`, admin-gated / `--allow-live-swarms`).
  - `headrace_session_radar` — Detect stalled Claude Code / Codex sessions and suggest handoff targets.
  - `headrace_infra_health` — Cross-harness CLI, `agswitch`, `work-radar`, `agent-sync`, daemon, and host headroom matrix.
  - `headrace_host_headroom` — Live sanitized host RAM, swap, disk, and load admission report.
- **Savings & Ledger Integrity (2):**
  - `headrace_spillover_savings` — Spillover-Rescue Savings Ledger totals and per-account avoided PAYG spend.
  - `headrace_savings_audit` — Independent integrity audit of the persisted spillover ledger.
- **Hive Blackboard, Memory & Coordination (9):**
  - `headrace_memory_query` — Hybrid RRF (BM25 + char n-gram fuzzy + graph + MMR) search over repo blackboard & consolidated memory.
  - `headrace_blackboard_post` — Post a typed working-memory record (`fact`, `decision`, `interface_contract`, `failed_attempt`, etc.).
  - `headrace_blackboard_read` — List active blackboard records for a workspace.
  - `headrace_handoff_capsule` — Compile a bounded failover resume capsule for a stalled session or goal.
  - `headrace_memory_consolidate` — Consolidate blackboard items via zero-token rules or expiring spillover surplus.
  - `headrace_hive_claim` — Claim a cooperative TTL scope lease (`exclusive_write` / `shared_read`).
  - `headrace_hive_release` — Release an active cooperative scope lease.
  - `headrace_hive_signal` — Emit a bounded delta coordination signal (`blocker`, `contract_ready`, `file_conflict`, etc.).
  - `headrace_hive_poll` — Pull unread peer coordination signals and active leases since a sequence number.

---

## 5. Cross-Model Live A/B Arena (`headrace arena`)

Use the Live A/B Arena to pit 2–4 models against each other on the exact same prompt and compare speed, quality, dollar-equivalent cost, and quota burn side by side.

### CLI Usage

```bash
# Dry-run contestant selection across 3 distinct model families (zero upstream calls)
headrace arena "Design an idempotent Stripe webhook processor" --count 3 --dry-run

# Live A/B run with automatic cross-family contestants + blind 3rd-family rubric judge
headrace arena "Audit this concurrency pattern for race conditions" --count 3 --class adversarial_code_review

# Pin explicit models or specific accounts/pools (accountId:poolId)
headrace arena "Write a minimal TypeScript LRU cache" \
  --models claude-opus-4-6,gpt-5.3-codex,gemini-2.5-pro \
  --judge-model gemini-2.5-pro

headrace arena "Summarize our quarterly auth incident" \
  --accounts agy-primary:gemini,agy-primary:3p,my-codex \
  --no-judge --full

# Delegate to the running gateway, list history, or inspect a past run
headrace arena "Compare SQLite WAL vs Postgres advisory locks" --gateway http://127.0.0.1:7842
headrace arena list --limit 10
headrace arena show <arenaId> --full
```

### How Scoring, Blind Judging & Persistence Work

- **Live telemetry per contestant:** Measures **TTFT** (time to first token), wall duration, **tokens/sec**, PAYG-equivalent USD, avoided PAYG savings, and before/after per-pool quota impact (respecting `RequestPacer`, `QuotaReservationBook`, and `TrustTier` / `--zero-retention` gates).
- **Prompt-injection-hardened blind cross-family judge:** Enabled by default (`--judge`; opt out with `--no-judge`) whenever at least 2 contestants succeed. Outputs are shuffled into anonymized labels (`Candidate A..D`) and scored on a structured rubric by a judge from a **3rd model family** whenever available (or `--judge-model <m>`).
- **Three crowned winners:** Summarizes **Fastest** (lowest latency/TTFT), **Best Quality** (blind rubric winner), and **Best Quota Value** (highest quality per quota/cost impact).
- **Atomic `0600` persistence & HTTP/MCP APIs:** Persists up to 50 recent runs under `$HEADRACE_HOME/state/arenas.json` (max 4 concurrent live arenas on the gateway). Accessible via `POST /api/arena` (admin-gated for live runs; `dryRun: true` allowed with Bearer auth), `GET /api/arena`, `GET /api/arena/:id`, MCP tool **`headrace_arena`**, and the Cockpit Arena card (`6`) or Quick-Action Drawer **Arena** tab (`K` / `Cmd+K`).

---

## 6. Proactive Quota Alerting Engine (`headrace alerts`)

Headrace continuously evaluates your `PoolRunwayReport` after every background `autoSyncNow()` and `probePoolNow()` cycle and tracks stateful alert episodes so you catch expiring surplus and imminent lockouts before they interrupt a session.

### Alert Kinds & Default Thresholds

Each alert is deduplicated by episode key (`accountId:poolId:windowKind`), persisted atomically (`0600`) in `$HEADRACE_HOME/state/alerts.json`, and uses a 1-hour anti-flap re-emit cooldown inside the same reset window:

| Alert Kind | Severity | Default Trigger | Override Env / CLI Flag |
|---|---|---|---|
| `low_quota_warning` | `warning` | Remaining quota `<= 20%` | `HEADRACE_ALERT_WARN_PERCENT` / `--warn <1..99>` |
| `low_quota_critical` | `critical` | Remaining quota `<= 5%` (or burning fast with `<= 2h` runway) | `HEADRACE_ALERT_CRITICAL_PERCENT` / `--critical <0..98>` |
| `quota_exhausted` | `critical` | Remaining quota `<= 2%` or throttled (`throttled_burst` / `throttled_weekly`) | — |
| `surplus_expiring` | `info` | Resets within `<= 18h` with `>= 25%` still unused | `HEADRACE_ALERT_SURPLUS_HOURS` (`--surplus-hours <1..168>`) & `HEADRACE_ALERT_SURPLUS_MIN_PERCENT` |
| `reset_recovered` | `info` | Previously warned/exhausted window rolled over and recovered | `HEADRACE_ALERT_REEMIT_COOLDOWN_MS` (anti-flap cooldown, default `3600000` ms) |

### CLI, HTTP & Real-Time SSE

```bash
headrace alerts                                  # List open (active + acknowledged) alerts
headrace alerts --evaluate                       # Run a fresh runway evaluation and persist transitions
headrace alerts --severity critical              # Filter by info | warning | critical
headrace alerts --all                            # Include resolved history (or --resolved for history only)
headrace alerts --ack <alertId>                  # Acknowledge a single alert
headrace alerts --ack-all                        # Acknowledge all active alerts
headrace alerts --gateway http://127.0.0.1:7842  # Query or mutate alerts on the live daemon
```

- **Gateway routes:** `GET /api/alerts` (filters: `status`, `severity`, `limit`), `POST /api/alerts/evaluate` (admin-gated), `POST /api/alerts/:id/ack` (admin-gated), `POST /api/alerts/ack-all` (admin-gated), and **`GET /api/alerts/events` (SSE)**.
- **SSE streaming:** Sends an immediate `alert_snapshot` frame, streams `alert_triggered`, `alert_escalated`, `alert_recovered`, `alert_resolved`, and `alert_acknowledged` transitions with `Last-Event-ID` / `?sinceSeq=` replay (200-event ring buffer), 15s keepalive comments, 64-subscriber cap, and 256 KiB per-subscriber backpressure eviction.
- **MCP:** Use **`headrace_alerts`** (`action: "list" | "evaluate" | "ack" | "ack_all"`). Read-only `list` works with standard Bearer auth; mutations require admin scope (`--allow-admin`).

### Opt-In Notification Channels (macOS & SSRF-Hardened Webhook)

Both outbound notifiers are **disabled by default** and fire only on actionable new/escalated transitions:

- **macOS Desktop Notifications (`--notify-macos`):** Enable when installing the LaunchAgent (`headrace daemon install --require-auth --notify-macos`, which sets `HEADRACE_NOTIFY_MACOS=1` in the plist) or by exporting `HEADRACE_NOTIFY_MACOS=1` before `headrace serve`. Headrace invokes `/usr/bin/osascript` directly (`shell: false`, 3s timeout) using `on run argv` positional arguments—**zero AppleScript string interpolation**, with control characters, secrets, and local paths scrubbed and capped to 160 characters.
- **SSRF-Hardened Webhook (`HEADRACE_ALERT_WEBHOOK_URL`):** Export an `https://` URL (or loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]` for local receivers) before starting the gateway. Headrace enforces strict SSRF validation before sending: rejects embedded credentials, non-loopback plaintext HTTP, redirects (`redirect: "error"`), cloud metadata hosts (`169.254.169.254`, `metadata.google.internal`, `*.internal`), RFC1918/CGNAT/link-local/multicast IPv4, IPv4-mapped IPv6, and IPv6 ULA (`fc00::/7`) ranges; caps delivery to **10 requests/minute** with a 5s timeout; and discards response bodies immediately.

---

## 7. Cockpit Dashboard Shortcuts & Security Model

Open the Cockpit anytime with `headrace open` (`http://127.0.0.1:7842/`). The top toolbar shows the live **Auto-Sync status pill**, active `agswitch` and Claude profile badges, a live **Quota Alerts** banner (driven by `/api/alerts/events` SSE), one-click **Sync Local Now**, and section jump chips.

### Keyboard Shortcuts

Single-key shortcuts are automatically ignored while typing inside text inputs, textareas, or selects (`Cmd/Ctrl+K` and `Esc` work everywhere):

| Shortcut | Action |
|---|---|
| `K` or `Cmd+K` (`Ctrl+K`) | Toggle the **Quick-Action Drawer** with four tabs: **Ask** (routed prompt + `X-Headrace-*` provenance), **Route** (explain decision), **Swarm** (launch/dry-run directly into Mission Control SSE), and **Arena** (launch/dry-run a Cross-Model Live A/B Arena). |
| `R` | Refresh all Cockpit panels (infra, telemetry, usage/runway, alerts, arena, pool, swarms, hive). |
| `S` | **Sync Local Now** (`POST /api/telemetry/sync`; scrolls to the auth/admin unlock bar if locked). |
| `1` – `8` | Jump smoothly to sections: `1` Live Telemetry, `2` Usage & Runway, `3` Swarm Mission Control, `4` Reservoir Pool, `5` Hive Memory, `6` Live A/B Arena, `7` Quota Alerts, `8` Telemetry History & Subscription ROI. |
| `?` | Toggle the inline Keyboard Shortcuts reference bar. |
| `Esc` | Close the Quick-Action Drawer or Shortcuts help bar. |

### Security Model

- **`0600` vault tokens, never in plists or configs:** `headrace daemon install --require-auth` generates two distinct 256-bit hex files under `$HEADRACE_HOME/vault/` (`0700` dir, `0600` files, atomic `O_EXCL | O_NOFOLLOW` writes, `timingSafeEqual` verification):
  - `vault/gateway-auth.token` — Bearer token for Cockpit unlock, `/v1/*`, `/api/*` reads, `/api/alerts/events` SSE, and `/mcp`.
  - `vault/gateway-admin.token` — `X-Headrace-Admin-Token` for pool mutations, `POST /api/telemetry/sync`, live swarm & arena execution, and alert `evaluate`/`ack` mutations.
- **Loopback-only auto-auth & DNS-rebinding guards:** The gateway binds strictly to `127.0.0.1` by default and enforces `Host`, `Origin`, and `Sec-Fetch-Site` checks on every route. `headrace mcp`, `headrace watch`, `headrace arena`, and `headrace open` only auto-discover local vault token files for loopback URLs and refuse to send vault tokens to non-loopback hosts.
- **In-memory-only Cockpit unlock:** With `--require-auth`, loopback `GET /` serves a zero-data, zero-`innerHTML` static shell with strict CSP and `X-Frame-Options: DENY`. Tokens pasted into the unlock inputs live strictly in JS memory (never `localStorage`, `sessionStorage`, cookies, or URLs) and are cleared—along with rendered dashboard data—on **Lock Session** or `401`.
- **Least-privilege admin separation:** Holding `gateway-auth.token` (for inference or default `headrace mcp`) does not grant pool mutation, live swarm/arena execution, or alert mutation authority. Even with `gateway-admin.token`, HTTP pool endpoints reject raw secrets, `openai_compat` and `anthropic_compat` URL/credential bindings, and `zeroDataRetention: true` mutations (host CLI only).
- **Zero PII, zero secret leaks & SSRF-hardened alerting:** Telemetry probes whitelist safe fields only, use stat-only checks for `~/.codex/auth.json` and `~/.gemini/oauth_creds.json`, hash Claude org IDs into salted SHA-256 `planGroup` fingerprints, scrub secret patterns and local paths from error messages/logs, isolate CLI subprocess environments, pass macOS notification text exclusively via `osascript` `on run argv`, and block private/metadata/redirect webhook targets. See [SECURITY.md](../SECURITY.md) for the full threat model.

---

## 8. Troubleshooting & Daemon Operations

### Daemon Lifecycle Cheat Sheet

```bash
headrace daemon status                    # LaunchAgent PID, health latency, auto-sync & macOS notify status, Cockpit URL, token paths
headrace daemon logs --lines 100          # Tail $HEADRACE_HOME/logs/gateway.log
headrace daemon restart                   # Restart com.headrace.gateway cleanly
headrace daemon stop                      # Stop LaunchAgent without removing plist
headrace daemon start                     # Start installed LaunchAgent
headrace daemon uninstall                 # Unload and remove ~/Library/LaunchAgents/com.headrace.gateway.plist
```

To change port, probe cadence, auto-sync cadence, or macOS notifications, re-run `install` (preserves existing `0600` token files):

```bash
headrace daemon install --require-auth --port 7842 --probe-interval 300 --autosync-interval 300 --notify-macos
```

### Common Issues & Fixes

- **MCP client receives HTTP `401` or `403`:**
  - Confirm the daemon is running and inspect token paths with `headrace daemon status`.
  - Ensure `$HEADRACE_HOME/vault/gateway-auth.token` is a regular `0600` file (`chmod 600 ~/.headrace/vault/gateway-auth.token`).
  - If `headrace_swarm_start` or `headrace_arena` returns `403` on a live run, either pass `"dryRun": true` or opt into `"args": ["mcp", "--allow-live-swarms"]`. If `headrace_alerts` returns `403` on `evaluate`/`ack`/`ack_all`, opt into `--allow-admin` (or acknowledge via `headrace alerts --ack-all` in your terminal). By design, `headrace mcp` fails closed on `401`/`403` rather than bypassing gateway auth.
- **macOS alert notifications are not appearing:**
  - Verify `notifyMacOs` is enabled in `headrace daemon status`, or re-run `headrace daemon install --require-auth --notify-macos`.
  - Check macOS **System Settings -> Notifications -> Script Editor** is allowed, and trigger a manual check with `headrace alerts --evaluate --gateway http://127.0.0.1:7842`.
- **Alert webhook rejected at startup:**
  - `HEADRACE_ALERT_WEBHOOK_URL` must use `https://` (or loopback `http://127.0.0.1` / `localhost` / `[::1]`) with no embedded credentials and no RFC1918, link-local, or cloud metadata IP/hostnames.
- **Cockpit shows `Locked — unlock with Bearer token above` or `Sync Local Now` prompts for admin unlock:**
  - Unlock the Cockpit with `vault/gateway-auth.token`, then unlock Pool Admin with `vault/gateway-admin.token` (or run `headrace sync-local --apply` from your terminal).
- **An account shows `UNAUTH`, `auth_expired`, or `circuit_open`:**
  - Inspect health details with `headrace auth health` and `headrace auth status`.
  - Re-authenticate the official CLI (`agy login`, `claude`, `codex login`, `gemini`) or run `headrace auth login <accountId>` / `headrace auth reset <accountId>`, then run `headrace sync-local --apply`.
- **Slow or timing-out Antigravity / Claude probes in background daemon:**
  - If your plist was generated by v0.9.0 (`ProcessType=Background`), re-run `headrace daemon install --require-auth` to upgrade to `ProcessType=Interactive` + `LimitLoadToSessionType=Aqua` with 15s `agy` and 12s `claude` probe timeouts.
- **Gateway unreachable or port `7842` already in use:**
  - Check `headrace ping` and `headrace daemon logs --lines 50`. To move ports, run `headrace daemon install --require-auth --port 7843`; `headrace open`, `headrace mcp`, `headrace arena`, and `headrace watch` automatically pick up the updated plist port.
- **Ollama models not listed:**
  - Confirm `ollama serve` is reachable on `http://127.0.0.1:11434/api/tags` (or pass `--ollama-url` / set `OLLAMA_HOST` to a loopback HTTP or HTTPS endpoint).
- **Full environment diagnostic:**
  - Run `headrace infra` (CLIs, `agswitch`, `work-radar`, `agent-sync`, LaunchAgent, APFS disk/RAM/swap headroom) and `headrace doctor` (Docker/Colima, KVM, Xcode `simctl`, `adb`, Playwright, FFmpeg, `agy`, live Ollama, global CLI on `PATH`).
