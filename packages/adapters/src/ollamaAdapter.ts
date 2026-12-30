import {
  type AccountRecord,
  type OllamaLoadedModelInfo,
  type OllamaModelInfo,
  redactPotentialSecrets,
  scrubSensitiveTelemetryText,
} from "@headrace/core";
import {
  type OpenAICompatOptions,
  OpenAICompatibleAdapter,
  validateUpstreamBaseUrl,
} from "./openaiCompat.js";
import type {
  AdapterExecutionResult,
  CompletionRequest,
  CompletionStreamCallbacks,
  ProviderAdapter,
  QuotaProbeResult,
} from "./types.js";

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_OLLAMA_DISCOVERY_TIMEOUT_MS = 1_500;
const MAX_OLLAMA_DISCOVERY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface OllamaDiscoveryResult {
  reachable: boolean;
  /** Ollama native daemon root URL (e.g. `http://127.0.0.1:11434`). */
  baseUrl: string;
  /** OpenAI-compatible completion base URL (e.g. `http://127.0.0.1:11434/v1`). */
  apiBaseUrl: string;
  models: OllamaModelInfo[];
  loadedModels: OllamaLoadedModelInfo[];
  error?: string;
}

export interface OllamaAdapterOptions extends OpenAICompatOptions {
  /** Override default Ollama base URL (defaults to loopback/HTTPS `OLLAMA_HOST` or `http://127.0.0.1:11434/v1`). */
  defaultBaseUrl?: string;
  /** Timeout in ms for zero-burn `/api/tags` + `/api/ps` discovery (default 1500). */
  discoveryTimeoutMs?: number;
}

function normalizeCandidateUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  // Support `OLLAMA_HOST=127.0.0.1:11434`, `localhost:11434`, or `[::1]:11434`.
  return `http://${trimmed}`;
}

function toOpenAiV1Url(parsed: URL): string {
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (!cleanPath) return `${parsed.origin}/v1`;
  if (cleanPath === "/v1" || cleanPath.endsWith("/v1")) {
    return `${parsed.origin}${cleanPath}`;
  }
  return `${parsed.origin}${cleanPath}/v1`;
}

function toNativeDaemonRoot(parsed: URL): string {
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath === "/v1") return parsed.origin;
  if (cleanPath.endsWith("/v1")) {
    return `${parsed.origin}${cleanPath.slice(0, -3)}`;
  }
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Resolves a validated OpenAI-compatible Ollama `/v1` base URL:
 * 1. Explicit `explicitBaseUrl` (strictly validated: must be loopback HTTP or HTTPS)
 * 2. Ambient `OLLAMA_HOST` when it is loopback HTTP or HTTPS (non-loopback HTTP is ignored)
 * 3. Default `"http://127.0.0.1:11434/v1"`
 */
export function resolveOllamaBaseUrl(
  explicitBaseUrl?: string,
  envOllamaHost = process.env.OLLAMA_HOST,
): string {
  if (explicitBaseUrl !== undefined && explicitBaseUrl.trim() !== "") {
    const parsed = validateUpstreamBaseUrl(normalizeCandidateUrl(explicitBaseUrl));
    return toOpenAiV1Url(parsed);
  }

  if (typeof envOllamaHost === "string" && envOllamaHost.trim() !== "") {
    try {
      const parsed = validateUpstreamBaseUrl(normalizeCandidateUrl(envOllamaHost));
      return toOpenAiV1Url(parsed);
    } catch {
      // Ignore insecure or malformed ambient OLLAMA_HOST and stay on safe loopback default.
    }
  }

  return DEFAULT_OLLAMA_BASE_URL;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`Response exceeded ${maxBytes} byte limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error(`Response exceeded ${maxBytes} byte limit.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  ).toString("utf8");
}

async function fetchOllamaJson(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const text = await readBoundedResponseText(res, MAX_OLLAMA_DISCOVERY_BYTES);
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: scrubSensitiveTelemetryText(redactPotentialSecrets(rawMsg)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-burn local Ollama daemon discovery querying `GET /api/tags` (installed models)
 * and `GET /api/ps` (currently VRAM-loaded models) in parallel with a 1.5s timeout.
 */
export async function discoverOllama(
  baseUrl?: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = DEFAULT_OLLAMA_DISCOVERY_TIMEOUT_MS,
): Promise<OllamaDiscoveryResult> {
  let apiBaseUrl: string;
  let nativeRoot: string;
  try {
    apiBaseUrl = resolveOllamaBaseUrl(baseUrl);
    nativeRoot = toNativeDaemonRoot(new URL(apiBaseUrl));
  } catch (err) {
    const msg = scrubSensitiveTelemetryText(
      redactPotentialSecrets(err instanceof Error ? err.message : String(err)),
    );
    return {
      reachable: false,
      baseUrl: baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      apiBaseUrl: baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
      models: [],
      loadedModels: [],
      error: msg,
    };
  }

  const [tagsRes, psRes] = await Promise.all([
    fetchOllamaJson(fetchImpl, `${nativeRoot}/api/tags`, timeoutMs),
    fetchOllamaJson(fetchImpl, `${nativeRoot}/api/ps`, timeoutMs),
  ]);

  const models: OllamaModelInfo[] = [];
  const loadedModels: OllamaLoadedModelInfo[] = [];

  if (
    tagsRes.ok &&
    tagsRes.data &&
    typeof tagsRes.data === "object" &&
    !Array.isArray(tagsRes.data)
  ) {
    const list = (tagsRes.data as { models?: unknown }).models;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const m = item as Record<string, unknown>;
        const name = typeof m.name === "string" ? m.name.trim() : "";
        if (!name) continue;
        const details =
          m.details && typeof m.details === "object" && !Array.isArray(m.details)
            ? (m.details as Record<string, unknown>)
            : undefined;
        models.push({
          name,
          ...(typeof m.model === "string" ? { model: m.model } : {}),
          ...(typeof m.size === "number" && Number.isFinite(m.size) ? { sizeBytes: m.size } : {}),
          ...(typeof details?.parameter_size === "string"
            ? { parameterSize: details.parameter_size }
            : {}),
          ...(typeof details?.quantization_level === "string"
            ? { quantizationLevel: details.quantization_level }
            : {}),
          ...(typeof details?.family === "string" ? { family: details.family } : {}),
          ...(typeof m.modified_at === "string" ? { modifiedAt: m.modified_at } : {}),
        });
      }
    }
  }

  if (psRes.ok && psRes.data && typeof psRes.data === "object" && !Array.isArray(psRes.data)) {
    const list = (psRes.data as { models?: unknown }).models;
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const m = item as Record<string, unknown>;
        const name = typeof m.name === "string" ? m.name.trim() : "";
        if (!name) continue;
        loadedModels.push({
          name,
          ...(typeof m.model === "string" ? { model: m.model } : {}),
          ...(typeof m.size === "number" && Number.isFinite(m.size) ? { sizeBytes: m.size } : {}),
          ...(typeof m.size_vram === "number" && Number.isFinite(m.size_vram)
            ? { sizeVramBytes: m.size_vram }
            : {}),
          ...(typeof m.expires_at === "string" ? { expiresAt: m.expires_at } : {}),
        });
      }
    }
  }

  const reachable = tagsRes.ok || psRes.ok;
  if (!reachable) {
    const reason = !tagsRes.ok ? tagsRes.error : !psRes.ok ? psRes.error : "unreachable";
    return {
      reachable: false,
      baseUrl: nativeRoot,
      apiBaseUrl,
      models: [],
      loadedModels: [],
      error: `Ollama daemon unreachable at ${nativeRoot}: ${reason}`,
    };
  }

  return {
    reachable: true,
    baseUrl: nativeRoot,
    apiBaseUrl,
    models,
    loadedModels,
  };
}

/**
 * First-class local Ollama adapter supporting `adapterKind === "ollama"`.
 * Delegates completion and SSE streaming calls to `OpenAICompatibleAdapter` with keyless
 * `local_free` billing, and exposes zero-burn reachability + model discovery via `probeQuota()`.
 */
export class OllamaAdapter implements ProviderAdapter {
  readonly name = "ollama";
  private readonly openaiCompat: OpenAICompatibleAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultBaseUrl?: string;
  private readonly discoveryTimeoutMs: number;

  constructor(options: OllamaAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.defaultBaseUrl = options.defaultBaseUrl;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? DEFAULT_OLLAMA_DISCOVERY_TIMEOUT_MS;
    this.openaiCompat = new OpenAICompatibleAdapter({
      timeoutMs: options.timeoutMs,
      streamIdleTimeoutMs: options.streamIdleTimeoutMs,
      maxStreamDurationMs: options.maxStreamDurationMs,
      headraceHome: options.headraceHome,
      fetchImpl: this.fetchImpl,
    });
  }

  supports(account: AccountRecord): boolean {
    return account.adapterKind === "ollama";
  }

  supportsClientTools(): boolean {
    return true;
  }

  supportsResponseFormat(): boolean {
    return true;
  }

  private resolveAccountUrl(account: AccountRecord): string {
    const explicit = account.baseUrl ?? this.defaultBaseUrl;
    return resolveOllamaBaseUrl(explicit);
  }

  private toDelegatedAccount(
    account: AccountRecord,
  ):
    | { ok: true; account: AccountRecord }
    | { ok: false; error: AdapterExecutionResult & { ok: false } } {
    try {
      const resolvedUrl = this.resolveAccountUrl(account);
      return {
        ok: true,
        account: {
          ...account,
          adapterKind: "openai_compat",
          billingKind: "local_free",
          baseUrl: resolvedUrl,
          apiKeyEnvVar: undefined,
          apiKeySecretRef: undefined,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          ok: false,
          error: {
            accountId: account.id,
            provider: account.provider,
            httpStatus: 401,
            localCode: "account_misconfigured",
            message: err instanceof Error ? err.message : "Invalid Ollama baseUrl.",
          },
        },
      };
    }
  }

  async complete(
    account: AccountRecord,
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const prepared = this.toDelegatedAccount(account);
    if (!prepared.ok) return prepared.error;
    return this.openaiCompat.complete(prepared.account, request, signal);
  }

  async completeStream(
    account: AccountRecord,
    request: CompletionRequest,
    callbacks: CompletionStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const prepared = this.toDelegatedAccount(account);
    if (!prepared.ok) return prepared.error;
    return this.openaiCompat.completeStream(prepared.account, request, callbacks, signal);
  }

  async probeQuota(
    account: AccountRecord,
    timeoutMs = this.discoveryTimeoutMs,
  ): Promise<QuotaProbeResult> {
    const explicit = account.baseUrl ?? this.defaultBaseUrl;
    const discovery = await discoverOllama(explicit, this.fetchImpl, timeoutMs);
    if (!discovery.reachable) {
      return {
        ok: false,
        error: discovery.error ?? `Ollama daemon unreachable at ${discovery.baseUrl}.`,
      };
    }

    return {
      ok: true,
      quota: {
        capturedAt: new Date().toISOString(),
        source: "local_telemetry",
        windows: [],
      },
      models: discovery.models.map((m) => m.name),
      loadedModels: discovery.loadedModels.map((m) => m.name),
    };
  }
}
