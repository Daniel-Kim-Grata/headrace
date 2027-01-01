import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { CompletionMessage } from "@headrace/adapters";
import { type AccountRecord, createDemoPool } from "@headrace/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asksAboutImage, moveToolImages } from "../src/completionProtocols.js";
import { type RunningGateway, startGateway } from "../src/index.js";

type Json = Record<string, unknown>;

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const PNG_PART = { type: "image_url", image_url: { url: PNG } };
const PNG_BLOCK = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
};

const IMAGE = { type: "image" as const, url: PNG };
const TOOL_SHOT = [
  { role: "user", content: "Look" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "shot", arguments: "{}" } }],
  },
  { role: "tool", tool_call_id: "c1", content: [PNG_PART] },
];

describe("images through the gateway", () => {
  let home: string;
  let upstream: http.Server;
  let gw: RunningGateway | undefined;
  let refusesImages: boolean;
  let failTextOnce: boolean;
  let requests: { model: string; messages: Json[] }[];
  let refusal: { status: number; message: string; model?: string } | undefined;

  beforeEach(async () => {
    requests = [];
    refusal = undefined;
    refusesImages = false;
    failTextOnce = false;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-images-"));
    upstream = http.createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      requests.push(request);
      const failsNow = failTextOnce && !body.includes("image_url");
      if (failsNow) failTextOnce = false;
      const active = failsNow
        ? { status: 500, message: "down" }
        : refusesImages && body.includes("image_url")
          ? { status: 400, message: "This model does not support image input" }
          : !refusal?.model || refusal.model === request.model
            ? refusal
            : undefined;
      res.writeHead(active?.status ?? 200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          active
            ? { error: { message: active.message } }
            : { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
        ),
      );
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    await gw?.close();
    gw = undefined;
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function account(id: string, models: string[], extra: Partial<AccountRecord> = {}) {
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    return {
      ...base,
      id,
      label: id,
      billingKind: "local_free" as const,
      models,
      minPacingMs: 0,
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
      ...extra,
    };
  }

  async function ask(
    accounts: AccountRecord[],
    route: string,
    messages: Json[],
    headers: Record<string, string> = {},
  ) {
    gw ??= await startGateway({ port: 0, headraceHome: home, accounts });
    const res = await fetch(`${gw.url}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ max_tokens: 64, messages }),
    });
    const body = (await res.json()) as { error?: { message: string } };
    return { status: res.status, account: res.headers.get("x-headrace-account"), body };
  }

  it("sends an image to a model that can read it, in its place in the message", async () => {
    const pool = [account("text", ["qwen3-coder-local"]), account("sees", ["qwen2.5vl:7b"])];
    const detailed = {
      type: "image_url",
      image_url: { url: "https://x.test/a.png", detail: "low" },
    };
    const content = [
      { type: "text", text: "Before" },
      PNG_PART,
      detailed,
      { type: "text", text: "After" },
    ];
    const res = await ask(pool, "/v1/chat/completions", [{ role: "user", content }]);
    expect(res).toMatchObject({ status: 200, account: "sees" });
    expect(requests[0]?.messages).toEqual([{ role: "user", content }]);
  });

  it("moves images out of Anthropic tool results, after all results of the turn", async () => {
    const res = await ask([account("sees", ["gpt-5.4"])], "/v1/messages", [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "t1", name: "read", input: {} },
          { type: "tool_use", id: "t2", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [PNG_BLOCK] },
          { type: "tool_result", tool_use_id: "t2", content: "text" },
          { type: "text", text: "What is it?" },
        ],
      },
      { role: "assistant", content: "A cat." },
      { role: "user", content: [PNG_BLOCK] },
    ]);
    expect(res.status).toBe(200);
    expect(requests[0]?.messages.slice(1)).toEqual([
      {
        role: "tool",
        tool_call_id: "t1",
        content: "[Images in the next user message: 1]",
      },
      { role: "tool", tool_call_id: "t2", content: "text" },
      {
        role: "user",
        content: [
          { type: "text", text: "Image from tool result t1:" },
          PNG_PART,
          { type: "text", text: "What is it?" },
        ],
      },
      { role: "assistant", content: "A cat." },
      { role: "user", content: [PNG_PART] },
    ]);
  });

  it("adds a user message when nothing follows an OpenAI tool result with an image", async () => {
    const call = { id: "c1", type: "function", function: { name: "shot", arguments: "{}" } };
    await ask([account("sees", ["gpt-5.4"])], "/v1/chat/completions", [
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "Done" }, PNG_PART] },
    ]);
    expect(requests[0]?.messages.slice(1)).toEqual([
      {
        role: "tool",
        tool_call_id: "c1",
        content: "Done\n[Images in the next user message: 1]",
      },
      { role: "user", content: [{ type: "text", text: "Image from tool result c1:" }, PNG_PART] },
    ]);
  });

  it("explains why no account can take the image, and obeys models.json", async () => {
    const pool = [
      account("text", ["my-model"]),
      account("login", ["gpt-5.4"], { adapterKind: "codex_cli" }),
    ];
    const messages = [{ role: "user", content: [PNG_PART] }];
    const refused = await ask(pool, "/v1/chat/completions", messages);
    expect(refused.status).toBe(400);
    expect(refused.body.error?.message).toContain("models.json");
    expect(requests).toHaveLength(0);

    const spec = {
      id: "my-model",
      displayName: "My model",
      provider: "local",
      family: "open_weights",
      contextWindow: 128000,
      capabilities: ["tool_use", "structured_output", "vision"],
      paygBlendedCostPer1M: 0,
    };
    fs.writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ models: { "my-model": spec } }),
    );
    expect(await ask(pool, "/v1/chat/completions", messages)).toMatchObject({
      status: 200,
      account: "text",
    });
  });

  it.each([
    [500, "image input is not supported - hint: if this is unexpected, provide the mmproj"],
    [404, "No endpoints found that support image input for this model"],
  ])("keeps the account in rotation when it answers an image with %i", async (status, message) => {
    const pool = [account("sees", ["llava:7b"])];
    refusal = { status, message };
    const res = await ask(pool, "/v1/chat/completions", [{ role: "user", content: [PNG_PART] }]);
    expect(res).toMatchObject({ status: 400, body: { error: { message } } });
    refusal = undefined;
    const text = await ask(pool, "/v1/chat/completions", [{ role: "user", content: "hi" }]);
    expect(text.status).toBe(200);
  });

  it.each([
    ["on the same account", [["qwen2.5vl:7b", "llava:13b"]]],
    ["on another account", [["qwen2.5vl:7b"], ["llava:13b"]]],
  ])("tries another model %s when one refuses the image", async (_where, models) => {
    const pool = models.map((list, i) => account(`a${i}`, list));
    const messages = [{ role: "user", content: [PNG_PART] }];
    const statuses: number[] = [];
    for (const [model, message] of [
      [
        "qwen2.5vl:7b",
        "This model does not support image input. For more information, see the docs.",
      ],
      ["llava:13b", "The model does not accept images"],
    ] as const) {
      refusal = { status: 400, message, model };
      statuses.push((await ask(pool, "/v1/chat/completions", messages)).status);
    }
    expect(statuses).toEqual([200, 200]);
    // Whichever model goes first, at least one of the two requests met a refusal.
    expect(requests.length).toBeGreaterThan(2);
    expect(gw?.accounts.flatMap((a) => a.unsupportedModels ?? [])).toEqual([]);
  });

  it("goes on without an old image that the model turns out not to read", async () => {
    const pool = [account("a", ["gpt-5.4"])];
    const old = { role: "user", content: [PNG_PART] };
    const messages = [old, { role: "user", content: "Never mind, go on" }];
    refusesImages = true;
    expect((await ask(pool, "/v1/chat/completions", messages)).status).toBe(200);
    expect(requests.map((r) => JSON.stringify(r).includes("base64"))).toEqual([true, false]);
  });

  it("keeps an image from a tool while a model that may read it is only busy", async () => {
    refusal = { status: 400, message: "This model does not support image input", model: "gpt-5.4" };
    const busy = account("b", ["llava:7b"], { activeTasks: 1, maxConcurrency: 1 });
    const res = await ask([account("a", ["gpt-5.4"]), busy], "/v1/chat/completions", TOOL_SHOT);
    expect(res.status).toBe(503);
    expect(requests).toHaveLength(1);
  });

  it("still tries the next account after leaving out an image that two refused", async () => {
    refusesImages = true;
    const pool = [account("a", ["gpt-5.4"]), account("b", ["llava:7b"])];
    gw = await startGateway({ port: 0, headraceHome: home, accounts: pool });
    failTextOnce = true;
    expect((await ask(pool, "/v1/chat/completions", TOOL_SHOT)).status).toBe(200);
    expect(requests).toHaveLength(4);
  });

  it("tells a tool's images from the user's own", () => {
    const theirs = { role: "user" as const, content: "", parts: [IMAGE] };
    const shot = { role: "tool" as const, content: "", toolCallId: "c", parts: [IMAGE] };
    const call = { role: "assistant" as const, content: "" };
    const text = { role: "user" as const, content: "Go on" };
    const asks = (...messages: CompletionMessage[]) => asksAboutImage(moveToolImages(messages));
    expect(asks(theirs, call, shot)).toBe(true);
    expect(asks(call, shot, theirs)).toBe(true);
    expect(asks(theirs, call, shot, text)).toBe(false);
    expect(asks(theirs, text)).toBe(false);
    expect(asks(text, call, shot)).toBe(false);
  });

  it("does not send an image that no model would take to every account", async () => {
    refusal = { status: 400, message: "You uploaded an unsupported image. Check its format." };
    const pool = [account("a", ["qwen2.5vl:7b"]), account("b", ["llava:7b"])];
    const res = await ask(pool, "/v1/chat/completions", [{ role: "user", content: [PNG_PART] }]);
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(1);
  });

  it("says so at once when the required model cannot read images", async () => {
    gw = await startGateway({
      port: 0,
      headraceHome: home,
      accounts: [account("text", ["my-model"]), account("sees", ["llava:7b"])],
    });
    const res = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-headrace-require-model": "true" },
      body: JSON.stringify({
        model: "my-model",
        messages: [{ role: "user", content: [PNG_PART] }],
      }),
    });
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it.each([
    [
      "/v1/chat/completions",
      "user",
      { type: "image_url", image_url: { url: "file:///etc/hosts" } },
    ],
    [
      "/v1/chat/completions",
      "user",
      { type: "image_url", image_url: { url: "http://10.0.0.1/a" } },
    ],
    ["/v1/chat/completions", "system", PNG_PART],
    ["/v1/messages", "user", { type: "image", source: { type: "file", file_id: "f1" } }],
    ["/v1/messages", "assistant", PNG_BLOCK],
  ])("refuses what it cannot pass on: %s %s %j", async (route, role, part) => {
    const res = await ask([account("sees", ["gpt-5.4"])], route, [{ role, content: [part] }]);
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("drops old/tool images and rejects new images when only a non-ZDR/lower-trust account has vision", async () => {
    const pool = [
      account("public-vision", ["gpt-5.4"], {
        allowedTrustTiers: ["public", "private"],
        zeroDataRetention: false,
      }),
      account("zdr-text", ["qwen3-coder-local"], {
        allowedTrustTiers: ["regulated", "private"],
        zeroDataRetention: true,
      }),
    ];

    const regToolShot = await ask(pool, "/v1/chat/completions", TOOL_SHOT, {
      "x-headrace-trust-tier": "regulated",
    });
    expect(regToolShot).toMatchObject({ status: 200, account: "zdr-text" });
    expect(JSON.stringify(requests[0]?.messages)).toContain("No connected model can read images");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("image_url");

    const zdrOldImage = await ask(
      pool,
      "/v1/chat/completions",
      [
        { role: "user", content: [PNG_PART] },
        { role: "user", content: "Carry on with text only" },
      ],
      { "x-headrace-zero-retention": "true" },
    );
    expect(zdrOldImage).toMatchObject({ status: 200, account: "zdr-text" });

    const regNewImage = await ask(
      pool,
      "/v1/chat/completions",
      [{ role: "user", content: [PNG_PART] }],
      { "x-headrace-trust-tier": "regulated" },
    );
    expect(regNewImage.status).toBe(400);
    expect(requests).toHaveLength(2);
  });

  it("ignores account.unsupportedModels when checking vision capability", async () => {
    const pool = [
      account("mixed", ["gpt-5.4", "qwen3-coder-local"], {
        unsupportedModels: ["gpt-5.4"],
      }),
    ];

    const toolShot = await ask(pool, "/v1/chat/completions", TOOL_SHOT);
    expect(toolShot).toMatchObject({ status: 200, account: "mixed" });
    expect(JSON.stringify(requests[0]?.messages)).toContain("No connected model can read images");
    expect(requests[0]?.model).toBe("qwen3-coder-local");

    const newImage = await ask(pool, "/v1/chat/completions", [
      { role: "user", content: [PNG_PART] },
    ]);
    expect(newImage.status).toBe(400);
    expect(requests).toHaveLength(1);
  });

  it("allows dated and 1m Claude model aliases with images under x-headrace-require-model", async () => {
    const pool = [account("claude-dated", ["claude-opus-4-6-20260205"])];
    gw ??= await startGateway({ port: 0, headraceHome: home, accounts: pool });

    const datedRes = await fetch(`${gw.url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-headrace-require-model": "true",
      },
      body: JSON.stringify({
        model: "claude-opus-4-6-20260205",
        max_tokens: 64,
        messages: [{ role: "user", content: [PNG_BLOCK] }],
      }),
    });
    expect(datedRes.status).toBe(200);
    expect(datedRes.headers.get("x-headrace-account")).toBe("claude-dated");
    expect(requests[0]?.model).toBe("claude-opus-4-6-20260205");
  });
});
