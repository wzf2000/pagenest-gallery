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

### 5. Upgrading Existing `schema 7` Databases to `v3.0.0` (`schema 8`)

Before switching production traffic (or right after deploying the `v3.0.0` release before opening public requests), back up and migrate the SQLite database explicitly with `APP_VAR_DIR` pointing to the private runtime directory:

```sh
# 1. Inspect current schema version and integrity (read-only)
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. Create a verified timestamped backup via VACUUM INTO under <APP_VAR_DIR>/backups/
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. Apply additive schema 8 migration inside BEGIN IMMEDIATE and verify integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. Backfill EXIF captured_at and populate the SQLite FTS5 search index
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php
```

### 6. Background Workers & Optional systemd Timers

Install the maintenance unit templates from `deploy/systemd/` as needed:

- **Core Maintenance (`gallery-img-maintain.timer`)**: runs `bin/media-expiry.php --execute` (including soft-delete Recycle Bin purge) and `bin/storage-cleanup.php` + `bin/uploads-cleanup.php`.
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
