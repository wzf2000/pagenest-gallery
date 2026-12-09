# PageNest Gallery

Lightweight, self-hosted PHP 8.2 image and media gallery built from scratch with zero Composer or frontend bundler dependencies.

## Key Features

- **Core Gallery & Media**: Photo-first responsive grid, 24-item pagination, in-place lightbox viewer, albums & nested password-protected sub-albums, tags, EXIF handling, sensitive content controls, expiration, 360° panorama viewer, and video poster extraction.
- **Uploads & Integrations**: Resumable chunked uploads, remote URL upload (SSRF-guarded), embeddable upload widget, legacy v1 upload API, GitHub OAuth, TOTP 2FA, SMTP/Brevo transactional mail, and CAPTCHA/rate-limiting policies.
- **Storage & Delivery**: Local storage plus S3-compatible / Aliyun OSS private object storage with per-request ACL verification, short-lived signed URLs, custom media delivery origins (`APP_MEDIA_ORIGINS`), and responsive WebP previews.
- **Zero-Build Architecture**: Native PHP 8.2 + SQLite (`schema 7`, WAL mode) backend and native ES modules frontend with deterministic content-hashed static release manifests (`bin/build-assets.php`).

## Requirements

- **PHP 8.2+** with extensions: `pdo_sqlite`, `gd`, `fileinfo`, `mbstring`, `curl`, `openssl`
- **Python 3.10+** (CLI maintenance helpers & integration tests)
- **Node.js 20+** (JS syntax checks & optional Playwright browser tests)
- Optional: `/usr/bin/ffmpeg` and `/usr/bin/ffprobe` for video uploads

## Quick Start (Local Development)

```sh
./bin/serve
```

The development server listens on `http://127.0.0.1:18762` and stores ephemeral runtime data in `./var/` (gitignored).

To customize site branding locally without modifying tracked files, copy `config/local.example.php` to `config/local.php` (gitignored), or override with environment variables:

```sh
APP_VAR_DIR=/tmp/gallery-sandbox APP_PORT=18764 APP_SITE_PRIVATE=0 ./bin/serve
```

## Testing

Run the local CI suite (PHP lint, JS syntax check, static release build check, and core PHP/Python test suites):

```sh
./scripts/run-ci-tests.sh
```

## Documentation

- [API Contract](docs/API-CONTRACT.md)
- [Integrations & Storage Configuration](docs/INTEGRATIONS.md)
- [Deployment & Atomic Releases](docs/DEPLOYMENT.md)
- [Site Assets v1 Contract](docs/SITE-ASSETS-CONTRACT.md) ([Operations](docs/SITE-ASSETS-OPERATIONS.md), [Performance](docs/SITE-ASSETS-PERFORMANCE.md))
- [Public Open-Source Readiness Checklist](docs/PUBLIC-READINESS.md)
- [Engineering Guidelines](AGENTS.md)
- [Security Policy](SECURITY.md)

## License

Released under the [MIT License](LICENSE).
