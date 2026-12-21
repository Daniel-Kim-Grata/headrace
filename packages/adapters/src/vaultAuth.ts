import { spawn } from "node:child_process";
import type { AccountRecord } from "@headrace/core";
import { buildScrubbedCliEnv, ensureIsolatedAccountHome, isolatedXdgEnv } from "./cliShared.js";
import { buildCodexEnv } from "./codexCli.js";

export interface VaultLoginPlan {
  accountId: string;
  adapterKind: "codex_cli" | "claude_cli" | "gemini_cli";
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
}

/**
 * Compiles an isolated-vault interactive CLI login invocation so authenticating a
 * pooled subscription account never touches ~/.codex, ~/.claude, or ~/.gemini and
 * never collides with ambient host API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.).
 */
export function buildVaultLoginPlan(
  account: AccountRecord,
  options: BuildVaultLoginOptions = {},
): VaultLoginPlan {
  if (account.adapterKind === "codex_cli") {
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
