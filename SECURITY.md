# Security Policy & Responsible Usage

## Credential Isolation & Trust Boundaries

Headrace is designed around a **zero-credential sandbox boundary**:

1. **Isolated Vault (`0700` / `0600`)**: Account tokens, isolated CLI homes (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`), and encrypted credential metadata live exclusively under `$HEADRACE_HOME/vault/` (default `~/.headrace/vault/`) and are never mounted into agent execution containers, MicroVMs, browser profiles, or test sandboxes.
2. **Single-Writer Auth Broker**: Only the host-side Auth Broker refreshes OAuth sessions or reads API keys, serialized per account with exclusive locks to prevent refresh storms and credential corruption.
3. **Scrubbed Worker Environments**: Untrusted agent processes and candidate verification checks receive stripped environments and speak only to a scoped loopback/Unix-socket gateway proxy — never receiving raw upstream bearer tokens, host `~/.ssh`, or database deployment secrets.
4. **Data Privacy & Zero-Retention Policy Gates**: Workspaces tagged `zero_retention` or `regulated` (e.g., PHI, financial, private client data) are strictly blocked from routing to consumer subscription accounts unless explicitly flagged `zeroDataRetention: true`.

## Responsible Usage & Provider Terms

Headrace is built for **legitimate personal and authorized team capacity management**:
- Only connect accounts and API keys you own or are explicitly authorized to operate.
- Headrace uses official CLIs, official OAuth flows, and official provider APIs. It does **not** include CAPTCHA bypasses, anti-bot evasion, session scraping, or multi-tenant credential reselling.
- Per-provider concurrency limits and pacing guards are enabled by default.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository rather than opening a public issue. Include reproduction steps and affected package versions.
