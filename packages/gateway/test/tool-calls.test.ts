import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

type Json = Record<string, unknown>;

const OPENAI_TOOLS = [
  { type: "function", function: { name: "read", parameters: { type: "object" } } },
];
const ANTHROPIC_TOOLS = [{ name: "read", input_schema: { type: "object" } }];
const HELLO = [{ role: "user", content: "hello" }];

function toolCall(index: number, args: string, id?: string) {
  return {
    index,
    ...(id ? { id, type: "function" } : {}),
    function: { ...(id ? { name: "read" } : {}), arguments: args },
  };
}

function chunk(delta: Json, finish: string | null = null): Json {
  return { id: "c", model: "m", choices: [{ delta, finish_reason: finish }] };
}

function readEvents(text: string): Json[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as Json);
}

describe("tool calls through the gateway", () => {
  let home: string;
  let upstream: http.Server;
  let gw: RunningGateway;
  let requests: Json[];
  let answer: () => { status?: number; json?: Json; chunks?: Json[] };

  beforeEach(async () => {
    requests = [];
    home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-tools-"));
    upstream = http.createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      requests.push(JSON.parse(body) as Json);
      const { status = 200, json, chunks } = answer();
      if (chunks) {
        res.writeHead(status, { "content-type": "text/event-stream" });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(json));
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    gw = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: [login(), apiAccount("api-1"), apiAccount("api-2")],
    });
  });

  afterEach(async () => {
    await gw.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function demoAccount(id: string): AccountRecord {
    const account = createDemoPool().find((a) => a.id === id);
    if (!account) throw new Error(`missing demo account ${id}`);
    return account;
  }

  /** A subscription that runs through its command line, which only exchanges text. */
  function login(): AccountRecord {
    return { ...demoAccount("codex-pro-2"), adapterKind: "codex_cli" };
  }

  function apiAccount(id: string): AccountRecord {
    return {
      ...demoAccount("enterprise-zdr-1"),
      id,
      label: id,
      billingKind: "local_free",
      models: ["gpt-5.3-codex"],
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
    };
  }

  const post = (route: string, body: Json, base = gw.url) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("passes tools to an account that can carry them and returns the call", async () => {
    answer = () => ({
      // Some servers finish a tool call with "stop".
      json: {
        choices: [
          {
            message: { content: null, tool_calls: [toolCall(0, "{}", "c1")] },
            finish_reason: "stop",
          },
        ],
      },
    });
    const res = await post("/v1/chat/completions", { tools: OPENAI_TOOLS, messages: HELLO });
    expect(res.headers.get("x-headrace-account")).toBe("api-1");
    const body = (await res.json()) as { choices: Json[] };
    expect(body.choices[0]).toMatchObject({
      finish_reason: "tool_calls",
      message: {
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
    });
    expect(requests[0]?.tools).toEqual(OPENAI_TOOLS);
  });

  it("translates an Anthropic tool conversation in both directions", async () => {
    answer = () => ({
      json: {
        choices: [{ message: { content: "", tool_calls: [toolCall(0, '{"p":1}', "c1")] } }],
      },
    });
    const res = await post("/v1/messages", {
      max_tokens: 64,
      tools: ANTHROPIC_TOOLS,
      tool_choice: { type: "any" },
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "gone", is_error: true },
            { type: "text", text: "try again" },
          ],
        },
      ],
    });
    expect(await res.json()).toMatchObject({
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "c1", name: "read", input: { p: 1 } }],
    });
    expect(requests[0]).toMatchObject({
      tool_choice: "required",
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: null, tool_calls: [{ id: "t1" }] },
        { role: "tool", tool_call_id: "t1", content: "Error: gone" },
        { role: "user", content: "try again" },
      ],
    });
  });

  it("keeps Anthropic blocks whole when parallel calls arrive interleaved", async () => {
    answer = () => ({
      chunks: [
        chunk({ content: "Looking" }),
        chunk({ tool_calls: [toolCall(0, '{"p":', "c1")] }),
        chunk({ tool_calls: [toolCall(1, '{"p":', "c2")] }),
        chunk({ tool_calls: [toolCall(0, "1}")] }),
        chunk({ tool_calls: [toolCall(1, "2}")] }),
        chunk({}, "tool_calls"),
      ],
    });
    const res = await post("/v1/messages", {
      max_tokens: 64,
      stream: true,
      tools: ANTHROPIC_TOOLS,
      messages: HELLO,
    });
    const blocks: string[] = [];
    let open = -1;
    for (const event of readEvents(await res.text())) {
      if (event.type === "content_block_start") {
        expect(open).toBe(-1);
        open = event.index as number;
        expect(open).toBe(blocks.length);
        blocks.push(`${(event.content_block as { id?: string }).id ?? "text"}:`);
      } else if (event.type === "content_block_delta") {
        expect(event.index).toBe(open);
        const delta = event.delta as { text?: string; partial_json?: string };
        blocks[open] += delta.text ?? delta.partial_json ?? "";
      } else if (event.type === "content_block_stop") {
        expect(event.index).toBe(open);
        open = -1;
      }
    }
    expect(blocks).toEqual(["text:Looking", 'c1:{"p":1}', 'c2:{"p":2}']);
  });

  it("separates parallel calls from servers that number them all 0", async () => {
    answer = () => ({
      chunks: [
        chunk({ tool_calls: [toolCall(0, "{}", "c1"), toolCall(0, "{}", "c2")] }),
        chunk({}, "stop"),
      ],
    });
    const res = await post("/v1/chat/completions", {
      stream: true,
      tools: OPENAI_TOOLS,
      messages: HELLO,
    });
    const events = readEvents(await res.text()) as Array<{
      choices: Array<{ delta: { tool_calls?: Json[] }; finish_reason: string | null }>;
    }>;
    const calls = events.flatMap((e) => e.choices[0]?.delta.tool_calls ?? []);
    expect(calls.map((c) => [c.index, c.id])).toEqual([
      [0, "c1"],
      [1, "c2"],
    ]);
    expect(events.at(-1)?.choices[0]?.finish_reason).toBe("tool_calls");
  });

  it.each([
    [
      "no ids",
      [
        { index: 0, function: { name: "read", arguments: '{"p":1}' } },
        { index: 0, function: { name: "list", arguments: '{"q":2}' } },
      ],
    ],
    [
      "arguments that follow in their own pieces",
      [
        toolCall(0, "", "c1"),
        toolCall(0, '{"p":1}'),
        { index: 0, id: "c2", function: { name: "list", arguments: "" } },
        toolCall(0, '{"q":'),
        toolCall(0, "2}"),
      ],
    ],
    [
      "a name on every piece and an empty last one",
      [
        { index: 0, function: { name: "read", arguments: '{"p":' } },
        { index: 0, function: { name: "read", arguments: "1}" } },
        { index: 0, function: { name: "read", arguments: "" } },
        { index: 0, function: { name: "list", arguments: '{"q":2}' } },
      ],
    ],
    [
      "the next index already in use",
      [
        { index: 0, function: { name: "read", arguments: '{"p":' } },
        toolCall(0, "1}"),
        { index: 0, function: { name: "list", arguments: '{"q":2}' } },
        { index: 1, function: { name: "last", arguments: "{}" } },
      ],
    ],
  ])("keeps calls numbered 0 apart with %s", async (name, pieces) => {
    answer = () => ({
      chunks: [...pieces.map((p) => chunk({ tool_calls: [p] })), chunk({}, "tool_calls")],
    });
    const res = await post("/v1/messages", {
      max_tokens: 64,
      stream: true,
      tools: ANTHROPIC_TOOLS,
      messages: HELLO,
    });
    const calls: string[] = [];
    for (const event of readEvents(await res.text())) {
      if (event.type === "content_block_start") {
        calls.push(`${(event.content_block as { name: string }).name} `);
      } else if (event.type === "content_block_delta") {
        calls[calls.length - 1] += (event.delta as { partial_json: string }).partial_json;
      }
    }
    expect(calls.slice(0, 2)).toEqual(['read {"p":1}', 'list {"q":2}']);
    expect(calls.slice(2)).toEqual(name.startsWith("the next") ? ["last {}"] : []);
  });

  it("joins one call from servers that send a new id with every piece", async () => {
    const piece = (id: string, args: string) => ({ index: 0, id, function: { arguments: args } });
    answer = () => ({
      chunks: [
        chunk({ tool_calls: [toolCall(0, "", "c1")] }),
        chunk({ tool_calls: [piece("c2", '{"p":')] }),
        chunk({ tool_calls: [piece("c3", "1}")] }),
        chunk({}, "tool_calls"),
      ],
    });
    const res = await post("/v1/messages", {
      max_tokens: 64,
      stream: true,
      tools: ANTHROPIC_TOOLS,
      messages: HELLO,
    });
    const deltas = readEvents(await res.text())
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.delta as { partial_json: string }).partial_json);
    expect(deltas.join("")).toBe('{"p":1}');
  });

  it("still sends the tools after failing over", async () => {
    answer = () =>
      requests.length === 1
        ? { status: 503, json: { error: { message: "down" } } }
        : { json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } };
    const res = await post("/v1/chat/completions", { tools: OPENAI_TOOLS, messages: HELLO });
    expect(res.headers.get("x-headrace-attempts")).toBe("2");
    expect(requests[1]?.tools).toEqual(OPENAI_TOOLS);
  });

  it("refuses tools when only text-only logins are connected", async () => {
    const only = await startGateway({ port: 0, headraceHome: home, accounts: [login()] });
    try {
      const res = await post(
        "/v1/chat/completions",
        { tools: OPENAI_TOOLS, messages: HELLO },
        only.url,
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
        "--adapter openai_compat",
      );
    } finally {
      await only.close();
    }
  });

  it("accepts the message shapes current OpenAI clients send", async () => {
    answer = () => ({ json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } });
    const res = await post("/v1/chat/completions", {
      max_completion_tokens: 9,
      tools: null,
      functions: null,
      parallel_tool_calls: null,
      messages: [
        { role: "developer", content: "Be brief." },
        { role: "user", content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(requests[0]).toMatchObject({ max_tokens: 9, messages: [{ role: "system" }, {}] });

    const image = await post("/v1/chat/completions", {
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }],
    });
    expect(image.status).toBe(400);
  });
});
