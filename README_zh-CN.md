<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img alt="PageNest Gallery" src="docs/assets/hero-light.svg" width="840" />
</picture>

### 轻量自托管 PHP 8.2 图床与媒体画廊

基于 **PHP 8.2**、**SQLite WAL** 与 **原生 ES Modules** 从零编写的自托管图床与媒体画廊——零 Composer/前端打包依赖，专注图片优先的浏览体验、逐请求 ACL 权限校验、私有 OSS/S3 签名分发与原子化发布运维。

[![CI](https://github.com/wzf2000/pagenest-gallery/actions/workflows/ci.yml/badge.svg)](https://github.com/wzf2000/pagenest-gallery/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/wzf2000/pagenest-gallery?color=355848)](https://github.com/wzf2000/pagenest-gallery/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-355848.svg)](LICENSE)
[![PHP 8.2+](https://img.shields.io/badge/PHP-8.2%2B-777BB4?logo=php&logoColor=white)](src/bootstrap.php)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Schema%2012-003B57?logo=sqlite&logoColor=white)](schema)
[![Zero Build](https://img.shields.io/badge/依赖-零%20Composer%20%2F%20零前端构建-355848)](README_zh-CN.md)

[English](README.md) · **简体中文** · [接口契约](docs/API-CONTRACT.md) · [集成配置](docs/INTEGRATIONS.md) · [部署指南](docs/DEPLOYMENT.md) · [更新记录](CHANGELOG.md)

</div>

---

## 为什么选择 PageNest Gallery？

- **零构建依赖**：纯 PHP 8.2 后端 + 模块化原生 ESM 前端（`public/assets/styles/*` 与 `public/assets/ui/*`）+ 零第三方依赖 Node.js 22 伴侣 CLI 与 **9 工具 MCP Server**（`integrations/mcp-cli/`），部署时通过 `bin/build-assets.php` 生成内容哈希静态资源版本与清单。
- **编辑级 v3.x 工作台（Waves A–M）**：暖纸松林浅色 / 岩板松深色主题切换与 **5 套精选品牌主色 + 自定义 hex WCAG 对比度守护**（`/manage/display`）、自适应双模式骨架、零 CLS 等高拼图流（**主色 LQIP 占位与动图 GIF 悬停播放**）、时间轴（`/timeline`）、**沉浸式幻灯片放映**、**双图拉帘对比**、**隔离博客嵌入小部件**（`/embed/*`）、**默认关闭的离线矢量足迹地图**（`/map`）、**EXIF 清除器**、**摄影器材统计**（`/settings/stats`）、**公开 Atom 1.0 RSS 订阅源**（`/feed.xml`、`/user/:username/feed.xml`）、**批量链接与元数据 CSV/JSON 导出器**、**所有者筛片评分（`rating`/`pick`/`reject`）**、**创作者作品集主页（`/user/:username`、封面焦点、许可协议）**、**系统诊断面板**（`/manage/diagnostics`、死信队列重试、在线热备）、**审计流式导出**、**标签合并与孤儿清理**、**零字节上传预检与 `pagenest sync` 增量同步 CLI**、**注册准入治理与邀请码（`/manage/invites`）**、**零依赖 Passkeys / WebAuthn**、**可选通用 OIDC 单点登录**、**客户在线选片（`/s/:token`）**、**阅后即焚与下载上限分享**、**只写收集链接（`/drop/:token`）**、**无追踪 30 天分享趋势图**、**活跃设备与会话管理（`/settings/sessions`）**、**非破坏性动态分享水印（角标/斜向平铺）**、基于 **SQLite FTS5 + 纯 PHP GD 色彩/dHash 视觉索引** 的 `⌘K` 全局检索、收藏夹、动态智能相册、相册手动拖拽排序、原生 Canvas 图像编辑器、视频封面帧提取，以及双栏 `340px` Split Inspector 灯箱。
- **默认私有与严格 ACL**：`public/` 为唯一 Web 根目录，SQLite 数据库（`schema 12`）、会话（`user_sessions` 仅存 HMAC-SHA256 哈希）、邀请码（仅存 SHA-256 哈希）、Passkey 公钥（严格有界 RFC 8949 CBOR + ES256/RS256 `openssl_verify()`）、加密密钥与凭据均隔离在 `public/` 之外；GPS 解析（`users.store_location`）与所有者筛片评分（`rating`/`cull_flag`）严格仅对本人可见；`frame-ancestors *` 仅限 `200 OK` `/embed/*` 响应；公开 Atom 订阅源在私密站点自动隐藏并严格过滤私密/仅链接/敏感/密码相册/已删除内容；`/drop/:token` 严格只写且零相册读取；带水印预览图绝不修改原图或跳转 S3/OSS 预签名 URL。每次媒体访问、ZIP 流式打包、FTS5/智能相册检索与可撤销独立分享链均先校验图片与父相册权限，再签发短时签名 URL（默认 60 秒，支持 **S3 SigV4 与 OSS V4**）或附带 `ETag`/`304` 受控代理。
- **无锁定运维与迁移体系**：内置 `bin/migrate.php`（支持 `schema 7/8/9/10/11 → 12` 可验证备份迁移）、`bin/backup.php`（在线热备 + SHA-256 + 保留清理）、`bin/storage-migrate.php`（可断点续传跨存储配置迁移）、`bin/export-archive.php` & `bin/import-archive.php`（Takeout 全量无锁定导出/导入）、`pagenest sync` 增量同步 CLI、异步加密 Webhook、可选默认关闭通用 OIDC 与 AI 识图/OCR（`oidc_login => false`、`ai_tagging => false`），支持原子切流、一键回滚与 18 组可移植 Playwright 浏览器回归套件。

---

## 核心特性

### 1. 画廊浏览、视觉检索、创作工具与开发者集成
| 能力 | 说明 |
| :--- | :--- |
| **拼图流、时间轴、FTS5 与视觉检索** | 动态规划等高拼图流与 `1:1` 方形网格切换、时间轴（`/timeline`）、**SQLite FTS5 Trigram 全文检索**（支持 `color:` / `favorite:` / `camera:` / `mime:` / `panorama:` / `album:` 操作符）、**纯 PHP GD 64 位 dHash 与 5 色主色盘**（`/api/images/:id/similar` 相似图与近似重复发现）、1-Click Hover Copy 与 `⌘K` 命令面板。 |
| **专业双栏灯箱、360° 与 AI/OCR** | 恒暗原生 `<dialog>` 舞台、放大自动切原图、双指缩放、全局胶片条、实时 Canvas RGB 直方图与主色板、可折叠 `340px` Split Inspector、AI 描述/OCR 卡片、**自定义视频封面帧**（`POST /api/images/:id/video-poster`）及 360° 全景查看器。 |
| **Canvas 编辑器、文件夹相册与 PWA** | 零依赖原生 Canvas 图像编辑器（裁剪比例、旋转/翻转、马赛克打码、遮挡框/箭头高亮、撤销/重做，支持上传前与灯箱「编辑副本」）、WebP 派生图（`.th.webp`/`.md.webp`）、客户端压缩、HEIC 支持、**递归文件夹拖拽 → 自动创建嵌套相册**、**PWA + Web Share Target** 与 `/api/1/upload`。 |
| **写作工具配置、CLI 与 9 工具 MCP** | `/api-v1` 一键生成 **PicGo / PicList、Typora、Obsidian、uPic、Raycast、ShareX** 配置；提供 **零第三方依赖 Node.js 22 CLI 与 9 工具 STDIO MCP Server**（`integrations/mcp-cli/`）。 |
| **收藏、智能相册与手动排序** | 私人收藏夹（`POST /api/images/:id/favorite`、`favorite:1`）、动态鉴权 **智能相册**（`/smart-albums`）与持久化 **相册手动拖拽排序**（`PATCH /api/albums/:id/order`、`default_sort='manual'`）。 |
| **幻灯片、拉帘对比、嵌入与主题** | 全屏 **幻灯片放映**（`p` 键、慢推与随机播放）、双图 **拉帘/并排对比**（`#compare-dialog`）、安全隔离 **博客嵌入小部件**（`/embed/album/:id`、`/embed/s/:token` 与 `<iframe>` 生成器）以及 **品牌主色定制**（`/manage/display`、`GET /api/theme.css`）。 |
| **私密足迹地图、EXIF 清除与器材统计** | 默认关闭的按需 TIFF GPS 解析（`users.store_location=0`）、零外部瓦片 **离线 SVG 足迹地图**（`/map`）、无损 **EXIF/GPS 清除器**（`POST /api/images/:id/strip-exif` 与批量操作）以及 **摄影器材统计**（`/settings/stats` 内联 SVG 图表）。 |
| **公开 Atom 订阅与批量链接导出器** | 隐私隔离 **Atom 1.0 RSS 订阅源**（`GET /feed.xml`、`GET /user/:username/feed.xml`、`rss_feeds => true`、`ETag`/`304`、自动发现 `<link>`）与 **6 格式批量链接导出弹窗**（`#bulk-links-dialog`：URL、Markdown、HTML、BBCode、JSON、RFC 4180 CSV，支持 4 种变体与文件下载）。 |

### 2. 生命周期治理、外链分享与站点管理
| 能力 | 说明 |
| :--- | :--- |
| **回收站与流式 ZIP 导出** | 软删除 **回收站**（`/trash`，默认保留 30 天，支持还原、彻底清理与 `bin/media-expiry.php` 自动过期 purge）、逐项鉴权 **流式 ZIP 导出**（`POST /api/export/zip` 与访客 `POST /api/s/:token/zip`）及批量标签/分类/敏感/AI 操作。 |
| **可撤销多链分享、选片与动态水印** | 独立分享链接（`/s/:token`）：标签、密码、有效期、`allow_download=0` 原图拦截、**客户在线选片**（红心/1–5 星/备注、审核抽屉、归档新相册、选片 ZIP）、**非破坏性 GD 水印**（角标/斜向平铺、`cache/wm/`、`ETag`/`304`）、**无追踪 30 天趋势图**及相册 ZIP 下载。 |
| **只写收集链接（`/drop/:token`）** | 可撤销访客投递入口（`drop_links => true`），绑定单一相册、零相册读取权限、支持密码/有效期/文件数与总字节上限、配额校验及默认入审核队列。 |
| **活跃设备与会话管理（`/settings/sessions`）** | `user_sessions` 仅存 HMAC-SHA256 哈希（5 分钟节流 `last_seen_at`、纯 PHP OS/浏览器解析），支持当前设备徽章、单设备下线、**退出其他所有设备**、**吊销全部 API Keys** 与 `bin/media-expiry.php` 自动清理。 |
| **系统诊断、标签清理与上传预检** | 管理员 **系统诊断面板**（`/manage/diagnostics`，运行环境/编解码/DB/WAL/队列、`PRAGMA quick_check`）、事务化 **标签合并与孤儿清理**，以及 **零字节上传预检**（`POST /api/uploads/preflight`）与最大 256 MiB 分片续传。 |
| **存储配额、去重与审计日志** | 单用户与全站默认配额、`/settings/storage` 与 `/manage/storage` 分析、本人自助去重（`POST /api/account/storage/dedupe`）与管理员合并、近似重复检测及 `audit_logs` 审计日志（`/manage/audit`）。 |
| **认证、Passkeys、邀请治理、OIDC 与 2FA** | Argon2id、`open`/`invite_only`/`closed` 注册治理与 SHA-256 **邀请码**（`/manage/invites`）、纯 PHP 零依赖 **Passkeys / WebAuthn**（ES256/RS256）、GitHub OAuth、默认关闭的 **通用 OIDC SSO**（`oidc_login => false`，PKCE S256）、TOTP 2FA 与恢复码、细粒度 API 令牌。 |
| **异步 Webhook、可选 AI/OCR 与风控** | `/manage/webhooks` + `bin/webhook-deliver.php`（飞书、Telegram、Discord、HMAC-SHA256）；**默认关闭** AI 识图/OCR（`bin/ai-worker.php`）；审核队列、CIDR/限流、人机验证、自定义页面、水印与同意屏。 |

### 3. 私有对象存储、断点迁移与 Takeout 便携性
| 能力 | 说明 |
| :--- | :--- |
| **本地、S3/R2/MinIO 与阿里云 OSS** | 绑定位置指纹的存储 profile、持久化删除重试队列，对象存储直连禁用代理。 |
| **ACL 鉴权签名跳转与 `ETag`** | Bucket 始终私有；`/media/:id/:variant` 鉴权后签发短时 `GET`/`HEAD` 跳转（同时支持 **S3 SigV4** 与 **OSS V4**）或附带 `ETag`/`304 Not Modified` 受控代理。 |
| **可断点迁移与无锁定 Takeout** | `bin/storage-migrate.php` 支持在任意两个独立存储 profile 间断点续传迁移（SHA-256 校验、提交后再入队 `storage_cleanup`）；`bin/export-archive.php` 与 `bin/import-archive.php` 支持无锁定 JSON 清单 + 校验原图导出与幂等导入（`pagenest-takeout-v1`）。 |

---

## 运行环境

- **PHP 8.2+**，需启用扩展：`pdo_sqlite`、`gd`、`fileinfo`、`mbstring`、`curl`、`openssl`
- **Python 3.10+**（运维辅助 CLI 与集成测试套件）
- **Node.js 22+**（ESM 语法检查、零依赖伴侣 CLI/MCP Server 与可选 Playwright 浏览器回归测试）
- **可选**：`/usr/bin/ffmpeg` 与 `/usr/bin/ffprobe`（用于视频上传与首帧提取）

---

## 快速开始

```sh
git clone https://github.com/wzf2000/pagenest-gallery.git
cd pagenest-gallery
./bin/serve
```

开发服务默认监听 `http://127.0.0.1:18762`，首次运行会在 `./var/`（已忽略）初始化 SQLite 数据库与运行目录。

### 自定义站点配置

复制 `config/local.example.php` 为 `config/local.php`（已入 `.gitignore`）即可定制站点名称、首页模式与背景图，无需修改跟踪文件；也可通过环境变量覆盖：

```sh
APP_VAR_DIR=/tmp/gallery-sandbox \
APP_PORT=18764 \
APP_SITE_PRIVATE=0 \
APP_HOME_MODE=split \
APP_SITE_NAME="我的图床" \
./bin/serve
```

将已有账号提升为管理员：

```sh
APP_VAR_DIR="$PWD/var" php bin/admin.php promote <username>
```

---

## 测试与 CI

```sh
# 快速核心套件（PHP/Python/JS 语法检查 + 核心单测与集成测试 + 静态资源构建校验）
./scripts/run-ci-tests.sh

# 完整无头回归套件（与 GitHub Actions CI 完全一致）
./scripts/run-ci-tests.sh --full

# 18 组可移植 Playwright 端到端套件（v2 基线 + v3 Phases 1–5 + Waves A–M）
node tests/ux-v2-browser.mjs
node tests/ux-v35-browser.mjs
node tests/ux-v36-browser.mjs
node tests/ux-v37-browser.mjs
node tests/ux-v38-browser.mjs
node tests/ux-v39-browser.mjs
node tests/ux-v40-browser.mjs
node tests/ux-v41-browser.mjs
node tests/ux-v42-browser.mjs
node tests/ux-v43-browser.mjs
```

---

## 原子发布与回滚

生产环境推荐直接拉取 **GitHub Releases** 发布的校验包（含 `SHA256SUMS.txt`），配合 `releases/<版本>` + `current` 软链与 Nginx `$realpath_root` 实现无感切流与瞬时回滚：

```sh
# 1. 同步到服务器隔离 staging 目录跑全量回归
./scripts/sync-staging.sh --full

# 2. 发布已校验的 GitHub Release 版本
./scripts/deploy.sh --from-release v3.0.0 --confirm-production

# 3. 一键回滚至上一个代码版本（不覆盖生产 SQLite 数据库）
./scripts/deploy.sh --rollback --confirm-production
```

完整服务端配置（Nginx、PHP-FPM、systemd 单元模板）请参阅 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 与 [`deploy/`](deploy)。

---

## 相关文档

- [设计系统规范（DESIGN.md）](DESIGN.md) · [UX v2 分期优化路线图](docs/UX-V2-ROADMAP.md)
- [接口与实现契约](docs/API-CONTRACT.md)
- [存储、OAuth、邮件与策略集成](docs/INTEGRATIONS.md)
- [部署与原子发布指南](docs/DEPLOYMENT.md)
- [站点资源协作 v1 契约](docs/SITE-ASSETS-CONTRACT.md)（[运维说明](docs/SITE-ASSETS-OPERATIONS.md) · [性能说明](docs/SITE-ASSETS-PERFORMANCE.md)）
- [安全反馈政策](SECURITY.md) · [更新记录](CHANGELOG.md)

## 开源许可

本项目基于 [MIT License](LICENSE) 开源发布。
