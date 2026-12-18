#!/usr/bin/env bash
set -euo pipefail

# End-to-end local Headrace walkthrough inside an ephemeral $HEADRACE_HOME.
# Does not touch ~/.headrace, ~/.codex, ~/.claude, or ~/.gemini.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CLI="${REPO_ROOT}/packages/cli/dist/bin.js"

if [[ ! -f "${CLI}" ]]; then
  echo "Building Headrace workspaces first..."
  (cd "${REPO_ROOT}" && npm run build)
fi

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
TMP_HOME="$(mktemp -d "${TMP_BASE}/headrace-demo-XXXXXX")"
trap 'rm -rf "${TMP_HOME}"' EXIT INT TERM
export HEADRACE_HOME="${TMP_HOME}"

WORKSPACE="demo-payments"

echo "1. Seeding synthetic 5-account reservoir pool..."
node "${CLI}" pool demo
node "${CLI}" pool status

echo ""
echo "2. Simulating reset-urgency routing..."
node "${CLI}" route "Harden Stripe webhook idempotency and add Postgres migration" \
  --class backend_implementation --weight heavy

echo ""
echo "3. Posting verified contract and failed attempt to Hive Blackboard..."
node "${CLI}" hive post \
  --workspace "${WORKSPACE}" \
  --kind interface_contract \
  --title "Webhook Event Deduplication" \
  --summary "Persist Stripe event.id with a unique constraint inside the billing transaction before applying credits." \
  --files src/webhooks.ts:42-68 \
  --tags stripe,idempotency \
  --verified

node "${CLI}" hive post \
  --workspace "${WORKSPACE}" \
  --kind failed_attempt \
  --title "In-memory Set deduplication lost events across restarts" \
  --summary "Using a process-local Set failed crash-recovery tests when the worker restarted mid-retry." \
  --files src/webhooks.ts:15-30 \
  --tags stripe,crash-recovery \
  --verified

echo ""
echo "4. Querying Hive Blackboard via code-aware BM25..."
node "${CLI}" hive query "stripe idempotency webhook" --workspace "${WORKSPACE}"

echo ""
echo "5. Compiling a Failover Handoff Capsule..."
node "${CLI}" hive handoff \
  --workspace "${WORKSPACE}" \
  --goal "Finish Stripe webhook idempotency tests and verify crash recovery"

echo ""
echo "6. Running Auto-Composer + Spillover Memory Consolidation..."
node "${CLI}" compose "Ship Stripe webhook idempotency with MicroVM CI" \
  --pack backend-cicd --workspace "${WORKSPACE}" --run

node "${CLI}" hive consolidate --workspace "${WORKSPACE}" --mode auto
node "${CLI}" savings
