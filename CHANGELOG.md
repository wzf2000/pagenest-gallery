# Changelog

All notable changes to **PageNest Gallery** are documented in this file.

## [3.2.0] - 2026-12-20 (Consolidated Post-v3.1.0 Waves K–M — `schema 12`)

> Consolidates Post-v3.1.0 **Wave K** (zero-flash LQIP, animated GIF hover-play, `lens:` EXIF search, queue retry, audit export, hot SQLite backup, `pagenest sync` CLI), **Wave L** (unified `schema 12`, owner culling & Smart Album synergy, creator portfolio showcase, focal point, licensing, batch pattern rename & metadata export), and **Wave M** (`open`/`invite_only`/`closed` registration governance & invite codes, pure PHP 8.2 zero-dep Passkeys/WebAuthn, generic OIDC SSO, burn-after-read share caps & security webhooks).

### Wave M (`feat/v3.2-governance-passkeys`, `schema 12`, Zero New DDL)
- **Registration Governance & Invite Codes (`src/InviteCodes.php`, `src/Modules/InvitesModule.php`, `public/assets/ui/invites-ui.js`, `/manage/invites`)**:
  - Feature-gated (`invite_codes => true`) registration policy `auth.registration_mode` (`open` | `invite_only` | `closed`, default `'open'`) exposed in `/api/site` & `/api/auth/providers` and editable in `/manage/settings` (`AuditLog`: `settings.update`).
  - Admin browser-only `/api/manage/invites` (`GET`, `POST`, `DELETE`) issues high-entropy 27-char codes (`PN-XXXX-XXXX-XXXX-XXXX-XXXX`), storing only SHA-256 `code_hash` + 8-char `code_prefix` (`AuditLog`: `invite.create` / `invite.revoke`) and showing plaintext once with copyable `/signup?invite=...` link.
  - Atomic `BEGIN IMMEDIATE` redemption in `AuthModule::register()` applies `default_quota_bytes` to `users.quota_bytes` (`AuditLog`: `invite.redeem`, Webhook: `invite.redeemed`). Enforces `closed`/`invite_only` across both local registration and `OAuthModule` auto-registration branches while allowing already-linked OAuth users to sign in normally.
- **Pure PHP 8.2 Zero-Dep Passkeys / WebAuthn (`src/WebAuthn.php`, `src/Modules/PasskeyModule.php`, `public/assets/ui/passkeys-ui.js`)**:
  - Feature-gated (`passkeys => true`) strictly bounded RFC 8949 minimal CBOR decoder (max 64 KiB, depth 8, 64 elements) and COSE → ASN.1 DER/PEM encoder for ES256 (`-7`) & RS256 (`-257`) using built-in `openssl_verify()`.
  - Supports up to 10 named credentials per user on `/settings/security` (`/api/account/passkeys*`, `AuditLog`: `auth.passkey_added` / `auth.passkey_removed`, Webhook: `auth.passkey_added`) and passwordless login on `/login` (`/api/auth/passkey/options`, `/api/auth/passkey/verify`, `AuditLog`: `auth.passkey_login`, recording `user_sessions`).
- **Generic OIDC SSO, Burn-After-Read Share Caps & Security Webhooks (`src/OidcCredentials.php`, `src/OidcClient.php`, `src/Modules/OAuthModule.php`, `src/ShareLinks.php`, `src/Webhooks.php`)**:
  - Default-OFF generic OIDC provider (`oidc_login => false`) configured via `config/local.php` `['oidc']` or `APP_OIDC_*` env vars, reusing `oauth_accounts` (`provider='oidc'`) with PKCE S256 and strict HTTPS validation outside explicit loopback testing.
  - Added `max_views` (`1` = burn-after-read) and `max_downloads` (`0..100000`) to `POST /api/shares` & `PATCH /api/shares/:id` with atomic checks; view caps consume strictly on `GET /api/s/:token` (`page=1`) so first-open previews stay intact while subsequent opens return `410`; download caps enforce atomically on `/original` downloads & `/api/s/:token/zip`.
  - Extended `Webhooks::EVENTS` and `/manage/webhooks` with `auth.passkey_added`, `invite.redeemed`, `share.limit_reached` (and synced `share.proofing_updated` checkbox).
- **Tests & Docs**: Added `tests/webauthn.php`, `tests/v43-governance-passkeys.py` (registered in `scripts/run-ci-tests.sh`), `tests/ux-v43-browser.mjs` (CDP virtual WebAuthn authenticator), and bilingual `docs/RELEASE-v3.2.0.md`.

### Wave L (`feat/v3.2-culling-portfolio`, Unified `schema 12`)
- **Unified `schema 12` Migration (`schema/012-v42/001-culling-portfolio-governance.sql`, `src/Schema12.php`, `bin/migrate.php`)**: Transactional `schema 7..11 → 12` upgrade bundling Wave L & Wave M additive columns/tables upfront (`images.rating/cull_flag/license`, `albums.is_featured/cover_focal_x/cover_focal_y`, `users.portfolio_layout/social_links_json`, `share_links.max_views/max_downloads/download_count`, `invite_codes`, `user_passkeys`).
- **Owner Culling & Smart Album Synergy**: Strictly private `rating` (`0–5`) and `cull_flag` (`none|pick|reject`), Lightbox shortcuts (`1`–`5`, `y`, `x`, `u`), quick triage bar, "Move Rejected to Trash", and `rating:`/`flag:` `SearchQuery` operators.
- **Creator Portfolio Showcase, Focal Point & Licensing**: Featured albums hero (`albums.is_featured`), up to 5 HTTPS `social_links`, `portfolio_layout` (`justified|grid|editorial`), album cover focal point (`cover_focal_x/y`), and `license` allowlist emitted in Lightbox, `/s/:token`, and Atom `<rights>`.
- **Batch Pattern Rename & Metadata Export**: `action: 'rename'` (`{n}`, `{n:03}`, `{date}`, `{title}`, `{camera}`) with FTS5 sync and Metadata CSV/JSON tab in `#bulk-links-dialog` (with CSV formula neutralization).

### Wave K (`feat/v3.2-ux-ops-sync`, `schema 11`, Zero DDL)

### Zero-Flash LQIP, Animated Poster Toggle, Admin Ops Resilience & Incremental Sync CLI
- **Zero-Flash Dominant-Color / Palette Placeholders (`public/assets/app.js`, `public/assets/search-ui.js`, `public/assets/styles/gallery.css`)**:
  - Validates `dominant_color` and `palette` strictly against `/^#[0-9a-f]{6}$/i` to prevent style injection; applies instant solid or 135° 2-stop gradient placeholders on `.image-card` with smooth fade-in transition (`prefers-reduced-motion` aware) and clears placeholder behind loaded images once fade completes.
- **Animated GIF Static First-Frame Poster + Hover/Tap Play (`public/assets/app.js`, `public/assets/styles/gallery.css`)**:
  - Gallery grids display static derivative posters for animated GIFs with an interactive `GIF` badge; hovering on pointer devices (skipped under `prefers-reduced-motion: reduce`) or clicking/tapping the badge toggles animated playback cleanly without breaking card structure or hover-copy actions.
- **EXIF `lens:` Search Operator & Clickable Lightbox Gear Filters (`src/SearchQuery.php`, `src/Modules/SearchModule.php`, `public/assets/app.js`, `public/assets/ui/lightbox-viewer.js`, `public/assets/styles/lightbox.css`)**:
  - Added parameterized `lens:` operator matching `exif_json.lens_model` (respecting `exif_mode='preserve'`, usable in `/search/images` and Smart Albums).
  - Rendered Camera Model, Lens Model, and Focal Length values in Lightbox Inspector as keyboard-accessible search buttons closing the viewer and navigating straight to `/search/images?q=camera:"..."` or `lens:"..."`.
- **Dead-Letter Queue Retry (`src/Webhooks.php`, `src/Modules/WebhooksModule.php`, `src/Modules/DiagnosticsModule.php`, `public/assets/ui/webhooks-ui.js`, `public/assets/ui/diagnostics-ui.js`)**:
  - Added admin browser-only CSRF-protected `POST /api/manage/webhooks/deliveries/:id/retry` (`AuditLog`: `webhook.retry`) and `POST /api/manage/diagnostics/retry-queue` for `webhook_deliveries`, `ai_jobs`, and `storage_cleanup` (`AuditLog`: `diagnostics.retry_queue`), plus Retry buttons in `/manage/webhooks` and `/manage/diagnostics`.
- **Audit Log Streaming Export (`src/AuditLog.php`, `src/Modules/ManagementModule.php`, `public/assets/ui/audit-ui.js`)**:
  - Added admin browser-only `GET /api/manage/audit/export?format=csv|json` (reusing `action`/`actor`/`q` filters, bounded at 10,000 rows, RFC 4180 CSV with formula-injection prefix neutralization `=+-@\t\r` -> leading `'`), plus Export CSV / Export JSON toolbar buttons in `/manage/audit`.
- **Zero-Downtime Online Hot SQLite Backups (`bin/backup.php`, `src/Modules/DiagnosticsModule.php`, `public/assets/ui/diagnostics-ui.js`)**:
  - Added pure PHP CLI `bin/backup.php` (`--var=`, `--out=`, `--keep=`, `--dry-run`, `--execute`) using SQLite `VACUUM INTO`, `PRAGMA quick_check`, `.sha256` checksum output, retention rotation, and strict rejection of `--out` inside `public/`.
  - Added rate-limited admin browser-only `POST /api/manage/diagnostics/backup` streaming verified SQLite snapshots from `var_dir/tmp/` (cleaned in `finally`, `AuditLog`: `diagnostics.backup`) and a download button in `/manage/diagnostics`.
- **Zero-Dep Incremental Folder Sync & Watch CLI (`integrations/mcp-cli/pagenest-client.mjs`, `integrations/mcp-cli/pagenest-cli.mjs`, `src/Modules/ChunkUploadModule.php`)**:
  - Added explicit `upload` scope guard on `POST /api/uploads/preflight` (allowing `upload`-scoped Bearer tokens while denying read-only tokens with `403` and preserving CSRF checks for cookie sessions).
  - Added `pagenest sync <dir> [--album <id>] [--recursive] [--watch] [--visibility ...] [--state <file>] [--dry-run] [--json]` with SHA-256 hashing, 50-hash batched `/api/uploads/preflight` zero-byte deduplication, nested sub-album mirroring, atomic `.pagenest-sync.json` state persistence, and debounced native `fs.watch` mode.
- **Tests & Docs**: Added `tests/v41-ux-ops-sync.py` (registered in `scripts/run-ci-tests.sh`), `tests/ux-v41-browser.mjs`, extended `tests/v3-creator-mcp.mjs` with `pagenest sync` E2E coverage, and synced locales and docs.

## [3.1.0] - 2026-12-20 (Consolidated Post-v3.0.0 Waves H–J — `schema 11`)

> Consolidates Post-v3.0.0 **Wave H** (ops diagnostics, tag hygiene, preflight dedupe), **Wave I** (`schema 11`, client proofing, write-only drop links, zero-tracker share insights), and **Wave J** (active browser session control & non-destructive per-share dynamic watermarks) on top of the earlier Waves A–G foundation listed below.

### Wave J (`v4.0` branch — Active Sessions & Non-Destructive Per-Share Watermarks, `schema 11`, Zero New DDL)
- **Active Sessions & Device Control (`src/UserSessions.php`, `src/Modules/SessionsModule.php`, `public/assets/ui/sessions-ui.js`, `/settings/sessions`)**:
  - Tracks authenticated browser sessions in `user_sessions` using domain-separated HMAC-SHA256 hashes (never storing plaintext PHP session IDs) with pure PHP OS/browser User-Agent parsing (`macOS` / `Windows` / `Linux` / `iOS` / `Android`; `Chrome` / `Safari` / `Firefox` / `Edge` / `Unknown`).
  - Throttles `last_seen_at` writes to once every 300 seconds (5 minutes) to prevent SQLite WAL churn on read requests; lazily backfills valid legacy sessions; immediately invalidates revoked/expired sessions (next request returns `401`).
  - Wired across login, register, OAuth, 2FA, logout, password change/set/reset, email change, 2FA toggle, and admin role/status changes (preserving the current device where appropriate).
  - Added browser-only CSRF-protected endpoints: `GET /api/account/sessions`, `DELETE /api/account/sessions/:id` (404 cross-user), `POST /api/account/sessions/revoke-others`, and `POST /api/account/api-keys/revoke-all` (`AuditLog`: `session.revoke`, `session.revoke_others`, `api_key.revoke_all`).
  - Added `/settings/sessions` route, settings navigation entry, and `⌘K` Command Palette entry with active-device list, **Current** badge, per-device revoke, **Sign out all other devices**, and **Revoke all API keys**.
- **Non-Destructive Per-Share Dynamic Watermarks (`src/ShareWatermark.php`, `src/ShareLinks.php`, `src/Modules/ShareLinksModule.php`, `public/assets/ui/shares-ui.js`)**:
  - Supports `watermark_mode` (`none` | `corner` | `tiled`) and optional `watermark_text` (`<= 48` chars; blank falls back to site name / `PREVIEW` for non-ASCII without CJK TTF fonts) on `POST /api/shares` and `PATCH /api/shares/:id` (gated by `watermarks` feature flag -> `403`, validation -> `422`).
  - Renders strictly on-the-fly via pure PHP GD (system TTF when available plus built-in GD bitmap `imagestring` + `imagerotate` fallback) on `GET|HEAD /s/:token/media/:id/medium` for static `JPEG`/`PNG`/`WebP` only (videos and GIFs pass through untouched).
  - **100% non-destructive & proxy-enforced**: never mutates stored `original` / `medium` / `thumb` bytes or SHA-256; never redirects watermarked responses to S3/OSS presigned URLs.
  - Bounded atomic disk cache under `var_dir/cache/wm/` (max 250 files / 128 MiB, mtime eviction) with `ETag` + `If-None-Match` (`304 Not Modified`), `Cache-Control: private, no-cache, must-revalidate`, and `X-Content-Type-Options: nosniff`.
  - Extended `MediaExpiry::run()` / `bin/media-expiry.php` to purge expired sessions, sessions revoked >30 days ago (`purged_sessions`), and watermark cache files older than 14 days (`purged_watermark_cache`).
- **Tests & Docs**: Added `tests/v40-sessions-watermarks.py` (registered in `scripts/run-ci-tests.sh`), `tests/ux-v40-browser.mjs`, and bilingual `docs/RELEASE-v3.1.0.md`.

### Wave I (`v3.9` — Unified `schema 11`, Client Proofing, Drop Links & Zero-Tracker Share Insights)
- **Unified `schema 11` Migration (`schema/011-v39/001-proofing-drops-sessions.sql`, `src/Schema11.php`, `bin/migrate.php`)**:
  - Supports verified `VACUUM INTO` backups and transactional `schema 7/8/9/10 → 11` upgrades adding `share_links` proofing/watermark columns (`allow_proofing`, `proofing_max_picks`, `watermark_mode`, `watermark_text`), `share_proofing_picks`, `drop_links`, `share_daily_stats`, and `user_sessions`.
- **Opt-In Client Proofing (`client_proofing => true`, `src/ShareLinks.php`, `src/Modules/ShareLinksModule.php`, `public/assets/ui/shares-ui.js`)**:
  - Per-share proofing toggle (`allow_proofing`, `proofing_max_picks`) allowing passwordless visitors (signed HttpOnly cookie + optional client label + CSRF + rate limits) to pick/heart images, rate 1–5 stars, and leave retouch notes via `POST /api/s/:token/proofing`.
  - Added owner Proofing Review Drawer on `/shares` (`GET /api/shares/:id/proofing`), save picks to new album (`POST /api/shares/:id/proofing/save-album`), export picked ZIP (`POST /api/shares/:id/proofing/zip`), copy filenames, and webhook event `share.proofing_updated`.
- **Collaborative Write-Only Drop Links (`drop_links => true`, `src/DropLinks.php`, `src/Modules/DropModule.php`, `public/assets/ui/drops-ui.js`)**:
  - Revocable write-only guest upload portal (`/drop/:token`, `/api/drops*`, `/api/drop/:token*`; reserved `drop` in `SiteRoutes::RESERVED`) bound to one album with `noindex`/`no-referrer`, zero read access to existing album contents, optional password/expiry, `max_files` / `max_bytes_total`, owner `StorageQuota`, rate limits, and default `require_moderation = 1`.
- **Zero-Tracker Daily Share Insights**:
  - Privacy-first UTC daily aggregate counters (`share_daily_stats`: `views` / `downloads` — zero IPs/fingerprints) exposed via `GET /api/shares/:id/insights?days=7..90` and rendered as inline SVG 30-day sparklines in `/shares`.
- **Tests**: Added `tests/schema11-migration.py`, `tests/v39-proofing-drops.py`, and `tests/ux-v39-browser.mjs`.

### Wave H (`v3.8` — System Diagnostics, Tag Merge/Prune & Zero-Byte Upload Preflight, `schema 10`, Zero DDL)
- **System Health & Queue Diagnostics (`src/Modules/DiagnosticsModule.php`, `public/assets/ui/diagnostics-ui.js`, `/manage/diagnostics`)**:
  - Admin browser-only `GET /api/manage/diagnostics` exposing PHP runtime & extensions, codec/binary probes (`MediaCapabilities::detect()`, `VideoService::available()`), SQLite DB / `-wal` / `-shm` sizes, `var_dir` free disk space, and live pending/failed queue stats across `storage_cleanup`, `webhook_deliveries`, `ai_jobs`, `account_mail_outbox`, and `upload_jobs`.
  - Added on-demand `POST /api/manage/diagnostics/check` running read-only `PRAGMA quick_check` and `StatsRepair::inspect()` (`AuditLog`: `diagnostics.check`).
- **Tag Merge & Bulk Orphan Pruning (`src/Modules/MetadataModule.php`, `public/assets/management-ui.js`)**:
  - Admin transactional `POST /api/tags/merge` (`source_ids[] -> target_id` across `image_tags`, `album_tags`, `user_tags` + `SearchIndex::syncMany()` + `AuditLog` `tag.merge`) and `POST /api/tags/prune-unused` (`tag.prune_unused`).
- **Zero-Byte Pre-Flight Dedupe & Resumable Upload Ergonomics (`src/Modules/ChunkUploadModule.php`, `src/ChunkUploads.php`, `public/assets/ui/upload-flow.js`)**:
  - Added rate-limited `POST /api/uploads/preflight` (max 50 `{sha256, size}` pairs) returning matching owned image IDs so duplicate bytes are skipped before upload; raised chunk upload ceiling from hardcoded `10 MiB` to configured `max_upload_bytes` (safely bounded at `256 MiB`); added upload queue reordering controls.
- **Tests**: Added `tests/v38-ops-upload.py` and `tests/ux-v38-browser.mjs`.

## [3.7.0] - 2026-12-20 (Wave G — `schema 10`, Zero DDL Changes)

### Public RSS/Atom Discovery Feeds, Multi-Format Batch Link Exporter & Full `schema 10` Sync
- **Public Atom 1.0 Feeds (`src/Modules/FeedModule.php`, `config/features.php` `'rss_feeds' => true`)**:
  - Added `GET /feed.xml` (site-wide public latest feed, up to 50 items) and `GET /user/:username/feed.xml` (public user portfolio feed), reserving `feed.xml` in `SiteRoutes::RESERVED` and exposing additive `feed_url` on `GET /api/users/:username` when public.
  - Strict privacy and security isolation: returns `403` when `rss_feeds` is disabled, `404` when `APP_SITE_PRIVATE=1` or target user is `profile_private=1` / `content_blocked=1` / `status <> 'active'`. Strictly session-independent SQL + ancestor album validation excludes private, unlisted, `sensitive=1`, soft-deleted, pending moderation, expired, and password-locked album media, and never selects or emits GPS/EXIF data.
  - Valid UTF-8 Atom 1.0 XML (`Content-Type: application/atom+xml; charset=utf-8`) with `ENT_XML1` escaping, control-character stripping, `medium` preview `<link rel="enclosure">`, weak `ETag` + `If-None-Match` (`304 Not Modified`), and `Cache-Control: public, max-age=60`.
  - Automatic HTML discovery `<link rel="alternate" type="application/atom+xml" href="/feed.xml">` injected strictly on public sites with `rss_feeds` enabled; added subtle `#explore-rss-link` and `#profile-rss-link` buttons (`target="_blank" rel="noopener"`).
- **Multi-Format Batch Link Exporter (`public/assets/ui/bulk-export-links.js`)**:
  - Added `#bulk-export-links-btn` to `#bulk-toolbar` (preserving all existing bulk copy/edit/ZIP/compare controls) opening accessible `<dialog id="bulk-links-dialog">`.
  - Instant switching across 6 formats (`url`, `markdown`, `html` with safe attribute escaping & `loading="lazy"`, `bbcode`, pretty `json`, and RFC 4180 `csv`) and 4 URL variants (`original`, `medium`, `thumb`, `viewer`), with live readonly preview, item count badge, 1-click copy, and blob download (`pagenest-links.txt` / `.json` / `.csv`).
- **Tests & Documentation Sync**:
  - Added `tests/v37-rss-exporter.py` (registered in `scripts/run-ci-tests.sh`) and `tests/ux-v37-browser.mjs` (12th portable Playwright browser suite).
  - Synced `AGENTS.md`, `CHANGELOG.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, and bilingual `docs/RELEASE-v3.0.0.md` to `schema 10`.

## [3.6.0] - 2026-12-19 (Wave F — `schema 10`)

### Privacy-First Opt-In GPS Footprints Map, EXIF Scrubber & Photography Gear Stats
- **Additive `schema 10` Migration (`schema/010-v36/10-privacy-gps.sql`, `src/Schema10.php`, `bin/migrate.php`)**:
  - Supports verified `VACUUM INTO` backups and transactional `schema 7/8/9 → 10` upgrades adding owner-only `images.gps_lat`, `images.gps_lng`, and `users.store_location` (default `0` / OFF), plus `images_user_gps` index and feature switch `photo_map => true`.
- **Strict Opt-In TIFF GPS Parsing & Retroactive EXIF Scrubber (`src/ImageMetadata.php`, `src/Modules/MediaModule.php`)**:
  - Pure PHP TIFF GPS IFD (`0x8825`, Little-Endian `II` & Big-Endian `MM`) parsing executes only when `store_location=true` and `exif_mode='preserve'`. Coordinates never enter `exif_json`, public `imageView()`, share links, `/embed/*`, or `/oembed`.
  - Added `POST /api/images/:id/strip-exif` and bulk `strip_exif` action to losslessly scrub binary EXIF/GPS/IPTC/COM/trailing bytes from originals, protect shared `original_path` siblings, update `sha256`/`size`, clear stored coordinates & `captured_at`, and record `AuditLog` (`image.strip_exif`).
- **Zero-External-Tile Offline SVG Footprints Map (`/map`, `src/Modules/MapModule.php`, `public/assets/ui/map-ui.js`)**:
  - Owner-only clustered world map (`GET /api/map/points` with `year`, `camera`, and `grid` filters) built on embedded self-hosted SVG continent paths (zero external tile leaks, CSP-clean), pan/zoom, cluster slide-over drawer, and Lightbox jump.
- **Photography EXIF & Camera Gear Analytics (`GET /api/account/photo-stats`, `/settings/stats`, `public/assets/ui/photo-stats-ui.js`)**:
  - Pure SQL/PHP aggregation of camera models (Top 10), focal lengths, apertures, ISO distribution, 12-month capture activity, and file formats rendered via zero-dep inline SVG charts.

## [3.5.0] - 2026-12-19 (Wave E — `schema 9`)

### Ambient Slideshow, Curtain-Split Image Compare, Blog Embed Widgets & Accent Themes
- **Full-Screen Ambient Slideshow (`public/assets/ui/slideshow.js`)**:
  - Crossfade playback (`prefers-reduced-motion` aware), interval selector (`3s/5s/8s/15s`), Ken Burns toggle, shuffle, auto-hiding HUD, next-image preloading, and keyboard controls (`Space`, `←`/`→`, `f`, `Esc`) across Albums, Smart Albums, Favorites, Share Showcase, and Lightbox (`p`).
- **Interactive Curtain-Split & Side-by-Side Image Compare (`public/assets/ui/compare-viewer.js`)**:
  - Opens `#compare-dialog` from `#bulk-toolbar` (2 selected images) or near-duplicates/similar views with draggable vertical curtain split slider, side-by-side metadata diff (dimensions, byte delta %, format, camera EXIF), and one-click move duplicate to Recycle Bin.
- **Safe Frameless Blog Embed Widgets (`src/Modules/EmbedModule.php`, `public/assets/embed.js`, `public/assets/styles/embed.css`, `embed_widgets => true`)**:
  - Lightweight iframe-ready `GET /embed/album/:id` and `GET /embed/s/:token` supporting `?theme=auto|light|dark&layout=justified|grid|strip&cols=2..6&caption=1|0&limit=1..48` plus a 1-click `<iframe>` snippet generator in Share modals. `frame-ancestors *` is emitted strictly ONLY on `200 OK` responses from `/embed/*`.
- **Curated Editorial Accent Theme Customizer (`src/SitePresentation.php`, `GET /api/theme.css`, `/manage/display`)**:
  - 5 curated presets (Forest Pine, Warm Terracotta, Deep Slate, Moss Olive, Plum Ink) plus custom hex with automatic WCAG AA contrast guard, persisted in `site_settings` and injected FOUC-free into CSS tokens.

## [3.4.0] - 2026-12-19 (Wave D — `schema 9`, Zero DDL Changes)

### Storage Migration, Portable Takeout & 9-Tool MCP Ecosystem
- **Resumable Cross-Profile Storage Migration CLI (`bin/storage-migrate.php`)**:
  - Safely migrates images (all variants + `retained_media_assets`) between any two distinct configured storage profiles (`local ↔ oss ↔ s3/r2`) without mutating existing profile definitions in place.
  - Defaults to read-only `--dry-run`, supports `--batch=1..500`, optional `--image=<20hex>`, `--verify-sha256` (strict SHA-256 & byte-count verification), private ACL verification on remote uploads via `ObjectClient::put()`, atomic per-image `BEGIN IMMEDIATE` updates, and post-commit-only `--delete-source` queueing to `storage_cleanup` (extended `StorageManager::enqueueKeyIfUnreferenced()` with `assetKind` and legacy empty local profile protection).
- **Zero-Lock-In Portable Takeout CLI (`bin/export-archive.php`, `bin/import-archive.php`)**:
  - Exports `format: "pagenest-takeout-v1"` `manifest.json` (`0600`) and verified original media under `<out>/media/` (`0700`/`0600`) while strictly stripping secrets (`password_hash`, emails, TOTP, API keys, delete hashes, and internal storage keys/paths).
  - Imports idempotently into an existing target account with strict containment/symlink/SHA-256 pre-validation, topological nested-album creation (`default_sort`), tags/categories/smart albums, `is_favorite`/`album_position`/`ai_caption`/`ocr_text`/visual index restoration, and immediate `SearchIndex::syncImage()` FTS5 sync.
- **Expanded Zero-Dependency Node.js 22 CLI & 9-Tool MCP Server (`integrations/mcp-cli/`)**:
  - Expanded `pagenest-mcp.mjs` (`v3.4.0`, zero npm deps, NDJSON + `Content-Length` dual framing) from 4 to 9 full-lifecycle tools: `upload_image`, `search_images` (documenting `color:`, `favorite:`, `camera:`, `mime:`, `panorama:`, `album:`, etc.), `get_image`, `update_image` (including boolean `favorite`), `delete_image` (soft-delete or `permanent: true`), `list_albums`, `create_album`, `create_share_link`, and `trigger_ai_analyze` (returning clear `enabled: false` notice when `ai_tagging` is off).
  - Added CLI subcommands `get`, `update`, `delete`, `albums create`, and `ai analyze`.
- **Tests & Documentation Sync**:
  - Added `tests/v34-storage-takeout.py` (registered in `scripts/run-ci-tests.sh`) covering resumable storage migration and Takeout round-trip + tamper rejection.
  - Extended `tests/v3-creator-mcp.mjs` to verify all 9 MCP tools and all new CLI subcommands end-to-end.
  - Updated `AGENTS.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-v3.0.0.md`, and `integrations/mcp-cli/README.md` to `schema 9`.

## [3.3.0] - 2026-12-18 (Wave C — `schema 9`)

### Visual Intelligence, Favorites, Smart Albums & Manual Album Ordering
- **Additive `schema 9` Migration (`schema/009-v33/*.sql`, `src/Schema9.php`, `bin/migrate.php`)**:
  - Supports clean `schema 7 → 8 → 9` and `schema 8 → 9` verified backups and transactional upgrades adding `dhash`, `dhash_b0..b3`, `dominant_color`, `color_hue`, `palette_json`, `is_favorite`, `album_position`, `albums.default_sort`, and `smart_albums` (`smart_albums => true` feature switch).
- **Pure PHP GD Perceptual dHash & Dominant Color Search (`src/VisualIndex.php`, `bin/backfill-visual-index.php`)**:
  - Computes 64-bit dHash (4×16-bit LSH buckets) and 5-color palette on upload + bounded CLI backfill (`--dry-run` / `--execute`).
  - Added `color:` search operator (named colors + `#RRGGBB`), `GET /api/images/:id/similar`, `GET /api/account/storage/near-duplicates`, and `GET /api/manage/storage/near-duplicates`.
- **Favorites, Dynamic Smart Albums & Manual Ordering**:
  - Added `POST /api/images/:id/favorite`, `favorite:1` search operator, and `GET /api/images?scope=mine&favorite=1` (strictly private to owners).
  - Added `GET/POST/PATCH/DELETE /api/smart-albums` evaluating `SearchQuery` + `VisibleImages::predicate()` dynamically on every read.
  - Added `PATCH /api/albums/:id/order` and `albums.default_sort` (`recent`/`oldest`/`captured`/`title`/`manual`).

## [3.2.0] - 2026-12-15 (Wave B — `schema 8`)

### Creator Canvas Editor, Video Poster Frame Picker & Recursive Folder Upload
- **Zero-Dep Native Canvas Image Editor (`public/assets/ui/image-editor.js`)**:
  - Crop presets (`自由`, `1:1`, `4:3`, `16:9`, `3:2`, `9:16`), rotate/flip, mosaic/pixelate brush, solid redaction box, arrow/highlight rectangle, and Undo/Redo integrated in both pre-upload queue and Lightbox "Edit Copy".
- **Video Custom Poster Frame Picker (`POST /api/images/:id/video-poster`)**:
  - Extracts exact frames via bounded `VideoService` (`prlimit`, no shell) and regenerates WebP/PNG derivatives.
- **Recursive Folder Upload → Nested Albums**:
  - Added directory drag-and-drop (`webkitGetAsEntry()`) and `webkitdirectory` folder picker creating bounded nested albums mirroring folder structure.

## [3.1.0] - 2026-12-13 (Wave A — `schema 8`)

### Core Performance, Security Hardening & Pro Lightbox UX
- **WebP Derivatives & Backfill (`bin/rebuild-derivatives.php`)**:
  - Generates `.th.webp` (320px, q=82) and `.md.webp` (1280px, q=85) on upload when GD WebP is available, with bounded legacy PNG→WebP conversion CLI.
- **S3/R2/MinIO SigV4 Presigned Redirects & Conditional `ETag`/`304`**:
  - Added AWS SigV4 query-string presigning in `ObjectClient::presignedUrl()` and `ETag` / `If-None-Match` (`304 Not Modified`) handling in `MediaModule`.
- **Share Hardening, Pro Lightbox & Batch Power Tools**:
  - Blocked `original` downloads on image shares when `allow_download=0`; added `POST /api/s/:token/zip` for unlocked album shares.
  - Added Lightbox original-resolution swap on zoom, pinch-to-zoom, universal filmstrip, Canvas RGB Histogram + 5-color swatches, and expanded keyboard shortcuts.
  - Extended `POST /api/images/bulk` (`add_tags`, `remove_tags`, `replace_tags`, `category`, `sensitive`, `ai_analyze`), added `sort=captured`, unified FTS5 in `GET /api/images?q=`, and added `POST /api/account/storage/dedupe`.

## [3.0.0] - 2026-12-11

### Phase 1 — `schema 8` Foundation, Recycle Bin, Quotas & Audit Governance
- **Explicit Reversible `schema 8` Migration**:
  - Added ordered additive migrations under `schema/008-v3/` (`10-lifecycle-governance.sql`, `20-fts-timeline.sql`, `30-shares-tokens-webhooks.sql`, `40-ai-jobs.sql`) wired into `Gallery\Schema8` and `Gallery\Database::open()`.
  - Added `bin/migrate.php` supporting `--check`, `--backup-only` (verified `VACUUM INTO` snapshot + `PRAGMA integrity_check`), and transactional `--execute` upgrades.
- **Soft-Delete Recycle Bin (`回收站`)**:
  - Added soft-delete retention (`deleted_at`, `deleted_by`, `purge_after`, configurable `trash_retention_days`, default 30 days) to single and bulk image deletion (`?permanent=1` / `permanent: true` for explicit hard purge).
  - Enforced strict exclusion of soft-deleted records across public discovery, `/media/:id/:variant`, albums, FTS5 search, timeline, ZIP exports, and share links.
  - Added `GET /api/trash`, `POST /api/trash/restore`, `GET/HEAD /api/trash/:id/thumb`, `DELETE /api/trash/:id`, `DELETE /api/trash`, automatic purge integration in `bin/media-expiry.php`, and `/trash` UI (`public/assets/ui/trash-ui.js`).
- **Storage Quotas, Duplicate Governance & Audit Trail**:
  - Added per-user storage quotas (`users.quota_bytes`) and site-wide default quotas enforced atomically in `UploadService` & `ChunkUploads`, with `/settings/storage` personal breakdown and `/manage/storage` admin analytics (`Gallery\StorageQuota`, `Gallery\StorageGovernance`).
  - Added safe same-owner SHA-256 duplicate merger (`POST /api/manage/storage/dedupe`) that migrates album covers, tags, aliases, and share links while preserving physical objects referenced elsewhere.
  - Added structured tamper-resistant `audit_logs` (`Gallery\AuditLog`) and filterable `/manage/audit` viewer (`public/assets/ui/audit-ui.js`).

### Phase 2 — SQLite FTS5 Search Engine, Timeline View & Streaming ZIP Export
- **SQLite FTS5 Trigram Search (`Gallery\SearchIndex`)**:
  - Added `images_fts` (`tokenize='trigram'`) synchronized on upload, edit, tag updates, soft-delete, restore, permanent purge, and AI completion, plus `bin/rebuild-search-index.php` for index rebuild and EXIF `captured_at` backfill.
  - Refactored `SearchModule` to query `images_fts` with indexed SQL pre-filters and safe `LIKE` fallback for 1–2 character CJK/ASCII terms; extended `SearchQuery` with `camera:`, `mime:`, `panorama:`, and `album:` operators.
- **Chronological Timeline View (`/timeline` & `GET /api/timeline`)**:
  - Extracted `captured_at` from EXIF `DateTimeOriginal` on upload (honoring `exif_mode=remove`) and built `/timeline` (`public/assets/ui/timeline-ui.js`) with sticky month headers, media-type filters (`all` / `image` / `video` / `panorama`), and zero-CLS Justified Grid rendering.
- **ACL-Checked Streaming ZIP Export (`POST /api/export/zip`)**:
  - Added `Gallery\ZipStreamer` & `ExportModule` enforcing item count and total byte ceilings, per-item ACL validation, and streaming ZIP output without buffering entire archives in RAM; integrated into Album headers and bulk selection toolbars.

### Phase 3 — Revocable Share Links, Scoped API Tokens & Async Webhooks
- **Revocable Multi-Link Share Links (`Gallery\ShareLinks`, `Gallery\Modules\ShareLinksModule`)**:
  - Added independent share tokens per image or album (`GET/POST /api/shares`, `PATCH/DELETE /api/shares/:id`) with custom labels, optional expiry, optional password protection, `allow_download` toggle, view counters, and instant revocation/restoration.
  - Added distraction-free zero-sidebar `/s/:token` Showcase route (`GET /api/s/:token`, `POST /api/s/:token/unlock`, `GET/HEAD /s/:token/media/:id/:variant`) plus `/shares` overview and Lightbox/Album Share Manager modal (`public/assets/ui/shares-ui.js`).
- **Scoped API Tokens**:
  - Extended `api_keys` with explicit scopes (`upload`, `read`, `manage`), optional pinned `album_id`, optional `expires_at`, and `last_used_at` / `last_used_ip` tracking enforced on Bearer authentication (`App::enforceApiScope()`).
- **Async Webhook Notification System (`Gallery\Webhooks`, `Gallery\Modules\WebhooksModule`)**:
  - Added `/manage/webhooks` (`public/assets/ui/webhooks-ui.js`) supporting **Feishu/Lark**, **Telegram**, **Discord**, and **Custom HMAC-SHA256** signed webhooks for `image.uploaded`, `image.deleted`, `image.moderated`, `share.created`, and `quota.warning`.
  - Encrypted URLs and signing secrets at rest via `Gallery\Secrets` (AES-256-GCM), enforced strict SSRF guards, and added `bin/webhook-deliver.php` + `deploy/systemd/gallery-img-webhook.{service,timer}.example` with 5-attempt exponential backoff.

### Phase 4 — Upload Compression / HEIC, Writing Tool Configs, PWA & Node 22 CLI / MCP Server
- **Client-Side Upload Compression & HEIC Support (`public/assets/ui/upload-compress.js`)**:
  - Added pre-upload client compression controls (Original / WebP / server-gated AVIF, max edge `1920` / `2560` / `3840` / unlimited, quality `75` / `85` / `92`) with negative-optimization fallback, automatic GIF/SVG/video passthrough, byte-savings badges, and HEIC/HEIF handling (Safari native decode + optional server-side `heic_server_transcode => false` bounded `heif-convert` / `magick`).
- **Writing Tool Config Generators (`/api-v1` & `public/assets/ui/tool-configs-ui.js`)**:
  - Added copy/download config templates for **PicGo / PicList**, **Typora**, **Obsidian**, **uPic**, **Raycast**, and **ShareX** synchronized with the active origin, Scoped API Token, and optional target album.
- **PWA & Mobile Web Share Target**:
  - Added `public/manifest.webmanifest` (with `share_target` -> `/upload`) and `public/sw.js` (immutable `/assets/releases/*` shell caching only; never caches `/api/*` or `/media/*`), wired into `AssetDelivery::serveRootAsset()` and `upload-flow.js`.
- **Zero-Dependency Node.js 22 CLI & MCP Server (`integrations/mcp-cli/`)**:
  - Added standalone `pagenest-cli.mjs` (`upload`, `search`, `albums`, `share`) and STDIO JSON-RPC 2.0 `pagenest-mcp.mjs` exposing `upload_image`, `search_images`, `list_albums`, and `create_share_link` with zero `npm` dependencies.

### Phase 5 — Optional Async AI Vision & Screenshot OCR Pipeline, Docs & Release Prep
- **Optional Async OpenAI-Compatible AI Vision & OCR (`Gallery\AiVision`, `Gallery\Modules\AiModule`, `bin/ai-worker.php`)**:
  - Added default-OFF (`config/features.php` `'ai_tagging' => false`) multimodal Vision & OCR pipeline supporting OpenAI, Gemini-compatible endpoints, SiliconFlow, and local Ollama/vLLM.
  - Added admin endpoints (`GET/PATCH /api/manage/ai`, `POST /api/manage/ai/backfill`, `GET /api/manage/ai/jobs`) registered before `ManagementModule`, manual trigger `POST /api/images/:id/ai-analyze` (owner/admin, non-trashed image MIME, rate-limited), and non-blocking `auto_on_upload` enqueueing in `UploadService`.
  - Encrypted API keys at rest via `Gallery\Secrets` (never returned in API/audit logs), enforced strict SSRF guards (always blocking `169.254.169.254`, link-local, and RFC1918 networks; loopback `127.0.0.1` / `::1` / `localhost` permitted only when admin explicitly enables `allow_loopback`), bounded preview image reading (`medium`/`thumb` <= 4 MiB), sanitized JSON parsing (max 10 normalized deduped tags), immediate `SearchIndex::syncImage()` FTS5 updates for `ai_caption` & `ocr_text`, and 5-attempt exponential backoff with redacted errors.
  - Added 2-column `/manage/ai` admin console (`public/assets/ui/ai-ui.js`), Lightbox Split Inspector AI Caption / OCR display & `#viewer-ai-analyze` trigger (`public/assets/ui/lightbox-viewer.js`), and `deploy/systemd/gallery-img-ai.{service,timer}.example`.
- **Testing & Documentation**:
  - Added `tests/v3-ai-ocr.py` (registered in `scripts/run-ci-tests.sh`) and `tests/ux-v3-phase5-browser.mjs`, plus complete `v3.0.0` updates across `AGENTS.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, and `docs/RELEASE-v3.0.0.md`.

### Upgrade & Security Notes (`v2.0.0` → `v3.0.0`)
- **Database Migration**: Run `php bin/migrate.php --backup-only`, then `php bin/migrate.php --execute` (`schema 7` → `schema 8`), followed by `php bin/rebuild-search-index.php` to populate `images_fts` and backfill `captured_at`.
- **Static Assets**: Run `php bin/build-assets.php` (handled automatically by `./scripts/deploy.sh`) to generate immutable content-hashed assets including `ai-ui.js` and updated locales.
- **Default-OFF Privacy**: `ai_tagging`, `heic_server_transcode`, and active webhook destinations remain inactive until explicitly enabled and configured by an administrator.

## [v2.0.0] - 2026-12-10

### Highlights — Editorial UX v2 Redesign (Zero Backend / Zero Schema Breakage)
- **Design System & Modular CSS Architecture**:
  - Introduced the PageNest editorial token foundation (`public/assets/styles/tokens.css`) with **Warm Paper & Forest Pine** Light (`#F7F6F2` / `#355848`) and **Slate-Pine** Dark (`#141816` / `#7CB096`) themes, zero-flash theme switching, and pre-paint boot geometry (`public/assets/ui/boot.js`) keeping `CLS ≈ 0`.
  - Split the legacy monolithic stylesheet into 7 explicit domain stylesheets (`tokens.css`, `shell.css`, `gallery.css`, `lightbox.css`, `upload.css`, `auth.css`, `admin.css`) with full `AssetDelivery.php` immutable hash-release compatibility and zero symlinks.
- **Adaptive Dual-Mode Shell & Editorial Auth Gate**:
  - Added `public/assets/ui/shell-nav.js` featuring a streamlined `52px` topbar with centered `⌘K` search, collapsible `200px` desktop sidebar (`localStorage` persisted), automatic zero-sidebar **Showcase Mode** for anonymous/non-owner visitors on shared albums and standalone images, and an accessible `<768px` slide-over drawer (`role="dialog"`, `aria-modal`, `inert`).
  - Redesigned `/login`, `/signup`, and recovery screens (`styles/auth.css`) with a `380px` editorial warm-paper/slate-pine card, password visibility toggle, auth theme toggle, mobile `>=16px` anti-zoom inputs, and optional `config/local.php` `auth_background` support.
- **Zero-CLS Justified Image Wall, 1-Click Hover Copy & `⌘K` Command Palette**:
  - Built `public/assets/ui/justified-grid.js` (DP row-partitioned justified layout with natural left-aligned last row and `ResizeObserver` reflow) alongside the Square Grid toggle and 4-tier responsive WebP previews.
  - Added `public/assets/ui/preferences.js` for validated, multi-tab-synced browser preferences (preferred copy format, layout mode, sidebar state, column density, pagination, and upload defaults).
  - Added **1-Click Hover Copy** on image cards (`MD` / `URL` / `HTML` / `BBCode`) without opening the lightbox, automatically hidden during bulk selection.
  - Built the **`⌘K` / `Ctrl+K` Command Palette** (`public/assets/ui/command-palette.js`) with debounced `AbortController` live image/album search and quick actions (upload, new album, theme, layout, copy format, sidebar).
- **Immersive Dual-Pane Lightbox, Split Inspector & Zero-Friction Upload Flow**:
  - Extracted `public/assets/ui/lightbox-viewer.js` with an always-dark media stage (`--pg-stage`), wheel/click/keyboard zoom & pan (`+`/`-`/`0`), keyboard shortcuts (`←`/`→`/`Esc`/`c`/`i`), mobile swipe gestures, collapsible `340px` **Split Inspector** (bottom sheet on mobile) pinning 1-click Copy & Download at the top, and **0** extra list API fetches on close.
  - Promoted `#toast-stack` to Top Layer (`popover="manual"`) so notifications remain crisp above open `<dialog>` modals.
  - Extracted `public/assets/ui/upload-flow.js` with a full-viewport drag-and-drop overlay, global `Cmd/Ctrl+V` clipboard paste-to-upload (safely ignored inside editable inputs), remembered default album/visibility/EXIF settings, transfer-vs-processing progress states, and a prominent **Batch Copy Bar** on upload completion while preserving resumable chunked uploads (`>= 4 MiB`), remote URL uploads, and discard confirmation.
- **Editorial Share Albums, 2-Column Grouped Settings/Admin & Portable E2E Suite**:
  - Refined unlisted/shared album showcase headers (`3:2` bounded broken-cover fallback framing, clean breadcrumb deduplication, distraction-free visitor toolbar, mobile single-row header).
  - Reorganized Account Settings and Site Administration (`public/assets/ui/settings-shell.js` + `styles/admin.css`) into a grouped 2-column layout with a sticky dirty-save/revert bar and keyboard moderation review shortcuts (`j`/`k`/`x`/`a`/`r`).
  - Added the portable end-to-end Playwright verification suite (`tests/ux-v2-browser.mjs`) covering all 5 UX v2 surfaces across `1440×900`, `1024×768`, and `390×844` in Light & Dark themes, and removed superseded legacy browser test scripts (`tests/browser-phase4.mjs`, `tests/ux13/`, `tests/ux14/`, `tests/pro15/`).

### Upgrade & Compatibility Notes
- **Zero Breaking Changes**: SQLite `schema 7`, private object storage profiles/fingerprints, ACL/CSRF/CSP guarantees, `/api/1/upload`, `/upload-plugin`, and all legacy `/image/` & `/album/` URLs remain 100% intact.
- Run `php bin/build-assets.php` (or deploy via `./scripts/deploy.sh`) to generate the new 41+ file hashed static release bundle.

## [v1.0.0] - 2026-12-09

### Highlights
- **Initial Open-Source Release**: Standalone PHP 8.2 + SQLite (`schema 7`, WAL) + native ESM image & media gallery with zero Composer or frontend bundler dependencies.
- **Gallery, Lightbox & Media**: Photo-first responsive grid (6/5/4/3/1 columns), 24-item SQL-indexed pagination, in-place `<dialog>` lightbox, 360° panorama viewer, EXIF allowlist reading & lossless stripping, sensitive content controls, upload expiration, deduplication, and bounded `ffmpeg`/`ffprobe` video support.
- **Upload & Integration Surface**: Drag-and-drop/paste uploads, resumable chunked uploads (`/api/uploads`), SSRF-guarded remote URL uploads, embeddable upload widget (`/upload-plugin`), classic `/api/1/upload` + ShareX export, GitHub OAuth, TOTP 2FA, and SMTP/Brevo encrypted mail queue.
- **Private Object Storage & Delivery**: Local, S3-compatible, and Aliyun OSS drivers with per-request ACL verification, short-lived method-bound signed redirects, custom media origins (`APP_MEDIA_ORIGINS`), and 4-tier responsive WebP previews (`320 / 480 / 768 / 1024`).
- **Governance & Moderation**: Role-based moderation queue, nested/password-protected albums, private-site link-sharing exceptions (`PrivateSiteShare`), CIDR allow/deny & rate limiting, optional Turnstile/hCaptcha/reCAPTCHA v3 verification, Markdown pages, watermarks, and versioned consent controls.
- **CI, Releases & Atomic Deployment**: Added GitHub Actions CI & tag-driven Release workflows (`pagenest-gallery-<tag>.tar.gz` + `SHA256SUMS.txt`), deterministic static asset builder (`bin/build-assets.php`), optional gitignored `config/local.php` site overrides, sanitized `deploy/*.example` templates, and atomic `releases/` + `current` deployment/rollback scripts.
