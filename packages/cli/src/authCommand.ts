import os from "node:os";
import { AdapterRegistry, validateUpstreamBaseUrl } from "@headrace/adapters";
import {
  type AccountRecord,
  AuthBroker,
  type AuthHealthSupervisorReport,
  type HeadraceStore,
  type LocalTelemetrySnapshot,
  QuotaTrajectoryTracker,
  assertSafeAccountId,
  buildAuthHealthReport,
  buildSafeAccountIdMap,
  classifyProviderError,
  collectLocalTelemetry,
  formatAuthHealthTable,
  formatAuthRecoveryGuide,
  mergeQuotaSnapshot,
  projectSafeAuthHealthReport,
  sanitizePoolAccountId,
  scrubAuthHealthText,
  selectClearableStaleAuthAccountIds,
  withVaultLock,
} from "@headrace/core";
import { resolveLocalGatewayBridgeTarget } from "./mcpStdio.js";
import type { CliCommandHelpers, CliCommandIo, CliRuntimeDeps } from "./v09Commands.js";

const MAX_GATEWAY_AUTH_RESPONSE_BYTES = 8 * 1024 * 1024;
const GATEWAY_REQUEST_TIMEOUT_MS = 10_000;

const ALLOWED_AUTH_SUPERVISOR_FLAGS = new Set([
  "account",
  "refresh",
  "json",
  "gateway",
  "auth-token-file",
  "admin-token-file",
  "plist-dir",
  "home",
  "help",
]);

const AUTH_SUPERVISOR_USAGE = [
  "Usage:",
  "  headrace auth [status] [accountId] [--account <id>] [--refresh] [--json]",
  "                [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
  "  headrace auth guide [accountId] [--account <id>] [--refresh] [--json]",
  "                [--gateway <url>] [--auth-token-file <path>] [--home <dir>]",
  "  headrace auth verify [accountId] [--account <id>] [--json]",
  "                [--gateway <url>] [--auth-token-file <path>] [--admin-token-file <path>] [--home <dir>]",
].join("\n");

export interface AuthSupervisorCommandOptions {
  positionals: string[];
  flags: Record<string, string | boolean>;
  store: HeadraceStore;
  homeOverride?: string;
  nowMs: number;
  io: CliCommandIo;
  helpers: CliCommandHelpers;
  deps?: CliRuntimeDeps;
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
    return scrubAuthHealthText(out, homeDir);
  };
}

function parseOptionalJsonObject<T>(rawText: string): T | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function createTimedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return { signal: timeoutSignal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  if (callerSignal.aborted || timeoutSignal.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  callerSignal.addEventListener("abort", onAbort, { once: true });
  timeoutSignal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      callerSignal.removeEventListener("abort", onAbort);
      timeoutSignal.removeEventListener("abort", onAbort);
    },
  };
}

function filterReportByAccount(
  report: AuthHealthSupervisorReport,
  accountId: string,
  homeDir: string,
): AuthHealthSupervisorReport | null {
  const matched = report.entries.filter((e) => e.accountId === accountId);
  if (matched.length === 0) return null;
  return projectSafeAuthHealthReport(
    {
      ...report,
      entries: matched,
    },
    homeDir,
  );
}

function scrubTransitionLine(
  rawTransition: string,
  rawToSafe: ReadonlyMap<string, string>,
  scrub: (text: string) => string,
): string {
  let line = rawTransition;
  const colonIdx = line.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = line.slice(0, colonIdx);
    const mapped = rawToSafe.get(rawPrefix);
    if (mapped && mapped !== rawPrefix) {
      line = `${mapped}${line.slice(colonIdx)}`;
    }
  }
  return scrub(line);
}

function isProbeAuthExpiredMessage(account: AccountRecord, message: string): boolean {
  return (
    classifyProviderError({
      accountId: account.id,
      provider: account.provider,
      message,
    }) === "auth_expired" || /\b(?:401|unauthenticated)\b/i.test(message)
  );
}

function printVerifyTextResult(
  io: CliCommandIo,
  res: {
    verifiedAt: string;
    probed: number;
    refreshed: number;
    clearedAccountIds: string[];
    transitions: string[];
    report: AuthHealthSupervisorReport;
  },
): void {
  const clearedPart = res.clearedAccountIds.length > 0 ? res.clearedAccountIds.join(", ") : "none";
  io.stdout(
    `Auth verification complete (${res.verifiedAt}) · probed=${res.probed} · refreshed=${res.refreshed} · cleared=${clearedPart}`,
  );
  if (res.transitions.length > 0) {
    for (const tr of res.transitions) {
      io.stdout(`  → ${tr}`);
    }
  }
  io.stdout("");
  io.stdout(formatAuthHealthTable(res.report));
}

export async function runAuthSupervisorCommand(
  opts: AuthSupervisorCommandOptions,
): Promise<number> {
  const { positionals, flags, store, homeOverride, io, helpers, deps } = opts;

  if (flags.help === true) {
    io.stdout(AUTH_SUPERVISOR_USAGE);
    return 0;
  }

  for (const key of Object.keys(flags)) {
    if (!ALLOWED_AUTH_SUPERVISOR_FLAGS.has(key)) {
      io.stderr(
        `Unknown or unsupported flag '--${key}' for 'headrace auth'.\n${AUTH_SUPERVISOR_USAGE}`,
      );
      return 1;
    }
  }

  const sub = positionals[0] ?? "status";
  if (sub !== "status" && sub !== "guide" && sub !== "verify") {
    io.stderr(`Unknown auth subcommand '${sub}'.\n${AUTH_SUPERVISOR_USAGE}`);
    return 1;
  }
  if (positionals.length > 2) {
    io.stderr(`Unexpected argument '${positionals[2]}'.\n${AUTH_SUPERVISOR_USAGE}`);
    return 1;
  }

  if (flags.refresh !== undefined && typeof flags.refresh !== "boolean") {
    io.stderr(`Flag '--refresh' does not accept a value.\n${AUTH_SUPERVISOR_USAGE}`);
    return 1;
  }

  let accountId: string | undefined;
  const positionalAccount = positionals[1];
  const flagAccount = flags.account;

  if (flagAccount !== undefined) {
    if (typeof flagAccount !== "string" || !flagAccount.trim()) {
      io.stderr("Flag '--account' requires a valid account ID.");
      return 1;
    }
    if (positionalAccount && positionalAccount.trim() !== flagAccount.trim()) {
      io.stderr("Conflicting positional account ID and '--account' flag provided.");
      return 1;
    }
  }

  const rawAccountTarget =
    typeof flagAccount === "string" && flagAccount.trim()
      ? flagAccount.trim()
      : positionalAccount?.trim();

  if (rawAccountTarget) {
    try {
      accountId = assertSafeAccountId(rawAccountTarget);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : "Invalid account ID.");
      return 1;
    }
  }

  const asJson = flags.json === true;
  const refresh = flags.refresh === true;
  const userHomeDir =
    deps?.watchEnv?.HOME ?? deps?.mcpEnv?.HOME ?? deps?.wrapEnv?.HOME ?? os.homedir();

  // Live gateway mode (`--gateway <url>`)
  if (flags.gateway !== undefined) {
    if (typeof flags.gateway !== "string" || !flags.gateway.trim()) {
      io.stderr("Flag '--gateway' requires a valid HTTP or HTTPS URL.");
      return 1;
    }
    const rawGatewayUrl = flags.gateway.trim();
    try {
      validateUpstreamBaseUrl(rawGatewayUrl);
    } catch (err) {
      io.stderr(
        scrubAuthHealthText(
          err instanceof Error ? err.message : "Invalid '--gateway' URL.",
          userHomeDir,
        ),
      );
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
        allowAdmin: sub === "verify",
        headraceHome: homeOverride ?? store.homeDir,
        plistDir,
        env: deps?.watchEnv ?? deps?.mcpEnv ?? deps?.wrapEnv,
        readTokenFile: helpers.readGatewayTokenFile,
      });
    } catch (err) {
      io.stderr(scrubAuthHealthText(err instanceof Error ? err.message : String(err), userHomeDir));
      return 1;
    }

    if (!target.isLoopback && (authTokenFile || adminTokenFile)) {
      io.stderr("Refusing to attach local gateway auth/admin tokens to a non-loopback URL.");
      return 1;
    }

    const scrub = makeScrubber([target.authToken, target.adminToken], userHomeDir);
    const fetchFn = deps?.fetch ?? fetch;
    const headers: Record<string, string> = {};
    // Strictly attach auth/admin tokens ONLY for loopback URLs.
    if (target.isLoopback && target.authToken) {
      headers.authorization = `Bearer ${target.authToken}`;
    }
    if (sub === "verify" && target.isLoopback && target.adminToken) {
      headers["x-headrace-admin-token"] = target.adminToken;
    }

    const timed = createTimedSignal(io.signal, GATEWAY_REQUEST_TIMEOUT_MS);
    try {
      if (sub === "verify") {
        const res = await fetchFn(`${target.url}/api/auth/verify`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...(accountId ? { accountId } : {}),
            clearStaleFailures: true,
          }),
          redirect: "error",
          signal: timed.signal,
        });
        const text = await readBoundedResponseText(res, MAX_GATEWAY_AUTH_RESPONSE_BYTES);
        const parsed = parseOptionalJsonObject<{
          verifiedAt?: string;
          probed?: number;
          refreshed?: number;
          clearedAccountIds?: unknown;
          transitions?: unknown;
          report?: AuthHealthSupervisorReport;
          error?: string;
        }>(text);
        if (!res.ok) {
          io.stderr(scrub(parsed?.error ?? `Gateway returned HTTP ${res.status}.`));
          return 1;
        }
        if (!parsed?.report || typeof parsed.report !== "object") {
          io.stderr("Gateway returned an invalid auth verification payload.");
          return 1;
        }

        const safeReport = projectSafeAuthHealthReport(parsed.report, userHomeDir);
        let effectiveReport = safeReport;
        if (accountId) {
          const filtered = filterReportByAccount(safeReport, accountId, userHomeDir);
          if (!filtered) {
            io.stderr(scrub(`Account '${accountId}' not found in auth health report.`));
            return 1;
          }
          effectiveReport = filtered;
        }
        const safeCleared = Array.isArray(parsed.clearedAccountIds)
          ? parsed.clearedAccountIds
              .filter((id): id is string => typeof id === "string")
              .map((id, idx) => sanitizePoolAccountId(scrub(id), idx + 1, userHomeDir))
          : [];
        const safeTransitions = Array.isArray(parsed.transitions)
          ? parsed.transitions
              .filter((t): t is string => typeof t === "string")
              .map((t) => scrub(t))
          : [];
        const safeVerifyPayload = {
          verifiedAt:
            typeof parsed.verifiedAt === "string" && Number.isFinite(Date.parse(parsed.verifiedAt))
              ? new Date(Date.parse(parsed.verifiedAt)).toISOString()
              : safeReport.capturedAt,
          probed:
            typeof parsed.probed === "number" && Number.isFinite(parsed.probed)
              ? Math.max(0, Math.floor(parsed.probed))
              : 0,
          refreshed:
            typeof parsed.refreshed === "number" && Number.isFinite(parsed.refreshed)
              ? Math.max(0, Math.floor(parsed.refreshed))
              : 0,
          clearedAccountIds: safeCleared,
          transitions: safeTransitions,
          report: effectiveReport,
        };

        if (asJson) {
          io.stdout(JSON.stringify(safeVerifyPayload, null, 2));
        } else {
          printVerifyTextResult(io, safeVerifyPayload);
        }
        return 0;
      }

      // `status` or `guide` via GET /api/auth/health
      const query = refresh ? "?refresh=1" : "";
      const res = await fetchFn(`${target.url}/api/auth/health${query}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: timed.signal,
      });
      const text = await readBoundedResponseText(res, MAX_GATEWAY_AUTH_RESPONSE_BYTES);
      const parsed = parseOptionalJsonObject<AuthHealthSupervisorReport & { error?: string }>(text);
      if (!res.ok) {
        io.stderr(scrub(parsed?.error ?? `Gateway returned HTTP ${res.status}.`));
        return 1;
      }
      if (!parsed || !Array.isArray(parsed.entries)) {
        io.stderr("Gateway returned an invalid auth health payload.");
        return 1;
      }

      const safeReport = projectSafeAuthHealthReport(parsed, userHomeDir);
      if (accountId) {
        const filtered = filterReportByAccount(safeReport, accountId, userHomeDir);
        if (!filtered) {
          io.stderr(`Account '${accountId}' not found in auth health report.`);
          return 1;
        }
        if (asJson) {
          io.stdout(JSON.stringify(filtered, null, 2));
        } else if (sub === "guide") {
          io.stdout(formatAuthRecoveryGuide(safeReport, { accountId }));
        } else {
          io.stdout(formatAuthHealthTable(filtered));
        }
        return 0;
      }

      if (asJson) {
        io.stdout(JSON.stringify(safeReport, null, 2));
      } else if (sub === "guide") {
        io.stdout(formatAuthRecoveryGuide(safeReport));
      } else {
        io.stdout(formatAuthHealthTable(safeReport));
      }
      return 0;
    } catch (err) {
      io.stderr(scrub(err instanceof Error ? err.message : String(err)));
      return 1;
    } finally {
      timed.cleanup();
    }
  }

  // Offline local mode (never synthesize demo accounts when pool.json is empty)
  const effectiveNowMs = deps?.nowMs ? deps.nowMs() : opts.nowMs;
  const collectFn = deps?.collectLocalTelemetry ?? collectLocalTelemetry;
  const scrubLocal = makeScrubber([], userHomeDir);

  try {
    const pool = store.loadPool();
    const authBroker = new AuthBroker({ lockDir: store.locksDir });
    const trajectoryTracker = new QuotaTrajectoryTracker();
    try {
      authBroker.loadFromStore(store, pool, trajectoryTracker, effectiveNowMs);
    } catch {
      // Ignore unreadable auth-state in CLI offline paths.
    }
    trajectoryTracker.recordPool(pool, effectiveNowMs);

    if (sub === "verify") {
      const targetPool = accountId ? pool.filter((a) => a.id === accountId) : pool;
      if (accountId && targetPool.length === 0) {
        io.stderr(scrubLocal(`Account '${accountId}' not found in pool.`));
        return 1;
      }

      const adapters =
        deps?.adapters ??
        new AdapterRegistry(undefined, { headraceHome: homeOverride ?? store.homeDir });
      const reconcileBefore = authBroker.reconcileClock(pool, effectiveNowMs);
      const preDiagnostics = authBroker.getDiagnostics(pool, effectiveNowMs);
      const preLastProbedAt = new Map<string, string | undefined>(
        pool.map((a) => [a.id, a.lastProbedAt]),
      );
      const preTokenExpiresAt = new Map<string, string | undefined>(
        pool.map((a) => [a.id, a.tokenExpiresAt]),
      );

      let probed = 0;
      const probedOkIds = new Set<string>();
      const probeAuthExpiredIds = new Set<string>();
      const probedQuotas = new Map<string, AccountRecord["quota"]>();
      const probedTokenExpiresAt = new Map<string, string>();
      const transitions: string[] = [...reconcileBefore];
      const nowIso = new Date(effectiveNowMs).toISOString();

      for (const acc of targetPool) {
        if (acc.health === "disabled") continue;
        try {
          const probe = await adapters.probeQuota(acc);
          if (probe.ok) {
            probed += 1;
            probedOkIds.add(acc.id);
            probedQuotas.set(acc.id, probe.quota);
            acc.quota = mergeQuotaSnapshot(acc.quota, probe.quota);
            acc.lastProbedAt = nowIso;
            if (
              typeof probe.tokenExpiresAt === "string" &&
              probe.tokenExpiresAt.trim().length > 0
            ) {
              acc.tokenExpiresAt = probe.tokenExpiresAt;
              probedTokenExpiresAt.set(acc.id, probe.tokenExpiresAt);
            } else if (typeof acc.tokenExpiresAt === "string") {
              const existingExpMs = Date.parse(acc.tokenExpiresAt);
              if (Number.isFinite(existingExpMs) && existingExpMs <= effectiveNowMs) {
                acc.tokenExpiresAt = undefined;
              }
            }
          } else if (isProbeAuthExpiredMessage(acc, probe.error)) {
            probeAuthExpiredIds.add(acc.id);
          }
        } catch {
          // Probe error on one adapter must not abort verification of other accounts.
        }
      }

      let telemetry: LocalTelemetrySnapshot | undefined;
      let telemetryFailed = false;
      try {
        telemetry = await collectFn({
          pool,
          homeDir: userHomeDir,
          nowMs: effectiveNowMs,
        });
      } catch {
        telemetryFailed = true;
      }

      const postDiagnostics = authBroker.getDiagnostics(pool, effectiveNowMs);
      const candidateIds = selectClearableStaleAuthAccountIds({
        accounts: pool,
        diagnostics: postDiagnostics,
        preDiagnostics,
        telemetry,
        accountId,
        probedCount: probed,
        probedOkIds,
        probeAuthExpiredIds,
        preLastProbedAt,
        preTokenExpiresAt,
        transitions,
        preNowMs: effectiveNowMs,
        nowMs: effectiveNowMs,
        homeDir: userHomeDir,
      });

      const clearedAccountIds: string[] = [];
      if (candidateIds.length > 0 || probedOkIds.size > 0) {
        const clearSet = new Set(candidateIds);
        const byId = new Map(pool.map((a) => [a.id, a]));

        for (const id of candidateIds) {
          const acc = byId.get(id);
          if (!acc || acc.health === "disabled") continue;
          acc.health = "healthy";
          acc.cooldownUntil = undefined;
          acc.lastHealthMessage = undefined;
          acc.lastRefreshedAt = nowIso;
          if (typeof acc.tokenExpiresAt === "string") {
            const expMs = Date.parse(acc.tokenExpiresAt);
            if (Number.isFinite(expMs) && expMs <= effectiveNowMs) {
              acc.tokenExpiresAt = undefined;
            }
          }
          authBroker.resetAccountHealth(acc, effectiveNowMs, true);
          clearedAccountIds.push(id);
          transitions.push(`${id}: stale_auth_cleared -> healthy`);
        }

        store.initDirs();
        await withVaultLock(
          store.locksDir,
          "pool-state",
          async () => {
            const diskPool = store.loadPool();
            const targetDiskPool = diskPool.length > 0 ? diskPool : pool;
            let dirty =
              diskPool.length === 0 && (clearedAccountIds.length > 0 || probedOkIds.size > 0);

            for (const diskAcc of targetDiskPool) {
              if (diskAcc.health === "disabled") continue;
              if (clearSet.has(diskAcc.id)) {
                diskAcc.health = "healthy";
                diskAcc.cooldownUntil = undefined;
                diskAcc.lastHealthMessage = undefined;
                diskAcc.lastRefreshedAt = nowIso;
                diskAcc.reliabilityScore = Math.max(
                  Number.isFinite(diskAcc.reliabilityScore) ? diskAcc.reliabilityScore : 0.98,
                  0.95,
                );
                if (typeof diskAcc.tokenExpiresAt === "string") {
                  const expMs = Date.parse(diskAcc.tokenExpiresAt);
                  if (Number.isFinite(expMs) && expMs <= effectiveNowMs) {
                    diskAcc.tokenExpiresAt = undefined;
                  }
                }
                dirty = true;
              }
              if (probedOkIds.has(diskAcc.id)) {
                const memAcc = byId.get(diskAcc.id);
                if (memAcc) {
                  diskAcc.quota = mergeQuotaSnapshot(diskAcc.quota, memAcc.quota);
                  diskAcc.lastProbedAt = nowIso;
                  const freshExp = probedTokenExpiresAt.get(diskAcc.id);
                  if (freshExp) {
                    diskAcc.tokenExpiresAt = freshExp;
                  } else if (typeof diskAcc.tokenExpiresAt === "string") {
                    const existingExpMs = Date.parse(diskAcc.tokenExpiresAt);
                    if (Number.isFinite(existingExpMs) && existingExpMs <= effectiveNowMs) {
                      diskAcc.tokenExpiresAt = undefined;
                    }
                  }
                  dirty = true;
                }
              }
            }

            if (dirty) {
              store.savePool(targetDiskPool);
            }
          },
          { timeoutMs: 5_000 },
        );

        if (clearedAccountIds.length > 0) {
          await authBroker.resetAccountsInStore(store, clearedAccountIds, effectiveNowMs);
        }
        if (probedOkIds.size > 0) {
          const probeDoneMs = effectiveNowMs + 1;
          const probeDoneIso = new Date(probeDoneMs).toISOString();
          const probeTracker = new QuotaTrajectoryTracker();
          for (const id of probedOkIds) {
            const acc = byId.get(id);
            const rawQuota = probedQuotas.get(id);
            if (!acc || !rawQuota) continue;
            const rawCapturedMs = Date.parse(rawQuota.capturedAt);
            const effectiveQuota: AccountRecord["quota"] = {
              ...rawQuota,
              capturedAt:
                !Number.isFinite(rawCapturedMs) || rawCapturedMs <= effectiveNowMs
                  ? probeDoneIso
                  : rawQuota.capturedAt,
              windows: rawQuota.windows.map((w) => {
                const wMs = w.capturedAt ? Date.parse(w.capturedAt) : Number.NaN;
                return !Number.isFinite(wMs) || wMs <= effectiveNowMs
                  ? { ...w, capturedAt: probeDoneIso }
                  : w;
              }),
            };
            acc.quota = mergeQuotaSnapshot(acc.quota, effectiveQuota);
            acc.lastProbedAt = probeDoneIso;
            probeTracker.recordSnapshot(acc.id, effectiveQuota, probeDoneMs);
          }
          await authBroker.saveToStore(store, pool, probeTracker, probeDoneMs);
        }
      }

      const finalDiagnostics = authBroker.getDiagnostics(pool, effectiveNowMs);
      const rawReport = buildAuthHealthReport({
        accounts: pool,
        diagnostics: finalDiagnostics,
        telemetry,
        nowMs: effectiveNowMs,
        homeDir: userHomeDir,
      });
      if (telemetryFailed) {
        rawReport.advisories.push(
          "Live local telemetry unavailable offline; showing pool auth state only.",
        );
      }
      const safeReport = projectSafeAuthHealthReport(rawReport, userHomeDir);
      const rawToSafeAccountId = buildSafeAccountIdMap(
        pool.map((a) => a.id),
        userHomeDir,
      );
      const safeAccountFilter = accountId
        ? (rawToSafeAccountId.get(accountId) ?? accountId)
        : undefined;
      const effectiveReport = safeAccountFilter
        ? (filterReportByAccount(safeReport, safeAccountFilter, userHomeDir) ?? safeReport)
        : safeReport;
      const safeClearedAccountIds = clearedAccountIds.map(
        (id, idx) => rawToSafeAccountId.get(id) ?? sanitizePoolAccountId(id, idx + 1, userHomeDir),
      );

      const resultPayload = {
        verifiedAt: nowIso,
        probed,
        refreshed: 0,
        clearedAccountIds: safeClearedAccountIds,
        transitions: transitions.map((t) => scrubTransitionLine(t, rawToSafeAccountId, scrubLocal)),
        report: effectiveReport,
      };

      if (asJson) {
        io.stdout(JSON.stringify(resultPayload, null, 2));
      } else {
        printVerifyTextResult(io, resultPayload);
      }
      return 0;
    }

    // Offline `status` or `guide`
    authBroker.reconcileClock(pool, effectiveNowMs);
    const diagnostics = authBroker.getDiagnostics(pool, effectiveNowMs);

    let telemetry: LocalTelemetrySnapshot | undefined;
    let telemetryFailed = false;
    try {
      telemetry = await collectFn({
        pool,
        homeDir: userHomeDir,
        nowMs: effectiveNowMs,
      });
    } catch {
      telemetryFailed = true;
    }

    const rawReport = buildAuthHealthReport({
      accounts: pool,
      diagnostics,
      telemetry,
      nowMs: effectiveNowMs,
      homeDir: userHomeDir,
    });
    if (telemetryFailed) {
      rawReport.advisories.push(
        "Live local telemetry unavailable offline; showing pool auth state only.",
      );
    }
    const safeReport = projectSafeAuthHealthReport(rawReport, userHomeDir);

    if (accountId) {
      const filtered = filterReportByAccount(safeReport, accountId, userHomeDir);
      if (!filtered) {
        io.stderr(`Account '${accountId}' not found in pool or local telemetry.`);
        return 1;
      }
      if (asJson) {
        io.stdout(JSON.stringify(filtered, null, 2));
      } else if (sub === "guide") {
        io.stdout(formatAuthRecoveryGuide(safeReport, { accountId }));
      } else {
        io.stdout(formatAuthHealthTable(filtered));
      }
      return 0;
    }

    if (asJson) {
      io.stdout(JSON.stringify(safeReport, null, 2));
    } else if (sub === "guide") {
      io.stdout(formatAuthRecoveryGuide(safeReport));
    } else {
      io.stdout(formatAuthHealthTable(safeReport));
    }
    return 0;
  } catch (err) {
    io.stderr(scrubLocal(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
