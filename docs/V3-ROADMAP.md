# PageNest Gallery — v3.0.0 Five-Phase Roadmap (`V3-ROADMAP.md`)

This roadmap executes [V3-ARCHITECTURE.md](V3-ARCHITECTURE.md) in **5 independently verifiable, zero-dependency phases**. Every phase must pass full headless CI (`./scripts/run-ci-tests.sh --full`), phase-specific unit/integration tests, and Staging Playwright E2E + independent visual QA before advancing to the next phase. Production cutover happens only after explicit user authorization.

---

## Phase 1 — `schema 8` Foundation, Recycle Bin, Quotas, Audit Log & Storage Governance

**Branch**: `feat/v3-phase1` (from `main`)

### Deliverables
1. **`schema 8` Migration Infrastructure**:
   - `schema/008-v3/` SQL files (`10-lifecycle-governance.sql`, `20-fts-timeline.sql`, `30-shares-tokens-webhooks.sql`, `40-ai-jobs.sql`) + `src/Schema8.php` wired into `src/Database.php` (`PRAGMA user_version = 8`).
   - Explicit CLI `bin/migrate.php` (`--check`, `--backup-only`, transactional upgrade + `PRAGMA integrity_check` verification).
2. **Soft-Delete Recycle Bin (`回收站`)**:
   - Soft delete (`deleted_at`, `deleted_by`, `purge_after`, default 30-day retention configurable in site settings) across single & bulk image delete (`?permanent=1` for hard delete).
   - Ensure soft-deleted images are excluded from ALL public/owner listings, albums, `/media/:id/:variant`, search, and counts (with `StatsRepair` consistency).
   - `GET /api/trash`, `POST /api/trash/restore`, `DELETE /api/trash/:id`, `DELETE /api/trash` (empty trash), plus auto-purge integration in `bin/media-expiry.php`.
   - Frontend `/trash` workspace view (linked in collapsible sidebar) with restore, permanent delete, empty-trash confirmation, and remaining-days countdown badges.
3. **Storage Quotas, Duplicate Governance & Audit Log**:
   - User storage quotas (`users.quota_bytes` + site default quota) enforced atomically in `UploadService` & `ChunkUploads`, with clear usage progress meter in Account Settings & Workspace.
   - Storage analytics & duplicate `sha256` finder/merger in Admin (`/manage/storage`) and personal breakdown (`/settings/storage`).
   - Structured `audit_logs` writer (`Gallery\AuditLog`) recording destructive/admin/security mutations + filterable `/manage/audit` viewer in the 2-column Admin shell.

### Exit Criteria
- Dedicated `tests/schema8-migration.py` verifying real `schema 7 → schema 8` backup + migration + integrity check.
- Dedicated `tests/v3-trash-quota-audit.py` verifying soft delete ACL isolation, restore, permanent purge, quota enforcement, duplicate merge, and audit trail.
- Staging `--full` CI + `node tests/ux-v2-browser.mjs` 100% green + `/trash`, `/manage/storage`, `/manage/audit` Light/Dark desktop & mobile QA passed.

---

## Phase 2 — SQLite FTS5 Search Engine, Timeline View & Streaming ZIP Export

**Branch**: `feat/v3-phase2` (from `feat/v3-phase1`)

### Deliverables
1. **SQLite FTS5 Search Engine (`Gallery\SearchIndex`)**:
   - Maintain `images_fts` (`tokenize='trigram'`) automatically on image upload, edit, tag update, soft-delete, restore, and permanent delete; add `bin/rebuild-search-index.php` for backfill & repair.
   - Refactor `src/Modules/SearchModule.php` to query `images_fts` + indexed SQL pre-filters instead of full-table PHP scanning (with safe indexed `LIKE` fallback for 1–2 char CJK/ASCII queries).
   - Extend `src/SearchQuery.php` with `camera:`, `mime:`, `panorama:`, and `album:` operators (keeping all existing operators and ACL isolation 100% intact).
2. **Chronological Timeline View (`/timeline` & `/api/timeline`)**:
   - Extract `captured_at` from EXIF `DateTimeOriginal` on upload (and backfill via `bin/rebuild-search-index.php`).
   - Group images by `YYYY-MM` / date with sticky editorial month headers, media-type quick filter (`全部 / 图片 / 视频 / 全景`), and zero-CLS Justified Grid rendering; integrate into Workspace sidebar.
3. **ACL-Checked Streaming ZIP Export (`POST /api/export/zip`)**:
   - Zero-memory-bloat streaming ZIP generator (pure PHP CRC32/store or temp-streamed `ZipArchive` with strict item count & byte cap) validating ACL on every requested image (single album or bulk selection).
   - Add 「打包下载 ZIP」 action to Album headers (when allowed) and Gallery bulk selection toolbar.

### Exit Criteria
- `tests/v3-fts5-timeline-zip.py` verifying CJK/English FTS5 search, 1–2 char fallback, extended operators, soft-deleted exclusion, timeline ordering, and ZIP archive integrity + ACL denial on private/other-user items.
- Staging `--full` CI + Playwright E2E + Light/Dark visual QA of `/timeline` and ZIP download controls passed.

---

## Phase 3 — Revocable Share Links, Scoped API Tokens & Async Webhooks

**Branch**: `feat/v3-phase3` (from `feat/v3-phase2`)

### Deliverables
1. **Revocable Multi-Link Share Links (`Gallery\Modules\ShareLinksModule`)**:
   - Create/manage multiple independent share tokens per image or album (`GET/POST /api/shares`, `PATCH/DELETE /api/shares/:id`): custom label, optional expiry, optional independent password, `allow_download` toggle, view counter, and instant revoke.
   - Visitor route `/s/:token` rendering the calm zero-sidebar Experience/Showcase UI with token-scoped media delivery (`/s/:token/media/:id/:variant`) respecting `allow_download` and password unlock without exposing owner account data.
   - Frontend share manager modal accessible from Album header and Lightbox Split Inspector, plus `/shares` overview in Account Settings.
2. **Scoped API Tokens**:
   - Extend `api_keys` management (`POST /api/keys` + `/api-v1` UI) with explicit scopes (`upload`, `read`, `manage`), optional pinned target album, optional expiry date, and `last_used_at` / `last_used_ip` audit display.
   - Enforce scope & expiry checks strictly on Bearer authentication while preserving backward compatibility for legacy keys.
3. **Async Webhook Notification System**:
   - Admin configuration in 2-column `/manage/webhooks` supporting **Feishu/Lark**, **Telegram**, **Discord**, and **Custom HMAC-SHA256** signed JSON webhooks (URL & secret encrypted at rest, strict SSRF guard, test-send button).
   - Async `webhook_deliveries` outbox + `bin/webhook-deliver.php` worker with exponential backoff retry and `deploy/systemd/gallery-img-webhook.{service,timer}.example`.

### Exit Criteria
- `tests/v3-shares-tokens-webhooks.py` verifying share link lifecycle (expiry, revocation, password lock, `allow_download=0` enforcement, view count), scoped token permission boundaries, and webhook enqueue/SSRF block/HMAC signature verification.
- Staging `--full` CI + Playwright E2E + Light/Dark visual QA of `/s/:token`, Share Link dialog, scoped `/api-v1`, and `/manage/webhooks` passed.

---

## Phase 4 — Creator Upload Compression/HEIC, Tool Config Export, PWA & Zero-Dep CLI/MCP

**Branch**: `feat/v3-phase4` (from `feat/v3-phase3`)

### Deliverables
1. **Client-Side Upload Compression & HEIC Support**:
   - Add optional pre-upload compression controls in `public/assets/ui/upload-flow.js` (remembered in `preferences.js`): original passthrough vs convert to WebP (or AVIF only when `/api/features` confirms GD AVIF support), max edge (`1920` / `2560` / `3840` / unlimited), quality (`75` / `85` / `92`), displaying real before/after byte savings on queue cards.
   - HEIC/HEIF handling: transparent browser-native canvas decode (Safari) + optional server-side bounded `heif-convert`/`magick` transcode when explicitly available and enabled, with clear unsupported-format guidance otherwise.
2. **Writing Tool Config Generators (`/api-v1`)**:
   - Alongside ShareX, add ready-to-copy/download config templates for **PicGo / PicList**, **Typora**, **Obsidian**, **uPic**, and **Raycast** pre-filled with the active origin and selected scoped upload token.
3. **PWA & Mobile Web Share Target**:
   - Serve `public/manifest.webmanifest` (with `share_target` pointing to `/upload` for `image/*` & `video/*`) and a lean, safe `public/sw.js` (caching static `/assets/releases/*` immutable shells only — **never** caching private `/api/*` or `/media/*` responses!).
   - Handle Web Share Target handoff smoothly into `upload-flow.js`.
4. **Zero-Dependency Node.js 22 CLI & MCP Server (`integrations/mcp-cli/`)**:
   - `integrations/mcp-cli/pagenest-cli.mjs`: standalone CLI (`upload`, `search`, `albums`, `share`) using Node 22 native `fetch`.
   - `integrations/mcp-cli/pagenest-mcp.mjs`: zero-dependency STDIO JSON-RPC 2.0 MCP Server exposing `upload_image`, `search_images`, `list_albums`, and `create_share_link` tools with `integrations/mcp-cli/README.md`.

### Exit Criteria
- `tests/v3-creator-mcp.mjs` verifying client compression payload size reduction, config generators, PWA manifest/SW cache-isolation rules (no private media/API caching), and live CLI + MCP STDIO JSON-RPC tool calls against an isolated server.
- Staging `--full` CI + Playwright E2E + Light/Dark visual QA of upload compression UI and `/api-v1` tool generators passed.

---

## Phase 5 — Optional Async AI / OCR Pipeline, Full v3.0.0 E2E Suite & Release Prep

**Branch**: `feat/v3-phase5` (from `feat/v3-phase4`)

### Deliverables
1. **Optional Async OpenAI-Compatible Vision & OCR Worker**:
   - Default OFF (`config/features.php` `ai_tagging => false`). Configured in 2-column `/manage/ai` (endpoint URL, model name, encrypted API key, auto-run on upload toggle, prompt tasks: title/caption, tags, screenshot OCR; works with OpenAI/Gemini-compat/SiliconFlow/local Ollama/vLLM).
   - `bin/ai-worker.php` async worker + `deploy/systemd/gallery-img-ai.{service,timer}.example`: fetches bounded preview bytes, calls OpenAI-compatible Vision API with strict timeouts & SSRF guard (with explicit opt-in for local Ollama/loopback), saves `ai_caption`, `ocr_text`, and merges suggested tags, then updates `images_fts` immediately so screenshot text is searchable via `⌘K` and `/search/images`!
   - Manual 「AI 分析 / 提取文字」 trigger in Lightbox Split Inspector + batch backfill in `/manage/ai`.
2. **Comprehensive `v3.0.0` Browser E2E Suite (`tests/ux-v2-browser.mjs` → extended for v3)**:
   - Extend the portable Playwright E2E suite to cover all new v3 surfaces (Trash restore/purge, Storage analytics/audit, FTS5 search & Timeline, ZIP export, `/s/:token` Share Links, Scoped Tokens & Tool Configs, Webhooks, Upload Compression, and AI/OCR UI with mock endpoint).
3. **Documentation & Release Readiness**:
   - Update `CHANGELOG.md`, `README.md`, `README_zh-CN.md`, `docs/API-CONTRACT.md`, `docs/DEPLOYMENT.md`, `AGENTS.md` (`schema 8`), and prepare bilingual `v3.0.0` GitHub Release notes — ready for user review and authorized production upgrade.

### Exit Criteria
- `tests/v3-ai-ocr.py` verifying mock OpenAI-compatible Vision/OCR worker, SSRF protection, encrypted key storage, FTS5 OCR searchability, and default-OFF isolation.
- Full Staging `--full` CI + full v3 Playwright E2E + independent Visual QA 100% PASS with 0 errors.
- Clean `feat/v3-phase5` branch ready for PR to `main`, `v3.0.0` tag, and user-authorized `schema 8` backup + production cutover.
