#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${DEPLOY_ENV_FILE:-$ROOT/ops/deploy.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

: "${DEPLOY_HOST:?Set DEPLOY_HOST in ops/deploy.env or environment}"
: "${DEPLOY_BASE_DIR:?Set DEPLOY_BASE_DIR in ops/deploy.env or environment}"
DEPLOY_PHP_BIN="${DEPLOY_PHP_BIN:-php}"
STAGING_DIR="${DEPLOY_BASE_DIR}/staging"
TEST_MODE="${1:-core}"

echo "==> Syncing working tree to ${DEPLOY_HOST}:${STAGING_DIR}"
ssh "$DEPLOY_HOST" "mkdir -p '${STAGING_DIR}'"
rsync -az --delete \
  --exclude='.git/' \
  --exclude='ops/' \
  --exclude='var/' \
  --exclude='node_modules/' \
  --exclude='config/local.php' \
  --exclude='config/assets-manifest.json' \
  --exclude='public/assets/releases/' \
  --exclude='__pycache__/' \
  --exclude='.DS_Store' \
  "$ROOT/" "${DEPLOY_HOST}:${STAGING_DIR}/"

echo "==> Running remote CI suite (${TEST_MODE}) using ${DEPLOY_PHP_BIN}"
ssh "$DEPLOY_HOST" "cd '${STAGING_DIR}' && PHP_BIN='${DEPLOY_PHP_BIN}' bash scripts/run-ci-tests.sh '${TEST_MODE}'"
echo "==> Remote staging verification passed."
