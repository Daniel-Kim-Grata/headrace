import { AdapterRegistry, assertSafeModelId, validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  ARENA_DEFAULT_CONTESTANTS,
  ARENA_MAX_CONTESTANTS,
  ARENA_MAX_PROMPT_CHARS,
  ARENA_MIN_CONTESTANTS,
  type ArenaRunRecord,
  type HeadraceStore,
  QuotaReservationBook,
  RequestPacer,
  type TaskClass,
  type TaskWeight,
  assertSafeArenaId,
  formatArenaComparisonTable,
  parseArenaAccountSpec,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import {
  type ArenaCompletionExecutor,
  DEFAULT_ARENA_TIMEOUT_SEC,
  MAX_ARENA_TIMEOUT_SEC,
  MAX_PERSISTED_ARENAS,
  createArenaService,
} from "@headrace/gateway";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_ARENA_GATEWAY_RESPONSE_BYTES = 8 * 1024 * 1024;

const VALID_TASK_CLASSES = new Set<TaskClass>([
  "architecture_planning",
  "backend_implementation",
  "frontend_ui_design",
  "bug_triage_debugging",
  "adversarial_code_review",
  "browser_e2e_qa",
  "mobile_qa",
  "multimodal_creative_review",
  "copy_and_scriptwriting",
  "quant_math_modeling",
  "fast_indexing_grep",
]);

const VALID_WEIGHTS = new Set<TaskWeight>(["light", "medium", "heavy"]);

export interface RunArenaCommandParams {
  positionals?: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps & {
    executeCompletion?: ArenaCompletionExecutor;
  };
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response body exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseCsvFlag(
  raw: string | boolean | undefined,
  flagName: string,
  minItems: number,
  maxItems: number,
): { ok: true; value?: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: `Flag '--${flagName}' requires a comma-separated list.` };
  }
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length < minItems || items.length > maxItems) {
    return {
      ok: false,
      error: `Flag '--${flagName}' must specify between ${minItems} and ${maxItems} entries.`,
    };
  }
  return { ok: true, value: items };
}

function makeScrubber(tokens: Array<string | undefined>): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return scrubSensitiveTelemetryText(redactPotentialSecrets(out));
  };
}

/**
 * Executes `headrace arena` in either remote/loopback gateway mode (`--gateway <url>`) or
 * direct local mode (supporting both `--dry-run` simulation and live multi-model execution).
 */
export async function runArenaCommand(params: RunArenaCommandParams): Promise<number> {
  const { positionals = [], flags, store, homeOverride, io, helpers, deps } = params;
  const asJson = flags.json === true;
  const dryRun = flags["dry-run"] === true;
  const full = flags.full === true;

  // Validate mutually exclusive --judge / --no-judge flags
  if (flags.judge === true && flags["no-judge"] === true) {
    io.stderr("Flags '--judge' and '--no-judge' cannot be combined.");
    return 1;
  }
  const judge = flags["no-judge"] !== true;

  // Subcommands: `headrace arena list` and `headrace arena show <id>`
  const isListSubcommand = positionals.length === 1 && positionals[0] === "list";
  const isShowSubcommand = positionals.length === 2 && positionals[0] === "show";

  let limit = 20;
  if (flags.limit !== undefined) {
    const limRes = helpers.parseStrictIntFlag(flags.limit, "limit", 1, MAX_PERSISTED_ARENAS);
    if (!limRes.ok) {
      io.stderr(limRes.error);
      return 1;
    }
    limit = limRes.value;
  }

  let gatewayUrl: string | undefined;
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid loopback HTTP or HTTPS URL.");
      return 1;
    }
    try {
      validateUpstreamBaseUrl(flags.gateway.trim());
      gatewayUrl = flags.gateway.trim();
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--gateway' URL.");
      return 1;
    }
  }

  const resolveGatewayTarget = (needsAdmin: boolean) => {
    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"] : undefined;
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"] : undefined;
    const plistDir = typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined;
    return resolveLocalGatewayBridgeTarget({
      gatewayUrl,
      authTokenFile,
      adminTokenFile,
      allowAdmin: needsAdmin,
      headraceHome: homeOverride ?? store.homeDir,
      plistDir,
      env: deps?.watchEnv,
      readTokenFile: helpers.readGatewayTokenFile,
    });
  };

  if (isListSubcommand) {
    if (gatewayUrl) {
      let target: ReturnType<typeof resolveGatewayTarget>;
      try {
        target = resolveGatewayTarget(false);
      } catch (err) {
        io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
        return 1;
      }
      const scrub = makeScrubber([target.authToken, target.adminToken]);
      const fetchFn = deps?.fetch ?? fetch;
      const headers: Record<string, string> = {};
      if (target.authToken) headers.authorization = `Bearer ${target.authToken}`;
      try {
        const res = await fetchFn(`${target.url}/api/arena?limit=${limit}`, {
          method: "GET",
          headers,
          redirect: "error",
          signal: io.signal,
        });
        const text = await readBoundedResponseText(res, MAX_ARENA_GATEWAY_RESPONSE_BYTES);
        const data = JSON.parse(text) as { runs?: ArenaRunRecord[]; error?: string };
        if (!res.ok) {
          io.stderr(scrub(data.error ?? `Gateway returned HTTP ${res.status}.`));
          return 1;
        }
        const runs = Array.isArray(data.runs) ? data.runs : [];
        if (asJson) {
          io.stdout(JSON.stringify({ runs }, null, 2));
        } else if (runs.length === 0) {
          io.stdout("No recorded arena runs.");
        } else {
          for (const run of runs) {
            io.stdout(
              `${run.arenaId}  [${run.status}]  ${run.createdAt}  contestants=${run.contestants.length}  wall=${run.totalDurationMs}ms`,
            );
          }
        }
        return 0;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
      store,
      nowMs,
    );
    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker,
      customModels,
      nowMs: deps?.nowMs,
    });
    const runs = service.listArenas(limit);
    if (asJson) {
      io.stdout(JSON.stringify({ runs }, null, 2));
    } else if (runs.length === 0) {
      io.stdout("No recorded arena runs.");
    } else {
      for (const run of runs) {
        io.stdout(
          `${run.arenaId}  [${run.status}]  ${run.createdAt}  contestants=${run.contestants.length}  wall=${run.totalDurationMs}ms`,
        );
      }
    }
    return 0;
  }

  if (isShowSubcommand) {
    let safeId: string;
    try {
      safeId = assertSafeArenaId(positionals[1] ?? "");
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid arena ID.");
      return 1;
    }

    if (gatewayUrl) {
      let target: ReturnType<typeof resolveGatewayTarget>;
      try {
        target = resolveGatewayTarget(false);
      } catch (err) {
        io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
        return 1;
      }
      const scrub = makeScrubber([target.authToken, target.adminToken]);
      const fetchFn = deps?.fetch ?? fetch;
      const headers: Record<string, string> = {};
      if (target.authToken) headers.authorization = `Bearer ${target.authToken}`;
      try {
        const res = await fetchFn(`${target.url}/api/arena/${encodeURIComponent(safeId)}`, {
          method: "GET",
          headers,
          redirect: "error",
          signal: io.signal,
        });
        const text = await readBoundedResponseText(res, MAX_ARENA_GATEWAY_RESPONSE_BYTES);
        const data = JSON.parse(text) as ArenaRunRecord & { error?: string };
        if (!res.ok) {
          io.stderr(scrub(data.error ?? `Gateway returned HTTP ${res.status}.`));
          return 1;
        }
        io.stdout(
          asJson ? JSON.stringify(data, null, 2) : formatArenaComparisonTable(data, { full }),
        );
        return 0;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
      store,
      nowMs,
    );
    const service = createArenaService({
      accounts: pool,
      store,
      authBroker,
      pacer: new RequestPacer(),
      quotaReservations: new QuotaReservationBook(),
      trajectoryTracker,
      customModels,
      nowMs: deps?.nowMs,
    });
    const found = service.getArena(safeId);
    if (!found) {
      io.stderr(`Arena '${safeId}' not found.`);
      return 1;
    }
    io.stdout(
      asJson ? JSON.stringify(found, null, 2) : formatArenaComparisonTable(found, { full }),
    );
    return 0;
  }

  // Standard arena run: parse & validate prompt and flags
  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    io.stderr(
      'Usage: headrace arena "<prompt>" [--models m1,m2] [--accounts a1,a2] [--count 2..4] [--class <c>] [--preset <p>] [--weight <w>] [--judge|--no-judge] [--judge-model <m>] [--timeout-sec <n>] [--trust <t>] [--zero-retention] [--dry-run] [--full] [--gateway <url>] [--auth-token-file <p>] [--admin-token-file <p>] [--json] [--home <dir>]',
    );
    return 1;
  }
  if (prompt.length > ARENA_MAX_PROMPT_CHARS) {
    io.stderr(`Prompt exceeds maximum length of ${ARENA_MAX_PROMPT_CHARS} characters.`);
    return 1;
  }

  const modelsCsv = parseCsvFlag(
    flags.models,
    "models",
    ARENA_MIN_CONTESTANTS,
    ARENA_MAX_CONTESTANTS,
  );
  if (!modelsCsv.ok) {
    io.stderr(modelsCsv.error);
    return 1;
  }
  let models: string[] | undefined;
  if (modelsCsv.value) {
    models = [];
    for (const m of modelsCsv.value) {
      try {
        models.push(assertSafeModelId(m));
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : `Invalid model '${m}'.`);
        return 1;
      }
    }
  }

  const accountsCsv = parseCsvFlag(
    flags.accounts,
    "accounts",
    ARENA_MIN_CONTESTANTS,
    ARENA_MAX_CONTESTANTS,
  );
  if (!accountsCsv.ok) {
    io.stderr(accountsCsv.error);
    return 1;
  }
  let accounts: string[] | undefined;
  if (accountsCsv.value) {
    accounts = [];
    for (const a of accountsCsv.value) {
      try {
        const spec = parseArenaAccountSpec(a);
        accounts.push(spec.poolId ? `${spec.accountId}:${spec.poolId}` : spec.accountId);
      } catch (err) {
        io.stderr(err instanceof Error ? err.message : `Invalid account '${a}'.`);
        return 1;
      }
    }
  }

  let count: number | undefined;
  if (flags.count !== undefined) {
    const cntRes = helpers.parseStrictIntFlag(
      flags.count,
      "count",
      ARENA_MIN_CONTESTANTS,
      ARENA_MAX_CONTESTANTS,
    );
    if (!cntRes.ok) {
      io.stderr(cntRes.error);
      return 1;
    }
    count = cntRes.value;
  } else if (!models && !accounts) {
    count = ARENA_DEFAULT_CONTESTANTS;
  }

  const classRes = helpers.validateEnumFlag(
    flags.class,
    VALID_TASK_CLASSES,
    "class",
    "backend_implementation",
  );
  if (!classRes.ok) {
    io.stderr(classRes.error);
    return 1;
  }
  const taskClass = classRes.value;

  const presetRes = helpers.validateEnumFlag(
    flags.preset,
    helpers.validPresets,
    "preset",
    "balanced",
  );
  if (!presetRes.ok) {
    io.stderr(presetRes.error);
    return 1;
  }
  const preset = presetRes.value;

  const weightRes = helpers.validateEnumFlag(flags.weight, VALID_WEIGHTS, "weight", "medium");
  if (!weightRes.ok) {
    io.stderr(weightRes.error);
    return 1;
  }
  const weight = weightRes.value;

  const trustRes = helpers.validateEnumFlag(
    flags.trust,
    helpers.validTrustTiers,
    "trust",
    "private",
  );
  if (!trustRes.ok) {
    io.stderr(trustRes.error);
    return 1;
  }
  const trustTier = trustRes.value;
  const requireZeroDataRetention = flags["zero-retention"] === true || trustTier === "regulated";

  let judgeModel: string | undefined;
  if (flags["judge-model"] !== undefined) {
    if (typeof flags["judge-model"] !== "string" || !flags["judge-model"].trim()) {
      io.stderr("Flag '--judge-model' requires a non-empty model ID.");
      return 1;
    }
    try {
      judgeModel = assertSafeModelId(flags["judge-model"].trim());
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--judge-model'.");
      return 1;
    }
  }

  let timeoutSec = DEFAULT_ARENA_TIMEOUT_SEC;
  if (flags["timeout-sec"] !== undefined) {
    const toRes = helpers.parseStrictIntFlag(
      flags["timeout-sec"],
      "timeout-sec",
      1,
      MAX_ARENA_TIMEOUT_SEC,
    );
    if (!toRes.ok) {
      io.stderr(toRes.error);
      return 1;
    }
    timeoutSec = toRes.value;
  }

  const requestBody = {
    prompt,
    ...(models ? { models } : {}),
    ...(accounts ? { accounts } : {}),
    ...(count !== undefined ? { count } : {}),
    taskClass,
    preset,
    weight,
    judge,
    ...(judgeModel ? { judgeModel } : {}),
    trustTier,
    requireZeroDataRetention,
    timeoutSec,
    dryRun,
  };

  // Mode 1: Remote or Loopback Gateway execution
  if (gatewayUrl) {
    let target: ReturnType<typeof resolveGatewayTarget>;
    try {
      target = resolveGatewayTarget(!dryRun);
    } catch (err) {
      io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
      return 1;
    }
    const scrub = makeScrubber([target.authToken, target.adminToken]);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (!dryRun && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    try {
      const res = await fetchFn(`${target.url}/api/arena`, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        redirect: "error",
        signal: io.signal,
      });
      const text = await readBoundedResponseText(res, MAX_ARENA_GATEWAY_RESPONSE_BYTES);
      let parsed: ArenaRunRecord & { error?: string };
      try {
        parsed = JSON.parse(text) as ArenaRunRecord & { error?: string };
      } catch {
        io.stderr(scrub(`Gateway returned invalid JSON (HTTP ${res.status}).`));
        return 1;
      }
      if (!res.ok) {
        io.stderr(scrub(parsed.error ?? `Gateway returned HTTP ${res.status}.`));
        return 1;
      }
      io.stdout(
        asJson ? JSON.stringify(parsed, null, 2) : formatArenaComparisonTable(parsed, { full }),
      );
      return parsed.status === "failed" ? 1 : 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // Mode 2: Direct local execution / dry-run
  const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
  const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
    store,
    nowMs,
  );
  const adapters =
    deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: store.homeDir });
  let stateMutated = false;

  const service = createArenaService({
    accounts: pool,
    store,
    authBroker,
    adapters,
    executeCompletion: deps?.executeCompletion,
    pacer: new RequestPacer(),
    quotaReservations: new QuotaReservationBook(),
    trajectoryTracker,
    customModels,
    nowMs: deps?.nowMs,
    onStateMutated: () => {
      stateMutated = true;
    },
  });

  try {
    const record = await helpers.withSigintAbort(
      (signal) => service.runArena(requestBody, { signal }),
      io.signal,
    );
    if (stateMutated && !dryRun) {
      await authBroker.saveToStore(
        store,
        pool,
        trajectoryTracker,
        deps?.nowMs ? deps.nowMs() : Date.now(),
      );
    }
    io.stdout(
      asJson ? JSON.stringify(record, null, 2) : formatArenaComparisonTable(record, { full }),
    );
    return record.status === "failed" ? 1 : 0;
  } catch (err) {
    io.stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
    return 1;
  } finally {
    service.close();
  }
}
