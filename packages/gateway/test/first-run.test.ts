import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AuthBroker, HeadraceStore, createDemoPool } from "@headrace/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningGateway, inferTaskClassFromMessages, startGateway } from "../src/index.js";

describe("first run and recovery", () => {
  let home: string;
  let gw: RunningGateway | undefined;
  let upstream: http.Server | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-first-run-"));
  });

  afterEach(async () => {
    await gw?.close();
    gw = undefined;
    upstream?.close();
    upstream = undefined;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const ask = (base: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });

  it("never answers with synthetic text unless the demo pool was asked for", async () => {
    gw = await startGateway({ port: 0, headraceHome: home });
    expect(gw.accounts).toEqual([]);
    const res = await ask(gw.url);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "headrace pool add",
    );
    await gw.close();

    gw = await startGateway({ port: 0, headraceHome: home, demoPool: true });
    expect(gw.accounts).toHaveLength(5);
  });

  it("serves an account added while it runs", async () => {
    gw = await startGateway({ port: 0, headraceHome: home });
    expect((await ask(gw.url)).status).toBe(503);

    const [first, second] = createDemoPool();
    if (!first || !second) throw new Error("missing demo accounts");
    const store = new HeadraceStore(home);
    store.savePool([{ ...first, minPacingMs: 0 }]);
    const res = await ask(gw.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-headrace-account")).toBe(first.id);

    // Loaded accounts keep their live state, and a broken file changes nothing.
    store.savePool([{ ...first, label: "renamed" }, second]);
    await fetch(`${gw.url}/api/pool/status`);
    expect(gw.accounts.map((a) => a.label)).toEqual([first.label, second.label]);
    fs.writeFileSync(store.poolPath, "[{");
    await fetch(`${gw.url}/api/pool/status`);
    expect(gw.accounts).toHaveLength(2);

    // An entry without the fields that routing needs is left out instead of failing every request.
    fs.writeFileSync(store.poolPath, JSON.stringify([null, { id: "typo", provider: "openai" }]));
    expect((await ask(gw.url)).status).toBe(200);
    expect(gw.accounts).toHaveLength(2);
  });

  it("runs one task at a time on an added entry that names no limit", async () => {
    const [first] = createDemoPool();
    if (!first) throw new Error("missing demo account");
    const store = new HeadraceStore(home);
    store.savePool([first]);
    gw = await startGateway({ port: 0, headraceHome: home });
    const { activeTasks, maxConcurrency, reliabilityScore, health, ...entry } = first;
    fs.writeFileSync(store.poolPath, JSON.stringify([first, { ...entry, id: "by-hand" }]));
    await ask(gw.url);
    expect(gw.accounts.find((a) => a.id === "by-hand")).toMatchObject({
      activeTasks: 0,
      maxConcurrency: 1,
      health: "healthy",
    });
  });

  it("answers a malformed path with a client error", async () => {
    gw = await startGateway({ port: 0, headraceHome: home });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: new URL(gw?.url ?? "").port, path: "//" }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on("error", reject);
    });
    expect(status).toBe(404);
  });

  it("loads the dashboard page without a token but guards everything else", async () => {
    gw = await startGateway({ port: 0, headraceHome: home, authToken: "secret-token" });
    const page = await fetch(`${gw.url}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("secret-token");
    expect((await fetch(`${gw.url}/api/pool/status`)).status).toBe(401);
    expect((await fetch(`${gw.url}/`, { method: "POST" })).status).toBe(401);
    expect(
      (await fetch(`${gw.url}/`, { headers: { origin: "http://attacker.example" } })).status,
    ).toBe(403);
    expect((await ask(gw.url, { authorization: "Bearer secret-token" })).status).toBe(503);
  });

  it("returns a repaired account to rotation without a restart", async () => {
    let accept = false;
    upstream = http.createServer((_req, res) => {
      res.writeHead(accept ? 200 : 401, { "content-type": "application/json" });
      res.end(
        accept
          ? '{"choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'
          : '{"error":{"message":"bad key"}}',
      );
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const base = createDemoPool().find((a) => a.id === "enterprise-zdr-1");
    if (!base) throw new Error("missing demo account");
    const account = {
      ...base,
      billingKind: "local_free" as const,
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
    };
    gw = await startGateway({ port: 0, headraceHome: home, accounts: [account] });

    expect((await ask(gw.url)).status).toBe(503);
    expect(gw.accounts[0]?.health).toBe("auth_expired");
    accept = true;
    expect((await ask(gw.url)).status).toBe(503);

    await gw.persistAuthStateNow();
    const store = new HeadraceStore(home);
    await new AuthBroker({ lockDir: store.locksDir }).resetAccountsInStore(
      store,
      [account.id],
      Date.now() + 1,
    );
    expect((await ask(gw.url)).status).toBe(200);
  });

  it("guesses the task class from whole words in the last user message", () => {
    const infer = (content: string) =>
      inferTaskClassFromMessages([
        { role: "system", content: "You review security diffs in a browser." },
        { role: "user", content },
      ]);
    expect(infer("Refactor the axios client")).toBe("backend_implementation");
    expect(infer("Add tests to our express framework")).toBe("backend_implementation");
    expect(infer("Fix the iOS build")).toBe("mobile_qa");
    expect(infer("Review this diff")).toBe("adversarial_code_review");
  });
});
