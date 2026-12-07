import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type SandboxLaunchSpec,
  type SandboxTier,
  resolveHeadraceHome,
  writeJsonAtomic,
} from "@headrace/core";

export type VerificationVerdict = "passed" | "failed" | "infra_error" | "timed_out";

export interface EvidenceArtifactEntry {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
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

function writePrivateFile(filePath: string, content: Buffer): void {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertNotSymlink(parent);
  assertNotSymlink(filePath);
  const fd = fs.openSync(
    filePath,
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

  for (const extra of input.extraFiles ?? []) {
    const safeRel = assertSafeRelativePath(extra.relativePath);
    if (safeRel === "manifest.json" || safeRel === "console.ndjson") {
      throw new Error(`Reserved evidence artifact path: '${safeRel}'`);
    }
    const buf = Buffer.isBuffer(extra.content) ? extra.content : Buffer.from(extra.content, "utf8");
    filesToWrite.push({ relativePath: safeRel, content: buf });
  }

  const artifacts: EvidenceArtifactEntry[] = [];
  for (const file of filesToWrite) {
    const dest = path.resolve(packDir, file.relativePath);
    if (!dest.startsWith(`${packDir}${path.sep}`)) {
      throw new Error(`Artifact destination escaped packDir: ${dest}`);
    }
    writePrivateFile(dest, file.content);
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
    commitSha: input.commitSha,
    sandboxTier: input.sandboxTier,
    driver: input.driver,
    verdict: input.verdict,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    command: [...input.command],
    artifacts,
  };

  const manifestPath = path.join(packDir, "manifest.json");
  writeJsonAtomic(manifestPath, manifest);

  return { packDir, manifestPath, manifest };
}

export interface EvidenceVerificationResult {
  valid: boolean;
  manifest?: QaEvidenceManifest;
  errors: string[];
}

/**
 * Re-hashes every file declared in `manifest.json` to cryptographically prove
 * the QA Evidence Pack has not been modified, truncated, or symlink-substituted.
 */
export function verifyEvidencePack(packDir: string): EvidenceVerificationResult {
  const resolvedPack = path.resolve(packDir);
  const errors: string[] = [];

  try {
    assertNotSymlink(resolvedPack);
  } catch (err) {
    return { valid: false, errors: [err instanceof Error ? err.message : String(err)] };
  }

  const manifestPath = path.join(resolvedPack, "manifest.json");
  let manifest: QaEvidenceManifest;
  try {
    assertNotSymlink(manifestPath);
    const raw = fs.readFileSync(manifestPath, "utf8");
    manifest = JSON.parse(raw) as QaEvidenceManifest;
  } catch (err) {
    return {
      valid: false,
      errors: [`Failed to read manifest.json: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.artifacts)) {
    return { valid: false, errors: ["Invalid manifest schema."] };
  }

  for (const entry of manifest.artifacts) {
    let safeRel: string;
    try {
      safeRel = assertSafeRelativePath(entry.relativePath);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    const target = path.resolve(resolvedPack, safeRel);
    if (!target.startsWith(`${resolvedPack}${path.sep}`)) {
      errors.push(`Artifact escapes pack directory: ${entry.relativePath}`);
      continue;
    }

    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        errors.push(`Artifact is not a regular file: ${entry.relativePath}`);
        continue;
      }
      const data = fs.readFileSync(target);
      if (data.byteLength !== entry.sizeBytes) {
        errors.push(
          `Size mismatch for ${entry.relativePath}: expected ${entry.sizeBytes}, got ${data.byteLength}`,
        );
      }
      const actualHash = sha256Buffer(data);
      if (actualHash !== entry.sha256) {
        errors.push(
          `SHA-256 mismatch for ${entry.relativePath}: expected ${entry.sha256}, got ${actualHash}`,
        );
      }
    } catch (err) {
      errors.push(
        `Missing or unreadable artifact ${entry.relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    manifest,
    errors,
  };
}
