# PageNest Gallery v3.0–v3.4 (`schema 9`) — Release Notes

<a href="#english">English</a>

> **PageNest Gallery v3.0.0（Phases 1–5）及 v3.1–v3.4（Waves A–D）** 在完整保持 **PHP 8.2 + SQLite WAL（`schema 9`）+ 原生 ESM 前端** 零 Composer / 零前端打包依赖与 v1/v2 契约 100% 兼容的基础上，交付了回收站与配额治理、FTS5 全文与纯 GD 色彩/dHash 视觉检索、收藏夹与动态智能相册、相册手动排序、原生 Canvas 图像编辑、S3 SigV4 与 WebP 派生图、可断点跨存储配置迁移、无锁定 Takeout 全量导出/导入，以及零依赖 Node.js 22 CLI & **9 工具全生命周期 MCP Server**。

---

## 核心亮点（v3.0.0 Phases 1–5）

### 1. `schema 8` 演进基础、回收站、配额治理与审计日志（Phase 1）
- **可验证平滑迁移（`bin/migrate.php`）**：新增 `schema/008-v3/*.sql` 增量脚本与 `Gallery\Schema8`，支持 `--check`、`--backup-only`（基于 SQLite `VACUUM INTO` 与 `PRAGMA integrity_check`）以及 `BEGIN IMMEDIATE` 事务升级。
- **软删除回收站（`/trash`）**：普通与批量删除默认进入回收站（默认保留 30 天，可后台配置，`?permanent=1` 支持显式彻底删除）。软删除媒体立即从公开浏览、`/media/:id/:variant`、相册、FTS5 搜索、时间轴、ZIP 导出与分享外链完全隔离；支持还原、单张/清空彻底清理与 `bin/media-expiry.php` 自动到期清理。
- **存储配额、安全去重与审计日志**：支持单用户与全站默认存储配额（上传时原子校核），提供个人 `/settings/storage` 与全站 `/manage/storage` 存储洞察、安全合并同账号 SHA-256 重复副本（自动迁移封面/标签/外链并保护共享物理对象），以及不可篡改结构的 `/manage/audit` 审计日志查看器。

### 2. SQLite FTS5 全文检索、时间轴与流式 ZIP 导出（Phase 2）
- **SQLite FTS5 Trigram 检索引擎（`Gallery\SearchIndex`）**：自动同步维护 `images_fts` 虚表（覆盖标题、描述、文件名、标签、AI 描述与 OCR 文字），并对 1–2 字短查询自动回退索引 `LIKE`；新增 `camera:`、`mime:`、`panorama:`、`album:` 高级检索操作符；配套 `bin/rebuild-search-index.php` 回填历史索引。
- **照片时间轴视图（`/timeline`）**：上传时自动提取 EXIF `DateTimeOriginal`（严格遵守 `exif_mode=remove` 隐私剥离），按 `YYYY-MM` 月份分组呈现时间轴与媒体类型快筛（全部 / 图片 / 视频 / 全景）。
- **逐项鉴权流式 ZIP 导出（`POST /api/export/zip`）**：在相册页头与多选工具栏一键打包下载，逐项校验可见权限、文件数与字节上限，流式输出不爆内存。

### 3. 可撤销多链分享、Scoped API Tokens 与异步 Webhooks（Phase 3）
- **可撤销多链分享（`/s/:token` & `/shares`）**：为单张图片或相册签发多条独立可控分享链接，支持自定义备注标签、独立密码解锁、过期时间、`allow_download` 原图下载开关、访问计数与一键撤销/恢复；访客自动进入无侧栏 Showcase 展陈视图并附带 `noindex` 隐私头。
- **细粒度 Scoped API Tokens（`/api-v1` & `/settings/api`）**：支持 `upload` / `read` / `manage` 权限范围、绑定限定相册、设置有效期及最近使用 IP/时间审计（旧版历史密钥向后兼容）。
- **异步加密 Webhooks（`/manage/webhooks` & `bin/webhook-deliver.php`）**：支持 **飞书（Feishu）、Telegram、Discord 与标准 HMAC-SHA256** 签名通知（覆盖上传、删除、审核、创建分享、配额告警事件），URL 与密钥采用 AES-256-GCM 加密存储并强制执行严格 SSRF 防护与 5 次指数退避重试。

### 4. 客户端压缩 / HEIC、写作工具配置、PWA 与零依赖 CLI / MCP（Phase 4）
- **客户端上传前压缩与 HEIC 支持**：上传面板新增压缩选项（保持原图 / 转为 WebP / 仅当服务端 GD 支持时开放 AVIF、最大边长 `1920/2560/3840`、画质 `75/85/92`），自动跳过 GIF 动图/SVG/视频并在负优化时回退原图；支持 Safari 原生解码 HEIC 及默认关闭的受控服务端转码开关（`heic_server_transcode => false`）。
- **六大写作工具配置生成器（`/api-v1`）**：一键生成并复制/导出 **PicGo / PicList、Typora、Obsidian、uPic、Raycast、ShareX** 上传配置，自动联动当前站点域名、Scoped Token 与目标相册。
- **PWA 与移动端 Web Share Target**：提供 `public/manifest.webmanifest` 与极简安全 `public/sw.js`（仅缓存 `/assets/releases/*` 静态壳，绝不缓存私有 `/api/*` 与 `/media/*`），支持系统分享面板直达 `/upload`。

### 5. 可选异步 AI 识图 & 截图 OCR 管线（Phase 5，默认关闭）
- **隐私与默认关闭原则**：`config/features.php` 中 `'ai_tagging' => false` 默认关闭；关闭时相关管理/触发接口返回 `403`，`bin/ai-worker.php` 直接返回 `enabled: false` 不发起任何外部请求。
- **OpenAI 兼容多模态识图与 OCR（`/manage/ai` & `bin/ai-worker.php`）**：支持 OpenAI、Gemini 兼容端点及本机 Ollama / vLLM；API Key 经 `Gallery\Secrets` 加密存储且永不回传；默认拦截内网/回环并**永久**阻断 `169.254.169.254` 云元数据地址（仅管理员显式开启 `allow_loopback` 时放行回环）。

---

## v3.1–v3.4 增强波次（Waves A–D，`schema 9`）

### Wave A（`v3.1.0`）— WebP 派生图、S3 SigV4、`ETag`/`304`、分享加固与批量工具
- 上传默认生成 `.th.webp`（320px, q=82）与 `.md.webp`（1280px, q=85），配套 `bin/rebuild-derivatives.php` 回填历史 PNG 派生图。
- `ObjectClient::presignedUrl()` 解锁 **S3/R2/MinIO SigV4** 查询签名直连，代理输出增加弱 `ETag` 与 `If-None-Match`（`304`）。
- 加固 `allow_download=0` 原图拦截并新增访客相册 ZIP 打包（`POST /api/s/:token/zip`）；升级灯箱原图切换、双指缩放、全局胶片条、RGB 直方图与快捷键。
- 扩展 `POST /api/images/bulk`（标签/分类/敏感/AI 批处理），统一 `GET /api/images?q=` 走 FTS5，新增 `sort=captured` 与本人自助去重 `POST /api/account/storage/dedupe`。

### Wave B（`v3.2.0`）— 原生 Canvas 图像编辑器、视频封面帧与递归文件夹相册
- 零依赖 `public/assets/ui/image-editor.js`（自由及预设比例裁剪、旋转/翻转、马赛克画笔、遮挡框/高亮框/箭头、撤销重做），同时集成上传前队列与灯箱「编辑副本」。
- 新增 `POST /api/images/:id/video-poster`，经受限 `VideoService` 提取指定秒数视频帧并更新 WebP 派生图。
- 支持拖拽文件夹与 `webkitdirectory` 自动递归创建受限深度嵌套相册。

### Wave C（`v3.3.0`，`schema 9`）— 纯 PHP GD 视觉索引、收藏夹、智能相册与手动排序
- `schema/009-v33/*.sql` 与 `Gallery\Schema9` 提供 `schema 7/8 → 9` 可验证备份与事务迁移。
- 新增 `Gallery\VisualIndex`（上传即计算 64 位 dHash、4×16-bit 桶索引与 5 色主色盘）与 `bin/backfill-visual-index.php`；支持 `color:` 颜色检索、`GET /api/images/:id/similar` 相似图以及个人/全站近似重复检测。
- 新增私有收藏夹（`POST /api/images/:id/favorite`、`favorite:1`）、动态鉴权智能相册（`/smart-albums`）与持久化相册手动排序（`PATCH /api/albums/:id/order`、`default_sort='manual'`）。

### Wave D（`v3.4.0`，`schema 9`，零 DDL 改动）— 断点存储迁移、Takeout 与 9 工具 MCP
- **可断点续传跨存储迁移 CLI（`bin/storage-migrate.php`）**：绝不原地修改既有 profile 定义，在任意两个独立 profile（`local ↔ oss ↔ s3/r2`）间迁移原图/派生图与 `retained_media_assets`，支持 `--dry-run`、`--batch`、`--image`、`--verify-sha256`、`BEGIN IMMEDIATE` 原子切流以及提交后再入队 `storage_cleanup` 的 `--delete-source`。
- **无锁定 Takeout 全量导出 / 导入（`bin/export-archive.php` & `bin/import-archive.php`）**：输出不含任何密码哈希/邮箱/密钥/内部存储路径的 `pagenest-takeout-v1` `manifest.json`（`0600`）与校验原图（`0700`/`0600`）；目标端预校验防穿越与 SHA-256 后幂等还原嵌套相册、标签、分类、收藏、手动排序、智能相册、AI/OCR 与视觉索引并即时同步 FTS5。
- **零依赖 Node.js 22 CLI & 9 工具 MCP Server（`integrations/mcp-cli/`）**：扩展 `pagenest-mcp.mjs` 至 `upload_image`、`search_images`、`get_image`、`update_image`、`delete_image`、`list_albums`、`create_album`、`create_share_link`、`trigger_ai_analyze` 共 9 个全生命周期工具，并同步新增 `get`、`update`、`delete`、`albums create`、`ai analyze` CLI 子命令。

---

## 升级说明（`schema 7 / 8` → `schema 9`）

1. 部署发布包（推荐 `./scripts/deploy.sh --from-release <TAG> --confirm-production`）。
2. 执行只读检查与验证备份：`APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --check` → `--backup-only`。
3. 执行事务升级与索引回填：`APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --execute` → `php current/bin/rebuild-search-index.php` → `php current/bin/backfill-visual-index.php --execute --limit=200`。
4. 按需运行 `bin/rebuild-derivatives.php --execute --limit=50` 转换历史 PNG 派生图，或按需启用 `gallery-img-webhook.timer.example` / `gallery-img-ai.timer.example`。
5. 若需迁移对象存储或整库导出：先用 `bin/storage-migrate.php --dry-run` 或 `bin/export-archive.php --dry-run` 预检再执行 `--execute`。

---

<a id="english"></a>

# English

> **PageNest Gallery v3.0.0 (Phases 1–5) & v3.1–v3.4 (Waves A–D)** build on our zero-dependency **PHP 8.2 + SQLite WAL (`schema 9`) + native ESM** architecture (zero Composer / zero frontend bundlers) while preserving 100% v1/v2 API and ACL compatibility. Across these releases we deliver Recycle Bin & quota governance, FTS5 + pure PHP GD dHash/color visual search, Favorites, dynamic Smart Albums, manual album ordering, a native Canvas image editor, S3 SigV4 presigned delivery & WebP derivatives, resumable cross-profile storage migration, zero-lock-in Takeout export/import, and a zero-dep Node.js 22 CLI & **9-tool full-lifecycle MCP Server**.

---

## Core Foundation (v3.0.0 Phases 1–5)

### 1. `schema 8` Foundation, Recycle Bin, Quotas & Audit Log (Phase 1)
- **Explicit Reversible Migration (`bin/migrate.php`)**: Ordered additive SQL migrations under `schema/008-v3/*.sql` with `--check`, verified `VACUUM INTO` snapshots (`--backup-only`), and transactional `--execute` upgrades.
- **Soft-Delete Recycle Bin (`/trash`)**: Default 30-day retention (`?permanent=1` for explicit purge), strict exclusion across discovery, `/media/:id/:variant`, albums, search, timeline, ZIP exports, and share links, plus restore, empty-trash, and `bin/media-expiry.php` auto-purge.
- **Quotas, Duplicate Governance & Audit Trail**: Atomic per-user and site-default storage quotas, `/settings/storage` & `/manage/storage` analytics, safe same-owner SHA-256 duplicate merge, and filterable `audit_logs` (`/manage/audit`).

### 2. SQLite FTS5 Search Engine, Timeline & Streaming ZIP Export (Phase 2)
- **SQLite FTS5 Trigram Search (`Gallery\SearchIndex`)**: Real-time synchronized `images_fts` across title, description, filename, tags, AI captions, and OCR text (with indexed `LIKE` fallback for 1–2 char queries) plus `camera:`, `mime:`, `panorama:`, and `album:` operators and `bin/rebuild-search-index.php`.
- **Chronological Timeline (`/timeline`)** & **Streaming ZIP Export (`POST /api/export/zip`)**: EXIF `captured_at` grouping (honoring `exif_mode=remove`) and ACL-checked streaming ZIP downloads without full-archive RAM buffering.

### 3. Revocable Share Links, Scoped API Tokens & Async Webhooks (Phase 3)
- **Multi-Link Shares (`/s/:token` & `/shares`)**: Custom labels, optional password lock, expiry, `allow_download`, view counters, instant revoke/restore, and zero-sidebar Showcase delivery (`noindex, nofollow`).
- **Scoped API Tokens (`/api-v1` & `/settings/api`)**: Fine-grained `upload`/`read`/`manage` scopes, optional album pinning, expiry, and usage audit.
- **Async Encrypted Webhooks (`/manage/webhooks` & `bin/webhook-deliver.php`)**: Feishu/Lark, Telegram, Discord, and Custom HMAC-SHA256 payloads with AES-256-GCM secrets, SSRF guards, and 5-attempt exponential backoff.

### 4. Upload Compression / HEIC, Tool Configs, PWA & Companion CLI (Phase 4)
- Pre-upload WebP / server-gated AVIF compression with negative-optimization fallback, Safari native HEIC decode + optional default-OFF server transcoding (`heic_server_transcode => false`), 6 writing tool generators on `/api-v1`, and `manifest.webmanifest` + shell-only `sw.js` with Web Share Target.

### 5. Optional Async AI Vision & Screenshot OCR Pipeline (Phase 5, Off by Default)
- Default-OFF (`'ai_tagging' => false`) OpenAI-compatible Vision & OCR pipeline (`/manage/ai` & `bin/ai-worker.php`) with encrypted API keys, strict SSRF protection (cloud metadata permanently blocked; loopback allowed only via explicit `allow_loopback`), bounded derivative reads, and instant `SearchIndex::syncImage()` FTS5 sync.

---

## Post-v3.0.0 Waves A–D (`schema 9`)

### Wave A (`v3.1.0`) — WebP Derivatives, S3 SigV4, `ETag`/`304`, Share Hardening & Batch Tools
- Writes `.th.webp` (320px, q=82) and `.md.webp` (1280px, q=85) on upload when GD supports WebP, plus `bin/rebuild-derivatives.php` for bounded PNG→WebP conversion.
- Adds AWS **S3/R2/MinIO SigV4** query-string presigning in `ObjectClient::presignedUrl()` and weak `ETag` / `If-None-Match` (`304 Not Modified`) handling in `MediaModule`.
- Enforces `allow_download=0` original blocking on image shares, adds `POST /api/s/:token/zip` for unlocked album shares, upgrades Lightbox (original swap on zoom, pinch-to-zoom, universal filmstrip, Canvas RGB histogram, expanded shortcuts), extends `POST /api/images/bulk`, unifies FTS5 in `GET /api/images?q=`, adds `sort=captured`, and adds owner self-dedupe (`POST /api/account/storage/dedupe`).

### Wave B (`v3.2.0`) — Canvas Image Editor, Video Poster Picker & Folder Albums
- Zero-dep `public/assets/ui/image-editor.js` (crop presets, rotate/flip, mosaic brush, solid redaction box, arrow/highlight box, Undo/Redo) in pre-upload queue & Lightbox "Edit Copy".
- Adds `POST /api/images/:id/video-poster` using bounded `VideoService` frame extraction and recursive folder drag-and-drop / `webkitdirectory` → nested album uploads.

### Wave C (`v3.3.0`, `schema 9`) — Pure PHP GD Visual Index, Favorites, Smart Albums & Manual Order
- Additive `schema/009-v33/*.sql` migration via `Gallery\Schema9` supporting `schema 7/8 → 9`.
- Pure PHP GD 64-bit dHash (4×16-bit LSH buckets) + 5-color palette via `Gallery\VisualIndex` & `bin/backfill-visual-index.php`, `color:` search operator, `GET /api/images/:id/similar`, and owner/admin near-duplicate endpoints.
- Private Favorites (`POST /api/images/:id/favorite`, `favorite:1`), ACL-enforced dynamic Smart Albums (`/smart-albums`), and persisted manual album ordering (`PATCH /api/albums/:id/order`, `default_sort='manual'`).

### Wave D (`v3.4.0`, `schema 9`, Zero DDL) — Storage Migration, Portable Takeout & 9-Tool MCP
- **Resumable Storage Profile Migration CLI (`bin/storage-migrate.php`)**: Never modifies existing storage profiles in place; migrates variants & `retained_media_assets` across distinct profiles (`local ↔ oss ↔ s3/r2`) with `--dry-run`, `--batch`, `--image`, `--verify-sha256`, private ACL verification on remote uploads, atomic per-image `BEGIN IMMEDIATE` updates, and post-commit-only `--delete-source` queueing to `storage_cleanup`.
- **Zero-Lock-In Portable Takeout CLI (`bin/export-archive.php`, `bin/import-archive.php`)**: Exports secret-free `pagenest-takeout-v1` `manifest.json` (`0600`) + SHA-256-verified originals (`0700`/`0600`). Imports idempotently into an existing active target account with containment/symlink/SHA-256 validation, topological nested albums, tags/categories/smart albums, favorites, manual order, AI/OCR, visual index restoration, and immediate `SearchIndex::syncImage()` FTS5 updates.
- **Expanded Zero-Dep Node.js 22 CLI & 9-Tool MCP Server (`integrations/mcp-cli/`)**: Exposes `upload_image`, `search_images`, `get_image`, `update_image`, `delete_image`, `list_albums`, `create_album`, `create_share_link`, and `trigger_ai_analyze`, alongside new CLI subcommands (`get`, `update`, `delete`, `albums create`, `ai analyze`).

---

## Upgrade Guide (`schema 7 / 8` → `schema 9`)

1. Deploy the release (recommended: `./scripts/deploy.sh --from-release <TAG> --confirm-production`).
2. Inspect and create a verified backup: `APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --check` → `--backup-only`.
3. Migrate schema and rebuild indexes: `APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --execute` → `php current/bin/rebuild-search-index.php` → `php current/bin/backfill-visual-index.php --execute --limit=200`.
4. Optionally run `bin/rebuild-derivatives.php --execute --limit=50` for legacy PNG derivatives and enable `gallery-img-webhook.timer.example` / `gallery-img-ai.timer.example`.
5. Always run `--dry-run` before `--execute` when migrating storage profiles (`bin/storage-migrate.php`) or exporting/importing Takeout archives (`bin/export-archive.php` / `bin/import-archive.php`).
