#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${DEPLOY_ENV_FILE:-$ROOT/ops/deploy.env}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

usage() {
  cat <<'EOF'
Usage:
  ./scripts/deploy.sh --from-local --confirm-production [--skip-staging]
  ./scripts/deploy.sh --from-release <tag> --confirm-production
  ./scripts/deploy.sh --rollback --confirm-production

Requires gitignored ops/deploy.env (or matching DEPLOY_* environment variables).
EOF
}

MODE=""
RELEASE_TAG=""
CONFIRM=0
SKIP_STAGING=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-local) MODE="local"; shift ;;
    --from-release) MODE="release"; RELEASE_TAG="${2:-}"; shift 2 ;;
    --rollback) MODE="rollback"; shift ;;
    --confirm-production) CONFIRM=1; shift ;;
    --skip-staging) SKIP_STAGING=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ -z "$MODE" ]]; then
  usage
  exit 2
fi

if [[ "$CONFIRM" -ne 1 ]]; then
  echo "Refusing to modify production without explicit --confirm-production flag." >&2
  exit 2
fi

: "${DEPLOY_HOST:?Set DEPLOY_HOST in ops/deploy.env or environment}"
: "${DEPLOY_BASE_DIR:?Set DEPLOY_BASE_DIR in ops/deploy.env or environment}"
DEPLOY_PHP_BIN="${DEPLOY_PHP_BIN:-php}"
DEPLOY_FPM_SERVICE="${DEPLOY_FPM_SERVICE:-gallery-img-fpm.service}"
DEPLOY_HEALTH_LOOPBACK="${DEPLOY_HEALTH_LOOPBACK:-http://127.0.0.1:18771/api/health}"
DEPLOY_HEALTH_PUBLIC="${DEPLOY_HEALTH_PUBLIC:-}"
DEPLOY_KEEP_RELEASES="${DEPLOY_KEEP_RELEASES:-2}"
DEPLOY_KEEP_ASSET_RELEASES="${DEPLOY_KEEP_ASSET_RELEASES:-10}"
DEPLOY_REPO="${DEPLOY_REPO:-}"

health_check() {
  echo "==> Verifying loopback health (${DEPLOY_HEALTH_LOOPBACK})"
  ssh "$DEPLOY_HOST" "curl -fsS -m 5 '${DEPLOY_HEALTH_LOOPBACK}'"
  echo
  if [[ -n "$DEPLOY_HEALTH_PUBLIC" ]]; then
    echo "==> Verifying public HTTPS health (${DEPLOY_HEALTH_PUBLIC})"
    ssh "$DEPLOY_HOST" "curl -fsS -m 10 -A 'Mozilla/5.0 (compatible; PageNestDeployCheck/1.0)' '${DEPLOY_HEALTH_PUBLIC}'"
    echo
  fi
}

if [[ "$MODE" == "rollback" ]]; then
  echo "==> Rolling back ${DEPLOY_HOST}:${DEPLOY_BASE_DIR}/current to previous release"
  ssh "$DEPLOY_HOST" "bash -s" -- "$DEPLOY_BASE_DIR" "$DEPLOY_FPM_SERVICE" <<'REMOTE'
set -euo pipefail
BASE="$1"
FPM_SVC="$2"
CURRENT_TARGET="$(readlink -f "${BASE}/current")"
PREV="$(ls -1dt "${BASE}/releases"/* 2>/dev/null | grep -vxF "$CURRENT_TARGET" | head -n 1 || true)"
if [[ -z "$PREV" || ! -d "$PREV" ]]; then
  echo "No previous release available to roll back to." >&2
  exit 1
fi
echo "Switching current: ${CURRENT_TARGET} -> ${PREV}"
ln -sfn "$PREV" "${BASE}/.current.next"
mv -Tf "${BASE}/.current.next" "${BASE}/current"
sudo systemctl reload-or-restart "$FPM_SVC"
REMOTE
  health_check
  echo "==> Rollback completed."
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_STAGE="$(mktemp -d "${TMPDIR:-/tmp}/gallery-deploy.XXXXXX")"
trap 'rm -rf "$TMP_STAGE"' EXIT

if [[ "$MODE" == "local" ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "Refusing --from-local deploy with dirty Git working tree. Commit changes first." >&2
    exit 2
  fi
  SHA="$(git rev-parse --short=12 HEAD)"
  RELEASE_ID="${STAMP}-${SHA}"
  if [[ "$SKIP_STAGING" -ne 1 ]]; then
    bash "$ROOT/scripts/sync-staging.sh" core
  fi
  git archive --format=tar HEAD | tar -xf - -C "$TMP_STAGE"
elif [[ "$MODE" == "release" ]]; then
  if [[ -z "$RELEASE_TAG" ]]; then
    echo "--from-release requires a release tag (e.g. v1.0.0)." >&2
    exit 2
  fi
  : "${DEPLOY_REPO:?Set DEPLOY_REPO (owner/repo) in ops/deploy.env for --from-release}"
  RELEASE_ID="${STAMP}-${RELEASE_TAG}"
  GH_BIN="${GH_BIN:-gh}"
  echo "==> Downloading verified GitHub Release ${RELEASE_TAG} from ${DEPLOY_REPO}"
  "$GH_BIN" release download "$RELEASE_TAG" -R "$DEPLOY_REPO" -D "$TMP_STAGE" -p "pagenest-gallery-${RELEASE_TAG}.tar.gz" -p "SHA256SUMS.txt"
  (cd "$TMP_STAGE" && shasum -a 256 -c SHA256SUMS.txt)
  mkdir -p "$TMP_STAGE/extracted"
  tar -xzf "$TMP_STAGE/pagenest-gallery-${RELEASE_TAG}.tar.gz" -C "$TMP_STAGE/extracted"
  rm -f "$TMP_STAGE/pagenest-gallery-${RELEASE_TAG}.tar.gz" "$TMP_STAGE/SHA256SUMS.txt"
  TMP_STAGE="$TMP_STAGE/extracted"
fi

REMOTE_RELEASE="${DEPLOY_BASE_DIR}/releases/${RELEASE_ID}"
echo "==> Uploading release ${RELEASE_ID} to ${DEPLOY_HOST}:${REMOTE_RELEASE}"
ssh "$DEPLOY_HOST" "mkdir -p '${DEPLOY_BASE_DIR}/releases' '${DEPLOY_BASE_DIR}/shared/assets-releases' '${DEPLOY_BASE_DIR}/shared/site-assets' '${DEPLOY_BASE_DIR}/shared/config' '${REMOTE_RELEASE}'"
rsync -az \
  --exclude='.git/' \
  --exclude='.github/' \
  --exclude='ops/' \
  --exclude='var/' \
  --exclude='tests/' \
  --exclude='public/assets/releases/' \
  --exclude='config/assets-manifest.json' \
  --exclude='config/local.php' \
  "$TMP_STAGE/" "${DEPLOY_HOST}:${REMOTE_RELEASE}/"

echo "==> Building static assets, linking shared overlays, and atomically switching current"
ssh "$DEPLOY_HOST" "bash -s" -- "$DEPLOY_BASE_DIR" "$REMOTE_RELEASE" "$DEPLOY_PHP_BIN" "$DEPLOY_FPM_SERVICE" "$DEPLOY_KEEP_RELEASES" "$DEPLOY_KEEP_ASSET_RELEASES" <<'REMOTE'
set -euo pipefail
BASE="$1"
REL="$2"
PHP_BIN="$3"
FPM_SVC="$4"
KEEP_RELEASES="$5"
KEEP_ASSETS="$6"

# Copy site-specific local config & assets as real files (AssetDelivery refuses symlinks).
if [[ -f "${BASE}/shared/config/local.php" ]]; then
  cp -p "${BASE}/shared/config/local.php" "${REL}/config/local.php"
fi
if compgen -G "${BASE}/shared/site-assets/*" >/dev/null; then
  cp -p "${BASE}/shared/site-assets/"* "${REL}/public/assets/"
fi

# Hardlink existing hashed static asset releases into this release (zero extra disk, zero symlinks).
mkdir -p "${REL}/public/assets/releases"
if compgen -G "${BASE}/shared/assets-releases/*" >/dev/null; then
  cp -al "${BASE}/shared/assets-releases/"* "${REL}/public/assets/releases/"
fi

# Build current release static manifest and sync new hash back to shared/assets-releases.
BUILD_OUT="$("$PHP_BIN" "${REL}/bin/build-assets.php" "${REL}")"
echo "Asset build: ${BUILD_OUT}"
NEW_VER="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["version"])' "$BUILD_OUT")"
if [[ ! -d "${BASE}/shared/assets-releases/${NEW_VER}" ]]; then
  cp -al "${REL}/public/assets/releases/${NEW_VER}" "${BASE}/shared/assets-releases/${NEW_VER}"
fi

# Prune shared static asset builds beyond KEEP_ASSETS (never deleting NEW_VER).
mapfile -t ASSET_DIRS < <(ls -1dt "${BASE}/shared/assets-releases"/* 2>/dev/null || true)
if (( ${#ASSET_DIRS[@]} > KEEP_ASSETS )); then
  for old in "${ASSET_DIRS[@]:KEEP_ASSETS}"; do
    [[ "$(basename "$old")" == "$NEW_VER" ]] && continue
    rm -rf "$old"
  done
fi

# Quick PHP syntax sanity check on entrypoint before flipping symlink.
"$PHP_BIN" -l "${REL}/public/index.php" >/dev/null

# Atomic symlink flip.
ln -sfn "$REL" "${BASE}/.current.next"
mv -Tf "${BASE}/.current.next" "${BASE}/current"

# Reload PHP-FPM cleanly so OPcache picks up the new release.
sudo systemctl reload-or-restart "$FPM_SVC"

# Prune old code releases beyond KEEP_RELEASES (never deleting active target).
ACTIVE_REAL="$(readlink -f "${BASE}/current")"
mapfile -t REL_DIRS < <(ls -1dt "${BASE}/releases"/* 2>/dev/null || true)
if (( ${#REL_DIRS[@]} > KEEP_RELEASES )); then
  for old in "${REL_DIRS[@]:KEEP_RELEASES}"; do
    [[ "$(readlink -f "$old")" == "$ACTIVE_REAL" ]] && continue
    rm -rf "$old"
  done
fi
REMOTE

health_check
echo "==> Production deployment ${RELEASE_ID} succeeded."
