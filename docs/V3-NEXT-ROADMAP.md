# PageNest Gallery — Post-v3.0.0 Enhancement Roadmap (`V3-NEXT-ROADMAP.md`)

Built directly on top of the completed `v3.0.0` five-phase foundation (`feat/v3-phase5`, `schema 8`), this 4-wave roadmap closes real performance, security, and UX gaps verified directly in the codebase while preserving **100% zero external build dependencies** (PHP 8.2 + SQLite WAL + native ESM + zero-dep Node.js 22 CLI/MCP).

---

## Wave A (`feat/v3.1-core-perf`) — Core Performance, Security Hardening & Pro UX (`schema 8`)

1. **WebP Derivatives + Backfill CLI**:
   - Write new `.th.webp` (320px, q=82) and `.md.webp` (1280px, q=85) thumbnails/previews in `UploadService` whenever `imagewebp()` is available (fallback to `.png`), preserving existing `.png` rows transparently.
   - Add bounded CLI `bin/rebuild-derivatives.php` (`--var=`, `--limit=`, `--dry-run`, `--execute`) to optionally convert legacy PNG derivatives to WebP and clean up superseded derivative files.
2. **S3 / Cloudflare R2 / MinIO SigV4 Presigned Redirects + Conditional `ETag` / `304`**:
   - Implement AWS Signature Version 4 query-string presigned URLs (`X-Amz-Algorithm=AWS4-HMAC-SHA256`, `response-content-disposition`, `response-cache-control`) in `ObjectClient::presignedUrl()` and unlock `MediaDelivery` presigned redirects for `driver === 's3'` alongside `'oss'`.
   - Add `ETag` + `If-None-Match` (`304 Not Modified`) handling in `MediaModule` for local/proxy media delivery (respecting private/unlisted `Cache-Control` boundaries).
3. **Share Link Security Hardening & Visitor Experience**:
   - Close `allow_download=0` bypass in `ShareLinks::resolveMediaTarget()`: reject `variant === 'original'` with `403` for non-video images when `allow_download` is disabled.
   - Add `POST /api/s/:token/zip` for unlocked album shares when `allow_download=1`, reusing `ZipStreamer`, plus a visitor 「打包下载 ZIP」 button in `shares-ui.js`.
   - Upgrade `openShareLightbox()` with wheel/button zoom, drag-to-pan, and touch swipe navigation.
4. **Pro Lightbox & Keyboard-First Gallery UX**:
   - Dynamic original-resolution swap in `lightbox-viewer.js` when zooming past 100% of medium preview resolution.
   - Mobile two-finger pinch-to-zoom (`activePointers.size === 2`).
   - Universal filmstrip across `/explore`, `/mine`, `/timeline`, `/search` (not only albums).
   - Live client-side Canvas RGB Histogram + 5-color Dominant Swatches in Lightbox Split Inspector (zero server overhead).
   - Expanded shortcuts (`f` fullscreen, `d` download, `Space` play/pause or fit/2× toggle, `?` interactive Keyboard Shortcut Cheat Sheet modal, plus gallery `j`/`k`/arrow + `x` selection).
5. **Batch Power Tools & Visual Album Curation**:
   - Extend `POST /api/images/bulk` with `add_tags`, `remove_tags`, `replace_tags`, `category`, `sensitive`, and `ai_analyze` (when `ai_tagging` is enabled) + sleek Bulk Edit modal in the gallery toolbar.
   - Unify FTS5 (`images_fts`) into `GET /api/images?q=...` and add `sort=captured` (`COALESCE(captured_at, created_at) DESC`).
   - Visual Thumbnail Album Cover Picker modal (paginated) replacing the 24-item text `<select>`.
   - Owner Self-Dedupe endpoint `POST /api/account/storage/dedupe` + action button in `/settings/storage` (strictly scoped to current user's own SHA-256 duplicates).

---

## Wave B (`feat/v3.2-creator-editor`) — Creator Canvas Editor, Video Poster Picker & Folder Albums (`schema 8`)

1. **Zero-Dep Native Canvas Image Editor (`public/assets/ui/image-editor.js`)**:
   - Crop with aspect presets (`自由`, `1:1`, `4:3`, `16:9`, `3:2`, `9:16`), 90° rotate left/right, horizontal/vertical flip.
   - Screenshot redaction & annotation tools: **Mosaic / Pixelate brush**, **Solid redaction box**, **Arrow & Highlight rectangle**, with multi-step Undo/Redo.
   - Integrated in both **Pre-Upload Queue** (`upload-flow.js`, runs before `upload-compress.js`) and **Lightbox Split Inspector** ("编辑副本 / Edit Copy" → saves as a new image preserving album/tags without mutating immutable originals).
2. **Video Custom Poster Frame Picker (`POST /api/images/:id/video-poster`)**:
   - Uses bounded `VideoService::run()` (`prlimit`, `-protocol_whitelist file,pipe`, no shell) to extract an exact video frame at `poster_at` (seconds, `0..duration`) and regenerate `.th.webp`/`.md.webp`.
   - Lightbox video inspector button 「将当前画面设为封面帧」 captures `video.currentTime` and updates the thumbnail live.
3. **Recursive Folder Upload → Nested Albums**:
   - Support folder drag-and-drop (`DataTransferItem.webkitGetAsEntry()`) and folder picker (`webkitdirectory`) in `upload-flow.js` to automatically create nested sub-albums mirroring directory structure (bounded depth/count, respecting quotas and parent ACLs).

---

## Wave C (`feat/v3.3-visual-smart-albums`) — Visual Intelligence (dHash & Color), Favorites, Smart Albums & Manual Ordering (`schema 9`)

1. **`schema 9` Explicit Transactional Migration (`schema/009-v33/*.sql`, `src/Schema9.php`, `bin/migrate.php`)**:
   - Supports clean `schema 7 → 8 → 9` and `schema 8 → 9` verified `VACUUM INTO` backups and transactional upgrades.
   - Additive columns & tables: `images.dhash`, `images.dhash_b0..b3` (4×16-bit LSH indexes), `images.dominant_color`, `images.color_hue`, `images.palette_json`, `images.is_favorite`, `images.album_position`, `albums.default_sort`, and `smart_albums`.
2. **Pure PHP GD Perceptual dHash & Dominant Color Search**:
   - Pure PHP GD 64-bit dHash + 5-color quantized palette computed in `<5ms` on upload + bounded `bin/backfill-visual-index.php`.
   - `color:` search operator (`color:red`, `color:blue`, `color:#2f6f4e`) + clickable color swatches in Search & Lightbox.
   - Perceptual near-duplicate & visual similarity endpoint (`GET /api/images/:id/similar` + `GET /api/storage/near-duplicates`) surfaced in Lightbox ("相似图片") and `/settings/storage` & `/manage/storage`.
3. **Favorites, Smart Albums & Manual Album Drag-Drop Ordering**:
   - Favorites toggle (`POST /api/images/:id/favorite`, `favorite:1` operator, quick filter in `/mine` & sidebar).
   - Smart Albums (`GET/POST/PATCH/DELETE /api/smart-albums`, `/smart-albums`, `/smart-album/:id`) strictly evaluating `SearchQuery` + `VisibleImages::predicate()` on every read (never bypassing ACLs).
   - Manual Album Ordering (`PATCH /api/albums/:id/order`, `albums.default_sort = 'manual'|'recent'|'oldest'|'captured'|'title'`) with pointer + keyboard reorder controls for owned albums.

---

## Wave D (`feat/v3.4-ops-ecosystem`) — Storage Migration, Portable Takeout & 9-Tool MCP Ecosystem (`schema 9`)

1. **Resumable Storage Profile Migration CLI (`bin/storage-migrate.php`)**:
   - Safely migrates objects between any two configured profiles (`local ↔ oss ↔ s3`), streaming all variants + `retained_media_assets`, verifying SHA-256 and private ACLs, committing `storage_profile` + `storage_fingerprint` atomically per image, and queueing old keys to `storage_cleanup` only after commit.
2. **Portable Takeout Archive Export & Import CLI (`bin/export-archive.php`, `bin/import-archive.php`)**:
   - Self-hoster zero-lock-in JSON manifest + original media directory export/import with SHA-256 integrity verification, album hierarchy preservation, and `--dry-run`.
3. **Expanded Zero-Dep Node.js 22 CLI & 9-Tool MCP Server (`integrations/mcp-cli/`)**:
   - Expands `pagenest-mcp.mjs` & `pagenest-cli.mjs` to 9 full-lifecycle tools: `upload_image`, `search_images`, `get_image`, `update_image`, `delete_image`, `list_albums`, `create_album`, `create_share_link`, `trigger_ai_analyze`, with complete E2E coverage in `tests/v3-creator-mcp.mjs`.
4. **Docs, Bilingual Release Prep & Full Verification**:
   - Update `AGENTS.md` (`schema 9`), `CHANGELOG.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, and bilingual release notes; verify 100% pass across Staging `--full` CI and all Playwright E2E suites.

---

## Wave E (`feat/v3.5-editorial-showcase-embed`) — Slideshow, Split Image Compare, Blog Embed Widgets & Accent Themes (`schema 9`)

1. **Full-Screen Ambient Slideshow Mode (`public/assets/ui/slideshow.js`)**:
   - Launches from Albums, Smart Albums, Timeline, Favorites, `/s/:token` Share Showcase, and Lightbox (`p` shortcut).
   - Smooth crossfade (`prefers-reduced-motion` aware), configurable interval (`3s/5s/8s/15s`), subtle Ken Burns toggle, shuffle toggle, auto-hiding HUD, next-image preloading, and full keyboard controls (`Space`, `←`/`→`, `f`, `Esc`).
2. **Interactive Curtain-Split & Side-by-Side Image Compare (`public/assets/ui/compare-viewer.js`)**:
   - Select 2 images in bulk toolbar or trigger from Near-Duplicates / Similar Images to open `#compare-dialog`: draggable vertical curtain split slider + side-by-side diff (dimensions, byte delta %, format, camera EXIF, one-click trash duplicate).
3. **Safe Frameless Blog Embed Widgets (`GET /embed/album/:id`, `GET /embed/s/:token`)**:
   - Lightweight iframe-ready pages with `frame-ancestors *` applied strictly ONLY to `/embed/*` routes (preserving `X-Frame-Options: DENY` / `frame-ancestors 'none'` on all other routes), supporting `?theme=auto|light|dark&layout=justified|grid|strip&cols=3&caption=1|0` and a 1-click `<iframe>` snippet generator in Share modals.
4. **Curated Editorial Accent Theme Customizer (`/manage/display`)**:
   - Curated editorial accent presets (Forest Pine, Warm Terracotta, Deep Slate, Moss Olive, Plum Ink, or custom hex with automatic WCAG AA contrast guard) persisted in `site_settings` and injected FOUC-free into CSS tokens.

---

## Wave F (`feat/v3.6-privacy-gps-map`) — Privacy-First Opt-In GPS Map, EXIF Scrubber & Photo Gear Stats (`schema 10`)

1. **`schema 10` Explicit Transactional Migration (`schema/010-v36/*.sql`, `src/Schema10.php`, `bin/migrate.php`)**:
   - Smooth `schema 7/8/9 → 10` verified backups & transactional upgrade; adds owner-only `images.gps_lat`, `images.gps_lng` + `users.store_location` (default `0` / OFF).
2. **Strict Privacy-First GPS Extraction & Retroactive EXIF Scrubber**:
   - Pure PHP TIFF GPS IFD (`0x8825`) parsing ONLY when `store_location=true` and `exif_mode='preserve'`; `gps_lat`/`gps_lng` never leave owner-authenticated private endpoints.
   - `POST /api/images/:id/strip-exif` + bulk `strip_exif` action losslessly scrubs binary EXIF/GPS from stored originals, updates `sha256`/`size`, and writes `AuditLog`.
3. **Zero-External-Tile Offline SVG Footprints Map (`/map`, `GET /api/map/points`)**:
   - Owner-only clustered spatial world map using embedded self-hosted SVG continent paths (zero external tile leaks, 100% offline/CSP-clean), pan/zoom, cluster click slide-over drawer + Lightbox.
4. **Photography EXIF & Camera Gear Analytics (`GET /api/account/photo-stats`, `/settings/stats`)**:
   - Pure SQL/PHP aggregation of camera models, focal lengths, apertures, ISO distribution, and monthly capture activity rendered via zero-dep inline SVG charts.

---

## Wave G (`feat/v3.7-portfolio-rss-exporter`) — RSS/Atom Public Feeds, Batch Link Exporter & Final Release Polish (`schema 10`)

1. **Public RSS / Atom Discovery Feeds (`GET /feed.xml`, `GET /user/:username/feed.xml`)**:
   - Feature-gated (`rss_feeds => true`), strictly public approved non-sensitive non-deleted media with valid XML escaping, `ETag`/`Cache-Control`, and `<link rel="alternate" type="application/atom+xml">` discovery.
2. **Multi-Format Batch Link Exporter Modal (`#bulk-links-dialog`)**:
   - Bulk export selected image URLs as Direct URL, Markdown, HTML `<img>`, BBCode, JSON, or CSV with live preview, 1-click copy, and `.txt`/`.csv` download.
3. **Full Documentation, Bilingual Release Notes & 12-Suite E2E Verification**:
   - Sync `AGENTS.md` (`schema 10`), `CHANGELOG.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, `docs/RELEASE-v3.0.0.md` and pass full Staging CI + all 12 Playwright browser suites with 0 errors.

---

## Post-v3.0.0 Next Generation (Waves H – J)

### Wave H (`feat/v3.8-ops-upload`, `schema 10`, Zero DDL) — Ops Diagnostics, Tag Hygiene & Zero-Byte Upload Ergonomics
1. **System Health & Queue Diagnostics (`/manage/diagnostics`)**:
   - Admin browser-only `GET /api/manage/diagnostics` reporting PHP runtime & required extensions (`pdo_sqlite`, `gd`, `curl`, `openssl`, `fileinfo`, `intl`, `exif`), codec/binary probes (`MediaCapabilities::detect()` + `VideoService::available()`), SQLite DB / `-wal` / `-shm` sizes, `var_dir` free disk space, and live pending/failed counts + oldest job timestamp across `storage_cleanup`, `webhook_deliveries`, `ai_jobs`, `account_mail_outbox`, and `upload_jobs`.
   - On-demand `POST /api/manage/diagnostics/check` running read-only `PRAGMA quick_check` + `StatsRepair::inspect()`.
2. **Tag Merge & Bulk Orphan Pruning (`POST /api/tags/merge`, `POST /api/tags/prune-unused`)**:
   - Admin transactional `BEGIN IMMEDIATE` merge of `source_ids[] -> target_id` across `image_tags`, `album_tags`, `user_tags` (`INSERT OR IGNORE` + delete sources + `SearchIndex::syncMany()` FTS5 re-sync + `AuditLog`), plus one-click orphan pruning in Admin taxonomy UI.
3. **Zero-Byte Pre-Flight Dedupe & Upload Queue Polish**:
   - `POST /api/uploads/preflight` accepting `{ hashes: [{ sha256, size }] }` (max 50, rate-limited) for authenticated users; returns matching owned image IDs so `upload-flow.js` skips uploading duplicate bytes when deduplication is enabled.
   - Lift `ChunkUploads::create()`'s hardcoded `10 MiB` cap to respect configured `max_upload_bytes` (safely bounded at `256 MiB`) so large videos resume cleanly, plus drag/button reorder for upload queue items.

### Wave I (`feat/v3.9-proofing-drops`, `schema 11`) — Client Proofing ("选片"), Collaborative Drop Links (`/drop/:token`) & Zero-Tracker Share Insights
- **Unified `schema 11` migration** (`schema/011-v39/`, transactional `schema 7..10 -> 11`) adding `share_links` proofing/watermark columns, `share_proofing_picks`, `drop_links`, `share_daily_stats`, and `user_sessions` upfront so Wave I & Wave J share one clean schema bump.
1. **Opt-In Client Proofing on `/s/:token`** (`client_proofing => true`):
   - Per-share proofing toggle (`allow_proofing`, `proofing_max_picks`); visitors (signed HttpOnly cookie + optional client label, no account needed, CSRF + rate-limited) pick/heart images, rate 1–5 stars, and add retouch notes (`POST /api/s/:token/proofing`).
   - Owner Proofing Review Drawer in `/shares` & Album header: filter picked/stars, inspect notes, copy picked filenames, save picks to a new sub-album, or stream picked ZIP via `ZipStreamer`, plus webhook event `share.proofing_updated`.
2. **Collaborative Upload Drop Links (`/drop/:token`, `drop_links => true`)**:
   - Write-only revocable guest upload portal bound to one owner album (`noindex`, `no-referrer`, zero read access to existing album media), enforcing expiry, optional password, `max_files`, `max_bytes_total`, owner `StorageQuota`, strict rate limits, and default `require_moderation = 1`.
3. **Zero-Tracker Daily Share Insights**:
   - Privacy-first daily aggregate counters (`views`, `downloads` — zero IPs/fingerprints) rendered as inline SVG 30-day sparklines in `/shares`.

### Wave J (`feat/v4.0-sessions-watermarks`, `schema 11`) — Active Session Control & Non-Destructive Per-Share Watermarks
1. **Active Sessions & Device Control (`/settings/sessions`)**:
   - Tracks logins in `user_sessions` (throttled `last_seen_at` updates once per 5 min), listing active devices (parsed OS/Browser, IP, last active, "Current" badge) with **Revoke session**, **Sign out all other devices**, and **Revoke all API keys**, plus auto-purge in `bin/media-expiry.php`.
2. **Non-Destructive Per-Share Watermarks & Tiled Diagonal Mode**:
   - Supports `watermark_mode` (`none` | `corner` | `tiled`) and optional short custom text (`<= 48` chars) on `share_links`, rendered on-the-fly via pure PHP GD strictly on `/s/:token/media/:id/medium` with bounded cache under `var_dir/cache/wm/` (never mutating stored originals/derivatives!), paired with `allow_download = 0` for airtight client proof protection.

---

## Post-v3.1.0 Next Generation

### Wave K (`feat/v3.2-ux-ops-sync`, `schema 11`, Zero DDL) — Zero-Flash LQIP, Ops Resilience & Incremental Sync CLI
1. **Zero-Flash Dominant-Color Placeholders, Animated Poster Hover-Play & Clickable EXIF Gear Filters**:
   - Render instant `dominant_color` / subtle 2-stop `palette` CSS placeholders on gallery cards until image decode finishes (zero payload cost, eliminating blank tile flash).
   - Serve static first-frame poster for animated GIF/WebP tiles in gallery grids with hover/tap-to-play toggle and clean animated badge.
   - Add `lens:` operator in `SearchQuery` (`exif_json.lens_model`) and turn Camera, Lens, and Focal Length values in Lightbox Inspector into 1-click search links.
2. **Admin Ops Completeness: Dead-Letter Queue Retry, Audit Export & Online Hot SQLite Backup**:
   - Add admin browser-only `POST /api/manage/webhooks/deliveries/:id/retry` and `POST /api/manage/diagnostics/retry-queue` (`webhook_deliveries | ai_jobs | storage_cleanup`, resetting failed jobs to `pending`, `attempts=0`, `next_attempt_at=now` + `AuditLog`), plus Retry buttons in `/manage/webhooks` and `/manage/diagnostics`.
   - Add streaming `GET /api/manage/audit/export?format=csv|json` (respecting `action`/`actor`/`q` filters, bounded at 10,000 rows, neutralizing CSV formula prefixes `=+-@\t\r`) + Export buttons in `/manage/audit`.
   - Add zero-downtime pure PHP CLI `bin/backup.php` (`--var=`, `--out=`, `--keep=N`, `--dry-run`, `--execute`) using SQLite `VACUUM INTO` + SHA-256 checksum + retention pruning, plus admin browser-only `POST /api/manage/diagnostics/backup` (rate-limited, `AuditLog`-recorded, streaming temp `VACUUM INTO` snapshot cleaned up in `finally`).
3. **Zero-Dep Incremental Folder Sync & Watch CLI (`pagenest sync`)**:
   - Extend `integrations/mcp-cli/pagenest-cli.mjs` and `pagenest-client.mjs` with `pagenest sync <dir> [--album <id>] [--recursive] [--watch] [--visibility ...] [--dry-run] [--json]`: hashes local supported media with SHA-256, calls `POST /api/uploads/preflight` in batches of 50 to skip already-uploaded files with zero wasted bandwidth, auto-creates nested sub-albums when `--recursive` is set, persists a local `.pagenest-sync.json` state file, and supports debounced `--watch` mode.

### Wave L (`feat/v3.2-culling-portfolio`, Unified `schema 12`) — Owner Culling, Creator Portfolio Showcase & Batch Power Tools
- **Unified `schema 12` migration** (`schema/012-v42/`, `src/Schema12.php`, transactional `schema 7..11 -> 12`) bundling Wave L + Wave M additive columns/tables upfront (`images.rating/cull_flag/license`, `albums.is_featured/cover_focal_x/cover_focal_y`, `users.portfolio_layout/social_links_json`, `share_links.max_views/max_downloads/download_count`, `invite_codes`, `user_passkeys`).
1. **Lightroom-Style Owner Culling & Triage (`rating`, `pick`/`reject`) + Smart Album Synergy**:
   - Strictly private owner-only `rating` (`0–5`) and `cull_flag` (`none|pick|reject`) editable via `PATCH /api/images/:id` and `POST /api/images/bulk` (`action: 'rating' | 'cull_flag'`), never exposed in public listings, RSS, embeds, or shares.
   - Collision-free Lightbox triage shortcuts (`1`–`5` stars / repeat to clear, `y` Pick, `x` Reject, `u` Unflag), quick triage filter bar in `/mine` & owned albums, 1-click "Move Rejected to Trash", and `rating:` / `flag:` operators in `SearchQuery` unlocking cross-album Smart Albums.
2. **Creator Portfolio Showcase (`/user/:username`), Album Cover Focal Point & Image Licensing**:
   - Featured albums hero showcase (`albums.is_featured`), up to 5 validated HTTPS `social_links` in `/settings/profile`, and configurable `portfolio_layout` (`justified | grid | editorial`).
   - Click-to-set album cover focal point (`cover_focal_x`, `cover_focal_y` → CSS `object-position`).
   - Optional copyright/Creative Commons `license` allowlist (`all-rights-reserved`, `cc-by-4.0`, `cc-by-sa-4.0`, `cc-by-nc-4.0`, `cc0-1.0`) shown in Lightbox Inspector, `/s/:token`, and Atom `<rights>`.
3. **Batch Pattern Rename & Structured Metadata Export (CSV/JSON)**:
   - `action: 'rename'` in `POST /api/images/bulk` (`{n}`, `{n:03}`, `{date}`, `{title}`, `{camera}`) with live preview and immediate FTS5 sync, plus "Metadata CSV / JSON" tab in `#bulk-links-dialog` (with CSV formula neutralization).

### Wave M (`feat/v3.2-governance-passkeys`, `schema 12`, Zero DDL) — Self-Hoster Access Governance, Passkeys (WebAuthn), Generic OIDC & Burn-After-Read Shares
1. **Registration Governance (`open` / `invite_only` / `closed`) & Invite Codes (`/manage/invites`)**:
   - `registration_mode` in `site_settings` / `/manage/settings`, atomic `invite_codes` redemption (`code_hash` SHA-256, optional `max_uses`, `expires_at`, `default_quota_bytes`) enforced across both `AuthModule::register()` and `OAuthModule::register()` (`invite_codes => true`).
2. **Zero-Dep Pure PHP 8.2 Passkeys / WebAuthn (`src/WebAuthn.php`, `src/Modules/PasskeyModule.php`)**:
   - Strictly bounded RFC 8949 minimal CBOR decoder + COSE → PEM encoder for ES256 (`-7`) & RS256 (`-257`) + native `openssl_verify()`, feature-gated (`passkeys => true`), up to 10 named credentials per user, `/settings/security` Passkey management & `/login` "Sign in with Passkey" flow.
3. **Generic OIDC SSO, Burn-After-Read Share Caps & Security Webhooks**:
   - Optional generic OIDC provider (`oidc_login => false` by default) reusing `oauth_accounts` + PKCE S256; atomic `max_views` (`1` = burn-after-read) & `max_downloads` caps on `share_links`; security webhook events (`auth.passkey_added`, `invite.redeemed`, `share.limit_reached`); plus `v3.2.0` docs & bilingual release notes.
