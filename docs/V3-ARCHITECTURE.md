# PageNest Gallery — v3.0.0 Architecture & Contract (`V3-ARCHITECTURE.md`)

> Authoritative architecture, `schema 8` data model, API contract, and security guardrails for **PageNest Gallery v3.0.0** (Balanced Flagship — Zero External Build Dependencies).

---

## 1. Guiding Principles & Hard Redlines

1. **Zero External Build Dependencies**:
   - Core backend remains standalone **PHP 8.2 + SQLite WAL (`schema 8`)** with zero Composer packages.
   - Core frontend remains modular native ES Modules (`public/assets/styles/*`, `public/assets/ui/*`) hashed by `bin/build-assets.php` with **zero symlinks** in `public/assets/`.
   - Companion CLI / MCP Server (`integrations/mcp-cli/`) uses **zero-dependency Node.js 22** (native `fetch` + STDIO JSON-RPC 2.0, zero `npm install`).
   - HEIC transcoding prefers native browser support (Safari) plus optional bounded server-side binaries (`heif-convert` or `magick` when HEIC delegate is compiled in), degrading gracefully without bundling heavy WASM decoders.
2. **Zero Breaking Changes to v1/v2 Contracts**:
   - All existing routes (`/image/:id`, `/album/:id`, `/media/:id/:variant`, `/api/1/upload`, `/upload-plugin`, `/api/uploads`), storage profiles/fingerprints, private OSS ACL redirects, and UX v2 surfaces stay 100% compatible.
   - Optional external integrations (**Webhooks**, **AI/OCR Vision**, **HEIC server transcode**) remain **OFF by default** (`config/features.php` + encrypted settings/credentials).
3. **Explicit, Reversible `schema 8` Migration**:
   - Schema changes live in ordered SQL files under `schema/008-v3/*.sql`, applied transactionally via `Gallery\Schema8::apply(PDO $db)` inside `Database::open()` (for fresh DBs & dev/CI) AND via explicit CLI `php bin/migrate.php` (creates timestamped SQLite backup via `VACUUM INTO` / file copy, verifies `PRAGMA integrity_check`, supports `--check` / `--backup-only` before production cutover).
   - Never run ad-hoc DDL on normal HTTP requests once `PRAGMA user_version = 8`.
4. **Security & Privacy Invariants**:
   - Every new feature (Recycle Bin, ZIP Export, FTS5 Search, Timeline, Share Links, Scoped Tokens, Webhooks, AI/OCR) enforces strict per-request **ACL + CSRF + SSRF** checks.
   - Soft-deleted images (`deleted_at IS NOT NULL`) are **immediately invisible** across public galleries, `/media/:id/:variant`, albums, FTS5 search, timeline, ZIP exports, and share links; only the owning user (or admin/manager in moderation/trash views) can inspect or restore them.
   - Heavy background work (trash expiry purge, webhook delivery, AI/OCR inference) runs strictly in async queues via `bin/` CLI workers (`systemd` timers), never blocking HTTP upload responses.

---

## 2. Database Schema 8 (`schema/008-v3/`)

Split cleanly into ordered, additive migration files so each phase's tables are cohesive and `PRAGMA user_version` advances cleanly from `7` to `8`:

### 2.1 `schema/008-v3/10-lifecycle-governance.sql` (Phase 1)
- **Soft-Delete Recycle Bin (`images`)**:
  - `ALTER TABLE images ADD COLUMN deleted_at TEXT;`
  - `ALTER TABLE images ADD COLUMN deleted_by TEXT REFERENCES users(id) ON DELETE SET NULL;`
  - `ALTER TABLE images ADD COLUMN purge_after TEXT;`
  - `CREATE INDEX IF NOT EXISTS images_trash_owner ON images(user_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;`
  - `CREATE INDEX IF NOT EXISTS images_trash_purge ON images(purge_after, id) WHERE deleted_at IS NOT NULL AND purge_after IS NOT NULL;`
- **Per-User Storage Quotas (`users`)**:
  - `ALTER TABLE users ADD COLUMN quota_bytes INTEGER;` (`NULL` = inherit site default from `site_settings` / unlimited; `>= 0` = explicit byte cap)
- **Audit Log (`audit_logs`)**:
  ```sql
  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    actor_label TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    target_type TEXT NOT NULL DEFAULT '',
    target_id TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS audit_logs_created ON audit_logs(created_at DESC, id);
  CREATE INDEX IF NOT EXISTS audit_logs_actor ON audit_logs(actor_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS audit_logs_action ON audit_logs(action, created_at DESC);
  ```

### 2.2 `schema/008-v3/20-fts-timeline.sql` (Phase 2)
- **Timeline Capture Date (`images`)**:
  - `ALTER TABLE images ADD COLUMN captured_at TEXT;` (ISO-8601 UTC extracted from EXIF `DateTimeOriginal` on upload/backfill; timeline falls back to `COALESCE(captured_at, created_at)`)
  - `CREATE INDEX IF NOT EXISTS images_owner_timeline ON images(user_id, COALESCE(captured_at, created_at) DESC, id) WHERE deleted_at IS NULL;`
- **AI/OCR Indexable Text Columns (`images`)** (prepared in `schema 8` so FTS5 indexes them seamlessly in Phase 5 without a `schema 9`!):
  - `ALTER TABLE images ADD COLUMN ai_caption TEXT NOT NULL DEFAULT '';`
  - `ALTER TABLE images ADD COLUMN ocr_text TEXT NOT NULL DEFAULT '';`
- **SQLite FTS5 Virtual Table (`images_fts`)**:
  ```sql
  CREATE VIRTUAL TABLE IF NOT EXISTS images_fts USING fts5(
    image_id UNINDEXED,
    title,
    description,
    filename,
    tags_text,
    ai_caption,
    ocr_text,
    tokenize = 'trigram'
  );
  ```
  - Synchronized via a dedicated `Gallery\SearchIndex` service on image create/update/tag-change/delete/restore/AI-complete, with a CLI rebuild command (`php bin/rebuild-search-index.php`) that populates all existing `schema 7` rows during migration.
  - Note: For short 1–2 character queries (below FTS5 `trigram`'s 3-char minimum), `SearchIndex` automatically falls back to indexed SQL `LIKE` with `ESCAPE '\'` instead of loading the entire table into PHP!

### 2.3 `schema/008-v3/30-shares-tokens-webhooks.sql` (Phase 3)
- **Revocable Multi-Link Share Links (`share_links`)**:
  ```sql
  CREATE TABLE IF NOT EXISTS share_links (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type TEXT NOT NULL CHECK(target_type IN ('image','album')),
    target_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    allow_download INTEGER NOT NULL DEFAULT 1 CHECK(allow_download IN (0,1)),
    expires_at TEXT,
    revoked_at TEXT,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_viewed_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS share_links_owner ON share_links(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS share_links_target ON share_links(target_type, target_id);
  ```
- **Scoped API Tokens (`api_keys` extensions)**:
  - `ALTER TABLE api_keys ADD COLUMN scopes TEXT NOT NULL DEFAULT 'upload,read,manage';` (backward-compatible default so existing v1/v2 keys keep working!)
  - `ALTER TABLE api_keys ADD COLUMN album_id TEXT REFERENCES albums(id) ON DELETE SET NULL;`
  - `ALTER TABLE api_keys ADD COLUMN expires_at TEXT;`
  - `ALTER TABLE api_keys ADD COLUMN last_used_at TEXT;`
  - `ALTER TABLE api_keys ADD COLUMN last_used_ip TEXT NOT NULL DEFAULT '';`
- **Async Webhook Subscriptions & Delivery Outbox (`webhooks`, `webhook_deliveries`)**:
  ```sql
  CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('custom','feishu','telegram','discord')),
    url_cipher TEXT NOT NULL,
    secret_cipher TEXT NOT NULL DEFAULT '',
    events_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS webhook_deliveries_due ON webhook_deliveries(state, next_attempt_at, id);
  ```

### 2.4 `schema/008-v3/40-ai-jobs.sql` (Phase 5, included in `schema 8`)
- **Async AI/OCR Vision Queue (`ai_jobs`)**:
  ```sql
  CREATE TABLE IF NOT EXISTS ai_jobs (
    id TEXT PRIMARY KEY,
    image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    tasks_json TEXT NOT NULL DEFAULT '["caption","tags","ocr"]',
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','done','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS ai_jobs_due ON ai_jobs(state, next_attempt_at, id);
  CREATE INDEX IF NOT EXISTS ai_jobs_image ON ai_jobs(image_id);
  ```

---

## 3. Feature Flags (`config/features.php`)

New flags (all respected by both backend endpoints and frontend UI):
- `trash` (`true` by default): Soft-delete Recycle Bin (default 30-day retention).
- `zip_export` (`true` by default): Streaming ZIP export for albums & selected images.
- `timeline` (`true` by default): Chronological Timeline view.
- `share_links` (`true` by default): Revocable multi-link Share Links (`/s/:token`).
- `webhooks` (`false` by default unless enabled in admin settings): Async event webhooks.
- `ai_tagging` (`false` by default): Optional async OpenAI-compatible Vision & OCR pipeline.

---

## 4. API & Integration Surface Summary

| Area | Endpoints / CLI | Notes |
| :--- | :--- | :--- |
| **Recycle Bin** | `GET /api/trash`, `POST /api/trash/restore`, `DELETE /api/trash`, `DELETE /api/trash/:id`, `bin/media-expiry.php` | Existing `DELETE /api/images/:id` & bulk delete move to trash when `trash` enabled (`?permanent=1` for explicit hard delete). |
| **Quotas, Analytics & Audit** | `GET /api/account/storage`, `GET /api/manage/storage`, `POST /api/manage/storage/dedupe`, `PATCH /api/manage/users/:id/quota`, `GET /api/manage/audit` | Duplicate merge keeps oldest/selected canonical image, reassigns references safely, frees duplicate object. |
| **FTS5 Search & Timeline** | `GET /api/search` (upgraded with FTS5 + `camera:`, `mime:`, `panorama:`, `album:`), `GET /api/timeline`, `bin/rebuild-search-index.php` | Preserves 100% of existing `/api/search` response contract and ACL filtering. |
| **ZIP Export** | `POST /api/export/zip` (`{ image_ids }` or `{ album_id }`) | Enforces max file count / total byte ceiling; streams ZIP directly with zero full-archive RAM buffering; checks ACL on every item. |
| **Share Links** | `GET/POST /api/shares`, `PATCH/DELETE /api/shares/:id`, `GET /s/:token`, `POST /api/shares/:token/unlock`, `GET /s/:token/media/:id/:variant` | Token-scoped read-only capability; respects `allow_download`, expiry, revocation, and password lock; never leaks parent/owner private data. |
| **Scoped API Tokens** | `GET/POST/DELETE /api/keys` (extended with `scopes`, `album_id`, `expires_at`, `last_used_at`, `last_used_ip`) | Enforces scope checks (`upload` / `read` / `manage`) on Bearer auth; existing tokens default to full scopes for backward compatibility. |
| **Webhooks** | `GET/POST/PATCH/DELETE /api/manage/webhooks`, `POST /api/manage/webhooks/:id/test`, `bin/webhook-deliver.php` | URLs & secrets encrypted at rest via `secret.key`; strict SSRF guard (blocks loopback/RFC1918/metadata IPs unless explicitly allowlisted); exponential backoff. |
| **Upload Compression, PWA & CLI/MCP** | `/manifest.webmanifest`, `/sw.js`, `/upload` Web Share Target, `/api-v1` config generators, `integrations/mcp-cli/pagenest-mcp.mjs` & `pagenest-cli.mjs` | Zero-dependency Node.js 22 CLI + STDIO MCP server (`upload_image`, `search_images`, `list_albums`, `create_share_link`). |
| **Optional AI / OCR** | `GET/PATCH /api/manage/ai`, `POST /api/images/:id/analyze`, `POST /api/manage/ai/backfill`, `bin/ai-worker.php` | OpenAI-compatible `/v1/chat/completions` vision endpoint (works with cloud or local Ollama/vLLM); API key encrypted at rest; OCR & captions indexed into `images_fts`. |

---

## 5. Compatibility & Deployment Safety

- **Zero-Downtime Upgrade Path (`v2.0.0` → `v3.0.0`)**:
  1. `php bin/migrate.php --backup` creates a verified `gallery.sqlite` backup before applying `schema/008-v3/*.sql` inside `BEGIN IMMEDIATE`.
  2. `php bin/rebuild-search-index.php` populates `images_fts` and backfills `captured_at` from `exif_json` for existing images.
  3. Existing `gallery-img-maintain.timer` adds trash purge; optional new timers (`gallery-img-webhook.timer`, `gallery-img-ai.timer`) activate only when enabled.
  4. Production deployment remains strictly user-authorized via `./scripts/deploy.sh --confirm-production`.
