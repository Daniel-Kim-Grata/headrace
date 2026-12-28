# When does routing by reset time help?

In the staggered example, Headrace serves all 36 tasks and round-robin serves 34. In the pinned example, the order reverses. Spending quota on flexible tasks leaves too little for later work that only one account can handle.

These are deterministic simulations. They measure how the [router](../packages/core/src/router.ts) allocates a fixed budget. They cannot predict a provider's reliability, latency, model quality or dollar savings.

## Run the comparison

From a source checkout with Node.js 24 or 26, install and build once. The replay itself runs offline and uses no saved accounts or API keys.

```sh
npm ci
npm run build
node examples/routing-benchmark.mjs
```

For machine-readable output, run `node examples/routing-benchmark.mjs --json`. The report includes the input batches and reset hours in account order. Each run records every reset and every task, including attempted accounts in order and the account that served it, or `null` when none did. Edit the [scenario definitions](../examples/routing-replay.mjs) to change the load.

## Results

Each row represents a separate 24-hour replay. Rows labeled “either” give the same totals from both round-robin starting positions.

| Scenario | Policy | Served | Unserved | Attempts | Successful failovers | Expired units | Remaining units |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Staggered | Headrace | 36 | 0 | 36 | 0 | 3 | 1 |
| Staggered | Round-robin, either | 34 | 2 | 34 | 0 | 6 | 0 |
| Synchronized | All three runs | 28 | 2 | 28 | 0 | 12 | 0 |
| Outage | Headrace | 8 | 2 | 20 | 8 | 16 | 16 |
| Outage | Round-robin, A first | 8 | 2 | 19 | 7 | 16 | 16 |
| Outage | Round-robin, B first | 8 | 2 | 18 | 6 | 16 | 16 |
| Pinned | Headrace | 10 | 4 | 10 | 0 | 10 | 20 |
| Pinned | Round-robin, either | 14 | 0 | 14 | 0 | 6 | 20 |

- **Staggered** — A resets at 01:00 UTC and B at 12:00. Eight tasks arrive at midnight, 18 at 01:00 and ten at noon. Headrace spends eight units on A before it resets. Round-robin spends four on each account, leaving just 16 units for the next 18 tasks.
- **Synchronized** — Both reset at noon. Eight tasks arrive at midnight and 22 at noon. All three runs serve the first eight and encounter the same 20-unit ceiling after the reset.
- **Outage** — Resets follow the staggered schedule. Four tasks arrive at midnight with A down, two at 01:00 with both down and four at 02:00 with B down. Everyone loses the same two tasks. More successful failovers here mean more failed first attempts, with no increase in completed work.
- **Pinned** — Eight flexible tasks arrive at midnight and six require A at 01:00. A resets at 02:00 and B at noon. The router has no advance knowledge of future demand. Round-robin leaves six units on A for the pinned tasks and Headrace leaves two.

## How to audit a run

1. A and B each start with ten units and each gets one refill of ten. Resets happen before arrivals at the same hour. Expired units are the unused balance immediately before a reset, even when there are no later arrivals. Remaining units stay available at the end of the replay. In every run, **served + expired + remaining = 40**.
2. Each policy handles the same sequential tasks with its own balances. Both accounts offer the same model, `gpt-5.3-codex`, for medium-weight backend implementation tasks. Headrace takes `routeTask`'s balanced selection. Round-robin uses that function's eligible candidates and quality floor, rotates in fixed account order after every dispatch and skips ineligible accounts. It runs twice, starting once with A and once with B.
3. Outages become visible only on dispatch. A failure consumes no units and allows one retry on a different eligible account. A successful retry counts as one failover and one served task. Each success spends one unit. A task with no eligible account counts as unserved with zero attempts. There is no queue, retry delay or persistent cooldown.
4. Both accounts share one provider. By default, Headrace stops using a provider's other subscriptions once one of them reaches its limit. The replay turns that off with `respectPlanLimits: false`, as `HEADRACE_RESPECT_PLAN_LIMITS=false` does for the gateway.

The [regression tests](../packages/core/test/routing-benchmark.test.ts) count successes before and after each reset, verify the retry traces and check both positive and negative cases. Run them with `npm test -- packages/core/test/routing-benchmark.test.ts`.
