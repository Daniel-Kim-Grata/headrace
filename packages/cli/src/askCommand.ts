import os from "node:os";
import { AdapterRegistry, validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  ASK_CONSENSUS_PARALLEL_DEFAULT,
  ASK_CONSENSUS_PARALLEL_MAX,
  ASK_CONSENSUS_PARALLEL_MIN,
  ASK_MAX_TOKENS_MAX,
  ASK_MAX_TOKENS_MIN,
  type AskUsageSummary,
  AskValidationError,
  type HeadraceStore,
  HiveMemoryStore,
  QuotaReservationBook,
  RequestPacer,
  type RoutingDecision,
  type RoutingProfile,
  type RoutingRequest,
  type SwarmEvent,
  type SwarmRunRecord,
  type TaskClass,
  type TaskWeight,
  assertSafeAccountId,
  buildAskGatewayRequest,
  buildAskMessages,
  buildConsensusSwarmRequest,
  buildSpilloverLedgerEntry,
  compileStageContext,
  extractAskUsageFromEnvelope,
  extractConsensusSummary,
  formatAskProvenanceFooter,
  formatConsensusOutput,
  isAccountUnavailable,
  lookupModelSpec,
  mergeQuotaSnapshot,
  parseVirtualModelAlias,
  resolveMonotonicTrustTier,
  routeTask,
  scrubAskText,
} from "@headrace/core";
import { type SwarmSpecInput, executeSwarm } from "@headrace/sandboxes";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_CONTROL_TIMEOUT_MS = 10_000;
const GATEWAY_COMPLETION_TIMEOUT_MS = 120_000;

const VALID_TASK_CLASSES: ReadonlySet<TaskClass> = new Set([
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

const VALID_WEIGHTS: ReadonlySet<TaskWeight> = new Set(["light", "medium", "heavy"]);

const ALLOWED_ASK_FLAGS = new Set([
  "class",
  "preset",
  "weight",
  "trust",
  "zero-retention",
  "model",
  "account",
  "stream",
  "with-hive",
  "workspace",
  "cwd",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "json",
  "help",
  "profile",
  "system",
  "max-tokens",
  "dry-run",
  "consensus",
  "parallel",
  "cross-family",
]);

const SAFE_PROFILE_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ASK_USAGE = [
  "Usage:",
  '  headrace ask "<prompt>" [--profile <id>] [--preset <p>] [--class <taskClass>] [--weight <w>]',
  "               [--trust public|private|regulated] [--zero-retention] [--model <id|alias>]",
  "               [--account <id>] [--system <text>] [--max-tokens <1..128000>] [--stream]",
  "               [--dry-run] [--consensus [--parallel <2..4>] [--cross-family[=false]]]",
  "               [--with-hive] [--workspace <id>] [--cwd <dir>]",
  "               [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>]",
  "               [--home <dir>] [--json]",
].join("\n");

export interface AskCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
  resolveProfile?: (id: string) => RoutingProfile | null;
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

function parsePlainJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function makeScrubber(
  tokens: Array<string | undefined>,
  homeDir: string,
): (text: string) => string {
  const active = tokens.filter((t): t is string => typeof t === "string" && t.length > 0);
  return (text: string): string => {
    let out = text;
    for (const tok of active) {
      out = out.split(tok).join("[REDACTED]");
    }
    return scrubAskText(out, homeDir);
  };
}

function redactSecretTokensOnly(text: string, tokens: Array<string | undefined>): string {
  let out = text;
  for (const tok of tokens) {
    if (typeof tok === "string" && tok.length > 0) {
      out = out.split(tok).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Strips ANSI/C1 control sequences from a single streamed delta chunk WITHOUT trimming
 * leading/trailing spaces (which are semantically significant in token streams).
 */
function sanitizeStreamDelta(raw: string, tokens: Array<string | undefined>): string {
  const redacted = redactSecretTokensOnly(raw, tokens);
  let out = "";
  let i = 0;
  const len = redacted.length;
  while (i < len) {
    const code = redacted.charCodeAt(i);
    if (code === 0x1b) {
      const next = i + 1 < len ? redacted.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < len && redacted.charCodeAt(i) >= 0x30 && redacted.charCodeAt(i) <= 0x3f) i += 1;
        while (i < len && redacted.charCodeAt(i) >= 0x20 && redacted.charCodeAt(i) <= 0x2f) i += 1;
        if (i < len && redacted.charCodeAt(i) >= 0x40 && redacted.charCodeAt(i) <= 0x7e) i += 1;
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        i += 2;
        while (i < len) {
          const c = redacted.charCodeAt(i);
          if (c === 0x07 || c === 0x9c) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < len && redacted.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x7e ? 2 : 1;
      continue;
    }
    if (code === 0x9b) {
      i += 1;
      while (i < len && redacted.charCodeAt(i) >= 0x30 && redacted.charCodeAt(i) <= 0x3f) i += 1;
      while (i < len && redacted.charCodeAt(i) >= 0x20 && redacted.charCodeAt(i) <= 0x2f) i += 1;
      if (i < len && redacted.charCodeAt(i) >= 0x40 && redacted.charCodeAt(i) <= 0x7e) i += 1;
      continue;
    }
    if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      i += 1;
      while (i < len) {
        const c = redacted.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && i + 1 < len && redacted.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if ((code <= 0x1f && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += redacted[i] ?? "";
    i += 1;
  }
  return out;
}

function buildRequestSignal(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal;
}

function extractErrorMessage(parsed: Record<string, unknown> | null, fallback: string): string {
  if (!parsed) return fallback;
  if (typeof parsed.error === "string" && parsed.error.trim()) {
    return parsed.error.trim();
  }
  if (
    parsed.error &&
    typeof parsed.error === "object" &&
    !Array.isArray(parsed.error) &&
    typeof (parsed.error as Record<string, unknown>).message === "string"
  ) {
    const msg = String((parsed.error as Record<string, unknown>).message).trim();
    if (msg) return msg;
  }
  if (typeof parsed.message === "string" && parsed.message.trim()) {
    return parsed.message.trim();
  }
  return fallback;
}

function formatDryRunDecision(
  decision: Partial<RoutingDecision>,
  meta: {
    profile?: string;
    viaGateway?: string;
    homeDir: string;
  },
): string {
  const lines: string[] = [];
  const prefix = meta.viaGateway ? "ASK DRY-RUN (gateway)" : "ASK DRY-RUN";
  const profTag = meta.profile ? ` · profile=${scrubAskText(meta.profile, meta.homeDir)}` : "";
  lines.push(`${prefix}${profTag}`);
  if (decision.selected) {
    const sel = decision.selected;
    const score = sel.breakdown?.totalScore;
    const spill = sel.breakdown?.spilloverUrgency;
    lines.push(
      `  Selected: ${scrubAskText(sel.provider, meta.homeDir)}/${scrubAskText(sel.modelId, meta.homeDir)} (${scrubAskText(sel.accountId, meta.homeDir)})${typeof score === "number" ? ` · score=${score.toFixed(3)}` : ""}${typeof spill === "number" ? ` · spillover=${spill.toFixed(2)}` : ""}`,
    );
  } else {
    lines.push("  Selected: none (no eligible account)");
  }
  if (typeof decision.explanation === "string" && decision.explanation.trim()) {
    lines.push(`  Reason:   ${scrubAskText(decision.explanation, meta.homeDir)}`);
  }
  const ranked = Array.isArray(decision.rankedCandidates) ? decision.rankedCandidates : [];
  if (ranked.length > 1) {
    lines.push("  Alternatives:");
    for (const c of ranked.slice(1, 4)) {
      lines.push(
        `    - ${scrubAskText(c.provider, meta.homeDir)}/${scrubAskText(c.modelId, meta.homeDir)} (${scrubAskText(c.accountId, meta.homeDir)}) score=${c.breakdown.totalScore.toFixed(3)}`,
      );
    }
  }
  return lines.join("\n");
}

function formatConsensusDryRunText(
  plan: Record<string, unknown>,
  profileId: string | undefined,
  homeDir: string,
): string {
  const lines: string[] = [];
  const profTag = profileId ? ` · profile=${scrubAskText(profileId, homeDir)}` : "";
  const preset = typeof plan.preset === "string" ? scrubAskText(plan.preset, homeDir) : "balanced";
  const families = Array.isArray(plan.modelFamilies)
    ? plan.modelFamilies.map((f) => scrubAskText(String(f), homeDir)).join(", ")
    : "";
  lines.push(
    `CONSENSUS DRY-RUN PLAN (fanout · preset=${preset}${profTag}${families ? ` · families=[${families}]` : ""})`,
  );
  const workers = Array.isArray(plan.workers) ? plan.workers : [];
  for (const rawW of workers) {
    if (!rawW || typeof rawW !== "object" || Array.isArray(rawW)) continue;
    const w = rawW as Record<string, unknown>;
    const wid = scrubAskText(String(w.workerId ?? "worker"), homeDir);
    const acc = w.accountId ? scrubAskText(String(w.accountId), homeDir) : "UNASSIGNED";
    const mod = w.modelId ? scrubAskText(String(w.modelId), homeDir) : "?";
    const fam = w.family ? ` [${scrubAskText(String(w.family), homeDir)}]` : "";
    lines.push(`  • ${wid}: ${acc}/${mod}${fam}`);
  }
  if (
    plan.synthesizer &&
    typeof plan.synthesizer === "object" &&
    !Array.isArray(plan.synthesizer)
  ) {
    const s = plan.synthesizer as Record<string, unknown>;
    const sacc = s.accountId ? scrubAskText(String(s.accountId), homeDir) : "?";
    const smod = s.modelId ? scrubAskText(String(s.modelId), homeDir) : "?";
    lines.push(`  ◆ synthesizer: ${sacc}/${smod}`);
  }
  return lines.join("\n");
}

function isSwarmRecordObject(value: unknown): value is SwarmRunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Partial<SwarmRunRecord>;
  return (
    typeof obj.swarmId === "string" && typeof obj.status === "string" && Array.isArray(obj.results)
  );
}

function isValidRoutingProfile(value: unknown): value is RoutingProfile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Partial<RoutingProfile>;
  return typeof obj.id === "string" && typeof obj.preset === "string";
}

function isSafeSwarmEventsPath(rawPath: string): boolean {
  return (
    rawPath.startsWith("/api/swarms/") &&
    !rawPath.includes("://") &&
    !rawPath.includes("..") &&
    !/[\r\n\0]/.test(rawPath)
  );
}

/**
 * Executes `headrace ask "<prompt>"` in single-model or `--consensus` mode,
 * supporting both offline local-pool execution and `--gateway <url>` dispatch.
 */
export async function runAskCommand(opts: AskCommandOptions): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps, resolveProfile } = opts;

  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();
  const nowFn = deps?.nowMs ?? (() => opts.nowMs);
  const fetchFn = deps?.fetch ?? fetch;
  const asJson = flags.json === true;

  if (flags.help === true) {
    io.stdout(ASK_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_ASK_FLAGS.has(key)) {
      const safeKey = scrubAskText(key, userHomeDir) || "unknown";
      io.stderr(`Unknown or unsupported flag '--${safeKey}' for 'headrace ask'.\n${ASK_USAGE}`);
      return 1;
    }
  }

  const prompt = positionals.join(" ").trim();
  if (!prompt) {
    io.stderr('Please provide a prompt: headrace ask "<prompt>" [--preset drain_first]');
    return 1;
  }

  const explicitClass = flags.class !== undefined;
  const explicitPreset = flags.preset !== undefined;
  const explicitWeight = flags.weight !== undefined;
  const explicitTrust = flags.trust !== undefined;
  const explicitZdr = flags["zero-retention"] !== undefined;

  const taskClassRes = helpers.validateEnumFlag(
    flags.class,
    VALID_TASK_CLASSES,
    "class",
    "backend_implementation",
  );
  if (!taskClassRes.ok) {
    io.stderr(taskClassRes.error);
    return 1;
  }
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
  const weightRes = helpers.validateEnumFlag(flags.weight, VALID_WEIGHTS, "weight", "medium");
  if (!weightRes.ok) {
    io.stderr(weightRes.error);
    return 1;
  }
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

  let parsedModel: ReturnType<typeof parseVirtualModelAlias>;
  try {
    parsedModel = parseVirtualModelAlias(typeof flags.model === "string" ? flags.model : undefined);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid '--model'.");
    return 1;
  }

  let preferredAccountId: string | undefined;
  if (flags.account !== undefined) {
    if (typeof flags.account !== "string" || !flags.account.trim()) {
      io.stderr("Flag '--account' requires a valid account ID.");
      return 1;
    }
    try {
      preferredAccountId = assertSafeAccountId(flags.account.trim());
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid '--account'.");
      return 1;
    }
  }

  let systemPrompt: string | undefined;
  if (flags.system !== undefined) {
    if (typeof flags.system !== "string" || !flags.system.trim()) {
      io.stderr("Flag '--system' requires a non-empty system prompt string.");
      return 1;
    }
    systemPrompt = flags.system.trim();
  }

  let maxTokens: number | undefined;
  if (flags["max-tokens"] !== undefined) {
    const maxTokRes = helpers.parseStrictIntFlag(
      flags["max-tokens"],
      "max-tokens",
      ASK_MAX_TOKENS_MIN,
      ASK_MAX_TOKENS_MAX,
    );
    if (!maxTokRes.ok) {
      io.stderr(maxTokRes.error);
      return 1;
    }
    maxTokens = maxTokRes.value;
  }

  let profileId: string | undefined;
  if (flags.profile !== undefined) {
    if (typeof flags.profile !== "string" || !flags.profile.trim()) {
      io.stderr("Flag '--profile' requires a valid routing profile ID.");
      return 1;
    }
    const candidate = flags.profile.trim();
    if (!SAFE_PROFILE_ID_REGEX.test(candidate) || UNSAFE_KEYS.has(candidate.toLowerCase())) {
      io.stderr("Invalid '--profile' ID. Use 1..64 characters matching [a-zA-Z0-9._-].");
      return 1;
    }
    profileId = candidate;
  }

  const consensus = flags.consensus === true;
  const stream = flags.stream === true;
  const dryRun = flags["dry-run"] === true;

  if (consensus && stream) {
    io.stderr("Flag '--stream' cannot be combined with '--consensus'.");
    return 1;
  }

  let consensusParallel = ASK_CONSENSUS_PARALLEL_DEFAULT;
  if (flags.parallel !== undefined) {
    if (!consensus) {
      io.stderr("Flag '--parallel' is only supported with '--consensus'.");
      return 1;
    }
    const parRes = helpers.parseStrictIntFlag(
      flags.parallel,
      "parallel",
      ASK_CONSENSUS_PARALLEL_MIN,
      ASK_CONSENSUS_PARALLEL_MAX,
    );
    if (!parRes.ok) {
      io.stderr(parRes.error);
      return 1;
    }
    consensusParallel = parRes.value;
  }

  const crossFamily = flags["cross-family"] !== false;
  const hasGatewayFlag = flags.gateway !== undefined;

  // Resolve named profile offline (or locally when available for consensus)
  let resolvedProfile: RoutingProfile | null = null;
  if (profileId && !hasGatewayFlag) {
    resolvedProfile = resolveProfile ? resolveProfile(profileId) : null;
    if (!resolvedProfile) {
      io.stderr(`Unknown routing profile '${scrubAskText(profileId, userHomeDir)}'.`);
      return 1;
    }
  } else if (profileId && consensus && resolveProfile) {
    resolvedProfile = resolveProfile(profileId);
  }

  const effectiveTaskClass: TaskClass = explicitClass
    ? taskClassRes.value
    : (parsedModel.taskClass ?? resolvedProfile?.taskClass ?? taskClassRes.value);
  const effectivePreset = explicitPreset
    ? presetRes.value
    : (parsedModel.preset ?? resolvedProfile?.preset ?? presetRes.value);
  const effectiveWeight: TaskWeight = explicitWeight
    ? weightRes.value
    : (resolvedProfile?.weight ?? weightRes.value);
  const effectiveTrustTier = resolveMonotonicTrustTier(
    explicitTrust ? trustRes.value : undefined,
    resolvedProfile?.trustTier,
  );
  const requireZeroDataRetention =
    flags["zero-retention"] === true || resolvedProfile?.requireZeroDataRetention === true;

  // Optional Hive context compilation (`--with-hive`)
  let compiledPrompt = prompt;
  let hiveContextRecordIds: string[] = [];
  let workspaceId: string | undefined;
  if (typeof flags.workspace === "string" || typeof flags.cwd === "string") {
    try {
      workspaceId = helpers.resolveCliWorkspace(flags);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  if (flags["with-hive"] === true) {
    let wsId: string;
    try {
      wsId = workspaceId ?? helpers.resolveCliWorkspace(flags);
      workspaceId = wsId;
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
    const hiveStore = new HiveMemoryStore(store);
    const allowZdrRecords = requireZeroDataRetention || effectiveTrustTier === "regulated";
    const hits = hiveStore.query({
      workspaceId: wsId,
      query: prompt,
      maxTrustTier: effectiveTrustTier,
      allowZeroDataRetention: allowZdrRecords,
      includeQuarantined: false,
      limit: 8,
    });
    if (hits.length > 0) {
      const packet = compileStageContext({
        goal: prompt,
        stage: {
          id: "ask",
          title: "Direct CLI Prompt",
          description: prompt,
          taskClass: effectiveTaskClass,
        },
        trustTier: effectiveTrustTier,
        accountZeroDataRetention: allowZdrRecords,
        dependencies: [],
        hiveHits: hits,
      });
      compiledPrompt = packet.prompt;
      hiveContextRecordIds = packet.includedRecordIds;
    }
  }

  let messages: ReturnType<typeof buildAskMessages>;
  try {
    messages = buildAskMessages(compiledPrompt, systemPrompt);
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : "Invalid prompt.");
    return 1;
  }

  // =========================================================================
  // GATEWAY MODE (`--gateway <url>`)
  // =========================================================================
  if (hasGatewayFlag) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const scrubInit = makeScrubber([], userHomeDir);
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : "Invalid '--gateway' URL."));
      return 1;
    }

    const authTokenFile =
      typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"].trim() : undefined;
    if (flags["auth-token-file"] !== undefined && !authTokenFile) {
      io.stderr("Flag '--auth-token-file' requires a valid file path.");
      return 1;
    }
    const adminTokenFile =
      typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"].trim() : undefined;
    if (flags["admin-token-file"] !== undefined && !adminTokenFile) {
      io.stderr("Flag '--admin-token-file' requires a valid file path.");
      return 1;
    }
    const plistDir =
      typeof flags["plist-dir"] === "string" && flags["plist-dir"].trim()
        ? flags["plist-dir"].trim()
        : undefined;

    let target: ReturnType<typeof resolveLocalGatewayBridgeTarget>;
    try {
      target = resolveLocalGatewayBridgeTarget({
        gatewayUrl: rawGatewayUrl,
        authTokenFile,
        adminTokenFile,
        allowAdmin: false,
        allowLiveSwarms: consensus && !dryRun,
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubInit(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    if (!target.isLoopback && authTokenFile) {
      io.stderr("Refusing to attach gateway auth token to a non-loopback '--gateway' URL.");
      return 1;
    }
    if (!target.isLoopback && adminTokenFile) {
      io.stderr("Refusing to attach gateway admin token to a non-loopback '--gateway' URL.");
      return 1;
    }

    const secretTokens = [target.authToken, target.adminToken];
    const scrub = makeScrubber(secretTokens, userHomeDir);
    const bearerForLoopback = target.isLoopback ? target.authToken : undefined;
    const adminForLoopback = target.isLoopback ? target.adminToken : undefined;

    // -----------------------------------------------------------------------
    // Gateway `--consensus` mode (`POST /api/swarms` -> SSE -> `GET /api/swarms/:id`)
    // -----------------------------------------------------------------------
    if (consensus) {
      // If a named profile wasn't found locally, resolve it from gateway `/api/profiles/:id`
      if (profileId && !resolvedProfile) {
        try {
          const profRes = await fetchFn(
            `${target.url}/api/profiles/${encodeURIComponent(profileId)}`,
            {
              method: "GET",
              headers: {
                accept: "application/json",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              },
              redirect: "error",
              signal: buildRequestSignal(io.signal, GATEWAY_CONTROL_TIMEOUT_MS),
            },
          );
          const profText = await readBoundedResponseText(profRes, MAX_GATEWAY_RESPONSE_BYTES);
          const profObj = parsePlainJsonObject(profText);
          if (!profRes.ok) {
            io.stderr(
              scrub(
                extractErrorMessage(
                  profObj,
                  `Failed to load profile '${profileId}' from gateway (HTTP ${profRes.status}).`,
                ),
              ),
            );
            return 1;
          }
          const candidate =
            profObj && isValidRoutingProfile(profObj.profile)
              ? profObj.profile
              : isValidRoutingProfile(profObj)
                ? profObj
                : null;
          if (!candidate) {
            io.stderr("Gateway returned an invalid profile payload.");
            return 1;
          }
          resolvedProfile = candidate;
        } catch (err) {
          io.stderr(scrub(err instanceof Error ? err.message : String(err)));
          return 1;
        }
      }

      let swarmBody: ReturnType<typeof buildConsensusSwarmRequest>;
      try {
        swarmBody = buildConsensusSwarmRequest({
          prompt: compiledPrompt,
          systemPrompt,
          parallel: consensusParallel,
          crossFamily,
          dryRun,
          preset: explicitPreset ? presetRes.value : parsedModel.preset,
          trustTier: explicitTrust ? trustRes.value : undefined,
          requireZeroDataRetention: explicitZdr ? flags["zero-retention"] === true : undefined,
          profile: resolvedProfile,
          workspaceId,
        });
      } catch (err) {
        io.stderr(
          scrub(
            err instanceof AskValidationError || err instanceof Error ? err.message : String(err),
          ),
        );
        return 1;
      }

      return helpers.withSigintAbort(async (signal) => {
        try {
          const res = await fetchFn(`${target.url}/api/swarms`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              ...(!dryRun && adminForLoopback
                ? { "x-headrace-admin-token": adminForLoopback }
                : {}),
            },
            body: JSON.stringify(swarmBody),
            redirect: "error",
            signal: buildRequestSignal(signal, GATEWAY_CONTROL_TIMEOUT_MS),
          });
          const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
          const body = parsePlainJsonObject(rawText);
          if (!res.ok) {
            io.stderr(
              scrub(
                `Gateway consensus error (HTTP ${res.status}): ${extractErrorMessage(body, rawText.slice(0, 400))}`,
              ),
            );
            return 1;
          }
          if (!body) {
            io.stderr("Gateway returned an invalid consensus response payload.");
            return 1;
          }

          // Dry-run (`200`)
          if (dryRun) {
            if (asJson) {
              io.stdout(
                JSON.stringify(
                  {
                    viaGateway: target.url,
                    consensus: true,
                    dryRun: true,
                    ...(profileId ? { profile: profileId } : {}),
                    ...body,
                  },
                  null,
                  2,
                ),
              );
            } else {
              const planObj =
                body.dryRunPlan &&
                typeof body.dryRunPlan === "object" &&
                !Array.isArray(body.dryRunPlan)
                  ? (body.dryRunPlan as Record<string, unknown>)
                  : body;
              io.stdout(formatConsensusDryRunText(planObj, profileId, userHomeDir));
            }
            return 0;
          }

          const inlineRecord = isSwarmRecordObject(body.record)
            ? body.record
            : isSwarmRecordObject(body)
              ? body
              : undefined;

          // Synchronous terminal record (`200`)
          if (
            inlineRecord &&
            (inlineRecord.status === "completed" ||
              inlineRecord.status === "failed" ||
              inlineRecord.status === "cancelled")
          ) {
            const summary = extractConsensusSummary(inlineRecord, userHomeDir);
            if (asJson) {
              io.stdout(
                JSON.stringify(
                  {
                    viaGateway: target.url,
                    consensus: true,
                    dryRun: false,
                    ...(profileId ? { profile: profileId } : {}),
                    swarmId: summary.swarmId,
                    status: summary.status,
                    summary,
                    record: inlineRecord,
                  },
                  null,
                  2,
                ),
              );
            } else {
              io.stdout(formatConsensusOutput(summary, userHomeDir));
            }
            return inlineRecord.status === "completed" ? 0 : 1;
          }

          // Async swarm (`202`): stream `/api/swarms/:id/events` then fetch `GET /api/swarms/:id`
          const swarmId =
            typeof body.swarmId === "string" && body.swarmId.trim()
              ? body.swarmId.trim()
              : typeof inlineRecord?.swarmId === "string"
                ? inlineRecord.swarmId
                : "";
          if (!swarmId) {
            io.stderr("Gateway returned an async consensus response without 'swarmId'.");
            return 1;
          }

          const rawEventsPath =
            typeof body.eventsUrl === "string" && isSafeSwarmEventsPath(body.eventsUrl)
              ? body.eventsUrl
              : `/api/swarms/${encodeURIComponent(swarmId)}/events`;

          let terminalStatus: SwarmRunRecord["status"] | undefined;
          let eventsRes: Response | null = null;
          try {
            eventsRes = await fetchFn(`${target.url}${rawEventsPath}`, {
              method: "GET",
              headers: {
                accept: "text/event-stream",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              },
              redirect: "error",
              signal: buildRequestSignal(signal, GATEWAY_COMPLETION_TIMEOUT_MS),
            });
          } catch (err) {
            if (!signal.aborted) throw err;
          }

          if (eventsRes?.ok && eventsRes.body) {
            const reader = eventsRes.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            let totalBytes = 0;
            const handleSseLine = (rawLine: string) => {
              const line = rawLine.trim();
              if (!line.startsWith("data:")) return;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") return;
              const evObj = parsePlainJsonObject(payload);
              if (!evObj) return;
              const ev = evObj as unknown as SwarmEvent;
              if (ev.kind === "swarm_completed") terminalStatus = "completed";
              else if (ev.kind === "swarm_failed") terminalStatus = "failed";
              else if (ev.kind === "swarm_cancelled") terminalStatus = "cancelled";
            };
            try {
              while (true) {
                if (signal.aborted) {
                  await reader.cancel().catch(() => {});
                  break;
                }
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                  totalBytes += value.byteLength;
                  if (totalBytes > MAX_GATEWAY_RESPONSE_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error("Gateway consensus stream exceeded 8 MiB limit.");
                  }
                  buf += decoder.decode(value, { stream: true });
                  const lines = buf.split("\n");
                  buf = lines.pop() ?? "";
                  for (const line of lines) handleSseLine(line);
                }
                if (terminalStatus) {
                  await reader.cancel().catch(() => {});
                  break;
                }
              }
              buf += decoder.decode();
              if (buf.trim()) handleSseLine(buf);
            } catch (err) {
              if (!signal.aborted) throw err;
              await reader.cancel().catch(() => {});
            } finally {
              reader.releaseLock();
            }
          }

          if (signal.aborted) {
            await fetchFn(`${target.url}/api/swarms/${encodeURIComponent(swarmId)}/cancel`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
                ...(adminForLoopback ? { "x-headrace-admin-token": adminForLoopback } : {}),
              },
              body: "{}",
              redirect: "error",
              signal: AbortSignal.timeout(GATEWAY_CONTROL_TIMEOUT_MS),
            }).catch(() => {});
            io.stderr(`Consensus swarm '${scrub(swarmId)}' cancelled.`);
            return 1;
          }

          const finalRes = await fetchFn(
            `${target.url}/api/swarms/${encodeURIComponent(swarmId)}`,
            {
              method: "GET",
              headers: {
                accept: "application/json",
                ...(bearerForLoopback ? { authorization: `Bearer ${bearerForLoopback}` } : {}),
              },
              redirect: "error",
              signal: buildRequestSignal(signal, GATEWAY_CONTROL_TIMEOUT_MS),
            },
          );
          const finalText = await readBoundedResponseText(finalRes, MAX_GATEWAY_RESPONSE_BYTES);
          const finalObj = parsePlainJsonObject(finalText);
          if (!finalRes.ok) {
            io.stderr(
              scrub(
                `Failed to fetch consensus swarm '${swarmId}' (HTTP ${finalRes.status}): ${extractErrorMessage(finalObj, finalText.slice(0, 300))}`,
              ),
            );
            return 1;
          }
          const finalRecord = isSwarmRecordObject(finalObj?.record)
            ? finalObj.record
            : isSwarmRecordObject(finalObj)
              ? finalObj
              : inlineRecord;
          if (!finalRecord) {
            io.stderr("Gateway returned an invalid consensus swarm record.");
            return 1;
          }

          const summary = extractConsensusSummary(finalRecord, userHomeDir);
          if (asJson) {
            io.stdout(
              JSON.stringify(
                {
                  viaGateway: target.url,
                  consensus: true,
                  dryRun: false,
                  ...(profileId ? { profile: profileId } : {}),
                  swarmId: summary.swarmId,
                  status: summary.status,
                  summary,
                  record: finalRecord,
                },
                null,
                2,
              ),
            );
          } else {
            io.stdout(formatConsensusOutput(summary, userHomeDir));
          }
          const finalStatus = finalRecord.status ?? terminalStatus ?? "completed";
          return finalStatus === "completed" ? 0 : 1;
        } catch (err) {
          if (signal.aborted) {
            io.stderr("Consensus swarm aborted by caller.");
            return 1;
          }
          io.stderr(scrub(err instanceof Error ? err.message : String(err)));
          return 1;
        }
      }, io.signal);
    }

    // -----------------------------------------------------------------------
    // Gateway single-model `--dry-run` (`POST /api/route/explain`)
    // -----------------------------------------------------------------------
    const explicitTaskClassHeader = explicitClass ? taskClassRes.value : parsedModel.taskClass;
    let gwReq: ReturnType<typeof buildAskGatewayRequest>;
    try {
      gwReq = buildAskGatewayRequest({
        prompt: compiledPrompt,
        systemPrompt,
        model: typeof flags.model === "string" ? flags.model : undefined,
        profile: profileId,
        preset: explicitPreset
          ? presetRes.value
          : parsedModel.preset !== undefined
            ? parsedModel.preset
            : profileId
              ? undefined
              : effectivePreset,
        taskClass: explicitTaskClassHeader,
        weight: explicitWeight ? weightRes.value : profileId ? undefined : weightRes.value,
        trustTier: explicitTrust ? trustRes.value : profileId ? undefined : trustRes.value,
        requireZeroDataRetention: explicitZdr
          ? flags["zero-retention"] === true
          : profileId
            ? undefined
            : false,
        stream,
        maxTokens,
        dryRun,
        bearerToken: bearerForLoopback,
      });
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }

    if (dryRun) {
      try {
        const res = await fetchFn(`${target.url}${gwReq.path}`, {
          method: gwReq.method,
          headers: gwReq.headers,
          body: JSON.stringify(gwReq.body),
          redirect: "error",
          signal: buildRequestSignal(io.signal, GATEWAY_CONTROL_TIMEOUT_MS),
        });
        const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
        const parsed = parsePlainJsonObject(rawText);
        if (!res.ok) {
          io.stderr(
            scrub(
              `Gateway route explain failed (HTTP ${res.status}): ${extractErrorMessage(parsed, rawText.slice(0, 400))}`,
            ),
          );
          return 1;
        }
        if (!parsed) {
          io.stderr("Gateway returned an invalid route explanation payload.");
          return 1;
        }
        const decision = parsed as unknown as Partial<RoutingDecision>;
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                viaGateway: target.url,
                dryRun: true,
                ...(profileId ? { profile: profileId } : {}),
                hiveContextRecordIds,
                ...parsed,
              },
              null,
              2,
            ),
          );
        } else {
          io.stdout(
            formatDryRunDecision(decision, {
              profile: profileId,
              viaGateway: target.url,
              homeDir: userHomeDir,
            }),
          );
        }
        return decision.selected ? 0 : 1;
      } catch (err) {
        io.stderr(scrub(err instanceof Error ? err.message : String(err)));
        return 1;
      }
    }

    // -----------------------------------------------------------------------
    // Gateway single-model live completion (`POST /v1/chat/completions`)
    // -----------------------------------------------------------------------
    try {
      const gwResult = await helpers.withSigintAbort(async (signal) => {
        const res = await fetchFn(`${target.url}${gwReq.path}`, {
          method: gwReq.method,
          headers: gwReq.headers,
          body: JSON.stringify(gwReq.body),
          redirect: "error",
          signal: buildRequestSignal(signal, GATEWAY_COMPLETION_TIMEOUT_MS),
        });

        const accountId = res.headers.get("x-headrace-account") ?? undefined;
        const modelId = res.headers.get("x-headrace-model") ?? undefined;
        const provider = res.headers.get("x-headrace-provider") ?? undefined;
        const responsePreset = res.headers.get("x-headrace-preset") ?? effectivePreset;
        const responseTaskClass = res.headers.get("x-headrace-task-class") ?? effectiveTaskClass;
        const score = res.headers.get("x-headrace-score") ?? undefined;
        const spilloverUrgency = res.headers.get("x-headrace-spillover-urgency") ?? undefined;

        if (!res.ok) {
          const errRaw = await readBoundedResponseText(res, 16 * 1024).catch(() => "");
          const errParsed = parsePlainJsonObject(errRaw);
          const errText = scrub(extractErrorMessage(errParsed, errRaw.slice(0, 500)));
          return { ok: false as const, error: `Gateway error (HTTP ${res.status}): ${errText}` };
        }

        let content = "";
        let streamedToStdout = false;
        let usage: AskUsageSummary | undefined;
        const writeStreamChunk = io.stdoutRaw;

        if (stream && res.body) {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let totalBytes = 0;
          let currentEvent = "";
          let streamError: string | undefined;
          let lastChunkEndedWithNewline = false;
          const handleLine = (rawLine: string) => {
            const line = rawLine.trim();
            if (!line) {
              currentEvent = "";
              return;
            }
            if (line.startsWith("event:")) {
              currentEvent = line.slice(6).trim();
              return;
            }
            if (!line.startsWith("data:")) return;
            const payload = line.slice(5).trim();
            if (!payload || payload === "[DONE]") return;
            const chunkObj = parsePlainJsonObject(payload);
            if (!chunkObj) {
              if (currentEvent === "error") {
                streamError = scrub(payload);
              }
              return;
            }
            const chunk = chunkObj as {
              type?: unknown;
              error?: { message?: unknown } | string;
              choices?: Array<{ delta?: { content?: unknown } }>;
            };
            if (currentEvent === "error" || chunk.type === "error" || chunk.error) {
              const errMsg =
                typeof chunk.error === "string"
                  ? chunk.error
                  : chunk.error && typeof chunk.error.message === "string"
                    ? chunk.error.message
                    : payload;
              streamError = scrub(String(errMsg || "Gateway stream interrupted."));
              return;
            }
            const chunkUsage = extractAskUsageFromEnvelope(chunkObj);
            if (chunkUsage) usage = chunkUsage;
            const delta = Array.isArray(chunk.choices)
              ? chunk.choices[0]?.delta?.content
              : undefined;
            if (typeof delta === "string" && delta) {
              const safeDelta = sanitizeStreamDelta(delta, secretTokens);
              content += safeDelta;
              if (!asJson && writeStreamChunk && safeDelta) {
                streamedToStdout = true;
                lastChunkEndedWithNewline = safeDelta.endsWith("\n");
                writeStreamChunk(safeDelta);
              }
            }
          };
          try {
            while (true) {
              if (signal.aborted) {
                await reader.cancel().catch(() => {});
                return { ok: false as const, error: "Aborted by caller." };
              }
              const { value, done } = await reader.read();
              if (done) break;
              if (value) {
                totalBytes += value.byteLength;
                if (totalBytes > MAX_GATEWAY_RESPONSE_BYTES) {
                  await reader.cancel().catch(() => {});
                  throw new Error("Gateway stream exceeded 8 MiB limit.");
                }
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split("\n");
                buf = lines.pop() ?? "";
                for (const line of lines) handleLine(line);
              }
            }
            buf += decoder.decode();
            if (buf.trim()) handleLine(buf);
          } catch (err) {
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              return { ok: false as const, error: "Aborted by caller." };
            }
            throw err;
          } finally {
            reader.releaseLock();
            if (streamedToStdout && !lastChunkEndedWithNewline && writeStreamChunk) {
              writeStreamChunk("\n");
            }
          }
          if (streamError) {
            return { ok: false as const, error: `Gateway stream error: ${streamError}` };
          }
        } else {
          const rawText = await readBoundedResponseText(res, MAX_GATEWAY_RESPONSE_BYTES);
          const json = parsePlainJsonObject(rawText);
          if (!json) {
            return {
              ok: false as const,
              error: "Gateway returned an invalid completion JSON payload.",
            };
          }
          const choices = Array.isArray(json.choices) ? json.choices : [];
          const firstChoice =
            choices[0] && typeof choices[0] === "object" && !Array.isArray(choices[0])
              ? (choices[0] as Record<string, unknown>)
              : undefined;
          const firstMessage =
            firstChoice?.message &&
            typeof firstChoice.message === "object" &&
            !Array.isArray(firstChoice.message)
              ? (firstChoice.message as Record<string, unknown>)
              : undefined;
          content =
            typeof firstMessage?.content === "string"
              ? redactSecretTokensOnly(firstMessage.content, secretTokens)
              : "";
          usage = extractAskUsageFromEnvelope(json);
        }

        return {
          ok: true as const,
          accountId,
          modelId,
          provider,
          responsePreset,
          responseTaskClass,
          score,
          spilloverUrgency,
          usage,
          content,
          streamedToStdout,
        };
      }, io.signal);

      if (!gwResult.ok) {
        io.stderr(scrub(gwResult.error));
        return 1;
      }

      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              viaGateway: target.url,
              streamed: stream,
              accountId: gwResult.accountId,
              modelId: gwResult.modelId,
              ...(gwResult.provider ? { provider: gwResult.provider } : {}),
              ...(profileId ? { profile: profileId } : {}),
              preset: gwResult.responsePreset,
              taskClass: gwResult.responseTaskClass,
              score: gwResult.score,
              spilloverUrgency: gwResult.spilloverUrgency,
              ...(gwResult.usage ? { usage: gwResult.usage } : {}),
              hiveContextRecordIds,
              content: gwResult.content,
            },
            null,
            2,
          ),
        );
      } else {
        if (!gwResult.streamedToStdout) {
          io.stdout(scrub(gwResult.content));
        }
        io.stdout(
          formatAskProvenanceFooter(
            {
              provider: gwResult.provider,
              modelId: gwResult.modelId,
              accountId: gwResult.accountId,
              tokens: gwResult.usage,
              profile: profileId,
              preset: gwResult.responsePreset,
              taskClass: gwResult.responseTaskClass,
              score: gwResult.score,
              spilloverUrgency: gwResult.spilloverUrgency,
              viaGateway: true,
            },
            userHomeDir,
          ),
        );
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE MODE — CONSENSUS (`--consensus`)
  // =========================================================================
  if (consensus) {
    let consensusBody: ReturnType<typeof buildConsensusSwarmRequest>;
    try {
      consensusBody = buildConsensusSwarmRequest({
        prompt: compiledPrompt,
        systemPrompt,
        parallel: consensusParallel,
        crossFamily,
        dryRun,
        preset: explicitPreset ? presetRes.value : parsedModel.preset,
        trustTier: explicitTrust ? trustRes.value : undefined,
        requireZeroDataRetention: explicitZdr ? flags["zero-retention"] === true : undefined,
        profile: resolvedProfile,
        workspaceId,
      });
    } catch (err) {
      io.stderr(
        scrubAskText(
          err instanceof AskValidationError || err instanceof Error ? err.message : String(err),
          userHomeDir,
        ),
      );
      return 1;
    }

    const startNow = nowFn();
    const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
      store,
      startNow,
    );
    const excludedProviders = new Set(resolvedProfile?.excludedProviders ?? []);
    const excludedFamilies = new Set(resolvedProfile?.excludedFamilies ?? []);
    const effectiveAccounts = pool
      .filter((a) => !excludedProviders.has(a.provider))
      .map((a) => {
        if (excludedFamilies.size === 0) return a;
        const allowedModels = a.models.filter(
          (m) => !excludedFamilies.has(lookupModelSpec(m, customModels.models).family),
        );
        return { ...a, models: allowedModels };
      })
      .filter((a) => a.models.length > 0);
    if (
      effectiveAccounts.length === 0 &&
      (excludedProviders.size > 0 || excludedFamilies.size > 0)
    ) {
      io.stderr("No eligible accounts remain after applying profile constraints.");
      return 1;
    }

    const cwd = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const specInput: SwarmSpecInput = {
      goal: consensusBody.goal,
      topology: "fanout",
      preset: consensusBody.preset,
      trustTier: consensusBody.trustTier,
      requireZeroDataRetention: consensusBody.requireZeroDataRetention,
      maxConcurrency: consensusBody.maxParallel,
      ...(workspaceId ? { workspaceId } : {}),
      ...(cwd ? { workspacePath: cwd } : {}),
    };

    const adapters =
      deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: homeOverride });
    const execSwarmFn = deps?.executeSwarm ?? executeSwarm;

    try {
      const result = await helpers.withSigintAbort(
        (signal) =>
          execSwarmFn(specInput, {
            accounts: effectiveAccounts,
            adapters,
            store,
            authBroker,
            trajectoryTracker,
            cwd,
            workspaceId,
            dryRun,
            fanoutCount: consensusBody.fanoutCount,
            maxParallel: consensusBody.maxParallel,
            crossFamily: consensusBody.crossFamily,
            runSynthesizer: true,
            nowMs: deps?.nowMs,
            signal,
          }),
        io.signal,
      );

      if (!dryRun) {
        try {
          await authBroker.saveToStore(store, pool, trajectoryTracker, nowFn());
        } catch {
          // Best-effort auth-state persistence after consensus run.
        }
      }

      if (dryRun) {
        if (asJson) {
          io.stdout(
            JSON.stringify(
              {
                ...result,
                consensus: true,
                dryRun: true,
                ...(profileId ? { profile: profileId } : {}),
                hiveContextRecordIds,
              },
              null,
              2,
            ),
          );
        } else {
          const plan = (result.dryRunPlan ?? result) as unknown as Record<string, unknown>;
          io.stdout(formatConsensusDryRunText(plan, profileId, userHomeDir));
        }
        return 0;
      }

      const summary = extractConsensusSummary(result.record, userHomeDir);
      if (asJson) {
        io.stdout(
          JSON.stringify(
            {
              consensus: true,
              dryRun: false,
              ...(profileId ? { profile: profileId } : {}),
              swarmId: summary.swarmId,
              status: summary.status,
              hiveContextRecordIds,
              summary,
              record: result.record,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatConsensusOutput(summary, userHomeDir));
      }
      return result.record.status === "completed" ? 0 : 1;
    } catch (err) {
      io.stderr(scrubAskText(err instanceof Error ? err.message : String(err), userHomeDir));
      return 1;
    }
  }

  // =========================================================================
  // OFFLINE MODE — SINGLE MODEL (`--dry-run` or direct local pool dispatch)
  // =========================================================================
  const startNow = nowFn();
  const { pool, authBroker, trajectoryTracker, customModels } = helpers.loadHydratedPoolContext(
    store,
    startNow,
  );

  const pinnedAccountExcludeIds = preferredAccountId
    ? pool.filter((a) => a.id !== preferredAccountId).map((a) => a.id)
    : [];

  const buildLocalRoutingRequest = (excludeAccountIds: string[]): RoutingRequest => ({
    promptSummary: prompt.slice(0, 120),
    taskClass: effectiveTaskClass,
    preset: effectivePreset,
    weight: effectiveWeight,
    trustTier: effectiveTrustTier,
    requireZeroDataRetention,
    preferredModel: parsedModel.concreteModel,
    ...(preferredAccountId ? { preferredAccountId } : {}),
    ...(resolvedProfile?.excludedProviders?.length
      ? { excludedProviders: resolvedProfile.excludedProviders }
      : {}),
    ...(resolvedProfile?.excludedFamilies?.length
      ? { excludeFamilies: resolvedProfile.excludedFamilies }
      : {}),
    ...(resolvedProfile?.preferredProviders?.length
      ? { preferredProviders: resolvedProfile.preferredProviders }
      : {}),
    ...(resolvedProfile?.trafficClass ? { trafficClass: resolvedProfile.trafficClass } : {}),
    excludeAccountIds: [...new Set([...pinnedAccountExcludeIds, ...excludeAccountIds])],
  });

  if (dryRun) {
    authBroker.reconcileClock(pool, startNow);
    const decision = routeTask(pool, buildLocalRoutingRequest([]), {
      nowMs: startNow,
      observations: store.loadObservations(),
      customModelCatalog: customModels.models,
      customBenchmarkPriors: customModels.benchmarkPriors,
      trajectories: trajectoryTracker.forecastPool(pool, startNow),
      providerHealthMultipliers: authBroker.getProviderHealthMultipliers(startNow),
    });

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            dryRun: true,
            ...(profileId ? { profile: profileId } : {}),
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            weight: effectiveWeight,
            trustTier: effectiveTrustTier,
            requireZeroDataRetention,
            ...(preferredAccountId ? { accountId: preferredAccountId } : {}),
            hiveContextRecordIds,
            selected: decision.selected ?? null,
            explanation: decision.explanation,
            decision,
          },
          null,
          2,
        ),
      );
    } else {
      io.stdout(
        formatDryRunDecision(decision, {
          profile: profileId,
          homeDir: userHomeDir,
        }),
      );
    }
    return decision.selected ? 0 : 1;
  }

  const adapters = deps?.adapters ?? new AdapterRegistry(undefined, { headraceHome: homeOverride });
  const pacer = new RequestPacer();
  const quotaReservations = new QuotaReservationBook();
  const attemptedAccounts: string[] = [];
  const maxAttempts = Math.max(1, Math.min(pool.length + 2, 10));
  let lastError = "No eligible account available in pool.";

  try {
    const outcome = await helpers.withSigintAbort(async (signal) => {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const tickNow = Date.now();
        authBroker.reconcileClock(pool, tickNow);
        const decision = routeTask(pool, buildLocalRoutingRequest(attemptedAccounts), {
          nowMs: tickNow,
          observations: store.loadObservations(),
          customModelCatalog: customModels.models,
          customBenchmarkPriors: customModels.benchmarkPriors,
          trajectories: trajectoryTracker.forecastPool(pool, tickNow),
          providerHealthMultipliers: authBroker.getProviderHealthMultipliers(tickNow),
          quotaReservations,
        });
        if (!decision.selected) {
          lastError = decision.explanation;
          return null;
        }
        const selected = decision.selected;
        const account = pool.find((a) => a.id === selected.accountId);
        if (!account) return null;

        account.activeTasks += 1;
        const reservation =
          account.quota.windows.length > 0
            ? quotaReservations.reserveForTaskWeight(account.id, effectiveWeight, 300_000, tickNow)
            : null;
        let result: Awaited<ReturnType<AdapterRegistry["complete"]>> | null = null;
        let emittedStdoutDelta = false;
        let lastStdoutEndedWithNewline = false;
        const writeStreamChunk = io.stdoutRaw;
        try {
          await pacer.waitForSlot(account, signal);
          if (isAccountUnavailable(account, pool, Date.now())) {
            attemptedAccounts.push(account.id);
            continue;
          }
          const completionReq = {
            model: selected.modelId,
            messages,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          };
          if (stream) {
            result = await adapters.completeStream(
              account,
              completionReq,
              {
                onDelta: (chunk) => {
                  if (!asJson && writeStreamChunk && chunk) {
                    emittedStdoutDelta = true;
                    lastStdoutEndedWithNewline = chunk.endsWith("\n");
                    writeStreamChunk(chunk);
                  }
                },
              },
              signal,
            );
          } else {
            result = await adapters.complete(account, completionReq, signal);
          }
        } catch (err) {
          if (signal.aborted) {
            lastError = "Aborted by caller.";
            return null;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          const isUnsupportedAdapter = errMsg.includes("No provider adapter available");
          result = {
            ok: false,
            error: {
              accountId: account.id,
              provider: account.provider,
              modelId: selected.modelId,
              ...(isUnsupportedAdapter ? { localCode: "account_misconfigured" as const } : {}),
              message: errMsg,
            },
          };
        } finally {
          if (reservation) quotaReservations.release(reservation.id);
          account.activeTasks = Math.max(0, account.activeTasks - 1);
          if (emittedStdoutDelta && !lastStdoutEndedWithNewline && writeStreamChunk) {
            writeStreamChunk("\n");
          }
        }

        const completedNow = Date.now();
        if (result?.ok) {
          authBroker.recordSuccess(account, completedNow);
          if (result.response.updatedQuota) {
            account.quota = mergeQuotaSnapshot(account.quota, result.response.updatedQuota);
            trajectoryTracker.recordSnapshot(
              account.id,
              result.response.updatedQuota,
              completedNow,
            );
          }
          const ledgerEntry = buildSpilloverLedgerEntry({
            account,
            modelId: selected.modelId,
            taskClass: effectiveTaskClass,
            promptTokens: result.response.usage.promptTokens,
            completionTokens: result.response.usage.completionTokens,
            nowMs: completedNow,
          });
          try {
            store.appendLedgerEntry(ledgerEntry);
            store.appendAudit({
              timestamp: new Date(completedNow).toISOString(),
              kind: "route",
              summary: `CLI ask routed to ${account.id}/${selected.modelId} (attempt ${attempt})`,
              payload: {
                accountId: account.id,
                modelId: selected.modelId,
                taskClass: effectiveTaskClass,
                preset: effectivePreset,
                ...(profileId ? { profile: profileId } : {}),
                score: selected.breakdown.totalScore,
              },
            });
          } catch {
            // Telemetry failure should not mask a successful response.
          }
          return {
            account,
            selected,
            decision,
            response: result.response,
            attempts: attempt,
            ledgerEntry,
            streamedToStdout: emittedStdoutDelta,
          };
        }

        if (result && !result.ok) {
          if (result.error.aborted || signal.aborted) {
            lastError = "Aborted by caller.";
            return null;
          }
          const failover = authBroker.recordError(
            account,
            { ...result.error, modelId: result.error.modelId ?? selected.modelId },
            completedNow,
          );
          lastError = failover.summary;
          if (emittedStdoutDelta) {
            // Never silently concatenate a failover response after partial stdout chunks were printed.
            return null;
          }
          if (failover.action === "compact_or_fail_fast") {
            return null;
          }
          if (failover.action !== "reroute_capable_model") {
            attemptedAccounts.push(account.id);
          }
        }
      }
      return null;
    }, io.signal);

    if (!outcome) {
      io.stderr(`Headrace ask failed: ${scrubAskText(lastError, userHomeDir)}`);
      return 1;
    }

    if (asJson) {
      io.stdout(
        JSON.stringify(
          {
            accountId: outcome.account.id,
            accountLabel: outcome.account.label,
            provider: outcome.account.provider,
            modelId: outcome.selected.modelId,
            ...(profileId ? { profile: profileId } : {}),
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            attempts: outcome.attempts,
            streamed: stream,
            score: outcome.selected.breakdown,
            usage: outcome.response.usage,
            rescuedSpillover: outcome.ledgerEntry.rescuedSpillover,
            estimatedAvoidedPaygUsd: outcome.ledgerEntry.estimatedAvoidedPaygUsd,
            hiveContextRecordIds,
            content: outcome.response.content,
          },
          null,
          2,
        ),
      );
    } else {
      if (!outcome.streamedToStdout) {
        io.stdout(outcome.response.content);
      }
      io.stdout(
        formatAskProvenanceFooter(
          {
            provider: outcome.account.provider,
            modelId: outcome.selected.modelId,
            accountId: outcome.account.id,
            tokens: outcome.response.usage,
            profile: profileId,
            preset: effectivePreset,
            taskClass: effectiveTaskClass,
            score: outcome.selected.breakdown.totalScore,
            spilloverUrgency: outcome.selected.breakdown.spilloverUrgency,
            attempts: outcome.attempts,
          },
          userHomeDir,
        ),
      );
    }
    return 0;
  } catch (err) {
    io.stderr(scrubAskText(err instanceof Error ? err.message : String(err), userHomeDir));
    return 1;
  } finally {
    try {
      await authBroker.saveToStore(store, pool, trajectoryTracker, Date.now());
    } catch {
      // Never mask ask exit code on best-effort auth-state persistence failure.
    }
  }
}
