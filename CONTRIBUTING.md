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

- `packages/core` — Zero-dependency routing engine, reset-urgency math, Spillover-Rescue Savings Ledger, auth reliability FSM, cross-process vault locks, Session Radar, Auto-Composer DAG planner, sandbox tier planner, persisted DAG runs, workflow packs, and Hive Memory (`HiveMemoryStore`, `ContextCompiler`, `buildHandoffCapsule`, `consolidateHiveMemory`).
- `packages/adapters` — Provider adapters (`codex`, `claude`, `gemini`, `openai-compat` with SSE streaming, `mock`), isolated-vault interactive login plans, and quota parsers.
- `packages/sandboxes` — Tier 0–5 sandbox execution drivers, scoped `0600` Unix-socket Auth Broker proxy (including trust-clamped `/v1/hive/query` and quarantined `/v1/hive/post`), SHA-256 QA Evidence Packs, and persistent resumable DAG runner with adversarial review isolation.
- `packages/gateway` — Local-first HTTP OpenAI + Anthropic SSE streaming gateway, 17-tool MCP JSON-RPC endpoint (`/mcp`), Hive REST API (`/v1/hive/*`), control-plane API, and interactive Reservoir & Hive dashboard.
- `packages/cli` — `headrace` CLI (`pool`, `auth`, `route`, `compose`, `runs`, `hive`, `verify`, `savings`, `radar`, `workflows`, `doctor`, `serve`, `version`).
- `docs/` — Architecture and design specifications.

## Contribution Guidelines

1. Keep `packages/core` free of third-party runtime dependencies so the routing and orchestration kernel remains portable and auditable.
2. Any change to routing math, auth state transitions, or sandbox isolation boundaries must include deterministic unit tests.
3. Never commit credentials, local session dumps, or proprietary configuration.
4. Run `npm run build && npm test && npm run lint` before opening a pull request.
