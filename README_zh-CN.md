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
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Schema%208-003B57?logo=sqlite&logoColor=white)](schema)
[![Zero Build](https://img.shields.io/badge/依赖-零%20Composer%20%2F%20零前端构建-355848)](README_zh-CN.md)

[English](README.md) · **简体中文** · [接口契约](docs/API-CONTRACT.md) · [集成配置](docs/INTEGRATIONS.md) · [部署指南](docs/DEPLOYMENT.md) · [更新记录](CHANGELOG.md)

</div>

---

## 为什么选择 PageNest Gallery？

- **零构建依赖**：纯 PHP 8.2 后端 + 模块化原生 ESM 前端（`public/assets/styles/*` 与 `public/assets/ui/*`）+ 零第三方依赖 Node.js 22 伴侣 CLI 与 MCP Server（`integrations/mcp-cli/`），部署时通过 `bin/build-assets.php` 生成内容哈希静态资源版本与清单。
- **编辑级 v3.0.0 工作台**：暖纸松林浅色 / 岩板松深色无闪烁主题切换、自适应双模式骨架（可折叠 `200px` 工作台侧栏 + 访客零侧栏 Showcase 展陈）、零 CLS 等高拼图流、**按拍摄时间分组的时间轴（`/timeline`）**、基于 **SQLite FTS5** 的 `⌘K` 全局毫秒级检索、卡片一键悬浮复制、双栏 `340px` Split Inspector 灯箱、支持客户端预压缩的全局拖拽/粘贴上传，以及双栏设置与管理后台。
- **默认私有与严格 ACL**：`public/` 为唯一 Web 根目录，SQLite 数据库（`schema 8`）、会话、加密密钥与凭据均隔离在 `public/` 之外；每次媒体访问、ZIP 流式打包、FTS5 搜索与可撤销独立分享链均先校验图片与父相册权限，再签发短时方法绑定签名 URL（默认 60 秒）或由应用受控代理。
- **工程化发布运维与安全扩展**：内置全量 CI 与 Playwright 端到端套件、`bin/migrate.php` 可验证备份与原子迁移、异步加密 Webhook、可选默认关闭的 AI 识图/截图 OCR 管线（`ai_tagging => false`），支持 `releases/<版本>` + `current` 原子切流与一键回滚。

---

## 核心特性

### 1. 画廊浏览、检索、上传与开发者集成
| 能力 | 说明 |
| :--- | :--- |
| **拼图流、时间轴与 FTS5 全文检索** | 动态规划等高拼图流与 `1:1` 方形网格一键切换、**时间轴视图（`/timeline`）**（自动提取 EXIF `captured_at` 按月分组）、**SQLite FTS5 Trigram 检索**（自动兼容 1–2 字 CJK/ASCII `LIKE` 回退，支持 `camera:` / `mime:` / `panorama:` / `album:` 操作符）、**1-Click Hover Copy** 与 **`⌘K` 命令面板**。 |
| **双栏灯箱、360° 与 AI/OCR 卡片** | 恒暗媒体舞台原生 `<dialog>` 灯箱，支持缩放平移、快捷键、移动端滑动、可折叠 `340px` **Split Inspector**、AI 描述与截图 OCR 展示/触发卡片，以及 360° 全景查看器。 |
| **客户端压缩、HEIC 与 PWA** | 支持上传前 WebP / 服务端能力门控 AVIF 压缩与边长/画质控制（自动回退负优化、跳过动图/SVG/视频）、HEIC 原生/受控服务端转码、断点分片续传、SSRF 防护 URL 拉取、**PWA（`manifest.webmanifest` + 仅缓存静态壳的 `sw.js` + Web Share Target）** 与 `/api/1/upload`。 |
| **写作工具配置生成、CLI 与 MCP** | `/api-v1` 一键生成 **PicGo / PicList、Typora、Obsidian、uPic、Raycast、ShareX** 配置模板；提供 **零第三方依赖 Node.js 22 CLI 与 STDIO MCP Server**（`integrations/mcp-cli/`）。 |
| **媒体隐私与可选异步 AI/OCR** | EXIF 白名单读取与无损剥离、本人去重、敏感内容控制、受限 `ffmpeg`/`ffprobe` 视频首帧提取，以及 **默认关闭**（`ai_tagging => false`）的 OpenAI 兼容视觉识别 & 截图 OCR Worker（`bin/ai-worker.php`），结果实时写入 FTS5 可搜。 |

### 2. 生命周期治理、外链分享与站点管理
| 能力 | 说明 |
| :--- | :--- |
| **回收站与流式 ZIP 导出** | 软删除 **回收站**（`/trash`，默认保留 30 天，支持单图/批量还原、彻底清理与 `bin/media-expiry.php` 自动过期 purge）及逐项鉴权的 **流式 ZIP 打包下载**（`POST /api/export/zip`）。 |
| **可撤销多链分享（`/s/:token`）** | 单图与相册支持多条独立分享链接：自定义标签、独立密码、到期时间、`allow_download` 下载控制、浏览计数、随时撤销/恢复，以及零侧栏访客展陈视图。 |
| **存储配额、重复治理与审计日志** | 单用户与全站默认存储配额、个人 `/settings/storage` 与全站 `/manage/storage` 存储分析、同账号 SHA-256 安全合并去重（保留关联引用），以及防篡改 `audit_logs` 审计日志（`/manage/audit`）。 |
| **认证、Scoped API Token 与 2FA** | Argon2id、加密邮件队列、GitHub OAuth、TOTP 2FA 与恢复码、支持细粒度权限范围（`upload` / `read` / `manage`）、相册限定与有效期的 **Scoped API Tokens**。 |
| **异步 Webhook 与风控管理** | `/manage/webhooks` 支持 **飞书、Telegram、Discord 与标准 HMAC-SHA256** 签名推送（AES-256-GCM 加密存储 + SSRF 防护 + `bin/webhook-deliver.php` 退避重试）；审核快捷键、CIDR/限流、人机验证、自定义页面、水印与同意屏。 |

### 3. 私有对象存储与分发
| 能力 | 说明 |
| :--- | :--- |
| **本地、S3 兼容与阿里云 OSS** | 绑定位置指纹的存储 profile、持久化删除重试队列，对象存储直连禁用代理。 |
| **ACL 鉴权签名跳转** | Bucket 始终保持私有；`/media/:id/:variant` 经权限校验后签发短时 `GET`/`HEAD` 跳转链接（支持 `inline` 预览与 `attachment` 安全文件名下载），支持 `APP_MEDIA_ORIGINS` 绑定自定义读取域名。 |
| **响应式 WebP 预览** | 列表按实际渲染宽度与 DPR 自动请求 `320 / 480 / 768 / 1024` WebP Q85 预览图，原图字节与下载 SHA-256 始终保持不变。 |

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

# 可移植 Playwright 端到端套件（v2 基线 + v3 Phase 1–5 回归）
node tests/ux-v2-browser.mjs
node tests/ux-v3-phase5-browser.mjs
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
