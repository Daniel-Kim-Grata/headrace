import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROXY_PLACEHOLDER_TOKEN,
  VALID_PROXY_ENV_TARGETS,
  VALID_PROXY_SHELLS,
  VALID_PROXY_WRAP_TOOLS,
  buildProxyChildLaunchPlan,
  buildProxyEnvSpec,
  formatProxyEnvExports,
  isProxyLoopbackUrl,
  normalizeProxyEnvTarget,
  normalizeProxyShellKind,
  normalizeProxyWrapTool,
  scrubProxySecrets,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "headrace-v12-proxy-core-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v1.2.0 proxyLaunch — tool, target, shell & URL validation", () => {
  it("normalizes supported wrap targets, env targets, and shells", () => {
    expect([...VALID_PROXY_WRAP_TOOLS]).toEqual(["claude", "codex"]);
    expect([...VALID_PROXY_ENV_TARGETS]).toEqual(["all", "claude", "codex"]);
    expect([...VALID_PROXY_SHELLS]).toEqual(["sh", "bash", "zsh", "fish", "powershell"]);

    expect(normalizeProxyWrapTool("claude")).toBe("claude");
    expect(normalizeProxyWrapTool(" CLAUDE-CODE ")).toBe("claude");
    expect(normalizeProxyWrapTool("Codex")).toBe("codex");
    expect(() => normalizeProxyWrapTool("gemini")).toThrow(/Unsupported wrap target/);
    expect(() => normalizeProxyWrapTool("claude; rm -rf /")).toThrow(/Unsupported wrap target/);

    expect(normalizeProxyEnvTarget(undefined)).toBe("all");
    expect(normalizeProxyEnvTarget("claude-code")).toBe("claude");
    expect(normalizeProxyEnvTarget("codex")).toBe("codex");
    expect(() => normalizeProxyEnvTarget("cursor")).toThrow(/Unsupported env target/);

    expect(normalizeProxyShellKind(undefined)).toBe("sh");
    expect(normalizeProxyShellKind("posix")).toBe("sh");
    expect(normalizeProxyShellKind("zsh")).toBe("zsh");
    expect(normalizeProxyShellKind("bash")).toBe("bash");
    expect(normalizeProxyShellKind("fish")).toBe("fish");
    expect(normalizeProxyShellKind("powershell")).toBe("powershell");
    expect(normalizeProxyShellKind("pwsh")).toBe("powershell");
    expect(() => normalizeProxyShellKind("cmd")).toThrow(/Unsupported shell/);
  });

  it("validates loopback and remote HTTPS URLs while rejecting insecure or malformed URLs", () => {
    expect(isProxyLoopbackUrl("http://127.0.0.1:7842/")).toEqual({
      ok: true,
      originUrl: "http://127.0.0.1:7842",
      isLoopback: true,
    });
    expect(isProxyLoopbackUrl("http://localhost:7842")).toEqual({
      ok: true,
      originUrl: "http://localhost:7842",
      isLoopback: true,
    });
    expect(isProxyLoopbackUrl("http://[::1]:7842/")).toEqual({
      ok: true,
      originUrl: "http://[::1]:7842",
      isLoopback: true,
    });
    expect(isProxyLoopbackUrl("https://gw.example.com/headrace/")).toEqual({
      ok: true,
      originUrl: "https://gw.example.com/headrace",
      isLoopback: false,
    });

    expect(isProxyLoopbackUrl("http://gw.example.com:7842").ok).toBe(false);
    expect(isProxyLoopbackUrl("ftp://127.0.0.1:7842").ok).toBe(false);
    expect(isProxyLoopbackUrl("http://user:pass@127.0.0.1:7842").ok).toBe(false);
    expect(isProxyLoopbackUrl("http://127.0.0.1:7842/?token=secret").ok).toBe(false);
    expect(isProxyLoopbackUrl("http://127.0.0.1:7842/#frag").ok).toBe(false);
    expect(isProxyLoopbackUrl("http://127.0.0.1:7842\nexport X=1").ok).toBe(false);
    expect(isProxyLoopbackUrl("").ok).toBe(false);
  });
});

describe("v1.2.0 proxyLaunch — buildProxyEnvSpec & formatProxyEnvExports", () => {
  it("emits secret-free POSIX (zsh/bash/sh/posix) exports reading the 0600 vault file and unsetting ANTHROPIC_API_KEY", () => {
    const tokenPath = "/Users/dev/.headrace/vault/gateway-auth.token";
    for (const shell of ["zsh", "bash", "sh", "posix"] as const) {
      const spec = buildProxyEnvSpec({
        gatewayUrl: "http://127.0.0.1:7842/",
        isLoopback: true,
        target: "all",
        shell,
        requireAuth: true,
        authTokenPath: tokenPath,
        authTokenSource: "vault",
      });

      expect(spec.gatewayUrl).toBe("http://127.0.0.1:7842");
      expect(spec.anthropicBaseUrl).toBe("http://127.0.0.1:7842");
      expect(spec.openaiBaseUrl).toBe("http://127.0.0.1:7842/v1");
      expect(spec.shell).toBe(shell === "posix" ? "sh" : shell);
      expect(spec.unset).toBe(false);
      expect(spec.unsetVars).toEqual(["ANTHROPIC_API_KEY"]);
      expect(spec.exportsRedacted).toEqual({
        ANTHROPIC_BASE_URL: "http://127.0.0.1:7842",
        ANTHROPIC_AUTH_TOKEN: "<from gateway-auth.token>",
        OPENAI_BASE_URL: "http://127.0.0.1:7842/v1",
        OPENAI_API_KEY: "<from gateway-auth.token>",
        CODEX_API_KEY: "<from gateway-auth.token>",
        HEADRACE_GATEWAY_URL: "http://127.0.0.1:7842",
        HEADRACE_PROXY_ACTIVE: "1",
      });

      expect(spec.script).toContain("unset ANTHROPIC_API_KEY");
      expect(spec.script).toContain("export ANTHROPIC_BASE_URL='http://127.0.0.1:7842'");
      expect(spec.script).toContain(
        `export ANTHROPIC_AUTH_TOKEN="$(tr -d '\\r\\n' < '${tokenPath}')"`,
      );
      expect(spec.script).toContain("export OPENAI_BASE_URL='http://127.0.0.1:7842/v1'");
      expect(spec.script).toContain(`export OPENAI_API_KEY="$(tr -d '\\r\\n' < '${tokenPath}')"`);
      expect(spec.script).toContain(`export CODEX_API_KEY="$(tr -d '\\r\\n' < '${tokenPath}')"`);
      expect(spec.script).toContain("export HEADRACE_PROXY_ACTIVE='1'");
      expect(
        formatProxyEnvExports({
          gatewayUrl: "http://127.0.0.1:7842/",
          isLoopback: true,
          target: "all",
          shell,
          requireAuth: true,
          authTokenPath: tokenPath,
          authTokenSource: "vault",
        }),
      ).toBe(spec.script);
    }
  });

  it("emits fish and PowerShell exports with strict escaping and ANTHROPIC_API_KEY unset", () => {
    const trickyPath = "/tmp/it's a\\dir $HOME/vault/gateway-auth.token";

    const fishSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "all",
      shell: "fish",
      authTokenPath: trickyPath,
      authTokenSource: "vault",
    });
    expect(fishSpec.script).toContain("set -e ANTHROPIC_API_KEY");
    expect(fishSpec.script).toContain("set -gx ANTHROPIC_BASE_URL 'http://127.0.0.1:7842'");
    expect(fishSpec.script).toContain(
      "set -gx ANTHROPIC_AUTH_TOKEN (string trim -- (cat -- '/tmp/it\\'s a\\\\dir $HOME/vault/gateway-auth.token'))",
    );
    expect(fishSpec.script).toContain("set -gx OPENAI_BASE_URL 'http://127.0.0.1:7842/v1'");
    expect(fishSpec.script).toContain("set -gx HEADRACE_PROXY_ACTIVE '1'");

    const psSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "powershell",
      authTokenPath: trickyPath,
      authTokenSource: "vault",
      preset: "drain_first",
    });
    expect(psSpec.script).toContain(
      "Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue",
    );
    expect(psSpec.script).toContain("$env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:7842'");
    expect(psSpec.script).toContain(
      "$env:ANTHROPIC_AUTH_TOKEN = (Get-Content -Raw -LiteralPath '/tmp/it''s a\\dir $HOME/vault/gateway-auth.token').Trim()",
    );
    expect(psSpec.script).toContain("$env:ANTHROPIC_MODEL = 'headrace/drain_first'");
    expect(psSpec.script).not.toContain("OPENAI_BASE_URL");
  });

  it("executes generated POSIX shell exports cleanly against a real 0600 token file with quotes & spaces", () => {
    const tmp = makeTempDir();
    const trickyDir = path.join(tmp, "dev's $HOME `id`", "vault");
    fs.mkdirSync(trickyDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(trickyDir, "gateway-auth.token");
    const secretToken = "tok_live_9f8e7d6c5b4a3210abcdef1234567890";
    fs.writeFileSync(tokenPath, `${secretToken}\r\n`, { mode: 0o600 });

    const spec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "all",
      shell: "sh",
      authTokenPath: tokenPath,
      authTokenSource: "vault",
    });

    // Script itself must NEVER contain the raw secret token.
    expect(spec.script).not.toContain(secretToken);

    const probeOutput = execFileSync(
      "/bin/sh",
      [
        "-c",
        `${spec.script}\nprintf '%s|%s|%s|%s|%s|%s' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "\${ANTHROPIC_API_KEY:-UNSET}" "$OPENAI_BASE_URL" "$OPENAI_API_KEY" "$HEADRACE_PROXY_ACTIVE"`,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ANTHROPIC_API_KEY: "sk-ant-stale-ambient-key",
        },
        encoding: "utf8",
      },
    );

    expect(probeOutput).toBe(
      `http://127.0.0.1:7842|${secretToken}|UNSET|http://127.0.0.1:7842/v1|${secretToken}|1`,
    );
  });

  it("supports env-backed tokens, open loopback placeholder, and --unset across shells", () => {
    const envSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "codex",
      shell: "zsh",
      authTokenSource: "env",
    });
    expect(envSpec.unsetVars).toEqual([]);
    expect(envSpec.script).toContain('export OPENAI_API_KEY="${HEADRACE_GATEWAY_TOKEN}"');
    expect(envSpec.script).toContain('export CODEX_API_KEY="${HEADRACE_GATEWAY_TOKEN}"');
    expect(envSpec.script).not.toContain("ANTHROPIC_BASE_URL");

    const openSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "bash",
      requireAuth: false,
    });
    expect(openSpec.requireAuth).toBe(false);
    expect(openSpec.script).toContain(`export ANTHROPIC_AUTH_TOKEN='${PROXY_PLACEHOLDER_TOKEN}'`);

    const unsetPosix = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "all",
      shell: "zsh",
      unset: true,
    });
    expect(unsetPosix.unset).toBe(true);
    expect(unsetPosix.exportsRedacted).toEqual({});
    expect(unsetPosix.unsetVars).toEqual([
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_MODEL",
      "OPENAI_BASE_URL",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "HEADRACE_GATEWAY_URL",
      "HEADRACE_PROXY_ACTIVE",
    ]);
    expect(unsetPosix.script).not.toContain("ANTHROPIC_API_KEY");
    expect(unsetPosix.script).toContain("unset ANTHROPIC_BASE_URL");
    expect(unsetPosix.script).toContain("unset ANTHROPIC_MODEL");
    expect(unsetPosix.script).toContain("unset HEADRACE_PROXY_ACTIVE");

    const unsetFish = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "codex",
      shell: "fish",
      unset: true,
    });
    expect(unsetFish.script).toBe(
      [
        "set -e OPENAI_BASE_URL",
        "set -e OPENAI_API_KEY",
        "set -e CODEX_API_KEY",
        "set -e HEADRACE_GATEWAY_URL",
        "set -e HEADRACE_PROXY_ACTIVE",
      ].join("\n"),
    );

    const unsetPs = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "powershell",
      unset: true,
    });
    expect(unsetPs.script).toContain(
      "Remove-Item Env:ANTHROPIC_BASE_URL -ErrorAction SilentlyContinue",
    );
    expect(unsetPs.script).toContain(
      "Remove-Item Env:ANTHROPIC_MODEL -ErrorAction SilentlyContinue",
    );
    expect(unsetPs.script).toContain(
      "Remove-Item Env:HEADRACE_PROXY_ACTIVE -ErrorAction SilentlyContinue",
    );
  });

  it("escapes Unicode curly single quotes in PowerShell with -LiteralPath and adds -- to fish cat", () => {
    const unicodeCurlyPath =
      "/tmp/a\u2018b\u2019); Write-Host pwned; #\u201ac\u201bd[1]*?/gateway-auth.token";
    const psSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "powershell",
      authTokenPath: unicodeCurlyPath,
      authTokenSource: "vault",
    });

    const expectedEscaped =
      "'/tmp/a\u2018\u2018b\u2019\u2019); Write-Host pwned; #\u201a\u201ac\u201b\u201bd[1]*?/gateway-auth.token'";
    expect(psSpec.script).toContain(
      `$env:ANTHROPIC_AUTH_TOKEN = (Get-Content -Raw -LiteralPath ${expectedEscaped}).Trim()`,
    );

    const leadingDashPath = "-leading-dash/token";
    const fishDashSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "fish",
      authTokenPath: leadingDashPath,
      authTokenSource: "flag",
    });
    expect(fishDashSpec.script).toContain(
      "set -gx ANTHROPIC_AUTH_TOKEN (string trim -- (cat -- '-leading-dash/token'))",
    );

    const psDashSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "claude",
      shell: "powershell",
      authTokenPath: leadingDashPath,
      authTokenSource: "flag",
    });
    expect(psDashSpec.script).toContain(
      "$env:ANTHROPIC_AUTH_TOKEN = (Get-Content -Raw -LiteralPath '-leading-dash/token').Trim()",
    );
  });

  it("clears ANTHROPIC_MODEL unconditionally on --unset after enabling --preset drain_first", () => {
    const enableSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "all",
      shell: "sh",
      requireAuth: false,
      preset: "drain_first",
    });
    const unsetSpec = buildProxyEnvSpec({
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      target: "all",
      shell: "sh",
      unset: true,
    });

    expect(enableSpec.script).toContain("export ANTHROPIC_MODEL='headrace/drain_first'");
    expect(unsetSpec.unsetVars).toContain("ANTHROPIC_MODEL");
    expect(unsetSpec.script).toContain("unset ANTHROPIC_MODEL");

    const roundTrip = execFileSync(
      "/bin/sh",
      [
        "-c",
        [
          enableSpec.script,
          `printf 'ON:%s|%s\\n' "$ANTHROPIC_MODEL" "$HEADRACE_PROXY_ACTIVE"`,
          unsetSpec.script,
          `printf 'OFF:%s|%s|%s' "\${ANTHROPIC_MODEL:-UNSET}" "\${ANTHROPIC_BASE_URL:-UNSET}" "\${HEADRACE_PROXY_ACTIVE:-UNSET}"`,
        ].join("\n"),
      ],
      {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );

    expect(roundTrip).toBe("ON:headrace/drain_first|1\nOFF:UNSET|UNSET|UNSET");
  });

  it("refuses local vault token paths on non-loopback URLs and rejects control chars or unsafe models", () => {
    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "https://remote.example.com",
        isLoopback: false,
        authTokenPath: "/Users/dev/.headrace/vault/gateway-auth.token",
        authTokenSource: "vault",
      }),
    ).toThrow(/non-loopback/);

    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "https://remote.example.com",
        isLoopback: true, // even if caller misreports isLoopback, URL check fails closed!
        authTokenPath: "/tmp/custom/vault/gateway-auth.token",
        authTokenSource: "flag",
      }),
    ).toThrow(/non-loopback/);

    // Explicit non-vault flag path on HTTPS remote gateway IS permitted.
    const explicitRemote = buildProxyEnvSpec({
      gatewayUrl: "https://remote.example.com",
      isLoopback: false,
      authTokenPath: "/etc/tokens/remote-gw.token",
      authTokenSource: "flag",
      shell: "zsh",
    });
    expect(explicitRemote.isLoopback).toBe(false);
    expect(explicitRemote.script).toContain(
      `export ANTHROPIC_AUTH_TOKEN="$(tr -d '\\r\\n' < '/etc/tokens/remote-gw.token')"`,
    );

    // Control characters in authTokenPath or model are rejected.
    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "http://127.0.0.1:7842",
        isLoopback: true,
        authTokenPath: "/tmp/evil\nexport PWNED=1",
        authTokenSource: "vault",
      }),
    ).toThrow(/control characters/);

    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "http://127.0.0.1:7842",
        isLoopback: true,
        model: "--dangerously-skip-permissions",
      }),
    ).toThrow(/Invalid model identifier/);

    expect(() =>
      buildProxyEnvSpec({
        gatewayUrl: "http://127.0.0.1:7842",
        isLoopback: true,
        model: "headrace/not_a_real_preset",
      }),
    ).toThrow(/Unknown Headrace virtual model/);
  });
});

describe("v1.2.0 proxyLaunch — buildProxyChildLaunchPlan", () => {
  it("builds claude launch plan deleting ambient ANTHROPIC_API_KEY and hiding bearer token from preview", () => {
    const secret = "hr_vault_secret_8d7c6b5a49382716f5e4d3c2b1a09876";
    const plan = buildProxyChildLaunchPlan({
      tool: "claude",
      childArgs: ["--resume", "abc-123", "-p", "continue"],
      gatewayUrl: "http://127.0.0.1:7842/",
      isLoopback: true,
      authToken: secret,
      authTokenPath: "/Users/dev/.headrace/vault/gateway-auth.token",
      authTokenSource: "vault",
      baseEnv: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: "/Users/dev",
        TERM: "xterm-256color",
        ANTHROPIC_API_KEY: "sk-ant-ambient-conflict-key",
      },
    });

    expect(plan.tool).toBe("claude");
    expect(plan.binary).toBe("claude");
    expect(plan.args).toEqual(["--resume", "abc-123", "-p", "continue"]);
    expect(plan.authMode).toBe("vault_file");
    expect(plan.unsetKeys).toEqual(["ANTHROPIC_API_KEY"]);
    expect(plan.nestedProxyWarning).toBeUndefined();

    // Child env gets the real token in memory, preserves interactive env, and deletes ANTHROPIC_API_KEY.
    expect(plan.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:7842");
    expect(plan.env.ANTHROPIC_AUTH_TOKEN).toBe(secret);
    expect(plan.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect("ANTHROPIC_API_KEY" in plan.env).toBe(false);
    expect(plan.env.ANTHROPIC_MODEL).toBeUndefined();
    expect(plan.env.HEADRACE_PROXY_ACTIVE).toBe("1");
    expect(plan.env.HEADRACE_GATEWAY_URL).toBe("http://127.0.0.1:7842");
    expect(plan.env.TERM).toBe("xterm-256color");

    // Redacted preview MUST NEVER contain the raw bearer token.
    expect(JSON.stringify(plan.redactedEnvPreview)).not.toContain(secret);
    expect(plan.redactedEnvPreview.ANTHROPIC_AUTH_TOKEN).toBe(
      "<redacted:vault/gateway-auth.token>",
    );
  });

  it("builds codex launch plan with /v1 base URL, optional -m preset injection, and respects user -m/--model", () => {
    const secret = "hr_env_secret_11223344556677889900aabbccddeeff";
    const withPreset = buildProxyChildLaunchPlan({
      tool: "codex",
      childArgs: ["fix the failing tests"],
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      authToken: secret,
      authTokenSource: "env",
      preset: "drain_first",
      baseEnv: { PATH: "/usr/bin:/bin" },
    });

    expect(withPreset.binary).toBe("codex");
    expect(withPreset.authMode).toBe("env_token");
    expect(withPreset.args).toEqual(["-m", "headrace/drain_first", "fix the failing tests"]);
    expect(withPreset.env.OPENAI_BASE_URL).toBe("http://127.0.0.1:7842/v1");
    expect(withPreset.env.OPENAI_API_KEY).toBe(secret);
    expect(withPreset.env.CODEX_API_KEY).toBe(secret);
    expect(withPreset.env.HEADRACE_PROXY_ACTIVE).toBe("1");
    expect(JSON.stringify(withPreset.redactedEnvPreview)).not.toContain(secret);
    expect(withPreset.redactedEnvPreview.OPENAI_API_KEY).toBe("<redacted:env>");

    // When childArgs already contain -m or --model, do not duplicate -m.
    for (const existingArgs of [
      ["-m", "gpt-5.3-codex", "hi"],
      ["--model", "gpt-5.3-codex", "hi"],
      ["--model=gpt-5.3-codex", "hi"],
      ["-mgpt-5.3-codex", "hi"],
    ]) {
      const plan = buildProxyChildLaunchPlan({
        tool: "codex",
        childArgs: existingArgs,
        gatewayUrl: "http://127.0.0.1:7842",
        isLoopback: true,
        preset: "quality_first",
        baseEnv: {},
      });
      expect(plan.args).toEqual(existingArgs);
      expect(plan.authMode).toBe("open_loopback");
      expect(plan.env.OPENAI_API_KEY).toBe(PROXY_PLACEHOLDER_TOKEN);
    }
  });

  it("detects nested HEADRACE_PROXY_ACTIVE=1 and refuses local vault tokens on non-loopback gateways", () => {
    const nested = buildProxyChildLaunchPlan({
      tool: "claude",
      childArgs: [],
      gatewayUrl: "http://127.0.0.1:7842",
      isLoopback: true,
      preset: "balanced",
      baseEnv: { HEADRACE_PROXY_ACTIVE: "1" },
    });
    expect(nested.nestedProxyWarning).toContain("HEADRACE_PROXY_ACTIVE=1");
    expect(nested.nestedProxyWarning).toContain("buildScrubbedCliEnv");
    expect(nested.env.ANTHROPIC_MODEL).toBe("headrace/balanced");

    expect(() =>
      buildProxyChildLaunchPlan({
        tool: "claude",
        childArgs: [],
        gatewayUrl: "https://remote.example.com",
        isLoopback: false,
        authToken: "secret-token-value",
        authTokenPath: "/Users/dev/.headrace/vault/gateway-auth.token",
        authTokenSource: "vault",
        baseEnv: {},
      }),
    ).toThrow(/non-loopback/);

    expect(
      scrubProxySecrets("Failed auth with tok_abc1234567890 in header", ["tok_abc1234567890"]),
    ).toBe("Failed auth with [REDACTED] in header");
  });
});
