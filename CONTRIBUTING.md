# Contributing to Headrace

Headrace is an open-source capacity router, Auto-Composer, and isolated QA/execution orchestrator for multi-subscription and hybrid-API AI engineering workflows.

## Local Development

Requirements: Node.js 24 or 26. Version 22.12 or later also works.

```bash
npm ci
npm run build
npm test
npm run lint
```

## Architecture Overview

- `packages/core` — Zero-dependency dual-pool quota routing engine, live local telemetry & cross-harness infra collectors, reset-urgency math, Spillover-Rescue Savings Ledger, auth reliability FSM, cross-process vault locks, Session Radar, Auto-Composer DAG planner, sandbox tier planner, persisted DAG & swarm runs, workflow packs, and Hive Memory (`HiveMemoryStore`, `HiveCoordinationStore`, `ContextCompiler`, `buildHandoffCapsule`, `consolidateHiveMemory`).
- `packages/adapters` — Provider adapters (`agy_cli`, `codex_cli`, `claude_cli`, `gemini_cli`, `ollama`, `openai_compat` with SSE streaming & vision/tool-calls, `mock`), isolated-vault interactive login plans, and quota parsers.
- `packages/sandboxes` — Tier 0–5 sandbox execution drivers, scoped `0600` Unix-socket Auth Broker proxy (including trust-clamped `/v1/hive/query`, `/v1/hive/leases/*`, `/v1/hive/signals/*`, and quarantined `/v1/hive/post`), Ed25519-signed SHA-256 QA Evidence Packs, host headroom admission gate, blind-eval harness, persistent resumable DAG runner with adversarial review isolation, and multi-model Swarm Orchestrator (`executeSwarm`).
- `packages/gateway` — Local-first HTTP OpenAI + Anthropic SSE streaming gateway, 21-tool MCP JSON-RPC endpoint (`/mcp`), live telemetry/usage/infra APIs, multi-model Swarm SSE orchestrator (`/api/swarms/*`), Hive REST + SSE API (`/v1/hive/*`), control-plane API, and interactive Unified Cockpit Dashboard (`/`).
- `packages/cli` — `headrace` CLI (`discover`, `sync-local`, `usage`, `swarm`, `infra`, `daemon`, `pool`, `auth`, `route`, `ask`, `connect`, `ping`, `demo`, `compose`, `runs`, `hive`, `verify`, `eval`, `evidence`, `savings`, `radar`, `workflows`, `doctor`, `serve`, `version`).
- `docs/` — Architecture and design specifications.

## Contribution Guidelines

1. Keep `packages/core` free of third-party runtime dependencies so the routing and orchestration kernel remains portable and auditable.
2. Any change to routing math, auth state transitions, or sandbox isolation boundaries must include deterministic unit tests.
3. Never commit credentials, local session dumps, or proprietary configuration.
4. Run `npm run build && npm test && npm run lint` before opening a pull request.
