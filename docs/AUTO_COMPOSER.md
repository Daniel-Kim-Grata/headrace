# Auto-Composer & Benchmark-Driven Orchestration

When you connect whatever accounts you happen to have — for example, 1 Claude Max account, 2 ChatGPT Pro/Codex accounts, 1 Gemini Pro account, and an OpenRouter fallback — you shouldn't have to hand-assign every sub-task to a specific model or babysit rate-limit windows.

**Auto-Composer** turns a high-level goal into a typed execution DAG where every node is routed to the best-fit connected `(account, model)` pair based on **live capability benchmarks + quota reset urgency + cross-family verification**.

---

## 1. How Auto-Composer Works

```mermaid
flowchart LR
    Goal["User Goal + Context\n(e.g., Ship billing webhook fix + full QA)"]
    Inv["1. Live Pool Inventory\nConnected providers, live model catalogs,\nremaining quotas & reset clocks"]
    Eval["2. Benchmark Matrix\nPublic eval priors + local repo\nverified pass/fail recalibration"]
    Plan["3. Typed DAG Planner\nSplit into sub-tasks with taskClass,\nsandboxTier, capabilities & dependencies"]
    Assign["4. Spillover + Eval Router\nAssign best (account, model) per node;\ninject cross-family adversarial review"]
    Exec["5. Dynamic Execution & Replan\nExecute in Tier 0-5 sandboxes;\nreplan remaining nodes on 429/outage"]

    Goal --> Plan
    Inv --> Assign
    Eval --> Assign
    Plan --> Assign
    Assign --> Exec
    Exec -. "Verification outcomes\nrecalibrate evals" .-> Eval
```

---

## 2. Task Archetypes & Benchmark Dimensions

Auto-Composer classifies every sub-task into one or more canonical **task classes**, each mapped to empirical capability dimensions:

| Task Class | Primary Benchmark Anchors | Key Model Signals | Default Sandbox Tier |
|---|---|---|---|
| `architecture_planning` | Systems design, multi-file reasoning, spec synthesis | Long-horizon reasoning, low hallucination | Tier 0 (Worktree) |
| `backend_implementation` | SWE-bench Verified, Terminal-Bench, LiveCodeBench | Multi-file tool use, compiler/test iteration | Tier 2 (MicroVM) |
| `frontend_ui_design` | WebDev Arena, Design/CSS fidelity, visual critique | Aesthetic precision, layout ergonomics, vision | Tier 3 (Browser VM) |
| `bug_triage_debugging` | SWE-bench Debugging, root-cause localization | Log/trace synthesis, disciplined reproduction | Tier 1–2 |
| `adversarial_code_review` | Security/concurrency bug-finding precision | Skeptical diff auditing, **forced cross-family diversity** | Tier 0 (Read-Only) |
| `browser_e2e_qa` | OSWorld / WebArena / Playwright flow reliability | Multimodal DOM + visual verification | Tier 3 (Browser VM) |
| `mobile_qa` | Native iOS/Android flow & accessibility verification | Vision + gesture/UI-tree inspection | Tier 4 (Mobile Pool) |
| `multimodal_creative_review` | Video/audio/frame sensory QA, look-frame fidelity | Native video/image/audio comprehension | Tier 5 (Creative Worker) |
| `copy_and_scriptwriting` | Long-form prose, narrative pacing, tone control | Writing naturalness, instruction adherence | Tier 0 |
| `quant_math_modeling` | AIME / FrontierMath / statistical rigor | Formal math, zero-leakage experiment design | Tier 1–2 |
| `fast_indexing_grep` | High-throughput codebase search & summarization | Speed, huge context window, low quota cost | Tier 0 |

---

## 3. Connected-Pool Adaptation Example

Suppose you connect:
- `codex-pro-1` (`gpt-5.3-codex`, 100% weekly quota remaining, resets in **2.8 days** — urgency `2.45x`)
- `claude-max-1` (`claude-opus-4-6` & `claude-sonnet-4-6`, 42% weekly quota remaining, resets in **5.5 days** — conserve!)
- `gemini-pro-1` (`gemini-2.5-pro` & `gemini-2.5-flash`, 88% weekly quota remaining, resets in **2.0 days** — urgency `2.90x`, native video/audio multimodal)

And you ask Auto-Composer: *"Implement subscription upgrade webhooks, verify end-to-end checkout in a browser, and review for security/concurrency bugs."*

Auto-Composer generates a 5-node DAG:
1. **`spec`** (`architecture_planning`, Tier 0) -> `claude-max-1 / claude-opus-4-6` *(high architectural eval prior outweighs moderate conservation)*
2. **`impl-backend`** (`backend_implementation`, Tier 2 MicroVM) -> `codex-pro-1 / gpt-5.3-codex` *(top SWE/terminal eval + 2.45x expiring weekly quota drain!)*
3. **`impl-tests`** (`backend_implementation`, Tier 1 Container, held-out assertions) -> `codex-pro-1 / gpt-5.3-codex` *(drains expiring Codex quota in parallel)*
4. **`qa-browser`** (`browser_e2e_qa`, Tier 3 Browser VM) -> `gemini-pro-1 / gemini-2.5-pro` *(strong multimodal vision/DOM eval + 2.90x expiring Gemini quota!)*
5. **`review-adversarial`** (`adversarial_code_review`, Tier 0 Read-Only, depends on `impl-backend` + `qa-browser`) -> `claude-max-1 / claude-opus-4-6` *(enforces cross-family review: Anthropic audits OpenAI's implementation!)*

---

## 4. Cross-Family Adversarial Review Policy

Single-model self-review systematically misses shared blind spots. Whenever a DAG contains an implementation or production-mutating node AND the connected pool spans 2+ distinct model families (`openai`, `anthropic`, `google`, `open-weights`):
- Auto-Composer sets `excludeProviderFamilies: [implementerNode.assignedFamily]` on the adversarial review node.
- If only 1 provider family is connected, Auto-Composer still enforces a **fresh, clean read-only context** (zero author conversation history) and logs a `single_family_pool` advisory on the plan.

---

## 5. Mid-DAG Dynamic Replanning

Plans are not static. Before dispatching each ready node whose dependencies have passed:
- Headrace re-runs the live router against current quota snapshots and health FSM states.
- If the pre-assigned account hit a 5h burst cap or went `auth_expired`, the node seamlessly re-routes to the next highest-scoring eligible account (or parks until `resetsAt` if strict `qualityFloor` cannot be satisfied).
- Every replan event is recorded in `audit.ndjson` so operators see exact planned-vs-actual execution provenance.
