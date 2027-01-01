import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

type Json = Record<string, unknown>;

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const user = (text: string) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});

/** The kinds of tools a Codex request declares. */
const TOOLS = [
  {
    type: "function",
    name: "shell",
    description: "Run",
    strict: false,
    parameters: { type: "object" },
  },
  {
    type: "custom",
    name: "apply_patch",
    description: "Edit files",
    format: { type: "grammar", syntax: "lark", definition: "start: patch" },
  },
  {
    type: "namespace",
    name: "mcp__docs__",
    description: "Docs",
    tools: [{ type: "function", name: "find", description: "Find", strict: false, parameters: {} }],
  },
  { type: "tool_search", execution: "client", description: "Find tools", parameters: {} },
  { type: "web_search", external_web_access: false },
];

function call(index: number, name?: string, args = "", id?: string) {
  return { index, ...(id ? { id, type: "function" } : {}), function: { name, arguments: args } };
}

function chunk(delta: Json, finish: string | null = null): Json {
  return { id: "chatcmpl_1", model: "m", choices: [{ delta, finish_reason: finish }] };
}

describe("OpenAI Responses API", () => {
  let home: string;
  let upstream: http.Server;
  let gw: RunningGateway;
  let requests: { messages: Json[]; tools?: { function: Json }[]; [key: string]: unknown }[];
  let answer: { status?: number; json?: Json; chunks?: Json[]; cut?: boolean };

  beforeEach(async () => {
    requests = [];
    answer = { json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } };
    home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-"));
    upstream = http.createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      requests.push(JSON.parse(body));
      const { status = 200, json, chunks, cut } = answer;
      res.writeHead(status, {
        "content-type": chunks ? "text/event-stream" : "application/json",
      });
      if (!chunks) return res.end(JSON.stringify(json));
      for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
      if (cut) setTimeout(() => res.destroy(), 50);
      else res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    gw = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: ["api-1", "api-2"].map((id) => ({
        ...base,
        id,
        label: id,
        billingKind: "local_free" as const,
        models: ["gpt-5.4"],
        minPacingMs: 0,
        baseUrl,
      })),
    });
  });

  afterEach(async () => {
    await gw.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  });

  const post = (body: Json, headers: Record<string, string> = {}) =>
    fetch(`${gw.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "gpt-5.4", store: false, ...body }),
    });

  async function stream(body: Json): Promise<Json[]> {
    const res = await post({ stream: true, ...body });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await res.text())
      .split("\n\n")
      .filter(Boolean)
      .map((block) => {
        const [event, data] = block.split("\n");
        const parsed = JSON.parse(data?.slice(6) ?? "") as Json;
        expect(event).toBe(`event: ${parsed.type}`);
        return parsed;
      });
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, i) => i));
    return events;
  }

  it("answers a plain request", async () => {
    const res = await post({ instructions: "Be brief.", input: "hi", max_output_tokens: 9 });
    expect(await res.json()).toMatchObject({
      object: "response",
      status: "completed",
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      ],
    });
    expect(requests[0]).toMatchObject({
      max_tokens: 9,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hi" },
      ],
    });
  });

  it("streams text as Responses events", async () => {
    answer = { chunks: [chunk({ content: "Hel" }), chunk({ content: "lo" }), chunk({}, "stop")] };
    const events = await stream({ input: [user("hi")] });
    expect(events.map((e) => e.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    const response = events.at(-1)?.response as Json;
    expect(response.output).toEqual([events.at(-2)?.item]);
    expect(response.output).toMatchObject([{ status: "completed", content: [{ text: "Hello" }] }]);
    expect(response.usage).toMatchObject({
      input_tokens: expect.any(Number),
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    });
    expect((events[0]?.response as Json).id).toBe(response.id);
  });

  it("turns every kind of client tool into a function and its call back again", async () => {
    answer = {
      chunks: [
        chunk({ content: "Working." }),
        chunk({ tool_calls: [call(0, "shell", "", "c1")] }),
        chunk({ tool_calls: [call(1, "apply_patch", '{"input":"*** Begin', "c2")] }),
        chunk({ tool_calls: [call(0, undefined, '{"cmd":"ls"}')] }),
        chunk({ tool_calls: [call(1, undefined, ' Patch\\n"}')] }),
        chunk({ tool_calls: [call(2, "mcp__docs__find", "", "c3")] }),
        chunk({ tool_calls: [call(3, "tool_search", '{"query":"q"}', "c4")] }),
        chunk({}, "tool_calls"),
      ],
    };
    const events = await stream({ input: [user("go")], tools: TOOLS, parallel_tool_calls: true });
    expect(requests[0]?.tools?.map((t) => t.function.name)).toEqual([
      "shell",
      "apply_patch",
      "mcp__docs__find",
      "tool_search",
    ]);
    expect(requests[0]?.tools?.[1]?.function).toMatchObject({
      description: expect.stringContaining("start: patch"),
      parameters: { required: ["input"] },
    });

    const done = events.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
    expect(done).toMatchObject([
      { type: "message", content: [{ text: "Working." }] },
      { type: "function_call", call_id: "c1", name: "shell", arguments: '{"cmd":"ls"}' },
      {
        type: "custom_tool_call",
        call_id: "c2",
        name: "apply_patch",
        input: "*** Begin Patch\n",
      },
      {
        type: "function_call",
        call_id: "c3",
        name: "find",
        namespace: "mcp__docs__",
        arguments: "{}",
      },
      { type: "tool_search_call", call_id: "c4", execution: "client", arguments: { query: "q" } },
    ]);
    expect((events.at(-1)?.response as Json).output).toEqual(done);
    const added = events.filter((e) => e.type === "response.output_item.added");
    expect(added.map((e) => (e.item as Json).id)).toEqual(done.map((item) => (item as Json).id));
  });

  it("rebuilds the conversation from the items a client sends back", async () => {
    const image = [
      { type: "input_text", text: "Shot" },
      { type: "input_image", image_url: PNG },
    ];
    await post({
      tools: TOOLS,
      input: [
        { type: "message", role: "system", content: [{ type: "input_text", text: "Base" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Rules" }] },
        user("go"),
        { type: "reasoning", summary: [], encrypted_content: "x" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "On it" }] },
        { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
        { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: 'say "hi"' },
        { type: "function_call_output", call_id: "c1", output: image },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Note" }] },
        { type: "custom_tool_call_output", call_id: "c2", output: "Done" },
        {
          type: "function_call",
          call_id: "c3",
          name: "find",
          namespace: "mcp__docs__",
          arguments: "{}",
        },
        { type: "function_call_output", call_id: "c3", output: "none" },
        { type: "tool_search_call", call_id: "c4", execution: "client", arguments: { query: "q" } },
        {
          type: "tool_search_output",
          call_id: "c4",
          status: "completed",
          execution: "client",
          tools: [{ type: "function", name: "late", description: "", parameters: {} }],
        },
      ],
    });
    const names = (m: Json) => (m.tool_calls as { function: Json }[]).map((c) => c.function.name);
    const messages = requests[0]?.messages ?? [];
    expect(messages.map((m) => [m.role, m.tool_call_id ?? m.content])).toEqual([
      ["system", "Base\n\nRules"],
      ["user", "go"],
      ["assistant", "On it"],
      ["tool", "c1"],
      ["tool", "c2"],
      [
        "user",
        [
          { type: "text", text: "Image from tool result c1:" },
          { type: "image_url", image_url: { url: PNG } },
          { type: "text", text: "Note" },
        ],
      ],
      ["assistant", null],
      ["tool", "c3"],
      ["assistant", null],
      ["tool", "c4"],
    ]);
    expect(names(messages[2] as Json)).toEqual(["shell", "apply_patch"]);
    expect(JSON.stringify(messages[2])).toContain(
      JSON.stringify(JSON.stringify({ input: 'say "hi"' })),
    );
    expect(names(messages[6] as Json)).toEqual(["mcp__docs__find"]);
    expect(requests[0]?.tools?.at(-1)?.function.name).toBe("late");
  });

  it("keeps a conversation usable after broken, empty or unreadable items", async () => {
    const calls = ["{'cmd': 1}", '{"cmd":', ""].map((args, i) => [
      { type: "function_call", call_id: `c${i}`, name: "shell", arguments: args },
      { type: "function_call_output", call_id: `c${i}`, output: "bad arguments" },
    ]);
    const local = { type: "exec", command: ["ls"] };
    const res = await post({
      input: [
        { type: "compaction", encrypted_content: "x" },
        user("go"),
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] },
        ...calls.flat(),
        { type: "local_shell_call", call_id: "s1", status: "completed", action: local },
        { type: "function_call_output", call_id: "s1", output: "a.txt" },
        {
          type: "agent_message",
          author: "/root/a",
          recipient: "/root",
          content: [
            { type: "input_text", text: "Found it" },
            { type: "encrypted_content", encrypted_content: "x" },
          ],
        },
        { type: "function_call_output", output: "A note without a call" },
      ],
    });
    expect(res.status).toBe(200);
    const messages = requests[0]?.messages ?? [];
    expect(messages.map((m) => m.role).join(" ")).toBe(
      "user assistant tool assistant tool assistant tool assistant tool user",
    );
    expect(messages[0]?.content).toMatch(/summarized[\s\S]*go$/);
    expect(messages.at(-1)?.content).toMatch(
      /\/root\/a to \/root:\nFound it\n[\s\S]*without a call$/,
    );
    const sent = messages
      .flatMap((m) => (m.tool_calls as { function: { arguments: string } }[]) ?? [])
      .map((c) => JSON.parse(c.function.arguments));
    expect(sent).toEqual([{ input: "{'cmd': 1}" }, { input: '{"cmd":' }, {}, local]);
  });

  it.each([
    ['{"input":"p"}', "p"],
    ['{"patch":"p"}', "p"],
    ['"p"', "p"],
    ["*** Begin", "*** Begin"],
    ['{"name":"p"}', '{"name":"p"}'],
  ])("reads the text for a custom tool from %s", async (args, input) => {
    const message = { tool_calls: [call(0, "apply_patch", args, "c1")] };
    answer = { json: { choices: [{ message }] } };
    const res = (await (await post({ input: "go", tools: TOOLS })).json()) as { output: Json[] };
    expect(res.output).toMatchObject([{ type: "custom_tool_call", input }]);
  });

  it("goes on without images that tools made when no model can read them", async () => {
    for (const account of gw.accounts) account.models = ["qwen3-coder-local"];
    const shot = [
      user("look"),
      { type: "function_call", call_id: "c1", name: "view", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "c1",
        output: [{ type: "input_image", image_url: PNG, detail: "original" }],
      },
    ];
    expect((await post({ input: shot })).status).toBe(200);
    expect(JSON.stringify(requests[0]?.messages)).toContain("No connected model can read images");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("base64");

    const own = { role: "user", content: [{ type: "input_image", image_url: PNG }] };
    expect((await post({ input: [own] })).status).toBe(400);
    const later = [own, user("Then go on")];
    expect((await post({ input: later })).status).toBe(200);
  });

  it("still names the cause when a client tries again", async () => {
    answer = { status: 401, json: { error: { message: "bad key" } } };
    const texts = [await post({ input: "hi" }), await post({ input: "hi" })].map((r) => r.text());
    for (const text of await Promise.all(texts)) expect(text).toContain("bad key");
  });

  it("gives long and unusual tool names a valid name that stays the same", async () => {
    const tool = { type: "function", name: `find.${"x".repeat(80)}`, parameters: {} };
    const tools = [{ type: "namespace", name: "docs", tools: [tool] }];
    await post({ input: "a", tools });
    const name = String(requests[0]?.tools?.[0]?.function.name);
    expect(name).toMatch(/^[\w-]{1,64}$/);
    answer = { json: { choices: [{ message: { tool_calls: [call(0, name, "{}", "c1")] } }] } };
    const res = (await (await post({ input: "b", tools })).json()) as { output: Json[] };
    expect(res.output).toMatchObject([
      { type: "function_call", name: tool.name, namespace: "docs", call_id: "c1" },
    ]);
  });

  it.each(["length", "tool_calls"])(
    "keeps streamed and ordinary tool calls consistent on %s",
    async (finish) => {
      const cut = finish === "length";
      const status = cut ? "incomplete" : "completed";
      const args = cut ? '{"cmd":"l' : '{"cmd":"ls"}';
      const patch = cut ? '{"input":"part' : '{"input":"patch"}';
      const tool_calls = [
        call(0, "shell", args, "c1"),
        call(1, "apply_patch", patch, "c2"),
        call(2, "mcp__docs__find", "", "c3"),
        call(3, "tool_search", '{"query":"q"}', "c4"),
      ];
      const expected = {
        status,
        output: [
          { type: "function_call", status, call_id: "c1", arguments: args },
          { type: "custom_tool_call", status, call_id: "c2", input: cut ? patch : "patch" },
          { type: "function_call", status, call_id: "c3", arguments: cut ? "" : "{}" },
          { type: "tool_search_call", status, call_id: "c4", arguments: { query: "q" } },
        ],
      };
      answer = { chunks: [chunk({ tool_calls }), chunk({}, finish)] };
      const events = await stream({ input: "go", tools: TOOLS });
      const done = events.filter((event) => String(event.type).endsWith(".done"));
      expect(done.map((event) => event.type)).toEqual(
        cut
          ? []
          : [
              "response.function_call_arguments.done",
              "response.output_item.done",
              "response.custom_tool_call_input.done",
              "response.output_item.done",
              "response.function_call_arguments.done",
              "response.output_item.done",
              "response.output_item.done",
            ],
      );
      expect(events.at(-1)).toMatchObject({ type: `response.${status}`, response: expected });

      answer = { json: { choices: [{ message: { tool_calls }, finish_reason: finish }] } };
      expect(await (await post({ input: "go", tools: TOOLS })).json()).toMatchObject(expected);
    },
  );

  it("continues after a truncated stream without asking for unexecuted tool results", async () => {
    answer = {
      chunks: [
        chunk({ content: "Trying." }),
        chunk({
          tool_calls: [
            call(0, "shell", '{"cmd":', "c1"),
            call(1, "apply_patch", '{"input":"part', "c2"),
            call(2, "tool_search", '{"query":"docs"}', "c3"),
          ],
        }),
        chunk({}, "length"),
      ],
    };
    const events = await stream({ input: "go", tools: TOOLS });
    const { output } = events.at(-1)?.response as { output: Json[] };
    expect(output).toHaveLength(4);
    answer = { json: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } };
    const res = await post({
      tools: TOOLS,
      input: [
        user("go"),
        {
          type: "function_call",
          call_id: "ok",
          status: "completed",
          name: "shell",
          arguments: "{}",
        },
        { type: "function_call_output", call_id: "ok", output: "done" },
        ...output,
        user("continue"),
      ],
    });
    expect(res.status).toBe(200);
    const messages = requests[1]?.messages ?? [];
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "go"],
      ["assistant", null],
      ["tool", "done"],
      ["assistant", "Trying."],
      ["user", "continue"],
    ]);
    expect(messages.flatMap((m) => m.tool_calls ?? [])).toMatchObject([{ id: "ok" }]);
    expect(messages[2]?.tool_call_id).toBe("ok");
  });

  it("reports an answer that was cut short, and a stream that broke", async () => {
    answer = { chunks: [chunk({ content: "Hel" }), chunk({}, "length")] };
    const short = await stream({ input: "hi" });
    expect(short.at(-1)).toMatchObject({
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    });

    answer = { chunks: [chunk({ content: "Hel" })], cut: true };
    const broken = await stream({ input: "hi" });
    expect(broken.at(-1)).toMatchObject({
      type: "response.failed",
      response: { status: "failed", error: { code: "server_error" } },
    });
  });

  it("marks a prompt that is too long with the code Codex looks for", async () => {
    answer = { status: 400, json: { error: { message: "maximum context length is 8192" } } };
    const res = await post({ input: "hi", stream: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "context_length_exceeded" } });
  });

  it("keeps one conversation on one account", async () => {
    const accounts = new Set<string | null>();
    for (let i = 0; i < 4; i += 1) {
      const res = await post({ input: "hi", prompt_cache_key: "thread-1" });
      accounts.add(res.headers.get("x-headrace-account"));
    }
    expect(accounts.size).toBe(1);
  });

  it.each([
    ["a stored response", { input: "hi", previous_response_id: "resp_1" }],
    ["an empty input", { input: [] }],
    [
      "a result for a truncated call",
      {
        input: [
          {
            type: "function_call",
            call_id: "c",
            status: "incomplete",
            name: "shell",
            arguments: "",
          },
          { type: "function_call_output", call_id: "c", output: "unexpected" },
        ],
      },
    ],
    ["a hosted tool that acts", { input: "hi", tools: [{ type: "code_interpreter" }] }],
    [
      "an output without its call",
      { input: [{ type: "function_call_output", call_id: "c", output: "" }] },
    ],
    ["a file", { input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] }],
    [
      "a plain http image url",
      {
        input: [
          { role: "user", content: [{ type: "input_image", image_url: "http://10.0.0.1/a" }] },
        ],
      },
    ],
    [
      "a file:// image url",
      {
        input: [
          { role: "user", content: [{ type: "input_image", image_url: "file:///etc/hosts" }] },
        ],
      },
    ],
    ["only dropped reasoning items", { input: [{ type: "reasoning", summary: [] }] }],
    [
      "instructions with only dropped reasoning items",
      { instructions: "Be brief.", input: [{ type: "reasoning", summary: [] }] },
    ],
    [
      "only an empty assistant message",
      {
        input: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] },
        ],
      },
    ],
    [
      "only additional_tools",
      {
        input: [
          {
            type: "additional_tools",
            tools: [{ type: "function", name: "shell", parameters: {} }],
          },
        ],
      },
    ],
    [
      "only an incomplete tool call",
      {
        input: [
          {
            type: "function_call",
            call_id: "c",
            status: "incomplete",
            name: "shell",
            arguments: "",
          },
        ],
      },
    ],
    [
      "instructions with only an incomplete tool call",
      {
        instructions: "Be brief.",
        input: [
          {
            type: "function_call",
            call_id: "c",
            status: "incomplete",
            name: "shell",
            arguments: "",
          },
        ],
      },
    ],
    [
      "a function tool colliding with client tool_search",
      {
        input: "hi",
        tools: [
          { type: "tool_search", execution: "client", parameters: {} },
          { type: "function", name: "tool_search", parameters: {} },
        ],
      },
    ],
    [
      "a custom tool colliding with a function tool of the same name",
      {
        input: "hi",
        tools: [
          { type: "custom", name: "edit" },
          { type: "function", name: "edit", parameters: {} },
        ],
      },
    ],
    [
      "allowed_tools tool_choice",
      {
        input: "hi",
        tools: TOOLS,
        tool_choice: { type: "allowed_tools", mode: "auto", tools: [] },
      },
    ],
    [
      "hosted tool_choice when only hosted tools are sent",
      {
        input: "find latest CVE",
        tools: [{ type: "web_search" }],
        tool_choice: { type: "web_search" },
      },
    ],
    [
      "required tool_choice when only hosted tools are sent",
      {
        input: "find latest CVE",
        tools: [{ type: "web_search" }],
        tool_choice: "required",
      },
    ],
    [
      "named function tool_choice when tools are empty",
      {
        input: "run shell",
        tools: [],
        tool_choice: { type: "function", name: "shell" },
      },
    ],
    [
      "named custom tool_choice when only hosted tools are sent",
      {
        input: "edit file",
        tools: [{ type: "image_generation" }],
        tool_choice: { type: "custom", name: "apply_patch" },
      },
    ],
    [
      "allowed_tools tool_choice when tools are omitted",
      {
        input: "hi",
        tool_choice: { type: "allowed_tools", mode: "required", tools: [] },
      },
    ],
    ["an invalid text.format", { input: "hi", text: { format: { type: "xml" } } }],
    ["a non-object text field", { input: "hi", text: "json_object" }],
    ["a non-object text.format", { input: "hi", text: { format: "json_object" } }],
    [
      "a json_schema format missing name",
      { input: "hi", text: { format: { type: "json_schema", schema: { type: "object" } } } },
    ],
    [
      "a json_schema format missing schema",
      { input: "hi", text: { format: { type: "json_schema", name: "plan" } } },
    ],
    [
      "a Chat Completions-nested json_schema format",
      {
        input: "hi",
        text: {
          format: {
            type: "json_schema",
            json_schema: { name: "plan", schema: { type: "object" } },
          },
        },
      },
    ],
    ["an unknown headrace virtual model alias", { input: "hi", model: "headrace/not_a_preset" }],
  ])("refuses %s", async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBeTruthy();
    expect(requests).toHaveLength(0);
  });

  it("supports virtual model aliases and rejects x-headrace-require-model on virtual aliases", async () => {
    const autoRes = await post({ model: "auto", input: "hi" });
    expect(autoRes.status).toBe(200);
    expect(requests[0]?.model).toBe("gpt-5.4");

    const aliasRes = await post({ model: "headrace/drain_first", input: "hi" });
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.headers.get("x-headrace-preset")).toBe("drain_first");
    expect(requests[1]?.model).toBe("gpt-5.4");

    const rejected = await post(
      { model: "headrace/drain_first", input: "hi" },
      { "x-headrace-require-model": "true" },
    );
    expect(rejected.status).toBe(400);
    expect(requests).toHaveLength(2);
  });

  it("translates text.format structured outputs and named tool_choice", async () => {
    const jsonObjRes = await post({
      input: "return json",
      text: { format: { type: "json_object" } },
    });
    expect(jsonObjRes.status).toBe(200);
    expect(requests[0]?.response_format).toEqual({ type: "json_object" });

    const schemaRes = await post({
      input: "return schema",
      text: {
        format: {
          type: "json_schema",
          name: "plan",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
      },
      tools: TOOLS,
      tool_choice: { type: "function", name: "find", namespace: "mcp__docs__" },
    });
    expect(schemaRes.status).toBe(200);
    expect(requests[1]?.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "plan",
        strict: true,
        schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      },
    });
    expect(requests[1]?.tool_choice).toEqual({
      type: "function",
      function: { name: "mcp__docs__find" },
    });

    const customChoiceRes = await post({
      input: "patch",
      tools: TOOLS,
      tool_choice: { type: "custom", name: "apply_patch" },
    });
    expect(customChoiceRes.status).toBe(200);
    expect(requests[2]?.tool_choice).toEqual({
      type: "function",
      function: { name: "apply_patch" },
    });

    const verbosityOnlyRes = await post({
      input: "plain text",
      text: { verbosity: "medium" },
    });
    expect(verbosityOnlyRes.status).toBe(200);
    expect(requests[3]?.response_format).toBeUndefined();
  });

  it("enforces auth, trust-tier/ZDR routing, and scrubs + scopes 503 diagnostics", async () => {
    const authHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-auth-"));
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const authGw = await startGateway({
      port: 0,
      headraceHome: authHome,
      authToken: "secret-gw-token-1234",
      accounts: [
        {
          ...base,
          id: "pub-api",
          label: "public-api (owner@example.com)",
          billingKind: "local_free" as const,
          models: ["gpt-5.4"],
          allowedTrustTiers: ["public"],
          zeroDataRetention: false,
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "reg-zdr",
          label: "regulated-vault-only",
          billingKind: "local_free" as const,
          models: ["gpt-5.4"],
          allowedTrustTiers: ["regulated"],
          zeroDataRetention: true,
          minPacingMs: 0,
          baseUrl,
        },
      ],
    });
    try {
      const unauth = await fetch(`${authGw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
      });
      expect(unauth.status).toBe(401);
      expect(requests).toHaveLength(0);

      const zdrRes = await fetch(`${authGw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-gw-token-1234",
          "x-headrace-trust-tier": "regulated",
          "x-headrace-zero-retention": "true",
        },
        body: JSON.stringify({ model: "gpt-5.4", input: "regulated prompt" }),
      });
      expect(zdrRes.status).toBe(200);
      expect(zdrRes.headers.get("x-headrace-account")).toBe("reg-zdr");

      // Mark the regulated account unhealthy with sensitive text, then exhaust the public account.
      const regAccount = authGw.accounts.find((a) => a.id === "reg-zdr");
      if (!regAccount) throw new Error("missing reg-zdr");
      regAccount.health = "auth_expired";
      regAccount.lastHealthMessage = "regulated-only incident for sec@corp.example";

      const leakedKey = `sk-proj-${"a1b2c3d4".repeat(4)}`;
      answer = {
        status: 401,
        json: {
          error: {
            message: `Invalid key ${leakedKey} from /Users/alice/.headrace/vault/key for ops@example.com`,
          },
        },
      };
      const reqInit = {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-gw-token-1234",
          "x-headrace-trust-tier": "public",
        },
        body: JSON.stringify({ model: "gpt-5.4", input: "public prompt", tools: TOOLS }),
      };
      for (const exhausted of [
        await fetch(`${authGw.url}/v1/responses`, reqInit),
        await fetch(`${authGw.url}/v1/responses`, reqInit),
      ]) {
        expect(exhausted.status).toBe(503);
        const errText = await exhausted.text();
        expect(errText).toContain("public-api");
        expect(errText).toContain("~/.headrace/vault/key");
        expect(errText).not.toContain("/Users/alice");
        expect(errText).not.toContain("owner@example.com");
        expect(errText).not.toContain(leakedKey);
        expect(errText).not.toContain("ops@example.com");
        expect(errText).not.toContain("regulated-vault-only");
        expect(errText).not.toContain("regulated-only incident");
      }
    } finally {
      await authGw.close();
      fs.rmSync(authHome, { recursive: true, force: true });
    }
  });

  it("allows auto and none tool_choice with empty or hosted-only tools without forwarding tool_choice", async () => {
    const cases: Json[] = [
      { input: "hi", tools: [{ type: "web_search" }], tool_choice: "auto" },
      { input: "hi", tools: [], tool_choice: "none" },
      { input: "hi", tool_choice: "auto" },
    ];
    for (const body of cases) {
      const res = await post(body);
      expect(res.status).toBe(200);
    }
    expect(requests).toHaveLength(3);
    for (const reqBody of requests) {
      expect(reqBody.tools).toBeUndefined();
      expect(reqBody.tool_choice).toBeUndefined();
    }
  });

  it("streams text and tool calls over POST /v1/responses via an anthropic_compat account", async () => {
    const anthRequests: Json[] = [];
    const anthUpstream = http.createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      anthRequests.push(JSON.parse(raw) as Json);
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const sseEvents: Array<[string, Json]> = [
        [
          "message_start",
          {
            type: "message_start",
            message: {
              id: "msg_anth_1",
              type: "message",
              role: "assistant",
              model: "claude-opus-4-6",
              content: [],
              usage: { input_tokens: 18, output_tokens: 0 },
            },
          },
        ],
        [
          "content_block_start",
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Checking now." },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        [
          "content_block_start",
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_1", name: "shell", input: {} },
          },
        ],
        [
          "content_block_delta",
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: '{"cmd":"pwd"}' },
          },
        ],
        ["content_block_stop", { type: "content_block_stop", index: 1 }],
        [
          "message_delta",
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 12 },
          },
        ],
        ["message_stop", { type: "message_stop" }],
      ];
      for (const [ev, data] of sseEvents) {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
    });
    await new Promise<void>((resolve) => anthUpstream.listen(0, "127.0.0.1", resolve));
    const anthHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-anth-"));
    const base = createDemoPool().find((a) => a.provider === "anthropic");
    if (!base) throw new Error("missing demo anthropic account");
    const anthGw = await startGateway({
      port: 0,
      headraceHome: anthHome,
      accounts: [
        {
          ...base,
          id: "anth-compat-1",
          label: "anth-compat-1",
          provider: "anthropic",
          adapterKind: "anthropic_compat",
          billingKind: "local_free",
          models: ["claude-opus-4-6"],
          minPacingMs: 0,
          baseUrl: `http://127.0.0.1:${(anthUpstream.address() as AddressInfo).port}`,
        },
      ],
    });
    try {
      const res = await fetch(`${anthGw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-4-6",
          stream: true,
          input: [user("Check directory")],
          tools: TOOLS,
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-headrace-account")).toBe("anth-compat-1");
      const events = (await res.text())
        .split("\n\n")
        .filter(Boolean)
        .map((block) => {
          const [, data] = block.split("\n");
          return JSON.parse(data?.slice(6) ?? "") as Json;
        });
      const done = events.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
      expect(done).toMatchObject([
        { type: "message", content: [{ text: "Checking now." }] },
        { type: "function_call", call_id: "toolu_1", name: "shell", arguments: '{"cmd":"pwd"}' },
      ]);
      expect(events.at(-1)).toMatchObject({
        type: "response.completed",
        response: { status: "completed", model: "claude-opus-4-6" },
      });
      expect(anthRequests).toHaveLength(1);
      expect(anthRequests[0]?.stream).toBe(true);
    } finally {
      await anthGw.close();
      anthUpstream.closeAllConnections();
      await new Promise<void>((resolve) => anthUpstream.close(() => resolve()));
      fs.rmSync(anthHome, { recursive: true, force: true });
    }
  });

  it("never drops text.format on anthropic_compat: routes away in mixed pools and returns 400 when anthropic_compat is alone", async () => {
    const anthRequests: Json[] = [];
    const anthUpstream = http.createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      anthRequests.push(JSON.parse(raw) as Json);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_anth_plain",
          type: "message",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "plain text ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 4 },
        }),
      );
    });
    await new Promise<void>((resolve) => anthUpstream.listen(0, "127.0.0.1", resolve));

    const mixedHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-fmt-mixed-"));
    const soloHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-fmt-solo-"));
    const demo = createDemoPool();
    const anthBase = demo.find((a) => a.provider === "anthropic");
    const oaiBase = demo.find((a) => a.id === "enterprise-zdr-1");
    if (!anthBase || !oaiBase) throw new Error("missing demo accounts");

    const anthAccount: AccountRecord = {
      ...anthBase,
      id: "anth-compat-fmt",
      label: "anth-compat-fmt",
      provider: "anthropic",
      adapterKind: "anthropic_compat",
      billingKind: "local_free",
      models: ["claude-opus-4-6"],
      minPacingMs: 0,
      baseUrl: `http://127.0.0.1:${(anthUpstream.address() as AddressInfo).port}`,
    };
    const oaiAccount: AccountRecord = {
      ...oaiBase,
      id: "oai-compat-fmt",
      label: "oai-compat-fmt",
      adapterKind: "openai_compat",
      billingKind: "local_free",
      models: ["gpt-5.4"],
      minPacingMs: 0,
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
    };

    const schemaFormat = {
      type: "json_schema",
      name: "plan",
      strict: true,
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
    };

    const mixedGw = await startGateway({
      port: 0,
      headraceHome: mixedHome,
      accounts: [anthAccount, oaiAccount],
    });
    const soloGw = await startGateway({
      port: 0,
      headraceHome: soloHome,
      accounts: [anthAccount],
    });
    try {
      // Mixed pool: even when requesting claude-opus-4-6 or auto, structured output must route to openai_compat.
      for (const [model, format] of [
        ["claude-opus-4-6", schemaFormat],
        ["headrace/quality_first", { type: "json_object" }],
      ] as const) {
        const res = await fetch(`${mixedGw.url}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input: "return json", text: { format } }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-headrace-account")).toBe("oai-compat-fmt");
      }
      expect(anthRequests).toHaveLength(0);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.response_format).toEqual({
        type: "json_schema",
        json_schema: {
          name: "plan",
          strict: true,
          schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        },
      });
      expect(requests[1]?.response_format).toEqual({ type: "json_object" });

      // Solo anthropic_compat pool: json_schema and json_object fail fast with 400 (Responses and Chat Completions).
      for (const [route, payload] of [
        [
          "/v1/responses",
          { model: "claude-opus-4-6", input: "return json", text: { format: schemaFormat } },
        ],
        [
          "/v1/responses",
          {
            model: "claude-opus-4-6",
            input: "return json",
            text: { format: { type: "json_object" } },
          },
        ],
        [
          "/v1/chat/completions",
          {
            model: "claude-opus-4-6",
            messages: [{ role: "user", content: "return json" }],
            response_format: { type: "json_object" },
          },
        ],
      ] as const) {
        const rejected = await fetch(`${soloGw.url}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        expect(rejected.status).toBe(400);
        const err = (await rejected.json()) as { error?: { message?: string } };
        expect(err.error?.message).toContain("--adapter openai_compat");
      }
      expect(anthRequests).toHaveLength(0);

      // Plain text format (`type: "text"`) does not require structured output and still routes to anthropic_compat.
      const plain = await fetch(`${soloGw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-opus-4-6",
          input: "hello",
          text: { format: { type: "text" } },
        }),
      });
      expect(plain.status).toBe(200);
      expect(plain.headers.get("x-headrace-account")).toBe("anth-compat-fmt");
      expect(anthRequests).toHaveLength(1);

      // Mixed pool with an older image + text.format where only anthropic_compat has vision and
      // openai_compat is text-only: hasCapableModel() must not count anthropic_compat, so the
      // older image is dropped and response_format routes cleanly to openai_compat.
      const textOnlyOai: AccountRecord = {
        ...oaiAccount,
        id: "oai-text-only-fmt",
        label: "oai-text-only-fmt",
        models: ["qwen3-coder-local"],
      };
      const visionMixedHome = fs.mkdtempSync(
        path.join(os.tmpdir(), "headrace-responses-fmt-vision-"),
      );
      const visionMixedGw = await startGateway({
        port: 0,
        headraceHome: visionMixedHome,
        accounts: [anthAccount, textOnlyOai],
      });
      try {
        const res = await fetch(`${visionMixedGw.url}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "auto",
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_image", image_url: PNG }],
              },
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "Noted." }],
              },
              user("Summarize as json"),
            ],
            text: { format: { type: "json_object" } },
          }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("x-headrace-account")).toBe("oai-text-only-fmt");
        expect(requests[2]?.response_format).toEqual({ type: "json_object" });
        expect(anthRequests).toHaveLength(1);
      } finally {
        await visionMixedGw.close();
        fs.rmSync(visionMixedHome, { recursive: true, force: true });
      }
    } finally {
      await mixedGw.close();
      await soloGw.close();
      anthUpstream.closeAllConnections();
      await new Promise<void>((resolve) => anthUpstream.close(() => resolve()));
      fs.rmSync(mixedHome, { recursive: true, force: true });
      fs.rmSync(soloHome, { recursive: true, force: true });
    }
  });

  it("honors x-headrace-profile provider/family exclusions for vision fallback, new images, and 503 diagnostics", async () => {
    const profileHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-profile-"));
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const profileGw = await startGateway({
      port: 0,
      headraceHome: profileHome,
      adminToken: "profile-admin-token",
      accounts: [
        {
          ...base,
          id: "openai-vision",
          label: "openai-vision",
          provider: "openai",
          billingKind: "local_free",
          models: ["gpt-5.4"],
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "local-text",
          label: "local-text",
          provider: "local",
          billingKind: "local_free",
          models: ["qwen3-coder-local"],
          minPacingMs: 0,
          baseUrl,
        },
      ],
    });
    try {
      const saveNoOpenAi = await fetch(`${profileGw.url}/api/profiles/local-only`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "profile-admin-token",
        },
        body: JSON.stringify({
          preset: "balanced",
          description: "Exclude OpenAI provider",
          excludedProviders: ["openai"],
        }),
      });
      expect(saveNoOpenAi.status).toBe(200);

      const saveNoOpenAiFamily = await fetch(`${profileGw.url}/api/profiles/no-openai-family`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "profile-admin-token",
        },
        body: JSON.stringify({
          preset: "balanced",
          description: "Exclude OpenAI model family",
          excludedFamilies: ["openai"],
        }),
      });
      expect(saveNoOpenAiFamily.status).toBe(200);

      const oldImageInput = [
        { type: "message", role: "user", content: [{ type: "input_image", image_url: PNG }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Noted." }] },
        user("Continue without vision"),
      ];

      // Excluded provider has the only vision model: older image drops cleanly to local-text.
      const providerFallback = await fetch(`${profileGw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-headrace-profile": "local-only" },
        body: JSON.stringify({ model: "auto", input: oldImageInput }),
      });
      expect(providerFallback.status).toBe(200);
      expect(providerFallback.headers.get("x-headrace-account")).toBe("local-text");
      expect(providerFallback.headers.get("x-headrace-profile")).toBe("local-only");
      expect(JSON.stringify(requests[0]?.messages)).toContain("No connected model can read images");

      // Excluded family has the only vision model: older image drops cleanly to local-text.
      const familyFallback = await fetch(`${profileGw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-headrace-profile": "no-openai-family" },
        body: JSON.stringify({ model: "auto", input: oldImageInput }),
      });
      expect(familyFallback.status).toBe(200);
      expect(familyFallback.headers.get("x-headrace-account")).toBe("local-text");

      // New user image fails fast with 400 when only excluded provider/family supports vision.
      for (const profileId of ["local-only", "no-openai-family"]) {
        const rejected = await fetch(`${profileGw.url}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-headrace-profile": profileId },
          body: JSON.stringify({
            model: "auto",
            input: [
              { type: "message", role: "user", content: [{ type: "input_image", image_url: PNG }] },
            ],
          }),
        });
        expect(rejected.status).toBe(400);
      }
      expect(requests).toHaveLength(2);

      // 503 exhaustion diagnostics must not leak health messages from profile-excluded providers or families.
      const excludedAccount = profileGw.accounts.find((a) => a.id === "openai-vision");
      if (!excludedAccount) throw new Error("missing openai-vision");
      excludedAccount.health = "auth_expired";
      excludedAccount.lastHealthMessage = "excluded-openai-only-secret-incident";
      answer = { status: 500, json: { error: { message: "local daemon error" } } };
      for (const profileId of ["local-only", "no-openai-family"]) {
        const exhausted = await fetch(`${profileGw.url}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-headrace-profile": profileId },
          body: JSON.stringify({ model: "auto", input: "hi" }),
        });
        expect(exhausted.status).toBe(503);
        const errText = await exhausted.text();
        expect(errText).toContain("local-text");
        expect(errText).not.toContain("openai-vision");
        expect(errText).not.toContain("excluded-openai-only-secret-incident");
      }
    } finally {
      await profileGw.close();
      fs.rmSync(profileHome, { recursive: true, force: true });
    }
  });

  it("scopes 503 exhaustion diagnostics to accounts with an eligible matching model", async () => {
    const scopeHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-responses-503-scope-"));
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const scopeGw = await startGateway({
      port: 0,
      headraceHome: scopeHome,
      adminToken: "scope-admin-token",
      accounts: [
        // Placed ahead of eligible-unhealthy so any leak also tests problems.slice(0, 3) displacement.
        {
          ...base,
          id: "openrouter-openai-only",
          label: "openrouter-openai-only",
          provider: "openrouter",
          billingKind: "local_free",
          models: ["openai/gpt-5.4"],
          health: "auth_expired",
          lastHealthMessage: "excluded-family-openrouter-secret",
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "unsupported-all",
          label: "unsupported-all",
          provider: "local",
          billingKind: "local_free",
          models: ["qwen2.5vl:7b"],
          unsupportedModels: ["qwen2.5vl:7b"],
          health: "auth_expired",
          lastHealthMessage: "unsupported-models-secret",
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "text-only-unhealthy",
          label: "text-only-unhealthy",
          provider: "local",
          billingKind: "local_free",
          models: ["qwen3-coder-local"],
          health: "auth_expired",
          lastHealthMessage: "no-vision-capability-secret",
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "other-vision-model",
          label: "other-vision-model",
          provider: "local",
          billingKind: "local_free",
          models: ["llava:13b"],
          health: "auth_expired",
          lastHealthMessage: "wrong-required-model-secret",
          minPacingMs: 0,
          baseUrl,
        },
        {
          ...base,
          id: "eligible-vision",
          label: "eligible-vision",
          provider: "local",
          billingKind: "local_free",
          models: ["qwen2.5vl:7b"],
          health: "auth_expired",
          lastHealthMessage: "eligible-vision-expired-diag",
          minPacingMs: 0,
          baseUrl,
        },
      ],
    });
    try {
      const saveProfile = await fetch(`${scopeGw.url}/api/profiles/no-openai-family`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-headrace-admin-token": "scope-admin-token",
        },
        body: JSON.stringify({
          preset: "balanced",
          description: "Exclude OpenAI model family only",
          excludedFamilies: ["openai"],
        }),
      });
      expect(saveProfile.status).toBe(200);

      const visionInput = [
        { type: "message", role: "user", content: [{ type: "input_image", image_url: PNG }] },
      ];

      // Strict model + vision + excludedFamilies: only eligible-vision matches.
      const strictVision = await fetch(`${scopeGw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-profile": "no-openai-family",
          "x-headrace-require-model": "true",
        },
        body: JSON.stringify({ model: "qwen2.5vl:7b", input: visionInput }),
      });
      expect(strictVision.status).toBe(503);
      const strictText = await strictVision.text();
      expect(strictText).toContain("eligible-vision");
      expect(strictText).toContain("eligible-vision-expired-diag");
      expect(strictText).not.toContain("openrouter-openai-only");
      expect(strictText).not.toContain("excluded-family-openrouter-secret");
      expect(strictText).not.toContain("unsupported-all");
      expect(strictText).not.toContain("unsupported-models-secret");
      expect(strictText).not.toContain("text-only-unhealthy");
      expect(strictText).not.toContain("no-vision-capability-secret");
      expect(strictText).not.toContain("other-vision-model");
      expect(strictText).not.toContain("wrong-required-model-secret");

      // Vision without requireModel: both vision-capable local accounts qualify; others stay excluded.
      const anyVision = await fetch(`${scopeGw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-profile": "no-openai-family",
        },
        body: JSON.stringify({ model: "auto", input: visionInput }),
      });
      expect(anyVision.status).toBe(503);
      const anyVisionText = await anyVision.text();
      expect(anyVisionText).toContain("other-vision-model");
      expect(anyVisionText).toContain("eligible-vision");
      expect(anyVisionText).not.toContain("openrouter-openai-only");
      expect(anyVisionText).not.toContain("excluded-family-openrouter-secret");
      expect(anyVisionText).not.toContain("unsupported-all");
      expect(anyVisionText).not.toContain("unsupported-models-secret");
      expect(anyVisionText).not.toContain("text-only-unhealthy");
      expect(anyVisionText).not.toContain("no-vision-capability-secret");

      // Plain text under no-openai-family: text-only-unhealthy qualifies, excluded family & unsupported stay out.
      const plainText = await fetch(`${scopeGw.url}/v1/responses`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-headrace-profile": "no-openai-family",
        },
        body: JSON.stringify({ model: "auto", input: "hello" }),
      });
      expect(plainText.status).toBe(503);
      const plainErr = await plainText.text();
      expect(plainErr).toContain("text-only-unhealthy");
      expect(plainErr).toContain("other-vision-model");
      expect(plainErr).toContain("eligible-vision");
      expect(plainErr).not.toContain("openrouter-openai-only");
      expect(plainErr).not.toContain("excluded-family-openrouter-secret");
      expect(plainErr).not.toContain("unsupported-all");
      expect(plainErr).not.toContain("unsupported-models-secret");
    } finally {
      await scopeGw.close();
      fs.rmSync(scopeHome, { recursive: true, force: true });
    }
  });
});
