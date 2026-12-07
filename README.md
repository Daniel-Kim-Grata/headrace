# Headrace

**Pool every AI subscription and API plan you pay for. Route work by quota-reset urgency and live benchmarks so zero paid capacity expires unused. Execute multi-agent workflows inside workload-matched QA and runtime sandboxes.**

> In hydropower engineering, a **headrace** channels water from multiple upstream reservoirs into working turbines at optimal pressure so zero capacity spills over unused.
> **Headrace** does the same for AI engineering capacity.

---

## Why Headrace Exists

Heavy AI builders routinely pay for overlapping plans — Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local models — and hit two opposite walls every week:

1. **Mid-task throttling (`429`) & flaky auth**: Long agent loops slam into rolling 5-hour caps, collide on concurrent OAuth token refreshes, or stall silently overnight on expired sessions.
2. **Spillover waste**: Another subscription resets its weekly quota in 3 days with **100% usage still sitting untouched**.
3. **Single-model blind spots & unsafe local execution**: Most routers just round-robin HTTP requests. They don't know *which* connected model family excels at backend refactors vs visual QA vs security review, and they execute untrusted agent code directly on your laptop next to your SSH keys and OAuth tokens.

Headrace combines four layers into one clean, local-first, open-source platform:

1. **Zero-Spillover, Reset-Aware Quota Router**: Models every account's multi-horizon clocks (5-hour burst, 7-day weekly, 30-day billing/credits). If `codex-pro-2` has 100% weekly quota remaining and resets in 3 days (`2.33x` drain urgency), Headrace actively prioritizes draining it before expiry — while conserving accounts that are burning ahead of pace.
2. **Auto-Composer (Benchmark-Driven Multi-Agent DAGs)**: Inspects *which* subscriptions you actually have connected, maps sub-tasks to live capability benchmarks (recalibrated by your own repo's verified pass/fail outcomes), splits goals into typed DAGs, and **automatically enforces cross-family adversarial review** (e.g., Codex implements -> Claude audits).
3. **Single-Writer Auth Broker & 7-State Health FSM**: Isolates every account in its own `0700` vault home, serializes OAuth refreshes to eliminate refresh storms, reads quota with **zero-token telemetry**, dampens provider-wide `529` outages, and generates portable **Handoff Checkpoints** for mid-task failover without burning logical retry attempts.
4. **Workload-Matched Execution Sandboxes (Tiers 0–5) & Human-Grade QA**: Matches each sub-task to the right isolation tier — from `<50ms` Tier 0 worktree runs (scrubbed env + private `$HOME` on the host; trusted commands only, not an OS sandbox in v0.2) to Firecracker/VZ MicroVMs for backend CI/CD, multi-persona Playwright VMs with full **QA Evidence Packs** (video, HAR, console, WCAG a11y, visual diffs), warm iOS Simulator / Android AVD mobile pools, and dedicated GPU creative render workers.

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

### 5. Launch the local OpenAI + Anthropic Gateway & Reservoir Dashboard

```bash
npm run headrace -- serve --port 7842
```

- Open **`http://127.0.0.1:7842`** for the interactive Reservoir Dashboard, Routing Simulator, and Auto-Composer DAG Visualizer.
- Point any **OpenAI-compatible** non-streaming client/SDK at **`http://127.0.0.1:7842/v1`** (`POST /v1/chat/completions`, `GET /v1/models`).
- Point **Anthropic Messages API** non-streaming clients (`stream: false`) at **`http://127.0.0.1:7842`** (`POST /v1/messages`) — both protocols share the same spillover router, automatic `429`/`401`/`529` failover, pacing, ZDR gates, and `X-Headrace-*` provenance headers (SSE streaming is planned for v0.3).

### 6. Run Tier 0/1 verification & Session Radar

```bash
# Run a scrubbed check and emit a SHA-256 verified QA Evidence Pack
npm run headrace -- verify --tier 0 -- node -e "console.log('verified')"

# Scan local Claude Code / Codex sessions for 429 or auth stalls + surplus handoff recommendations
npm run headrace -- radar
```

---

## Current Status (v0.2.0 Shipped vs Roadmap)

| Layer | v0.2.0 (Shipped Today) | Roadmap (v0.3–v0.4) |
|---|---|---|
| **Spillover & Reset-Urgency Router** | Multi-horizon math, 4 presets, sticky cache affinity, ZDR/regulated gates, online Bayesian recalibration | Automated historical spillover-rescue savings ledger |
| **Auth Reliability & Live CLI Adapters** | 7-state FSM, single-flight + cross-process vault locks, active `RequestPacer`, typed error classifier, outage dampening, Handoff Checkpoints, isolated-vault `CodexCliAdapter` (with zero-burn `app-server` probe), `ClaudeCliAdapter`, `GeminiCliAdapter`, `OpenAICompatibleAdapter` | OS Keychain / SecretService vault envelope encryption, interactive `headrace auth login` terminal wizard |
| **Auto-Composer & Live DAG Runner** | Pool inventory, 6 Workflow Packs, topological DAG planning, cross-family adversarial review, `executeComposedPlan` live runner with mid-DAG replanning & SHA-256 human approval gates | Persistent resumable DAG state across daemon restarts |
| **Sandboxes & Human-Grade QA** | `@headrace/sandboxes`: SHA-256 QA Evidence Packs (`writeEvidencePack`/`verifyEvidencePack`), Tier 0 scrubbed worktree runner, Tier 1 rootless OCI container runner, Tier 3/4/5 QA command compilers, `headrace doctor` | Live Firecracker/VZ MicroVM (Tier 2), Browser QA VM (Tier 3), warm iOS `simctl`/Android AVD (Tier 4), and GPU render (Tier 5) daemon drivers |
| **Gateway, Radar, Dashboard & CLI** | Hardened loopback OpenAI (`/v1/chat/completions`) + Anthropic (`/v1/messages`) failover gateway, Cross-Tool Session Radar (`headrace radar` & `/api/radar`), dark-mode Reservoir Dashboard, full `headrace` CLI | Streaming SSE passthrough, MCP proxy endpoint, live WebRTC takeover console, Tailscale home-lab worker mesh |

---

## Documentation & Design RFCs

Headrace's architecture is fully specified in `docs/`:

- [**Architecture Overview**](docs/ARCHITECTURE.md) — Control plane, split-plane Auth Broker, zero-credential sandbox boundaries, and state layout.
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
