# Headrace Architecture

> **In hydropower engineering**, a *headrace* channels water from multiple upstream reservoirs into working turbines at optimal head pressure so zero capacity spills over unused.
> **In AI engineering**, Headrace pools your AI subscriptions, CLI plans, and API budgets, routes work by live benchmarks and quota-reset urgency so zero capacity expires unused, and executes multi-agent tasks inside workload-matched isolated sandboxes.

---

## 1. Design Thesis

Most teams and heavy builders already pay for several overlapping AI plans — Claude Max/Pro, ChatGPT Pro/Plus (Codex), Gemini Pro/Ultra, Copilot, plus pay-as-you-go API keys and local models — yet suffer two opposite failures simultaneously:

1. **Mid-task throttling (`429`)** when one active agent loop burns through a rolling 5-hour window or silently loses OAuth session health.
2. **Spillover waste** when another subscription resets its weekly or monthly allocation with 60–100% quota unused.

Meanwhile, existing local proxies solve only the HTTP forwarding step. Real autonomous engineering requires **four tightly integrated planes**:

```mermaid
flowchart TB
    subgraph Clients["Clients & Entry Points"]
        CLI["headrace CLI / TUI"]
        UI["Control Plane Web UI"]
        Tools["Claude Code / Codex / Cursor / Goose / SDKs\n(OpenAI-compatible /v1 endpoint)"]
        Hooks["Git / CI / Cron / Event Triggers"]
    end

    subgraph ControlPlane["1. Control Plane (Host-Owned, Single-Writer)"]
        Router["Reset-Urgency + Eval Router\n(Spillover Math + Benchmarks + Cache Affinity)"]
        Composer["Auto-Composer\n(Goal -> Typed DAG + Cross-Family Review)"]
        Store["Durable Local State & Effect Ledger\n(Atomic JSON/SQLite + Audit Journal)"]
        Radar["Cross-Tool Session Radar\n(Stalled Worktrees & Handoff Recovery)"]
    end

    subgraph AuthPlane["2. Split-Plane Auth & Telemetry Broker"]
        Broker["Auth Broker Daemon\n(Single-Writer Refresh Lock + 7-State FSM)"]
        Vault["Isolated Vault (~/.headrace/vault, 0700)\nPer-Account Homes + Keychain Envelope"]
        Adapters["Provider Adapters\nCodex | Claude | Gemini | OpenAI-Compat | Local"]
    end

    subgraph ExecPlane["3. Execution & Human-Grade QA Plane"]
        T0["Tier 0: Read-Only Worktree\n(Planning, Diff Review)"]
        T1["Tier 1: Rootless OCI Container\n(Unit Tests, Lint, Held-Out Grading)"]
        T2["Tier 2: Ephemeral MicroVM\n(Backend CI/CD, Postgres/Redis, Chaos)"]
        T3["Tier 3: Headed Browser QA VM\n(Multi-Persona Playwright, HAR, Video, A11y)"]
        T4["Tier 4: Mobile Device Pool\n(Warm iOS Simulators + Android AVDs)"]
        T5["Tier 5: Creative & GPU Render Worker\n(FFmpeg/Blender/TTS + Multimodal QA)"]
    end

    Clients --> ControlPlane
    ControlPlane --> Broker
    Broker --> Vault
    Broker --> Adapters
    ControlPlane --> ExecPlane
    ExecPlane -. "Zero-credential proxy socket\n(never sees raw OAuth/API keys)" .-> Broker
```

---

## 2. Core Invariants

1. **Zero-Credential Sandbox Boundary**: Execution environments (containers, MicroVMs, browser VMs, mobile simulators, creative workers) **never** hold raw subscription OAuth tokens, `~/.codex/auth.json`, `~/.claude` credentials, SSH keys, or production deploy secrets. Agents communicate through a scoped proxy boundary; verification harnesses run in clean, isolated sandboxes.
2. **Zero-Burn Quota Telemetry**: Quota headroom is read directly from provider rate-limit RPCs, CLI usage events, and HTTP `x-ratelimit-*` headers. Headrace never wastes tokens on synthetic keep-alive prompts.
3. **Explainable, Deterministic Routing**: Every routing choice emits a structured `RoutingDecision` receipt recording each candidate's spillover urgency, benchmark score, burst headroom, cache affinity, health factor, marginal cost, and exact rejection reasons for disqualified accounts.
4. **Cross-Family Adversarial Verification**: When 2+ distinct model families are connected (e.g., Anthropic + OpenAI or Google), Auto-Composer automatically routes independent read-only verification/review nodes to a *different* model family than the implementer.
5. **Agents Never Edit What Grades Them**: Inspired by hermetic delivery harnesses, candidate verification runs in an isolated sandbox against the exact candidate commit SHA with locked/held-out assertions that the implementer cannot modify.
6. **Idempotent External Effects**: Side-effecting actions (PR creation, deployments, store submissions, content publishing) follow an `intent -> act -> external-readback` ledger so crashes or lost acknowledgements never double-publish or silently claim success.

---

## 3. Package Layout

| Package | Responsibility | Runtime Dependencies |
|---|---|---|
| `@headrace/core` | Types, Reset-Urgency Router, Auth Reliability FSM, Benchmark Catalog, Auto-Composer DAG Engine, Sandbox Tier Planner, Workflow Packs, Durable Store | Zero (Node 22 stdlib only) |
| `@headrace/adapters` | Codex, Claude Code, Gemini, OpenAI-compatible HTTP/local, and deterministic Mock adapters + zero-burn quota parsers | `@headrace/core` |
| `@headrace/gateway` | Local OpenAI-compatible HTTP proxy (`/v1/chat/completions`, `/v1/models`), Control Plane REST API (`/api/*`), and built-in dark-mode Reservoir Dashboard (`/`) | `@headrace/core`, `@headrace/adapters` |
| `@headrace/cli` | `headrace` CLI (`pool`, `route`, `compose`, `doctor`, `serve`) | `@headrace/core`, `@headrace/adapters`, `@headrace/gateway` |

---

## 4. State Layout (`$HEADRACE_HOME`, default `~/.headrace`)

```text
~/.headrace/                  (0700)
├── config.json               # Routing weights, privacy policies, sandbox defaults
├── pool.json                 # Account registry (no raw secrets inline)
├── eval-overrides.json       # Local empirical pass/fail model calibrations
├── vault/                    (0700)
│   ├── accounts/<id>/        (0700) Isolated CODEX_HOME / CLAUDE_CONFIG_DIR / token metadata (0600)
│   └── locks/<id>.lock       # Per-account exclusive refresh & write locks
├── state/
│   ├── health.json           # Persisted 7-state FSM + circuit breakers + quota snapshots
│   ├── sessions.json         # Prompt-cache stickiness & mid-task handoff checkpoints
│   └── audit.ndjson          # Append-only routing & failover receipts
└── artifacts/
    └── <run-id>/             # QA Evidence Packs (video, HAR, console, screenshots, verdicts)
```

---

## 5. Related Specifications

- [Routing Math & Zero-Spillover Optimization](./ROUTING_MATH.md)
- [Auth Reliability & Uptime Engineering](./AUTH_RELIABILITY.md)
- [Execution Sandboxes, VMs & Human-Grade QA](./EXECUTION_SANDBOXES.md)
- [Auto-Composer & Benchmark-Driven Orchestration](./AUTO_COMPOSER.md)
- [Workflow Packs & Application Layers](./WORKFLOW_PACKS.md)
