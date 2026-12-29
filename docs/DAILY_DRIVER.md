# Headrace Daily Driver Handbook

An operator guide for running Headrace v1.0.0 day to day across multiple AI subscriptions, local models, terminal workflows, and cross-harness MCP clients.

---

## 1. Quick-Start Daily Workflow

### Install and start the local daemon (once)

On macOS, install Headrace as a background LaunchAgent (`com.headrace.gateway`) with `0600` file-based authentication and 5-minute background subscription sync:

```bash
headrace daemon install --require-auth
headrace daemon status
```

This creates two distinct `0600` 256-bit token files under `$HEADRACE_HOME/vault/` (default `~/.headrace/vault/`)—never embedded in plist XML—and runs the gateway in the `Aqua` session with `ProcessType=Interactive` so Keychain-backed CLI probes stay fast and responsive.

On Linux or foreground terminals, run the equivalent directly:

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
| **Monitor live** | `headrace watch` (or `headrace top`) | 6-panel ANSI terminal dashboard: subscriptions & dual-pool bars, Ollama VRAM, quota runway advisories, 6-class Best Model matrix, daemon/auto-sync/host infra health, and recent routing/swarm events (`r` refresh, `q` quit). |
| **Snapshot usage & runway** | `headrace usage` | ASCII quota bars, runway pace badges (`[SURPLUS]`, `[ON PACE]`, `[BURN FAST]`, `[EXHAUSTED]`), reset countdowns, 24h token/USD-equivalent burn, Spillover-Rescue savings, and active/stalled sessions. |
| **Open Cockpit UI** | `headrace open` | Opens `http://127.0.0.1:7842/` (or the port configured in your LaunchAgent plist) in your browser and prints the auth token path when `--require-auth` is enabled. Use `--print-only` to print without launching a browser. |
| **Launch a multi-model swarm** | `headrace swarm run "<goal>" --mode fanout --cross-family` | Runs parallel workers across distinct model families (plus a Synthesizer/Judge), `dag`, or `pipeline` chains with live failover and `--dry-run` preview. |

Useful `watch` / `usage` flags:

```bash
headrace watch --interval 10 --preset drain_first
headrace watch --gateway http://127.0.0.1:7842 --once --json
headrace usage --hours 168 --provider antigravity
headrace swarm run "Audit auth failover and dual-pool routing" --mode fanout --parallel 3 --cross-family --dry-run
```

**Typical daily loop:**
1. Glance at `headrace watch` (or `headrace usage`) to spot any `[SURPLUS]` windows expiring soon or `[BURN FAST]` pools nearing exhaustion.
2. Route heavy implementation or review sessions with `headrace/drain_first` (or let `headrace/balanced` / Auto-Composer pick) so expiring subscription quota gets used before reset instead of spilling over.
3. Let background auto-sync keep `pool.json` updated every 5 minutes and check `headrace radar` (or Cockpit Active & Stalled Sessions) whenever a long CLI loop stalls.

---

## 2. Multi-Subscription & Dual-Pool Routing

Headrace probes your local environment with zero-PII extractors (`headrace discover` / `headrace sync-local`) and isolates plan limits at the exact scope enforced by each provider:

| Provider / Runtime | Adapter | Discovery Source | Quota & Plan-Limit Isolation |
|---|---|---|---|
| **Antigravity** (`antigravity`) | `agy_cli` | `agy usage --json` + `~/.gemini/antigravity*/brain` sessions | **Dual-pool (`gemini` + `3p`)**: separate quota windows and `(planGroup ?? provider, poolId)` plan limits. Exhausting the `3p` Claude/GPT bucket never blocks the `gemini` bucket (and vice versa). Cross-family adversarial review between `google` and `anthropic` models still works on the same account. Model effort is automatically clamped (`gemini-*` <= `xhigh`, Claude 5.5 <= `high`). |
| **Claude Max / Pro (multi-account)** (`anthropic`) | `claude_cli` | `~/.claude`, `~/.claude-account1`, `~/.claude-account2` (plus configured `configDir`) via `claude auth status --json` and bounded 512 KiB session/429 tailing | **Salted SHA-256 `planGroup` failover**: hashes the org/account ID into an opaque fingerprint `anthropic:sub-<12hex>` without ever storing emails or UUIDs. Separate paid subscriptions get distinct `planGroup` values and fail over cleanly; two local profile directories sharing the *same* org still respect their shared plan limit. |
| **Codex ProMax / Plus** (`openai`) | `codex_cli` | `codex app-server --stdio` (`rateLimitsByLimitId.codex`), bounded 256 KiB rollout tailing under `~/.codex/sessions`, stat-only `~/.codex/auth.json` check | Tracks 5-hour burst + weekly windows and `plan_type`. Defaults to `maxConcurrency: 1` so parallel runs do not collide on one auth file. |
| **Gemini CLI** (`google`) | `gemini_cli` | Stat-only `~/.gemini/oauth_creds.json` check + `~/.gemini/tmp/*/chats` usage scan | Runs gateway completions with a deny-all `--admin-policy` tool guard so prompts never trigger unintended local tool execution. |
| **Ollama Local** (`local`, `local_free`) | `ollama` | Loopback `GET /api/tags` (installed models) & `GET /api/ps` (loaded VRAM) at `http://127.0.0.1:11434` (or `OLLAMA_HOST`, loopback HTTP/HTTPS only) | Unlimited local fallback (`billingKind: "local_free"`). Supports OpenAI-compatible tool calls and vision models (`qwen2.5vl`, `llava`, etc.) when cloud subscriptions are throttled or offline. |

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
4. **Least-privilege admin separation:** By default, `headrace mcp` never loads or sends `gateway-admin.token`. Pass `--allow-live-swarms` only when you explicitly want an MCP client to start non-`dryRun` swarms via `headrace_swarm_start` (attaching `X-Headrace-Admin-Token` *only* on those calls). Use `--allow-admin` or `--admin-token-file <path>` only for trusted admin tooling.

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

### All 22 MCP Tools

- **Pool, Routing & Runway Forecasting (6):**
  - `headrace_pool_status` — Live account pool status, health states, and spillover urgency.
  - `headrace_route_task` — Explain the optimal `(account, model)` choice and score breakdown for a task.
  - `headrace_routing_trajectories` — Per-account/per-pool burn velocity and projected spillover/exhaustion ETAs.
  - `headrace_compose_goal` — Generate a typed multi-model Auto-Composer DAG for a goal.
  - `headrace_usage` — Combined local subscription/CLI token burn, Spillover-Rescue savings ledger, live quotas, active/stalled sessions, and **quota runway forecasts** with pace classification and shift recommendations (`refresh`, `windowHours`, `provider`).
  - `headrace_local_telemetry` — Live zero-PII local subscription & Ollama telemetry snapshot plus `autoSync` status.
- **Swarms, Sessions & Host Infrastructure (5):**
  - `headrace_swarm_start` — Launch or dry-run a `fanout`, `dag`, or `pipeline` multi-model swarm (live execution requires admin scope / `--allow-live-swarms`).
  - `headrace_swarm_status` — Poll status, worker outputs, and synthesis for a swarm run.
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

## 5. Cockpit Dashboard Shortcuts & Security Model

Open the Cockpit anytime with `headrace open` (`http://127.0.0.1:7842/`). The top toolbar shows the live **Auto-Sync status pill**, active `agswitch` and Claude profile badges, one-click **Sync Local Now**, and section jump chips.

### Keyboard Shortcuts

Single-key shortcuts are automatically ignored while typing inside text inputs, textareas, or selects (`Cmd/Ctrl+K` and `Esc` work everywhere):

| Shortcut | Action |
|---|---|
| `K` or `Cmd+K` (`Ctrl+K`) | Toggle the **Quick-Action Drawer** with three tabs: **Ask** (routed prompt + `X-Headrace-*` provenance), **Route** (explain decision), and **Swarm** (launch/dry-run directly into Mission Control SSE). |
| `R` | Refresh all Cockpit panels (infra, telemetry, usage/runway, pool, swarms, hive). |
| `S` | **Sync Local Now** (`POST /api/telemetry/sync`; scrolls to the auth/admin unlock bar if locked). |
| `1` – `5` | Jump smoothly to sections: `1` Live Telemetry, `2` Usage & Runway, `3` Swarm Mission Control, `4` Reservoir Pool, `5` Hive Memory. |
| `?` | Toggle the inline Keyboard Shortcuts reference bar. |
| `Esc` | Close the Quick-Action Drawer or Shortcuts help bar. |

### Security Model

- **`0600` vault tokens, never in plists or configs:** `headrace daemon install --require-auth` generates two distinct 256-bit hex files under `$HEADRACE_HOME/vault/` (`0700` dir, `0600` files, atomic `O_EXCL | O_NOFOLLOW` writes, `timingSafeEqual` verification):
  - `vault/gateway-auth.token` — Bearer token for Cockpit unlock, `/v1/*`, `/api/*` reads, and `/mcp`.
  - `vault/gateway-admin.token` — `X-Headrace-Admin-Token` for pool mutations, `POST /api/telemetry/sync`, and live swarm execution.
- **Loopback-only auto-auth & DNS-rebinding guards:** The gateway binds strictly to `127.0.0.1` by default and enforces `Host`, `Origin`, and `Sec-Fetch-Site` checks on every route. `headrace mcp`, `headrace watch`, and `headrace open` only auto-discover local vault token files for loopback URLs and refuse to send vault tokens to non-loopback hosts.
- **In-memory-only Cockpit unlock:** With `--require-auth`, loopback `GET /` serves a zero-data, zero-`innerHTML` static shell with strict CSP and `X-Frame-Options: DENY`. Tokens pasted into the unlock inputs live strictly in JS memory (never `localStorage`, `sessionStorage`, cookies, or URLs) and are cleared—along with rendered dashboard data—on **Lock Session** or `401`.
- **Least-privilege admin separation:** Holding `gateway-auth.token` (for inference or default `headrace mcp`) does not grant pool mutation or live swarm execution authority. Even with `gateway-admin.token`, HTTP pool endpoints reject raw secrets, `openai_compat` URL/credential bindings, and `zeroDataRetention: true` mutations (host CLI only).
- **Zero PII & zero secret leaks:** Telemetry probes whitelist safe fields only, use stat-only checks for `~/.codex/auth.json` and `~/.gemini/oauth_creds.json`, hash Claude org IDs into salted SHA-256 `planGroup` fingerprints, scrub secret patterns and local paths from error messages/logs, and isolate CLI subprocess environments. See [SECURITY.md](../SECURITY.md) for the full threat model.

---

## 6. Troubleshooting & Daemon Operations

### Daemon Lifecycle Cheat Sheet

```bash
headrace daemon status                    # LaunchAgent PID, health latency, auto-sync status, Cockpit URL, token paths
headrace daemon logs --lines 100          # Tail $HEADRACE_HOME/logs/gateway.log
headrace daemon restart                   # Restart com.headrace.gateway cleanly
headrace daemon stop                      # Stop LaunchAgent without removing plist
headrace daemon start                     # Start installed LaunchAgent
headrace daemon uninstall                 # Unload and remove ~/Library/LaunchAgents/com.headrace.gateway.plist
```

To change port, probe cadence, or auto-sync cadence, re-run `install` (preserves existing `0600` token files):

```bash
headrace daemon install --require-auth --port 7842 --probe-interval 300 --autosync-interval 300
```

### Common Issues & Fixes

- **MCP client receives HTTP `401` or `403`:**
  - Confirm the daemon is running and inspect token paths with `headrace daemon status`.
  - Ensure `$HEADRACE_HOME/vault/gateway-auth.token` is a regular `0600` file (`chmod 600 ~/.headrace/vault/gateway-auth.token`).
  - If `headrace_swarm_start` returns `403` on a live swarm, either pass `"dryRun": true` or opt into `"args": ["mcp", "--allow-live-swarms"]`. By design, `headrace mcp` fails closed on `401`/`403` rather than bypassing gateway auth.
- **Cockpit shows `Auto-Sync: locked` or `Sync Local Now` prompts for admin unlock:**
  - Unlock the Cockpit with `vault/gateway-auth.token`, then unlock Pool Admin with `vault/gateway-admin.token` (or run `headrace sync-local --apply` from your terminal).
- **An account shows `UNAUTH`, `auth_expired`, or `circuit_open`:**
  - Inspect health details with `headrace auth health` and `headrace auth status`.
  - Re-authenticate the official CLI (`agy login`, `claude`, `codex login`, `gemini`) or run `headrace auth login <accountId>` / `headrace auth reset <accountId>`, then run `headrace sync-local --apply`.
- **Slow or timing-out Antigravity / Claude probes in background daemon:**
  - If your plist was generated by v0.9.0 (`ProcessType=Background`), re-run `headrace daemon install --require-auth` to upgrade to `ProcessType=Interactive` + `LimitLoadToSessionType=Aqua` with 15s `agy` and 12s `claude` probe timeouts.
- **Gateway unreachable or port `7842` already in use:**
  - Check `headrace ping` and `headrace daemon logs --lines 50`. To move ports, run `headrace daemon install --require-auth --port 7843`; `headrace open`, `headrace mcp`, and `headrace watch` automatically pick up the updated plist port.
- **Ollama models not listed:**
  - Confirm `ollama serve` is reachable on `http://127.0.0.1:11434/api/tags` (or pass `--ollama-url` / set `OLLAMA_HOST` to a loopback HTTP or HTTPS endpoint).
- **Full environment diagnostic:**
  - Run `headrace infra` (CLIs, `agswitch`, `work-radar`, `agent-sync`, LaunchAgent, APFS disk/RAM/swap headroom) and `headrace doctor` (Docker/Colima, KVM, Xcode `simctl`, `adb`, Playwright, FFmpeg, `agy`, live Ollama, global CLI on `PATH`).
