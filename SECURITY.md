# Security Policy & Responsible Usage

## Current v0.2.0 Security Controls (Implemented)

1. **Loopback-Only Gateway with DNS Rebinding & CSRF Guards**: `headrace serve` binds strictly to `127.0.0.1` by default, validates `Host`, `Origin`, and `Sec-Fetch-Site` headers on loopback requests, requires `Content-Type: application/json` on `POST` routes, sets strict `Content-Security-Policy` + `X-Frame-Options: DENY` headers on the dashboard, and refuses non-loopback binding unless an explicit auth token (`HEADRACE_GATEWAY_TOKEN` / `--auth-token`, checked via `timingSafeEqual` for both `Authorization: Bearer` and `x-api-key`) is provided.
2. **Hardened Local State & Cross-Process Vault Locking (`0700` / `0600`)**: `HeadraceStore` enforces `0700` directories and `0600` files under `$HEADRACE_HOME`, rejects symlinked paths (`O_NOFOLLOW`), uses exclusive atomic temp-file writes (`O_EXCL` + `fsync` + `rename`) with cleanup on error, and bounds `audit.ndjson` tail reads. `AuthBroker` coordinates token refreshes across processes via `O_CREAT | O_EXCL | O_NOFOLLOW` lockfiles with owner-token verification and dead-PID stale reclamation.
3. **Isolated CLI Vaults & Scrubbed Subprocess Environments**: `CodexCliAdapter`, `ClaudeCliAdapter`, and `GeminiCliAdapter` run each subscription account in its own `0700` vault home (`$HEADRACE_HOME/vault/accounts/<id>/{codex,claude,gemini}`), rejecting path traversal and symlinks, never modifying `~/.codex` / `~/.claude` / `~/.gemini`, and stripping host API keys and cloud secrets from subprocess environments.
4. **Tier 0/1 Sandbox Isolation & Tamper-Evident QA Evidence Packs**: `runContainerVerification()` runs candidate checks in rootless OCI containers (`--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, UID `65534:65534`, PID/RAM/CPU caps) and refuses to mount `$HEADRACE_HOME/vault`, `~/.ssh`, `~/.aws`, `~/.claude`, `~/.codex`, or `~/.gnupg`. `writeEvidencePack()` + `verifyEvidencePack()` SHA-256-hash every recorded artifact.
5. **Fail-Closed Data Privacy & Zero-Retention Gates**: Workspaces or requests tagged `trustTier: "regulated"` or `requireZeroDataRetention: true` (`--zero-retention` / `X-Headrace-Zero-Retention: true`) refuse routing onto accounts without `zeroDataRetention: true`, and preserve those gates across mid-DAG replanning. Invalid explicit trust/privacy headers or CLI flags fail closed (`400` / exit `1`).
6. **Upstream Transport Safety & Active Pacing**: `OpenAICompatibleAdapter` reads API keys only from host environment variables (never inline in `pool.json`), enforces HTTPS (permitting `http://` strictly for loopback local models), rejects embedded URL credentials, disables redirects (`redirect: "error"`), and bounds upstream response reads. `RequestPacer` enforces per-account `minPacingMs` spacing.

## Planned Security Hardening (Roadmap v0.3+)

- OS Keychain / SecretService envelope encryption at rest for isolated CLI credential vaults.
- Runtime execution drivers launching Firecracker/VZ MicroVMs (Tier 2), live Browser QA VMs (Tier 3), warm iOS Simulator / Android AVD pools (Tier 4), and GPU render workers (Tier 5) behind a live Unix-socket/vsock auth broker proxy.

## Responsible Usage & Provider Terms

Headrace is built for **legitimate personal and authorized team capacity management**:
- Only connect accounts and API keys you own or are explicitly authorized to operate.
- Headrace uses official CLIs, official OAuth flows, and official provider APIs. It does **not** include CAPTCHA bypasses, anti-bot evasion, session scraping, or multi-tenant credential reselling.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and affected package versions.
