# Changelog

All notable changes to **PageNest Gallery** are documented in this file.

## [v1.0.0] - 2026-12-09

### Highlights
- **Initial Open-Source Release**: Standalone PHP 8.2 + SQLite (`schema 7`, WAL) + native ESM image & media gallery with zero Composer or frontend bundler dependencies.
- **Gallery, Lightbox & Media**: Photo-first responsive grid (6/5/4/3/1 columns), 24-item SQL-indexed pagination, in-place `<dialog>` lightbox, 360° panorama viewer, EXIF allowlist reading & lossless stripping, sensitive content controls, upload expiration, deduplication, and bounded `ffmpeg`/`ffprobe` video support.
- **Upload & Integration Surface**: Drag-and-drop/paste uploads, resumable chunked uploads (`/api/uploads`), SSRF-guarded remote URL uploads, embeddable upload widget (`/upload-plugin`), classic `/api/1/upload` + ShareX export, GitHub OAuth, TOTP 2FA, and SMTP/Brevo encrypted mail queue.
- **Private Object Storage & Delivery**: Local, S3-compatible, and Aliyun OSS drivers with per-request ACL verification, short-lived method-bound signed redirects, custom media origins (`APP_MEDIA_ORIGINS`), and 4-tier responsive WebP previews (`320 / 480 / 768 / 1024`).
- **Governance & Moderation**: Role-based moderation queue, nested/password-protected albums, private-site link-sharing exceptions (`PrivateSiteShare`), CIDR allow/deny & rate limiting, optional Turnstile/hCaptcha/reCAPTCHA v3 verification, Markdown pages, watermarks, and versioned consent controls.
- **CI, Releases & Atomic Deployment**: Added GitHub Actions CI & tag-driven Release workflows (`pagenest-gallery-<tag>.tar.gz` + `SHA256SUMS.txt`), deterministic static asset builder (`bin/build-assets.php`), optional gitignored `config/local.php` site overrides, sanitized `deploy/*.example` templates, and atomic `releases/` + `current` deployment/rollback scripts.
