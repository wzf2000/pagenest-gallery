# Deployment & Atomic Release Guide

PageNest Gallery supports atomic zero-downtime code deployments using versioned release directories and a `current` symlink.

## Recommended Server Directory Layout

```text
<DEPLOY_BASE_DIR>/
├── current -> releases/<version>       # Active release symlink
├── releases/
│   ├── <prev-version>/                 # Retained for instant rollback
│   └── <active-version>/               # Active code + built manifest
├── shared/
│   ├── assets-releases/                # Accumulated hashed static bundles (kept: 10)
│   ├── config/local.php                # Optional site-specific branding overrides
│   └── site-assets/                    # Optional custom assets copied into public/assets/
├── staging/                            # Isolated remote test directory (never served)
└── private/                            # Mode 0700 runtime DB, secret.key, 0600 credentials
```

## Important Nginx & PHP-FPM Details

- Point Nginx `root` to `<DEPLOY_BASE_DIR>/current/public` and set:
  ```nginx
  fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;
  ```
  Using `$realpath_root` ensures Nginx resolves `current` to the concrete release path per request so PHP OPcache never mixes old and new files across symlink flips.
- `src/AssetDelivery.php` refuses symlinks inside `public/assets/` for security. During deployment, `scripts/deploy.sh` hardlink-copies (`cp -al`) existing hashed builds from `shared/assets-releases/` into the new release's `public/assets/releases/` (zero extra disk space, zero symlinks), runs `php bin/build-assets.php`, and syncs the new hash back into `shared/assets-releases/`.
- Always validate the dedicated loopback Nginx config as the unprivileged service user (never as `root`, which can alter temp directory ownership).
- See sanitized config templates under `deploy/*.example`.

## Workflows

### 1. Remote Staging Verification

Configure local gitignored `ops/deploy.env` (see `deploy/deploy.env.example`), then run:

```sh
./scripts/sync-staging.sh
```

### 2. Deploy a GitHub Release Tag (Recommended for Production)

Create a tagged release via Git + GitHub Actions:

```sh
git tag -a v3.0.0 -m "Release v3.0.0"
git push origin v3.0.0
```

Once `.github/workflows/release.yml` finishes publishing the verified tarball and `SHA256SUMS.txt`:

```sh
./scripts/deploy.sh --from-release v3.0.0 --confirm-production
```

### 3. Deploy Directly from Clean Local Git HEAD

```sh
./scripts/deploy.sh --from-local --confirm-production
```

### 4. Instant Rollback

Atomically flip `current` back to the previous retained code release and reload PHP-FPM (never overwrites production SQLite data):

```sh
./scripts/deploy.sh --rollback --confirm-production
```

### 5. Upgrading Existing `schema 7`–`11` Databases to `schema 12` (`v3.2.0`)

Before switching production traffic (or right after deploying the release before opening public requests), back up and migrate the SQLite database explicitly with `APP_VAR_DIR` pointing to the private runtime directory (`bin/migrate.php` handles `schema 7/8/9/10/11 → 12` atomically):

```sh
# 1. Inspect current schema version and integrity (read-only)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. Create a verified timestamped backup via VACUUM INTO under <APP_VAR_DIR>/backups/
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. Apply additive migration inside BEGIN IMMEDIATE and verify integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. Backfill EXIF captured_at and populate the SQLite FTS5 search index
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php

# 5. Backfill pure PHP GD perceptual dHash & 5-color palettes (preview first)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --dry-run --limit=200
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --execute --limit=200

# 6. Optional: convert legacy .th.png / .md.png derivatives to WebP (bounded batches)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-derivatives.php --dry-run --limit=50
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-derivatives.php --execute --limit=50
```

### 6. Resumable Cross-Profile Storage Migration (`bin/storage-migrate.php`)

Never modify an existing storage profile's bucket, endpoint, prefix, or fingerprint in place. Instead, register a second profile in `APP_STORAGE_PROFILES` and migrate batches safely:

```sh
# Preview candidate count (read-only, zero DB/object writes)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime \
  php current/bin/storage-migrate.php --from=local --to=s3_target --batch=50 --dry-run

# Migrate a verified batch and enqueue unreferenced source keys in storage_cleanup AFTER commit
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime \
  php current/bin/storage-migrate.php --from=local --to=s3_target --batch=50 --verify-sha256 --delete-source --execute

# Drain storage_cleanup only after validating live HTTP reads on the target profile
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/storage-cleanup.php 50
```

### 7. Portable Takeout Archive Export & Import (`pagenest-takeout-v1`)

Export structured metadata (excluding password hashes, emails, TOTP secrets, API keys, delete hashes, and internal storage paths) plus SHA-256-verified originals outside `public/` and `APP_VAR_DIR`:

```sh
# Dry-run & export (creates 0700 dirs and 0600 manifest/media)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime \
  php current/bin/export-archive.php --out=/abs/takeout-dir --user=alice --dry-run
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime \
  php current/bin/export-archive.php --out=/abs/takeout-dir --user=alice --execute

# Validate & idempotently import into an existing active target account on another instance
APP_VAR_DIR=/srv/new-gallery/private/runtime \
  php current/bin/import-archive.php --in=/abs/takeout-dir --user=alice --dry-run
APP_VAR_DIR=/srv/new-gallery/private/runtime \
  php current/bin/import-archive.php --in=/abs/takeout-dir --user=alice --execute
```

### 8. Background Workers & Optional systemd Timers

Install the maintenance unit templates from `deploy/systemd/` as needed:

- **Core Maintenance (`gallery-img-maintain.timer`)**: runs `bin/media-expiry.php --execute` (including soft-delete Recycle Bin purge, expired/30-day-revoked `user_sessions` purge, and >14-day `var_dir/cache/wm/` watermark cache cleanup) and `bin/storage-cleanup.php` + `bin/uploads-cleanup.php`.
- **Async Webhooks (`deploy/systemd/gallery-img-webhook.{service,timer}.example`)**: runs `bin/webhook-deliver.php --limit=50` every 30s when `webhooks` is enabled.
- **Optional AI Vision & OCR (`deploy/systemd/gallery-img-ai.{service,timer}.example`)**: runs `bin/ai-worker.php --limit=10` every 30s (exits immediately as a no-op unless `ai_tagging => true`).

```sh
sudo cp deploy/systemd/gallery-img-webhook.service.example /etc/systemd/system/gallery-img-webhook.service
sudo cp deploy/systemd/gallery-img-webhook.timer.example /etc/systemd/system/gallery-img-webhook.timer
sudo cp deploy/systemd/gallery-img-ai.service.example /etc/systemd/system/gallery-img-ai.service
sudo cp deploy/systemd/gallery-img-ai.timer.example /etc/systemd/system/gallery-img-ai.timer
sudo systemctl daemon-reload
sudo systemctl enable --now gallery-img-webhook.timer
# Enable AI worker only if APP_FEATURES enables ai_tagging:
sudo systemctl enable --now gallery-img-ai.timer
```

### 9. Reverse-Proxy Notes for Waves E–J Features

- **Embed Widgets (`embed_widgets => true`)**: Do not override `X-Frame-Options` globally in Nginx with `add_header ... always;` if you want `/embed/album/:id` and `/embed/s/:token` to remain iframe-embeddable. PageNest already emits `X-Frame-Options: DENY` and `frame-ancestors 'none'` on every other route and every error response, and emits `frame-ancestors *` strictly on `200 OK` `/embed/*` responses.
- **Public Atom Feeds (`rss_feeds => true`)**: `/feed.xml` and `/user/:username/feed.xml` emit `Cache-Control: public, max-age=60` and weak `ETag` headers for conditional `304 Not Modified` responses. Disable via `APP_FEATURES='{"rss_feeds":false}'`; private-site mode (`APP_SITE_PRIVATE=1`) automatically returns `404` and omits HTML auto-discovery tags.
- **Privacy GPS Map (`photo_map => true`)**: `/map` uses strictly embedded self-hosted SVG continent paths (zero external tile hosts) and requires zero CSP relaxations. `users.store_location` defaults to `0` (OFF) for every account.
- **Write-Only Drop Links (`drop_links => true`)**: `/drop/:token` accepts guest uploads bounded by `max_upload_bytes` and per-drop byte/file quotas. Ensure reverse-proxy `client_max_body_size` matches your configured upload ceiling.
- **Dynamic Share Watermarks (`watermarks => true`)**: Watermarked `/s/:token/media/:id/medium` requests are rendered via PHP GD (with built-in bitmap fallback requiring zero system fonts) and cached atomically under `<APP_VAR_DIR>/cache/wm/` (bounded at 250 files / 128 MiB). Optional system CJK TTF fonts improve CJK watermark rendering; no external services or buckets need public ACLs.
- **Zero-Downtime Online Hot SQLite Backups (`bin/backup.php`)**: Run `php bin/backup.php --var=/abs/var_dir --out=/abs/backups --keep=7 --dry-run` to preview, then `--execute` to create a WAL-consistent `VACUUM INTO` snapshot (`pagenest-db-YYYYMMDD-HHMMSS.sqlite`), verify `PRAGMA quick_check`, write a matching `.sha256` checksum, and prune older snapshots beyond `--keep`. `--out` must never point inside `public/`. Admins can also trigger a rate-limited on-demand download from `/manage/diagnostics` (`POST /api/manage/diagnostics/backup`).
- **Generic OIDC SSO (`oidc_login => false` by default)**: Configure `oidc` inside `config/local.php` or via `APP_OIDC_NAME`, `APP_OIDC_AUTHORIZE_URL`, `APP_OIDC_TOKEN_URL`, `APP_OIDC_USERINFO_URL`, `APP_OIDC_CLIENT_ID`, `APP_OIDC_CLIENT_SECRET`, and `APP_OIDC_SCOPES`, then enable `oidc_login` via `APP_FEATURES`. All OIDC endpoints must use HTTPS in production (`APP_OIDC_ALLOW_HTTP_LOOPBACK=1` is strictly for loopback testing).
- **Passkeys / WebAuthn (`passkeys => true`)**: Browser WebAuthn requires a secure context (`https://` in production, or `http://localhost` / `http://127.0.0.1` in local development/testing) and `APP_BASE_URL` matching the exact browser origin (scheme + host + non-default port).
