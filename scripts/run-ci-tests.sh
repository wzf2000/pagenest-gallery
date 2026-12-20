#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PHP_BIN="${PHP_BIN:-php}"
PYTHON_BIN="${PYTHON_BIN:-python3}"
NODE_BIN="${NODE_BIN:-node}"
MODE="${1:-core}"

echo "==> Checking toolchain"
"$PHP_BIN" -v | head -n 1
"$PYTHON_BIN" --version
if command -v "$NODE_BIN" >/dev/null 2>&1; then
  "$NODE_BIN" -v
fi

echo "==> PHP syntax lint (src, bin, config, public)"
while IFS= read -r -d '' file; do
  "$PHP_BIN" -l "$file" >/dev/null
done < <(find src bin config public -maxdepth 4 -type f -name '*.php' -print0)

echo "==> Python syntax check (bin, src)"
"$PYTHON_BIN" -m py_compile bin/prelaunch-lib.py bin/serve-native.py

if command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "==> JS ESM syntax check (public/assets, public/sw.js, integrations/mcp-cli, tests)"
  while IFS= read -r -d '' file; do
    "$NODE_BIN" --check "$file"
  done < <(find public/assets -maxdepth 3 -type f -name '*.js' ! -path 'public/assets/releases/*' -print0)
  "$NODE_BIN" --check public/sw.js
  for mjs in integrations/mcp-cli/*.mjs tests/*.mjs; do
    "$NODE_BIN" --check "$mjs"
  done
  "$NODE_BIN" -e 'const fs=require("fs"); for (const f of ["public/manifest.webmanifest","public/assets/locales/en.json","public/assets/locales/zh-CN.json"]) JSON.parse(fs.readFileSync(f,"utf8"));'
fi

TMP_RUN="$(mktemp -d "${TMPDIR:-/tmp}/gallery-ci-run.XXXXXX")"
trap 'rm -rf "$TMP_RUN"' EXIT

echo "==> Core PHP unit tests"
PHP_TESTS=(
  tests/identity-core.php
  tests/totp.php
  tests/storage-config.php
  tests/storage-signers.php
  tests/oss-cname-signer11.php
  tests/media-delivery-config10.php
  tests/image-metadata7.php
  tests/pro-captcha9.php
  tests/ux12-media-cache.php
  tests/ux12-preview-widths.php
  tests/webauthn.php
)
for t in "${PHP_TESTS[@]}"; do
  echo "  -> $t"
  "$PHP_BIN" "$t" </dev/null >/dev/null
done
echo "  -> tests/visible-images-oracle12.php"
"$PHP_BIN" tests/visible-images-oracle12.php "$TMP_RUN/acl-oracle-report.json" </dev/null >/dev/null

echo "==> Core Python integration tests"
PY_TESTS=(
  tests/integration.py
  tests/phase3.py
  tests/phase4.py
  tests/identity.py
  tests/albums5.py
  tests/sharing5.py
  tests/search7.py
  tests/media-origin-config11.py
  tests/pro-network9.py
  tests/ux12-static-assets.py
  tests/schema8-migration.py
  tests/schema9-migration.py
  tests/schema10-migration.py
  tests/schema11-migration.py
  tests/schema12-migration.py
  tests/v3-trash-quota-audit.py
  tests/v3-fts5-timeline-zip.py
  tests/v3-shares-tokens-webhooks.py
  tests/v3-ai-ocr.py
  tests/v31-core-perf.py
  tests/v32-creator-editor.py
  tests/v33-visual-smart-albums.py
  tests/v34-storage-takeout.py
  tests/v35-embed-theme.py
  tests/v36-gps-map-stats.py
  tests/v37-rss-exporter.py
  tests/v38-ops-upload.py
  tests/v39-proofing-drops.py
  tests/v40-sessions-watermarks.py
  tests/v41-ux-ops-sync.py
  tests/v42-culling-portfolio.py
  tests/v43-governance-passkeys.py
)
if [[ "$MODE" == "--full" ]]; then
  PY_TESTS+=(
    tests/account-mail7.py
    tests/admin-cli.py
    tests/admin-free7.py
    tests/chunks5.py
    tests/legacy-routes.py
    tests/legacy-upload7.py
    tests/listing-indexes12.py
    tests/management5.py
    tests/media-range5.py
    tests/metadata5.py
    tests/pro-abuse9.py
    tests/pro-compat9.py
    tests/pro-presentation9.py
    tests/pro-routes9.py
    tests/profile-privacy9.py
    tests/profilemedia5.py
    tests/shared-assets8.py
    tests/shared-consent8.py
    tests/sharing-free7.py
    tests/two-factor.py
    tests/upload-free7.py
    tests/ux12-media-cache.py
    tests/ux12-preview-widths.py
  )
fi

PHP_DIR="$(dirname "$(command -v "$PHP_BIN")")"
export PATH="$PHP_DIR:$PATH"
export PHP_BIN="$(command -v "$PHP_BIN")"

for t in "${PY_TESTS[@]}"; do
  echo "  -> $t"
  "$PYTHON_BIN" "$t" </dev/null >/dev/null
done

if command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "==> Node.js CLI & MCP integration tests"
  NODE_TESTS=(
    tests/v3-creator-mcp.mjs
  )
  for t in "${NODE_TESTS[@]}"; do
    echo "  -> $t"
    "$NODE_BIN" "$t" </dev/null >/dev/null
  done
fi

echo "==> Static asset build smoke check (isolated temp copy)"
TMP_BUILD="$TMP_RUN/asset-smoke"
mkdir -p "$TMP_BUILD"
cp -R src config public bin "$TMP_BUILD/"
rm -rf "$TMP_BUILD/public/assets/releases" "$TMP_BUILD/config/assets-manifest.json" "$TMP_BUILD/config/local.php"
"$PHP_BIN" "$TMP_BUILD/bin/build-assets.php" "$TMP_BUILD"

echo "==> All CI checks passed ($MODE)"
