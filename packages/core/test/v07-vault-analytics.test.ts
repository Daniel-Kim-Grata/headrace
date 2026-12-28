import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEADRACE_VAULT_KEY_ENV,
  MAX_SECRET_PLAINTEXT_BYTES,
  type SpilloverLedgerEntry,
  auditSpilloverLedger,
  buildSpilloverTimeSeries,
  composeGoal,
  computeVaultKeyId,
  createDemoPool,
  deleteVaultSecret,
  ensureGatewayTokenFile,
  ensureVaultMasterKey,
  exportSpilloverLedgerCsv,
  listVaultSecrets,
  loadVaultSecret,
  openVaultEnvelope,
  parseVaultMasterKey,
  saveVaultSecret,
  sealVaultEnvelope,
} from "../src/index.js";
import { getQuotaWindowDurationMs } from "../src/quotaWindow.js";

const NOW = Date.parse("2026-12-20T18:00:00.000Z");
const tempHomes: string[] = [];

function makeTempHome(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.7.0 Vault Envelope Crypto, Per-Install Token, Spillover Analytics & CSV Export", () => {
  it("refuses a secret name that differs from a saved one only by case", async () => {
    const headraceHome = makeTempHome("hr-v07-case-");
    await saveVaultSecret("Work-Key", "first", { headraceHome });
    await expect(saveVaultSecret("work-key", "second", { headraceHome })).rejects.toThrow(
      /'Work-Key' already exists/,
    );
    await saveVaultSecret("Work-Key", "rotated", { headraceHome });
    expect(loadVaultSecret("Work-Key", { headraceHome })).toBe("rotated");
  });

  it("still replaces a secret whose name an earlier version let differ only by case", async () => {
    const headraceHome = makeTempHome("hr-v07-case-old-");
    const saved = await saveVaultSecret("work-key", "first", { headraceHome });
    const dir = path.join(headraceHome, "vault", "secrets");
    fs.copyFileSync(path.join(dir, `${saved.name}.enc.json`), path.join(dir, "Work-Key.enc.json"));
    await saveVaultSecret("work-key", "rotated", { headraceHome });
    expect(loadVaultSecret("work-key", { headraceHome })).toBe("rotated");
  });

  it("seals and opens AES-256-GCM vault envelopes and fails closed on wrong key, wrong AAD, or tampering", () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);

    const env = sealVaultEnvelope("sk-super-secret-value", keyA, "secret:openai-prod");
    expect(env.schemaVersion).toBe(1);
    expect(env.algorithm).toBe("aes-256-gcm");
    expect(env.kdf).toBe("hkdf-sha256");
    expect(env.keyId).toBe(computeVaultKeyId(keyA));
    expect(openVaultEnvelope(env, keyA, "secret:openai-prod").toString("utf8")).toBe(
      "sk-super-secret-value",
    );

    // Wrong master key fails closed
    expect(() => openVaultEnvelope(env, keyB, "secret:openai-prod")).toThrow(/mismatch/i);

    // Wrong AAD (ciphertext transplantation across secret names) fails closed
    expect(() => openVaultEnvelope(env, keyA, "secret:anthropic-prod")).toThrow(
      /authentication failed/i,
    );

    // Tampered ciphertext byte fails closed
    const ctBuf = Buffer.from(env.ciphertextBase64, "base64");
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
    expect(() =>
      openVaultEnvelope(
        { ...env, ciphertextBase64: ctBuf.toString("base64") },
        keyA,
        "secret:openai-prod",
      ),
    ).toThrow(/authentication failed/i);

    // Master key parser accepts 64-hex and base64:<32-bytes> and rejects bad input
    expect(parseVaultMasterKey(keyA.toString("hex")).equals(keyA)).toBe(true);
    expect(parseVaultMasterKey(`base64:${keyA.toString("base64")}`).equals(keyA)).toBe(true);
    expect(() => parseVaultMasterKey("too-short")).toThrow(/Invalid HEADRACE_VAULT_KEY/);
    expect(() => parseVaultMasterKey("base64:AAAA")).toThrow(/must decode to 32 bytes/);
  });

  it("persists encrypted vault secrets with 0600 permissions, symlink rejection, and atomic per-install gateway tokens", async () => {
    const home = makeTempHome("headrace-v07-vault-");
    const prevEnvKey = process.env[HEADRACE_VAULT_KEY_ENV];
    delete process.env[HEADRACE_VAULT_KEY_ENV];

    try {
      const masterA = await ensureVaultMasterKey(home);
      const masterB = await ensureVaultMasterKey(home);
      expect(masterA.equals(masterB)).toBe(true);

      const meta = await saveVaultSecret("openai-prod", "sk-live-vault-secret-1234", {
        headraceHome: home,
      });
      expect(meta.name).toBe("openai-prod");
      expect(meta.keyId).toBe(computeVaultKeyId(masterA));

      // Secret file is 0600 and does NOT contain plaintext
      const secretPath = path.join(home, "vault", "secrets", "openai-prod.enc.json");
      if (process.platform !== "win32") {
        expect(fs.statSync(secretPath).mode & 0o777).toBe(0o600);
      }
      const rawOnDisk = fs.readFileSync(secretPath, "utf8");
      expect(rawOnDisk).not.toContain("sk-live-vault-secret-1234");

      expect(loadVaultSecret("openai-prod", { headraceHome: home })).toBe(
        "sk-live-vault-secret-1234",
      );
      expect(loadVaultSecret("does-not-exist", { headraceHome: home })).toBeNull();

      const listed = listVaultSecrets(home);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.name).toBe("openai-prod");
      expect(JSON.stringify(listed)).not.toContain("sk-live-vault-secret-1234");

      // Copying encrypted file under a different secret name fails AAD authentication!
      const copiedPath = path.join(home, "vault", "secrets", "stolen-alias.enc.json");
      fs.copyFileSync(secretPath, copiedPath);
      expect(() => loadVaultSecret("stolen-alias", { headraceHome: home })).toThrow(
        /authentication failed/i,
      );

      // Symlinked secret file is rejected
      const symlinkPath = path.join(home, "vault", "secrets", "sym-secret.enc.json");
      fs.symlinkSync(secretPath, symlinkPath);
      expect(() => loadVaultSecret("sym-secret", { headraceHome: home })).toThrow(/symlink/i);

      // Permissive 0644 secret/key/token files fail closed on POSIX
      if (process.platform !== "win32") {
        fs.chmodSync(secretPath, 0o644);
        expect(() => loadVaultSecret("openai-prod", { headraceHome: home })).toThrow(/chmod 600/i);
        fs.chmodSync(secretPath, 0o600);
      }

      // Consistent 47 KiB plaintext cap: 47 KiB round-trips cleanly, > 47 KiB rejected at write time
      const maxPlaintext = "a".repeat(MAX_SECRET_PLAINTEXT_BYTES);
      await saveVaultSecret("max-size-secret", maxPlaintext, { headraceHome: home });
      expect(loadVaultSecret("max-size-secret", { headraceHome: home })).toBe(maxPlaintext);
      await expect(
        saveVaultSecret("too-big-secret", "b".repeat(MAX_SECRET_PLAINTEXT_BYTES + 1), {
          headraceHome: home,
        }),
      ).rejects.toThrow(/exceeds/i);
      // RFC 4648 §3.5: non-zero trailing base64 padding bits rejected
      const validB64Key = randomBytes(32).toString("base64"); // 44 chars ending in "="
      const nonCanonicalB64Key = `${validB64Key.slice(0, -2)}B=`;
      expect(() => parseVaultMasterKey(`base64:${nonCanonicalB64Key}`)).toThrow(
        /Invalid HEADRACE_VAULT_KEY base64/,
      );

      expect(await deleteVaultSecret("openai-prod", { headraceHome: home })).toBe(true);
      expect(await deleteVaultSecret("openai-prod", { headraceHome: home })).toBe(false);

      // Atomic per-install 0600 gateway token (and rejects permissive 0644 on POSIX)
      const tok1 = await ensureGatewayTokenFile(home);
      expect(tok1.created).toBe(true);
      expect(tok1.token).toMatch(/^[0-9a-f]{64}$/);
      if (process.platform !== "win32") {
        expect(fs.statSync(tok1.tokenPath).mode & 0o777).toBe(0o600);
        fs.chmodSync(tok1.tokenPath, 0o644);
        await expect(ensureGatewayTokenFile(home)).rejects.toThrow(/chmod 600/i);
        fs.chmodSync(tok1.tokenPath, 0o600);
      }
      const tok2 = await ensureGatewayTokenFile(home);
      expect(tok2.created).toBe(false);
      expect(tok2.token).toBe(tok1.token);
    } finally {
      if (prevEnvKey === undefined) delete process.env[HEADRACE_VAULT_KEY_ENV];
      else process.env[HEADRACE_VAULT_KEY_ENV] = prevEnvKey;
    }
  });

  it("buckets spillover time-series, neutralizes CSV formula injection, guards untyped audit entries, and advances rolled-over composer drain", () => {
    const entries: SpilloverLedgerEntry[] = [
      {
        timestamp: "2026-12-14T09:15:00.000Z", // Monday
        accountId: "codex-pro-2",
        accountLabel: '=HYPERLINK("http://evil","Codex")',
        provider: "openai",
        billingKind: "subscription",
        modelId: "gpt-5.3-codex",
        taskClass: "backend_implementation",
        promptTokens: 1000,
        completionTokens: 500,
        totalTokens: 1500,
        spilloverUrgency: 0.9,
        paceRatio: 2.4,
        rescuedSpillover: true,
        estimatedAvoidedPaygUsd: 0.012,
      },
      {
        timestamp: "2026-12-14T10:30:00.000Z", // Same day, next hour
        accountId: "gemini-pro-1",
        accountLabel: "  +CMD|' /C calc'!A0, \"quoted\"",
        provider: "google",
        billingKind: "subscription",
        modelId: "gemini-2.5-pro",
        taskClass: "multimodal_creative_review",
        promptTokens: 500,
        completionTokens: 500,
        totalTokens: 1000,
        spilloverUrgency: 0.85,
        paceRatio: 2.0,
        rescuedSpillover: true,
        estimatedAvoidedPaygUsd: 0.008,
      },
      {
        timestamp: "2026-12-21T08:00:00.000Z", // Next Monday (new ISO week)
        accountId: "claude-max-1",
        accountLabel: "@SUM(1+1)",
        provider: "anthropic",
        billingKind: "subscription",
        modelId: "claude-sonnet-4-6",
        taskClass: "adversarial_code_review",
        promptTokens: 400,
        completionTokens: 100,
        totalTokens: 500,
        spilloverUrgency: 0.3,
        paceRatio: 0.6,
        rescuedSpillover: false,
        estimatedAvoidedPaygUsd: 0.004,
      },
    ];

    const byDay = buildSpilloverTimeSeries(entries, { bucket: "day", nowMs: NOW });
    expect(byDay.totalBuckets).toBe(2);
    expect(byDay.buckets[0]).toMatchObject({
      bucketStart: "2026-12-14T00:00:00.000Z",
      requestCount: 2,
      rescuedRequestCount: 2,
      totalTokens: 2500,
      estimatedRescuedSpilloverUsd: 0.02,
    });

    const byHour = buildSpilloverTimeSeries(entries, { bucket: "hour", nowMs: NOW });
    expect(byHour.totalBuckets).toBe(3);

    const byWeek = buildSpilloverTimeSeries(entries, { bucket: "week", nowMs: NOW });
    expect(byWeek.totalBuckets).toBe(2);
    expect(byWeek.buckets[0]?.bucketStart).toBe("2026-12-14T00:00:00.000Z");
    expect(byWeek.buckets[1]?.bucketStart).toBe("2026-12-21T00:00:00.000Z");

    const firstEntry = entries[0];
    if (!firstEntry) throw new Error("Missing first entry");
    // Sunday across year boundary maps to prior Monday in previous year; NaN limitBuckets & invalid bucket guarded
    const yearEdge = buildSpilloverTimeSeries(
      [
        { ...firstEntry, timestamp: "2027-01-03T12:00:00.000Z" }, // Sunday -> Monday 2026-12-28
        { ...firstEntry, timestamp: "not-a-timestamp" },
      ],
      { bucket: "week", limitBuckets: Number.NaN, nowMs: NOW },
    );
    expect(yearEdge.totalBuckets).toBe(1);
    expect(yearEdge.buckets[0]?.bucketStart).toBe("2026-12-28T00:00:00.000Z");
    expect(buildSpilloverTimeSeries([], { bucket: "day", nowMs: NOW }).totalBuckets).toBe(0);
    expect(() =>
      buildSpilloverTimeSeries(entries, { bucket: "month" as unknown as "day", nowMs: NOW }),
    ).toThrow(/Invalid spillover time-series bucket/);

    const csv = exportSpilloverLedgerCsv([
      ...entries,
      { ...firstEntry, accountLabel: "\f=CMD|' /C calc'!A0" },
      { ...firstEntry, accountLabel: "\u00a0=HYPERLINK(1)" },
      { ...firstEntry, accountLabel: "\ufeff+1" },
    ]);
    const csvLines = csv.trim().split("\r\n");
    expect(csvLines).toHaveLength(7);
    expect(csvLines[0]).toContain("timestamp,accountId,accountLabel");
    // Formula-injection neutralization wraps leading =, +, @, control chars, NBSP, and BOM with leading single-quote
    expect(csvLines[1]).toContain(`"'=HYPERLINK(""http://evil"",""Codex"")"`);
    expect(csvLines[2]).toContain(`"'  +CMD|' /C calc'!A0, ""quoted"""`);
    expect(csvLines[3]).toContain("'@SUM(1+1)");
    expect(csvLines[4]).toContain("'\f=CMD|' /C calc'!A0");
    expect(csvLines[5]).toContain("'\u00a0=HYPERLINK(1)");
    expect(csvLines[6]).toContain("'\ufeff+1");

    // Untyped non-object elements in auditSpilloverLedger fail cleanly as malformed_entry (no TypeError)
    const badAudit = auditSpilloverLedger([
      null as unknown as SpilloverLedgerEntry,
      [] as unknown as SpilloverLedgerEntry,
    ]);
    expect(badAudit.valid).toBe(false);
    expect(badAudit.anomalyCount).toBe(2);
    expect(badAudit.anomalies.every((a) => a.kind === "malformed_entry")).toBe(true);

    // Prototype-safe fallback in getQuotaWindowDurationMs
    expect(
      getQuotaWindowDurationMs({
        kind: "constructor" as unknown as "burst_5h",
        remainingFraction: 0.5,
        windowDurationMs: 0,
        resetsAt: new Date(NOW + 3600_000).toISOString(),
      }),
    ).toBe(5 * 3_600_000);

    // Rolled-over window simulated drain advances resetsAt so subsequent stages see reduced headroom
    const pool = createDemoPool(NOW).slice(0, 1);
    const acc = pool[0];
    if (!acc) throw new Error("Missing demo account");
    acc.models = ["gpt-5.3-codex", "claude-opus-4-6"];
    acc.quota.windows = [
      {
        kind: "burst_5h",
        remainingFraction: 0.05,
        windowDurationMs: 5 * 3_600_000,
        resetsAt: new Date(NOW - 60_000).toISOString(), // already rolled over!
      },
    ];
    const plan = composeGoal("Ship backend API with tests", pool, {
      packId: "backend-cicd",
      nowMs: NOW,
    });
    expect(plan.nodes.length).toBeGreaterThanOrEqual(2);
    const firstBurst = plan.nodes[0]?.routing.selected?.windowUrgencies[0]?.remainingFraction;
    const secondBurst = plan.nodes[1]?.routing.selected?.windowUrgencies[0]?.remainingFraction;
    expect(firstBurst).toBe(1);
    expect(secondBurst).toBeDefined();
    expect(secondBurst as number).toBeLessThan(1);
  });
});
