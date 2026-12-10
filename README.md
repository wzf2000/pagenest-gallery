<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img alt="PageNest Gallery" src="docs/assets/hero-light.svg" width="840" />
</picture>

### Lightweight Self-Hosted PHP 8.2 Image & Media Gallery

A standalone, zero-dependency image hosting and media gallery built with **PHP 8.2**, **SQLite WAL**, and **native ES modules** — crafted for fast photo-first browsing, strict per-request ACLs, private S3/OSS signed delivery, and atomic release deployments.

[![CI](https://github.com/wzf2000/pagenest-gallery/actions/workflows/ci.yml/badge.svg)](https://github.com/wzf2000/pagenest-gallery/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/wzf2000/pagenest-gallery?color=355848)](https://github.com/wzf2000/pagenest-gallery/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-355848.svg)](LICENSE)
[![PHP 8.2+](https://img.shields.io/badge/PHP-8.2%2B-777BB4?logo=php&logoColor=white)](src/bootstrap.php)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Schema%207-003B57?logo=sqlite&logoColor=white)](schema)
[![Zero Build](https://img.shields.io/badge/Dependencies-Zero%20Composer%20%2F%20Bundler-355848)](README.md)

**English** · [简体中文](README_zh-CN.md) · [API Contract](docs/API-CONTRACT.md) · [Integrations](docs/INTEGRATIONS.md) · [Deployment](docs/DEPLOYMENT.md) · [Changelog](CHANGELOG.md)

</div>

---

## Why PageNest Gallery?

- **Zero Composer, Zero Frontend Bundler**: Pure PHP 8.2 backend and modular native ES modules frontend (`public/assets/styles/*` & `public/assets/ui/*`) with deterministic content-hashed static asset releases (`bin/build-assets.php`).
- **Editorial UX v2 Workbench**: Warm Paper & Forest Pine Light / Slate-Pine Dark themes with zero-flash switching, adaptive dual-mode shell (collapsible `200px` workspace sidebar + automatic zero-sidebar Showcase mode), zero-CLS Justified Image Wall, 1-click hover copy, `⌘K` Command Palette, dual-pane Lightbox with `340px` Split Inspector, global drag/paste uploads, and grouped 2-column Settings & Admin.
- **Private-by-Default Security**: `public/` is the sole web document root; SQLite databases, sessions, encryption keys, and credentials live outside `public/`. Every media read checks image and ancestor album ACLs before issuing short-lived method-bound signed URLs (`60s` default) or proxying.
- **Production-Ready Ops**: Atomic `releases/<version>` + `current` symlink deployments, hardlinked historical static asset retention, verified GitHub Release tarballs, isolated staging regression scripts, and a portable Playwright E2E suite (`tests/ux-v2-browser.mjs`).

---

## Feature Highlights

### 1. Gallery, Viewer & Upload Experience
| Capability | Description |
| :--- | :--- |
| **Justified & Square Image Wall** | Zero-CLS DP-balanced Justified Grid and `1:1` Square Grid toggle, **1-Click Hover Copy** (`Markdown` / `URL` / `HTML` / `BBCode`), remembered preferences, 24-item pagination, and **`⌘K` / `Ctrl+K` Command Palette** for live search & quick actions. |
| **Dual-Pane Lightbox & 360° Viewer** | Always-dark `<dialog>` stage with zoom/pan, keyboard shortcuts (`←`/`→`/`Esc`/`c`/`i`/`+`/`-`/`0`), mobile swipe, collapsible `340px` **Split Inspector** (bottom sheet on mobile), **0** extra list fetches on close, Top-Layer toasts, and interactive 360° panorama viewer. |
| **Zero-Friction Uploads** | Full-viewport drag-and-drop overlay, global `Cmd/Ctrl+V` clipboard paste (input-safe), remembered album/visibility/EXIF defaults, completion **Batch Copy Bar**, resumable chunked uploads (`/api/uploads`), SSRF-guarded remote URL fetch, embeddable widget (`/upload-plugin`), and `/api/1/upload` + ShareX export. |
| **Media Intelligence** | Safe EXIF allowlist reading & lossless privacy stripping (JPEG/PNG/WebP), opt-in owner deduplication, sensitive content blur/hide preferences, upload expiration, and video poster frame extraction via bounded `ffmpeg`/`ffprobe`. |

### 2. Accounts, Albums & Access Control
| Capability | Description |
| :--- | :--- |
| **Editorial Gate & Showcase Albums** | Redesigned `380px` editorial Auth Gate (honoring optional `auth_background`), explicit read-only exceptions for `unlisted` shared albums (`PrivateSiteShare`) in distraction-free zero-sidebar Showcase mode, plus customizable home modes. |
| **Nested & Protected Albums** | Public, unlisted, private, and password-protected albums with nested sub-albums, custom covers with bounded fallback framing, batch selection actions, and entity tags. |
| **Identity & 2FA** | Local accounts with Argon2id password upgrades, optional email confirmation & encrypted mail outbox (SMTP / Brevo), GitHub OAuth, TOTP 2FA with recovery codes, and personal Bearer API keys. |
| **2-Column Settings & Moderation** | Grouped 2-column Account Settings & Site Administration with sticky dirty-save/revert bar, moderation queue with keyboard shortcuts (`j`/`k`/`x`/`a`/`r`), CIDR/rate-limit rules, optional Turnstile/hCaptcha/reCAPTCHA v3, Markdown pages, watermarks, and consent controls. |

### 3. Private Object Storage & Delivery
| Capability | Description |
| :--- | :--- |
| **Local, S3-Compatible & Aliyun OSS** | Pinned storage profiles with location fingerprints, persistent deletion/cleanup queues, and direct proxy-free cloud transport. |
| **ACL-Gated Signed Redirects** | Object buckets stay strictly private; every `/media/:id/:variant` request enforces ACL before signing a short-lived `GET`/`HEAD` redirect (`inline` preview or `attachment` download) with optional custom media CDN origins (`APP_MEDIA_ORIGINS`). |
| **Responsive WebP Previews** | Selects exact `320 / 480 / 768 / 1024` WebP Q85 preview tiers based on rendered card width and DPR while keeping original bytes and downloads untouched. |

---

## Requirements

- **PHP 8.2+** with extensions: `pdo_sqlite`, `gd`, `fileinfo`, `mbstring`, `curl`, `openssl`
- **Python 3.10+** (CLI maintenance helpers & integration test suite)
- **Node.js 20+** (ESM syntax checks & optional Playwright browser tests)
- **Optional**: `/usr/bin/ffmpeg` and `/usr/bin/ffprobe` for video uploads and poster extraction

---

## Quick Start

```sh
git clone https://github.com/wzf2000/pagenest-gallery.git
cd pagenest-gallery
./bin/serve
```

The development server listens on `http://127.0.0.1:18762` and creates ephemeral runtime state under `./var/` (gitignored).

### Local Customization

Copy `config/local.example.php` to `config/local.php` (gitignored) to customize site branding without editing tracked files, or override via environment variables:

```sh
APP_VAR_DIR=/tmp/gallery-sandbox \
APP_PORT=18764 \
APP_SITE_PRIVATE=0 \
APP_HOME_MODE=split \
APP_SITE_NAME="My Gallery" \
./bin/serve
```

To promote an account to administrator:

```sh
APP_VAR_DIR="$PWD/var" php bin/admin.php promote <username>
```

---

## Testing & CI

Run the deterministic local CI suite (PHP/Python/JS syntax checks, PHP unit tests, Python integration tests, and static asset manifest build smoke check):

```sh
# Fast core suite
./scripts/run-ci-tests.sh

# Extended headless regression suite (same command run by GitHub Actions CI)
./scripts/run-ci-tests.sh --full

# Portable Playwright E2E suite across all 5 UX v2 surfaces (1440 / 1024 / 390, Light & Dark)
node tests/ux-v2-browser.mjs
```

---

## Deployment & Atomic Releases

Production deployments use immutable release tarballs from **GitHub Releases** (verified via `SHA256SUMS.txt`) and atomic `releases/<version>` + `current` symlink switching with Nginx `$realpath_root` and zero-symlink hardlinked static asset retention.

```sh
# 1. Verify on isolated remote staging
./scripts/sync-staging.sh --full

# 2. Deploy a verified GitHub Release tag
./scripts/deploy.sh --from-release v2.0.0 --confirm-production

# 3. Instant atomic rollback (code/assets only; never overwrites SQLite data)
./scripts/deploy.sh --rollback --confirm-production
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and sanitized server templates under [`deploy/`](deploy) for full Nginx, PHP-FPM, and systemd setup instructions.

---

## Project Layout

```text
.
├── bin/                # Dev server, asset manifest builder, admin & cleanup CLIs
├── config/             # Feature flags, site defaults, and *.example templates
├── deploy/             # Sanitized Nginx, PHP-FPM, systemd, and deploy.env templates
├── docs/               # API contract, integrations, deployment, and site-assets v1 spec
├── public/             # Sole webroot (index.php, shell.html, native ESM assets)
├── schema/             # Explicit SQLite schema definitions (schema 7)
├── scripts/            # CI runner, remote staging sync, and atomic deploy/rollback
├── src/                # PHP 8.2 application modules, storage drivers, ACL & delivery
└── tests/              # PHP unit tests, Python HTTP integration suites, browser specs
```

---

## Documentation

- [Design System](DESIGN.md) · [UX v2 Roadmap](docs/UX-V2-ROADMAP.md)
- [API & Implementation Contract](docs/API-CONTRACT.md)
- [Storage, OAuth, Mail & Policy Integrations](docs/INTEGRATIONS.md)
- [Deployment & Atomic Release Guide](docs/DEPLOYMENT.md)
- [Site Assets v1 Contract](docs/SITE-ASSETS-CONTRACT.md) ([Operations](docs/SITE-ASSETS-OPERATIONS.md), [Performance](docs/SITE-ASSETS-PERFORMANCE.md))
- [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

Released under the [MIT License](LICENSE).
