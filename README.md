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
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20Schema%2012-003B57?logo=sqlite&logoColor=white)](schema)
[![Zero Build](https://img.shields.io/badge/Dependencies-Zero%20Composer%20%2F%20Bundler-355848)](README.md)

**English** · [简体中文](README_zh-CN.md) · [API Contract](docs/API-CONTRACT.md) · [Integrations](docs/INTEGRATIONS.md) · [Deployment](docs/DEPLOYMENT.md) · [Changelog](CHANGELOG.md)

</div>

---

## Why PageNest Gallery?

- **Zero Composer, Zero Frontend Bundler**: Pure PHP 8.2 backend, modular native ES modules frontend (`public/assets/styles/*` & `public/assets/ui/*`), deterministic content-hashed static asset releases (`bin/build-assets.php`), and a zero-dependency Node.js 22 companion CLI + 9-tool MCP Server (`integrations/mcp-cli/`).
- **Editorial UX v2/v3 Workbench (Waves A–M)**: Warm Paper & Forest Pine Light / Slate-Pine Dark themes with 5 curated **accent presets** or WCAG-guarded custom hex (`/manage/display`), adaptive dual-mode shell, zero-CLS Justified Image Wall with **dominant-color LQIP & animated GIF hover-play**, Chronological Timeline (`/timeline`), **Ambient Slideshow**, **Curtain-Split Image Compare**, **Frameless Blog Embed Widgets** (`/embed/*`), **Privacy-First Opt-In Offline SVG Footprints Map** (`/map`), **EXIF Scrubber**, **Photography Gear Stats** (`/settings/stats`), **Public Atom 1.0 RSS Feeds** (`/feed.xml`, `/user/:username/feed.xml`), **6-Format Batch Link & Metadata Exporter**, **Owner Culling & Triage (`rating`/`pick`/`reject`)**, **Creator Portfolio Showcase** (`/user/:username`, focal point, licensing), **System Diagnostics** (`/manage/diagnostics`, dead-letter retry, hot SQLite backups), **Audit Streaming Export**, **Tag Merge & Orphan Pruning**, **Zero-Byte Upload Preflight & `pagenest sync` CLI**, **Registration Governance & Invite Codes** (`/manage/invites`), **Zero-Dep Passkeys / WebAuthn**, **Optional Generic OIDC SSO**, **Client Proofing** (`/s/:token`), **Burn-After-Read Share Caps**, **Write-Only Drop Links** (`/drop/:token`), **Zero-Tracker 30-Day Share Sparklines**, **Active Devices & Sessions** (`/settings/sessions`), **Non-Destructive Per-Share Watermarks** (`corner`/`tiled`), `⌘K` Command Palette backed by SQLite FTS5 trigram + pure PHP GD color/dHash visual search, Favorites, Dynamic Smart Albums, Manual Album Drag-Drop Ordering, Canvas Image Editor, Video Poster Picker, and dual-pane Lightbox with `340px` Split Inspector.
- **Private-by-Default Security**: `public/` is the sole web document root; SQLite databases (`schema 12`), sessions (stored strictly as HMAC-SHA256 hashes in `user_sessions`), invite codes (SHA-256 `code_hash` only), Passkey public keys (strict bounded RFC 8949 CBOR + ES256/RS256 `openssl_verify()`), encryption keys, and credentials live outside `public/`. GPS parsing (`users.store_location`) and owner culling (`rating`/`cull_flag`) remain strictly private; `frame-ancestors *` is isolated strictly to `200 OK` `/embed/*` responses; public Atom feeds auto-hide on private sites and strictly exclude private/unlisted/sensitive/locked-album/deleted items; `/drop/:token` portals are write-only with zero album read access; watermarked share previews never mutate stored originals or redirect to S3/OSS presigned URLs. Every media read, ZIP export, FTS5/Smart Album search, and revocable share token enforces image and ancestor album ACLs before issuing short-lived method-bound signed URLs (`60s` default, S3 SigV4 & OSS V4) or proxying with conditional `ETag`/`304`.
- **Zero-Lock-In Production Ops**: Atomic `releases/<version>` + `current` symlink deployments, hardlinked historical static asset retention, verified `schema 7/8/9/10/11 → schema 12` backups (`bin/migrate.php`), zero-downtime hot SQLite backups (`bin/backup.php`), resumable cross-profile storage migration (`bin/storage-migrate.php`), portable Takeout archive export/import (`bin/export-archive.php` / `bin/import-archive.php`), incremental folder sync CLI (`pagenest sync`), async encrypted Webhooks, optional default-OFF OIDC SSO & AI Vision/OCR (`oidc_login => false`, `ai_tagging => false`), and 18 portable Playwright E2E suites.

---

## Feature Highlights

### 1. Gallery, Visual Search, Creator Tools & Viewer
| Capability | Description |
| :--- | :--- |
| **Justified Wall, Timeline, FTS5 & Visual Search** | Zero-CLS DP-balanced Justified Grid and `1:1` Square Grid toggle, **Chronological Timeline** (`/timeline`), **SQLite FTS5 Trigram Search** (`camera:` / `mime:` / `panorama:` / `album:` / `color:` / `favorite:` operators), **pure PHP GD 64-bit dHash & 5-color palette** (`/api/images/:id/similar`, near-duplicate review), **1-Click Hover Copy**, and **`⌘K` Command Palette**. |
| **Pro Dual-Pane Lightbox, 360° & AI/OCR** | Always-dark `<dialog>` stage with original-res zoom swap, pinch-to-zoom, universal filmstrip, live Canvas RGB histogram + color swatches, collapsible `340px` **Split Inspector**, AI Caption & OCR card, custom video poster frame picker (`POST /api/images/:id/video-poster`), and 360° panorama viewer. |
| **Canvas Editor, Folder Albums & PWA** | Native zero-dep Canvas Image Editor (`image-editor.js`: crop presets, rotate/flip, mosaic/redaction/annotations, Undo/Redo) in pre-upload queue & Lightbox "Edit Copy", WebP derivatives (`.th.webp`/`.md.webp`), client-side WebP/AVIF compression, HEIC handling, **recursive folder upload → nested albums**, **PWA + Web Share Target**, and `/api/1/upload`. |
| **Writing Tool Generators, CLI & 9-Tool MCP** | Ready-to-copy/download uploader configs on `/api-v1` for **PicGo / PicList**, **Typora**, **Obsidian**, **uPic**, **Raycast**, and **ShareX**, plus a **zero-dependency Node.js 22 CLI & 9-tool STDIO MCP Server** (`integrations/mcp-cli/`). |
| **Favorites, Smart Albums & Manual Order** | Private Favorites (`POST /api/images/:id/favorite`, `favorite:1`), ACL-enforced **Smart Albums** (`/smart-albums`), and persisted **Manual Album Ordering** (`PATCH /api/albums/:id/order`, `albums.default_sort='manual'`). |
| **Slideshow, Compare, Embeds & Accent Themes** | Full-screen **Ambient Slideshow** (`p`, Ken Burns, shuffle), dual-image **Curtain-Split & Side-by-Side Compare** (`#compare-dialog`), isolated **Frameless Blog Embeds** (`GET /embed/album/:id`, `GET /embed/s/:token` with `<iframe>` generator), and curated **Accent Theme Customizer** (`/manage/display`, `GET /api/theme.css`). |
| **Privacy GPS Map, EXIF Scrubber & Gear Stats** | Default-OFF opt-in TIFF GPS parsing (`users.store_location=0`), owner-only **Offline SVG World Footprints Map** (`/map`, zero external tile requests), lossless **EXIF/GPS Scrubber** (`POST /api/images/:id/strip-exif` & bulk action), and **Photography Gear Analytics** (`/settings/stats` inline SVG charts). |
| **Public Atom Feeds & Batch Link Exporter** | Privacy-isolated **Atom 1.0 RSS Feeds** (`GET /feed.xml`, `GET /user/:username/feed.xml`, `rss_feeds => true`, `ETag`/`304`, `<link rel="alternate">`) and **6-Format Batch Link Exporter** (`#bulk-links-dialog`: Direct URL, Markdown, HTML, BBCode, JSON, RFC 4180 CSV across 4 variants with `.txt`/`.json`/`.csv` download). |

### 2. Accounts, Governance, Sharing & Access Control
| Capability | Description |
| :--- | :--- |
| **Recycle Bin & Streaming ZIP Export** | Soft-delete **Recycle Bin** (`/trash`, default 30-day retention, instant restore, permanent purge, `bin/media-expiry.php` auto-cleanup), owner & admin **streaming ZIP export** (`POST /api/export/zip`, `POST /api/s/:token/zip`), and extended bulk edits (`POST /api/images/bulk`). |
| **Revocable Multi-Link Shares, Proofing & Watermarks** | Independent share tokens (`/s/:token`) with labels, password lock, expiry, `allow_download=0` original blocking, **Client Proofing** (`allow_proofing`, hearts/1–5★/retouch notes, Review Drawer, save-to-album, picked ZIP), **Non-Destructive GD Watermarks** (`corner` / `tiled`, bounded `cache/wm/`, `ETag`/`304`), **Zero-Tracker 30-Day Sparklines**, and album ZIP download. |
| **Write-Only Drop Links (`/drop/:token`)** | Revocable guest upload portals (`drop_links => true`) bound to one album with zero read access to existing media, optional password/expiry, file/byte caps, owner quota enforcement, and default moderation queueing. |
| **Active Devices & Sessions (`/settings/sessions`)** | HMAC-hashed `user_sessions` tracking (5-min throttled `last_seen_at`, pure PHP OS/Browser parser), **Current** badge, single-session revoke, **Sign out all other devices**, **Revoke all API keys**, and auto-purge in `bin/media-expiry.php`. |
| **Ops Diagnostics, Tag Hygiene & Upload Preflight** | Admin **System Diagnostics** (`/manage/diagnostics`, runtime/codecs/DB/WAL/queues, read-only `PRAGMA quick_check`), transactional **Tag Merge & Orphan Pruning**, and **Zero-Byte Upload Preflight** (`POST /api/uploads/preflight`) with up to 256 MiB resumable chunks. |
| **Quotas, Dedupe & Audit Log** | Per-user & site-default storage quotas, personal `/settings/storage` & admin `/manage/storage` analytics, owner self-dedupe (`POST /api/account/storage/dedupe`) & admin merge, near-duplicate discovery, and tamper-resistant `audit_logs` (`/manage/audit`). |
| **Identity, Passkeys, Governance, OIDC & 2FA** | Local accounts with Argon2id, `open`/`invite_only`/`closed` registration governance & SHA-256 **Invite Codes** (`/manage/invites`), zero-dep **Passkeys / WebAuthn** (ES256/RS256), GitHub OAuth, optional default-OFF **Generic OIDC SSO** (`oidc_login => false`, PKCE S256), TOTP 2FA with recovery codes, and **Scoped API Tokens** (`upload` / `read` / `manage`, pinned album, expiry, last-used audit). |
| **Webhooks, Optional AI/OCR & Policy** | Async encrypted **Webhooks** (`/manage/webhooks` + `bin/webhook-deliver.php`) for Feishu/Lark, Telegram, Discord, and Custom HMAC-SHA256; **default-OFF** OpenAI-compatible Vision & OCR (`bin/ai-worker.php`); moderation queue, CIDR/rate-limit rules, CAPTCHA, Markdown pages, watermarks, and consent controls. |

### 3. Private Object Storage, Migration & Takeout Portability
| Capability | Description |
| :--- | :--- |
| **Local, S3/R2/MinIO & Aliyun OSS** | Pinned storage profiles with location fingerprints, persistent deletion/cleanup queues, and direct proxy-free cloud transport. |
| **ACL-Gated SigV4/OSS V4 Redirects & `ETag`** | Buckets stay strictly private; `/media/:id/:variant` validates ACL before signing short-lived `GET`/`HEAD` redirects (both **S3 SigV4** and **OSS V4**) or proxying with conditional `ETag` / `304 Not Modified`. |
| **Resumable Migration & Zero-Lock-In Takeout** | `bin/storage-migrate.php` safely migrates objects across distinct profiles (`local ↔ oss ↔ s3/r2`) with SHA-256 verification and post-commit `storage_cleanup` queueing; `bin/export-archive.php` / `bin/import-archive.php` deliver portable JSON manifest + verified original media archives (`pagenest-takeout-v1`). |

---

## Requirements

- **PHP 8.2+** with extensions: `pdo_sqlite`, `gd`, `fileinfo`, `mbstring`, `curl`, `openssl`
- **Python 3.10+** (CLI maintenance helpers & integration test suite)
- **Node.js 22+** (ESM syntax checks, zero-dependency companion CLI/MCP server, and optional Playwright browser tests)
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

# 18 portable Playwright E2E suites (v2 baseline + v3 Phases 1–5 + Waves A–M)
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

## Deployment & Atomic Releases

Production deployments use immutable release tarballs from **GitHub Releases** (verified via `SHA256SUMS.txt`) and atomic `releases/<version>` + `current` symlink switching with Nginx `$realpath_root` and zero-symlink hardlinked static asset retention.

```sh
# 1. Verify on isolated remote staging
./scripts/sync-staging.sh --full

# 2. Deploy a verified GitHub Release tag
./scripts/deploy.sh --from-release v3.0.0 --confirm-production

# 3. Instant atomic rollback (code/assets only; never overwrites SQLite data)
./scripts/deploy.sh --rollback --confirm-production
```

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and sanitized server templates under [`deploy/`](deploy) for full Nginx, PHP-FPM, and systemd setup instructions.

---

## Project Layout

```text
.
├── bin/                # Dev server, asset builder, schema 12 migrator, hot backup, storage-migrate, takeout, AI/webhook CLIs
├── config/             # Feature flags, site defaults, and *.example templates
├── deploy/             # Sanitized Nginx, PHP-FPM, systemd, and deploy.env templates
├── docs/               # API contract, integrations, deployment, v3 architecture & release notes
├── integrations/       # Zero-dependency Node.js 22 CLI & 9-tool STDIO MCP Server (mcp-cli/)
├── public/             # Sole webroot (index.php, shell.html, manifest.webmanifest, sw.js, ESM)
├── schema/             # Explicit SQLite schema definitions (schema 7 base + 008-v3/ .. 012-v42/)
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
