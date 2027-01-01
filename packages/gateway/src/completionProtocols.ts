import { createHash } from "node:crypto";
import type {
  CompletionMessage,
  CompletionResponse,
  CompletionThinkingConfig,
  ContentPart,
  ImagePart,
  ResponseFormat,
  ToolCall,
  ToolCallDelta,
  ToolChoice,
  ToolDefinition,
} from "@headrace/adapters";
import {
  type EffortLevel,
  HEADRACE_VERSION,
  type RoutingPreset,
  type TaskClass,
  parseVirtualModelAlias,
  resolveAnthropicModelAlias,
} from "@headrace/core";
import { httpError } from "./httpError.js";

/** One completion request, whichever of the two client protocols it arrived in. */
export interface ParsedCompletionBody {
  messages: CompletionMessage[];
  requestedModel?: string;
  /** Original concrete model string prior to Anthropic alias normalization. */
  rawRequestedModel?: string;
  virtualPreset?: RoutingPreset;
  virtualTaskClass?: TaskClass;
  isVirtualModel: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  thinking?: CompletionThinkingConfig;
  effort?: EffortLevel;
  /** SHA-256 hashed session affinity key derived from Anthropic `metadata.user_id`. */
  metadataSessionId?: string;
  /** Requested context window tokens when caller supplied a bracket suffix like `[1m]`. */
  requestedContextTokens?: number;
  stream: boolean;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  responseFormat?: ResponseFormat;
  looseOrder?: boolean;
}

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) {
    throw httpError(400, `Field '${field}' must be a non-empty string.`);
  }
  return value;
}

export function parseStream(raw: unknown): boolean {
  if (raw !== undefined && raw !== null && typeof raw !== "boolean") {
    throw httpError(400, "Field 'stream' must be a boolean.");
  }
  return raw === true;
}

export function parseTemperature(raw: unknown, max: number): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > max) {
    throw httpError(400, `Field 'temperature' must be a finite number in [0, ${max}].`);
  }
  return raw;
}

export function parsePositiveInt(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw httpError(400, `Field '${field}' must be a positive integer.`);
  }
  return raw;
}

export function resolveRequestedModelField(raw: unknown): {
  isVirtualModel: boolean;
  requestedModel?: string;
  virtualPreset?: RoutingPreset;
  virtualTaskClass?: TaskClass;
} {
  if (raw === undefined || raw === null) {
    return { isVirtualModel: true };
  }
  if (typeof raw !== "string") {
    throw httpError(400, "Field 'model' must be a string.");
  }
  try {
    const parsed = parseVirtualModelAlias(raw);
    return {
      isVirtualModel: parsed.isVirtual,
      requestedModel: parsed.concreteModel,
      virtualPreset: parsed.preset,
      virtualTaskClass: parsed.taskClass,
    };
  } catch (err) {
    throw httpError(400, err instanceof Error ? err.message : "Invalid 'model' value.");
  }
}

function requireMessages(raw: unknown): unknown[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw httpError(400, "Field 'messages' must be a non-empty array.");
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

export function imagePart(url: unknown, detail?: unknown): ImagePart {
  // The account's server loads an address, so plain http and local files stay out.
  if (typeof url !== "string" || !/^(?:https:\/\/|data:image\/[\w.+-]+;base64,)./i.test(url)) {
    throw httpError(400, "An image must be an https address or a base64 'data:image/...' address.");
  }
  return { type: "image", url, ...(typeof detail === "string" ? { detail } : {}) };
}

function isImage(part: ContentPart): part is ImagePart {
  return part.type === "image";
}

/** Keeps `parts` only where there is an image. Plain text stays a string, which every server takes. */
export function messageContent(parts: ContentPart[]): Pick<CompletionMessage, "content" | "parts"> {
  const content = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  return parts.some(isImage) ? { content, parts } : { content };
}

/**
 * The OpenAI format has no images in tool results. Moves them to the user message after the
 * results, because nothing may come between the results of one turn.
 */
export function moveToolImages(messages: CompletionMessage[]): CompletionMessage[] {
  const out: CompletionMessage[] = [];
  let moved: ContentPart[] = [];
  const placeMoved = () => {
    if (moved.length > 0) out.push({ role: "user", content: "", parts: moved });
    moved = [];
  };
  for (const message of messages) {
    if (message.role === "tool") {
      const { parts, ...result } = message;
      const images = parts?.filter(isImage) ?? [];
      if (images.length > 0) {
        const label = `Image from tool result${message.toolCallId ? ` ${message.toolCallId}` : ""}:`;
        moved.push(
          { type: "text", text: label },
          ...images.map((image) => ({ ...image, fromTool: true })),
        );
        const note = `[Images in the next user message: ${images.length}]`;
        result.content = result.content ? `${result.content}\n${note}` : note;
      }
      out.push(result);
    } else if (message.role === "user" && moved.length > 0) {
      const text = message.content ? [{ type: "text" as const, text: message.content }] : [];
      out.push({ ...message, parts: [...moved, ...(message.parts ?? text)] });
      moved = [];
    } else {
      placeMoved();
      out.push(message);
    }
  }
  placeMoved();
  return out;
}

export function hasImages(messages: readonly CompletionMessage[]): boolean {
  return messages.some((message) => message.parts?.some(isImage));
}

/** Whether the user's newest message has an image of their own, so the answer is likely about it. */
export function asksAboutImage(messages: readonly CompletionMessage[]): boolean {
  const isTheirs = (part: ContentPart) => isImage(part) && !part.fromTool;
  // One with images but no text or image of the user's own was added by `moveToolImages`.
  const newest = messages.findLast(
    ({ role, content, parts }) =>
      role === "user" && (content !== "" || !parts?.some(isImage) || parts.some(isTheirs)),
  );
  return newest?.parts?.some(isTheirs) === true;
}

/** For models that only read text. One old screenshot should not end the whole conversation. */
export function withoutImages(messages: readonly CompletionMessage[]): CompletionMessage[] {
  return messages.map(({ parts, ...message }) =>
    parts
      ? {
          ...message,
          content: parts
            .map((part) =>
              part.type === "text"
                ? part.text
                : "[An image was here. No connected model can read images.]",
            )
            .join("\n"),
        }
      : message,
  );
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function parseOpenAiContent(raw: unknown, role: unknown): ContentPart[] | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") return [{ type: "text", text: raw }];
  if (!Array.isArray(raw)) {
    throw httpError(400, "Message content must be a string or an array of content parts.");
  }
  const takesImages = role === "user" || role === "tool";
  return raw.map((part): ContentPart => {
    if (
      isObject(part) &&
      (part.type === "text" || part.type === "input_text") &&
      typeof part.text === "string"
    ) {
      return { type: "text", text: part.text };
    }
    if (isObject(part) && part.type === "refusal" && typeof part.refusal === "string") {
      return { type: "text", text: part.refusal };
    }
    if (isObject(part) && part.type === "image_url" && takesImages) {
      const image = isObject(part.image_url) ? part.image_url : { url: part.image_url };
      return imagePart(image.url, image.detail);
    }
    const type = isObject(part) ? String(part.type) : typeof part;
    throw httpError(
      400,
      `Unsupported content part '${type}' in v${HEADRACE_VERSION} (supported: text${takesImages ? ", image_url" : ""}).`,
    );
  });
}

function parseOpenAiToolCalls(raw: unknown): ToolCall[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw httpError(400, "Field 'tool_calls' must be an array.");
  const calls = raw.map((call): ToolCall => {
    if (!isObject(call) || !isObject(call.function) || (call.type ?? "function") !== "function") {
      throw httpError(400, "Each entry in 'tool_calls' must be a function call.");
    }
    if (typeof call.function.arguments !== "string") {
      throw httpError(400, "Field 'tool_calls[].function.arguments' must be a string.");
    }
    return {
      id: nonEmptyString(call.id, "tool_calls[].id"),
      name: nonEmptyString(call.function.name, "tool_calls[].function.name"),
      arguments: call.function.arguments,
    };
  });
  return calls.length > 0 ? calls : undefined;
}

function parseOpenAiMessage(raw: unknown): CompletionMessage {
  if (!isObject(raw)) throw httpError(400, "Each message must be an object.");
  const parts = parseOpenAiContent(raw.content, raw.role);
  const content = parts && messageContent(parts);
  switch (raw.role) {
    // "developer" is the current name for the same instructions.
    case "system":
    case "developer":
    case "user":
      if (content === null) throw httpError(400, `A '${raw.role}' message needs content.`);
      return { role: raw.role === "user" ? "user" : "system", ...content };
    case "assistant": {
      const toolCalls = parseOpenAiToolCalls(raw.tool_calls);
      if (content === null && !toolCalls) {
        throw httpError(400, "An 'assistant' message needs content or 'tool_calls'.");
      }
      return {
        role: "assistant",
        content: content?.content ?? "",
        ...(toolCalls ? { toolCalls } : {}),
      };
    }
    case "tool":
      return {
        role: "tool",
        ...(content ?? { content: "" }),
        ...(raw.tool_call_id === undefined
          ? {}
          : { toolCallId: nonEmptyString(raw.tool_call_id, "tool_call_id") }),
      };
    default:
      throw httpError(
        400,
        "Each message must include a valid role (system|developer|user|assistant|tool).",
      );
  }
}

function parseOpenAiTools(raw: unknown): ToolDefinition[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw httpError(400, "Field 'tools' must be an array.");
  const tools = raw.map((tool): ToolDefinition => {
    if (!isObject(tool) || tool.type !== "function" || !isObject(tool.function)) {
      throw httpError(400, "Only tools of type 'function' are supported.");
    }
    const fn = tool.function;
    if (fn.parameters !== undefined && fn.parameters !== null && !isObject(fn.parameters)) {
      throw httpError(400, "Field 'tools[].function.parameters' must be a JSON Schema object.");
    }
    return {
      name: nonEmptyString(fn.name, "tools[].function.name"),
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      ...(isObject(fn.parameters) ? { parameters: fn.parameters } : {}),
      ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
    };
  });
  return tools.length > 0 ? tools : undefined;
}

function parseOpenAiToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "auto" || raw === "none" || raw === "required") return raw;
  if (isObject(raw) && raw.type === "function" && isObject(raw.function)) {
    return { name: nonEmptyString(raw.function.name, "tool_choice.function.name") };
  }
  throw httpError(400, "Field 'tool_choice' must be auto, none, required or a named function.");
}

function parseResponseFormat(raw: unknown): ResponseFormat | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (isObject(raw) && raw.type === "text") return undefined;
  if (isObject(raw) && raw.type === "json_object") return { type: "json_object" };
  if (isObject(raw) && raw.type === "json_schema" && isObject(raw.json_schema)) {
    return { type: "json_schema", json_schema: raw.json_schema };
  }
  throw httpError(400, "Field 'response_format' must be text, json_object or json_schema.");
}

export function parseOpenAiChatBody(
  body: JsonObject,
): ParsedCompletionBody & { includeUsageInStream: boolean } {
  if ((body.functions ?? body.function_call ?? null) !== null) {
    throw httpError(400, "'functions' and 'function_call' are not supported. Use 'tools'.");
  }
  const tools = parseOpenAiTools(body.tools);
  const parallelToolCalls = body.parallel_tool_calls ?? undefined;
  if (parallelToolCalls !== undefined && typeof parallelToolCalls !== "boolean") {
    throw httpError(400, "Field 'parallel_tool_calls' must be a boolean.");
  }
  if (
    body.max_tokens !== undefined &&
    body.max_tokens !== null &&
    body.max_completion_tokens !== undefined &&
    body.max_completion_tokens !== null
  ) {
    throw httpError(400, "Provide either 'max_tokens' or 'max_completion_tokens', not both.");
  }
  const resolvedModel = resolveRequestedModelField(body.model);
  return {
    stream: parseStream(body.stream),
    includeUsageInStream:
      isObject(body.stream_options) && body.stream_options.include_usage === true,
    messages: moveToolImages(requireMessages(body.messages).map(parseOpenAiMessage)),
    ...resolvedModel,
    temperature: parseTemperature(body.temperature, 2),
    maxTokens:
      parsePositiveInt(body.max_completion_tokens, "max_completion_tokens") ??
      parsePositiveInt(body.max_tokens, "max_tokens"),
    responseFormat: parseResponseFormat(body.response_format),
    ...(tools
      ? {
          tools,
          toolChoice: parseOpenAiToolChoice(body.tool_choice),
          parallelToolCalls,
        }
      : {}),
  };
}

/** The `message` object of a non-streaming answer. */
export function formatOpenAiMessage(response: CompletionResponse): JsonObject {
  if (!response.toolCalls?.length) return { role: "assistant", content: response.content };
  return {
    role: "assistant",
    content: response.content || null,
    tool_calls: response.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    })),
  };
}

/** One entry of `delta.tool_calls`. The id, type and name come with the first piece only. */
export function formatOpenAiToolCallDelta(delta: ToolCallDelta): JsonObject {
  return {
    index: delta.index,
    ...(delta.id === undefined ? {} : { id: delta.id, type: "function" }),
    function: {
      ...(delta.name === undefined ? {} : { name: delta.name }),
      arguments: delta.arguments ?? "",
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

function anthropicBlocks(raw: unknown): JsonObject[] {
  if (typeof raw === "string") return [{ type: "text", text: raw }];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw httpError(
      400,
      "Anthropic message content must be a string or a non-empty array of content blocks.",
    );
  }
  return raw.map((block) => {
    if (!isObject(block)) {
      throw httpError(400, "Each Anthropic content block must be an object with a 'type' field.");
    }
    return block;
  });
}

function anthropicBlockText(block: JsonObject): string {
  if (typeof block.text !== "string") {
    throw httpError(400, "Anthropic 'text' content block must include string 'text'.");
  }
  return block.text;
}

function parseTopP(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    throw httpError(400, "Field 'top_p' must be a finite number in [0, 1].");
  }
  return raw;
}

function parseStopSequences(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw httpError(400, "Field 'stop_sequences' must be an array of non-empty strings.");
  }
  if (raw.length > 64) {
    throw httpError(400, "Field 'stop_sequences' supports at most 64 entries.");
  }
  const sequences: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > 256) {
      throw httpError(
        400,
        "Each entry in 'stop_sequences' must be a non-empty string (<= 256 chars).",
      );
    }
    sequences.push(item);
  }
  return sequences.length > 0 ? sequences : undefined;
}

function parseAnthropicThinking(raw: unknown): {
  thinking?: CompletionThinkingConfig;
  inferredEffort?: EffortLevel;
} {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw) || typeof raw.type !== "string") {
    throw httpError(400, "Field 'thinking' must be an object with a 'type' field.");
  }
  if (raw.type === "disabled") {
    return { thinking: { type: "disabled" } };
  }
  if (raw.type === "adaptive") {
    return { thinking: { type: "adaptive" }, inferredEffort: "high" };
  }
  if (raw.type === "enabled") {
    const budget = parsePositiveInt(raw.budget_tokens, "thinking.budget_tokens");
    if (budget === undefined) {
      throw httpError(
        400,
        "Field 'thinking.budget_tokens' must be a positive integer when thinking is enabled.",
      );
    }
    const inferredEffort: EffortLevel =
      budget >= 16_000 ? "max" : budget >= 8_000 ? "high" : budget >= 2_000 ? "medium" : "low";
    return { thinking: { type: "enabled", budgetTokens: budget }, inferredEffort };
  }
  throw httpError(400, "Field 'thinking.type' must be 'enabled', 'disabled', or 'adaptive'.");
}

function parseAnthropicOutputConfigEffort(raw: unknown): EffortLevel | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) {
    throw httpError(400, "Field 'output_config' must be an object.");
  }
  if (raw.effort === undefined || raw.effort === null) return undefined;
  if (typeof raw.effort !== "string") {
    throw httpError(400, "Field 'output_config.effort' must be a string.");
  }
  const lower = raw.effort.trim().toLowerCase();
  if (lower === "low" || lower === "medium" || lower === "high" || lower === "max") {
    return lower;
  }
  if (lower === "xhigh") {
    return "high";
  }
  throw httpError(
    400,
    "Field 'output_config.effort' must be one of 'low', 'medium', 'high', or 'max'.",
  );
}

function parseAnthropicMetadataSessionId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) {
    throw httpError(400, "Field 'metadata' must be an object.");
  }
  if (raw.user_id === undefined || raw.user_id === null) return undefined;
  if (typeof raw.user_id !== "string") {
    throw httpError(400, "Field 'metadata.user_id' must be a string.");
  }
  const trimmed = raw.user_id.trim();
  if (!trimmed) return undefined;
  const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 24);
  return `anth_${digest}`;
}

function unsupportedBlock(type: unknown): Error {
  return httpError(
    400,
    `Unsupported Anthropic content block type '${String(type)}' in v${HEADRACE_VERSION} (supported: text, image, document, tool_use, tool_result).`,
  );
}

function anthropicImage(block: JsonObject): ImagePart {
  const source = isObject(block.source) ? block.source : {};
  if (source.type === "url") return imagePart(source.url);
  if (source.type === "base64") {
    return imagePart(`data:${String(source.media_type)};base64,${String(source.data ?? "")}`);
  }
  throw httpError(400, "An 'image' content block must have a source of type base64 or url.");
}

function anthropicDocument(block: JsonObject): ContentPart {
  const source = isObject(block.source) ? block.source : undefined;
  if (!source) {
    throw httpError(400, "A 'document' content block must include a 'source' object.");
  }
  const titlePrefix =
    typeof block.title === "string" && block.title.trim()
      ? `[Document: ${block.title.trim()}]\n`
      : "";
  if (source.type === "text" && typeof source.data === "string") {
    return { type: "text", text: `${titlePrefix}${source.data}` };
  }
  if (source.type === "content" && Array.isArray(source.content)) {
    const innerTexts = source.content.map((inner) => {
      if (!isObject(inner) || inner.type !== "text" || typeof inner.text !== "string") {
        throw unsupportedBlock(`document/${isObject(inner) ? String(inner.type) : typeof inner}`);
      }
      return inner.text;
    });
    return { type: "text", text: `${titlePrefix}${innerTexts.join("\n")}` };
  }
  throw httpError(
    400,
    `Unsupported Anthropic 'document' source type '${String(source.type)}' (supported: text, content).`,
  );
}

function anthropicToolResult(block: JsonObject): CompletionMessage {
  const raw = block.content;
  if (raw !== undefined && raw !== null && typeof raw !== "string" && !Array.isArray(raw)) {
    throw httpError(
      400,
      "Anthropic 'tool_result' content must be a string, an array of content blocks, or omitted.",
    );
  }
  const hasContent = typeof raw === "string" || (Array.isArray(raw) && raw.length > 0);
  const result = messageContent(
    (hasContent ? anthropicBlocks(raw) : []).map((inner): ContentPart => {
      if (inner.type === "text") return { type: "text", text: anthropicBlockText(inner) };
      if (inner.type === "image") return anthropicImage(inner);
      if (inner.type === "document") return anthropicDocument(inner);
      throw unsupportedBlock(`tool_result/${String(inner.type)}`);
    }),
  );
  return {
    ...result,
    role: "tool",
    toolCallId: nonEmptyString(block.tool_use_id, "tool_use_id"),
    // The OpenAI format has no error flag, so say it where the model will read it.
    content: block.is_error === true ? `Error: ${result.content}` : result.content,
  };
}

function parseAnthropicMessage(raw: unknown): CompletionMessage[] {
  if (!isObject(raw)) throw httpError(400, "Each Anthropic message must be an object.");
  const { role } = raw;
  if (role !== "user" && role !== "assistant") {
    throw httpError(400, "Anthropic message role must be 'user' or 'assistant'.");
  }
  const parts: ContentPart[] = [];
  const toolCalls: ToolCall[] = [];
  const toolResults: CompletionMessage[] = [];
  for (const block of anthropicBlocks(raw.content)) {
    if (block.type === "text") {
      parts.push({ type: "text", text: anthropicBlockText(block) });
    } else if (block.type === "image" && role === "user") {
      parts.push(anthropicImage(block));
    } else if (block.type === "document" && role === "user") {
      parts.push(anthropicDocument(block));
    } else if (block.type === "tool_use" && role === "assistant") {
      toolCalls.push({
        id: nonEmptyString(block.id, "tool_use.id"),
        name: nonEmptyString(block.name, "tool_use.name"),
        arguments: JSON.stringify(block.input ?? {}),
      });
    } else if (block.type === "tool_result" && role === "user") {
      toolResults.push(anthropicToolResult(block));
    } else if (
      role === "assistant" &&
      (block.type === "thinking" || block.type === "redacted_thinking")
    ) {
      // Signed for the model that wrote it. No other account can use it, and it is not the answer.
    } else {
      throw unsupportedBlock(block.type);
    }
  }
  if (role === "assistant") {
    return [{ role, ...messageContent(parts), ...(toolCalls.length > 0 ? { toolCalls } : {}) }];
  }
  // Results answer the assistant turn before them, so they go ahead of any new text.
  return parts.length > 0 ? [...toolResults, { role, ...messageContent(parts) }] : toolResults;
}

function parseAnthropicTools(raw: unknown): ToolDefinition[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw httpError(400, "Field 'tools' must be an array.");
  const tools = raw.map((tool): ToolDefinition => {
    if (!isObject(tool)) throw httpError(400, "Each tool must be an object.");
    if (tool.type !== undefined && tool.type !== "custom") {
      throw httpError(
        400,
        `Tool type '${String(tool.type)}' runs on Anthropic's servers and cannot be routed. Remove it or use a custom tool.`,
      );
    }
    if (!isObject(tool.input_schema)) {
      throw httpError(400, "Field 'tools[].input_schema' must be a JSON Schema object.");
    }
    return {
      name: nonEmptyString(tool.name, "tools[].name"),
      ...(typeof tool.description === "string" ? { description: tool.description } : {}),
      parameters: tool.input_schema,
    };
  });
  return tools.length > 0 ? tools : undefined;
}

function parseAnthropicToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (isObject(raw)) {
    if (raw.type === "auto" || raw.type === "none") return raw.type;
    if (raw.type === "any") return "required";
    if (raw.type === "tool") return { name: nonEmptyString(raw.name, "tool_choice.name") };
  }
  throw httpError(400, "Field 'tool_choice' must have type auto, any, tool or none.");
}

export function parseAnthropicMessagesBody(body: JsonObject): ParsedCompletionBody {
  const messages: CompletionMessage[] = [];
  if (body.system !== undefined && body.system !== null) {
    if (!Array.isArray(body.system) || body.system.length > 0) {
      const system = anthropicBlocks(body.system)
        .map((block) => {
          if (block.type !== "text") throw unsupportedBlock(block.type);
          return anthropicBlockText(block);
        })
        .join("\n");
      if (system.trim()) messages.push({ role: "system", content: system });
    }
  }
  messages.push(...moveToolImages(requireMessages(body.messages).flatMap(parseAnthropicMessage)));

  const tools = parseAnthropicTools(body.tools);
  const serial = isObject(body.tool_choice) && body.tool_choice.disable_parallel_tool_use === true;
  const resolvedModel = resolveRequestedModelField(body.model);
  let requestedModel = resolvedModel.requestedModel;
  let rawRequestedModel: string | undefined;
  let requestedContextTokens: number | undefined;
  if (!resolvedModel.isVirtualModel && requestedModel) {
    rawRequestedModel = requestedModel;
    const aliasResolution = resolveAnthropicModelAlias(requestedModel);
    requestedModel = aliasResolution.canonical;
    requestedContextTokens = aliasResolution.requestedContextTokens;
  }

  const { thinking, inferredEffort } = parseAnthropicThinking(body.thinking);
  const explicitEffort = parseAnthropicOutputConfigEffort(body.output_config);
  const effort = explicitEffort ?? inferredEffort;
  const stopSequences = parseStopSequences(body.stop_sequences);
  const topP = parseTopP(body.top_p);
  const metadataSessionId = parseAnthropicMetadataSessionId(body.metadata);

  return {
    stream: parseStream(body.stream),
    messages,
    isVirtualModel: resolvedModel.isVirtualModel,
    ...(requestedModel !== undefined ? { requestedModel } : {}),
    ...(rawRequestedModel !== undefined ? { rawRequestedModel } : {}),
    ...(resolvedModel.virtualPreset !== undefined
      ? { virtualPreset: resolvedModel.virtualPreset }
      : {}),
    ...(resolvedModel.virtualTaskClass !== undefined
      ? { virtualTaskClass: resolvedModel.virtualTaskClass }
      : {}),
    ...(requestedContextTokens !== undefined ? { requestedContextTokens } : {}),
    temperature: parseTemperature(body.temperature, 1),
    ...(topP !== undefined ? { topP } : {}),
    maxTokens: parsePositiveInt(body.max_tokens, "max_tokens"),
    ...(stopSequences ? { stopSequences } : {}),
    ...(thinking ? { thinking } : {}),
    ...(effort ? { effort } : {}),
    ...(metadataSessionId ? { metadataSessionId } : {}),
    ...(tools
      ? {
          tools,
          toolChoice: parseAnthropicToolChoice(body.tool_choice),
          ...(serial ? { parallelToolCalls: false } : {}),
        }
      : {}),
  };
}

function toolInput(args: string): JsonObject {
  if (!args.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(args);
    if (isObject(parsed)) return parsed;
  } catch {
    // Fall through: the client's own validation should see what the model wrote.
  }
  return { raw_arguments: args };
}

/** The `content` array of a non-streaming answer. */
export function formatAnthropicContent(response: CompletionResponse): JsonObject[] {
  return [
    ...(response.content ? [{ type: "text", text: response.content }] : []),
    ...(response.toolCalls ?? []).map((call) => ({
      type: "tool_use",
      id: call.id,
      name: call.name,
      input: toolInput(call.arguments),
    })),
  ];
}

export function anthropicStopReason(response: CompletionResponse): string {
  if (response.finishReason === "length") return "max_tokens";
  if (response.finishReason === "tool_calls") return "tool_use";
  if (response.stopSequence) return "stop_sequence";
  return "end_turn";
}

/**
 * Writes Anthropic content blocks, of which only one may be open at a time. The first tool call
 * streams as it arrives. Anything that arrives while it is open (a second call, or late text)
 * waits until the end, because the OpenAI format allows pieces of parallel calls to interleave.
 */
export class AnthropicBlockWriter {
  private nextIndex = 0;
  private open: { kind: "text" } | { kind: "tool"; toolIndex: number } | null = null;
  private readonly waiting = new Map<number, Required<Omit<ToolCallDelta, "index">>>();
  private lateText = "";

  constructor(private readonly write: (event: string, data: JsonObject) => void) {}

  text(delta: string): void {
    if (this.open?.kind === "tool") {
      this.lateText += delta;
      this.write("ping", { type: "ping" });
      return;
    }
    if (!this.open) this.start({ kind: "text" }, { type: "text", text: "" });
    this.delta({ type: "text_delta", text: delta });
  }

  toolCall(delta: ToolCallDelta): void {
    if (this.open?.kind === "tool" && this.open.toolIndex !== delta.index) {
      const held = this.waiting.get(delta.index) ?? { id: "", name: "", arguments: "" };
      held.id ||= delta.id ?? "";
      held.name ||= delta.name ?? "";
      held.arguments += delta.arguments ?? "";
      this.waiting.set(delta.index, held);
      // Keeps the connection visibly alive while nothing else can be sent.
      this.write("ping", { type: "ping" });
      return;
    }
    if (this.open?.kind !== "tool") {
      this.stop();
      this.startTool(delta.index, delta.id ?? "", delta.name ?? "");
    }
    if (delta.arguments) {
      this.delta({ type: "input_json_delta", partial_json: delta.arguments });
    }
  }

  /** Closes the open block and writes everything that waited. */
  finish(): void {
    this.stop();
    if (this.lateText) {
      const text = this.lateText;
      this.lateText = "";
      this.text(text);
      this.stop();
    }
    for (const [toolIndex, call] of [...this.waiting].sort(([a], [b]) => a - b)) {
      this.startTool(toolIndex, call.id, call.name);
      if (call.arguments) {
        this.delta({ type: "input_json_delta", partial_json: call.arguments });
      }
      this.stop();
    }
    this.waiting.clear();
    if (this.nextIndex === 0) {
      this.start({ kind: "text" }, { type: "text", text: "" });
      this.stop();
    }
  }

  private startTool(toolIndex: number, id: string, name: string): void {
    this.start({ kind: "tool", toolIndex }, { type: "tool_use", id, name, input: {} });
  }

  private start(open: NonNullable<AnthropicBlockWriter["open"]>, block: JsonObject): void {
    this.open = open;
    this.write("content_block_start", {
      type: "content_block_start",
      index: this.nextIndex,
      content_block: block,
    });
  }

  private delta(delta: JsonObject): void {
    this.write("content_block_delta", {
      type: "content_block_delta",
      index: this.nextIndex,
      delta,
    });
  }

  private stop(): void {
    if (!this.open) return;
    this.write("content_block_stop", { type: "content_block_stop", index: this.nextIndex });
    this.open = null;
    this.nextIndex += 1;
  }
}
