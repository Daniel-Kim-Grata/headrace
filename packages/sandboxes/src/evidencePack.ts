import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as signDetached,
  verify as verifyDetached,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type SandboxLaunchSpec,
  type SandboxTier,
  resolveHeadraceHome,
  writeJsonAtomic,
} from "@headrace/core";

const MAX_KEY_FILE_BYTES = 8 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
// RFC 4648 §3.5 canonical base64 (zero unused trailing padding bits)
const CANONICAL_BASE64_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;
const EVIDENCE_SIGNING_DOMAIN = "headrace-evidence-manifest-v1\n";
const ALLOWED_MANIFEST_KEYS = new Set([
  "schemaVersion",
  "runId",
  "createdAt",
  "commitSha",
  "sandboxTier",
  "driver",
  "verdict",
  "exitCode",
  "durationMs",
  "command",
  "artifacts",
  "attestation",
]);
const ALLOWED_ARTIFACT_KEYS = new Set(["relativePath", "sizeBytes", "sha256"]);
const ALLOWED_ATTESTATION_KEYS = new Set([
  "algorithm",
  "keyId",
  "publicKeyPem",
  "signatureBase64",
  "signedAt",
]);

export type VerificationVerdict = "passed" | "failed" | "infra_error" | "timed_out";

export interface EvidenceArtifactEntry {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface EvidenceAttestation {
  algorithm: "ed25519";
  keyId: string;
  publicKeyPem: string;
  signatureBase64: string;
  signedAt: string;
}

export interface EvidenceSigningKeyPair {
  keyId: string;
  privateKeyPem: string;
  publicKeyPem: string;
  privateKeyPath?: string;
  publicKeyPath?: string;
}

export interface QaEvidenceManifest {
  schemaVersion: 1;
  runId: string;
  createdAt: string;
  commitSha?: string;
  sandboxTier: SandboxTier;
  driver: SandboxLaunchSpec["driver"];
  verdict: VerificationVerdict;
  exitCode: number | null;
  durationMs: number;
  command: string[];
  artifacts: EvidenceArtifactEntry[];
  attestation?: EvidenceAttestation;
}

export interface WriteEvidencePackInput {
  runId?: string;
  headraceHome?: string;
  commitSha?: string;
  sandboxTier: SandboxTier;
  driver: SandboxLaunchSpec["driver"];
  verdict: VerificationVerdict;
  exitCode: number | null;
  durationMs: number;
  command: string[];
  stdout: string;
  stderr: string;
  extraFiles?: Array<{ relativePath: string; content: string | Buffer }>;
  /** Sign `manifest.json` with an Ed25519 vault attestation key (default `true`). */
  sign?: boolean;
  /** Optional caller-provided Ed25519 private key PEM (overrides `$HEADRACE_HOME/vault/keys/evidence-signing.pem`). */
  signingKey?: { privateKeyPem: string; publicKeyPem?: string };
}

function assertNotSymlink(targetPath: string): void {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked evidence path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function assertSafeRelativePath(rel: string): string {
  const normalized = path.posix.normalize(rel.replace(/\\/g, "/"));
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized.includes("\0")
  ) {
    throw new Error(`Unsafe evidence artifact path: '${rel}'`);
  }
  return normalized;
}

function assertSafeRunId(runId: string): string {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(runId) || runId === "." || runId === "..") {
    throw new Error(`Unsafe runId: '${runId}'`);
  }
  return runId;
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Walks every intermediate component from `packDir` down to `relativePath`'s parent,
 * rejecting any symlink component and ensuring the realpath stays strictly within `packDir`.
 */
function ensureNoSymlinkSubdirs(packDir: string, relativePath: string, create: boolean): string {
  const realPack = fs.realpathSync(packDir);
  const parts = relativePath.split("/").filter(Boolean);
  const dirParts = parts.slice(0, -1);

  let current = packDir;
  for (const seg of dirParts) {
    current = path.join(current, seg);
    assertNotSymlink(current);
    if (create) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      assertNotSymlink(current);
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory()) {
        throw new Error(`Expected directory component in evidence pack: ${current}`);
      }
      try {
        fs.chmodSync(current, 0o700);
      } catch {
        // Ignore on filesystems without POSIX chmod.
      }
    } else {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Intermediate evidence component is not a real directory: ${seg}`);
      }
    }
    const realCurrent = fs.realpathSync(current);
    if (!realCurrent.startsWith(`${realPack}${path.sep}`)) {
      throw new Error(`Evidence directory escaped pack root: ${realCurrent}`);
    }
  }

  return path.join(current, parts[parts.length - 1] ?? "");
}

function writePrivateFile(packDir: string, relativePath: string, content: Buffer): void {
  const dest = ensureNoSymlinkSubdirs(packDir, relativePath, true);
  assertNotSymlink(dest);
  const fd = fs.openSync(
    dest,
    fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // Ignore on filesystems without POSIX fchmod.
    }
    fs.writeSync(fd, content, 0, content.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

type ReadFileModePolicy = "any" | "private_0600" | "no_group_other_write";

function hashRegularFileNoFollow(filePath: string): { sizeBytes: number; sha256: string } {
  assertNotSymlink(filePath);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${filePath}`);
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let totalBytes = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
      totalBytes += n;
    }
    return { sizeBytes: totalBytes, sha256: hash.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

function readRegularFileNoFollow(
  filePath: string,
  maxBytes?: number,
  modePolicy: ReadFileModePolicy = "any",
): Buffer {
  assertNotSymlink(filePath);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${filePath}`);
    }
    if (process.platform !== "win32" && modePolicy !== "any") {
      if (modePolicy === "private_0600" && (stat.mode & 0o077) !== 0) {
        throw new Error(
          `Private key file must not be accessible to group or others (chmod 600): ${filePath}`,
        );
      }
      if (modePolicy === "no_group_other_write" && (stat.mode & 0o022) !== 0) {
        throw new Error(`Public key file must not be writable by group or others: ${filePath}`);
      }
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
        throw new Error(`Key file is not owned by the current user: ${filePath}`);
      }
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new Error(`File exceeds ${maxBytes}-byte limit: ${filePath}`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxBytes ?? 64 * 1024)));
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new Error(`File exceeds ${maxBytes}-byte limit: ${filePath}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

function writeFileExclusiveHardlink(targetPath: string, content: string): boolean {
  const dir = path.dirname(targetPath);
  assertNotSymlink(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);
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

function writeFileAtomicReplace(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  assertNotSymlink(dir);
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
    fs.renameSync(tmpPath, targetPath);
    tmpCreated = false;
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
        // Ignore cleanup failure.
      }
    }
  }
}

/**
 * Computes the deterministic 16-hex SHA-256 fingerprint of an Ed25519 SPKI public key.
 */
export function computeEd25519KeyId(publicKey: string | KeyObject): string {
  const keyObj = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `Expected Ed25519 public key, received '${keyObj.asymmetricKeyType ?? "unknown"}'.`,
    );
  }
  const spkiDer = keyObj.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
}

/**
 * Loads or atomically generates the host's Ed25519 QA Evidence attestation keypair under
 * `$HEADRACE_HOME/vault/keys/evidence-signing.pem` (`0600`, `O_NOFOLLOW`).
 */
export function ensureEvidenceAttestationKey(headraceHome?: string): EvidenceSigningKeyPair {
  const home = resolveHeadraceHome(headraceHome);
  const vaultDir = path.join(home, "vault");
  const keysDir = path.join(vaultDir, "keys");
  for (const dir of [home, vaultDir, keysDir]) {
    assertNotSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNotSymlink(dir);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX chmod.
    }
  }

  const privateKeyPath = path.join(keysDir, "evidence-signing.pem");
  const publicKeyPath = path.join(keysDir, "evidence-signing.pub.pem");

  let privateKeyPem: string | null = null;
  try {
    privateKeyPem = readRegularFileNoFollow(
      privateKeyPath,
      MAX_KEY_FILE_BYTES,
      "private_0600",
    ).toString("utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (privateKeyPem === null) {
    const { privateKey } = generateKeyPairSync("ed25519");
    const generatedPrivPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    writeFileExclusiveHardlink(privateKeyPath, generatedPrivPem);
    privateKeyPem = readRegularFileNoFollow(
      privateKeyPath,
      MAX_KEY_FILE_BYTES,
      "private_0600",
    ).toString("utf8");
  }

  const privKeyObj = createPrivateKey(privateKeyPem);
  if (privKeyObj.asymmetricKeyType !== "ed25519") {
    throw new Error("Evidence signing key on disk is not an Ed25519 private key.");
  }
  const pubKeyObj = createPublicKey(privKeyObj);
  const publicKeyPem = pubKeyObj.export({ type: "spki", format: "pem" }).toString();
  const keyId = computeEd25519KeyId(pubKeyObj);

  try {
    const createdPub = writeFileExclusiveHardlink(publicKeyPath, publicKeyPem);
    if (!createdPub) {
      // Keep evidence-signing.pub.pem synchronized if evidence-signing.pem was rotated.
      let existingPubMatches = false;
      try {
        const existingPem = readRegularFileNoFollow(
          publicKeyPath,
          MAX_KEY_FILE_BYTES,
          "no_group_other_write",
        ).toString("utf8");
        existingPubMatches = existingPem.trim() === publicKeyPem.trim();
      } catch (readErr) {
        const code = (readErr as NodeJS.ErrnoException).code;
        if (code === "ELOOP" || /symlink|not a regular file/i.test(String(readErr))) {
          throw readErr;
        }
        existingPubMatches = false;
      }
      if (!existingPubMatches) {
        writeFileAtomicReplace(publicKeyPath, publicKeyPem);
      }
    }
  } catch (syncErr) {
    const code = (syncErr as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || /symlink|not a regular file/i.test(String(syncErr))) {
      throw syncErr;
    }
    // Private key remains authoritative if non-security public key sync fails.
  }

  return {
    keyId,
    privateKeyPem,
    publicKeyPem,
    privateKeyPath,
    publicKeyPath,
  };
}

/**
 * Reads the local trusted Ed25519 evidence attestation public key from
 * `$HEADRACE_HOME/vault/keys/evidence-signing.pub.pem` without generating a new key.
 */
export function readEvidencePublicKey(
  headraceHome?: string,
): { keyId: string; publicKeyPem: string; publicKeyPath: string } | null {
  const home = resolveHeadraceHome(headraceHome);
  const vaultDir = path.join(home, "vault");
  const keysDir = path.join(vaultDir, "keys");
  for (const dir of [home, vaultDir, keysDir]) {
    assertNotSymlink(dir);
  }
  const publicKeyPath = path.join(keysDir, "evidence-signing.pub.pem");
  try {
    const publicKeyPem = readRegularFileNoFollow(
      publicKeyPath,
      MAX_KEY_FILE_BYTES,
      "no_group_other_write",
    ).toString("utf8");
    const keyId = computeEd25519KeyId(publicKeyPem);
    return { keyId, publicKeyPem, publicKeyPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function canonicalEvidencePayloadBytes(manifest: QaEvidenceManifest, signedAt: string): Buffer {
  const payload = {
    schemaVersion: manifest.schemaVersion,
    runId: manifest.runId,
    createdAt: manifest.createdAt,
    signedAt,
    ...(manifest.commitSha !== undefined ? { commitSha: manifest.commitSha } : {}),
    sandboxTier: manifest.sandboxTier,
    driver: manifest.driver,
    verdict: manifest.verdict,
    exitCode: manifest.exitCode,
    durationMs: manifest.durationMs,
    command: manifest.command,
    artifacts: manifest.artifacts.map((a) => ({
      relativePath: a.relativePath,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
    })),
  };
  return Buffer.from(`${EVIDENCE_SIGNING_DOMAIN}${JSON.stringify(payload)}`, "utf8");
}

/**
 * Writes an immutable, SHA-256-indexed QA Evidence Pack under
 * `$HEADRACE_HOME/artifacts/<runId>/`.
 */
export function writeEvidencePack(input: WriteEvidencePackInput): {
  packDir: string;
  manifestPath: string;
  manifest: QaEvidenceManifest;
} {
  const runId = assertSafeRunId(input.runId ?? `run_${randomUUID().slice(0, 12)}`);
  const home = resolveHeadraceHome(input.headraceHome);
  const artifactsRoot = path.resolve(home, "artifacts");
  const packDir = path.resolve(artifactsRoot, runId);

  if (!packDir.startsWith(`${artifactsRoot}${path.sep}`)) {
    throw new Error(`Evidence pack directory escaped artifacts root: ${packDir}`);
  }

  for (const dir of [home, artifactsRoot, packDir]) {
    assertNotSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNotSymlink(dir);
  }

  const createdAt = new Date().toISOString();
  const consoleLines = [
    JSON.stringify({ stream: "stdout", capturedAt: createdAt, text: input.stdout }),
    JSON.stringify({ stream: "stderr", capturedAt: createdAt, text: input.stderr }),
  ];
  const filesToWrite: Array<{ relativePath: string; content: Buffer }> = [
    {
      relativePath: "console.ndjson",
      content: Buffer.from(`${consoleLines.join("\n")}\n`, "utf8"),
    },
  ];

  const seenFileKeys = new Set<string>(["console.ndjson", "manifest.json"]);
  const seenDirKeys = new Set<string>();

  for (const extra of input.extraFiles ?? []) {
    const safeRel = assertSafeRelativePath(extra.relativePath);
    const normKey = safeRel.toLowerCase();
    if (normKey === "manifest.json" || normKey === "console.ndjson") {
      throw new Error(`Reserved evidence artifact path: '${safeRel}'`);
    }
    if (seenFileKeys.has(normKey) || seenDirKeys.has(normKey)) {
      throw new Error(`Duplicate or colliding evidence artifact path: '${safeRel}'`);
    }
    const parts = normKey.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const prefix = parts.slice(0, i).join("/");
      if (seenFileKeys.has(prefix)) {
        throw new Error(`Evidence artifact directory collides with existing file: '${safeRel}'`);
      }
      seenDirKeys.add(prefix);
    }
    seenFileKeys.add(normKey);
    const buf = Buffer.isBuffer(extra.content) ? extra.content : Buffer.from(extra.content, "utf8");
    filesToWrite.push({ relativePath: safeRel, content: buf });
  }

  const artifacts: EvidenceArtifactEntry[] = [];
  for (const file of filesToWrite) {
    writePrivateFile(packDir, file.relativePath, file.content);
    artifacts.push({
      relativePath: file.relativePath,
      sizeBytes: file.content.byteLength,
      sha256: sha256Buffer(file.content),
    });
  }

  const manifest: QaEvidenceManifest = {
    schemaVersion: 1,
    runId,
    createdAt,
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
    sandboxTier: input.sandboxTier,
    driver: input.driver,
    verdict: input.verdict,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    command: [...input.command],
    artifacts,
  };

  if (input.sign !== false) {
    let privKeyObj: KeyObject;
    let pubKeyObj: KeyObject;
    if (input.signingKey) {
      privKeyObj = createPrivateKey(input.signingKey.privateKeyPem);
      if (privKeyObj.asymmetricKeyType !== "ed25519") {
        throw new Error("Custom evidence signingKey must be an Ed25519 private key.");
      }
      pubKeyObj = createPublicKey(privKeyObj);
      if (input.signingKey.publicKeyPem) {
        const expectedDer = pubKeyObj.export({ type: "spki", format: "der" });
        const providedDer = createPublicKey(input.signingKey.publicKeyPem).export({
          type: "spki",
          format: "der",
        });
        if (!expectedDer.equals(providedDer)) {
          throw new Error("Custom evidence signingKey publicKeyPem does not match privateKeyPem.");
        }
      }
    } else {
      const hostKey = ensureEvidenceAttestationKey(home);
      privKeyObj = createPrivateKey(hostKey.privateKeyPem);
      pubKeyObj = createPublicKey(privKeyObj);
    }
    const publicKeyPem = pubKeyObj.export({ type: "spki", format: "pem" }).toString();
    const keyId = computeEd25519KeyId(pubKeyObj);
    const sig = signDetached(null, canonicalEvidencePayloadBytes(manifest, createdAt), privKeyObj);
    manifest.attestation = {
      algorithm: "ed25519",
      keyId,
      publicKeyPem,
      signatureBase64: sig.toString("base64"),
      signedAt: createdAt,
    };
  }

  const manifestPath = path.join(packDir, "manifest.json");
  writeJsonAtomic(manifestPath, manifest);

  return { packDir, manifestPath, manifest };
}

export interface EvidenceVerificationOptions {
  /** Require a valid Ed25519 attestation verified against a caller-trusted key (default `false`). */
  requireSigned?: boolean;
  /** Explicit allowlist of trusted Ed25519 public keys (SPKI PEM). */
  trustedPublicKeysPem?: string[];
  /** Optional Headrace home directory from which `$HEADRACE_HOME/vault/keys/evidence-signing.pub.pem` is trusted. */
  headraceHome?: string;
}

export interface EvidenceVerificationResult {
  valid: boolean;
  signed: boolean;
  signatureVerified: boolean;
  trustedSigner: boolean;
  keyId?: string;
  manifest?: QaEvidenceManifest;
  errors: string[];
}

/**
 * Re-hashes every file declared in `manifest.json` using O_NOFOLLOW and
 * component-by-component intermediate symlink verification, and verifies any
 * Ed25519 attestation signature against caller-trusted public keys.
 */
export function verifyEvidencePack(
  packDir: string,
  options: EvidenceVerificationOptions = {},
): EvidenceVerificationResult {
  const resolvedPack = path.resolve(packDir);
  const errors: string[] = [];

  let realPack: string;
  try {
    assertNotSymlink(resolvedPack);
    const stat = fs.lstatSync(resolvedPack);
    if (!stat.isDirectory()) {
      return {
        valid: false,
        signed: false,
        signatureVerified: false,
        trustedSigner: false,
        errors: ["Evidence pack path is not a directory."],
      };
    }
    realPack = fs.realpathSync(resolvedPack);
  } catch (err) {
    return {
      valid: false,
      signed: false,
      signatureVerified: false,
      trustedSigner: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const manifestPath = path.join(resolvedPack, "manifest.json");
  let manifest: QaEvidenceManifest;
  try {
    const raw = readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES).toString("utf8");
    manifest = JSON.parse(raw) as QaEvidenceManifest;
  } catch (err) {
    return {
      valid: false,
      signed: false,
      signatureVerified: false,
      trustedSigner: false,
      errors: [`Failed to read manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (
    !manifest ||
    typeof manifest !== "object" ||
    Array.isArray(manifest) ||
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.artifacts)
  ) {
    return {
      valid: false,
      signed: false,
      signatureVerified: false,
      trustedSigner: false,
      errors: ["Invalid manifest schema."],
    };
  }

  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      errors.push(`Unexpected unauthenticated manifest field '${key}'.`);
    }
  }
  if (
    typeof manifest.runId !== "string" ||
    !manifest.runId.trim() ||
    typeof manifest.createdAt !== "string" ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    (manifest.commitSha !== undefined && typeof manifest.commitSha !== "string") ||
    typeof manifest.sandboxTier !== "string" ||
    typeof manifest.driver !== "string" ||
    typeof manifest.verdict !== "string" ||
    (manifest.exitCode !== null && typeof manifest.exitCode !== "number") ||
    typeof manifest.durationMs !== "number" ||
    !Number.isFinite(manifest.durationMs) ||
    !Array.isArray(manifest.command) ||
    !manifest.command.every((c) => typeof c === "string")
  ) {
    errors.push("Manifest contains invalid or missing required metadata fields.");
  }

  let artifactsStructureValid = true;
  for (let i = 0; i < manifest.artifacts.length; i += 1) {
    const entry = manifest.artifacts[i] as unknown;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      artifactsStructureValid = false;
      errors.push(`Invalid artifact entry at index ${i}: expected object.`);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!ALLOWED_ARTIFACT_KEYS.has(k)) {
        artifactsStructureValid = false;
        errors.push(`Unexpected unauthenticated artifact field '${k}' at index ${i}.`);
      }
    }
    if (
      typeof rec.relativePath !== "string" ||
      typeof rec.sizeBytes !== "number" ||
      !Number.isFinite(rec.sizeBytes) ||
      rec.sizeBytes < 0 ||
      typeof rec.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(rec.sha256)
    ) {
      artifactsStructureValid = false;
      errors.push(`Malformed artifact descriptor at index ${i}.`);
      continue;
    }

    let safeRel: string;
    try {
      safeRel = assertSafeRelativePath(rec.relativePath);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    try {
      const target = ensureNoSymlinkSubdirs(resolvedPack, safeRel, false);
      assertNotSymlink(target);
      const realTarget = fs.realpathSync(target);
      if (!realTarget.startsWith(`${realPack}${path.sep}`)) {
        errors.push(`Artifact escapes pack directory: ${rec.relativePath}`);
        continue;
      }

      const { sizeBytes: actualSize, sha256: actualHash } = hashRegularFileNoFollow(target);
      if (actualSize !== rec.sizeBytes) {
        errors.push(
          `Size mismatch for ${rec.relativePath}: expected ${rec.sizeBytes}, got ${actualSize}`,
        );
      }
      if (actualHash !== rec.sha256) {
        errors.push(
          `SHA-256 mismatch for ${rec.relativePath}: expected ${rec.sha256}, got ${actualHash}`,
        );
      }
    } catch (err) {
      errors.push(
        `Invalid or unreadable artifact ${rec.relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Verify cryptographic Ed25519 attestation if present or required.
  // Passing an explicit trustedPublicKeysPem allowlist always requires a valid trusted
  // signature so deleting "attestation" cannot downgrade verification to PASS.
  let signed = false;
  let signatureVerified = false;
  let trustedSigner = false;
  let keyId: string | undefined;

  const effectiveRequireSigned =
    options.requireSigned === true || options.trustedPublicKeysPem !== undefined;
  const hasTrustConfig =
    options.trustedPublicKeysPem !== undefined || options.headraceHome !== undefined;
  const trustedKeys = new Map<string, KeyObject>();

  if (options.trustedPublicKeysPem !== undefined) {
    for (const pem of options.trustedPublicKeysPem) {
      try {
        const keyObj = createPublicKey(pem);
        const id = computeEd25519KeyId(keyObj);
        trustedKeys.set(id, keyObj);
      } catch (err) {
        errors.push(
          `Invalid trusted public key PEM: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else if (options.headraceHome !== undefined) {
    try {
      const localKey = readEvidencePublicKey(options.headraceHome);
      if (localKey) {
        trustedKeys.set(localKey.keyId, createPublicKey(localKey.publicKeyPem));
      }
    } catch (err) {
      errors.push(
        `Failed to load local vault attestation public key: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let verifiedCanonicalPublicKeyPem: string | undefined;
  if (manifest.attestation !== undefined) {
    const att = manifest.attestation as unknown as Record<string, unknown>;
    const hasUnexpectedAttKey =
      Boolean(att) &&
      typeof att === "object" &&
      !Array.isArray(att) &&
      Object.keys(att).some((k) => !ALLOWED_ATTESTATION_KEYS.has(k));
    if (
      !att ||
      typeof att !== "object" ||
      Array.isArray(att) ||
      hasUnexpectedAttKey ||
      att.algorithm !== "ed25519" ||
      typeof att.keyId !== "string" ||
      !/^[0-9a-f]{16}$/.test(att.keyId) ||
      typeof att.publicKeyPem !== "string" ||
      !att.publicKeyPem.trim() ||
      typeof att.signatureBase64 !== "string" ||
      !att.signatureBase64 ||
      !CANONICAL_BASE64_REGEX.test(att.signatureBase64) ||
      typeof att.signedAt !== "string" ||
      !Number.isFinite(Date.parse(att.signedAt))
    ) {
      errors.push("Invalid manifest attestation schema.");
    } else if (!artifactsStructureValid) {
      signed = true;
      keyId = att.keyId;
      errors.push("Cannot verify attestation over malformed manifest artifacts.");
    } else {
      signed = true;
      keyId = att.keyId;
      const normalizedAttPem = att.publicKeyPem.replace(/\r\n/g, "\n").trim();
      const sigBuf = Buffer.from(att.signatureBase64, "base64");
      let payloadBytes: Buffer | null = null;
      try {
        payloadBytes = canonicalEvidencePayloadBytes(manifest, att.signedAt);
      } catch (err) {
        errors.push(
          `Failed to canonicalize manifest for signature verification: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (!payloadBytes) {
        // Canonicalization failure already recorded.
      } else if (sigBuf.byteLength !== 64) {
        errors.push(
          `Invalid Ed25519 signature byte length: expected 64, got ${sigBuf.byteLength}.`,
        );
      } else if (hasTrustConfig) {
        const trustedKey = trustedKeys.get(att.keyId);
        if (!trustedKey) {
          errors.push(`Attestation keyId '${att.keyId}' is not in the trusted signer key set.`);
        } else {
          let embeddedKeyMismatch = false;
          try {
            const trustedCanonicalPem = trustedKey
              .export({ type: "spki", format: "pem" })
              .toString()
              .replace(/\r\n/g, "\n")
              .trim();
            if (normalizedAttPem !== trustedCanonicalPem) {
              embeddedKeyMismatch = true;
              errors.push(
                "Embedded attestation publicKeyPem does not exactly match canonical trusted signer SPKI PEM.",
              );
            }
          } catch {
            embeddedKeyMismatch = true;
            errors.push("Embedded attestation publicKeyPem is malformed.");
          }
          if (!embeddedKeyMismatch) {
            const ok = verifyDetached(null, payloadBytes, trustedKey, sigBuf);
            if (ok) {
              signatureVerified = true;
              trustedSigner = true;
              verifiedCanonicalPublicKeyPem = `${trustedKey.export({ type: "spki", format: "pem" }).toString().replace(/\r\n/g, "\n").trim()}\n`;
            } else {
              errors.push(
                `Attestation Ed25519 signature verification failed for key '${att.keyId}'.`,
              );
            }
          }
        }
      } else if (effectiveRequireSigned) {
        errors.push(
          "Signed attestation verification (requireSigned=true) requires trustedPublicKeysPem or headraceHome.",
        );
      } else {
        // Self-consistency check against embedded public key when caller provided no external trust anchor.
        try {
          const embeddedKey = createPublicKey(att.publicKeyPem);
          const embeddedId = computeEd25519KeyId(embeddedKey);
          const embeddedCanonicalPem = embeddedKey
            .export({ type: "spki", format: "pem" })
            .toString()
            .replace(/\r\n/g, "\n")
            .trim();
          if (normalizedAttPem !== embeddedCanonicalPem) {
            errors.push(
              "Embedded attestation publicKeyPem contains non-canonical or unauthenticated content.",
            );
          } else if (embeddedId !== att.keyId) {
            errors.push(
              `Manifest attestation keyId '${att.keyId}' does not match embedded public key '${embeddedId}'.`,
            );
          } else if (verifyDetached(null, payloadBytes, embeddedKey, sigBuf)) {
            signatureVerified = true;
            verifiedCanonicalPublicKeyPem = `${embeddedCanonicalPem}\n`;
          } else {
            errors.push("Manifest attestation Ed25519 signature verification failed.");
          }
        } catch (err) {
          errors.push(
            `Failed to verify embedded attestation key: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } else if (effectiveRequireSigned) {
    errors.push(
      options.trustedPublicKeysPem !== undefined
        ? "Evidence pack is unsigned (trusted public key verification requires a valid Ed25519 attestation)."
        : "Evidence pack is unsigned (requireSigned=true).",
    );
  }

  const cleanManifest: QaEvidenceManifest | undefined =
    errors.length === 0
      ? {
          schemaVersion: 1,
          runId: manifest.runId,
          createdAt: manifest.createdAt,
          ...(manifest.commitSha !== undefined ? { commitSha: manifest.commitSha } : {}),
          sandboxTier: manifest.sandboxTier,
          driver: manifest.driver,
          verdict: manifest.verdict,
          exitCode: manifest.exitCode,
          durationMs: manifest.durationMs,
          command: [...manifest.command],
          artifacts: manifest.artifacts.map((a) => ({
            relativePath: a.relativePath,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
          })),
          ...(manifest.attestation && verifiedCanonicalPublicKeyPem
            ? {
                attestation: {
                  algorithm: "ed25519" as const,
                  keyId: manifest.attestation.keyId,
                  publicKeyPem: verifiedCanonicalPublicKeyPem,
                  signatureBase64: manifest.attestation.signatureBase64,
                  signedAt: manifest.attestation.signedAt,
                },
              }
            : {}),
        }
      : undefined;

  return {
    valid: errors.length === 0,
    signed,
    signatureVerified,
    trustedSigner,
    ...(keyId ? { keyId } : {}),
    ...(cleanManifest ? { manifest: cleanManifest } : {}),
    errors,
  };
}
