import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountRecord, assertSafeConfigDir } from "@headrace/core";
import {
  buildScrubbedCliEnv,
  ensureIsolatedAccountHome,
  ensurePrivateCliHome,
  isolatedXdgEnv,
} from "./cliShared.js";
import { buildCodexEnv } from "./codexCli.js";

export interface VaultLoginPlan {
  accountId: string;
  adapterKind: "codex_cli" | "claude_cli" | "gemini_cli" | "agy_cli";
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  vaultHome: string;
  notes: string;
}

export interface BuildVaultLoginOptions {
  headraceHome?: string;
  codexBinary?: string;
  claudeBinary?: string;
  geminiBinary?: string;
  agyBinary?: string;
}

/**
 * Compiles an isolated-vault (or safe host-profile) interactive CLI login invocation
 * so authenticating pooled subscription accounts scrubs ambient host API keys
 * (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, etc.).
 */
export function buildVaultLoginPlan(
  account: AccountRecord,
  options: BuildVaultLoginOptions = {},
): VaultLoginPlan {
  const hostHome = process.env.HOME ?? os.homedir();

  if (account.adapterKind === "codex_cli") {
    if (account.useHostHome === true || account.configDir) {
      const codexHome = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : path.join(hostHome, ".codex");
      const cwd = fs.existsSync(codexHome) ? codexHome : hostHome;
      return {
        accountId: account.id,
        adapterKind: "codex_cli",
        binary: options.codexBinary ?? process.env.HEADRACE_CODEX_BIN ?? "codex",
        args: ["login"],
        cwd,
        env: buildScrubbedCliEnv({ CODEX_HOME: codexHome }),
        vaultHome: codexHome,
        notes:
          "Runs official `codex login` targeting the configured local CODEX_HOME with ambient API keys scrubbed.",
      };
    }

    const codexHome = ensureIsolatedAccountHome(account, "codex", options.headraceHome);
    return {
      accountId: account.id,
      adapterKind: "codex_cli",
      binary: options.codexBinary ?? process.env.HEADRACE_CODEX_BIN ?? "codex",
      args: ["login"],
      cwd: codexHome,
      env: buildCodexEnv(codexHome),
      vaultHome: codexHome,
      notes:
        "Runs official `codex login` inside an isolated 0700 CODEX_HOME + private vault HOME (file-based credential store).",
    };
  }

  if (account.adapterKind === "claude_cli") {
    const defaultHostClaudeDir = path.resolve(hostHome, ".claude");
    if (account.useHostHome === true || account.configDir) {
      const configDir = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : defaultHostClaudeDir;
      const isDefaultHostProfile =
        account.useHostHome === true && path.resolve(configDir) === defaultHostClaudeDir;
      const cwd = fs.existsSync(configDir) ? configDir : hostHome;
      return {
        accountId: account.id,
        adapterKind: "claude_cli",
        binary: options.claudeBinary ?? process.env.HEADRACE_CLAUDE_BIN ?? "claude",
        args: ["auth", "login"],
        cwd,
        env: buildScrubbedCliEnv(isDefaultHostProfile ? {} : { CLAUDE_CONFIG_DIR: configDir }),
        vaultHome: configDir,
        notes: isDefaultHostProfile
          ? "Runs official `claude auth login` using host default ~/.claude Keychain profile with ambient API keys scrubbed."
          : "Runs official `claude auth login` targeting the configured local CLAUDE_CONFIG_DIR with ambient API keys scrubbed.",
      };
    }

    const configDir = ensureIsolatedAccountHome(account, "claude", options.headraceHome);
    return {
      accountId: account.id,
      adapterKind: "claude_cli",
      binary: options.claudeBinary ?? process.env.HEADRACE_CLAUDE_BIN ?? "claude",
      args: ["auth", "login"],
      cwd: configDir,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(configDir),
        CLAUDE_CONFIG_DIR: configDir,
      }),
      vaultHome: configDir,
      notes:
        "Runs official `claude auth login` inside an isolated 0700 CLAUDE_CONFIG_DIR with host API keys scrubbed.",
    };
  }

  if (account.adapterKind === "gemini_cli") {
    const geminiHome = ensureIsolatedAccountHome(account, "gemini", options.headraceHome);
    return {
      accountId: account.id,
      adapterKind: "gemini_cli",
      binary: options.geminiBinary ?? process.env.HEADRACE_GEMINI_BIN ?? "gemini",
      args: [],
      cwd: geminiHome,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(geminiHome),
        GEMINI_CLI_HOME: geminiHome,
      }),
      vaultHome: geminiHome,
      notes:
        "Launches official `gemini` inside an isolated 0700 GEMINI_CLI_HOME to complete OAuth sign-in without touching ~/.gemini.",
    };
  }

  if (account.adapterKind === "agy_cli") {
    const binary = options.agyBinary ?? process.env.HEADRACE_AGY_BIN ?? "agy";
    if (account.useHostHome !== false) {
      const agyHome = account.configDir
        ? assertSafeConfigDir(account.configDir, hostHome)
        : path.join(hostHome, ".gemini", "antigravity-cli");
      const cwd = fs.existsSync(agyHome) ? agyHome : hostHome;
      return {
        accountId: account.id,
        adapterKind: "agy_cli",
        binary,
        args: ["login"],
        cwd,
        env: buildScrubbedCliEnv({}),
        vaultHome: agyHome,
        notes:
          "Runs official `agy login` preserving host HOME (macOS Keychain + ~/.gemini/antigravity-cli) with ambient API keys scrubbed.",
      };
    }

    const agyHome = account.configDir
      ? assertSafeConfigDir(account.configDir, hostHome)
      : ensureIsolatedAccountHome(account, "agy", options.headraceHome);
    if (account.configDir) {
      fs.mkdirSync(agyHome, { recursive: true, mode: 0o700 });
    }
    return {
      accountId: account.id,
      adapterKind: "agy_cli",
      binary,
      args: ["login"],
      cwd: agyHome,
      env: buildScrubbedCliEnv({
        ...isolatedXdgEnv(agyHome),
        HOME: ensurePrivateCliHome(agyHome),
      }),
      vaultHome: agyHome,
      notes:
        "Runs official `agy login` inside an isolated 0700 vault home with host API keys scrubbed.",
    };
  }

  if (account.adapterKind === "ollama") {
    throw new Error(
      `Account '${account.id}' uses the local Ollama adapter, which requires no interactive login.`,
    );
  }

  const credentialDetail = account.apiKeySecretRef
    ? `encrypted vault secret '${account.apiKeySecretRef}'`
    : `environment variable '${account.apiKeyEnvVar ?? "(none)"}'`;
  throw new Error(
    `Account '${account.id}' uses adapter '${account.adapterKind ?? "openai_compat"}', which authenticates via ${credentialDetail} rather than interactive CLI login.`,
  );
}

/**
 * Executes a compiled VaultLoginPlan interactively attached to the operator's terminal.
 */
export async function runInteractiveVaultLogin(
  plan: VaultLoginPlan,
): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(plan.binary, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ exitCode: code }));
  });
}
