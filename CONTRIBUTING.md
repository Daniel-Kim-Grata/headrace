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

- `packages/core` — Zero-dependency routing engine, reset-urgency math, auth reliability FSM, Auto-Composer DAG planner, sandbox tier planner, and workflow packs.
- `packages/adapters` — Provider adapters (`codex`, `claude`, `gemini`, `openai-compat`, `mock`) and quota parsers.
- `packages/gateway` — Local-first HTTP OpenAI-compatible gateway, control-plane API, and built-in reservoir dashboard.
- `packages/cli` — `headrace` CLI (`pool`, `route`, `compose`, `doctor`, `serve`).
- `docs/` — Architecture and design specifications.

## Contribution Guidelines

1. Keep `packages/core` free of third-party runtime dependencies so the routing and orchestration kernel remains portable and auditable.
2. Any change to routing math, auth state transitions, or sandbox isolation boundaries must include deterministic unit tests.
3. Never commit credentials, local session dumps, or proprietary configuration.
4. Run `npm run build && npm test && npm run lint` before opening a pull request.
