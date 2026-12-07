# Contributing to Headrace

Headrace is an open-source capacity router, Auto-Composer, and isolated QA/execution orchestrator for multi-subscription and hybrid-API AI engineering workflows.

## Local Development

Requirements: Node.js 22+.

```bash
npm install
npm run build
npm test
npm run lint
```

## Architecture Overview

- `packages/core` — Zero-dependency routing engine, reset-urgency math, Spillover-Rescue Savings Ledger, auth reliability FSM, cross-process vault locks, Session Radar, Auto-Composer DAG planner, sandbox tier planner, persisted DAG runs, and workflow packs.
- `packages/adapters` — Provider adapters (`codex`, `claude`, `gemini`, `openai-compat` with SSE streaming, `mock`), isolated-vault interactive login plans, and quota parsers.
- `packages/sandboxes` — Tier 0–5 sandbox execution drivers, scoped `0600` Unix-socket Auth Broker proxy, SHA-256 QA Evidence Packs, and persistent resumable DAG runner.
- `packages/gateway` — Local-first HTTP OpenAI + Anthropic SSE streaming gateway, MCP JSON-RPC endpoint (`/mcp`), control-plane API, and built-in reservoir dashboard.
- `packages/cli` — `headrace` CLI (`pool`, `auth`, `route`, `compose`, `runs`, `verify`, `savings`, `radar`, `workflows`, `doctor`, `serve`).
- `docs/` — Architecture and design specifications.

## Contribution Guidelines

1. Keep `packages/core` free of third-party runtime dependencies so the routing and orchestration kernel remains portable and auditable.
2. Any change to routing math, auth state transitions, or sandbox isolation boundaries must include deterministic unit tests.
3. Never commit credentials, local session dumps, or proprietary configuration.
4. Run `npm run build && npm test && npm run lint` before opening a pull request.
