# Security Policy & Responsible Usage

## Current v0.1 Security Controls (Implemented)

1. **Loopback-Only Gateway with DNS Rebinding & CSRF Guards**: `headrace serve` binds strictly to `127.0.0.1` by default, validates `Host`, `Origin`, and `Sec-Fetch-Site` headers on loopback requests, requires `Content-Type: application/json` on `POST` routes, sets strict `Content-Security-Policy` + `X-Frame-Options: DENY` headers on the dashboard, and refuses non-loopback binding unless an explicit Bearer token (`HEADRACE_GATEWAY_TOKEN` / `--auth-token`) is provided.
2. **Hardened Local State Storage (`0700` / `0600`)**: `HeadraceStore` enforces `0700` directories and `0600` files under `$HEADRACE_HOME`, rejects symlinked paths (`O_NOFOLLOW`), uses exclusive atomic temp-file writes (`O_EXCL` + `fsync` + `rename`) with cleanup on error, and bounds `audit.ndjson` tail reads.
3. **Fail-Closed Data Privacy & Zero-Retention Gates**: Workspaces or requests tagged `trustTier: "regulated"` or `requireZeroDataRetention: true` (`--zero-retention` / `X-Headrace-Zero-Retention: true`) refuse routing onto accounts without `zeroDataRetention: true`, and preserve those gates across mid-DAG replanning. Invalid explicit trust/privacy headers or CLI flags fail closed (`400` / exit `1`).
4. **Upstream Transport Safety**: `OpenAICompatibleAdapter` reads API keys only from host environment variables (never inline in `pool.json`), enforces HTTPS (permitting `http://` strictly for loopback local models), rejects embedded URL credentials, disables redirects (`redirect: "error"`), and bounds upstream response reads.
5. **Single-Flight Auth Refresh & Sandbox Planning**: `AuthBroker` serializes per-account refresh promises in-process to prevent refresh storms; `buildSandboxLaunchSpec()` compiles zero-credential Tier 0–5 specifications (`mountVaultCredentials: false`, `scrubHostEnv: true`).

## Planned Security Hardening (Roadmap v0.2+)

- OS Keychain / SecretService envelope encryption at rest for isolated CLI credential vaults (`~/.headrace/vault/accounts/<id>`).
- Cross-process exclusive file locks (`flock`) for multi-daemon refresh coordination.
- Runtime execution drivers launching Firecracker/VZ MicroVMs, Browser QA VMs, and Mobile Simulator pools behind a live Unix-socket/vsock proxy.
- Active request pacing enforcement (`minPacingMs`) and live CLI subscription daemon adapters (`codex`, `claude`, `gemini`).

## Responsible Usage & Provider Terms

Headrace is built for **legitimate personal and authorized team capacity management**:
- Only connect accounts and API keys you own or are explicitly authorized to operate.
- Headrace uses official CLIs, official OAuth flows, and official provider APIs. It does **not** include CAPTCHA bypasses, anti-bot evasion, session scraping, or multi-tenant credential reselling.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and affected package versions.
