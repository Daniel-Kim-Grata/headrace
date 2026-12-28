# Routing Math & Zero-Spillover Optimization

Headrace treats every connected subscription plan as a **perishable reservoir** with one or more resetting clocks (rolling 5-hour burst windows, 7-day weekly caps, and 30-day billing/credit expiry windows).

A naive "pick the account with highest remaining %" router fails badly:
- An account at **100% remaining resetting in 6.9 days** is NOT urgent.
- An account at **95% remaining resetting in 2.5 days** is about to throw away paid capacity (spillover loss).
- An account at **35% remaining resetting in 5.5 days** is burning *too fast* and should be conserved for tasks where its model family uniquely excels.

---

## 1. Multi-Horizon Quota Representation

Each account $a$ reports zero or more normalized quota windows $w \in W_a$:
- `kind`: `burst_5h` | `daily` | `weekly` | `monthly` | `credits`
- `remainingFraction` $r_w \in [0, 1]$
- `windowDurationMs` $D_w > 0$
- `timeToResetMs` $\tau_w = \max(0, t_{\text{reset},w} - t_{\text{now}})$

Define the **remaining time fraction** of window $w$:

$$\phi_w = \text{clamp}\left(\frac{\tau_w}{D_w},\ \phi_{\min},\ 1\right), \quad \phi_{\min} = 0.05$$

---

## 2. Spillover Pressure & Drain Urgency

At a perfectly even steady burn rate, $r_w = \phi_w$.

1. **Surplus Fraction (Quota at Risk of Expiring Unused)**:
   $$\text{surplus}(w) = \max(0,\ r_w - \phi_w)$$
2. **Drain Pace Ratio (Required Burn Rate vs Steady-State Rate)**:
   $$\lambda_w = \frac{r_w}{\phi_w}$$
   - $\lambda_w = 1.0$: perfectly on pace.
   - $\lambda_w > 1.0$: under-utilized relative to remaining time — **risk of spillover waste**.
   - $\lambda_w < 1.0$: over-utilized relative to remaining time — **risk of early exhaustion**.

To map $\lambda_w \in [0, 20]$ cleanly onto $[0, 1]$ without tiny 1-hour edge cases swamping weekly allocations, Headrace computes a bounded log-logistic urgency score per window:

$$u(w) = \begin{cases} 0 & \text{if } r_w \le r_{\text{floor}}(w) \\ \text{clamp}\!\left(0.5 + 0.5 \cdot \tanh\!\left(k \cdot \ln(\lambda_w)\right) + 0.25 \cdot \text{surplus}(w),\ 0,\ 1\right) & \text{otherwise} \end{cases}$$

with $k = 0.85$.

### Worked Numerical Examples

| Account Scenario | Remaining $r$ | Time to Reset $\tau / D$ | Pace Ratio $\lambda$ | Surplus | Urgency $u(w)$ | Router Behavior |
|---|---|---|---|---|---|---|
| **Codex Pro #2** (100% left, 3d of 7d left) | `1.00` | `3.0 / 7.0 = 0.429` | `2.33x` | `+57%` | **0.95** | Strongly prioritize draining! |
| **Codex Pro #1** (100% left, 6.8d of 7d left) | `1.00` | `6.8 / 7.0 = 0.971` | `1.03x` | `+3%` | **0.52** | Neutral; use after urgent accounts |
| **Claude Max #1** (30% left, 5.0d of 7d left) | `0.30` | `5.0 / 7.0 = 0.714` | `0.42x` | `0%` | **0.19** | Conserve for Claude-dominant tasks |
| **Claude Max #2** (85% left, 1.5d of 7d left) | `0.85` | `1.5 / 7.0 = 0.214` | `3.97x` | `+64%` | **1.00** | Maximum spillover rescue priority |
| **PAYG API Key** (no expiring quota) | N/A | N/A | `0.0x` | `0%` | **0.00** | Fallback only when subscriptions lack headroom or capability |

### Combining Multiple Windows (Weekly + 5-Hour Burst)

For accounts with both a weekly cap and a rolling 5-hour burst window:
- **Spillover urgency** is driven primarily by long-horizon resetting windows (`weekly` / `monthly` / expiring `credits`, weight `0.80`) plus near-reset burst drain (`burst_5h` when $\tau_{\text{burst}} < 90\text{ min}$ and $r_{\text{burst}} > 0.25$, weight `0.20`).
- **Burst safety headroom** $H_{\text{burst}}(a)$ separately penalizes accounts whose 5-hour window is too thin for the task's estimated weight (`light` = 3%, `medium` = 8%, `heavy` = 18% of a burst window), preventing mid-turn `429` interruptions.

---

## 3. Composite Multi-Objective Routing Score

For a task $T$ and every eligible `(account a, model m)` pair:

$$S(a, m \mid T) = w_{\text{eval}} \cdot Q_{\text{eval}}(m, T) + w_{\text{spill}} \cdot U_{\text{spill}}(a) + w_{\text{headroom}} \cdot H_{\text{burst}}(a, T) + w_{\text{affinity}} \cdot A_{\text{cache}}(a, T) + w_{\text{health}} \cdot R_{\text{health}}(a) - w_{\text{cost}} \cdot C_{\text{marginal}}(a, T)$$

### Hard Eligibility Gates (Pre-Scoring)

A candidate `(a, m)` is disqualified (with an explicit recorded reason) if any gate fails:
1. **Account Health Gate**: Account state is `disabled`, `auth_expired`, `circuit_open`, `throttled_burst`, or `throttled_weekly`. A subscription also fails when another subscription at its provider is at its limit (`plan_limit_reached`), unless `HEADRACE_RESPECT_PLAN_LIMITS=false`.
2. **Concurrency Gate**: `activeTasks >= maxConcurrency`.
3. **Model Catalog Gate**: Account's live catalog does not support `m` (or `m` is marked unsupported after a rejection).
4. **Capability Gate**: `m` lacks a required capability for $T$ (`vision`, `audio`, `tool_use`, `structured_output`, `extended_thinking`, or minimum `contextWindow`).
5. **Privacy / Retention Gate**: Task requires `zeroDataRetention` (e.g., private regulated/PHI repo) and account is not tagged `zeroDataRetention: true`.
6. **Quality Floor Gate**: In `strict` or `balanced` routing profiles, `Q_eval(m, T)` must meet `minQualityFloor` so spillover urgency never routes a critical security audit to a weak nano model.

### Routing Presets (Weight Profiles)

| Profile | `eval` | `spillover` | `headroom` | `affinity` | `health` | `cost` | `qualityFloor` | Best For |
|---|---|---|---|---|---|---|---|---|
| `balanced` *(default)* | `0.34` | `0.28` | `0.14` | `0.10` | `0.08` | `0.06` | `0.65` | Day-to-day engineering + zero-spillover |
| `drain_first` | `0.22` | `0.44` | `0.12` | `0.08` | `0.08` | `0.06` | `0.58` | Burning down expiring weekly/monthly pools |
| `quality_first` | `0.52` | `0.14` | `0.12` | `0.08` | `0.08` | `0.06` | `0.80` | Hard architecture, clinical/financial audits |
| `conserve_cost` | `0.24` | `0.26` | `0.12` | `0.08` | `0.08` | `0.22` | `0.55` | Strictly avoiding PAYG API spend |

---

## 4. Prompt-Cache Stickiness vs Failover

Modern provider APIs offer 75–90% prefix-cache discounts and latency reductions when consecutive turns hit the same account/model. Blind per-request round-robin destroys prompt caching.

Headrace enforces **Soft Sticky Affinity**:
- If task $T$ specifies `sessionId` and account $a$ already served the previous turn of `sessionId`, $A_{\text{cache}}(a, T) = 1.0$ (else `0.0`) **as long as** $a$'s burst headroom exceeds `stickyFloor` (default `12%`).
- Once $a$ drops below `stickyFloor`, affinity drops to `0.0` so the next turn transitions cleanly to a fresher account using a compact **Handoff Checkpoint**.

---

## 5. Online Empirical Recalibration

Public benchmarks (SWE-bench, LiveCodeBench, WebDev Arena, OSWorld, MMMU) provide the **prior** $Q_{\text{prior}}(m, c)$ for model $m$ on task class $c$.

Whenever a task finishes with an objective verification verdict (`pass` / `fail` from tests, QA checks, or review), Headrace updates a local exponential moving average / Beta posterior per `(model, taskClass)`:

$$Q_{\text{eval}}(m, c) = \frac{n_0 \cdot Q_{\text{prior}}(m, c) + s_{m,c}}{n_0 + n_{m,c}}$$

with prior strength $n_0 = 8$. After a handful of real verified runs in your repositories, routing automatically adapts to how models actually perform on *your* stack.
