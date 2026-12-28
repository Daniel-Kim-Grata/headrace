// Compare ordering policies with identical eligibility, reset clocks and failure schedules.
import { routeTask } from "@headrace/core";

const START = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;
const CAPACITY = 10;
const IDS = ["A", "B"];
const HOURS = 24;

/** @typedef {{id: string, reset: number, left: number}} Account */
/** @typedef {{hour: number, count: number, down?: string[], only?: string}} Batch */
/** @typedef {{name: string, resetHours: number[], batches: Batch[]}} Scenario */

/** @type {Scenario[]} */
const scenarios = [
  {
    name: "staggered",
    resetHours: [1, 12],
    batches: [
      { hour: 0, count: 8 },
      { hour: 1, count: 18 },
      { hour: 12, count: 10 },
    ],
  },
  {
    name: "synchronized",
    resetHours: [12, 12],
    batches: [
      { hour: 0, count: 8 },
      { hour: 12, count: 22 },
    ],
  },
  {
    name: "outage",
    resetHours: [1, 12],
    batches: [
      { hour: 0, count: 4, down: ["A"] },
      { hour: 1, count: 2, down: ["A", "B"] },
      { hour: 2, count: 4, down: ["B"] },
    ],
  },
  {
    name: "pinned",
    resetHours: [2, 12],
    batches: [
      { hour: 0, count: 8 },
      { hour: 1, count: 6, only: "A" },
    ],
  },
];

/**
 * @param {Account[]} accounts
 * @param {Batch} batch
 * @param {string[]} attempted
 * @param {number | null} cursor
 */
function choose(accounts, batch, attempted, cursor) {
  const nowMs = START + batch.hour * HOUR;
  /** @type {import("@headrace/core").AccountRecord[]} */
  const pool = accounts.map(({ id, left, reset }) => ({
    id,
    label: id,
    provider: "openai",
    planName: "synthetic",
    billingKind: "subscription",
    models: ["gpt-5.3-codex"],
    maxConcurrency: 1,
    activeTasks: 0,
    zeroDataRetention: false,
    allowedTrustTiers: ["private"],
    health: "healthy",
    reliabilityScore: 1,
    quota: {
      source: "mock",
      capturedAt: new Date(nowMs).toISOString(),
      windows: [
        {
          kind: "daily",
          windowDurationMs: HOURS * HOUR,
          resetsAt: new Date(START + reset * HOUR).toISOString(),
          remainingFraction: left / CAPACITY,
        },
      ],
    },
  }));
  const decision = routeTask(
    pool,
    {
      taskClass: "backend_implementation",
      promptSummary: "Synthetic task",
      preset: "balanced",
      excludeAccountIds: IDS.filter(
        (id) => attempted.includes(id) || (batch.only && id !== batch.only),
      ),
    },
    // The replay compares how two accounts at one provider are spent, so it turns off the default
    // stop at that provider's plan limit.
    { nowMs, respectPlanLimits: false },
  );

  if (!decision.selected) return null;
  if (cursor === null) return decision.selected.accountId;

  // Rotate across eligible accounts in fixed input order, never in score order.
  const eligible = new Set(
    decision.rankedCandidates
      .filter((c) => !c.belowQualityFloor || decision.usedQualityFloorFallback)
      .map((c) => c.accountId),
  );
  return [...IDS.slice(cursor), ...IDS.slice(0, cursor)].find((id) => eligible.has(id)) ?? null;
}

/**
 * @param {Scenario} scenario
 * @param {number | null} startIndex A null cursor delegates selection to Headrace.
 */
function replay({ resetHours, batches }, startIndex) {
  let cursor = startIndex;
  const policy = cursor === null ? "headrace" : `rr-${IDS[cursor]}`;
  const accounts = IDS.map((id, i) => {
    const reset = resetHours[i];
    if (reset === undefined) throw new Error(`Missing reset for ${id}`);
    return { id, reset, left: CAPACITY };
  });
  const resets = [];
  const tasks = [];
  // Include resets after the final arrival, but never expire the ending balance early.
  for (let hour = 0; hour < HOURS; hour++) {
    for (const account of accounts) {
      if (account.reset !== hour) continue;
      resets.push({ hour, account: account.id, expired: account.left });
      account.left = CAPACITY;
      account.reset += HOURS;
    }
    for (const batch of batches.filter((b) => b.hour === hour)) {
      for (let n = 0; n < batch.count; n++) {
        /** @type {string[]} */
        const attempted = [];
        let servedBy = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const id = choose(accounts, batch, attempted, cursor);
          if (!id) break;
          if (cursor !== null) cursor = (IDS.indexOf(id) + 1) % IDS.length;
          attempted.push(id);
          if (batch.down?.includes(id)) continue;
          const account = accounts.find((a) => a.id === id);
          if (!account || account.left <= 0) throw new Error(`Invalid dispatch to ${id}`);
          account.left--;
          servedBy = id;
          break;
        }
        tasks.push({ hour, attempted, servedBy });
      }
    }
  }

  const served = tasks.filter((t) => t.servedBy !== null).length;
  const summary = {
    served,
    unserved: tasks.length - served,
    attempts: tasks.reduce((sum, t) => sum + t.attempted.length, 0),
    failovers: tasks.filter((t) => t.attempted.length > 1 && t.servedBy !== null).length,
    expired: resets.reduce((sum, r) => sum + r.expired, 0),
    remaining: accounts.reduce((sum, a) => sum + a.left, 0),
  };
  return { policy, summary, resets, tasks };
}

export function benchmark() {
  return {
    start: new Date(START).toISOString(),
    hours: HOURS,
    capacityPerAccount: CAPACITY,
    accounts: [...IDS],
    scenarios: scenarios.map((s) => ({
      ...structuredClone(s),
      runs: [null, 0, 1].map((cursor) => replay(s, cursor)),
    })),
  };
}
