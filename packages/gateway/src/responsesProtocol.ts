import { createHash, randomUUID } from "node:crypto";
import type {
  CompletionMessage,
  CompletionResponse,
  ContentPart,
  ResponseFormat,
  ToolCall,
  ToolCallDelta,
  ToolChoice,
  ToolDefinition,
} from "@headrace/adapters";
import { HEADRACE_VERSION } from "@headrace/core";
import {
  type JsonObject,
  type ParsedCompletionBody,
  imagePart,
  isObject,
  messageContent,
  moveToolImages,
  nonEmptyString,
  parsePositiveInt,
  parseStream,
  parseTemperature,
  resolveRequestedModelField,
} from "./completionProtocols.js";
import { httpError } from "./httpError.js";

/**
 * OpenAI Responses API, the only protocol current Codex versions speak. Every other account speaks
 * Chat Completions, which has one flat list of function tools. So namespaced, custom (free text)
 * and tool search tools become functions on the way out, and `ToolNames` turns the calls back.
 */
interface ToolRef {
  kind: "function" | "custom" | "tool_search";
  name: string;
  namespace?: string;
}

export type ToolNames = ReadonlyMap<string, ToolRef>;

export interface ParsedResponsesBody extends ParsedCompletionBody {
  toolNames: ToolNames;
  /** Stays the same for one conversation. */
  cacheKey?: string;
}

/** Items that only the model or server that wrote them can use. */
const DROPPED_ITEMS = new Set([
  "reasoning",
  "web_search_call",
  "image_generation_call",
  "configuration_update",
]);
/** Tools that run on OpenAI's servers. Without them the model answers from what it has. */
const HOSTED_TOOLS = new Set(["web_search", "web_search_preview", "image_generation"]);
const ENCRYPTED_NOTE = "[This part is encrypted for OpenAI.]";
const MAX_TOOL_NAME_LENGTH = 64;

function unsupported(what: string): Error {
  return httpError(400, `${what} is not supported in v${HEADRACE_VERSION}.`);
}

/** The name a tool has upstream. The same tool always gets the same name, also in later turns. */
function upstreamToolName(name: string, namespace?: string): string {
  const full = namespace ? `${namespace.replace(/_+$/, "")}__${name}` : name;
  const safe = full.replace(/[^\w-]/g, "_");
  if (safe === full && full.length <= MAX_TOOL_NAME_LENGTH) return full;
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  return `${safe.slice(0, MAX_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
}

function optionalString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw ? raw : undefined;
}

class ToolList {
  readonly names = new Map<string, ToolRef>();
  private readonly definitions = new Map<string, ToolDefinition>();

  add(raw: unknown, namespace?: string): void {
    if (!isObject(raw)) throw httpError(400, "Each tool must be an object.");
    if (raw.type === "namespace" && Array.isArray(raw.tools) && !namespace) {
      const group = nonEmptyString(raw.name, "tools[].name");
      for (const tool of raw.tools) this.add(tool, group);
      return;
    }
    if (typeof raw.type === "string" && HOSTED_TOOLS.has(raw.type)) return;
    if (raw.type === "tool_search" && raw.execution === "client") {
      this.define({ kind: "tool_search", name: "tool_search" }, raw, raw.parameters);
    } else if (raw.type === "function") {
      const name = nonEmptyString(raw.name, "tools[].name");
      this.define({ kind: "function", name, namespace }, raw, raw.parameters);
    } else if (raw.type === "custom") {
      const name = nonEmptyString(raw.name, "tools[].name");
      const grammar =
        isObject(raw.format) && typeof raw.format.definition === "string"
          ? `\n\nThe input must follow this ${String(raw.format.syntax)} grammar:\n${raw.format.definition}`
          : "";
      const description = `${optionalString(raw.description) ?? ""}${grammar}`;
      this.define(
        { kind: "custom", name, namespace },
        { description },
        {
          type: "object",
          properties: { input: { type: "string", description: "The whole input, as plain text." } },
          required: ["input"],
          additionalProperties: false,
        },
      );
    } else {
      throw unsupported(`Tool type '${String(raw.type)}'`);
    }
  }

  toArray(): ToolDefinition[] {
    return [...this.definitions.values()];
  }

  private define(ref: ToolRef, raw: JsonObject, parameters: unknown): void {
    const name = upstreamToolName(ref.name, ref.namespace);
    const known = this.names.get(name);
    if (
      known &&
      (known.kind !== ref.kind || known.name !== ref.name || known.namespace !== ref.namespace)
    ) {
      throw httpError(400, `Two tools have the same name '${name}'.`);
    }
    this.names.set(name, ref);
    this.definitions.set(name, {
      name,
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
      ...(isObject(parameters) ? { parameters } : {}),
      ...(typeof raw.strict === "boolean" ? { strict: raw.strict } : {}),
    });
  }
}

function parseParts(raw: unknown, where: string): ContentPart[] {
  if (typeof raw === "string") return [{ type: "text", text: raw }];
  if (!Array.isArray(raw)) {
    throw httpError(400, `The content of ${where} must be a string or an array of parts.`);
  }
  return raw.map((part): ContentPart => {
    const type = isObject(part) ? part.type : typeof part;
    if (isObject(part)) {
      if (type === "input_text" || type === "output_text" || type === "text") {
        if (typeof part.text === "string") return { type: "text", text: part.text };
      } else if (type === "refusal" && typeof part.refusal === "string") {
        return { type: "text", text: part.refusal };
      } else if (type === "input_image" && typeof part.image_url === "string") {
        // Chat Completions has no "original".
        return imagePart(part.image_url, part.detail === "original" ? "high" : part.detail);
      }
    }
    if (type === "encrypted_content") return { type: "text", text: ENCRYPTED_NOTE };
    throw unsupported(`Content part '${String(type)}' in ${where}`);
  });
}

function parseMessage(item: JsonObject): CompletionMessage {
  const content = messageContent(parseParts(item.content, "a message"));
  switch (item.role) {
    case "user":
      return { role: "user", ...content };
    case "assistant":
    case "system":
    case "developer":
      if (content.parts) throw unsupported(`An image in a message from '${item.role}'`);
      return { role: item.role === "assistant" ? "assistant" : "system", content: content.content };
    default:
      throw httpError(400, "A message needs the role user, assistant, system or developer.");
  }
}

function parseObject(text: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseCall(item: JsonObject): ToolCall {
  const id = nonEmptyString(item.call_id, "input[].call_id");
  if (item.type === "local_shell_call") {
    return { id, name: "local_shell", arguments: JSON.stringify(item.action ?? {}) };
  }
  if (item.type === "tool_search_call") {
    return { id, name: "tool_search", arguments: JSON.stringify(item.arguments ?? {}) };
  }
  const name = upstreamToolName(
    nonEmptyString(item.name, "input[].name"),
    optionalString(item.namespace),
  );
  if (item.type === "custom_tool_call") {
    return { id, name, arguments: JSON.stringify({ input: String(item.input ?? "") }) };
  }
  if (typeof item.arguments !== "string") {
    throw httpError(400, "Field 'input[].arguments' must be a string.");
  }
  // Many servers parse old arguments. Broken ones would fail every later turn of the conversation.
  const args = parseObject(item.arguments)
    ? item.arguments
    : JSON.stringify(item.arguments.trim() ? { input: item.arguments } : {});
  return { id, name, arguments: args };
}

/**
 * Chat Completions wants every result right after the turn that made the call, while here a
 * message can stand between them.
 */
function addToolResult(messages: CompletionMessage[], result: CompletionMessage): void {
  const caller = messages.findLastIndex((m) =>
    m.toolCalls?.some((call) => call.id === result.toolCallId),
  );
  if (caller < 0) {
    throw httpError(400, `No tool call found for the output '${result.toolCallId}'.`);
  }
  let index = caller + 1;
  while (messages[index]?.role === "tool") index += 1;
  messages.splice(index, 0, result);
}

/** Mail between Codex agents. */
function agentMessageText(item: JsonObject): string {
  const parts = Array.isArray(item.content) ? item.content : [];
  const text = parts
    .map((part) => (isObject(part) && typeof part.text === "string" ? part.text : ENCRYPTED_NOTE))
    .join("\n");
  return `Message from ${String(item.author)} to ${String(item.recipient)}:\n${text}`;
}

function addItem(messages: CompletionMessage[], tools: ToolList, item: unknown): void {
  if (!isObject(item)) throw httpError(400, "Each entry in 'input' must be an object.");
  const type = item.type ?? "message";
  switch (type) {
    case "message": {
      const message = parseMessage(item);
      // An answer that was only reasoning leaves an empty message behind, which some servers refuse.
      if (message.role !== "assistant" || message.content) messages.push(message);
      return;
    }
    case "agent_message":
      messages.push({ role: "user", content: agentMessageText(item) });
      return;
    case "compaction":
    case "compaction_summary":
    case "context_compaction":
      messages.push({
        role: "user",
        content:
          "[The conversation before this point was summarized in a form only OpenAI can read.]",
      });
      return;
    case "additional_tools":
      if (Array.isArray(item.tools)) for (const tool of item.tools) tools.add(tool);
      return;
    case "function_call":
    case "custom_tool_call":
    case "tool_search_call":
    case "local_shell_call": {
      // A replayed partial call never ran, so there is no tool result to pair with it.
      if (type !== "local_shell_call" && item.status === "incomplete") return;
      const call = parseCall(item);
      const last = messages.at(-1);
      if (last?.role === "assistant") last.toolCalls = [...(last.toolCalls ?? []), call];
      else messages.push({ role: "assistant", content: "", toolCalls: [call] });
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const content = messageContent(parseParts(item.output, "a tool output"));
      // Codex also hands over notes this way, with no call to answer.
      if (item.call_id === undefined) messages.push({ role: "user", ...content });
      else {
        const toolCallId = nonEmptyString(item.call_id, "input[].call_id");
        addToolResult(messages, { role: "tool", ...content, toolCallId });
      }
      return;
    }
    case "tool_search_output": {
      const found = Array.isArray(item.tools) ? item.tools : [];
      for (const tool of found) tools.add(tool);
      const names = found.map((tool) => (isObject(tool) ? String(tool.name) : "")).join(", ");
      addToolResult(messages, {
        role: "tool",
        content: names ? `Now available: ${names}` : "No tools found.",
        toolCallId: nonEmptyString(item.call_id, "input[].call_id"),
      });
      return;
    }
    default:
      if (typeof type === "string" && DROPPED_ITEMS.has(type)) return;
      throw unsupported(`Input item '${String(type)}'`);
  }
}

/** Codex sends its instructions as several messages, and some models accept only one at the start. */
function joinLeadingSystemMessages(messages: CompletionMessage[]): CompletionMessage[] {
  const end = messages.findIndex((m) => m.role !== "system");
  const leading = end < 0 ? messages : messages.slice(0, end);
  if (leading.length < 2) return messages;
  const content = leading.map((m) => m.content).join("\n\n");
  return [{ role: "system", content }, ...messages.slice(leading.length)];
}

function parseToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "auto" || raw === "none" || raw === "required") return raw;
  if (isObject(raw) && (raw.type === "function" || raw.type === "custom")) {
    const name = nonEmptyString(raw.name, "tool_choice.name");
    return { name: upstreamToolName(name, optionalString(raw.namespace)) };
  }
  throw httpError(400, "Field 'tool_choice' must be auto, none, required or a named tool.");
}

function parseTextFormat(raw: unknown): ResponseFormat | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw httpError(400, "Field 'text' must be an object.");
  const format = raw.format;
  if (format === undefined || format === null) return undefined;
  if (!isObject(format)) throw httpError(400, "Field 'text.format' must be an object.");
  if (format.type === "text") return undefined;
  if (format.type === "json_object") return { type: "json_object" };
  if (format.type === "json_schema") {
    nonEmptyString(format.name, "text.format.name");
    if (!isObject(format.schema)) {
      throw httpError(400, "Field 'text.format.schema' must be a JSON Schema object.");
    }
    const { type: _type, ...schema } = format;
    return { type: "json_schema", json_schema: schema };
  }
  throw httpError(400, "Field 'text.format' must be text, json_object or json_schema.");
}

export function parseResponsesBody(body: JsonObject): ParsedResponsesBody {
  for (const field of ["previous_response_id", "conversation", "prompt", "background"]) {
    // Headrace keeps no responses, so a client has to send the whole conversation.
    if (body[field]) throw unsupported(`Field '${field}'`);
  }
  if (body.tools !== undefined && body.tools !== null && !Array.isArray(body.tools)) {
    throw httpError(400, "Field 'tools' must be an array.");
  }
  const toolList = new ToolList();
  for (const tool of body.tools ?? []) toolList.add(tool);

  const input =
    typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input;
  if (!Array.isArray(input) || input.length === 0) {
    throw httpError(400, "Field 'input' must be a string or a non-empty array.");
  }
  const messages: CompletionMessage[] = [];
  const instructions = optionalString(body.instructions);
  if (instructions) messages.push({ role: "system", content: instructions });
  const inputStart = messages.length;
  for (const item of input) addItem(messages, toolList, item);
  if (messages.length === inputStart) {
    throw httpError(400, "Field 'input' must contain at least one supported message or tool item.");
  }

  const tools = toolList.toArray();
  const toolChoice = parseToolChoice(body.tool_choice);
  if (
    tools.length === 0 &&
    toolChoice !== undefined &&
    toolChoice !== "auto" &&
    toolChoice !== "none"
  ) {
    throw httpError(400, "Field 'tool_choice' requires at least one supported tool in 'tools'.");
  }
  const resolvedModel = resolveRequestedModelField(body.model);
  return {
    stream: parseStream(body.stream),
    looseOrder: true,
    messages: joinLeadingSystemMessages(moveToolImages(messages)),
    ...resolvedModel,
    temperature: parseTemperature(body.temperature, 2),
    maxTokens: parsePositiveInt(body.max_output_tokens, "max_output_tokens"),
    responseFormat: parseTextFormat(body.text),
    toolNames: toolList.names,
    cacheKey: optionalString(body.prompt_cache_key),
    ...(tools.length > 0
      ? {
          tools,
          toolChoice,
          ...(typeof body.parallel_tool_calls === "boolean"
            ? { parallelToolCalls: body.parallel_tool_calls }
            : {}),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

type ItemStatus = "in_progress" | "completed" | "incomplete";

function messageItem(id: string, text: string, status: ItemStatus): JsonObject {
  const content = status === "in_progress" ? [] : [textPart(text)];
  return { type: "message", id, status, role: "assistant", content };
}

function textPart(text: string): JsonObject {
  return { type: "output_text", text, annotations: [] };
}

/**
 * The text a custom tool gets, taken out of the function arguments the model wrote. Some models
 * write bare text, or name the property after the tool.
 */
function customInput(args: string, toolName: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return args;
  }
  if (typeof parsed === "string") return parsed;
  if (!isObject(parsed)) return args;
  const input = parsed.input ?? parsed.patch ?? parsed.code ?? parsed[toolName];
  return typeof input === "string" ? input : args;
}

function callItem(id: string, call: ToolCall, names: ToolNames, status: ItemStatus): JsonObject {
  const ref = names.get(call.name) ?? { kind: "function", name: call.name };
  const target = {
    call_id: call.id,
    name: ref.name,
    ...(ref.namespace ? { namespace: ref.namespace } : {}),
  };
  if (ref.kind === "custom") {
    const input = status === "in_progress" ? "" : customInput(call.arguments, ref.name);
    return { type: "custom_tool_call", id, status, ...target, input };
  }
  if (ref.kind === "tool_search") {
    return {
      type: "tool_search_call",
      id,
      status,
      call_id: call.id,
      execution: "client",
      arguments: parseObject(call.arguments) ?? {},
    };
  }
  const args = status === "completed" ? call.arguments.trim() || "{}" : call.arguments;
  return {
    type: "function_call",
    id,
    status,
    ...target,
    arguments: args,
    // Tells Codex that nothing in the arguments is encrypted. It passes them on to sub-agents.
    encrypted_function_args: [],
  };
}

function itemId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function callItemId(call: ToolCall, names: ToolNames): string {
  const kind = names.get(call.name)?.kind;
  return itemId(kind === "custom" ? "ctc" : kind === "tool_search" ? "tsc" : "fc");
}

function responseObject(
  base: { id: string; model: string; createdSec: number },
  status: "in_progress" | "completed" | "incomplete" | "failed",
  output: JsonObject[],
  extra: JsonObject = {},
): JsonObject {
  return {
    id: base.id,
    object: "response",
    created_at: base.createdSec,
    status,
    model: base.model,
    output,
    error: null,
    incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
    store: false,
    instructions: null,
    metadata: {},
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
    temperature: null,
    top_p: null,
    usage: null,
    ...extra,
  };
}

function usage(response: CompletionResponse): JsonObject {
  return {
    input_tokens: response.usage.promptTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: response.usage.completionTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: response.usage.totalTokens,
  };
}

function responseId(id: string): string {
  return `resp_${id.replace(/^chatcmpl[_-]/, "")}`;
}

/** A non-streaming answer. */
export function formatResponse(
  response: CompletionResponse,
  names: ToolNames,
  createdSec: number,
): JsonObject {
  const status = response.finishReason === "length" ? "incomplete" : "completed";
  const calls = response.toolCalls ?? [];
  const output = [
    ...(response.content || calls.length === 0
      ? [messageItem(itemId("msg"), response.content, status)]
      : []),
    ...calls.map((call) => callItem(callItemId(call, names), call, names, status)),
  ];
  const base = { id: responseId(response.id), model: response.model, createdSec };
  return responseObject(base, status, output, { usage: usage(response) });
}

/** Writes the events of a streaming answer. Pieces of parallel calls may arrive mixed. */
export class ResponsesStreamWriter {
  private base = { id: "", model: "", createdSec: 0 };
  private sequence = 0;
  private readonly output: JsonObject[] = [];
  private text: { id: string; index: number; value: string } | null = null;
  private readonly calls = new Map<number, { id: string; index: number; call: ToolCall }>();

  constructor(
    private readonly write: (event: string, data: JsonObject) => void,
    private readonly names: ToolNames,
  ) {}

  start(meta: { id: string; model: string }, createdSec: number): void {
    this.base = { id: responseId(meta.id), model: meta.model, createdSec };
    const response = responseObject(this.base, "in_progress", []);
    this.send("response.created", { response });
    this.send("response.in_progress", { response });
  }

  textDelta(delta: string): void {
    if (!this.text) {
      this.text = { id: itemId("msg"), index: this.output.length, value: "" };
      const item = messageItem(this.text.id, "", "in_progress");
      this.addItem(item);
      this.send("response.content_part.added", { ...this.textPosition(), part: textPart("") });
    }
    this.text.value += delta;
    this.send("response.output_text.delta", { ...this.textPosition(), delta, logprobs: [] });
  }

  toolCallDelta(delta: ToolCallDelta): void {
    this.closeText("completed");
    let entry = this.calls.get(delta.index);
    if (!entry) {
      const call = { id: delta.id ?? "", name: delta.name ?? "", arguments: "" };
      entry = { id: callItemId(call, this.names), index: this.output.length, call };
      this.calls.set(delta.index, entry);
      this.addItem(callItem(entry.id, call, this.names, "in_progress"));
    }
    if (!delta.arguments) return;
    entry.call.arguments += delta.arguments;
    // Other kinds turn the arguments into something else, which needs all of them.
    if (this.kindOf(entry.call) === "function") {
      this.send("response.function_call_arguments.delta", {
        item_id: entry.id,
        output_index: entry.index,
        delta: delta.arguments,
      });
    }
  }

  finish(response: CompletionResponse): void {
    const status = response.finishReason === "length" ? "incomplete" : "completed";
    if (this.output.length === 0) this.textDelta(response.content);
    this.closeText(status);
    for (const { id, index, call } of this.calls.values()) {
      const item = callItem(id, call, this.names, status);
      if (status === "incomplete") {
        // Clients can act on output_item.done before seeing response.incomplete.
        // Keep partial calls in the final output without signaling completion.
        this.output[index] = item;
        continue;
      }
      const position = { item_id: id, output_index: index };
      if (item.type === "function_call") {
        this.send("response.function_call_arguments.done", {
          ...position,
          name: item.name,
          arguments: item.arguments,
        });
      } else if (item.type === "custom_tool_call") {
        this.send("response.custom_tool_call_input.delta", {
          ...position,
          call_id: call.id,
          delta: item.input,
        });
        this.send("response.custom_tool_call_input.done", { ...position, input: item.input });
      }
      this.closeItem(index, item);
    }
    this.send(`response.${status}`, {
      response: responseObject(this.base, status, this.output, { usage: usage(response) }),
    });
  }

  /** A client tries again after a `server_error`, and not after the others. */
  fail(message: string, code: "server_error" | "invalid_prompt" | "context_length_exceeded"): void {
    const error = { code, message };
    this.send("response.failed", {
      response: responseObject(this.base, "failed", this.output, { error }),
    });
  }

  private kindOf(call: ToolCall): ToolRef["kind"] {
    return this.names.get(call.name)?.kind ?? "function";
  }

  private textPosition(): JsonObject {
    return { item_id: this.text?.id, output_index: this.text?.index, content_index: 0 };
  }

  private closeText(status: ItemStatus): void {
    if (!this.text) return;
    const { id, index, value } = this.text;
    this.send("response.output_text.done", { ...this.textPosition(), text: value, logprobs: [] });
    this.send("response.content_part.done", { ...this.textPosition(), part: textPart(value) });
    this.text = null;
    this.closeItem(index, messageItem(id, value, status));
  }

  private addItem(item: JsonObject): void {
    this.output.push(item);
    this.send("response.output_item.added", { output_index: this.output.length - 1, item });
  }

  private closeItem(index: number, item: JsonObject): void {
    this.output[index] = item;
    this.send("response.output_item.done", { output_index: index, item });
  }

  private send(type: string, data: JsonObject): void {
    this.write(type, { type, sequence_number: this.sequence, ...data });
    this.sequence += 1;
  }
}
