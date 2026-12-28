# Workflow Packs & High-Value Application Layers

Subscription pooling and intelligent routing are only the foundation. The real leverage comes from **reusable Workflow Packs** — composable DAG templates paired with specialized isolation tiers, verification contracts, and budget gates — covering every major domain autonomous agents work in today.

---

## 1. The Six Built-In Workflow Packs

### Pack 1: `backend-cicd` — Hermetic Backend Delivery & Crash-Recovery CI
- **Target**: APIs, microservices, database migrations, background workers, webhooks, payment/billing systems.
- **Pipeline**:
  1. `plan-spec` (Tier 0) -> Immutable scope & acceptance contract.
  2. `locked-tests` (Tier 1) -> Write locked acceptance & held-out verification tests *before* implementation.
  3. `implement` (Tier 2 MicroVM) -> Code changes inside worktree + ephemeral Postgres/Redis/Queue services.
  4. `chaos-verify` (Tier 2 MicroVM) -> Run full suite + held-out tests + fault injection (witnessed `SIGKILL`, duplicate webhook replay, DB timeout, clock skew).
  5. `adversarial-review` (Tier 0, Cross-Family) -> Fresh-context security, concurrency, migration safety, and test-gap audit.
  6. `effect-land` (Controller-owned) -> Idempotent push / PR / preview check via `intent -> act -> readback` ledger.

### Pack 2: `web-human-qa` — Full-Stack Web & Human-Grade QA
- **Target**: Web apps, SaaS portals, dashboards, checkout/auth flows.
- **Pipeline**:
  1. `boot-sut` (Tier 2/3) -> Boot exact candidate build + seed deterministic fixtures.
  2. `multi-persona-e2e` (Tier 3 Browser VM) -> Parallel browser contexts (`admin`, `standard_user`, `unauthenticated`) verifying real user journeys, auth boundaries, RLS, and checkout return paths.
  3. `sensory-a11y-audit` (Tier 3 Browser VM) -> WCAG contrast, keyboard focus order, responsive breakpoints, console/HAR zero-5xx verification, visual diff against golden frames.
  4. `triage-and-report` (Tier 0) -> Produce integrity-checked QA Evidence Pack + actionable bug tickets with exact repro traces.

### Pack 3: `mobile-app-qa` — Native iOS & Android Engineering + Store Release Gate
- **Target**: SwiftUI/UIKit, Kotlin/Android, React Native, Expo, Flutter apps.
- **Pipeline**:
  1. `build-artifacts` (Tier 4 Mac/Linux worker) -> Build exact simulator/emulator binaries.
  2. `ios-sim-matrix` (Tier 4 Warm `simctl` Pool) -> Run XCTest/Maestro flows across standard + large Dynamic Type (AX3), dark/light mode, StoreKit sandbox purchase/restore, offline launch.
  3. `android-avd-matrix` (Tier 4 KVM AVD Container) -> Run ADB/Maestro flows, Play Billing sandbox, process-death/restore checks, back-navigation & deep links.
  4. `store-preflight` (Tier 0/4) -> Validate privacy manifests, store links, screenshots, version/build monotonicity, and fail-closed visual inspection before any human-approved store submission.

### Pack 4: `creative-content-pipeline` — End-to-End Automated Content & Multimodal Studio
- **Target**: Short-form/long-form video series, motion explainers, UGC/product videos, game trailers, narrated technical demos.
- **Pipeline**:
  1. `research-and-script` (Tier 0) -> Fact-checked script, visual beat sheet, and deterministic cue sheet (routed to highest writing-eval model).
  2. `voice-and-audio` (Tier 5 Worker) -> Brokered TTS narration & SFX generation with hard character/credit budgets, loudness normalization (`-14 LUFS`), and exact-script verification.
  3. `scene-render` (Tier 5 GPU/Render Queue) -> Programmatic rendering (Blender, Manim, Playwright/Remotion, Godot headless, FFmpeg) in dedicated render workers isolated from coding VMs.
  4. `multimodal-sensory-qa` (Tier 5 + Vision/Audio Model) -> **Fail-closed continuous audiovisual attestation**: inspect rendered frames + audio waveform against look-frame references, caption legibility, lip-sync/cue timing, factual accuracy, and rights/attribution checks.
  5. `publish-preflight` (Controller-owned) -> Fresh duplicate check against destination channel, human-approved or policy-authorized upload, and actual live URL readback.
  6. `analytics-learning-loop` (Tier 0) -> Ingest post-publish retention/CTR metrics to update creative priors for future episodes.

### Pack 5: `research-quant-lab` — Bounded Autonomous Research & Quantitative Experiments
- **Target**: Trading/forecasting strategies, ML experiments, pricing/paywall analytics, algorithmic benchmarks.
- **Pipeline**:
  1. `competing-hypotheses` (Tier 0, Multi-Family) -> Generate 2–3 distinct hypotheses using different model families to prevent groupthink.
  2. `preregister-protocol` (Tier 0) -> Lock train/validation/holdout splits, evaluation metrics, and abort criteria before running code.
  3. `sandboxed-experiment` (Tier 2 Compute MicroVM) -> Reproducible Python/Rust backtests or simulations with pinned seeds and zero holdout leakage.
  4. `independent-eval` (Tier 1 + Cross-Family Model) -> Evaluate candidate against locked out-of-sample holdout data and check for lookahead bias, overfitting, or regime fragility.
  5. `experiment-ledger` (Controller-owned) -> Record immutable accept/reject receipt and findings.

### Pack 6: `ops-preflight-verify` — External Integrations & Production Operations Preflight
- **Target**: Catalog/redirect migrations, DNS/Vercel/Cloud configs, Stripe/billing reconciliations, vendor webhooks.
- **Pipeline**:
  1. `dry-run-diff` (Tier 0/1) -> Compute exact mutation plan and blast-radius diff without touching live state.
  2. `approval-gate` (Controller-owned) -> Bind human approval to the exact plan digest (stale plans automatically invalidate).
  3. `idempotent-apply` (Controller-owned) -> Execute with persisted idempotency keys in the effect ledger.
  4. `external-readback` (Tier 0/1) -> Query external provider truth independently to prove live convergence (never trust a local 200 OK alone).

---

## 2. Additional Platform Layers on the Roadmap

1. **Drop-In OpenAI / Anthropic / MCP Local Gateway** *(shipped in v0.1 for OpenAI `/v1/chat/completions` & `/v1/models`)*: Point Claude Code, Cursor, Goose, Aider, or any SDK that uses Chat Completions or Anthropic Messages at the gateway with zero code changes. Codex CLI needs the Responses API, which the gateway does not offer yet.
2. **Cross-Tool Session Radar & Stalled-Work Handoffs** *(v0.2)*: Scan local git worktrees and agent transcripts across Claude Code, Codex, Cursor, and Antigravity; detect sessions stopped by 429s or expired auth; offer one-click handoff onto an account with expiring surplus quota.
3. **Budget & Spillover Rescue Telemetry** *(v0.1 metrics + v0.2 historical ledger)*: Track exact "% of paid weekly capacity utilized" and "estimated subscription value rescued from spillover expiry" vs "PAYG API spend avoided."
4. **Live Multi-Sandbox Takeover Console** *(v0.3)*: Unified Web UI embedding live WebRTC browser streams (Tier 3), mirrored iOS/Android screens (Tier 4), and approval queues bound to exact git SHAs.
5. **Distributed Home-Lab / Team Worker Mesh** *(v0.4)*: Connect a Linux GPU/KVM box (Tier 2 MicroVMs + Android AVDs + CUDA renders) and an Apple Silicon Mac Mini (Tier 4 iOS Simulators + Metal renders) over Tailscale into one unified Headrace pool.
