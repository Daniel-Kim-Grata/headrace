# Security Policy & Responsible Usage

## Current v0.3.0 Security Controls (Implemented)

1. **Loopback-Only Gateway & MCP Endpoint with DNS Rebinding & CSRF Guards**: `headrace serve` binds strictly to `127.0.0.1` by default, validates `Host`, `Origin`, and `Sec-Fetch-Site` headers on loopback requests across all HTTP, SSE streaming, and `POST /mcp` routes, requires `Content-Type: application/json` on `POST` routes, sets strict `Content-Security-Policy` + `X-Frame-Options: DENY` headers on the dashboard, and refuses non-loopback binding unless an explicit auth token (`HEADRACE_GATEWAY_TOKEN` / `--auth-token`, checked via `timingSafeEqual` for both `Authorization: Bearer` and `x-api-key`) is provided.
2. **Hardened Local State, Ledger, DAG Runs & Cross-Process Vault Locking (`0700` / `0600`)**: `HeadraceStore` enforces `0700` directories and `0600` files under `$HEADRACE_HOME`, rejects symlinked paths (`O_NOFOLLOW`) and unsafe DAG `runId` traversal, uses exclusive atomic temp-file writes (`O_EXCL` + `fsync` + `rename`) with cleanup on error, and bounds `audit.ndjson` and `spillover-ledger.ndjson` tail reads. `AuthBroker` coordinates token refreshes across processes via `O_CREAT | O_EXCL | O_NOFOLLOW` lockfiles with owner-token verification and dead-PID stale reclamation.
3. **Isolated CLI Vaults & Scrubbed Subprocess Environments**: `CodexCliAdapter`, `ClaudeCliAdapter`, and `GeminiCliAdapter` run each subscription account in its own `0700` vault home (`$HEADRACE_HOME/vault/accounts/<id>/{codex,claude,gemini}`), rejecting path traversal and symlinks, never modifying `~/.codex` / `~/.claude` / `~/.gemini`, and stripping host API keys and cloud secrets from subprocess environments. Gateway completions do not expose shell or file-reading tools: Claude runs with `--tools ""`; Codex runs `exec --ephemeral --sandbox read-only` with `shell_tool`, `view_image`, `apps`, `plugins`, `image_generation`, `browser_use` and `computer_use` disabled (Codex releases that do not recognize these features fail closed); Gemini runs with a policy that denies every built-in and MCP tool, passed via `--admin-policy` (and `--policy` as a fallback); Headrace refuses to run Gemini when system-level Gemini policies (`/Library/Application Support/GeminiCli/policies`, `/etc/gemini-cli/policies`) would make the CLI ignore `--admin-policy`, and discards responses whose stderr reports a skipped policy. Codex runs with a private vault-local `HOME`, so host dotfiles such as `~/.agents/skills` stay out of prompts.
4. **Tier 1–5 Sandbox Isolation, Scoped Unix-Socket Broker Proxy & Integrity-Checked QA Evidence Packs**: `runContainerVerification()` (Tier 1) and `runMicroVmVerification()` (Tier 2: gVisor/Tart/Firecracker) run candidate checks with `--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, UID `65534:65534`, PID/RAM/CPU caps, and refuse to mount `$HEADRACE_HOME/vault`, `~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`, `~/.gemini`, or `~/.gnupg` (or any ancestor directory containing them). Timed-out or aborted runs stop the named container/VM explicitly. `startSandboxBrokerProxy()` exposes a `0600` Unix domain socket with a random per-sandbox Bearer token (`timingSafeEqual`), fixed `trustTier`/`ZDR` floor, and strict `maxRequests` budget so sandboxes never receive raw provider credentials. `runPlaywrightQa()`, `runMobileQa()`, and `runCreativeSensoryCheck()` (`-protocol_whitelist file`) collect only bounded non-symlink regular files into `writeEvidencePack()` + `verifyEvidencePack()` SHA-256 manifests (unsigned; detect corruption or partial edits, not a deliberate rewrite by someone who can write the pack).
5. **Fail-Closed Data Privacy & Zero-Retention Gates**: Workspaces or requests tagged `trustTier: "regulated"` or `requireZeroDataRetention: true` (`--zero-retention` / `X-Headrace-Zero-Retention: true`) refuse routing onto accounts without `zeroDataRetention: true`, and preserve those gates across mid-DAG replanning. Invalid explicit trust/privacy headers or CLI flags fail closed (`400` / exit `1`).
6. **Upstream Transport Safety & Active Pacing**: `OpenAICompatibleAdapter` reads API keys only from host environment variables (never inline in `pool.json`), enforces HTTPS (permitting `http://` strictly for loopback local models), rejects embedded URL credentials, disables redirects (`redirect: "error"`), and bounds upstream response reads. `RequestPacer` enforces per-account `minPacingMs` spacing.

## Known Limitations in v0.3.0

- **Loopback gateway and `/mcp` are unauthenticated by default.** Any local process or local OS user can call `127.0.0.1:7842` and spend pooled quota. Set `HEADRACE_GATEWAY_TOKEN` / `--auth-token` on shared machines.
- **Tier 0, Tier 3, Tier 4, and Tier 5 local drivers run on the host user account** with scrubbed environments and private temp `$HOME` (not an OS VM/container boundary unless wrapped inside Tier 1/2). Run untrusted code in Tier 1 or Tier 2.
- **Tier 1 mount denylist is not exhaustive.** It blocks the credential stores listed above, but not every tool's config (for example `~/.config`, `~/.docker`, `~/.kube`, `~/.netrc`, `~/.npmrc`). Mount only the project directory you intend to test.
- **Codex still exposes a few non-file tools** to gateway completions: its code-mode `exec` orchestrator with `apply_patch` (writes are blocked by the read-only sandbox), MCP resource tools (no MCP servers are configured in isolated vault homes), and collaboration/sub-agent tools. Whether sub-agents inherit the disabled-feature overrides has not been independently verified.

- **`--auth-token` on the command line is visible in the process list** to other local users. Prefer `HEADRACE_GATEWAY_TOKEN`.
- **The vault path is visible to Codex models.** Codex renders its skills root under `CODEX_HOME` into the prompt; with the default `HEADRACE_HOME` (`~/.headrace`) that path includes your home directory and username. Set `HEADRACE_HOME` to a neutral location if that matters for pooled accounts you do not own.
- **Codex keyring credential storage is not supported.** Codex runs with a private `HOME`, so a vault whose Codex config opts into `cli_auth_credentials_store = "keyring"` fails to authenticate (on macOS the private `HOME` has no default login keychain); the default file-based store works.
- **Claude and Gemini still see the host `HOME`.** Their configuration is isolated via `CLAUDE_CONFIG_DIR` / `GEMINI_CLI_HOME`, but other host dotfiles are not hidden from those CLIs.
- **Sub-packages are not yet set up for npm publishing**; they do not ship their own `LICENSE`/`NOTICE` files. v0.3.0 is distributed as source from GitHub.

## Planned Security Hardening (Roadmap v0.4+)

- Per-install gateway token generated and required by default on loopback.
- OS Keychain / SecretService envelope encryption at rest for isolated CLI credential vaults.
- Signed/attested QA Evidence Packs and warm pre-booted Firecracker snapshot pool daemon.

## Responsible Usage & Provider Terms

Headrace is built for **legitimate personal and authorized team capacity management**:
- Only connect accounts and API keys you own or are explicitly authorized to operate.
- Headrace uses official CLIs, official OAuth flows, and official provider APIs. It does **not** include CAPTCHA bypasses, anti-bot evasion, session scraping, or multi-tenant credential reselling.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and affected package versions.
