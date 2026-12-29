import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveHeadraceHome } from "./store.js";
import type { HostCapabilities, SandboxLaunchSpec, SandboxTier, TaskClass } from "./types.js";

const execFileAsync = promisify(execFile);

export function recommendSandboxTier(taskClass: TaskClass): SandboxTier {
  switch (taskClass) {
    case "architecture_planning":
    case "adversarial_code_review":
    case "copy_and_scriptwriting":
    case "fast_indexing_grep":
      return "tier0_worktree";
    case "bug_triage_debugging":
    case "quant_math_modeling":
      return "tier1_container";
    case "backend_implementation":
      return "tier2_microvm";
    case "frontend_ui_design":
    case "browser_e2e_qa":
      return "tier3_browser_vm";
    case "mobile_qa":
      return "tier4_mobile_pool";
    case "multimodal_creative_review":
      return "tier5_creative_gpu";
  }
}

export interface BuildSandboxOptions {
  headraceHome?: string;
  services?: string[];
  multiPersonaContexts?: string[];
  timeoutSec?: number;
}

/**
 * Compiles a zero-credential execution sandbox specification for a given isolation tier.
 * Every tier guarantees `mountVaultCredentials: false` and scrubbed host environments
 * so untrusted agent code and candidate tests can never read raw OAuth tokens or host secrets.
 */
export function buildSandboxLaunchSpec(
  tier: SandboxTier,
  options: BuildSandboxOptions = {},
): SandboxLaunchSpec {
  const home = resolveHeadraceHome(options.headraceHome);
  const proxySocketPath = path.join(home, "run", "broker.sock");
  const services = options.services ?? [];
  const personas = options.multiPersonaContexts ?? [];

  switch (tier) {
    case "tier0_worktree":
      return {
        tier,
        driver: "git_worktree",
        readOnlyRootFs: true,
        networkMode: "broker_socket_only",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 1024,
        cpuLimitCores: 2,
        timeoutSec: options.timeoutSec ?? 300,
        humanTakeoverEnabled: false,
        services,
        qaEvidence: {
          captureVideo: false,
          captureHar: false,
          captureConsole: false,
          captureA11yAudit: false,
          captureVisualDiffs: false,
          captureSensoryReview: false,
          heldOutChecksReadOnly: true,
          multiPersonaContexts: [],
        },
        notes: [
          "Isolated read-only git worktree (<50ms setup) for planning, indexing, and adversarial review.",
        ],
      };

    case "tier1_container":
      return {
        tier,
        driver: "oci_rootless_container",
        readOnlyRootFs: true,
        networkMode: "none",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 4096,
        cpuLimitCores: 4,
        timeoutSec: options.timeoutSec ?? 600,
        humanTakeoverEnabled: false,
        services,
        qaEvidence: {
          captureVideo: false,
          captureHar: false,
          captureConsole: true,
          captureA11yAudit: false,
          captureVisualDiffs: false,
          captureSensoryReview: false,
          heldOutChecksReadOnly: true,
          multiPersonaContexts: [],
        },
        notes: [
          "Rootless OCI container (--network=none, --read-only, --cap-drop=ALL, no-new-privileges, UID 65534).",
          "Held-out grading assertions mounted read-only at verification time.",
        ],
      };

    case "tier2_microvm":
      return {
        tier,
        driver: "microvm_snapshot",
        readOnlyRootFs: false,
        networkMode: "private_sut_bridge",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 6144,
        cpuLimitCores: 4,
        timeoutSec: options.timeoutSec ?? 900,
        humanTakeoverEnabled: false,
        services: services.length > 0 ? services : ["postgres", "redis"],
        qaEvidence: {
          captureVideo: false,
          captureHar: true,
          captureConsole: true,
          captureA11yAudit: false,
          captureVisualDiffs: false,
          captureSensoryReview: false,
          heldOutChecksReadOnly: true,
          multiPersonaContexts: [],
        },
        notes: [
          "Ephemeral MicroVM (Firecracker/VZ snapshot) with isolated network namespace: zero host port collisions.",
          "Supports ephemeral Postgres/Redis stacks, migrations, and witnessed SIGKILL/chaos crash-recovery checks.",
        ],
      };

    case "tier3_browser_vm":
      return {
        tier,
        driver: "browser_qa_vm",
        readOnlyRootFs: false,
        networkMode: "private_sut_bridge",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 6144,
        cpuLimitCores: 4,
        timeoutSec: options.timeoutSec ?? 900,
        humanTakeoverEnabled: true,
        services: services.length > 0 ? services : ["xvfb", "playwright-chromium", "har-mitm"],
        qaEvidence: {
          captureVideo: true,
          captureHar: true,
          captureConsole: true,
          captureA11yAudit: true,
          captureVisualDiffs: true,
          captureSensoryReview: true,
          heldOutChecksReadOnly: true,
          multiPersonaContexts:
            personas.length > 0 ? personas : ["admin", "member", "unauthenticated"],
        },
        notes: [
          "Headed browser QA VM with isolated display + multi-persona contexts for RBAC/RLS and checkout E2E.",
          "Produces SHA-256 QA Evidence Pack (MP4, HAR, console, WCAG a11y, visual diffs); supports live human takeover.",
        ],
      };

    case "tier4_mobile_pool":
      return {
        tier,
        driver: "mobile_device_pool",
        readOnlyRootFs: false,
        networkMode: "private_sut_bridge",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 8192,
        cpuLimitCores: 6,
        timeoutSec: options.timeoutSec ?? 1200,
        humanTakeoverEnabled: true,
        services:
          services.length > 0
            ? services
            : ["ios-simctl-pool", "android-avd-kvm", "storekit-sandbox"],
        qaEvidence: {
          captureVideo: true,
          captureHar: true,
          captureConsole: true,
          captureA11yAudit: true,
          captureVisualDiffs: true,
          captureSensoryReview: true,
          heldOutChecksReadOnly: true,
          multiPersonaContexts:
            personas.length > 0 ? personas : ["standard-font", "large-type-ax3"],
        },
        notes: [
          "Warm cloned iOS Simulator pool (macOS Apple Silicon worker) + KVM Android AVD emulators.",
          "Covers Maestro/XCTest/ADB flows, Dynamic Type accessibility sweeps, StoreKit/Play Billing sandboxes, and store preflight.",
        ],
      };

    case "tier5_creative_gpu":
      return {
        tier,
        driver: "creative_gpu_worker",
        readOnlyRootFs: false,
        networkMode: "scoped_allowlist",
        scrubHostEnv: true,
        mountVaultCredentials: false,
        proxySocketPath,
        memoryLimitMb: 12288,
        cpuLimitCores: 6,
        timeoutSec: options.timeoutSec ?? 1800,
        humanTakeoverEnabled: true,
        services: services.length > 0 ? services : ["ffmpeg", "render-queue", "tts-budget-proxy"],
        qaEvidence: {
          captureVideo: true,
          captureHar: false,
          captureConsole: true,
          captureA11yAudit: false,
          captureVisualDiffs: true,
          captureSensoryReview: true,
          heldOutChecksReadOnly: true,
          multiPersonaContexts: [],
        },
        notes: [
          "Dedicated Metal/CUDA render worker isolated from coding VMs with hard TTS/media credit budgets.",
          "Enforces fail-closed multimodal sensory QA (look-frame fidelity, loudness LUFS, timing, rights checks).",
        ],
      };
  }
}

async function hasBinary(command: string, args: string[] = ["--version"]): Promise<boolean> {
  try {
    await execFileAsync(command, args, { timeout: 2500 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes local host capabilities across container, VM, mobile simulator,
 * browser, creative media, and AI CLI runtimes.
 */
export async function probeHostCapabilities(): Promise<HostCapabilities> {
  const [
    docker,
    colima,
    podman,
    firecracker,
    tart,
    xcodeSimctl,
    androidAdb,
    playwright,
    ffmpeg,
    blender,
    codex,
    claude,
    gemini,
    agy,
    ollama,
  ] = await Promise.all([
    hasBinary("docker"),
    hasBinary("colima", ["--version"]),
    hasBinary("podman"),
    hasBinary("firecracker"),
    hasBinary("tart"),
    os.platform() === "darwin" ? hasBinary("xcrun", ["simctl", "help"]) : Promise.resolve(false),
    hasBinary("adb", ["version"]),
    hasBinary("playwright", ["--version"]),
    hasBinary("ffmpeg", ["-version"]),
    hasBinary("blender", ["--version"]),
    hasBinary("codex"),
    hasBinary("claude"),
    hasBinary("gemini"),
    hasBinary("agy"),
    hasBinary("ollama"),
  ]);

  const supportedTiers: SandboxTier[] = ["tier0_worktree"];
  if (docker || podman) {
    supportedTiers.push("tier1_container");
  }
  if (firecracker || colima || tart || docker) {
    supportedTiers.push("tier2_microvm");
  }
  if (playwright || docker) {
    supportedTiers.push("tier3_browser_vm");
  }
  if (xcodeSimctl || androidAdb) {
    supportedTiers.push("tier4_mobile_pool");
  }
  if (ffmpeg || blender) {
    supportedTiers.push("tier5_creative_gpu");
  }

  return {
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    runtimes: {
      docker,
      colima,
      podman,
      firecracker,
      tart,
      xcodeSimctl,
      androidAdb,
      playwright,
      ffmpeg,
      blender,
    },
    clis: {
      codex,
      claude,
      gemini,
      agy,
      ollama,
    },
    supportedTiers,
  };
}
