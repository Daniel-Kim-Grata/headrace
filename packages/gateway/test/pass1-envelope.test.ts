import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdapterRegistry, MockProviderAdapter } from "@headrace/adapters";
import { createDemoPool } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-07T23:00:00.000Z");

describe("OpenAI-compatible error envelopes", () => {
  let gw: RunningGateway | null = null;
  let tmpHome = "";

  afterEach(async () => {
    if (gw) {
      await gw.close();
      gw = null;
    }
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      tmpHome = "";
    }
  });

  it("returns { error: { message, type } } on /v1 routes and keeps the string form elsewhere", async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-envelope-"));
    gw = await startGateway({
      port: 0,
      headraceHome: tmpHome,
      accounts: createDemoPool(NOW),
      adapters: new AdapterRegistry([new MockProviderAdapter()]),
      nowMs: () => NOW,
    });

    const badJson = await fetch(`${gw.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(badJson.status).toBe(400);
    const badBody = (await badJson.json()) as { error: { message: string; type: string } };
    expect(typeof badBody.error.message).toBe("string");
    expect(badBody.error.type).toBe("invalid_request_error");

    const missing = await fetch(`${gw.url}/v1/does-not-exist`);
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as { error: { type: string } };
    expect(missingBody.error.type).toBe("not_found_error");

    const anthropicSub = await fetch(`${gw.url}/v1/messages/count_tokens`);
    expect(anthropicSub.status).toBe(404);
    const anthropicBody = (await anthropicSub.json()) as { type: string; error: { type: string } };
    expect(anthropicBody.type).toBe("error");
    expect(anthropicBody.error.type).toBe("not_found_error");

    const dashboardMissing = await fetch(`${gw.url}/api/does-not-exist`);
    expect(dashboardMissing.status).toBe(404);
    const dashBody = (await dashboardMissing.json()) as { error: unknown };
    expect(typeof dashBody.error).toBe("string");
  });
});
