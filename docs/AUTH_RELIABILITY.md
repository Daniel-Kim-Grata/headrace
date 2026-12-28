# Auth Reliability & Uptime Engineering

Pooling multiple authenticated subscriptions (Claude Pro/Max, ChatGPT Plus/Pro/Codex, Gemini Pro/Ultra, Copilot, plus API keys) fails in practice for **systems reasons**, not prompt reasons. This specification details how Headrace achieves high uptime across fragile consumer and enterprise auth flows.

---

## 1. Failure Modes in Naive Multi-Account Routers

1. **Refresh Storms**: Two concurrent agent workers detect an expired OAuth access token and both refresh the same rotating refresh token. The second call invalidates the entire session family (`401 invalid_grant`), knocking the account offline until a human logs back in.
2. **Global Config Clobbering**: Swapping `~/.claude` or `~/.codex` symlinks globally breaks interactive terminal sessions and mixes credentials across concurrent tasks.
3. **Credential Leakage**: Passing raw OAuth tokens or host `$HOME` into an agent that runs untrusted code or `npm test` exposes every subscription credential on the machine.
4. **Cascading False Lockouts**: Treating a provider-wide `529 Overloaded` outage or a malformed `400` request as an account-specific error burns through all 5 accounts in the pool in 3 seconds.
5. **Silent Session Rot**: Accounts expire overnight and nobody finds out until a critical morning batch crashes mid-run.

---

## 2. Architecture: Single-Writer Auth Broker + Isolated Vault

Each official CLI refreshes its own login inside its isolated home, so the shipped gateway never handles an OAuth refresh token. The diagram shows `AuthBroker.refreshAccount`, which serializes refreshes for programs that embed the gateway and pass `refreshAccountFn`. Codex accounts added with `pool add` run one request at a time, because parallel runs share one login file.

```mermaid
sequenceDiagram
    participant W1 as Worker 1 (Sandbox)
    participant W2 as Worker 2 (Sandbox)
    participant B as Auth Broker (Single Writer)
    participant V as Vault (~/.headrace/vault/acc-1)
    participant P as Upstream Provider

    W1->>B: Request via scoped proxy socket (no raw token)
    W2->>B: Concurrent request for acc-1
    B->>B: Detect access token at 75% TTL
    B->>V: Acquire exclusive lock (locks/acc-1.lock)
    Note over B,V: W2 awaits in-flight refresh promise<br/>(zero duplicate refresh calls!)
    B->>P: Single serialized OAuth refresh
    P-->>B: New access + rotated refresh token
    B->>V: Atomic write (tmp + fsync + rename, 0600)
    B->>V: Release lock
    B->>P: Forward W1 + W2 requests with fresh token
    P-->>B: Responses + x-ratelimit headers
    B-->>W1: Stream response (token stripped)
    B-->>W2: Stream response (token stripped)
```

### Hard Security Rules
- Every subscription account lives in its own isolated home directory (`~/.headrace/vault/accounts/<id>/`, permissions `0700`; files `0600`).
- Headrace **never modifies** `~/.claude`, `~/.codex`, or `~/.gemini` owned by the user's manual interactive CLI sessions.
- API keys saved with `headrace auth set-secret` are encrypted at rest (AES-256-GCM). CLI logins stay in the format their CLI writes, inside the `0700` home. Neither is **ever injected** into Tier 1–5 execution sandboxes.

---

## 3. Seven-State Account Health FSM

Every account in the pool operates under an explicit, persisted finite state machine:

```mermaid
stateDiagram-v2
    [*] --> healthy
    healthy --> degraded: 2+ transient 5xx/timeouts
    degraded --> healthy: 2 consecutive successes
    healthy --> throttled_burst: 429 burst window (resetsAt set)
    healthy --> throttled_weekly: 429 weekly cap (resetsAt set)
    throttled_burst --> healthy: now >= resetsAt
    throttled_weekly --> healthy: now >= resetsAt
    healthy --> auth_refreshing: 401 or TTL >= 70%
    auth_refreshing --> healthy: Refresh succeeded
    auth_refreshing --> auth_expired: Refresh rejected / SSO required
    auth_expired --> healthy: Operator re-authenticates
    degraded --> circuit_open: Consecutive hard failures >= threshold
    circuit_open --> degraded: Cooldown elapsed (half-open probe)
    healthy --> disabled: Operator disables account
    disabled --> healthy: Operator enables account
```

---

## 4. Typed Error Taxonomy & Exact Recovery Actions

| Error Class | Signals | Account Action | Task Action | Consumes Task Attempt? |
|---|---|---|---|---|
| `rate_limit_burst` | HTTP `429`, CLI burst limit event | Transition to `throttled_burst` with exact `resetsAt` | Fail over immediately to next eligible account | **No** |
| `rate_limit_weekly` | CLI weekly cap / spend limit | Transition to `throttled_weekly` with exact `resetsAt` | Fail over immediately to next eligible account | **No** |
| `auth_expired` | HTTP `401`, `invalid_grant`, SSO re-auth | Attempt **one** serialized refresh; if failed -> `auth_expired` + alert operator | Fail over immediately to healthy account | **No** |
| `provider_outage` | HTTP `502`/`503`/`529`, upstream timeout | Exponential backoff with jitter; increment **provider-wide** incident damper | Route to *other* provider family first before retrying same provider | **No** |
| `model_unsupported` | Plan does not expose requested model | Mark `(account, model)` unsupported in catalog cache | Re-route to capable account (or fallback model if `prefer` mode) | **No** |
| `invalid_request` | HTTP `400`, context length exceeded, schema error, prompt refused by a content filter | **No penalty** on account health | Trigger context compaction or fail fast (do NOT loop across accounts!) | **Yes** |

---

## 5. Provider-Wide Incident Dampening

When Anthropic or OpenAI experiences a platform outage (`529 Overloaded` across accounts), naive per-account retry hammers every remaining account on that same provider before finally failing over.

Headrace tracks a sliding-window **provider health factor** $P_{\text{health}}(\text{provider}) \in [0.1, 1.0]$. If 2+ accounts of the same provider fail with `5xx`/`529` within 60 seconds, all accounts on that provider automatically receive a temporary health penalty so traffic smoothly shifts to healthy alternate providers (e.g., Anthropic -> OpenAI/Google) until a half-open probe succeeds.

---

## 6. Mid-Task Failover: Portable Handoff Checkpoints

When an active coding or QA task must fail over from Account A to Account B mid-run (e.g., 5h cap hit or session revoked), Headrace never forces the successor model to start blind:

1. **Same Workspace Preserved**: The git worktree / sandbox state remains intact.
2. **Deterministic Handoff Packet**: Headrace synthesizes a compact checkpoint containing:
   - Original immutable task contract & acceptance criteria
   - Current git diff summary (`git status --short`, modified files, commit SHA)
   - Last verified check outputs (passing & failing assertions)
   - Remaining plan steps & exact reason for handoff (`throttled_burst` / `auth_expired`)
3. **Zero Re-spend of Attempts**: Quota/auth failovers are infrastructure events and never count against the task's logical repair-attempt budget.

---

## 7. Responsible Compliance & Privacy Boundaries

- **Official Login Flows Only**: OAuth device/browser flows via official CLIs (`codex login`, `claude auth login`, `gcloud auth`) or official API keys. No CAPTCHA solving, anti-bot bypassing, or cookie scraping.
- **Pacing Guards**: Configurable per-account minimum request spacing and concurrency caps (default: 1 active turn for Codex accounts, 2 for others) keep a burst of parallel agents from flooding one account.
- **Plan Limits**: While one subscription is at its limit, every other subscription at that provider is skipped with the reason `plan_limit_reached`. The reset time comes from the provider's headers, its quota report or the CLI's message ("resets Jan 3, 9am"). Without one, the pause is 15 minutes, or an hour for a weekly limit, and then any subscription there can be tried again. Accounts registered as `custom` count separately, since they can belong to unrelated services. Work can still go to another provider, an API key or a local model. The cost is capacity: quota left on a second plan at that provider sits idle until the first one resets, and with no alternative connected the request fails. Set `HEADRACE_RESPECT_PLAN_LIMITS=false` to use the second plan anyway. The setting applies to the gateway, MCP, DAG runs, the sandbox broker and memory consolidation. See [Provider terms](../SECURITY.md#responsible-usage--provider-terms) before you turn it off.
- **Data Governance Tags**: Accounts carry explicit `zeroDataRetention` and `allowedTrustTiers` metadata (`public`, `private`, `regulated`). Regulated repositories refuse to dispatch onto consumer plans that allow model training.
