import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountRecord, DiagnosticBundle } from "@headrace/core";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningGateway, startGateway } from "../src/index.js";

const NOW = Date.parse("2026-12-29T20:15:00.000Z");
const tempDirs: string[] = [];
const openGateways: RunningGateway[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileMkdir(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode });
  fs.chmodSync(filePath, mode);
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

describe("Headrace v1.6.0 Pillar 3 Gateway — GET /api/diagnostics/bundle", () => {
  it("enforces Bearer auth, serves hardened JSON & Markdown downloads, rejects invalid/duplicate/host-path params and non-GET, and emits ZERO PII/secrets/host paths", async () => {
    const headraceHome = makeTempDir("headrace-v16-diag-hr-");
    const setupHomeDir = makeTempDir("headrace-v16-diag-user-");
    const plistDir = makeTempDir("headrace-v16-diag-plist-");
    fs.chmodSync(headraceHome, 0o700);

    const authToken = "d".repeat(48);
    const VAULT_CANARY = "hrgw_gateway_vault_canary_secret_1122334455";
    const CLAUDE_LEAK = "sk-proj-gatewayharnessleaksecret1234567890";
    const SEEDED_EMAIL = "owner-private@secretcorp.example";

    // Seed permissive vault token (should be detected without EVER reading its content!)
    writeFileMkdir(
      path.join(headraceHome, "vault", "gateway-auth.token"),
      `${VAULT_CANARY}\n`,
      0o644,
    );

    // Seed Cellar LaunchAgent plist
    writeFileMkdir(
      path.join(plistDir, "com.headrace.gateway.plist"),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<plist version="1.0"><dict>',
        "<key>ProgramArguments</key><array>",
        "<string>/opt/homebrew/Cellar/node/22.14.0/bin/node</string>",
        "<string>/usr/local/bin/headrace</string>",
        "</array></dict></plist>",
      ].join("\n"),
      0o644,
    );

    // Seed secret-leaking Claude config
    writeFileMkdir(
      path.join(setupHomeDir, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          headrace: {
            type: "stdio",
            command: path.join(setupHomeDir, ".local", "bin", "headrace"),
            args: ["mcp", "--auth-token", CLAUDE_LEAK, SEEDED_EMAIL],
            env: { HEADRACE_GATEWAY_TOKEN: CLAUDE_LEAK },
          },
        },
      }),
      0o600,
    );

    const seededAccounts: AccountRecord[] = [
      {
        id: "acct_gwsecret777",
        label: `Private Account ${SEEDED_EMAIL}`,
        provider: "anthropic",
        planName: "max",
        billingKind: "subscription",
        adapterKind: "claude_cli",
        models: ["claude-opus-4-6"],
        maxConcurrency: 2,
        activeTasks: 0,
        zeroDataRetention: false,
        allowedTrustTiers: ["public", "private"],
        health: "healthy",
        reliabilityScore: 0.99,
        quota: {
          capturedAt: new Date(NOW).toISOString(),
          source: "local_telemetry",
          windows: [
            {
              kind: "burst_5h",
              remainingFraction: 0.5,
              windowDurationMs: 5 * 3_600_000,
              resetsAt: new Date(NOW + 2 * 3_600_000).toISOString(),
            },
          ],
        },
      },
    ];

    const gw = await startGateway({
      host: "127.0.0.1",
      port: 0,
      headraceHome,
      setupHomeDir,
      daemonPlistDir: plistDir,
      authToken,
      accounts: seededAccounts,
      nowMs: () => NOW,
    });
    openGateways.push(gw);

    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${gw.url}/api/diagnostics/bundle`);
    expect(unauth.status).toBe(401);

    const authHeaders = { authorization: `Bearer ${authToken}` };

    // 2. GET default (JSON) and explicit ?format=json
    for (const query of ["", "?format=json"]) {
      const res = await fetch(`${gw.url}/api/diagnostics/bundle${query}`, {
        headers: authHeaders,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-disposition")).toBe(
        'attachment; filename="headrace-diagnostics-bundle.json"',
      );

      const rawJson = await res.text();
      const parsed = JSON.parse(rawJson) as DiagnosticBundle;
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.pool.totalAccounts).toBe(1);
      expect(parsed.vault.ok).toBe(false);
      expect(parsed.harnessAudit.summary.configured_with_secret_leak).toBe(1);
      expect(parsed.hostHeadroom).toBeDefined();
      expect("diskPath" in (parsed.hostHeadroom ?? {})).toBe(false);

      assertZeroLeaks(rawJson, {
        headraceHome,
        setupHomeDir,
        plistDir,
        authToken,
        vaultCanary: VAULT_CANARY,
        claudeLeak: CLAUDE_LEAK,
        email: SEEDED_EMAIL,
      });
    }

    // 3. GET ?format=md
    const mdRes = await fetch(`${gw.url}/api/diagnostics/bundle?format=md`, {
      headers: authHeaders,
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mdRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mdRes.headers.get("cache-control")).toBe("no-store");
    expect(mdRes.headers.get("content-disposition")).toBe(
      'attachment; filename="headrace-diagnostics-bundle.md"',
    );
    const mdText = await mdRes.text();
    expect(mdText).toContain("# Headrace Diagnostic Bundle");
    expect(mdText).toContain("## Findings");
    expect(mdText).toContain("## Vault Permissions");
    assertZeroLeaks(mdText, {
      headraceHome,
      setupHomeDir,
      plistDir,
      authToken,
      vaultCanary: VAULT_CANARY,
      claudeLeak: CLAUDE_LEAK,
      email: SEEDED_EMAIL,
    });

    // 4. Reject invalid, empty, duplicate, unknown, prototype, and host-path query params with 400
    const badQueries = [
      "?format=xml",
      "?format=",
      "?format=json&format=md",
      "?format=json&extra=1",
      "?unknown=1",
      "?cwd=/Users/alice/secret",
      "?home=/Users/alice",
      "?path=/etc/passwd",
      "?homeDir=/Users/alice",
      "?workspacePath=/Users/alice/repo",
      "?__proto__=polluted",
      "?constructor=bad",
      "?prototype=bad",
    ];
    for (const q of badQueries) {
      const badRes = await fetch(`${gw.url}/api/diagnostics/bundle${q}`, {
        headers: authHeaders,
      });
      expect(badRes.status).toBe(400);
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      const errBody = await badRes.text();
      expect(errBody).not.toContain("/Users/alice");
      expect(errBody).not.toContain("/etc/passwd");
    }

    // 5. Reject non-GET methods with 405 + Allow: GET
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const res = await fetch(`${gw.url}/api/diagnostics/bundle`, {
        method,
        headers: authHeaders,
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });
});

function assertZeroLeaks(
  text: string,
  secrets: {
    headraceHome: string;
    setupHomeDir: string;
    plistDir: string;
    authToken: string;
    vaultCanary: string;
    claudeLeak: string;
    email: string;
  },
): void {
  const osUser = os.userInfo().username;
  expect(text).not.toContain(secrets.headraceHome);
  expect(text).not.toContain(secrets.setupHomeDir);
  expect(text).not.toContain(secrets.plistDir);
  expect(text).not.toContain(os.homedir());
  expect(text).not.toContain(os.tmpdir());
  expect(text).not.toContain(secrets.authToken);
  expect(text).not.toContain(secrets.vaultCanary);
  expect(text).not.toContain(secrets.claudeLeak);
  expect(text).not.toContain(secrets.email);
  expect(text).not.toContain("acct_gwsecret777");
  expect(text).not.toContain("Private Account");
  expect(text).not.toContain("diskPath");
  expect(text).not.toMatch(/\/Users\/[^\s"']+/);
  expect(text).not.toMatch(/\/home\/[^\s"']+/);
  expect(text).not.toMatch(/[A-Za-z]:\\Users\\/);
  expect(text).not.toMatch(/file:\/\//i);
  expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  expect(text).not.toMatch(/\bhr(?:gw)?_[A-Za-z0-9_-]{8,}\b/);
  expect(text).not.toMatch(/\bsk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{8,}\b/);
  expect(text).not.toMatch(/\b[a-f0-9]{32,}\b/i);
  if (osUser && osUser.length >= 3) {
    expect(text.toLowerCase()).not.toContain(osUser.toLowerCase());
  }
}
