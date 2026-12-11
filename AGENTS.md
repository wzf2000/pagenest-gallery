# Engineering Guidelines (AGENTS.md)

## Overview

This repository is the single source of truth for **PageNest Gallery**, a standalone PHP 8.2 + SQLite (`schema 8`) + native ESM image/media gallery.

If a local gitignored `ops/AGENTS.local.md` file exists in your workspace, read it before performing any remote staging or production deployment actions—it contains host-specific operational details that intentionally stay out of Git.

## Architecture & Hard Boundaries

1. **Public Webroot & Data Isolation**:
   - `public/` is the sole web document root.
   - All runtime state (SQLite DBs, `secret.key`, sessions, local media, profile assets, queues) lives outside `public/` in `APP_VAR_DIR`.
   - Never commit credentials, private runtime snapshots, personal domains, server paths, or unlicensed third-party media into Git. Use `config/local.php` (gitignored), environment variables, or protected external `0600` credential files.
2. **Storage & ACL Invariants**:
   - Object storage buckets remain private; every media request validates image + parent album ACL before issuing short-lived method-bound signed URLs (`60s` default) or proxying.
   - Never change an existing storage profile's bucket/endpoint/prefix/fingerprint in place; `APP_MEDIA_ORIGINS` only alters browser delivery origin, Host signing, and CSP.
   - Never relax SSRF guards on remote uploads, webhook delivery targets, or AI Vision endpoints, or fixed binary paths/limits on FFmpeg/ffprobe and bounded HEIC converters.
3. **Static Assets & Symlink Security**:
   - `src/AssetDelivery.php` deliberately rejects symlinks inside `public/assets/`. Do **not** weaken this check.
   - Build immutable hashed releases via `php bin/build-assets.php` during deployment/CI (never inside web requests). Preserve previous asset release directories on servers so cached HTML pages continue to resolve older ES module graphs.
4. **Database Schema Discipline & CLI Workers**:
   - Current schema version is `schema 8`. Never run DDL on normal HTTP requests; keep schema migrations explicit, transactional, and reversible via verified backups (`php bin/migrate.php --backup-only` → `php bin/migrate.php --execute` → `php bin/rebuild-search-index.php`).
   - Heavy background work (trash expiry/cleanup via `bin/media-expiry.php`, FTS5 index rebuilds via `bin/rebuild-search-index.php`, async webhook delivery via `bin/webhook-deliver.php`, and optional AI Vision/OCR analysis via `bin/ai-worker.php`) runs strictly in bounded CLI workers, never blocking HTTP requests.
   - Never restore an older database snapshot over newer production writes without reconciling new uploads first.
5. **Feature Flags & Security Defaults**:
   - Feature switches in `config/features.php` / `APP_FEATURES` must gate both backend endpoints and frontend UI.
   - Disabling accounts must not break guest CSRF; disabling albums must not bypass existing album ACLs.
   - Optional integrations (CAPTCHA, analytics, access consent, automatic expiry, AI Vision/OCR `ai_tagging => false`, server HEIC transcoding `heic_server_transcode => false`) remain off by default unless explicitly configured.

## Development, Testing & Release Workflow

1. **Local Development**:
   - Edit code only in this repository; run `./bin/serve` (PHP 8.2) for local preview and `./scripts/run-ci-tests.sh` for fast verification.
2. **CI & GitHub Releases**:
   - `.github/workflows/ci.yml` runs on pushes to `main` and pull requests.
   - Pushing a version tag `vX.Y.Z` triggers `.github/workflows/release.yml`, which runs CI and publishes a verified tarball + `SHA256SUMS.txt` on GitHub Releases.
   - Keep GitHub Release notes consistently bilingual (**简体中文** first with `<a href="#english">English</a>` jump link, followed by the full English section) and update `CHANGELOG.md` before tagging.
3. **Staging & Production Deployment**:
   - Sync and verify on remote staging via `./scripts/sync-staging.sh`.
   - Production uses atomic `releases/<version>` + `current` symlink switching via `./scripts/deploy.sh` (requires explicit `--confirm-production` flag and clean Git state or verified GitHub Release tag).
   - **Never deploy to production automatically** without explicit user authorization.
