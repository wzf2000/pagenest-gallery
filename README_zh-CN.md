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
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Schema%207-003B57?logo=sqlite&logoColor=white)](schema)
[![Zero Build](https://img.shields.io/badge/依赖-零%20Composer%20%2F%20零前端构建-355848)](README_zh-CN.md)

[English](README.md) · **简体中文** · [接口契约](docs/API-CONTRACT.md) · [集成配置](docs/INTEGRATIONS.md) · [部署指南](docs/DEPLOYMENT.md) · [更新记录](CHANGELOG.md)

</div>

---

## 为什么选择 PageNest Gallery？

- **零构建依赖**：纯 PHP 8.2 后端 + 原生 ESM 前端，无需 Composer 或 Webpack/Vite；部署时通过 `bin/build-assets.php` 生成内容哈希静态资源版本与清单。
- **默认私有与严格 ACL**：`public/` 为唯一 Web 根目录，SQLite 数据库、会话、加密密钥与凭据均隔离在 `public/` 之外；每次媒体访问先校验图片与父相册权限，再签发短时方法绑定签名 URL（默认 60 秒）或由应用受控代理。
- **图片优先的高速体验**：6/5/4/3/1 列方形与自然比例图墙、SQL 索引分页（24 项/页）、保留背景 DOM 与滚动焦点的原位灯箱，以及按卡宽与 DPR 精确匹配的四档 WebP 预览（`320 / 480 / 768 / 1024`）。
- **工程化发布运维**：内置 GitHub Actions 全量 CI 与带 `SHA256SUMS.txt` 的 Release 打包工作流，支持 `releases/<版本>` + `current` 软链原子切流、硬链保留历史静态版本与一键代码回滚。

---

## 核心特性

### 1. 画廊浏览、灯箱与多方式上传
| 能力 | 说明 |
| :--- | :--- |
| **图片优先图墙** | 支持方形/自然比例切换、手机与桌面独立列数记忆、经典 24 项分页与跳页控件，支持图片/相册/用户组合高级搜索。 |
| **原位灯箱与 360° 全景** | 原生 `<dialog>` 灯箱返回不重拉列表、自动恢复滚动位置与焦点；内置交互式 360° 等距柱状全景查看器。 |
| **多入口上传** | 支持拖拽、剪贴板粘贴、断点续传分片上传（`/api/uploads`）、带 SSRF 防护的公网 URL 拉取（`/api/images/from-url`）、可嵌入上传插件（`/upload-plugin`）、经典 `/api/1/upload` 接口与 ShareX 配置导出。 |
| **媒体处理与隐私** | JPEG/PNG/WebP 安全 EXIF 白名单读取与无损剥离、本人范围可选去重、敏感内容模糊/隐藏偏好、定时到期清理，以及受限 `ffmpeg`/`ffprobe` 视频首帧提取。 |

### 2. 账号体系、相册权限与站点治理
| 能力 | 说明 |
| :--- | :--- |
| **私站门禁与仅链接分享** | 支持全屏私站登录门禁与显式 `unlisted` 相册只读分享例外（`PrivateSiteShare`），支持 `landing` / `split` / `gallery` / `upload` 四种首页模式。 |
| **嵌套与受保护相册** | 支持公开、仅链接、私密与密码保护相册、多层子相册、自定义封面、批量整理及实体标签。 |
| **认证与双因素安全** | Argon2id 密码哈希、可选邮箱确认与加密邮件队列（SMTP / Brevo）、GitHub OAuth 登录、TOTP 双因素认证与恢复码、个人 Bearer API 密钥。 |
| **审核与风控策略** | `user` / `manager` / `admin` 角色与人工审核队列、可信代理 CIDR 规则与时间窗限流、可选 Turnstile/hCaptcha/reCAPTCHA v3 校验、安全 Markdown 自定义页面、派生图水印与版本化 Cookie/访问同意屏。 |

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
- **Node.js 20+**（ESM 语法检查与可选 Playwright 浏览器回归测试）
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
```

---

## 原子发布与回滚

生产环境推荐直接拉取 **GitHub Releases** 发布的校验包（含 `SHA256SUMS.txt`），配合 `releases/<版本>` + `current` 软链与 Nginx `$realpath_root` 实现无感切流与瞬时回滚：

```sh
# 1. 同步到服务器隔离 staging 目录跑全量回归
./scripts/sync-staging.sh --full

# 2. 发布已校验的 GitHub Release 版本
./scripts/deploy.sh --from-release v1.0.0 --confirm-production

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
