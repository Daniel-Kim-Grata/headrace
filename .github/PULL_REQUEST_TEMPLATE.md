## Summary
Describe what changed and why.

## Verification
- [ ] `npm run build`
- [ ] `npm test`
- [ ] `npm run lint`
- [ ] Added or updated unit/integration tests covering the change

## Security & Isolation Checklist (if applicable)
- [ ] Preserves `0700`/`0600` vault and state file permissions with `O_NOFOLLOW`
- [ ] Preserves trust-tier (`public` / `private` / `regulated`) and ZDR (`requireZeroDataRetention`) isolation
- [ ] Preserves cross-family adversarial review isolation and sandbox write quarantine
- [ ] Zero secrets, personal paths, or credentials added
