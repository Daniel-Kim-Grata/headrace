import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertNotSymlink,
  ensurePrivateDir,
  resolveHeadraceHome,
  writeJsonAtomic,
} from "./store.js";
import { withVaultLock } from "./vaultLock.js";

export const HEADRACE_VAULT_KEY_ENV = "HEADRACE_VAULT_KEY";

const MASTER_KEY_BYTES = 32;
const HKDF_SALT_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
export const MAX_SECRET_PLAINTEXT_BYTES = 47 * 1024; // 47 KiB (base64 + JSON envelope always fits under 64 KiB cap)
const MAX_SECRET_FILE_BYTES = 64 * 1024; // 64 KiB
const MAX_TOKEN_FILE_BYTES = 4096;
const SAFE_SECRET_NAME_REGEX = /^[a-zA-Z0-9._-]{1,80}$/;
// RFC 4648 §3.5 canonical base64 (zero unused trailing padding bits)
const CANONICAL_BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

export interface VaultEnvelopeV1 {
  schemaVersion: 1;
  algorithm: "aes-256-gcm";
  kdf: "hkdf-sha256";
  keyId: string;
  saltBase64: string;
  ivBase64: string;
  tagBase64: string;
  ciphertextBase64: string;
}

export interface VaultSecretMetadata {
  name: string;
  keyId: string;
  updatedAt: string;
}

export interface GatewayTokenInfo {
  tokenPath: string;
  token: string;
  created: boolean;
}

export interface VaultSecretOptions {
  headraceHome?: string;
  masterKey?: Buffer;
}

export function assertSafeSecretName(name: string): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed || trimmed === "." || trimmed === ".." || !SAFE_SECRET_NAME_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid vault secret name '${String(name)}': must match [a-zA-Z0-9._-]{1,80} and not be '.' or '..'.`,
    );
  }
  return trimmed;
}

export function computeVaultKeyId(masterKey: Buffer): string {
  if (!Buffer.isBuffer(masterKey) || masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Vault master key must be exactly ${MASTER_KEY_BYTES} bytes.`);
  }
  return createHash("sha256")
    .update("headrace-vault-keyid-v1:")
    .update(masterKey)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Parses a 32-byte master key from either 64 hex characters or `base64:<encoded>`.
 * Fails closed on any malformed input.
 */
export function parseVaultMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  if (trimmed.startsWith("base64:")) {
    const b64 = trimmed.slice(7).trim();
    if (!b64 || !CANONICAL_BASE64_REGEX.test(b64)) {
      throw new Error("Invalid HEADRACE_VAULT_KEY base64 encoding.");
    }
    const decoded = Buffer.from(b64, "base64");
    if (decoded.byteLength !== MASTER_KEY_BYTES) {
      throw new Error(
        `HEADRACE_VAULT_KEY base64 payload must decode to ${MASTER_KEY_BYTES} bytes (got ${decoded.byteLength}).`,
      );
    }
    return decoded;
  }
  throw new Error(
    "Invalid HEADRACE_VAULT_KEY format: expected 64 hex characters or 'base64:<32-byte-key>'.",
  );
}

function deriveVaultSubkey(masterKey: Buffer, salt: Buffer, aad: string): Buffer {
  const info = Buffer.from(`headrace-vault-v1:${aad}`, "utf8");
  const derived = hkdfSync("sha256", masterKey, salt, info, MASTER_KEY_BYTES);
  return Buffer.from(derived);
}

/**
 * Encrypts `plaintext` into a v1 authenticated AES-256-GCM envelope whose derived
 * subkey and GCM AAD are cryptographically bound to `aad`.
 */
export function sealVaultEnvelope(
  plaintext: string | Buffer,
  masterKey: Buffer,
  aad: string,
): VaultEnvelopeV1 {
  if (!Buffer.isBuffer(masterKey) || masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Vault master key must be exactly ${MASTER_KEY_BYTES} bytes.`);
  }
  const cleanAad = typeof aad === "string" ? aad.trim() : "";
  if (!cleanAad) {
    throw new Error("Vault envelope AAD must be a non-empty string.");
  }

  const salt = randomBytes(HKDF_SALT_BYTES);
  const iv = randomBytes(GCM_IV_BYTES);
  const subkey = deriveVaultSubkey(masterKey, salt, cleanAad);
  const aadBuf = Buffer.from(`headrace-vault-v1:${cleanAad}`, "utf8");
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, "utf8");

  const cipher = createCipheriv("aes-256-gcm", subkey, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aadBuf);
  const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    schemaVersion: 1,
    algorithm: "aes-256-gcm",
    kdf: "hkdf-sha256",
    keyId: computeVaultKeyId(masterKey),
    saltBase64: salt.toString("base64"),
    ivBase64: iv.toString("base64"),
    tagBase64: tag.toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
  };
}

function decodeExactBase64(b64: unknown, expectedBytes: number, label: string): Buffer {
  if (typeof b64 !== "string" || !b64 || !CANONICAL_BASE64_REGEX.test(b64)) {
    throw new Error(`Vault envelope has invalid '${label}'.`);
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.byteLength !== expectedBytes) {
    throw new Error(`Vault envelope '${label}' must be ${expectedBytes} bytes.`);
  }
  return buf;
}

/**
 * Authenticates and decrypts a v1 AES-256-GCM vault envelope.
 * Fails closed on wrong master key, mismatched AAD, or any tampered byte.
 */
export function openVaultEnvelope(
  envelope: VaultEnvelopeV1,
  masterKey: Buffer,
  aad: string,
): Buffer {
  if (!Buffer.isBuffer(masterKey) || masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Vault master key must be exactly ${MASTER_KEY_BYTES} bytes.`);
  }
  const cleanAad = typeof aad === "string" ? aad.trim() : "";
  if (!cleanAad) {
    throw new Error("Vault envelope AAD must be a non-empty string.");
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Invalid vault envelope: expected JSON object.");
  }
  if (
    envelope.schemaVersion !== 1 ||
    envelope.algorithm !== "aes-256-gcm" ||
    envelope.kdf !== "hkdf-sha256"
  ) {
    throw new Error("Unsupported or corrupted vault envelope header.");
  }
  if (typeof envelope.keyId !== "string" || !/^[0-9a-f]{16}$/.test(envelope.keyId)) {
    throw new Error("Invalid vault envelope keyId.");
  }
  const expectedKeyId = computeVaultKeyId(masterKey);
  if (!timingSafeEqual(Buffer.from(envelope.keyId, "utf8"), Buffer.from(expectedKeyId, "utf8"))) {
    throw new Error(
      `Vault master key mismatch: envelope encrypted with key '${envelope.keyId}', active key is '${expectedKeyId}'.`,
    );
  }
  if (
    typeof envelope.ciphertextBase64 !== "string" ||
    !CANONICAL_BASE64_REGEX.test(envelope.ciphertextBase64)
  ) {
    throw new Error("Vault envelope has invalid ciphertext.");
  }

  const salt = decodeExactBase64(envelope.saltBase64, HKDF_SALT_BYTES, "saltBase64");
  const iv = decodeExactBase64(envelope.ivBase64, GCM_IV_BYTES, "ivBase64");
  const tag = decodeExactBase64(envelope.tagBase64, GCM_TAG_BYTES, "tagBase64");
  const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");

  const subkey = deriveVaultSubkey(masterKey, salt, cleanAad);
  const aadBuf = Buffer.from(`headrace-vault-v1:${cleanAad}`, "utf8");
  const decipher = createDecipheriv("aes-256-gcm", subkey, iv, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(aadBuf);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Vault envelope authentication failed (wrong AAD or tampered ciphertext).");
  }
}

function readRegularUtf8Bounded(filePath: string, maxBytes: number): string | null {
  assertNotSymlink(filePath);
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular vault file: ${filePath}`);
    }
    if (process.platform !== "win32") {
      if ((stat.mode & 0o077) !== 0) {
        throw new Error(
          `Vault file must not be accessible to group or others (chmod 600): ${filePath}`,
        );
      }
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new Error(`Vault file is not owned by the current user: ${filePath}`);
      }
    }
    if (stat.size > maxBytes) {
      throw new Error(`Vault file exceeds ${maxBytes}-byte safety limit: ${filePath}`);
    }
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function writeExclusivePrivateFile(targetPath: string, content: string): boolean {
  const dir = path.dirname(targetPath);
  ensurePrivateDir(dir);
  assertNotSymlink(targetPath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID()}`,
  );
  let fd: number | undefined;
  let tmpCreated = false;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    tmpCreated = true;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, content, undefined, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.linkSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return false;
      }
      throw err;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup race.
      }
    }
  }
}

function vaultPaths(headraceHome?: string): {
  homeDir: string;
  vaultDir: string;
  keysDir: string;
  secretsDir: string;
  locksDir: string;
  masterKeyPath: string;
  gatewayTokenPath: string;
} {
  const homeDir = resolveHeadraceHome(headraceHome);
  const vaultDir = path.join(homeDir, "vault");
  const keysDir = path.join(vaultDir, "keys");
  const secretsDir = path.join(vaultDir, "secrets");
  const locksDir = path.join(vaultDir, "locks");
  return {
    homeDir,
    vaultDir,
    keysDir,
    secretsDir,
    locksDir,
    masterKeyPath: path.join(keysDir, "master.key"),
    gatewayTokenPath: path.join(vaultDir, "gateway.token"),
  };
}

function ensureVaultTree(paths: ReturnType<typeof vaultPaths>): void {
  ensurePrivateDir(paths.homeDir);
  ensurePrivateDir(paths.vaultDir);
  ensurePrivateDir(paths.keysDir);
  ensurePrivateDir(paths.secretsDir);
  ensurePrivateDir(paths.locksDir);
}

/**
 * Synchronously reads the active 32-byte vault master key from `HEADRACE_VAULT_KEY`
 * or `$HEADRACE_HOME/vault/keys/master.key`. Returns `null` if no master key exists yet.
 */
export function readVaultMasterKeySync(headraceHome?: string): Buffer | null {
  const envVal = process.env[HEADRACE_VAULT_KEY_ENV];
  if (envVal !== undefined && envVal.trim() !== "") {
    return parseVaultMasterKey(envVal);
  }
  const paths = vaultPaths(headraceHome);
  for (const dir of [paths.homeDir, paths.vaultDir, paths.keysDir]) {
    assertNotSymlink(dir);
  }
  const raw = readRegularUtf8Bounded(paths.masterKeyPath, MAX_TOKEN_FILE_BYTES);
  if (raw === null) return null;
  return parseVaultMasterKey(raw);
}

/**
 * Loads or atomically initializes the 32-byte vault master key (`0600`, `O_NOFOLLOW`,
 * cross-process locked) unless overridden by `HEADRACE_VAULT_KEY`.
 */
export async function ensureVaultMasterKey(headraceHome?: string): Promise<Buffer> {
  const envVal = process.env[HEADRACE_VAULT_KEY_ENV];
  if (envVal !== undefined && envVal.trim() !== "") {
    return parseVaultMasterKey(envVal);
  }
  const paths = vaultPaths(headraceHome);
  ensureVaultTree(paths);
  return withVaultLock(
    paths.locksDir,
    "vault-master-key",
    async () => {
      const existing = readRegularUtf8Bounded(paths.masterKeyPath, MAX_TOKEN_FILE_BYTES);
      if (existing !== null) {
        return parseVaultMasterKey(existing);
      }
      const fresh = randomBytes(MASTER_KEY_BYTES);
      writeExclusivePrivateFile(paths.masterKeyPath, `${fresh.toString("hex")}\n`);
      const persisted = readRegularUtf8Bounded(paths.masterKeyPath, MAX_TOKEN_FILE_BYTES);
      if (persisted === null) {
        throw new Error(`Failed to persist vault master key at ${paths.masterKeyPath}`);
      }
      return parseVaultMasterKey(persisted);
    },
    { timeoutMs: 10_000 },
  );
}

function buildSecretLockKey(safeName: string): string {
  const normalized = safeName.toLowerCase();
  const prefix = normalized.slice(0, 36);
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `vault-sec-${prefix}-${digest}`;
}

/**
 * Encrypts and atomically persists a named secret under `$HEADRACE_HOME/vault/secrets/<name>.enc.json`
 * using AES-256-GCM + HKDF-SHA256 bound to AAD `secret:<name>`.
 */
export async function saveVaultSecret(
  name: string,
  secretValue: string,
  options: VaultSecretOptions = {},
): Promise<VaultSecretMetadata> {
  const safeName = assertSafeSecretName(name);
  if (typeof secretValue !== "string" || !secretValue.trim()) {
    throw new Error("Vault secret value must be a non-empty string.");
  }
  if (Buffer.byteLength(secretValue, "utf8") > MAX_SECRET_PLAINTEXT_BYTES) {
    throw new Error(`Vault secret value exceeds ${MAX_SECRET_PLAINTEXT_BYTES}-byte limit.`);
  }
  const paths = vaultPaths(options.headraceHome);
  ensureVaultTree(paths);

  const masterKey = options.masterKey ?? (await ensureVaultMasterKey(options.headraceHome));
  const secretPath = path.join(paths.secretsDir, `${safeName}.enc.json`);

  return withVaultLock(
    paths.locksDir,
    buildSecretLockKey(safeName),
    async () => {
      // On a case-insensitive disk "Work" and "work" would be one file, bound to one of the names.
      // A secret that already has this exact name can still be replaced.
      const saved = listVaultSecrets(options.headraceHome).map((s) => s.name);
      const clash = saved.find((n) => n.toLowerCase() === safeName.toLowerCase());
      if (clash && !saved.includes(safeName)) {
        throw new Error(
          `Vault secret '${clash}' already exists. Choose a name that differs by more than case.`,
        );
      }
      const envelope = sealVaultEnvelope(secretValue, masterKey, `secret:${safeName}`);
      const updatedAt = new Date().toISOString();
      const record = {
        ...envelope,
        updatedAt,
      };
      if (Buffer.byteLength(JSON.stringify(record, null, 2), "utf8") + 1 > MAX_SECRET_FILE_BYTES) {
        throw new Error(
          `Encrypted vault secret envelope exceeds ${MAX_SECRET_FILE_BYTES}-byte storage limit.`,
        );
      }
      writeJsonAtomic(secretPath, record);
      return {
        name: safeName,
        keyId: envelope.keyId,
        updatedAt,
      };
    },
    { timeoutMs: 10_000 },
  );
}

/**
 * Synchronously loads and decrypts a named secret from `$HEADRACE_HOME/vault/secrets/<name>.enc.json`.
 * Returns `null` if the secret does not exist; throws on tampering, symlink, or key mismatch.
 */
export function loadVaultSecret(name: string, options: VaultSecretOptions = {}): string | null {
  const safeName = assertSafeSecretName(name);
  const paths = vaultPaths(options.headraceHome);
  for (const dir of [paths.homeDir, paths.vaultDir, paths.secretsDir]) {
    assertNotSymlink(dir);
  }
  const secretPath = path.join(paths.secretsDir, `${safeName}.enc.json`);
  const raw = readRegularUtf8Bounded(secretPath, MAX_SECRET_FILE_BYTES);
  if (raw === null) return null;

  const masterKey = options.masterKey ?? readVaultMasterKeySync(options.headraceHome);
  if (!masterKey) {
    throw new Error(
      `Vault secret '${safeName}' exists but no vault master key is available (set ${HEADRACE_VAULT_KEY_ENV} or restore master.key).`,
    );
  }
  const parsed = JSON.parse(raw) as VaultEnvelopeV1;
  return openVaultEnvelope(parsed, masterKey, `secret:${safeName}`).toString("utf8");
}

/**
 * Deletes an encrypted vault secret by name. Returns `true` if deleted, `false` if absent.
 */
export async function deleteVaultSecret(
  name: string,
  options: Pick<VaultSecretOptions, "headraceHome"> = {},
): Promise<boolean> {
  const safeName = assertSafeSecretName(name);
  const paths = vaultPaths(options.headraceHome);
  ensureVaultTree(paths);
  const secretPath = path.join(paths.secretsDir, `${safeName}.enc.json`);

  return withVaultLock(
    paths.locksDir,
    buildSecretLockKey(safeName),
    async () => {
      assertNotSymlink(secretPath);
      try {
        fs.unlinkSync(secretPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw err;
      }
    },
    { timeoutMs: 10_000 },
  );
}

/**
 * Lists stored encrypted secret metadata (`name`, `keyId`, `updatedAt`) without ever
 * decrypting or exposing secret values.
 */
export function listVaultSecrets(headraceHome?: string): VaultSecretMetadata[] {
  const paths = vaultPaths(headraceHome);
  for (const dir of [paths.homeDir, paths.vaultDir, paths.secretsDir]) {
    assertNotSymlink(dir);
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(paths.secretsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const out: VaultSecretMetadata[] = [];
  for (const file of entries.sort()) {
    if (!file.endsWith(".enc.json")) continue;
    const rawName = file.slice(0, -".enc.json".length);
    let safeName: string;
    try {
      safeName = assertSafeSecretName(rawName);
    } catch {
      continue;
    }
    try {
      const raw = readRegularUtf8Bounded(path.join(paths.secretsDir, file), MAX_SECRET_FILE_BYTES);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { keyId?: unknown; updatedAt?: unknown };
      out.push({
        name: safeName,
        keyId: typeof parsed.keyId === "string" ? parsed.keyId : "unknown",
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      });
    } catch {
      // Skip unreadable/corrupt entries during metadata listing.
    }
  }
  return out;
}

/**
 * Ensures a per-install `0600` 256-bit hex gateway auth token file exists at
 * `$HEADRACE_HOME/vault/gateway.token`, creating it atomically under cross-process
 * VaultLock if absent. Never exposes the token via CLI argv.
 */
export async function ensureGatewayTokenFile(headraceHome?: string): Promise<GatewayTokenInfo> {
  const paths = vaultPaths(headraceHome);
  ensureVaultTree(paths);
  return withVaultLock(
    paths.locksDir,
    "vault-gateway-token",
    async () => {
      const existing = readRegularUtf8Bounded(paths.gatewayTokenPath, MAX_TOKEN_FILE_BYTES);
      if (existing !== null) {
        const token = existing.trim();
        if (!/^[\x21-\x7e]{32,}$/.test(token)) {
          throw new Error(
            `Gateway token file ${paths.gatewayTokenPath} must contain a single-line printable ASCII token (>= 32 chars); remove or replace it.`,
          );
        }
        return { tokenPath: paths.gatewayTokenPath, token, created: false };
      }
      const freshToken = randomBytes(32).toString("hex");
      const created = writeExclusivePrivateFile(paths.gatewayTokenPath, `${freshToken}\n`);
      const persisted = readRegularUtf8Bounded(paths.gatewayTokenPath, MAX_TOKEN_FILE_BYTES);
      if (!persisted || !/^[\x21-\x7e]{32,}$/.test(persisted.trim())) {
        throw new Error(`Failed to persist gateway token at ${paths.gatewayTokenPath}`);
      }
      return { tokenPath: paths.gatewayTokenPath, token: persisted.trim(), created };
    },
    { timeoutMs: 10_000 },
  );
}
