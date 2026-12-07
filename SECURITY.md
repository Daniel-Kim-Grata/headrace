# Security Policy & Responsible Usage

## Current v0.2.0 Security Controls (Implemented)

1. **Loopback-Only Gateway with DNS Rebinding & CSRF Guards**: `headrace serve` binds strictly to `127.0.0.1` by default, validates `Host`, `Origin`, and `Sec-Fetch-Site` headers on loopback requests, requires `Content-Type: application/json` on `POST` routes, sets strict `Content-Security-Policy` + `X-Frame-Options: DENY` headers on the dashboard, and refuses non-loopback binding unless an explicit auth token (`HEADRACE_GATEWAY_TOKEN` / `--auth-token`, checked via `timingSafeEqual` for both `Authorization: Bearer` and `x-api-key`) is provided.
2. **Hardened Local State & Cross-Process Vault Locking (`0700` / `0600`)**: `HeadraceStore` enforces `0700` directories and `0600` files under `$HEADRACE_HOME`, rejects symlinked paths (`O_NOFOLLOW`), uses exclusive atomic temp-file writes (`O_EXCL` + `fsync` + `rename`) with cleanup on error, and bounds `audit.ndjson` tail reads. `AuthBroker` coordinates token refreshes across processes via `O_CREAT | O_EXCL | O_NOFOLLOW` lockfiles with owner-token verification and dead-PID stale reclamation.
3. **Isolated CLI Vaults & Scrubbed Subprocess Environments**: `CodexCliAdapter`, `ClaudeCliAdapter`, and `GeminiCliAdapter` run each subscription account in its own `0700` vault home (`$HEADRACE_HOME/vault/accounts/<id>/{codex,claude,gemini}`), rejecting path traversal and symlinks, never modifying `~/.codex` / `~/.claude` / `~/.gemini`, and stripping host API keys and cloud secrets from subprocess environments. Gateway completions do not expose shell or file-reading tools: Claude runs with `--tools ""`; Codex runs `exec --ephemeral --sandbox read-only` with `shell_tool`, `view_image`, `apps`, `plugins`, `image_generation`, `browser_use` and `computer_use` disabled (Codex releases that do not recognize these features fail closed); Gemini runs with a policy that denies every built-in and MCP tool, passed via `--admin-policy` (and `--policy` as a fallback); Headrace refuses to run Gemini when system-level Gemini policies (`/Library/Application Support/GeminiCli/policies`, `/etc/gemini-cli/policies`) would make the CLI ignore `--admin-policy`, and discards responses whose stderr reports a skipped policy. Codex runs with a private vault-local `HOME`, so host dotfiles such as `~/.agents/skills` stay out of prompts.
4. **Tier 1 Sandbox Isolation & Integrity-Checked QA Evidence Packs**: `runContainerVerification()` runs candidate checks in rootless OCI containers (`--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, UID `65534:65534`, PID/RAM/CPU caps) and refuses to mount `$HEADRACE_HOME/vault`, `~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`, `~/.gemini`, or `~/.gnupg` (or any ancestor directory containing them). Timed-out or aborted runs stop the named container explicitly. `writeEvidencePack()` + `verifyEvidencePack()` SHA-256-hash every recorded artifact; manifests are unsigned, so they detect corruption or partial edits, not a deliberate rewrite by someone who can write the pack.
5. **Fail-Closed Data Privacy & Zero-Retention Gates**: Workspaces or requests tagged `trustTier: "regulated"` or `requireZeroDataRetention: true` (`--zero-retention` / `X-Headrace-Zero-Retention: true`) refuse routing onto accounts without `zeroDataRetention: true`, and preserve those gates across mid-DAG replanning. Invalid explicit trust/privacy headers or CLI flags fail closed (`400` / exit `1`).
6. **Upstream Transport Safety & Active Pacing**: `OpenAICompatibleAdapter` reads API keys only from host environment variables (never inline in `pool.json`), enforces HTTPS (permitting `http://` strictly for loopback local models), rejects embedded URL credentials, disables redirects (`redirect: "error"`), and bounds upstream response reads. `RequestPacer` enforces per-account `minPacingMs` spacing.

## Known Limitations in v0.2.0

- **Loopback gateway is unauthenticated by default.** Any local process or local OS user can call `127.0.0.1:7842` and spend pooled quota. Set `HEADRACE_GATEWAY_TOKEN` / `--auth-token` on shared machines.
- **Tier 0 is not a sandbox.** `runWorktreeCheck()` scrubs the environment and swaps `$HOME`, but commands run as the host user with full filesystem and network access. Run untrusted code in Tier 1.
- **Tier 1 mount denylist is not exhaustive.** It blocks the credential stores listed above, but not every tool's config (for example `~/.config`, `~/.docker`, `~/.kube`, `~/.netrc`, `~/.npmrc`). Mount only the project directory you intend to test.
- **Codex still exposes a few non-file tools** to gateway completions: its code-mode `exec` orchestrator with `apply_patch` (writes are blocked by the read-only sandbox), MCP resource tools (no MCP servers are configured in isolated vault homes), and collaboration/sub-agent tools. Whether sub-agents inherit the disabled-feature overrides has not been independently verified.

- **`--auth-token` on the command line is visible in the process list** to other local users. Prefer `HEADRACE_GATEWAY_TOKEN`.
- **The vault path is visible to Codex models.** Codex renders its skills root under `CODEX_HOME` into the prompt; with the default `HEADRACE_HOME` (`~/.headrace`) that path includes your home directory and username. Set `HEADRACE_HOME` to a neutral location if that matters for pooled accounts you do not own.
- **Codex keyring credential storage is not supported.** Codex runs with a private `HOME`, so a vault whose Codex config opts into `cli_auth_credentials_store = "keyring"` fails to authenticate (on macOS the private `HOME` has no default login keychain); the default file-based store works.
- **Claude and Gemini still see the host `HOME`.** Their configuration is isolated via `CLAUDE_CONFIG_DIR` / `GEMINI_CLI_HOME`, but other host dotfiles are not hidden from those CLIs.
- **Sub-packages are not yet set up for npm publishing**; they do not ship their own `LICENSE`/`NOTICE` files. v0.2.0 is distributed as source from GitHub.

## Planned Security Hardening (Roadmap v0.3+)

- Per-install gateway token generated and required by default on loopback.

- OS Keychain / SecretService envelope encryption at rest for isolated CLI credential vaults.
- Runtime execution drivers launching Firecracker/VZ MicroVMs (Tier 2), live Browser QA VMs (Tier 3), warm iOS Simulator / Android AVD pools (Tier 4), and GPU render workers (Tier 5) behind a live Unix-socket/vsock auth broker proxy.

## Responsible Usage & Provider Terms

Headrace is built for **legitimate personal and authorized team capacity management**:
- Only connect accounts and API keys you own or are explicitly authorized to operate.
- Headrace uses official CLIs, official OAuth flows, and official provider APIs. It does **not** include CAPTCHA bypasses, anti-bot evasion, session scraping, or multi-tenant credential reselling.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and affected package versions.
