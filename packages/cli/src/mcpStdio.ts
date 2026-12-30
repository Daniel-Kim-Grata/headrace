import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type CollectHostInfraOptions,
  type CollectLocalTelemetryOptions,
  type CustomModelCatalogConfig,
  HeadraceStore,
  HiveCoordinationStore,
  HiveMemoryStore,
  type HostInfraHealthSnapshot,
  type LocalTelemetrySnapshot,
  QuotaReservationBook,
  QuotaTrajectoryTracker,
  type RadarReport,
  collectHostInfraHealth,
  collectLocalTelemetry,
  normalizePlanGroup,
  redactPotentialSecrets,
  resolveHeadraceHome,
  scanStalledSessions,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import {
  type McpContext,
  type SanitizedHostHeadroomReport,
  handleMcpJsonRpcRequest,
} from "@headrace/gateway";
import { evaluateHostHeadroom, probeHostHeadroom } from "@headrace/sandboxes";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  readDaemonPlistConfig,
  readGatewayTokenFile,
} from "./daemon.js";

export const MAX_STDIO_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_GATEWAY_MCP_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS = 120_000;
const RADAR_CACHE_TTL_MS = 15_000;
const HEADROOM_CACHE_TTL_MS = 5_000;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const VALID_MCP_BRIDGE_MODES = new Set<McpBridgeMode>(["auto", "gateway", "direct"]);

export type McpBridgeMode = "auto" | "gateway" | "direct";
export type AdminHeaderScope = "none" | "live_swarms_only" | "all";

export interface ResolveLocalGatewayBridgeTargetOptions {
  gatewayUrl?: string;
  authTokenFile?: string;
  adminTokenFile?: string;
  allowLiveSwarms?: boolean;
  allowAdmin?: boolean;
  headraceHome?: string;
  plistDir?: string;
  env?: NodeJS.ProcessEnv;
  readTokenFile?: (filePath: string) => string;
}

export interface ResolvedGatewayBridgeTarget {
  url: string;
  mcpUrl: string;
  isLoopback: boolean;
  source: "explicit" | "plist" | "default";
  headraceHome: string;
  authToken?: string;
  authTokenPath?: string;
  authTokenSource?: "flag" | "env" | "plist" | "vault";
  adminToken?: string;
  adminTokenPath?: string;
  adminTokenSource?: "flag" | "env" | "plist" | "vault";
  adminScope: AdminHeaderScope;
}

export interface StdioMcpBridgeOptions {
  mode?: McpBridgeMode;
  target: ResolvedGatewayBridgeTarget;
  headraceHome?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  fetch?: typeof fetch;
  readTokenFile?: (filePath: string) => string;
  nowMs?: () => number;
  collectLocalTelemetry?: (
    options?: CollectLocalTelemetryOptions,
  ) => Promise<LocalTelemetrySnapshot>;
  collectHostInfraHealth?: (options?: CollectHostInfraOptions) => Promise<HostInfraHealthSnapshot>;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  maxMessageBytes?: number;
  requestTimeoutMs?: number;
  signal?: AbortSignal;
  installSignalHandlers?: boolean;
}

export interface StdioMcpBridgeStats {
  messagesReceived: number;
  gatewayRequests: number;
  directRequests: number;
  authRetries: number;
  authFailures: number;
  parseErrors: number;
  oversizedErrors: number;
}

export interface StdioMcpBridgeHandle {
  start: () => Promise<void>;
  close: () => Promise<void>;
  getStats: () => StdioMcpBridgeStats;
}

export function isLoopbackUrl(parsedUrl: URL): boolean {
  return LOOPBACK_HOSTNAMES.has(parsedUrl.hostname.toLowerCase());
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    return "127.0.0.1";
  }
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function tryRealpathForVaultCheck(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
  try {
    return realpathFn(resolved);
  } catch {
    // Resolve the nearest existing ancestor + remaining tail (handles macOS /var -> /private/var
    // and non-existent target files cleanly).
    let ancestor = path.dirname(resolved);
    while (true) {
      try {
        const realAncestor = realpathFn(ancestor);
        const tail = path.relative(ancestor, resolved);
        return path.resolve(realAncestor, tail);
      } catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          return resolved;
        }
        ancestor = parent;
      }
    }
  }
}

function normalizePathForVaultComparison(targetPath: string): string {
  return process.platform === "darwin" || process.platform === "win32"
    ? targetPath.toLowerCase()
    : targetPath;
}

function isRelativePathInside(
  rootDir: string,
  candidatePath: string,
  allowEqual: boolean,
): boolean {
  const normRoot = normalizePathForVaultComparison(rootDir);
  const normCand = normalizePathForVaultComparison(candidatePath);
  const rel = path.relative(normRoot, normCand);
  if (rel === "") return allowEqual;
  return (
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

function isRegularNonSymlinkInsideVault(candidatePath: string, headraceHome: string): boolean {
  try {
    const st = fs.lstatSync(candidatePath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const vaultRoot = path.join(headraceHome, "vault");
    const realpathFn = fs.realpathSync.native ?? fs.realpathSync;
    const realVault = realpathFn(vaultRoot);
    const realCand = realpathFn(candidatePath);
    return isRelativePathInside(realVault, realCand, false);
  } catch {
    return false;
  }
}

function isPathUnderVault(candidatePath: string, headraceHome: string): boolean {
  const vaultRoots: string[] = [path.resolve(headraceHome, "vault")];
  try {
    const defaultVaultRoot = path.resolve(os.homedir(), ".headrace", "vault");
    if (!vaultRoots.includes(defaultVaultRoot)) {
      vaultRoots.push(defaultVaultRoot);
    }
  } catch {
    // Ignore environments without a resolvable home directory.
  }

  const resolvedCand = path.resolve(candidatePath);
  const realCand = tryRealpathForVaultCheck(resolvedCand);

  for (const vaultRoot of vaultRoots) {
    if (isRelativePathInside(vaultRoot, resolvedCand, true)) {
      return true;
    }
    const realVault = tryRealpathForVaultCheck(vaultRoot);
    if (isRelativePathInside(realVault, realCand, true)) {
      return true;
    }
  }
  return false;
}

function validateHeaderTokenValue(token: string, label: string): string {
  const trimmed = token.trim();
  if (!trimmed || !/^[\x21-\x7e]+$/.test(trimmed)) {
    throw new Error(`${label} contains invalid HTTP header characters.`);
  }
  return trimmed;
}

function tryReadOptionalLoopbackTokenFile(
  candidatePath: string,
  readTokenFile: (filePath: string) => string,
): string | undefined {
  let exists = false;
  try {
    const st = fs.lstatSync(candidatePath);
    exists = !st.isSymbolicLink() && st.isFile();
  } catch {
    exists = false;
  }
  if (!exists) return undefined;
  try {
    const tok = readTokenFile(candidatePath);
    return validateHeaderTokenValue(tok, "Gateway token");
  } catch {
    return undefined;
  }
}

/**
 * Resolves the target Headrace gateway URL and least-privilege auth/admin token configuration
 * for local stdio MCP bridging and watch monitoring.
 *
 * Security invariants:
 * - Never prints or logs raw token values.
 * - Never auto-discovers or transmits local `$HEADRACE_HOME/vault/*` tokens to non-loopback URLs.
 * - Only loads admin tokens when explicitly opted in (`--allow-live-swarms`, `--allow-admin`,
 *   `--admin-token-file`, or `HEADRACE_ADMIN_TOKEN`).
 */
export function resolveLocalGatewayBridgeTarget(
  options: ResolveLocalGatewayBridgeTargetOptions = {},
): ResolvedGatewayBridgeTarget {
  const env = options.env ?? process.env;
  const readTokenFile = options.readTokenFile ?? readGatewayTokenFile;
  const headraceHome = path.resolve(resolveHeadraceHome(options.headraceHome ?? env.HEADRACE_HOME));
  const plist = readDaemonPlistConfig(options.plistDir);

  let rawUrl: string;
  let source: "explicit" | "plist" | "default";
  if (typeof options.gatewayUrl === "string" && options.gatewayUrl.trim()) {
    rawUrl = options.gatewayUrl.trim();
    source = "explicit";
  } else if (plist.exists) {
    const host = formatHostForUrl(plist.host ?? DEFAULT_DAEMON_HOST);
    const port = plist.port ?? DEFAULT_DAEMON_PORT;
    rawUrl = `http://${host}:${port}`;
    source = "plist";
  } else {
    rawUrl = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
    source = "default";
  }

  const parsedUrl = validateUpstreamBaseUrl(rawUrl);
  const url = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
  const mcpUrl = `${url}/mcp`;
  const isLoopback = isLoopbackUrl(parsedUrl);

  const vaultAuthPath = path.join(headraceHome, "vault", "gateway-auth.token");
  const legacyVaultAuthPath = path.join(headraceHome, "vault", "gateway.token");
  const vaultAdminPath = path.join(headraceHome, "vault", "gateway-admin.token");

  // 1. Auth token resolution: --auth-token-file -> HEADRACE_GATEWAY_TOKEN -> (loopback ONLY) plist/vault
  let authToken: string | undefined;
  let authTokenPath: string | undefined;
  let authTokenSource: ResolvedGatewayBridgeTarget["authTokenSource"];

  if (typeof options.authTokenFile === "string" && options.authTokenFile.trim()) {
    const resolvedFile = path.resolve(options.authTokenFile.trim());
    if (!isLoopback && isPathUnderVault(resolvedFile, headraceHome)) {
      throw new Error("Refusing to send local Headrace vault auth token to a non-loopback URL.");
    }
    authToken = validateHeaderTokenValue(readTokenFile(resolvedFile), "Gateway auth token");
    authTokenPath = resolvedFile;
    authTokenSource = "flag";
  } else if (env.HEADRACE_GATEWAY_TOKEN?.trim()) {
    authToken = validateHeaderTokenValue(env.HEADRACE_GATEWAY_TOKEN, "HEADRACE_GATEWAY_TOKEN");
    authTokenSource = "env";
  } else if (isLoopback) {
    const candidates: Array<{ filePath: string; src: "plist" | "vault" }> = [];
    if (plist.authTokenFile && isRegularNonSymlinkInsideVault(plist.authTokenFile, headraceHome)) {
      candidates.push({ filePath: plist.authTokenFile, src: "plist" });
    }
    candidates.push({ filePath: vaultAuthPath, src: "vault" });
    candidates.push({ filePath: legacyVaultAuthPath, src: "vault" });

    for (const candidate of candidates) {
      const tok = tryReadOptionalLoopbackTokenFile(candidate.filePath, readTokenFile);
      if (tok) {
        authToken = tok;
        authTokenPath = candidate.filePath;
        authTokenSource = candidate.src;
        break;
      }
    }
  }

  // 2. Least-privilege admin token resolution
  const envAdminToken = env.HEADRACE_ADMIN_TOKEN?.trim();
  const wantsAdmin = Boolean(
    options.allowLiveSwarms ||
      options.allowAdmin ||
      (typeof options.adminTokenFile === "string" && options.adminTokenFile.trim()) ||
      envAdminToken,
  );

  let adminToken: string | undefined;
  let adminTokenPath: string | undefined;
  let adminTokenSource: ResolvedGatewayBridgeTarget["adminTokenSource"];
  let adminScope: AdminHeaderScope = "none";

  if (wantsAdmin) {
    if (options.allowAdmin) {
      adminScope = "all";
    } else if (options.allowLiveSwarms) {
      adminScope = "live_swarms_only";
    } else if (
      (typeof options.adminTokenFile === "string" && options.adminTokenFile.trim()) ||
      envAdminToken
    ) {
      adminScope = "all";
    }

    if (typeof options.adminTokenFile === "string" && options.adminTokenFile.trim()) {
      const resolvedFile = path.resolve(options.adminTokenFile.trim());
      if (!isLoopback && isPathUnderVault(resolvedFile, headraceHome)) {
        throw new Error("Refusing to send local Headrace vault admin token to a non-loopback URL.");
      }
      adminToken = validateHeaderTokenValue(readTokenFile(resolvedFile), "Gateway admin token");
      adminTokenPath = resolvedFile;
      adminTokenSource = "flag";
    } else if (envAdminToken) {
      adminToken = validateHeaderTokenValue(envAdminToken, "HEADRACE_ADMIN_TOKEN");
      adminTokenSource = "env";
    } else if (isLoopback) {
      const adminCandidates: Array<{ filePath: string; src: "plist" | "vault" }> = [];
      if (
        plist.adminTokenFile &&
        isRegularNonSymlinkInsideVault(plist.adminTokenFile, headraceHome)
      ) {
        adminCandidates.push({ filePath: plist.adminTokenFile, src: "plist" });
      }
      adminCandidates.push({ filePath: vaultAdminPath, src: "vault" });

      for (const candidate of adminCandidates) {
        const tok = tryReadOptionalLoopbackTokenFile(candidate.filePath, readTokenFile);
        if (tok) {
          adminToken = tok;
          adminTokenPath = candidate.filePath;
          adminTokenSource = candidate.src;
          break;
        }
      }
    }
  }

  return {
    url,
    mcpUrl,
    isLoopback,
    source,
    headraceHome,
    ...(authToken ? { authToken } : {}),
    ...(authTokenPath ? { authTokenPath } : {}),
    ...(authTokenSource ? { authTokenSource } : {}),
    ...(adminToken ? { adminToken } : {}),
    ...(adminTokenPath ? { adminTokenPath } : {}),
    ...(adminTokenSource ? { adminTokenSource } : {}),
    adminScope,
  };
}

/**
 * Decides whether `X-Headrace-Admin-Token` should be attached to an outgoing gateway MCP request.
 * Under `live_swarms_only` (`--allow-live-swarms`), strictly authorizes only live
 * `headrace_swarm_start` (`dryRun !== true`), `headrace_arena` (`dryRun !== true`), and
 * `headrace_session_handoff` (`action === "execute"`) calls; alert mutations
 * (`ack`/`ack_all`/`evaluate`) and other admin calls require `all` (`--allow-admin`).
 */
export function shouldAttachAdminHeader(
  adminScope: AdminHeaderScope,
  parsedRpc: Record<string, unknown>,
): boolean {
  if (adminScope === "none") return false;
  if (adminScope === "all") return true;
  if (!Object.hasOwn(parsedRpc, "method") || parsedRpc.method !== "tools/call") return false;
  if (!Object.hasOwn(parsedRpc, "params")) return false;
  const params = parsedRpc.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  const p = params as Record<string, unknown>;
  if (
    !Object.hasOwn(p, "name") ||
    (p.name !== "headrace_swarm_start" &&
      p.name !== "headrace_arena" &&
      p.name !== "headrace_session_handoff")
  ) {
    return false;
  }
  if (!Object.hasOwn(p, "arguments")) return false;
  const args = p.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const a = args as Record<string, unknown>;
  if (p.name === "headrace_session_handoff") {
    return Object.hasOwn(a, "action") && a.action === "execute";
  }
  if (!Object.hasOwn(a, "dryRun")) return true;
  return a.dryRun === undefined || a.dryRun === false;
}

function projectSafeAccount(account: AccountRecord): Record<string, unknown> {
  const safePlanGroup = normalizePlanGroup(account.planGroup);
  return {
    id: account.id,
    label: account.label,
    provider: account.provider,
    planName: account.planName,
    ...(safePlanGroup ? { planGroup: safePlanGroup } : {}),
    billingKind: account.billingKind,
    adapterKind: account.adapterKind,
    ...(account.useHostHome !== undefined ? { useHostHome: account.useHostHome } : {}),
    ...(account.quotaPools ? { quotaPools: account.quotaPools } : {}),
    ...(account.effortCap ? { effortCap: account.effortCap } : {}),
    models: account.models,
    unsupportedModels: account.unsupportedModels,
    maxConcurrency: account.maxConcurrency,
    activeTasks: account.activeTasks,
    zeroDataRetention: account.zeroDataRetention,
    allowedTrustTiers: account.allowedTrustTiers,
    health: account.health,
    reliabilityScore: account.reliabilityScore,
    cooldownUntil: account.cooldownUntil,
    ...(account.lastProbedAt ? { lastProbedAt: account.lastProbedAt } : {}),
    quota: account.quota,
  };
}

function fileStamp(filePath: string): string {
  try {
    const st = fs.lstatSync(filePath);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function makeAbortError(message = "Gateway MCP response read aborted."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => {});
    throw makeAbortError();
  }
  if (!res.body) {
    let onAbort: (() => void) | undefined;
    const textPromise = res.text();
    try {
      const text = signal
        ? await new Promise<string>((resolve, reject) => {
            onAbort = () => reject(makeAbortError());
            if (signal.aborted) {
              reject(makeAbortError());
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            textPromise.then(resolve, reject);
          })
        : await textPromise;
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new Error(`Gateway MCP response exceeded ${maxBytes}-byte limit.`);
      }
      return text;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      void textPromise.catch(() => {});
    }
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(makeAbortError());
          void reader.cancel().catch(() => {});
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  void abortPromise?.catch(() => {});
  try {
    while (true) {
      const readPromise = reader.read();
      if (abortPromise) {
        void readPromise.catch(() => {});
      }
      const { value, done } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (signal?.aborted) {
        throw makeAbortError();
      }
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Gateway MCP response exceeded ${maxBytes}-byte limit.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) {
      void reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released or stream cancelled on abort.
    }
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function makeJsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: { code, message },
  };
}

function isNetworkFailureError(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  const msg = err.message.toLowerCase();
  const cause = (err as { cause?: unknown }).cause;
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "").toUpperCase()
      : "";
  const errCode = "code" in err ? String((err as { code?: unknown }).code ?? "").toUpperCase() : "";
  const code = errCode || causeCode;
  if (
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "EHOSTUNREACH" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    code === "EPIPE" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("connect") ||
    msg.includes("socket") ||
    msg.includes("network") ||
    msg.includes("unreachable")
  );
}

class DirectMcpRuntime {
  private readonly store: HeadraceStore;
  private readonly hiveStore: HiveMemoryStore;
  private readonly coordStore: HiveCoordinationStore;
  private readonly quotaReservations = new QuotaReservationBook();
  private accounts: AccountRecord[] = [];
  private authBroker: AuthBroker;
  private trajectoryTracker = new QuotaTrajectoryTracker();
  private customModels: CustomModelCatalogConfig = {};
  private lastPoolStamp = "";
  private lastAuthStamp = "";
  private lastModelsStamp = "";
  private initialized = false;
  private cachedRadar?: { atMs: number; report: RadarReport };
  private cachedHeadroom?: { atMs: number; report: SanitizedHostHeadroomReport };

  constructor(
    private readonly headraceHome: string,
    private readonly options: {
      collectLocalTelemetry?: (
        options?: CollectLocalTelemetryOptions,
      ) => Promise<LocalTelemetrySnapshot>;
      collectHostInfraHealth?: (
        options?: CollectHostInfraOptions,
      ) => Promise<HostInfraHealthSnapshot>;
      radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
      antigravityBrainRoots?: string[];
    },
  ) {
    this.store = new HeadraceStore(headraceHome);
    this.hiveStore = new HiveMemoryStore(this.store);
    this.coordStore = new HiveCoordinationStore(this.store);
    this.authBroker = new AuthBroker({ lockDir: this.store.locksDir });
  }

  private refreshIfChanged(nowMs: number): void {
    const poolStamp = fileStamp(this.store.poolPath);
    const authStamp = fileStamp(this.store.authStatePath);
    const modelsStamp = fileStamp(this.store.customModelsPath);

    if (
      this.initialized &&
      poolStamp === this.lastPoolStamp &&
      authStamp === this.lastAuthStamp &&
      modelsStamp === this.lastModelsStamp
    ) {
      return;
    }

    this.accounts = this.store.loadPool();
    this.authBroker = new AuthBroker({ lockDir: this.store.locksDir });
    this.trajectoryTracker = new QuotaTrajectoryTracker();
    try {
      this.authBroker.loadFromStore(this.store, this.accounts, this.trajectoryTracker, nowMs);
    } catch {
      // Tolerate missing/corrupt auth-state in read-first direct bridge mode.
    }
    this.trajectoryTracker.recordPool(this.accounts, nowMs);
    this.customModels = this.store.loadCustomModels();
    this.lastPoolStamp = poolStamp;
    this.lastAuthStamp = authStamp;
    this.lastModelsStamp = modelsStamp;
    this.initialized = true;
    this.cachedRadar = undefined;
  }

  async handle(
    parsed: Record<string, unknown>,
    nowMs: number,
  ): Promise<{ statusCode: number; response: Record<string, unknown> | null }> {
    this.refreshIfChanged(nowMs);
    const ctx: McpContext = {
      accounts: this.accounts,
      authBroker: this.authBroker,
      store: this.store,
      hiveStore: this.hiveStore,
      coordStore: this.coordStore,
      trajectoryTracker: this.trajectoryTracker,
      quotaReservations: this.quotaReservations,
      customModels: this.customModels,
      radarScanRoots: this.options.radarScanRoots,
      antigravityBrainRoots: this.options.antigravityBrainRoots,
      headraceHome: this.headraceHome,
      nowMs,
      getCachedRadar: (atMs: number) => {
        if (this.cachedRadar && atMs - this.cachedRadar.atMs < RADAR_CACHE_TTL_MS) {
          return this.cachedRadar.report;
        }
        const report = scanStalledSessions(this.accounts, {
          nowMs: atMs,
          scanRoots: this.options.radarScanRoots,
          routerOptions: {
            observations: this.store.loadObservations(),
            customModelCatalog: this.customModels.models,
            customBenchmarkPriors: this.customModels.benchmarkPriors,
            trajectories: this.trajectoryTracker.forecastPool(this.accounts, atMs),
            providerHealthMultipliers: this.authBroker.getProviderHealthMultipliers(atMs),
          },
        });
        this.cachedRadar = { atMs, report };
        return report;
      },
      getCachedHostHeadroom: (atMs: number) => {
        if (this.cachedHeadroom && atMs - this.cachedHeadroom.atMs < HEADROOM_CACHE_TTL_MS) {
          return this.cachedHeadroom.report;
        }
        const full = probeHostHeadroom(this.store.homeDir, atMs);
        const evaluation = evaluateHostHeadroom(full);
        const { diskPath: _ignored, ...safeSnapshot } = full;
        const report: SanitizedHostHeadroomReport = {
          snapshot: safeSnapshot,
          evaluation,
        };
        this.cachedHeadroom = { atMs, report };
        return report;
      },
      getLocalTelemetry: async (opts) => {
        const fn = this.options.collectLocalTelemetry ?? collectLocalTelemetry;
        return fn({
          nowMs,
          pool: this.accounts,
          ...(opts?.windowHours !== undefined ? { windowHours: opts.windowHours } : {}),
        });
      },
      getInfraHealth: async () => {
        const fn = this.options.collectHostInfraHealth ?? collectHostInfraHealth;
        return fn({ nowMs });
      },
      projectSafeAccount,
    };

    return handleMcpJsonRpcRequest(parsed, ctx);
  }
}

/**
 * Creates a zero-secret-leak NDJSON stdio MCP bridge supporting `auto`, `gateway`, and `direct`
 * modes with bounded message framing, zero-downtime 401 token rotation, fail-closed auth, and
 * seamless in-process fallback when the local gateway is offline.
 */
export function createStdioMcpBridge(options: StdioMcpBridgeOptions): StdioMcpBridgeHandle {
  const mode: McpBridgeMode = options.mode ?? "auto";
  const target = options.target;
  const headraceHome = path.resolve(options.headraceHome ?? target.headraceHome);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const fetchFn = options.fetch ?? fetch;
  const readTokenFile = options.readTokenFile ?? readGatewayTokenFile;
  const nowMsFn = options.nowMs ?? (() => Date.now());
  const maxMessageBytes = options.maxMessageBytes ?? MAX_STDIO_MESSAGE_BYTES;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
  const installSignalHandlers = options.installSignalHandlers ?? false;

  const knownSecrets = new Set<string>();
  let currentAuthToken = target.authToken;
  let currentAdminToken = target.adminToken;
  if (currentAuthToken) knownSecrets.add(currentAuthToken);
  if (currentAdminToken) knownSecrets.add(currentAdminToken);

  const stats: StdioMcpBridgeStats = {
    messagesReceived: 0,
    gatewayRequests: 0,
    directRequests: 0,
    authRetries: 0,
    authFailures: 0,
    parseErrors: 0,
    oversizedErrors: 0,
  };

  let fallbackLogged = false;
  let closed = false;
  let directRuntime: DirectMcpRuntime | undefined;
  const shutdownAbort = new AbortController();

  const scrub = (text: string): string => {
    let out = text;
    for (const secret of knownSecrets) {
      if (secret) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return scrubSensitiveTelemetryText(redactPotentialSecrets(out));
  };

  const logStderr = (message: string): void => {
    try {
      errorOutput.write(`[headrace mcp] ${scrub(message)}\n`);
    } catch {
      // Ignore broken stderr pipe.
    }
  };

  const writeStdoutMessage = (payload: Record<string, unknown>): void => {
    // Scrub any token strings inside error responses before emitting to stdout.
    let safePayload = payload;
    if (
      payload.error &&
      typeof payload.error === "object" &&
      !Array.isArray(payload.error) &&
      typeof (payload.error as Record<string, unknown>).message === "string"
    ) {
      const errObj = payload.error as Record<string, unknown>;
      safePayload = {
        ...payload,
        error: {
          ...errObj,
          message: scrub(errObj.message as string),
        },
      };
    }
    try {
      output.write(`${JSON.stringify(safePayload)}\n`);
    } catch {
      // Ignore broken stdout pipe during shutdown.
    }
  };

  const getDirectRuntime = (): DirectMcpRuntime => {
    if (!directRuntime) {
      directRuntime = new DirectMcpRuntime(headraceHome, {
        collectLocalTelemetry: options.collectLocalTelemetry,
        collectHostInfraHealth: options.collectHostInfraHealth,
        radarScanRoots: options.radarScanRoots,
        antigravityBrainRoots: options.antigravityBrainRoots,
      });
    }
    return directRuntime;
  };

  const reloadTokensFromDisk = (reloadAdmin: boolean): boolean => {
    let updated = false;
    const authCandidates: string[] = [];
    if (target.authTokenPath) {
      authCandidates.push(target.authTokenPath);
    } else if (target.isLoopback && target.authTokenSource !== "env") {
      authCandidates.push(
        path.join(headraceHome, "vault", "gateway-auth.token"),
        path.join(headraceHome, "vault", "gateway.token"),
      );
    }
    for (const candidate of authCandidates) {
      if (!target.isLoopback && isPathUnderVault(candidate, headraceHome)) continue;
      const fresh = tryReadOptionalLoopbackTokenFile(candidate, readTokenFile);
      if (fresh) {
        knownSecrets.add(fresh);
        currentAuthToken = fresh;
        updated = true;
        break;
      }
    }

    if (reloadAdmin) {
      const adminCandidates: string[] = [];
      if (target.adminTokenPath) {
        adminCandidates.push(target.adminTokenPath);
      } else if (target.isLoopback && target.adminTokenSource !== "env") {
        adminCandidates.push(path.join(headraceHome, "vault", "gateway-admin.token"));
      }
      for (const candidate of adminCandidates) {
        if (!target.isLoopback && isPathUnderVault(candidate, headraceHome)) continue;
        const fresh = tryReadOptionalLoopbackTokenFile(candidate, readTokenFile);
        if (fresh) {
          knownSecrets.add(fresh);
          currentAdminToken = fresh;
          updated = true;
          break;
        }
      }
    }

    return updated;
  };

  interface GatewayPostHandle {
    res: Response;
    signal: AbortSignal;
    cleanup: () => void;
  }

  const sendGatewayPost = async (
    rawJson: string,
    attachAdmin: boolean,
  ): Promise<GatewayPostHandle> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const onAbortSignal = () => controller.abort();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbortSignal);
      shutdownAbort.signal.removeEventListener("abort", onAbortSignal);
    };
    if (options.signal?.aborted || shutdownAbort.signal.aborted) {
      controller.abort();
    } else {
      options.signal?.addEventListener("abort", onAbortSignal, { once: true });
      shutdownAbort.signal.addEventListener("abort", onAbortSignal, { once: true });
    }
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (currentAuthToken) {
        headers.authorization = `Bearer ${currentAuthToken}`;
      }
      if (attachAdmin && currentAdminToken) {
        headers["x-headrace-admin-token"] = currentAdminToken;
      }
      const res = await fetchFn(target.mcpUrl, {
        method: "POST",
        headers,
        body: rawJson,
        redirect: "error",
        signal: controller.signal,
      });
      return { res, signal: controller.signal, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  };

  const handleParsedMessage = async (
    parsed: Record<string, unknown>,
    rawJson: string,
  ): Promise<void> => {
    stats.messagesReceived += 1;
    const isNotification = !Object.hasOwn(parsed, "id");
    const requestId = isNotification ? undefined : parsed.id;

    const invokeDirect = async (): Promise<void> => {
      stats.directRequests += 1;
      try {
        const res = await getDirectRuntime().handle(parsed, nowMsFn());
        if (!isNotification && res.response !== null) {
          writeStdoutMessage(res.response);
        }
      } catch (err) {
        const msg = scrub(err instanceof Error ? err.message : String(err));
        logStderr(`Direct MCP handler error: ${msg}`);
        if (!isNotification) {
          writeStdoutMessage(makeJsonRpcError(requestId, -32603, msg || "Internal server error."));
        }
      }
    };

    if (mode === "direct") {
      await invokeDirect();
      return;
    }

    const attachAdmin = shouldAttachAdminHeader(target.adminScope, parsed);
    stats.gatewayRequests += 1;

    let activePost: GatewayPostHandle | undefined;
    try {
      let sawUnauthorized = false;
      try {
        activePost = await sendGatewayPost(rawJson, attachAdmin);
        if (activePost.res.status === 401) {
          sawUnauthorized = true;
          const reloaded = reloadTokensFromDisk(attachAdmin);
          if (reloaded && !shutdownAbort.signal.aborted && !options.signal?.aborted) {
            const firstPost = activePost;
            activePost = undefined;
            await firstPost.res.body?.cancel().catch(() => {});
            firstPost.cleanup();
            stats.authRetries += 1;
            activePost = await sendGatewayPost(rawJson, attachAdmin);
          }
        }
      } catch (err) {
        if (shutdownAbort.signal.aborted || options.signal?.aborted) {
          return;
        }
        const errMsg = scrub(err instanceof Error ? err.message : String(err));
        if (sawUnauthorized) {
          stats.authFailures += 1;
          logStderr(`Gateway MCP auth retry failed after HTTP 401: ${errMsg}`);
          if (!isNotification) {
            writeStdoutMessage(
              makeJsonRpcError(
                requestId,
                -32000,
                `Gateway authentication failed after HTTP 401 retry (${errMsg}). Verify your gateway auth/admin token configuration; refusing direct fallback.`,
              ),
            );
          }
          return;
        }
        if (
          mode === "auto" &&
          isNetworkFailureError(err) &&
          !options.signal?.aborted &&
          !shutdownAbort.signal.aborted
        ) {
          if (!fallbackLogged) {
            logStderr(
              `Gateway at ${target.url} unreachable (${errMsg}); falling back to direct in-process MCP mode.`,
            );
            fallbackLogged = true;
          }
          await invokeDirect();
          return;
        }
        logStderr(`Gateway MCP request failed: ${errMsg}`);
        if (!isNotification) {
          writeStdoutMessage(
            makeJsonRpcError(
              requestId,
              -32000,
              `Headrace gateway at ${target.url} is unreachable (${errMsg}). Run 'headrace daemon start' and retry.`,
            ),
          );
        }
        return;
      }

      const { res, signal: postSignal } = activePost;

      if (shutdownAbort.signal.aborted || options.signal?.aborted) {
        await res.body?.cancel().catch(() => {});
        return;
      }

      // Security invariant: HTTP 401/403 MUST FAIL CLOSED (NEVER fall back to direct mode!)
      if (res.status === 401 || res.status === 403) {
        stats.authFailures += 1;
        const bodySnippet = await readBoundedResponseText(res, 16 * 1024, postSignal).catch(
          () => "",
        );
        if (shutdownAbort.signal.aborted || options.signal?.aborted) {
          return;
        }
        const safeDetail = scrub(bodySnippet.slice(0, 200));
        logStderr(`Gateway MCP auth failed (HTTP ${res.status}): ${safeDetail || "unauthorized"}`);
        if (!isNotification) {
          writeStdoutMessage(
            makeJsonRpcError(
              requestId,
              -32000,
              `Gateway authentication failed (HTTP ${res.status}). Verify your gateway auth/admin token configuration; refusing direct fallback.`,
            ),
          );
        }
        return;
      }

      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel().catch(() => {});
        return;
      }

      let bodyText = "";
      try {
        bodyText = await readBoundedResponseText(res, MAX_GATEWAY_MCP_RESPONSE_BYTES, postSignal);
      } catch (err) {
        if (shutdownAbort.signal.aborted || options.signal?.aborted) {
          return;
        }
        const msg = scrub(err instanceof Error ? err.message : String(err));
        logStderr(`Gateway MCP response read error: ${msg}`);
        if (!isNotification) {
          writeStdoutMessage(makeJsonRpcError(requestId, -32000, msg));
        }
        return;
      }

      if (shutdownAbort.signal.aborted || options.signal?.aborted) {
        return;
      }

      const trimmed = bodyText.trim();
      if (!trimmed) {
        if (!res.ok && !isNotification) {
          writeStdoutMessage(
            makeJsonRpcError(requestId, -32000, `Gateway MCP returned HTTP ${res.status}.`),
          );
        }
        return;
      }

      let parsedResp: unknown;
      try {
        parsedResp = JSON.parse(trimmed);
      } catch {
        if (!isNotification) {
          writeStdoutMessage(
            makeJsonRpcError(
              requestId,
              -32000,
              `Gateway MCP returned invalid JSON (HTTP ${res.status}): ${scrub(trimmed.slice(0, 200))}`,
            ),
          );
        }
        return;
      }

      if (
        parsedResp &&
        typeof parsedResp === "object" &&
        !Array.isArray(parsedResp) &&
        (parsedResp as Record<string, unknown>).jsonrpc === "2.0"
      ) {
        if (!isNotification) {
          writeStdoutMessage(parsedResp as Record<string, unknown>);
        }
        return;
      }

      if (!isNotification) {
        const fallbackMsg =
          parsedResp &&
          typeof parsedResp === "object" &&
          !Array.isArray(parsedResp) &&
          typeof (parsedResp as Record<string, unknown>).error === "string"
            ? scrub((parsedResp as Record<string, unknown>).error as string)
            : `Gateway MCP returned HTTP ${res.status}.`;
        writeStdoutMessage(makeJsonRpcError(requestId, -32000, fallbackMsg));
      }
    } finally {
      activePost?.cleanup();
    }
  };

  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineOversized = false;
  let queue: Promise<void> = Promise.resolve();
  let resolveDone: (() => void) | undefined;
  let donePromise: Promise<void> | undefined;

  const enqueueLine = (lineBuf: Buffer | null, wasOversized: boolean): void => {
    if (wasOversized) {
      stats.oversizedErrors += 1;
      queue = queue.then(() => {
        if (shutdownAbort.signal.aborted || options.signal?.aborted) return;
        writeStdoutMessage(
          makeJsonRpcError(
            null,
            -32600,
            `Invalid Request: stdio message exceeds ${maxMessageBytes}-byte limit.`,
          ),
        );
      });
      return;
    }
    if (!lineBuf) return;
    let text = lineBuf.toString("utf8");
    if (text.endsWith("\r")) {
      text = text.slice(0, -1);
    }
    if (!text.trim()) return;

    queue = queue.then(async () => {
      if (shutdownAbort.signal.aborted || options.signal?.aborted) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        stats.parseErrors += 1;
        writeStdoutMessage(makeJsonRpcError(null, -32700, "Parse error: invalid JSON."));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        stats.parseErrors += 1;
        writeStdoutMessage(
          makeJsonRpcError(null, -32600, "Invalid Request: expected a JSON object."),
        );
        return;
      }
      await handleParsedMessage(parsed as Record<string, unknown>, text);
    });
  };

  const appendSegment = (segment: Buffer): void => {
    if (segment.byteLength === 0 || lineOversized) return;
    if (pendingBytes + segment.byteLength > maxMessageBytes) {
      lineOversized = true;
      pendingChunks = [];
      pendingBytes = 0;
      return;
    }
    pendingChunks.push(segment);
    pendingBytes += segment.byteLength;
  };

  const flushLine = (): void => {
    if (lineOversized) {
      lineOversized = false;
      pendingChunks = [];
      pendingBytes = 0;
      enqueueLine(null, true);
      return;
    }
    if (pendingBytes === 0) return;
    const full =
      pendingChunks.length === 1
        ? (pendingChunks[0] as Buffer)
        : Buffer.concat(pendingChunks, pendingBytes);
    pendingChunks = [];
    pendingBytes = 0;
    enqueueLine(full, false);
  };

  const onData = (rawChunk: Buffer | string): void => {
    if (closed) return;
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
    let start = 0;
    while (start < buf.byteLength) {
      const nlIdx = buf.indexOf(0x0a, start);
      if (nlIdx === -1) {
        appendSegment(buf.subarray(start));
        break;
      }
      appendSegment(buf.subarray(start, nlIdx));
      flushLine();
      start = nlIdx + 1;
    }
  };

  const cleanupInputListeners = (): void => {
    input.removeListener("data", onData);
    input.removeListener("end", onEnd);
    input.removeListener("close", onClose);
    input.removeListener("error", onError);
  };

  const cleanupShutdownListeners = (): void => {
    options.signal?.removeEventListener("abort", onAbort);
    if (installSignalHandlers) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  };

  const finishBridge = (opts: { drainPartialLine: boolean; abortInFlight: boolean }): void => {
    if (closed) {
      if (opts.abortInFlight && !shutdownAbort.signal.aborted) {
        shutdownAbort.abort();
      }
      return;
    }
    closed = true;
    cleanupInputListeners();
    if (opts.drainPartialLine) {
      flushLine();
    } else {
      pendingChunks = [];
      pendingBytes = 0;
      lineOversized = false;
    }
    if (opts.abortInFlight && !shutdownAbort.signal.aborted) {
      shutdownAbort.abort();
    }
    void queue.finally(() => {
      cleanupShutdownListeners();
      resolveDone?.();
    });
  };

  const onEnd = (): void => {
    finishBridge({ drainPartialLine: true, abortInFlight: false });
  };

  const onClose = (): void => {
    finishBridge({ drainPartialLine: false, abortInFlight: true });
  };

  const onError = (err: Error): void => {
    logStderr(`stdin stream error: ${err.message}`);
    finishBridge({ drainPartialLine: false, abortInFlight: true });
  };

  const onAbort = (): void => {
    finishBridge({ drainPartialLine: false, abortInFlight: true });
  };

  const onSignal = (): void => {
    finishBridge({ drainPartialLine: false, abortInFlight: true });
  };

  const start = (): Promise<void> => {
    if (donePromise) return donePromise;
    donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    if (options.signal?.aborted) {
      finishBridge({ drainPartialLine: false, abortInFlight: true });
      return donePromise;
    }

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onClose);
    input.on("error", onError);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (installSignalHandlers) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    if (typeof (input as NodeJS.ReadableStream & { resume?: () => void }).resume === "function") {
      input.resume();
    }

    return donePromise;
  };

  const close = async (): Promise<void> => {
    finishBridge({ drainPartialLine: false, abortInFlight: true });
    if (donePromise) {
      await donePromise;
    } else {
      await queue;
    }
  };

  return {
    start,
    close,
    getStats: () => ({ ...stats }),
  };
}

export interface RunMcpCommandDeps {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  fetch?: typeof fetch;
  nowMs?: () => number;
  collectLocalTelemetry?: (
    options?: CollectLocalTelemetryOptions,
  ) => Promise<LocalTelemetrySnapshot>;
  collectHostInfraHealth?: (options?: CollectHostInfraOptions) => Promise<HostInfraHealthSnapshot>;
  radarScanRoots?: Array<{ tool: "claude" | "codex"; dir: string }>;
  antigravityBrainRoots?: string[];
  env?: NodeJS.ProcessEnv;
}

export async function runMcpCommand(params: {
  flags: Record<string, string | boolean>;
  homeOverride?: string;
  stderr: (line: string) => void;
  signal?: AbortSignal;
  deps?: RunMcpCommandDeps;
}): Promise<number> {
  const { flags, homeOverride, stderr, signal, deps } = params;
  const standalone = flags.standalone === true;

  let mode: McpBridgeMode = standalone ? "direct" : "auto";
  if (flags.mode !== undefined) {
    if (
      typeof flags.mode !== "string" ||
      !VALID_MCP_BRIDGE_MODES.has(flags.mode as McpBridgeMode)
    ) {
      stderr(
        `Invalid '--mode' value '${String(flags.mode)}'. Allowed: ${[...VALID_MCP_BRIDGE_MODES].join(", ")}.`,
      );
      return 1;
    }
    if (standalone && flags.mode !== "direct") {
      stderr("Cannot combine '--standalone' with '--mode gateway' or '--mode auto'.");
      return 1;
    }
    mode = flags.mode as McpBridgeMode;
  }

  let target: ResolvedGatewayBridgeTarget;
  try {
    target = resolveLocalGatewayBridgeTarget({
      gatewayUrl: typeof flags.gateway === "string" ? flags.gateway : undefined,
      authTokenFile:
        typeof flags["auth-token-file"] === "string" ? flags["auth-token-file"] : undefined,
      adminTokenFile:
        typeof flags["admin-token-file"] === "string" ? flags["admin-token-file"] : undefined,
      allowLiveSwarms: flags["allow-live-swarms"] === true,
      allowAdmin: flags["allow-admin"] === true,
      headraceHome: homeOverride,
      plistDir: typeof flags["plist-dir"] === "string" ? flags["plist-dir"] : undefined,
      env: deps?.env,
    });
  } catch (err) {
    stderr(scrubSensitiveTelemetryText(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  const bridge = createStdioMcpBridge({
    mode,
    target,
    headraceHome: homeOverride ?? target.headraceHome,
    input: deps?.input ?? process.stdin,
    output: deps?.output ?? process.stdout,
    errorOutput: deps?.errorOutput ?? process.stderr,
    fetch: deps?.fetch,
    nowMs: deps?.nowMs,
    collectLocalTelemetry: deps?.collectLocalTelemetry,
    collectHostInfraHealth: deps?.collectHostInfraHealth,
    radarScanRoots: deps?.radarScanRoots,
    antigravityBrainRoots: deps?.antigravityBrainRoots,
    signal,
    installSignalHandlers: !deps?.input,
  });

  await bridge.start();
  return 0;
}
