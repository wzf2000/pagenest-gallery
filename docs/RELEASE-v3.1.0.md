# PageNest Gallery v3.1.0（`schema 11`）— Release Notes

<a href="#english">English</a>

> **PageNest Gallery v3.1.0** 汇总交付了 Post-v3.0.0 **Wave H（系统诊断、标签治理与零字节上传预检）**、**Wave I（`schema 11` 统一迁移、客户在线选片、只写收集链接与无追踪分享趋势）** 与 **Wave J（活跃设备会话管控与非破坏性动态分享水印）** 三大波次，全程保持 **纯 PHP 8.2 + SQLite WAL（`schema 11`）+ 原生 ESM 前端** 零 Composer / 零前端构建依赖，并与既有 v1/v2/v3.0 契约 100% 向后兼容。

---

## 核心亮点

### 1. Wave H — 系统健康诊断、标签合并清理与零字节上传预检
- **系统健康与队列诊断面板（`/manage/diagnostics`）**：新增仅限管理员浏览器访问的 `GET /api/manage/diagnostics`，实时呈现 PHP 运行环境与必需扩展、编解码与二进制探测（`MediaCapabilities::detect()`、`VideoService::available()`）、SQLite 数据库 / `-wal` / `-shm` 体积、`var_dir` 剩余磁盘空间，以及 `storage_cleanup`、`webhook_deliveries`、`ai_jobs`、`account_mail_outbox`、`upload_jobs` 的待处理/失败计数与最老任务时间；支持按需触发 `POST /api/manage/diagnostics/check`（只读 `PRAGMA quick_check` + `StatsRepair::inspect()`，写入审计日志 `diagnostics.check`）。
- **标签合并与批量清理孤儿标签（`POST /api/tags/merge`、`POST /api/tags/prune-unused`）**：管理员可在 `BEGIN IMMEDIATE` 事务内将多个源标签原子合并至目标标签（覆盖 `image_tags`、`album_tags`、`user_tags`），自动同步 `SearchIndex::syncMany()` FTS5 索引并记录审计日志（`tag.merge` / `tag.prune_unused`）。
- **零字节上传预检与分片续传增强**：新增限流的 `POST /api/uploads/preflight`（单批最多 50 个 `{sha256, size}` 指纹），仅返回当前用户已拥有的匹配图片 ID，使客户端在开启去重时直接跳过重复字节传输；解除分片上传硬编码 `10 MiB` 上限，改为遵循配置的 `max_upload_bytes`（安全封顶 `256 MiB`），并在上传队列中支持拖拽与按钮重排。

### 2. Wave I — 统一 `schema 11`、客户在线选片、只写收集链接与无追踪分享趋势
- **统一 `schema 11` 平滑迁移（`schema/011-v39/001-proofing-drops-sessions.sql`、`src/Schema11.php`）**：支持基于 `VACUUM INTO` 的校验备份与事务化 `schema 7/8/9/10 → 11` 升级，一次性新增 `share_links` 选片/水印列（`allow_proofing`、`proofing_max_picks`、`watermark_mode`、`watermark_text`）、`share_proofing_picks`、`drop_links`、`share_daily_stats` 与 `user_sessions`。
- **客户在线选片（`client_proofing => true`）**：每条分享链接支持独立开启 `allow_proofing` 与 `proofing_max_picks`；访客无需账号即可通过签名 HttpOnly Cookie（带 CSRF 与限流）勾选红心、评 1–5 星并留下修图备注（`POST /api/s/:token/proofing`）。所有者在 `/shares` 审核抽屉中可筛选已选与星级、复制文件名、归档为新相册（`POST /api/shares/:id/proofing/save-album`）或流式导出选片 ZIP（`POST /api/shares/:id/proofing/zip`），并触发 Webhook 事件 `share.proofing_updated`。
- **协同只写收集链接（`/drop/:token`，`drop_links => true`）**：可撤销的访客文件投递门户，绑定单一目标相册并强制附带 `noindex` / `no-referrer`，对相册已有内容**零读取权限**；支持可选密码、过期时间、总文件数/总字节上限、所有者 `StorageQuota` 校核、严格限流与默认 `require_moderation = 1`。
- **无追踪每日分享洞察**：`share_daily_stats` 仅保存按 UTC 日期聚合的 `views` / `downloads` 计数（零 IP、零指纹），通过 `GET /api/shares/:id/insights?days=7..90` 暴露并在 `/shares` 卡片内渲染原生内联 SVG 30 天趋势曲线。

### 3. Wave J — 活跃设备会话管控与非破坏性动态分享水印
- **活跃设备与会话管理（`/settings/sessions`、`src/UserSessions.php`、`src/Modules/SessionsModule.php`）**：
  - `user_sessions` 仅存储基于 `secret_key` 域分离的 **HMAC-SHA256 会话哈希**（永不落盘明文 PHP session ID），内置纯 PHP OS/浏览器 User-Agent 解析器。
  - `last_seen_at` 采用 **5 分钟（300 秒）节流更新**，避免普通读请求频繁写入 SQLite WAL；合法老会话自动惰性补写；已吊销或过期会话在下次请求立即失效并返回 `401`。
  - 完整联动登录、注册、OAuth、2FA、登出、改密、重设密码、换绑邮箱、2FA 启停与管理员角色/状态变更（按需保留当前会话）；提供 `GET /api/account/sessions`、`DELETE /api/account/sessions/:id`（跨用户返回 `404`）、`POST /api/account/sessions/revoke-others`（无需改密即可下线其他全部设备）与 `POST /api/account/api-keys/revoke-all`（一键吊销全部 API Keys，写入审计日志 `session.revoke` / `session.revoke_others` / `api_key.revoke_all`）。
- **非破坏性按分享动态水印（`src/ShareWatermark.php`）**：
  - `POST /api/shares` 与 `PATCH /api/shares/:id` 新增 `watermark_mode`（`none` / `corner` / `tiled`，非法值 `422`，关闭 `watermarks` 功能开关时非 `none` 返回 `403`）与 `watermark_text`（trim 后 `<= 48` 字符，超长 `422`）。
  - 仅在 `GET|HEAD /s/:token/media/:id/medium` 输出静态图（`JPEG` / `PNG` / `WebP`）时通过纯 PHP GD 动态叠加右下角半透明角标或 30° 斜向平铺水印（视频与 GIF 优雅透传）；优先使用系统 TTF 字体并内置 **100% 纯 GD `imagestring` + `imagerotate` 兜底**，确保极简容器稳定可见；缺失中文字体时自动安全回退可渲染站点名或 `PREVIEW`。
  - **严格非破坏性与禁止直跳**：绝不修改磁盘或对象存储中的原图/派生图字节与 SHA-256；带水印响应**严禁重定向**至 S3/OSS 预签名 URL；输出写入受限有界缓存 `var_dir/cache/wm/`（最多 250 个文件 / 128 MiB，按 mtime 淘汰），附带 `ETag` / `If-None-Match`（`304`）、`Cache-Control: private, no-cache, must-revalidate` 与 `X-Content-Type-Options: nosniff`。
- **自动维护清理联动（`bin/media-expiry.php`）**：扩展 `MediaExpiry::run()` 输出 `purged_sessions` 与 `purged_watermark_cache`，自动清理过期会话、吊销超 30 天的会话记录以及超 14 天未访问的水印缓存文件。

---

## 升级说明（`schema 7 / 8 / 9 / 10` → `schema 11`）

```sh
# 1. 只读检查当前 schema 版本与数据库完整性
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. 通过 VACUUM INTO 生成经校验的带时间戳备份
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. 在 BEGIN IMMEDIATE 事务中升级至 schema 11 并校验 integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. 可选：按需回填 FTS5 与视觉索引（若自更早版本升级）
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --execute --limit=200
```

> 升级提示：`schema 11` 仅新增列与新表，不改写任何既有媒体文件或用户密码哈希；现有会话会在首次鉴权时惰性补记入 `user_sessions`。

---

## 验证清单

- 后端集成测试新增：`tests/schema11-migration.py`、`tests/v38-ops-upload.py`、`tests/v39-proofing-drops.py`、`tests/v40-sessions-watermarks.py`（均已注册进 `scripts/run-ci-tests.sh`）。
- Playwright 端到端测试新增：`tests/ux-v38-browser.mjs`、`tests/ux-v39-browser.mjs`、`tests/ux-v40-browser.mjs`（累计 15 组可移植浏览器回归套件，覆盖 1440 / 390 视口与浅色/深色主题）。

---

<a id="english"></a>

# PageNest Gallery v3.1.0 (`schema 11`) — Release Notes (English)

> **PageNest Gallery v3.1.0** consolidates Post-v3.0.0 **Wave H** (ops diagnostics, tag hygiene, zero-byte upload preflight), **Wave I** (unified `schema 11`, client proofing, write-only drop links, zero-tracker daily share insights), and **Wave J** (active browser session control & non-destructive per-share dynamic watermarks) — preserving **100% zero external build dependencies** (pure PHP 8.2 + SQLite WAL `schema 11` + native ESM) and full backwards compatibility with v1/v2/v3.0 contracts.

## Highlights

### 1. Wave H — System Diagnostics, Tag Merge/Prune & Zero-Byte Upload Preflight
- **System Health & Queue Diagnostics (`/manage/diagnostics`)**: Admin browser-only `GET /api/manage/diagnostics` reports PHP runtime & required extensions, codec/binary probes (`MediaCapabilities::detect()`, `VideoService::available()`), SQLite DB/`-wal`/`-shm` sizes, `var_dir` free disk space, and live pending/failed counts plus oldest job timestamps across `storage_cleanup`, `webhook_deliveries`, `ai_jobs`, `account_mail_outbox`, and `upload_jobs`. On-demand `POST /api/manage/diagnostics/check` executes read-only `PRAGMA quick_check` + `StatsRepair::inspect()` (`AuditLog`: `diagnostics.check`).
- **Tag Merge & Orphan Pruning (`POST /api/tags/merge`, `POST /api/tags/prune-unused`)**: Transactional `BEGIN IMMEDIATE` merge of `source_ids[]` into `target_id` across `image_tags`, `album_tags`, and `user_tags`, syncing FTS5 immediately via `SearchIndex::syncMany()` and recording `tag.merge` / `tag.prune_unused` audit logs.
- **Zero-Byte Upload Preflight & Resumable Chunk Ceiling**: Added rate-limited `POST /api/uploads/preflight` (up to 50 `{sha256, size}` entries) returning matching owned image IDs so duplicate uploads skip transferring bytes; raised chunk upload ceiling from hardcoded `10 MiB` to configured `max_upload_bytes` (safely bounded at `256 MiB`); added queue reordering controls.

### 2. Wave I — Unified `schema 11`, Client Proofing, Write-Only Drop Links & Share Insights
- **Unified `schema 11` Migration (`schema/011-v39/001-proofing-drops-sessions.sql`, `src/Schema11.php`)**: Supports verified `VACUUM INTO` backups and transactional `schema 7/8/9/10 → 11` upgrades adding `share_links.{allow_proofing,proofing_max_picks,watermark_mode,watermark_text}`, `share_proofing_picks`, `drop_links`, `share_daily_stats`, and `user_sessions`.
- **Opt-In Client Proofing (`client_proofing => true`)**: Per-share `allow_proofing` and `proofing_max_picks` let visitors (signed HttpOnly cookie + optional label + CSRF + rate limits, no account needed) pick/heart images, rate 1–5 stars, and add retouch notes via `POST /api/s/:token/proofing`. Owners review picks in `/shares`, copy filenames, archive picks to a new album (`POST /api/shares/:id/proofing/save-album`), or stream picked ZIPs (`POST /api/shares/:id/proofing/zip`), firing webhook `share.proofing_updated`.
- **Collaborative Write-Only Drop Links (`/drop/:token`, `drop_links => true`)**: Revocable guest upload portal bound to a single album with `noindex`/`no-referrer` and **zero read access** to existing album media, enforcing optional password/expiry, file & total byte caps, owner `StorageQuota`, strict rate limits, and default `require_moderation = 1`.
- **Zero-Tracker Daily Share Insights**: `share_daily_stats` records anonymous UTC daily aggregate `views`/`downloads` counts (zero IPs or fingerprints), served via `GET /api/shares/:id/insights?days=7..90` and rendered as inline SVG 30-day sparklines on `/shares`.

### 3. Wave J — Active Session Control & Non-Destructive Per-Share Watermarks
- **Active Sessions & Device Control (`/settings/sessions`, `src/UserSessions.php`, `src/Modules/SessionsModule.php`)**:
  - Stores only domain-separated **HMAC-SHA256 hashes** of PHP session IDs in `user_sessions` (never plaintext IDs), with a pure PHP OS/browser User-Agent parser.
  - Throttles `last_seen_at` writes to once every 300 seconds (5 minutes) to prevent SQLite WAL churn; lazily backfills valid legacy sessions; revoked or expired sessions fail immediately with `401` on the next request.
  - Integrated across login, signup, OAuth, 2FA, logout, password change/set/reset, email change, 2FA toggle, and admin role/status changes. Browser-only CSRF-protected APIs: `GET /api/account/sessions`, `DELETE /api/account/sessions/:id` (`404` cross-user), `POST /api/account/sessions/revoke-others`, and `POST /api/account/api-keys/revoke-all` (`AuditLog`: `session.revoke`, `session.revoke_others`, `api_key.revoke_all`).
- **Non-Destructive Per-Share Dynamic Watermarks (`src/ShareWatermark.php`)**:
  - `POST /api/shares` and `PATCH /api/shares/:id` accept `watermark_mode` (`none` | `corner` | `tiled`; invalid -> `422`; non-`none` when `watermarks` is disabled -> `403`) and `watermark_text` (`<= 48` trimmed chars; longer -> `422`).
  - Renders on-the-fly via pure PHP GD (system TTF when available plus 100% pure GD `imagestring` + `imagerotate` fallback, safe ASCII/`PREVIEW` fallback when CJK fonts are absent) strictly on `GET|HEAD /s/:token/media/:id/medium` for static `JPEG`/`PNG`/`WebP` (videos and GIFs pass through cleanly).
  - **Immutable originals & proxy-enforced**: never alters stored `original`/`medium`/`thumb` bytes or SHA-256; never redirects watermarked previews to S3/OSS presigned URLs; writes bounded atomic cache files under `var_dir/cache/wm/` (max 250 files / 128 MiB, mtime eviction) with `ETag`/`If-None-Match` (`304 Not Modified`), `Cache-Control: private, no-cache, must-revalidate`, and `X-Content-Type-Options: nosniff`.
- **Maintenance Purge (`bin/media-expiry.php`)**: `MediaExpiry::run()` reports and removes expired sessions, sessions revoked >30 days ago (`purged_sessions`), and watermark cache files untouched for >14 days (`purged_watermark_cache`).

## Upgrade Guide (`schema 7 / 8 / 9 / 10` → `schema 11`)

```sh
# 1. Read-only check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. Verified VACUUM INTO backup
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. Transactional migration to schema 11 + integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. Optional index backfill when upgrading from earlier schemas
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --execute --limit=200
```

> Upgrade note: `schema 11` is strictly additive and does not rewrite existing media bytes or password hashes. Valid pre-existing browser sessions are lazily backfilled into `user_sessions` on their next authenticated request.

## Verification

- Added integration suites registered in `scripts/run-ci-tests.sh`: `tests/schema11-migration.py`, `tests/v38-ops-upload.py`, `tests/v39-proofing-drops.py`, and `tests/v40-sessions-watermarks.py`.
- Added Playwright E2E suites: `tests/ux-v38-browser.mjs`, `tests/ux-v39-browser.mjs`, and `tests/ux-v40-browser.mjs` (15 portable browser suites covering 1440 / 390 viewports and light/dark themes).
