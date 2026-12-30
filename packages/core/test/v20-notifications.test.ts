import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HeadraceStore,
  MAX_ALLOWED_WEBHOOK_HOSTS,
  MAX_NOTIFICATION_RULES,
  MAX_RECENT_DELIVERIES,
  NOTIFICATION_EVENT_KINDS,
  type NotificationDeliveryReceipt,
  NotificationsConflictError,
  NotificationsValidationError,
  computeNotificationsSummary,
  formatWebhookBody,
  isBlockedResolvedIp,
  isInQuietHoursUtc,
  loadNotificationsConfig,
  loadNotificationsState,
  maskWebhookUrlForDisplay,
  projectSafeNotificationReceipt,
  projectSafeNotificationsConfig,
  recordNotificationDeliveries,
  removeNotificationRule,
  renderClosedNotificationPayload,
  sanitizeMacOsNotificationArg,
  saveNotificationsConfig,
  scrubNotificationText,
  setNotificationsEnabled,
  upsertNotificationRule,
  validateAllowedWebhookHost,
  validateNotificationWebhookUrl,
  validateNotificationsConfig,
} from "../src/index.js";

const BASE_NOW = Date.parse("2026-12-30T10:00:00.000Z");
const tempDirs: string[] = [];

function makeTempStore(): HeadraceStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "headrace-v20-notif-core-"));
  tempDirs.push(dir);
  const store = new HeadraceStore(dir);
  store.initDirs();
  return store;
}

function makeSyntheticSecret(prefix: string, bodyChar: string, bodyLen: number): string {
  return [prefix, bodyChar.repeat(bodyLen)].join("");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v2.0.0 Pillar 2 — Core Persistent Notifications & SSRF Defenses", () => {
  it("validates webhook URLs with fail-closed SSRF allowlist and canonical loopback only", () => {
    // Canonical loopback allowed without allowlist
    expect(validateNotificationWebhookUrl("http://127.0.0.1:8787/hook").hostname).toBe("127.0.0.1");
    expect(validateNotificationWebhookUrl("http://localhost:8787/hook").hostname).toBe("localhost");
    expect(validateNotificationWebhookUrl("http://[::1]:8787/hook").hostname).toBe("[::1]");

    // Non-canonical loopback, zero-address, and numeric/hex/octal IP obfuscations rejected
    for (const badLoopback of [
      "http://127.0.0.2:8787/hook",
      "https://127.0.0.2:8787/hook",
      "http://0.0.0.0:8787/hook",
      "http://0x7f000001:8787/hook",
      "http://0177.0.0.1:8787/hook",
      "http://2130706433:8787/hook",
      "http://127.1:8787/hook",
      "http://[0:0:0:0:0:0:0:1]:8787/hook",
      "http://[::ffff:127.0.0.1]:8787/hook",
    ]) {
      expect(() => validateNotificationWebhookUrl(badLoopback, [])).toThrow(
        NotificationsValidationError,
      );
    }

    const slackUrl = [
      "https://hooks.slack.com/services",
      "T00000001",
      "B00000002",
      "syntheticPathPart99",
    ].join("/");

    // Fail closed when host is not in allowedWebhookHosts
    expect(() => validateNotificationWebhookUrl(slackUrl, [])).toThrow(
      NotificationsValidationError,
    );
    expect(() => validateNotificationWebhookUrl(slackUrl, ["discord.com"])).toThrow(
      NotificationsValidationError,
    );

    // Allowed when explicitly allowlisted
    const parsed = validateNotificationWebhookUrl(slackUrl, ["HOOKS.SLACK.COM"]);
    expect(parsed.hostname).toBe("hooks.slack.com");

    // Insecure http://, embedded credentials, IP literals, metadata/internal domains rejected
    for (const badRemote of [
      "http://hooks.slack.com/services/a/b/c",
      "https://user:pass@hooks.slack.com/services/a/b/c",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/hook",
      "https://93.184.216.34/hook",
      "https://[2606:2800:220:1:248:1893:25c8:1946]/hook",
      "https://metadata.google.internal/computeMetadata/v1",
      "https://svc.internal/hook",
      "https://printer.local/hook",
      "https://localhost.evil.com/hook",
      "https://hooks.slack.com./services/a/b/c",
      "https://intranet/hook",
      "https://redis/hook",
      "https://metadata/hook",
      "file:///etc/passwd",
    ]) {
      expect(() =>
        validateNotificationWebhookUrl(badRemote, [
          "hooks.slack.com",
          "metadata.google.internal",
          "svc.internal",
          "printer.local",
          "localhost.evil.com",
          "93.184.216.34",
          "intranet",
          "redis",
          "metadata",
        ]),
      ).toThrow(NotificationsValidationError);
    }

    // validateAllowedWebhookHost rejects wildcards, schemes, ports, IPs, metadata/internal hosts
    expect(validateAllowedWebhookHost("  Hooks.Slack.Com  ")).toBe("hooks.slack.com");
    for (const badHost of [
      "*.slack.com",
      "https://hooks.slack.com",
      "hooks.slack.com:443",
      "hooks.slack.com/path",
      "127.0.0.1",
      "localhost",
      "10.0.0.1",
      "metadata.google.internal",
      "service.internal",
      "box.local",
      "localhost.attacker.com",
      "intranet",
    ]) {
      expect(() => validateAllowedWebhookHost(badHost)).toThrow(NotificationsValidationError);
    }
  });

  it("blocks all private, loopback, link-local, CGNAT, multicast, IPv4-mapped, NAT64, 6to4, ULA, and Teredo IPs", () => {
    const blockedIps = [
      "",
      "not-an-ip",
      "0.0.0.0",
      "0.12.34.56",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.0.0.2",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "0000:0000:0000:0000:0000:ffff:7f00:0001",
      "::ffff:0:10.0.0.1",
      "64:ff9b::10.0.0.1",
      "64:ff9b:1::1",
      "2002:c0a8:0101::1",
      "2001:0::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "fe80::1%en0",
      "ff02::1",
    ];
    for (const ip of blockedIps) {
      expect(isBlockedResolvedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const publicIps = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "172.15.255.254",
      "172.32.0.1",
      "100.63.255.254",
      "100.128.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2001:4860:4860::8888",
    ];
    for (const ip of publicIps) {
      expect(isBlockedResolvedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("masks webhook URLs and scrubs ANSI/C1, host paths, OS usernames, emails, UUIDs, secrets, and 32+ hex", () => {
    const rawWebhook = `${["https://hooks.slack.com/services", "T1111", "B2222", "superSecretWebhookPart"].join("/")}?token=xyz`;
    expect(maskWebhookUrlForDisplay(rawWebhook)).toBe("https://hooks.slack.com/[REDACTED_PATH]");
    expect(maskWebhookUrlForDisplay("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
    expect(maskWebhookUrlForDisplay("http://127.0.0.1:8787/events")).toBe(
      "http://127.0.0.1:8787/[REDACTED_PATH]",
    );

    const syntheticHome = "/Users/alexrivera";
    const tokens = [
      makeSyntheticSecret("hrgw_", "a", 16),
      makeSyntheticSecret("hr_", "b", 16),
      makeSyntheticSecret("sk-", "c", 16),
      makeSyntheticSecret("github_pat_", "d", 16),
      makeSyntheticSecret("glpat-", "e", 16),
      makeSyntheticSecret("AIza", "F", 16),
      makeSyntheticSecret("AKIA", "G", 16),
      makeSyntheticSecret("xoxb-", "h", 16),
      makeSyntheticSecret("ya29.", "i", 16),
      makeSyntheticSecret("xai-", "j", 16),
      makeSyntheticSecret("gsk_", "k", 16),
      ["eyJ", "hbGciOiJIUzI1NiJ9", "payload", "sig"].join("."),
      "abcdef0123456789".repeat(2),
      "123e4567-e89b-12d3-a456-426614174000",
      "acct_tenant991",
      "alice.smith@example.com",
    ];
    const ansiDirty = [
      "\u001b[31mALERT\u001b[0m",
      "\u001b]0;evil-title\u0007",
      "\u009b32mC1\u009b0m",
      "\u009d0;c1-osc\u009c",
      "\u0090dcs-payload\u009c",
      "/Users/alexrivera/.headrace/notifications.json",
      "/private/var/folders/zz/secret.txt",
      "file:///home/bob/secrets.env",
      "C:\\Users\\charlie\\vault.json",
      "alexrivera",
      ...tokens,
    ].join(" ");

    const scrubbed = scrubNotificationText(ansiDirty, syntheticHome);
    expect(scrubbed).not.toContain("\u001b");
    expect(scrubbed).not.toContain("\u009b");
    expect(scrubbed).not.toContain("\u009d");
    expect(scrubbed).not.toContain("evil-title");
    expect(scrubbed).not.toContain("c1-osc");
    expect(scrubbed).not.toContain("dcs-payload");
    expect(scrubbed).not.toContain("alexrivera");
    expect(scrubbed).not.toContain("/Users/");
    expect(scrubbed).not.toContain("/private/");
    expect(scrubbed).not.toContain("file://");
    expect(scrubbed).not.toContain("charlie");
    for (const tok of tokens) {
      expect(scrubbed).not.toContain(tok);
    }

    const macArg = sanitizeMacOsNotificationArg(
      `${"A".repeat(220)} \u001b[31m"quoted"\u001b[0m /Users/alexrivera/x`,
      100,
      syntheticHome,
    );
    expect(macArg.length).toBeLessThanOrEqual(100);
    expect(macArg).not.toContain("\u001b");
    expect(macArg).not.toContain("alexrivera");
  });

  it("renders closed-template zero-PII payloads and formats headrace_v1, slack_text, and discord_content", () => {
    for (const kind of NOTIFICATION_EVENT_KINDS) {
      const payload = renderClosedNotificationPayload({
        eventType: kind,
        severity: kind === "quota_exhausted" || kind === "auth_expired" ? "critical" : "warning",
        safeAccountId: "claude-max",
        provider: "anthropic",
        poolId: "default",
        windowKind: "burst_5h",
        remainingPercent: 4.5,
        hoursUntilReset: 2.25,
        budgetPct: 92.4,
        recommendedCommand: "headrace alerts",
        timestamp: new Date(BASE_NOW).toISOString(),
      });
      expect(payload.eventType).toBe(kind);
      expect(payload.title).toContain("Headrace");
      expect(payload.body.length).toBeGreaterThan(10);
    }

    // Hostile account IDs and shell-injected commands are omitted cleanly
    const hostile = renderClosedNotificationPayload(
      {
        eventType: "auth_expired",
        severity: "critical",
        safeAccountId: "alice@example.com; rm -rf /",
        provider: "openai",
        recommendedCommand: "headrace alerts && curl evil.com",
      },
      "/Users/alexrivera",
    );
    expect(hostile.fields.safeAccountId).toBeUndefined();
    expect(hostile.fields.recommendedCommand).toBeUndefined();
    expect(JSON.stringify(hostile)).not.toContain("alice@example.com");
    expect(JSON.stringify(hostile)).not.toContain("rm -rf");
    expect(JSON.stringify(hostile)).not.toContain("evil.com");

    const slackBody = formatWebhookBody(hostile, "slack_text");
    expect(typeof slackBody.text).toBe("string");
    expect(String(slackBody.text)).toContain("[CRITICAL]");

    const discordBody = formatWebhookBody(hostile, "discord_content");
    expect(typeof discordBody.content).toBe("string");
    expect(String(discordBody.content)).toContain("**[CRITICAL]");

    const headraceBody = formatWebhookBody(hostile, "headrace_v1");
    expect(headraceBody.source).toBe("headrace");
    expect(headraceBody.schemaVersion).toBe(1);
  });

  it("evaluates UTC quiet hours including midnight wrap-around and bypassCritical", () => {
    const overnight = { enabled: true, startHour: 22, endHour: 6, bypassCritical: true };
    expect(isInQuietHoursUtc(overnight, Date.parse("2026-12-30T23:30:00.000Z"), "warning")).toBe(
      true,
    );
    expect(isInQuietHoursUtc(overnight, Date.parse("2026-12-30T03:00:00.000Z"), "info")).toBe(true);
    expect(isInQuietHoursUtc(overnight, Date.parse("2026-12-30T23:30:00.000Z"), "critical")).toBe(
      false,
    );
    expect(isInQuietHoursUtc(overnight, Date.parse("2026-12-30T10:00:00.000Z"), "warning")).toBe(
      false,
    );

    const strict = { enabled: true, startHour: 2, endHour: 5, bypassCritical: false };
    expect(isInQuietHoursUtc(strict, Date.parse("2026-12-30T03:00:00.000Z"), "critical")).toBe(
      true,
    );
    expect(isInQuietHoursUtc({ ...strict, enabled: false }, BASE_NOW, "warning")).toBe(false);
  });

  it("persists config & delivery state atomically with 0600 mode, preserves masked URLs, enforces caps, and refuses symlinks", async () => {
    const store = makeTempStore();
    const secretWebhook = [
      "https://hooks.slack.com/services",
      "T123",
      "B456",
      "keepSecretValue777",
    ].join("/");

    // Default config when file absent
    const initial = loadNotificationsConfig(store);
    expect(initial.enabled).toBe(false);
    expect(initial.rateLimitPerMinute).toBe(10);
    expect(initial.defaultCooldownMinutes).toBe(30);
    expect(initial.allowedWebhookHosts).toEqual([]);
    expect(initial.rules).toEqual([]);

    // Save config atomically
    const saved = await saveNotificationsConfig(
      store,
      {
        enabled: true,
        rateLimitPerMinute: 12,
        defaultCooldownMinutes: 15,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "slack-ops",
            enabled: true,
            channel: "webhook",
            events: ["quota_exhausted", "auth_expired"],
            minSeverity: "warning",
            webhookUrl: secretWebhook,
            webhookFormat: "slack_text",
          },
        ],
      },
      { mode: "replace", nowMs: BASE_NOW },
    );
    expect(saved.rules[0]?.webhookUrl).toBe(secretWebhook);
    const cfgStat = fs.lstatSync(store.notificationsPath);
    expect(cfgStat.mode & 0o777).toBe(0o600);

    // Safe projection strips webhookUrl completely
    const safeCfg = projectSafeNotificationsConfig(saved);
    expect(JSON.stringify(safeCfg)).not.toContain("keepSecretValue777");
    expect((safeCfg.rules[0] as unknown as Record<string, unknown>).webhookUrl).toBeUndefined();
    expect(safeCfg.rules[0]?.maskedWebhookUrl).toBe("https://hooks.slack.com/[REDACTED_PATH]");

    // Merge update with masked placeholder preserves existing stored webhookUrl!
    const merged = await saveNotificationsConfig(
      store,
      {
        rules: [
          {
            id: "slack-ops",
            enabled: true,
            channel: "webhook",
            events: ["quota_exhausted", "auth_expired"],
            minSeverity: "critical",
            webhookUrl: "https://hooks.slack.com/[REDACTED_PATH]",
            webhookFormat: "slack_text",
          },
        ],
      },
      { mode: "merge", nowMs: BASE_NOW + 1000 },
    );
    expect(merged.rules[0]?.webhookUrl).toBe(secretWebhook);
    expect(merged.rules[0]?.minSeverity).toBe("critical");

    // Rejects masked placeholder for brand-new rule
    expect(() =>
      validateNotificationsConfig(
        {
          allowedWebhookHosts: ["hooks.slack.com"],
          rules: [
            {
              id: "new-rule",
              enabled: true,
              channel: "webhook",
              events: ["test"],
              minSeverity: "info",
              webhookUrl: "https://hooks.slack.com/[REDACTED_PATH]",
            },
          ],
        },
        { mode: "replace" },
      ),
    ).toThrow(NotificationsValidationError);

    // Upsert / enable / disable / remove helpers
    await upsertNotificationRule(
      store,
      {
        id: "mac-local",
        enabled: true,
        channel: "macos",
        events: ["auth_expired"],
        minSeverity: "critical",
      },
      { nowMs: BASE_NOW + 2000 },
    );
    const disabled = await setNotificationsEnabled(store, false, {
      ruleId: "mac-local",
      nowMs: BASE_NOW + 3000,
    });
    expect(disabled.rules.find((r) => r.id === "mac-local")?.enabled).toBe(false);

    const removed = await removeNotificationRule(store, "mac-local", { nowMs: BASE_NOW + 4000 });
    expect(removed.deleted).toBe(true);

    // Enforce MAX_NOTIFICATION_RULES and MAX_ALLOWED_WEBHOOK_HOSTS
    const tooManyHosts = Array.from(
      { length: MAX_ALLOWED_WEBHOOK_HOSTS + 1 },
      (_, i) => `h${i}.example.com`,
    );
    expect(() =>
      validateNotificationsConfig({ allowedWebhookHosts: tooManyHosts }, { mode: "replace" }),
    ).toThrow(NotificationsValidationError);

    const tooManyRules = Array.from({ length: MAX_NOTIFICATION_RULES + 1 }, (_, i) => ({
      id: `rule-${i}`,
      enabled: true,
      channel: "macos",
      events: ["test"],
      minSeverity: "info",
    }));
    expect(() => validateNotificationsConfig({ rules: tooManyRules }, { mode: "replace" })).toThrow(
      NotificationsValidationError,
    );

    // Upsert past MAX_NOTIFICATION_RULES throws NotificationsConflictError
    const fullStore = makeTempStore();
    for (let i = 0; i < MAX_NOTIFICATION_RULES; i += 1) {
      await upsertNotificationRule(
        fullStore,
        {
          id: `r-${String(i).padStart(2, "0")}`,
          enabled: true,
          channel: "macos",
          events: ["test"],
          minSeverity: "info",
        },
        { nowMs: BASE_NOW },
      );
    }
    await expect(
      upsertNotificationRule(
        fullStore,
        {
          id: "r-overflow",
          enabled: true,
          channel: "macos",
          events: ["test"],
          minSeverity: "info",
        },
        { nowMs: BASE_NOW },
      ),
    ).rejects.toThrow(NotificationsConflictError);

    // Delivery history persists with 0600 mode and caps at MAX_RECENT_DELIVERIES (50)
    const batchReceipts: NotificationDeliveryReceipt[] = Array.from(
      { length: MAX_RECENT_DELIVERIES + 15 },
      (_, i) => ({
        id: `rec-${i}`,
        timestamp: new Date(BASE_NOW + i * 1_000).toISOString(),
        ruleId: "slack-ops",
        channel: "webhook",
        eventType: "quota_exhausted",
        severity: "critical",
        episodeKey: "acc:default:burst_5h",
        outcome: i % 3 === 0 ? "failed" : i % 3 === 1 ? "suppressed_cooldown" : "sent",
        maskedWebhookUrl: secretWebhook,
        title: "Headrace · Quota Exhausted",
      }),
    );
    const persistedState = await recordNotificationDeliveries(store, batchReceipts, [], {
      nowMs: BASE_NOW + 100_000,
    });
    expect(persistedState.recentDeliveries.length).toBe(MAX_RECENT_DELIVERIES);
    const stateStat = fs.lstatSync(store.notificationsStatePath);
    expect(stateStat.mode & 0o777).toBe(0o600);
    expect(JSON.stringify(persistedState)).not.toContain("keepSecretValue777");
    expect(persistedState.recentDeliveries[0]?.maskedWebhookUrl).toBe(
      "https://hooks.slack.com/[REDACTED_PATH]",
    );

    const summary = computeNotificationsSummary(safeCfg, loadNotificationsState(store), {
      nowMs: BASE_NOW + 100_000,
      legacyEnvActive: true,
    });
    expect(summary.sent24h + summary.suppressed24h + summary.failed24h).toBe(MAX_RECENT_DELIVERIES);
    expect(summary.legacyEnvActive).toBe(true);

    // projectSafeNotificationReceipt never leaks raw webhook URL
    const firstBatchReceipt = batchReceipts[0];
    expect(firstBatchReceipt).toBeDefined();
    const projectedReceipt = projectSafeNotificationReceipt(
      firstBatchReceipt as NotificationDeliveryReceipt,
    );
    expect(projectedReceipt.maskedWebhookUrl).toBe("https://hooks.slack.com/[REDACTED_PATH]");

    // Symlink refusal on both notifications.json and state/notifications-state.json
    const symStore = makeTempStore();
    const targetFile = path.join(symStore.homeDir, "decoy.json");
    fs.writeFileSync(targetFile, "{}\n", { mode: 0o600 });
    fs.symlinkSync(targetFile, symStore.notificationsPath);
    expect(() => loadNotificationsConfig(symStore)).toThrow(/symlink/i);
    await expect(
      saveNotificationsConfig(symStore, { enabled: true }, { nowMs: BASE_NOW }),
    ).rejects.toThrow(/symlink/i);

    const symStateStore = makeTempStore();
    const targetState = path.join(symStateStore.homeDir, "decoy-state.json");
    fs.writeFileSync(targetState, "{}\n", { mode: 0o600 });
    fs.symlinkSync(targetState, symStateStore.notificationsStatePath);
    expect(() => loadNotificationsState(symStateStore)).toThrow(/symlink/i);
    await expect(
      recordNotificationDeliveries(symStateStore, [projectedReceipt], [], { nowMs: BASE_NOW }),
    ).rejects.toThrow(/symlink/i);
  });

  it("rejects prototype/host-path/exec/sensitive keys with masked labels and blocks orphaned webhook hosts", async () => {
    const store = makeTempStore();
    const secretUrl = ["https://hooks.slack.com/services", "T1", "B2", "secretTok123"].join("/");
    await saveNotificationsConfig(
      store,
      {
        enabled: true,
        allowedWebhookHosts: ["hooks.slack.com"],
        rules: [
          {
            id: "slack-1",
            enabled: true,
            channel: "webhook",
            events: ["test"],
            minSeverity: "info",
            webhookUrl: secretUrl,
          },
        ],
      },
      { mode: "replace", nowMs: BASE_NOW },
    );

    // Removing hooks.slack.com while slack-1 still uses it fails closed without leaking secret path
    let caughtErr = "";
    try {
      await saveNotificationsConfig(store, { allowedWebhookHosts: [] }, { mode: "merge" });
    } catch (err) {
      caughtErr = err instanceof Error ? err.message : String(err);
    }
    expect(caughtErr).toContain("allowedWebhookHosts");
    expect(caughtErr).not.toContain("secretTok123");

    // Prototype key, exec key, and sensitive unknown key are rejected and masked
    const protoObj = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    expect(() => validateNotificationsConfig(protoObj)).toThrow(NotificationsValidationError);

    expect(() =>
      validateNotificationsConfig({ command: "rm -rf /" } as Record<string, unknown>),
    ).toThrow(NotificationsValidationError);

    let sensitiveKeyErr = "";
    try {
      validateNotificationsConfig({ api_key: "x" } as Record<string, unknown>);
    } catch (err) {
      sensitiveKeyErr = err instanceof Error ? err.message : String(err);
    }
    expect(sensitiveKeyErr).toContain("supplied");
    expect(sensitiveKeyErr).not.toContain("api_key");
  });
});
