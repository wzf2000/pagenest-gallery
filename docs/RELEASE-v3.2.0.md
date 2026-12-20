# PageNest Gallery v3.2.0（`schema 12`）— Release Notes

<a href="#english">English</a>

> **PageNest Gallery v3.2.0** 汇总交付了 Post-v3.1.0 **Wave K（零闪烁主色 LQIP、动图悬停播放、运维韧性与增量同步 CLI）**、**Wave L（统一 `schema 12` 迁移、所有者筛片评分、创作者作品集与批量重命名）** 与 **Wave M（注册准入治理与邀请码、纯 PHP 零依赖 Passkeys / WebAuthn、通用 OIDC 单点登录、阅后即焚分享与安全 Webhook）** 三大波次，全程保持 **纯 PHP 8.2 + `openssl` + SQLite WAL（`schema 12`）+ 原生 ESM 前端** 零外部构建依赖，并与既有 v1/v2/v3.0/v3.1 契约 100% 向后兼容。

---

## 核心亮点

### 1. Wave K — 零闪烁 LQIP、动图悬停播放、运维韧性与增量同步 CLI
- **主色 LQIP 占位与动图悬停播放**：图墙卡片在图片解码前即时渲染经 `#rrggbb` 严格校验的主色/双色渐变占位（零额外请求，消除空白闪烁）；动态 GIF 默认呈现首帧静态图并带 `GIF` 角标，支持悬停/点击播放（尊重 `prefers-reduced-motion`）。
- **镜头检索与一键器材筛选**：`SearchQuery` 新增参数化 `lens:` 操作符（仅在 `exif_mode='preserve'` 时匹配 `exif_json.lens_model`），灯箱 Inspector 中的相机型号、镜头与焦距可一键跳转检索。
- **运维闭环能力**：新增死信队列重试（`POST /api/manage/webhooks/deliveries/:id/retry` 与 `POST /api/manage/diagnostics/retry-queue`）、流式审计日志导出（`GET /api/manage/audit/export?format=csv|json`，上限 10,000 行并防 CSV 公式注入）、零停机在线热备 CLI `bin/backup.php` 与诊断面板热备下载（`POST /api/manage/diagnostics/backup`）。
- **零依赖增量同步 CLI（`pagenest sync`）**：基于 SHA-256 与 50 条一批的 `POST /api/uploads/preflight` 零字节去重，支持 `--recursive` 自动建子相册、`--watch` 防抖监听与 `.pagenest-sync.json` 状态持久化。

### 2. Wave L — 统一 `schema 12`、所有者筛片、创作者作品集与批量工具
- **统一 `schema 12` 迁移（`schema/012-v42/001-culling-portfolio-governance.sql`、`src/Schema12.php`）**：事务化升级 `schema 7/8/9/10/11 → 12`，一次性新增 `images.{rating,cull_flag,license}`、`albums.{is_featured,cover_focal_x,cover_focal_y}`、`users.{portfolio_layout,social_links_json}`、`share_links.{max_views,max_downloads,download_count}`、`invite_codes` 与 `user_passkeys`。
- **Lightroom 风格所有者筛片**：严格私密的 `rating`（0–5）与 `cull_flag`（`none|pick|reject`），永不暴露于公开接口、RSS、嵌入页或分享链接；灯箱支持 `1`–`5`、`y`（选定）、`x`（剔除）、`u`（取消标记）快捷键，配合 `rating:`/`flag:` 智能相册筛选与一键移入回收站。
- **创作者作品集主页（`/user/:username`）与许可协议**：精选相册置顶展示、最多 5 条经校验的 HTTPS 社交链接、`justified | grid | editorial` 布局、相册封面焦点（`object-position`）与可选许可协议（同步输出至 Atom `<rights>`）。
- **批量模式重命名与元数据导出**：支持 `{n}`、`{n:03}`、`{date}`、`{title}`、`{camera}` 批量重命名并即时同步 FTS5，并在批量导出弹窗中新增元数据 CSV/JSON 导出标签页。

### 3. Wave M — 注册准入治理、Passkeys、通用 OIDC 与阅后即焚分享
- **注册准入策略与邀请码系统（`/manage/invites`，`invite_codes => true`）**：
  - `site_settings` 新增 `auth.registration_mode`（`open` / `invite_only` / `closed`，默认 `open` 100% 向后兼容），同步暴露于 `/api/site` 与 `/api/auth/providers`，可在 `/manage/settings` 切换（写审计日志）。
  - 管理员仅通过浏览器会话签发高熵 27 位邀请码（`PN-XXXX-XXXX-XXXX-XXXX-XXXX`），数据库仅保存 **SHA-256 `code_hash`** 与前 8 位 `code_prefix`，明文仅在签发时一次性展示并支持一键复制注册链接（`/signup?invite=...`）。
  - `AuthModule::register()` 在 `BEGIN IMMEDIATE` 事务内原子核销邀请码并自动应用 `default_quota_bytes` 至 `users.quota_bytes`（严防并发超用），触发 `invite.redeemed` Webhook；`OAuthModule` 自动建号分支同步拦截 `closed`/`invite_only`，而**已绑定既有用户仍可正常登录**。
- **纯 PHP 8.2 零依赖 Passkeys / WebAuthn（`src/WebAuthn.php`、`src/Modules/PasskeyModule.php`，`passkeys => true`）**：
  - 内置严格有界 RFC 8949 最小 CBOR 解码器（≤ 64 KiB、嵌套深度 ≤ 8、元素 ≤ 64）与纯 PHP ASN.1 DER COSE → PEM 编码器，原生支持 **ES256（P-256, `-7`）** 与 **RS256（RSA SHA-256, `-257`）**，通过内置 `openssl_verify()` 完成加密验签。
  - 严格校核 `clientDataJSON`（type / 单次 challenge / 精确 origin / 拒绝 crossOrigin）、`rpIdHash`、UP/AT 标志位与克隆密钥 `signCount` 回退拦截；每账号最多绑定 10 个命名通行密钥，覆盖 `/settings/security` 管理卡片与 `/login` 免密码一键登录（写入 `user_sessions`、记录 `AuditLog`、触发 `auth.passkey_added` Webhook）。
- **通用 OIDC 单点登录（默认关闭 `oidc_login => false`）**：通过 `config/local.php` 的 `oidc` 块或 `APP_OIDC_*` 环境变量配置，复用 `oauth_accounts`（`provider='oidc'`）并采用 PKCE S256；生产环境强制要求 `https://`。
- **阅后即焚与下载上限分享（`share_links.{max_views,max_downloads,download_count}`）**：支持在创建/编辑分享时设置 `max_views`（`1` = 阅后即焚）与 `max_downloads`（`0..100000`）；浏览计数仅在 `GET /api/s/:token`（`page=1`）原子扣减，确保首次打开预览图片正常加载，刷新或二次打开立即返回 `410`；原图下载与 ZIP 打包原子扣减下载次数，达到上限时触发 `share.limit_reached` Webhook。
- **安全 Webhook 事件扩展**：`Webhooks::EVENTS` 与 `/manage/webhooks` 同步新增 `auth.passkey_added`、`invite.redeemed`、`share.limit_reached` 与 `share.proofing_updated`。

---

## 升级说明（`schema 7–11` → `schema 12`）

```sh
# 1. 只读检查当前 schema 版本与数据库完整性
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. 通过 VACUUM INTO 生成经校验的时间戳备份
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. 在 BEGIN IMMEDIATE 事务中升级至 schema 12 并校验 integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. 可选：按需回填 FTS5 与视觉索引（若自更早版本升级）
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --execute --limit=200
```

> 升级提示：`schema 12` 仅新增列与新表（`invite_codes`、`user_passkeys`），不改写任何既有媒体文件或用户凭据；`auth.registration_mode` 默认为 `open`，`oidc_login` 默认关闭。生产启用 Passkeys 时请确保站点使用 HTTPS 且 `APP_BASE_URL` 与浏览器访问源完全一致。

---

## 验证清单

- 新增 PHP 单元测试：`tests/webauthn.php`（真实 P-256 / RSA-2048 密钥对验证 CBOR 边界、COSE → PEM、注册/断言验签、篡改/Origin/rpId/克隆回退拦截）。
- 新增集成测试：`tests/schema12-migration.py`、`tests/v41-ux-ops-sync.py`、`tests/v42-culling-portfolio.py`、`tests/v43-governance-passkeys.py`（均已注册进 `scripts/run-ci-tests.sh`）。
- 新增 Playwright 浏览器 E2E 测试：`tests/ux-v41-browser.mjs`、`tests/ux-v42-browser.mjs`、`tests/ux-v43-browser.mjs`（含 Chromium CDP 虚拟 WebAuthn 认证器全链路注册与免密码登录，覆盖浅色/深色模式与 1440 / 390 视口）。

---

<a id="english"></a>

# PageNest Gallery v3.2.0 (`schema 12`) — Release Notes (English)

> **PageNest Gallery v3.2.0** consolidates Post-v3.1.0 **Wave K** (zero-flash dominant-color LQIP, animated GIF hover-play, ops resilience & incremental sync CLI), **Wave L** (unified `schema 12`, owner culling, creator portfolio showcase & batch rename), and **Wave M** (registration governance & invite codes, pure PHP 8.2 zero-dep Passkeys/WebAuthn, generic OIDC SSO, burn-after-read shares & security webhooks) — keeping **100% zero external build dependencies** (pure PHP 8.2 + `openssl` + SQLite WAL `schema 12` + native ESM) and full backwards compatibility with v1/v2/v3.0/v3.1 contracts.

## Highlights

### 1. Wave K — Zero-Flash LQIP, Animated Poster Play, Ops Resilience & Incremental Sync CLI
- **Zero-Flash Dominant-Color Placeholders & Animated GIF Toggle**: Gallery cards render strict `#rrggbb`-validated solid/2-stop gradient placeholders while images decode, and animated GIFs display static first-frame posters with hover/tap playback toggles (`prefers-reduced-motion` aware).
- **`lens:` Search Operator & Clickable EXIF Filters**: Parameterized `lens:` matching against `exif_json.lens_model` (respecting `exif_mode='preserve'`), plus clickable Camera/Lens/Focal Length search triggers in Lightbox Inspector.
- **Admin Ops Resilience**: Dead-letter retry endpoints (`POST /api/manage/webhooks/deliveries/:id/retry`, `POST /api/manage/diagnostics/retry-queue`), streaming audit export (`GET /api/manage/audit/export?format=csv|json`, bounded at 10,000 rows with CSV formula neutralization), and zero-downtime hot SQLite backups (`bin/backup.php` + `POST /api/manage/diagnostics/backup`).
- **Incremental Sync CLI (`pagenest sync`)**: SHA-256 hashing with 50-hash batched `POST /api/uploads/preflight` deduplication, `--recursive` sub-album mirroring, debounced `--watch` mode, and `.pagenest-sync.json` state tracking.

### 2. Wave L — Unified `schema 12`, Owner Culling, Portfolio Showcase & Batch Tools
- **Unified `schema 12` Migration (`schema/012-v42/001-culling-portfolio-governance.sql`, `src/Schema12.php`)**: Transactional `schema 7/8/9/10/11 → 12` upgrade adding `images.{rating,cull_flag,license}`, `albums.{is_featured,cover_focal_x,cover_focal_y}`, `users.{portfolio_layout,social_links_json}`, `share_links.{max_views,max_downloads,download_count}`, `invite_codes`, and `user_passkeys`.
- **Owner Culling & Smart Album Synergy**: Strictly private `rating` (`0–5`) and `cull_flag` (`none|pick|reject`), Lightbox triage shortcuts (`1`–`5`, `y`, `x`, `u`), `rating:`/`flag:` operators, and 1-click "Move Rejected to Trash".
- **Creator Portfolio Showcase (`/user/:username`) & Licensing**: Featured albums hero, up to 5 validated HTTPS `social_links`, `justified | grid | editorial` layouts, cover focal points, and allowlisted `license` values emitted in Atom `<rights>`.
- **Batch Pattern Rename & Metadata Export**: `action: 'rename'` (`{n}`, `{n:03}`, `{date}`, `{title}`, `{camera}`) with immediate FTS5 sync plus Metadata CSV/JSON export tab in `#bulk-links-dialog`.

### 3. Wave M — Access Governance, Passkeys (WebAuthn), Generic OIDC & Burn-After-Read Shares
- **Registration Governance & Invite Codes (`/manage/invites`, `invite_codes => true`)**:
  - `auth.registration_mode` (`open` | `invite_only` | `closed`, default `'open'`) exposed in `/api/site` and `/api/auth/providers`, editable via `/manage/settings`.
  - Admin browser-only `/api/manage/invites` issues 27-char codes (`PN-XXXX-XXXX-XXXX-XXXX-XXXX`), storing only SHA-256 `code_hash` and `code_prefix`, returning plaintext once with copyable `/signup?invite=...` link.
  - Atomic `BEGIN IMMEDIATE` redemption in `AuthModule::register()` applies `default_quota_bytes` to `users.quota_bytes` and fires `invite.redeemed`. `OAuthModule` auto-registration enforces `closed`/`invite_only` while already-linked OAuth users continue signing in cleanly.
- **Pure PHP 8.2 Zero-Dep Passkeys / WebAuthn (`src/WebAuthn.php`, `src/Modules/PasskeyModule.php`, `passkeys => true`)**:
  - Strictly bounded RFC 8949 minimal CBOR decoder (<= 64 KiB, depth <= 8, elements <= 64) and pure PHP ASN.1 DER COSE → PEM converter for **ES256 (`-7`)** and **RS256 (`-257`)**, verified via built-in `openssl_verify()`.
  - Validates `clientDataJSON` (type, single-use challenge, exact origin, `crossOrigin` rejected), `rpIdHash`, UP/AT flags, and clone `signCount` rollback protection. Up to 10 named credentials per user on `/settings/security` plus passwordless sign-in on `/login` (`user_sessions` tracked, `AuditLog` recorded, `auth.passkey_added` webhook emitted).
- **Generic OIDC SSO (`oidc_login => false` by default)**: Configured via `config/local.php` (`oidc` block) or `APP_OIDC_*` env vars, reusing `oauth_accounts` (`provider='oidc'`) with PKCE S256 and HTTPS enforcement in production.
- **Burn-After-Read & Download Caps (`share_links.{max_views,max_downloads,download_count}`)**: Atomic `max_views` (`1` = burn-after-read) and `max_downloads` caps (`0..100000`). View caps consume strictly on `GET /api/s/:token` (`page=1`) so first-open previews stay intact while subsequent opens return `410`; downloads and album ZIPs enforce `max_downloads` atomically and emit `share.limit_reached`.
- **Security Webhook Events**: Added `auth.passkey_added`, `invite.redeemed`, `share.limit_reached`, and `share.proofing_updated` to `/manage/webhooks` and `Webhooks::EVENTS`.

## Upgrade Guide (`schema 7–11` → `schema 12`)

```sh
# 1. Read-only check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --check

# 2. Verified VACUUM INTO backup
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --backup-only

# 3. Transactional migration to schema 12 + integrity_check
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/migrate.php --execute

# 4. Optional index backfill when upgrading from earlier schemas
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/rebuild-search-index.php
APP_VAR_DIR=/srv/pagenest-gallery/private/runtime php current/bin/backfill-visual-index.php --execute --limit=200
```

> Upgrade note: `schema 12` is strictly additive (`invite_codes`, `user_passkeys`, and new columns) and does not rewrite existing media bytes or credentials. `auth.registration_mode` defaults to `open` and `oidc_login` defaults to `false`. For Passkeys in production, ensure HTTPS and an exact `APP_BASE_URL` origin match.

## Verification

- Added PHP unit test `tests/webauthn.php` (live P-256 / RSA-2048 keys verifying CBOR bounds, COSE → PEM, registration/assertion, tamper/origin/rpId/clone rejection).
- Added integration suites registered in `scripts/run-ci-tests.sh`: `tests/schema12-migration.py`, `tests/v41-ux-ops-sync.py`, `tests/v42-culling-portfolio.py`, and `tests/v43-governance-passkeys.py`.
- Added Playwright E2E suites: `tests/ux-v41-browser.mjs`, `tests/ux-v42-browser.mjs`, and `tests/ux-v43-browser.mjs` (CDP virtual WebAuthn authenticator covering light/dark themes and 1440 / 390 viewports).
