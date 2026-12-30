import { redactPotentialSecrets } from "./hiveMemory.js";
import type {
  ActiveSessionRecord,
  ProviderKind,
  RepoUsageBreakdown,
  RepoUsageProviderShare,
  StalledSessionRecord,
} from "./types.js";

export const UNKNOWN_REPO_NAME = "unknown";

const SAFE_REPO_SLUG_RE = /^(?:~home|[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})$/;
const SAFE_MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,120}$/;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f]{32,}$/i;
const EMAIL_SUBSTR_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const SECRET_SLUG_RE =
  /^(?:sk-[A-Za-z0-9._-]{6,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|AIza[0-9A-Za-z_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{6,}|glpat-[A-Za-z0-9_-]{6,}|ya29\.[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9]{10,}|(?:gsk|hf)_[A-Za-z0-9]{10,}|eyJ[A-Za-z0-9_-]{10,}\.)/;

const FORBIDDEN_REPO_KEYS = new Set([".", "..", "__proto__", "constructor", "prototype"]);

const SYSTEM_ROOT_PATHS = new Set([
  "/",
  "/tmp",
  "/private/tmp",
  "/var",
  "/private/var",
  "/var/tmp",
  "/private/var/tmp",
  "/usr",
  "/etc",
  "/opt",
  "/bin",
  "/sbin",
  "/lib",
  "/dev",
  "/proc",
  "/sys",
  "/users",
  "/home",
  "/system",
  "/library",
  "/applications",
  "/volumes",
]);

const WINDOWS_SYSTEM_ROOT_RE =
  /^[a-z]:(?:\/(?:temp|tmp|windows|users|program files(?: \(x86\))?|programdata))?$/i;

const GENERIC_HOME_DIR_RE =
  /^(?:\/(?:Users|home)\/[^/]+|\/(?:private\/)?(?:var\/)?root|\/(?:wsl\$|wsl\.localhost)\/[^/]+\/home\/[^/]+|\/mnt\/[a-z]\/Users\/[^/]+|[A-Za-z]:\/Users\/[^/]+)$/i;

const CLAUDE_CONTAINER_PREFIXES = [
  "--gemini-antigravity-cli-scratch",
  "--gemini-antigravity-scratch",
  "--agent-worktrees",
  "-workspaces",
  "-workspace",
  "-documents",
  "-desktop",
  "-projects",
  "-scratch",
  "-repos",
  "-code",
  "-work",
  "-src",
  "-dev",
];

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function nonNegFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function isSecretOrOpaqueSlug(value: string): boolean {
  if (UUID_EXACT_RE.test(value)) return true;
  if (HEX_HASH_RE.test(value)) return true;
  if (SECRET_SLUG_RE.test(value)) return true;
  if (redactPotentialSecrets(value) !== value) return true;
  return false;
}

function normalizePosixPath(raw: string): string {
  let s = raw.trim().replace(/\\+/g, "/");
  // Collapse multiple consecutive slashes while preserving leading slash.
  s = s.replace(/\/+/g, "/");
  const winDriveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(s);
  const isAbsPosix = !winDriveMatch && s.startsWith("/");
  const prefix = winDriveMatch ? `${winDriveMatch[1]}/` : isAbsPosix ? "/" : "";
  const body = winDriveMatch
    ? (winDriveMatch[2] ?? "").replace(/^\/+/, "")
    : isAbsPosix
      ? s.slice(1)
      : s;
  const parts = body.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  let resolved = prefix
    ? stack.length > 0
      ? `${prefix}${stack.join("/")}`
      : prefix
    : stack.join("/");
  // Strip macOS APFS Data volume prefix AFTER dot-segment resolution so `/foo/../System/Volumes/Data/Users/<user>` also normalizes to `/Users/<user>`.
  if (/^\/System\/Volumes\/Data(?:\/|$)/i.test(resolved)) {
    const stripped = resolved.replace(/^\/System\/Volumes\/Data/i, "");
    resolved = stripped || "/";
  }
  return resolved;
}

function pathsEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (/^[A-Za-z]:\//.test(a) || /^[A-Za-z]:\//.test(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function isPathStrictlyInside(target: string, parent: string): boolean {
  if (!target || !parent || parent === "/") return false;
  const prefix = parent.endsWith("/") ? parent : `${parent}/`;
  if (/^[A-Za-z]:\//.test(target) || /^[A-Za-z]:\//.test(parent)) {
    return target.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return target.startsWith(prefix);
}

function isUserHomePath(normalized: string, normHome?: string): boolean {
  if (normalized === "~" || /^~[^/]+$/.test(normalized)) return true;
  if (normHome && normHome !== "/" && pathsEqual(normalized, normHome)) {
    return true;
  }
  return GENERIC_HOME_DIR_RE.test(normalized);
}

function modelMatchesProviderFilter(model: string, provider: ProviderKind): boolean {
  const lower = model.toLowerCase();
  const isAnthropicModel = lower.includes("claude");
  const isOpenAiModel =
    /(?:^|\/)(?:gpt[-_.]|o[134](?:[-_.]|$)|chatgpt|codex)/i.test(lower) || lower.includes("-codex");
  const isGoogleModel = lower.includes("gemini");
  if (provider === "anthropic") return isAnthropicModel;
  if (provider === "openai") return isOpenAiModel;
  if (provider === "google") return isGoogleModel;
  if (provider === "antigravity") return isGoogleModel || isAnthropicModel || isOpenAiModel;
  if (provider === "local") return !isAnthropicModel && !isOpenAiModel && !isGoogleModel;
  return true;
}

function scrubSafeModelName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@") || UUID_EXACT_RE.test(trimmed)) return undefined;
  if (redactPotentialSecrets(trimmed) !== trimmed) return undefined;
  if (EMAIL_SUBSTR_RE.test(trimmed)) return undefined;
  if (!SAFE_MODEL_SLUG_RE.test(trimmed)) return undefined;
  return trimmed;
}

function stalledToolToProvider(tool: StalledSessionRecord["tool"]): ProviderKind {
  if (tool === "claude") return "anthropic";
  if (tool === "antigravity") return "antigravity";
  return "openai";
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.round(tokens));
}

/**
 * Validates and sanitizes a repository/workspace slug with strict zero-PII & zero-secret guarantees.
 * Falls back to `"unknown"` on any invalid, unsafe, UUID, 32+ hex hash, email, prototype key, or secret value.
 */
export function sanitizeSafeRepoName(raw: unknown): string {
  if (typeof raw !== "string") return UNKNOWN_REPO_NAME;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    FORBIDDEN_REPO_KEYS.has(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("@") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    !SAFE_REPO_SLUG_RE.test(trimmed) ||
    isSecretOrOpaqueSlug(trimmed)
  ) {
    return UNKNOWN_REPO_NAME;
  }
  return trimmed;
}

/**
 * Strict validator for user-supplied HTTP `?repo=`, MCP `repo`, and CLI `--repo` filters.
 * Throws a clear Error on paths, `..`, emails, prototype keys, UUIDs/hashes, secrets, >64 chars, or unsafe chars.
 */
export function parseSafeRepoFilter(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error(
      "Invalid repo filter: expected a safe repository basename (letters, digits, '.', '_', '-', '~'; no paths).",
    );
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    FORBIDDEN_REPO_KEYS.has(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("@") ||
    !SAFE_REPO_SLUG_RE.test(trimmed) ||
    isSecretOrOpaqueSlug(trimmed)
  ) {
    throw new Error(
      "Invalid repo filter: expected a safe repository basename (1-64 chars: letters, digits, '.', '_', '-', '~'; no paths, emails, UUIDs, hashes, or secrets).",
    );
  }
  return trimmed;
}

/**
 * Extracts a safe, zero-PII repository/workspace basename from a POSIX path, Windows path,
 * `file://` URI, or git worktree path. Never exposes OS usernames, raw host paths, or brain UUIDs.
 */
export function extractSafeRepoName(rawPath: string | undefined, homeDir?: string): string {
  if (!rawPath || typeof rawPath !== "string") return UNKNOWN_REPO_NAME;
  let working = rawPath.trim();
  if (!working) return UNKNOWN_REPO_NAME;

  // Strip file:// URI prefix (preserving WSL URI authorities like file://wsl.localhost/<distro>/home/<user> and file://wsl%24/...).
  if (/^file:\/\//i.test(working)) {
    const noQuery = working.replace(/[?#].*$/, "");
    const wslUriMatch = /^file:\/\/(wsl\.localhost|wsl\$|wsl%24)(\/.*)$/i.exec(noQuery);
    if (wslUriMatch?.[1] && wslUriMatch[2]) {
      working = `/${wslUriMatch[1]}${wslUriMatch[2]}`;
    } else {
      working = noQuery.replace(/^file:\/\/[^/]*(?=\/)/i, "");
    }
    try {
      working = decodeURIComponent(working);
    } catch {
      // Keep undecoded path if percent-encoding is malformed.
    }
    if (/^\/[A-Za-z]:[\\/]/.test(working)) {
      working = working.slice(1);
    }
  }

  const normalized = normalizePosixPath(working);
  if (!normalized || normalized === "." || normalized === "..") {
    return UNKNOWN_REPO_NAME;
  }

  const normHome =
    typeof homeDir === "string" && homeDir.trim() ? normalizePosixPath(homeDir) : undefined;

  // Home directory itself -> "~home" (never expose OS username).
  if (isUserHomePath(normalized, normHome)) {
    return "~home";
  }

  const insideExplicitHome = normHome ? isPathStrictlyInside(normalized, normHome) : false;

  // System and temp roots -> "unknown".
  const lowerNorm = normalized.toLowerCase();
  if (
    SYSTEM_ROOT_PATHS.has(lowerNorm) ||
    WINDOWS_SYSTEM_ROOT_RE.test(normalized) ||
    (!insideExplicitHome && /^\/(?:private\/)?var\/folders(?:\/|$)/i.test(normalized))
  ) {
    return UNKNOWN_REPO_NAME;
  }

  // Antigravity brain UUID dirs (including .../brain/<uuid>/scratch) -> "unknown".
  if (/(?:^|\/)\.gemini\/antigravity(?:-cli)?\/brain(?:\/|$)/i.test(normalized)) {
    return UNKNOWN_REPO_NAME;
  }

  // Collapse git worktree paths back to parent repo name (protecting user home if root).
  const gitWorktreeMatch = /^(.*?)\/([^/]+)\/\.git\/worktrees(?:\/.*)?$/.exec(normalized);
  if (gitWorktreeMatch?.[2]) {
    const parentPath = `${gitWorktreeMatch[1] ?? ""}/${gitWorktreeMatch[2]}`;
    if (isUserHomePath(normalizePosixPath(parentPath), normHome)) {
      return "~home";
    }
    return sanitizeSafeRepoName(gitWorktreeMatch[2]);
  }

  const dotWorktreesMatch = /^(.*?)\/([^/]+)\/\.worktrees(?:\/.*)?$/.exec(normalized);
  if (dotWorktreesMatch?.[2]) {
    const parentPath = `${dotWorktreesMatch[1] ?? ""}/${dotWorktreesMatch[2]}`;
    if (isUserHomePath(normalizePosixPath(parentPath), normHome)) {
      return "~home";
    }
    return sanitizeSafeRepoName(dotWorktreesMatch[2]);
  }

  // Agent worktrees container: .../.agent-worktrees/<repo>-<task> -> <repo>-<task>.
  const agentWorktreeMatch = /(?:^|\/)\.agent-worktrees\/([^/]+)(?:\/.*)?$/.exec(normalized);
  if (agentWorktreeMatch?.[1]) {
    return sanitizeSafeRepoName(agentWorktreeMatch[1]);
  }

  // Antigravity scratch container: .../.gemini/antigravity/scratch/<repo> -> <repo>.
  const agyScratchMatch =
    /(?:^|\/)\.gemini\/antigravity(?:-cli)?\/scratch\/([^/]+)(?:\/.*)?$/i.exec(normalized);
  if (agyScratchMatch?.[1]) {
    return sanitizeSafeRepoName(agyScratchMatch[1]);
  }

  const base = normalized.split("/").pop() ?? "";
  return sanitizeSafeRepoName(base);
}

/**
 * Extracts a safe zero-PII repo basename from a Claude Code project directory name under
 * `~/.claude/projects/<encoded>/` (where `/` and `.` are encoded as `-`).
 * Never exposes the OS username even if `homeDir` differs or is omitted.
 */
export function extractSafeRepoNameFromClaudeProjectDir(
  dirName: string | undefined,
  homeDir?: string,
): string {
  if (!dirName || typeof dirName !== "string") return UNKNOWN_REPO_NAME;
  const trimmed = dirName.trim();
  if (!trimmed) return UNKNOWN_REPO_NAME;

  const isWindowsClaudeEncoded = /^[A-Za-z]--Users-[^-]+(?=-|$)/i.test(trimmed);

  // Plain unencoded directory names (e.g. test fixtures like `my-repo`).
  if (!trimmed.startsWith("-") && !isWindowsClaudeEncoded) {
    return sanitizeSafeRepoName(trimmed);
  }

  let rest = trimmed;
  if (/^-System-Volumes-Data(?=-|$)/i.test(rest)) {
    rest = rest.replace(/^-System-Volumes-Data/i, "");
    if (!rest || /^-+$/.test(rest)) {
      return UNKNOWN_REPO_NAME;
    }
  }
  let strippedHome = false;

  if (typeof homeDir === "string" && homeDir.trim()) {
    const normHome = normalizePosixPath(homeDir);
    if (normHome && normHome !== "/") {
      const encodedCandidates = [
        ...new Set([normHome.replace(/[^a-zA-Z0-9-]/g, "-"), normHome.replace(/[/.:]/g, "-")]),
      ];
      const isWinHome = /^[A-Za-z]:\//.test(normHome);
      const restCmp = isWinHome ? rest.toLowerCase() : rest;
      for (const encodedHome of encodedCandidates) {
        const encCmp = isWinHome ? encodedHome.toLowerCase() : encodedHome;
        if (restCmp === encCmp || restCmp === `${encCmp}-`) {
          return "~home";
        }
        if (restCmp.startsWith(`${encCmp}-`)) {
          rest = rest.slice(encodedHome.length);
          strippedHome = true;
          break;
        }
      }
    }
  }

  // Always strip generic macOS/Linux/Windows/WSL home prefixes so foreign OS usernames never leak.
  if (!strippedHome) {
    const genericHomeMatch =
      /^-(?:Users|home)-[^-]+(?=-|$)|^-(?:private-)?(?:var-)?root(?=-|$)|^-mnt-[a-z]-Users-[^-]+(?=-|$)|^[A-Za-z]--Users-[^-]+(?=-|$)/i.exec(
        rest,
      );
    if (genericHomeMatch) {
      rest = rest.slice(genericHomeMatch[0].length);
      strippedHome = true;
    }
  }

  if (strippedHome) {
    if (!rest || /^-+$/.test(rest)) {
      return "~home";
    }
  } else if (
    /^-(?:tmp|private-tmp|var|private-var|var-tmp|private-var-tmp|var-folders(?:$|-.+)|private-var-folders(?:$|-.+)|usr|etc|opt)$/i.test(
      rest,
    )
  ) {
    return UNKNOWN_REPO_NAME;
  }

  // Never leak Antigravity brain UUID directories encoded by Claude.
  if (/^--gemini-antigravity(?:-cli)?-brain(?:-|$)/i.test(rest)) {
    return UNKNOWN_REPO_NAME;
  }

  // Collapse Claude-encoded worktree suffixes like `-headrace--worktrees-feat` -> `-headrace`.
  if (/--(?:git-)?worktrees(?:-|$)/i.test(rest)) {
    rest = rest.replace(/--(?:git-)?worktrees(?:-.*)?$/i, "");
    if (!rest || /^-+$/.test(rest)) {
      return strippedHome ? "~home" : UNKNOWN_REPO_NAME;
    }
  }

  // Strip known intermediate container prefixes (up to 4 nested layers).
  for (let pass = 0; pass < 4; pass += 1) {
    const lowerRest = rest.toLowerCase();
    let matched = false;
    for (const prefix of CLAUDE_CONTAINER_PREFIXES) {
      if (lowerRest.startsWith(`${prefix}-`) && rest.length > prefix.length + 1) {
        rest = rest.slice(prefix.length);
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }

  const candidate = rest.replace(/^-+/, "");
  if (!candidate) {
    return strippedHome ? "~home" : UNKNOWN_REPO_NAME;
  }
  return sanitizeSafeRepoName(candidate);
}

interface MergedRepoAccumulator {
  repo: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  turns: number;
  sessions: number;
  activeSessions: number;
  stalledSessions: number;
  providers: Set<ProviderKind>;
  modelWeights: Map<string, number>;
  byProvider: Map<
    ProviderKind,
    {
      turns: number;
      totalTokens: number;
      estimatedCostUsd: number;
      modelWeights: Map<string, number>;
    }
  >;
  windowHours?: number;
}

/**
 * Merges `RepoUsageBreakdown` rows across providers keyed strictly by sanitized repo basename,
 * optionally filters by provider/repo, folds active & stalled session counts, and sorts deterministically.
 */
export function mergeRepoUsageBreakdowns(
  rows: readonly RepoUsageBreakdown[],
  options?: {
    activeSessions?: readonly ActiveSessionRecord[];
    stalledSessions?: readonly StalledSessionRecord[];
    providerFilter?: ProviderKind;
    repoFilter?: string;
    windowHours?: number;
    homeDir?: string;
  },
): RepoUsageBreakdown[] {
  const providerFilter = options?.providerFilter;
  const normalizedRepoFilter =
    options?.repoFilter !== undefined ? sanitizeSafeRepoName(options.repoFilter) : undefined;
  const recomputeActive = options?.activeSessions !== undefined;
  const recomputeStalled = options?.stalledSessions !== undefined;

  const map = new Map<string, MergedRepoAccumulator>();
  const ensureAcc = (repoName: string, windowHours?: number): MergedRepoAccumulator => {
    let acc = map.get(repoName);
    if (!acc) {
      acc = {
        repo: repoName,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        turns: 0,
        sessions: 0,
        activeSessions: 0,
        stalledSessions: 0,
        providers: new Set<ProviderKind>(),
        modelWeights: new Map<string, number>(),
        byProvider: new Map(),
        windowHours: options?.windowHours ?? windowHours,
      };
      map.set(repoName, acc);
    } else if (
      acc.windowHours === undefined &&
      (options?.windowHours ?? windowHours) !== undefined
    ) {
      acc.windowHours = options?.windowHours ?? windowHours;
    }
    return acc;
  };

  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const safeRepo = sanitizeSafeRepoName(row.repo);
    if (normalizedRepoFilter !== undefined && safeRepo !== normalizedRepoFilter) continue;

    const rawShares = Array.isArray(row.byProvider) ? row.byProvider : [];
    const rawProviders = Array.isArray(row.providers) ? row.providers : [];

    let inputTokens = nonNegInt(row.inputTokens);
    let outputTokens = nonNegInt(row.outputTokens);
    let thinkingTokens = nonNegInt(row.thinkingTokens);
    let cacheReadTokens = nonNegInt(row.cacheReadTokens);
    let cacheCreationTokens = nonNegInt(row.cacheCreationTokens);
    const computedSum =
      inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheCreationTokens;
    let totalTokens = Math.max(nonNegInt(row.totalTokens), computedSum);
    let estimatedCostUsd = nonNegFloat(row.estimatedCostUsd);
    let turns = nonNegInt(row.turns);
    let sessions = nonNegInt(row.sessions);
    let sharesToAdd: RepoUsageProviderShare[];
    let providersToAdd: ProviderKind[];
    let filteredMultiProvider = false;
    let shareTopModels: string[] | undefined;

    if (providerFilter) {
      const matchingShares = rawShares.filter((s) => s && s.provider === providerFilter);
      const isSingleMatchingProvider =
        (rawShares.length === 1 && matchingShares.length === 1) ||
        (rawShares.length === 0 && rawProviders.length === 1 && rawProviders[0] === providerFilter);

      if (isSingleMatchingProvider) {
        providersToAdd = [providerFilter];
        sharesToAdd =
          matchingShares.length > 0
            ? matchingShares
            : [
                {
                  provider: providerFilter,
                  turns,
                  totalTokens,
                  estimatedCostUsd,
                  ...(Array.isArray(row.topModels) && row.topModels.length > 0
                    ? { topModels: row.topModels }
                    : {}),
                },
              ];
      } else if (matchingShares.length > 0) {
        filteredMultiProvider = true;
        const collectedShareModels: string[] = [];
        for (const ms of matchingShares) {
          if (Array.isArray(ms.topModels)) {
            for (const m of ms.topModels) {
              const cleanM = scrubSafeModelName(m);
              if (cleanM && !collectedShareModels.includes(cleanM)) {
                collectedShareModels.push(cleanM);
              }
            }
          }
        }
        if (collectedShareModels.length > 0) {
          shareTopModels = collectedShareModels;
        }
        const shareTurns = matchingShares.reduce((sum, s) => sum + nonNegInt(s.turns), 0);
        const shareTokens = matchingShares.reduce((sum, s) => sum + nonNegInt(s.totalTokens), 0);
        const shareCost = matchingShares.reduce(
          (sum, s) => sum + nonNegFloat(s.estimatedCostUsd),
          0,
        );
        const ratio = totalTokens > 0 ? Math.min(1, shareTokens / totalTokens) : 0;
        const scaledThinking = Math.round(thinkingTokens * ratio);
        const scaledCacheRead = Math.round(cacheReadTokens * ratio);
        const scaledCacheCreate = Math.round(cacheCreationTokens * ratio);
        const scaledOutput = Math.round(outputTokens * ratio);
        const scaledInput = Math.max(
          0,
          shareTokens - scaledOutput - scaledThinking - scaledCacheRead - scaledCacheCreate,
        );
        inputTokens = scaledInput;
        outputTokens = scaledOutput;
        thinkingTokens = scaledThinking;
        cacheReadTokens = scaledCacheRead;
        cacheCreationTokens = scaledCacheCreate;
        totalTokens = shareTokens;
        estimatedCostUsd = shareCost;
        const origTurns = turns;
        turns = shareTurns;
        if (sessions > 0) {
          sessions =
            origTurns > 0
              ? Math.max(shareTurns > 0 ? 1 : 0, Math.round(sessions * (shareTurns / origTurns)))
              : sessions;
        }
        providersToAdd = [providerFilter];
        sharesToAdd = [
          {
            provider: providerFilter,
            turns: shareTurns,
            totalTokens: shareTokens,
            estimatedCostUsd: shareCost,
            ...(shareTopModels ? { topModels: shareTopModels } : {}),
          },
        ];
      } else if (rawProviders.includes(providerFilter) && totalTokens === 0 && turns === 0) {
        providersToAdd = [providerFilter];
        sharesToAdd = [
          {
            provider: providerFilter,
            turns: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
          },
        ];
      } else {
        continue;
      }
    } else {
      providersToAdd = [...rawProviders];
      if (rawShares.length > 0) {
        sharesToAdd = rawShares;
        for (const s of rawShares) {
          if (s?.provider && !providersToAdd.includes(s.provider)) {
            providersToAdd.push(s.provider);
          }
        }
      } else if (providersToAdd.length === 1 && providersToAdd[0]) {
        sharesToAdd = [
          {
            provider: providersToAdd[0],
            turns,
            totalTokens,
            estimatedCostUsd,
          },
        ];
      } else {
        sharesToAdd = [];
      }
    }

    const acc = ensureAcc(safeRepo, row.windowHours);
    acc.inputTokens += inputTokens;
    acc.outputTokens += outputTokens;
    acc.thinkingTokens += thinkingTokens;
    acc.cacheReadTokens += cacheReadTokens;
    acc.cacheCreationTokens += cacheCreationTokens;
    acc.totalTokens += totalTokens;
    acc.estimatedCostUsd += estimatedCostUsd;
    acc.turns += turns;
    acc.sessions += sessions;
    if (!recomputeActive) {
      acc.activeSessions += nonNegInt(row.activeSessions);
    }
    if (!recomputeStalled) {
      acc.stalledSessions += nonNegInt(row.stalledSessions);
    }

    for (const p of providersToAdd) {
      acc.providers.add(p);
    }

    for (const share of sharesToAdd) {
      if (!share || !share.provider) continue;
      acc.providers.add(share.provider);
      const prev = acc.byProvider.get(share.provider) ?? {
        turns: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        modelWeights: new Map<string, number>(),
      };
      prev.turns += nonNegInt(share.turns);
      prev.totalTokens += nonNegInt(share.totalTokens);
      prev.estimatedCostUsd += nonNegFloat(share.estimatedCostUsd);
      const shareModels = Array.isArray(share.topModels)
        ? share.topModels
        : sharesToAdd.length === 1 && !filteredMultiProvider && Array.isArray(row.topModels)
          ? row.topModels
          : [];
      const shareWeightBase = Math.max(
        nonNegFloat(share.estimatedCostUsd),
        nonNegInt(share.totalTokens) / 1_000_000,
        nonNegInt(share.turns),
        1,
      );
      for (let i = 0; i < shareModels.length; i += 1) {
        const cleanModel = scrubSafeModelName(shareModels[i]);
        if (!cleanModel) continue;
        prev.modelWeights.set(
          cleanModel,
          (prev.modelWeights.get(cleanModel) ?? 0) + shareWeightBase / (i + 1),
        );
      }
      acc.byProvider.set(share.provider, prev);
    }

    const effectiveModels: string[] =
      filteredMultiProvider && providerFilter
        ? shareTopModels
          ? shareTopModels
          : Array.isArray(row.topModels)
            ? row.topModels.filter((m) => {
                const clean = scrubSafeModelName(m);
                return Boolean(clean && modelMatchesProviderFilter(clean, providerFilter));
              })
            : []
        : Array.isArray(row.topModels)
          ? row.topModels
          : [];

    if (effectiveModels.length > 0) {
      const weightBase = Math.max(estimatedCostUsd, totalTokens / 1_000_000, turns, 1);
      for (let i = 0; i < effectiveModels.length; i += 1) {
        const cleanModel = scrubSafeModelName(effectiveModels[i]);
        if (!cleanModel) continue;
        // Preserve rank priority across merged rows without losing lower-ranked models.
        const contribution = weightBase / (i + 1);
        acc.modelWeights.set(cleanModel, (acc.modelWeights.get(cleanModel) ?? 0) + contribution);
      }
    }
  }

  // Fold active sessions by safe repo basename (only for sessions with non-empty cwd).
  if (options?.activeSessions) {
    for (const s of options.activeSessions) {
      if (!s || typeof s !== "object") continue;
      if (providerFilter && s.provider !== providerFilter) continue;
      if (typeof s.cwd !== "string" || !s.cwd.trim()) continue;
      const safeRepo = extractSafeRepoName(s.cwd, options.homeDir);
      if (normalizedRepoFilter !== undefined && safeRepo !== normalizedRepoFilter) continue;
      const acc = ensureAcc(safeRepo, options.windowHours);
      acc.activeSessions += 1;
      acc.providers.add(s.provider);
      if (!acc.byProvider.has(s.provider)) {
        acc.byProvider.set(s.provider, {
          turns: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          modelWeights: new Map<string, number>(),
        });
      }
      const cleanModel = scrubSafeModelName(s.model);
      if (cleanModel && !acc.modelWeights.has(cleanModel)) {
        acc.modelWeights.set(cleanModel, 0.0001);
      }
    }
  }

  // Fold stalled sessions by safe repo basename (only for sessions with non-empty cwd).
  if (options?.stalledSessions) {
    for (const st of options.stalledSessions) {
      if (!st || typeof st !== "object") continue;
      const prov = stalledToolToProvider(st.tool);
      if (providerFilter && prov !== providerFilter) continue;
      if (typeof st.cwd !== "string" || !st.cwd.trim()) continue;
      const safeRepo = extractSafeRepoName(st.cwd, options.homeDir);
      if (normalizedRepoFilter !== undefined && safeRepo !== normalizedRepoFilter) continue;
      const acc = ensureAcc(safeRepo, options.windowHours);
      acc.stalledSessions += 1;
      acc.providers.add(prov);
      if (!acc.byProvider.has(prov)) {
        acc.byProvider.set(prov, {
          turns: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          modelWeights: new Map<string, number>(),
        });
      }
    }
  }

  const results: RepoUsageBreakdown[] = [];
  for (const acc of map.values()) {
    if (
      acc.totalTokens === 0 &&
      acc.estimatedCostUsd === 0 &&
      acc.turns === 0 &&
      acc.sessions === 0 &&
      acc.activeSessions === 0 &&
      acc.stalledSessions === 0
    ) {
      continue;
    }

    const providers = [...acc.providers].sort((a, b) => a.localeCompare(b));
    const topModels = [...acc.modelWeights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 4)
      .map(([model]) => model);
    const byProvider: RepoUsageProviderShare[] = [...acc.byProvider.entries()]
      .map(([provider, stats]) => {
        const shareTop = [...stats.modelWeights.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 4)
          .map(([model]) => model);
        return {
          provider,
          turns: stats.turns,
          totalTokens: stats.totalTokens,
          estimatedCostUsd: round4(stats.estimatedCostUsd),
          ...(shareTop.length > 0 ? { topModels: shareTop } : {}),
        };
      })
      .sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.totalTokens - a.totalTokens ||
          a.provider.localeCompare(b.provider),
      );

    results.push({
      repo: acc.repo,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      ...(acc.thinkingTokens > 0 ? { thinkingTokens: acc.thinkingTokens } : {}),
      ...(acc.cacheReadTokens > 0 ? { cacheReadTokens: acc.cacheReadTokens } : {}),
      ...(acc.cacheCreationTokens > 0 ? { cacheCreationTokens: acc.cacheCreationTokens } : {}),
      totalTokens: acc.totalTokens,
      estimatedCostUsd: round4(acc.estimatedCostUsd),
      turns: acc.turns,
      sessions: acc.sessions,
      activeSessions: acc.activeSessions,
      stalledSessions: acc.stalledSessions,
      providers,
      topModels,
      byProvider,
      ...(acc.windowHours !== undefined ? { windowHours: acc.windowHours } : {}),
    });
  }

  results.sort(
    (a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.totalTokens - a.totalTokens ||
      b.turns - a.turns ||
      b.activeSessions - a.activeSessions ||
      a.repo.localeCompare(b.repo),
  );

  return results;
}

/**
 * Formats per-repo / workspace spend attribution for CLI output:
 * - Compact mode (`!detailed`): top 5 repos summary block (returns `[]` when empty).
 * - Detailed mode (`detailed: true`, used by `--by-repo` / `--repo`): full aligned ASCII table.
 */
export function formatRepoUsageSection(
  byRepo: readonly RepoUsageBreakdown[],
  options?: { detailed?: boolean; windowHours?: number; maxRows?: number },
): string[] {
  const detailed = options?.detailed === true;
  if (byRepo.length === 0) {
    if (detailed) {
      return [
        "PER-REPO / WORKSPACE SPEND ATTRIBUTION",
        "  No workspace/repo spend recorded in this window.",
      ];
    }
    return [];
  }

  const winSuffix =
    typeof options?.windowHours === "number" && Number.isFinite(options.windowHours)
      ? ` (last ${options.windowHours}h)`
      : "";
  const totalCost = byRepo.reduce((sum, r) => sum + nonNegFloat(r.estimatedCostUsd), 0);
  const totalTokensAll = byRepo.reduce((sum, r) => sum + nonNegInt(r.totalTokens), 0);
  const totalTurnsAll = byRepo.reduce((sum, r) => sum + nonNegInt(r.turns), 0);

  const sharePercent = (row: RepoUsageBreakdown): number => {
    if (totalCost > 0) return (nonNegFloat(row.estimatedCostUsd) / totalCost) * 100;
    if (totalTokensAll > 0) return (nonNegInt(row.totalTokens) / totalTokensAll) * 100;
    return 0;
  };

  if (!detailed) {
    const limit = Math.max(1, options?.maxRows ?? 5);
    const visible = byRepo.slice(0, limit);
    const lines: string[] = [`TOP REPOS / WORKSPACES BY SPEND${winSuffix}`, "─".repeat(104)];
    for (const row of visible) {
      const safeRepo = sanitizeSafeRepoName(row.repo).slice(0, 26).padEnd(27);
      const usdStr = `$${nonNegFloat(row.estimatedCostUsd).toFixed(4)}`.padStart(10);
      const shareStr = `${sharePercent(row).toFixed(1)}%`.padStart(6);
      const tokStr = `${formatCompactTokens(row.totalTokens)} tok`.padStart(11);
      const turnsStr = `${nonNegInt(row.turns)}t`.padStart(5);
      const provStr =
        Array.isArray(row.providers) && row.providers.length > 0
          ? `[${row.providers.join(", ")}]`
          : "[-]";
      const liveParts: string[] = [];
      if (nonNegInt(row.activeSessions) > 0) liveParts.push(`${row.activeSessions} act`);
      if (nonNegInt(row.stalledSessions) > 0) liveParts.push(`${row.stalledSessions} stl`);
      const liveNote = liveParts.length > 0 ? ` (${liveParts.join(", ")})` : "";
      lines.push(
        `  ${safeRepo} ${usdStr} ${shareStr}  ${tokStr} ${turnsStr}  ${provStr}${liveNote}`,
      );
    }
    if (byRepo.length > limit) {
      lines.push(
        `  ... and ${byRepo.length - limit} more repo(s) (pass --by-repo for full breakdown).`,
      );
    }
    return lines;
  }

  const rowsToShow =
    typeof options?.maxRows === "number" && options.maxRows > 0
      ? byRepo.slice(0, options.maxRows)
      : byRepo;

  const lines: string[] = [
    `PER-REPO / WORKSPACE SPEND ATTRIBUTION${winSuffix}`,
    "─".repeat(118),
    `  ${"REPO".padEnd(24)} ${"USD EQ.".padStart(10)} ${"SHARE".padStart(7)} ${"TOKENS".padStart(9)} ${"TURNS".padStart(6)} ${"SESS (ACT/STL)".padStart(15)} ${"PROVIDERS".padEnd(18)} TOP MODELS`,
  ];

  for (const row of rowsToShow) {
    const repoCol = sanitizeSafeRepoName(row.repo).slice(0, 23).padEnd(24);
    const usdCol = `$${nonNegFloat(row.estimatedCostUsd).toFixed(4)}`.padStart(10);
    const shareCol = `${sharePercent(row).toFixed(1)}%`.padStart(7);
    const tokCol = formatCompactTokens(row.totalTokens).padStart(9);
    const turnsCol = String(nonNegInt(row.turns)).padStart(6);
    const sessCol =
      `${nonNegInt(row.sessions)} (${nonNegInt(row.activeSessions)}/${nonNegInt(row.stalledSessions)})`.padStart(
        15,
      );
    const provCol = (
      Array.isArray(row.providers) && row.providers.length > 0 ? row.providers.join(",") : "—"
    )
      .slice(0, 17)
      .padEnd(18);
    const cleanModels = (Array.isArray(row.topModels) ? row.topModels : [])
      .map((m) => scrubSafeModelName(m))
      .filter((m): m is string => Boolean(m))
      .slice(0, 3);
    const modelsCol = cleanModels.length > 0 ? cleanModels.join(", ") : "—";
    lines.push(
      `  ${repoCol} ${usdCol} ${shareCol} ${tokCol} ${turnsCol} ${sessCol} ${provCol} ${modelsCol}`,
    );
  }

  lines.push("─".repeat(118));
  lines.push(
    `  Total: ${byRepo.length} repo(s) · $${round4(totalCost).toFixed(4)} · ${formatCompactTokens(totalTokensAll)} tok · ${totalTurnsAll} turn(s)`,
  );

  return lines;
}
