# PageNest Gallery v3.0.0 — Release Notes

<a href="#english">English</a>

> **PageNest Gallery v3.0.0**（「Balanced Flagship — 零外部构建依赖」）正式发布：在完整保持 **PHP 8.2 + SQLite WAL（`schema 8`）+ 原生 ESM 前端** 零 Composer / 零打包器架构与 v1/v2 契约 100% 兼容的基础上，分五个阶段交付了完整的个人/团队图库生命周期治理、毫秒级全文检索、多链协作分享、创作者上传与 MCP 生态集成，以及默认关闭的可选异步 AI 识图与截图 OCR 管线。

---

## 核心亮点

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
- **零依赖 Node.js 22 CLI & STDIO MCP Server（`integrations/mcp-cli/`）**：无需 `npm install`，原生提供 `upload_image`、`search_images`、`list_albums`、`create_share_link` 能力，可直接接入 Claude Desktop / Cursor / Antigravity 等 MCP 客户端。

### 5. 可选异步 AI 识图 & 截图 OCR 管线（Phase 5，默认关闭）
- **隐私与默认关闭原则**：`config/features.php` 中 `'ai_tagging' => false` 默认关闭；关闭时相关管理/触发接口返回 `403`，`bin/ai-worker.php` 直接返回 `enabled: false` 不发起任何外部请求。
- **OpenAI 兼容多模态识图与 OCR（`/manage/ai` & `bin/ai-worker.php`）**：支持 OpenAI、Gemini 兼容端点、硅基流动及本机 Ollama / vLLM；API Key 经 `Gallery\Secrets` 加密存储且永不回传；默认拦截内网/回环并**永久**阻断 `169.254.169.254` 云元数据地址（仅管理员显式开启 `allow_loopback` 时放行 `127.0.0.1` / `::1` / `localhost`）。
- **实时融入全站检索与 Lightbox**：Worker 读取受控大小预览图，安全清洗写入 `ai_caption`、`ocr_text` 与去重标签（上限 10 个），立即调用 `SearchIndex::syncImage()` 同步 `images_fts`，让截图里的中英文文字立即可通过 `⌘K` 与 `/search/images` 搜索；Lightbox Split Inspector 支持一键触发 `#viewer-ai-analyze` 并优雅展示 AI 描述与可复制 OCR 原文。

---

## 升级说明（`v2.0.0` / `schema 7` → `v3.0.0` / `schema 8`）

1. 部署 `v3.0.0` 发布包（推荐 `./scripts/deploy.sh --from-release v3.0.0 --confirm-production`）。
2. 执行只读检查与验证备份：`APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --check` → `--backup-only`。
3. 执行事务升级与全文索引重建：`APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --execute` → `php current/bin/rebuild-search-index.php`。
4. 按需启用 `deploy/systemd/gallery-img-webhook.timer.example` 与（仅在开启 `ai_tagging` 时）`gallery-img-ai.timer.example`。

---

<a id="english"></a>

# English

> **PageNest Gallery v3.0.0** ("Balanced Flagship — Zero External Build Dependencies") is now available. While preserving 100% compatibility with v1/v2 APIs, private S3/OSS storage fingerprints, and our standalone **PHP 8.2 + SQLite WAL (`schema 8`) + native ESM** architecture (zero Composer / zero frontend bundlers), v3.0.0 ships five cohesive phases covering lifecycle governance, FTS5 search, revocable multi-link sharing, creator workflows & MCP integration, and an opt-in async AI Vision & OCR pipeline.

---

## Highlights

### 1. `schema 8` Foundation, Recycle Bin, Quotas & Audit Log (Phase 1)
- **Explicit Reversible Migration (`bin/migrate.php`)**: Ordered additive SQL migrations under `schema/008-v3/*.sql` via `Gallery\Schema8` with `--check`, verified `VACUUM INTO` snapshots (`--backup-only`), and transactional `--execute` upgrades.
- **Soft-Delete Recycle Bin (`/trash`)**: Standard and bulk deletions move items to the Recycle Bin (30-day default retention, `?permanent=1` for explicit purge). Trashed items are immediately hidden from public discovery, `/media/:id/:variant`, albums, FTS5 search, timeline, ZIP exports, and share links, with restore, empty-trash, and `bin/media-expiry.php` auto-purge.
- **Quotas, Duplicate Governance & Audit Trail**: Atomic per-user and site-default storage quotas, personal `/settings/storage` & admin `/manage/storage` analytics, safe same-owner SHA-256 duplicate merge (`POST /api/manage/storage/dedupe`), and filterable `audit_logs` (`/manage/audit`).

### 2. SQLite FTS5 Search Engine, Timeline & Streaming ZIP Export (Phase 2)
- **SQLite FTS5 Trigram Search (`Gallery\SearchIndex`)**: Real-time synchronized `images_fts` across title, description, filename, tags, AI captions, and OCR text (with indexed `LIKE` fallback for 1–2 character queries) plus `camera:`, `mime:`, `panorama:`, and `album:` operators and `bin/rebuild-search-index.php`.
- **Chronological Timeline (`/timeline`)**: Extracts EXIF `DateTimeOriginal` into `captured_at` (honoring `exif_mode=remove`), groups media by `YYYY-MM`, and filters by image, video, or panorama.
- **ACL-Checked Streaming ZIP Export (`POST /api/export/zip`)**: Streams album or bulk-selected archives without full-ZIP RAM buffering while validating ACLs and file/byte ceilings on every entry.

### 3. Revocable Share Links, Scoped API Tokens & Async Webhooks (Phase 3)
- **Revocable Multi-Link Shares (`/s/:token` & `/shares`)**: Create multiple independent share links per image or album with custom labels, optional password lock, expiry, `allow_download` toggle, view counters, instant revoke/restore, and distraction-free zero-sidebar Showcase delivery (`noindex, nofollow`).
- **Scoped API Tokens (`/api-v1` & `/settings/api`)**: Fine-grained `upload`, `read`, and `manage` scopes, optional target album pinning, expiry dates, and `last_used_at` / `last_used_ip` audit visibility while keeping legacy keys compatible.
- **Async Encrypted Webhooks (`/manage/webhooks` & `bin/webhook-deliver.php`)**: Supports **Feishu/Lark**, **Telegram**, **Discord**, and **Custom HMAC-SHA256** signed payloads with AES-256-GCM at-rest encryption, strict SSRF checks, and 5-attempt exponential backoff.

### 4. Upload Compression / HEIC, Tool Configs, PWA & Node 22 CLI / MCP (Phase 4)
- **Client-Side Compression & HEIC**: Pre-upload WebP / server-gated AVIF conversion with max edge & quality controls, automatic GIF/SVG/video passthrough, negative-optimization fallback, Safari native HEIC decode, and optional default-OFF server HEIC transcoding (`heic_server_transcode => false`).
- **Writing Tool Generators (`/api-v1`)**: Instant copy/download templates for **PicGo / PicList**, **Typora**, **Obsidian**, **uPic**, **Raycast**, and **ShareX** synchronized with your active origin and Scoped Token.
- **PWA & Web Share Target**: Serves `public/manifest.webmanifest` and a shell-only `public/sw.js` (never caches `/api/*` or `/media/*`) with mobile share sheet handoff into `/upload?shared=1`.
- **Zero-Dependency Node.js 22 CLI & MCP Server (`integrations/mcp-cli/`)**: Pure Node.js 22 CLI (`pagenest-cli.mjs`) and STDIO JSON-RPC 2.0 MCP Server (`pagenest-mcp.mjs`) exposing `upload_image`, `search_images`, `list_albums`, and `create_share_link` with zero npm packages.

### 5. Optional Async AI Vision & Screenshot OCR Pipeline (Phase 5, Off by Default)
- **Default-OFF Privacy Boundary**: `config/features.php` sets `'ai_tagging' => false` by default; all AI endpoints return `403` and `bin/ai-worker.php` exits cleanly as a no-op (`enabled: false`) when disabled.
- **OpenAI-Compatible Vision & OCR (`/manage/ai` & `bin/ai-worker.php`)**: Works with OpenAI, Gemini-compatible endpoints, SiliconFlow, and local Ollama/vLLM; API keys are encrypted via `Gallery\Secrets` and never exposed; SSRF checks permanently block `169.254.169.254`, link-local, and RFC1918 addresses while allowing `127.0.0.1`/`::1`/`localhost` only when explicitly enabled via `allow_loopback`.
- **Instant FTS5 OCR Search & Lightbox UI**: Processes bounded preview derivatives (`<= 4 MiB`), sanitizes `ai_caption`, `ocr_text`, and up to 10 normalized tags, calls `SearchIndex::syncImage()` immediately so screenshot text is searchable via `⌘K` and `/search/images`, and adds `#viewer-ai-analyze` + AI/OCR cards to the Lightbox Split Inspector.

---

## Upgrade Guide (`v2.0.0` / `schema 7` → `v3.0.0` / `schema 8`)

1. Deploy `v3.0.0` (recommended: `./scripts/deploy.sh --from-release v3.0.0 --confirm-production`).
2. Inspect and create a verified backup: `APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --check` → `--backup-only`.
3. Migrate schema and populate FTS5 search: `APP_VAR_DIR=<RUNTIME_DIR> php current/bin/migrate.php --execute` → `php current/bin/rebuild-search-index.php`.
4. Optionally enable `deploy/systemd/gallery-img-webhook.timer.example` and (only when `ai_tagging` is enabled) `gallery-img-ai.timer.example`.
