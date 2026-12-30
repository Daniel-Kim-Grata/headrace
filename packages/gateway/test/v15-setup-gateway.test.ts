import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SafeHarnessAuditReport } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, createSetupService, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T19:00:00.000Z");
const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
}

afterEach(async () => {
  while (openGateways.length > 0) {
    const gw = openGateways.pop();
    if (gw) await gw.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Headrace v1.5.0 Pillar 3 Gateway — GET /api/setup/status", () => {
  it("enforces Bearer auth, returns zero-PII safe audit projection, and returns 405 + Allow: GET on non-GET", async () => {
    const headraceHome = makeTempDir("headrace-v15-setup-hr-");
    const setupHomeDir = makeTempDir("headrace-v15-setup-userhome-");
    const authToken = "s".repeat(48);

    const SEEDED_ENV_SECRET = "hr_live_gw_env_secret_999999888888";
    const SEEDED_ARG_SECRET = "tok_live_gw_arg_secret_777777666666";
    const SEEDED_CODEX_SECRET = "Bearer sk-proj-gwcodexsecret1234567890abcdef";
    const SEEDED_EMAIL = "private-user@corp.example";

    // Antigravity modern path: clean
    writeFileMkdir(
      path.join(setupHomeDir, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: path.join(setupHomeDir, ".local", "bin", "headrace"),
            args: ["mcp", "--allow-live-swarms"],
          },
        },
      }),
    );

    // Claude primary: secret leak via env + email in arg
    writeFileMkdir(
      path.join(setupHomeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            type: "stdio",
            command: path.join(setupHomeDir, ".local", "bin", "headrace"),
            args: ["mcp", "--auth-token", SEEDED_ARG_SECRET, SEEDED_EMAIL],
            env: { HEADRACE_GATEWAY_TOKEN: SEEDED_ENV_SECRET },
          },
        },
      }),
    );

    // Codex: secret leak via [mcp_servers.headrace.http_headers]
    writeFileMkdir(
      path.join(setupHomeDir, ".codex", "config.toml"),
      [
        "[mcp_servers.headrace]",
        `command = "${path.join(setupHomeDir, ".local", "bin", "headrace")}"`,
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.http_headers]",
        `Authorization = "${SEEDED_CODEX_SECRET}"`,
        "",
      ].join("\n"),
    );

    // Cursor: missing headrace entry
    writeFileMkdir(
      path.join(setupHomeDir, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { other: { command: "other", args: [] } } }),
    );

    // Gemini CLI: corrupt JSON -> invalid_config
    writeFileMkdir(path.join(setupHomeDir, ".gemini", "settings.json"), "{ invalid");

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir,
      authToken,
      accounts: [],
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. Unauthenticated request -> 401
    const unauth = await fetch(`${gw.url}/api/setup/status`);
    expect(unauth.status).toBe(401);

    // 2. Authenticated GET -> 200 safe projection with hardened headers
    const bearerHeaders = { authorization: `Bearer ${authToken}` };
    const res = await fetch(`${gw.url}/api/setup/status`, { headers: bearerHeaders });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const rawBody = await res.text();
    const body = JSON.parse(rawBody) as SafeHarnessAuditReport;

    expect(body.schemaVersion).toBe(1);
    expect(body.auditedAt).toBe(new Date(NOW).toISOString());
    expect(body.summary).toEqual({
      configured_clean: 1,
      configured_with_secret_leak: 2,
      missing: 1,
      uninstalled: 0,
      invalid_config: 1,
    });

    const byDisplay = new Map(body.entries.map((e) => [e.displayPath, e]));
    expect(byDisplay.get("~/.gemini/config/mcp_config.json")?.status).toBe("configured_clean");
    expect(byDisplay.get("~/.gemini/config/mcp_config.json")?.binaryConfigured).toBe(true);
    expect(byDisplay.get("~/.claude.json")?.status).toBe("configured_with_secret_leak");
    expect(byDisplay.get("~/.codex/config.toml")?.status).toBe("configured_with_secret_leak");
    expect(byDisplay.get("~/.cursor/mcp.json")?.status).toBe("missing");
    expect(byDisplay.get("~/.cursor/mcp.json")?.binaryConfigured).toBe(false);
    expect(byDisplay.get("~/.gemini/settings.json")?.status).toBe("invalid_config");

    // Verify ZERO absolutePath or command keys exist on any entry
    for (const entry of body.entries) {
      expect("absolutePath" in entry).toBe(false);
      expect("command" in entry).toBe(false);
    }

    // Verify ZERO host paths, OS username, temp dir, emails, or seeded secrets leak over HTTP!
    const osUser = os.userInfo().username;
    expect(rawBody).not.toContain(setupHomeDir);
    expect(rawBody).not.toContain(os.homedir());
    expect(rawBody).not.toContain(os.tmpdir());
    if (osUser && osUser.length >= 3) {
      expect(rawBody).not.toContain(`/Users/${osUser}`);
      expect(rawBody).not.toContain(`/home/${osUser}`);
    }
    expect(rawBody).not.toContain(SEEDED_ENV_SECRET);
    expect(rawBody).not.toContain(SEEDED_ARG_SECRET);
    expect(rawBody).not.toContain(SEEDED_CODEX_SECRET);
    expect(rawBody).not.toContain(SEEDED_EMAIL);

    // 3. Non-GET methods -> 405 with Allow: GET (strictly read-only!)
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const mRes = await fetch(`${gw.url}/api/setup/status`, {
        method,
        headers: { ...bearerHeaders, "content-type": "application/json" },
        ...(method === "POST" || method === "PUT" || method === "PATCH"
          ? { body: JSON.stringify({ apply: true }) }
          : {}),
      });
      expect(mRes.status).toBe(405);
      expect(mRes.headers.get("allow")).toBe("GET");
    }

    // Verify read-only: cursor config was NOT modified
    const cursorAfter = JSON.parse(
      fs.readFileSync(path.join(setupHomeDir, ".cursor", "mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(cursorAfter.mcpServers.headrace).toBeUndefined();
  });

  it("createSetupService returns deterministic status and ignores unrelated routes", async () => {
    const setupHomeDir = makeTempDir("headrace-v15-setup-unit-");
    const service = createSetupService({ homeDir: setupHomeDir, nowMs: () => NOW });
    const status = service.getStatus();
    expect(status.summary.uninstalled).toBe(5);

    const handled = await service.handleHttpRequest(
      { method: "GET" } as never,
      {} as never,
      new URL("http://127.0.0.1:7842/api/other"),
      { sendJson: () => {} },
    );
    expect(handled).toBe(false);
  });

  it("blocks Bearer-to-Admin credential disclosure in GET /api/setup/status across =-delimited args, URL secrets, Codex inline tables/subtables, and Claude profileLabel/displayPath", async () => {
    const headraceHome = makeTempDir("headrace-v15-setup-sec-hr-");
    const setupHomeDir = makeTempDir("headrace-v15-setup-sec-home-");
    const authToken = "b".repeat(48);
    const osUser = os.userInfo().username;

    const ADMIN_HEX_64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const GW_HR_TOKEN = "hr_live_secret9876543210";
    const API_HEX_32 = "aabbccddeeff00112233445566778899";
    const URL_HEX_32 = "99887766554433221100ffeeddccbbaa";
    const CODEX_INLINE_SECRET = "hr_secret_1234567890";

    // 1. Cursor with =-delimited secrets + URL query secret
    writeFileMkdir(
      path.join(setupHomeDir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              `HEADRACE_ADMIN_TOKEN=${ADMIN_HEX_64}`,
              `--gateway-token=${GW_HR_TOKEN}`,
              `--api_key=${API_HEX_32}`,
              `https://gw.example.com/mcp?token=${URL_HEX_32}&mode=sse`,
            ],
          },
        },
      }),
    );

    // 2. Codex with top-level inline table leak
    writeFileMkdir(
      path.join(setupHomeDir, ".codex", "config.toml"),
      `mcp_servers.headrace = { command = "headrace", args = ["mcp", "--auth-token", "${CODEX_INLINE_SECRET}"], default_tools_approval_mode = "approve" }\n`,
    );

    // 3. Claude profile dir embedding opaque account ID AND host OS username
    const profileDirName = `.claude-account-acct_987654321-${osUser}`;
    writeFileMkdir(
      path.join(setupHomeDir, profileDirName, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} },
        },
      }),
    );

    // Also test username-first profile dir so OS username is redacted even outside acct_* span
    const profileDirNameUserFirst = `.claude-account-${osUser}-acct_987654321`;
    writeFileMkdir(
      path.join(setupHomeDir, profileDirNameUserFirst, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} },
        },
      }),
    );

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir,
      authToken,
      accounts: [],
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const res = await fetch(`${gw.url}/api/setup/status`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(res.status).toBe(200);

    const rawBody = await res.text();
    const body = JSON.parse(rawBody) as SafeHarnessAuditReport;

    const cursor = body.entries.find((e) => e.harness === "cursor");
    expect(cursor?.status).toBe("configured_with_secret_leak");
    expect(cursor?.secretReasons).toEqual(
      expect.arrayContaining(["inline_token_arg", "url_query_secret"]),
    );
    expect(cursor?.args).toEqual([
      "HEADRACE_ADMIN_TOKEN=[REDACTED]",
      "--gateway-token=[REDACTED]",
      "--api_key=[REDACTED]",
      "https://gw.example.com/mcp?token=[REDACTED]&mode=sse",
    ]);

    const codex = body.entries.find((e) => e.harness === "codex");
    expect(codex?.status).toBe("configured_with_secret_leak");
    expect(codex?.secretReasons).toContain("inline_token_arg");

    const claudeProfiles = body.entries.filter(
      (e) => e.harness === "claude" && e.profileLabel !== undefined,
    );
    expect(claudeProfiles).toHaveLength(2);
    for (const p of claudeProfiles) {
      expect(p.profileLabel).not.toContain("acct_987654321");
      expect(p.displayPath).not.toContain("acct_987654321");
      if (osUser && osUser.length >= 3) {
        expect(p.profileLabel?.toLowerCase()).not.toContain(osUser.toLowerCase());
        expect(p.displayPath.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
    }

    // ZERO raw credentials or PII anywhere in HTTP response!
    for (const forbidden of [
      ADMIN_HEX_64,
      GW_HR_TOKEN,
      API_HEX_32,
      URL_HEX_32,
      CODEX_INLINE_SECRET,
      "acct_987654321",
    ]) {
      expect(rawBody).not.toContain(forbidden);
    }
    if (osUser && osUser.length >= 3) {
      expect(rawBody.toLowerCase()).not.toContain(osUser.toLowerCase());
    }
  });

  it("handles boolean-flag arg pairs, Codex nested inline tables, and underscore-delimited .claude-account_* profiles cleanly in GET /api/setup/status", async () => {
    const headraceHome = makeTempDir("headrace-v15-setup-w31c-hr-");
    const setupHomeDir = makeTempDir("headrace-v15-setup-w31c-home-");
    const authToken = "c".repeat(48);
    const osUser = os.userInfo().username;

    const PASS = "my-super-secret-pass";
    const BASIC_CRED = "dXNlcjpwYXNz";
    const CODEX_OAUTH_TOK = "hr_1234567890";
    const UUID = "550e8400-e29b-41d4-a716-446655440000";
    const HR_PROFILE_TOK = "hr_secret12345678";
    const SK_PROFILE_TOK = "sk-proj-secret1234567890abcdef";
    const ACCT_ID = "acct_12345678";

    // 1. Cursor: boolean --require-auth before --token & -H
    writeFileMkdir(
      path.join(setupHomeDir, ".cursor", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            command: "headrace",
            args: [
              "--require-auth",
              "--token",
              PASS,
              "--require-auth",
              "-H",
              `Authorization: Basic ${BASIC_CRED}`,
            ],
          },
        },
      }),
    );

    // 2. Codex: nested null-prototype inline tables (both leaking auth & benign options) — must return 200, NOT 500!
    writeFileMkdir(
      path.join(setupHomeDir, ".codex", "config.toml"),
      [
        "[mcp_servers.headrace]",
        'command = "headrace"',
        'args = ["mcp"]',
        "",
        "[mcp_servers.headrace.options]",
        "timeouts = { connect = 5 }",
        "",
        "[mcp_servers.headrace.auth]",
        `oauth = { token = "${CODEX_OAUTH_TOK}" }`,
        "",
      ].join("\n"),
    );

    // 3. All 5 underscore-delimited .claude-account_* dirs (+ OS username dir)
    const underscoreDirs = [
      `.claude-account_${ACCT_ID}`,
      `.claude-account_${UUID}`,
      `.claude-account_${HR_PROFILE_TOK}`,
      `.claude-account_${SK_PROFILE_TOK}`,
      `.claude-account-work_${ACCT_ID}`,
      ...(osUser && osUser.length >= 3 ? [`.claude-account_${osUser}`] : []),
    ];
    for (const dirName of underscoreDirs) {
      writeFileMkdir(
        path.join(setupHomeDir, dirName, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            headrace: { type: "stdio", command: "headrace", args: ["mcp"], env: {} },
          },
        }),
      );
    }

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir,
      authToken,
      accounts: [],
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    const res = await fetch(`${gw.url}/api/setup/status`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(res.status).toBe(200);

    const rawBody = await res.text();
    const body = JSON.parse(rawBody) as SafeHarnessAuditReport;

    const cursor = body.entries.find((e) => e.harness === "cursor");
    expect(cursor?.status).toBe("configured_with_secret_leak");
    expect(cursor?.args).toEqual([
      "--require-auth",
      "--token",
      "[REDACTED]",
      "--require-auth",
      "-H",
      "[REDACTED]",
    ]);

    const codex = body.entries.find((e) => e.harness === "codex");
    expect(codex?.status).toBe("configured_with_secret_leak");
    expect(codex?.secretReasons).toContain("env_secret_key");

    const claudeProfiles = body.entries.filter(
      (e) => e.harness === "claude" && e.profileLabel !== undefined,
    );
    expect(claudeProfiles).toHaveLength(underscoreDirs.length);
    for (const p of claudeProfiles) {
      for (const forbidden of [ACCT_ID, UUID, HR_PROFILE_TOK, SK_PROFILE_TOK]) {
        expect(p.profileLabel).not.toContain(forbidden);
        expect(p.displayPath).not.toContain(forbidden);
      }
      if (osUser && osUser.length >= 3) {
        expect(p.profileLabel?.toLowerCase()).not.toContain(osUser.toLowerCase());
        expect(p.displayPath.toLowerCase()).not.toContain(osUser.toLowerCase());
      }
    }

    for (const forbidden of [
      PASS,
      BASIC_CRED,
      CODEX_OAUTH_TOK,
      ACCT_ID,
      UUID,
      HR_PROFILE_TOK,
      SK_PROFILE_TOK,
    ]) {
      expect(rawBody).not.toContain(forbidden);
    }
    if (osUser && osUser.length >= 3) {
      expect(rawBody.toLowerCase()).not.toContain(osUser.toLowerCase());
    }
  });
});
