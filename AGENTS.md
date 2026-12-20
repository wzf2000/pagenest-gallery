# Engineering Guidelines (AGENTS.md)

## Overview

This repository is the single source of truth for **PageNest Gallery**, a standalone PHP 8.2 + SQLite (`schema 12`) + native ESM image/media gallery.

If a local gitignored `ops/AGENTS.local.md` file exists in your workspace, read it before performing any remote staging or production deployment actions—it contains host-specific operational details that intentionally stay out of Git.

## Architecture & Hard Boundaries

1. **Public Webroot & Data Isolation**:
   - `public/` is the sole web document root.
   - All runtime state (SQLite DBs, `secret.key`, sessions, local media, profile assets, queues) lives outside `public/` in `APP_VAR_DIR`.
   - Never commit credentials, private runtime snapshots, personal domains, server paths, or unlicensed third-party media into Git. Use `config/local.php` (gitignored), environment variables, or protected external `0600` credential files.
2. **Storage & ACL Invariants**:
   - Object storage buckets remain private; every media request validates image + parent album ACL before issuing short-lived method-bound signed URLs (`60s` default) or proxying.
   - Never change an existing storage profile's bucket/endpoint/prefix/fingerprint in place; use `bin/storage-migrate.php` to migrate rows/objects between two distinct configured profiles (`--dry-run` first, enqueue old keys to `storage_cleanup` only after commit). `APP_MEDIA_ORIGINS` only alters browser delivery origin, Host signing, and CSP.
   - Never relax SSRF guards on remote uploads, webhook delivery targets, or AI Vision endpoints, or fixed binary paths/limits on FFmpeg/ffprobe and bounded HEIC converters.
   - `/embed/album/:id` and `/embed/s/:token` (`embed_widgets => true`) relax `X-Frame-Options` and emit `frame-ancestors *` strictly ONLY on `200 OK` responses for public/unlisted password-free albums and shares; every other route and every error response retains `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
   - Privacy-first GPS boundary (`schema 10`): `users.store_location` defaults to `0` (OFF); `images.gps_lat` and `images.gps_lng` are parsed only when `store_location=true` and `exif_mode='preserve'`, never written to `exif_json`, and never exposed outside owner-authenticated private endpoints (`/api/map/points`).
   - Public Atom 1.0 feeds (`rss_feeds => true`): `GET /feed.xml` and `GET /user/:username/feed.xml` return `403` when disabled and `404` when `APP_SITE_PRIVATE=1` or the target user is private/blocked/inactive. Output is strictly anonymous/session-independent (only `public`, `approved`, non-sensitive, non-deleted, non-expired, and public password-free album items; zero GPS/EXIF).
   - System Diagnostics & Taxonomy Hygiene (Wave H): `GET /api/manage/diagnostics` and `POST /api/manage/diagnostics/check` are strictly admin browser-only (`PRAGMA quick_check` read-only + `StatsRepair::inspect()`); `POST /api/tags/merge` and `POST /api/tags/prune-unused` run inside `BEGIN IMMEDIATE` transactions with immediate `SearchIndex::syncMany()` updates and `AuditLog` entries. `POST /api/uploads/preflight` (rate-limited, max 50 hashes) only reports matching owned image IDs.
   - Client Proofing, Drop Links & Share Insights (Wave I, `schema 11`):
     - `client_proofing => true`: anonymous visitors pick/rate/comment via signed HttpOnly cookie + CSRF + rate limits without exposing picks from other clients; webhook event `share.proofing_updated`.
     - `drop_links => true`: `/drop/:token` is strictly write-only (`noindex`, `no-referrer`, zero read access to existing album contents), enforcing expiry, optional password, file/byte caps, owner `StorageQuota`, rate limits, and default `require_moderation = 1`.
     - `share_daily_stats` records zero-tracker aggregate UTC daily `views`/`downloads` counts only (zero IPs or fingerprints).
   - Active Browser Sessions & Non-Destructive Per-Share Watermarks (Wave J, `schema 11`):
     - `user_sessions` stores HMAC-SHA256 hashes of PHP session IDs only (never plaintext IDs), throttles `last_seen_at` updates to once per 5 minutes, revokes immediately on logout / single revoke / `revoke-others` / `session_version` bump, and purges expired or >30-day revoked rows via `bin/media-expiry.php`.
     - Per-share `watermark_mode` (`none|corner|tiled`) and `watermark_text` (`<= 48` chars) render dynamically via pure PHP GD strictly on `/s/:token/media/:id/medium` (JPEG/PNG/WebP; videos and GIFs pass through) with bounded cache under `var_dir/cache/wm/` (14-day expiry via `bin/media-expiry.php`). Stored original and derivative bytes/SHA-256 are never mutated, and watermarked responses never redirect to S3/OSS presigned URLs.
   - Zero-Flash LQIP, Dead-Letter Retry, Audit Export & Sync CLI (Wave K, `schema 11` zero DDL):
     - Dominant-color/palette CSS placeholders validate strict `#rrggbb` hex values; animated GIF tiles show static posters with hover/tap playback toggle (`prefers-reduced-motion` aware); `lens:` search operator queries `exif_json.lens_model` only when `exif_mode='preserve'`.
     - Admin browser-only retry endpoints (`POST /api/manage/webhooks/deliveries/:id/retry`, `POST /api/manage/diagnostics/retry-queue`), streaming audit export (`GET /api/manage/audit/export?format=csv|json`, max 10,000 rows, CSV formula neutralization), online hot backups (`bin/backup.php` and rate-limited `POST /api/manage/diagnostics/backup` rejecting `--out` inside `public/`), and `POST /api/uploads/preflight` enforcing `upload` API key scope.
   - Owner Culling, Creator Portfolio & Batch Rename (Wave L, `schema 12`):
     - Owner-only `images.rating` (`0–5`) and `images.cull_flag` (`none|pick|reject`) plus `rating:`/`flag:` operators remain strictly private and never appear in public listings, RSS feeds, embeds, or shares.
     - `albums.is_featured`, `albums.cover_focal_x/y` (`0–100`), `users.portfolio_layout`, validated HTTPS `users.social_links_json` (max 5), and allowlisted `images.license` (emitted as Atom `<rights>`).
   - Access Governance, Passkeys, Generic OIDC & Burn-After-Read Shares (Wave M, `schema 12`, zero DDL):
     - `auth.registration_mode` (`open|invite_only|closed`, default `'open'`) and SHA-256 hashed `invite_codes` (`invite_codes => true`) are enforced across both `AuthModule::register()` (atomic `BEGIN IMMEDIATE` redemption) and `OAuthModule::register()` (already-linked OAuth users continue logging in). Plaintext invite codes are shown once on creation and never stored.
     - Pure PHP 8.2 zero-dep `src/WebAuthn.php` (`passkeys => true`) enforces strictly bounded RFC 8949 minimal CBOR (<= 64 KiB, depth <= 8, elements <= 64), COSE -> ASN.1 DER/PEM for ES256 (`-7`) & RS256 (`-257`), exact origin/`rpIdHash`/UP/AT checks, single-use session challenges, and clone `signCount` rollback rejection (max 10 credentials/user).
     - Optional generic OIDC SSO (`oidc_login => false` by default, PKCE S256) reuses `oauth_accounts` (`provider='oidc'`), enforcing HTTPS outside explicit loopback testing (`allow_http_loopback`).
     - Share `max_views` (`1` = burn-after-read) and `max_downloads` caps decrement atomically; view caps are enforced strictly on `GET /api/s/:token` (`page=1`) so media previews remain intact on the first open while subsequent opens return `410`; security webhook events: `auth.passkey_added`, `invite.redeemed`, `share.limit_reached`.
3. **Static Assets & Symlink Security**:
   - `src/AssetDelivery.php` deliberately rejects symlinks inside `public/assets/`. Do **not** weaken this check.
   - Build immutable hashed releases via `php bin/build-assets.php` during deployment/CI (never inside web requests). Preserve previous asset release directories on servers so cached HTML pages continue to resolve older ES module graphs.
4. **Database Schema Discipline & CLI Workers**:
   - Current schema version is `schema 12`. Never run DDL on normal HTTP requests; keep schema migrations explicit, transactional, and reversible via verified backups (`bin/migrate.php` supports `schema 7/8/9/10/11 → 12`: `--backup-only` → `--execute` → `bin/rebuild-search-index.php` → `bin/backfill-visual-index.php`).
   - Heavy background and operational work runs strictly in bounded CLI workers, never blocking HTTP requests: `bin/backup.php` (online hot SQLite `VACUUM INTO` backup + SHA-256 + retention pruning), `bin/media-expiry.php` (trash expiry/cleanup + expired session & watermark cache purge), `bin/rebuild-search-index.php` (FTS5 rebuild & `captured_at` backfill), `bin/rebuild-derivatives.php` (WebP derivative conversion), `bin/backfill-visual-index.php` (GD dHash & 5-color palette backfill), `bin/storage-migrate.php` (resumable cross-profile storage migration), `bin/export-archive.php` & `bin/import-archive.php` (portable zero-lock-in Takeout export/import), `bin/webhook-deliver.php` (async webhook delivery), and `bin/ai-worker.php` (optional AI Vision/OCR analysis).
   - Never restore an older database snapshot over newer production writes without reconciling new uploads first.
5. **Feature Flags & Security Defaults**:
   - Feature switches in `config/features.php` / `APP_FEATURES` must gate both backend endpoints and frontend UI.
   - Disabling accounts must not break guest CSRF; disabling albums must not bypass existing album ACLs.
   - Optional integrations (CAPTCHA, analytics, access consent, automatic expiry, generic OIDC SSO `oidc_login => false`, AI Vision/OCR `ai_tagging => false`, server HEIC transcoding `heic_server_transcode => false`) remain off by default unless explicitly configured.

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
