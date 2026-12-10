# Changelog

All notable changes to **PageNest Gallery** are documented in this file.

## [v2.0.0] - 2026-12-10

### Highlights — Editorial UX v2 Redesign (Zero Backend / Zero Schema Breakage)
- **Design System & Modular CSS Architecture**:
  - Introduced the PageNest editorial token foundation (`public/assets/styles/tokens.css`) with **Warm Paper & Forest Pine** Light (`#F7F6F2` / `#355848`) and **Slate-Pine** Dark (`#141816` / `#7CB096`) themes, zero-flash theme switching, and pre-paint boot geometry (`public/assets/ui/boot.js`) keeping `CLS ≈ 0`.
  - Split the legacy monolithic stylesheet into 7 explicit domain stylesheets (`tokens.css`, `shell.css`, `gallery.css`, `lightbox.css`, `upload.css`, `auth.css`, `admin.css`) with full `AssetDelivery.php` immutable hash-release compatibility and zero symlinks.
- **Adaptive Dual-Mode Shell & Editorial Auth Gate**:
  - Added `public/assets/ui/shell-nav.js` featuring a streamlined `52px` topbar with centered `⌘K` search, collapsible `200px` desktop sidebar (`localStorage` persisted), automatic zero-sidebar **Showcase Mode** for anonymous/non-owner visitors on shared albums and standalone images, and an accessible `<768px` slide-over drawer (`role="dialog"`, `aria-modal`, `inert`).
  - Redesigned `/login`, `/signup`, and recovery screens (`styles/auth.css`) with a `380px` editorial warm-paper/slate-pine card, password visibility toggle, auth theme toggle, mobile `>=16px` anti-zoom inputs, and optional `config/local.php` `auth_background` support.
- **Zero-CLS Justified Image Wall, 1-Click Hover Copy & `⌘K` Command Palette**:
  - Built `public/assets/ui/justified-grid.js` (DP row-partitioned justified layout with natural left-aligned last row and `ResizeObserver` reflow) alongside the Square Grid toggle and 4-tier responsive WebP previews.
  - Added `public/assets/ui/preferences.js` for validated, multi-tab-synced browser preferences (preferred copy format, layout mode, sidebar state, column density, pagination, and upload defaults).
  - Added **1-Click Hover Copy** on image cards (`MD` / `URL` / `HTML` / `BBCode`) without opening the lightbox, automatically hidden during bulk selection.
  - Built the **`⌘K` / `Ctrl+K` Command Palette** (`public/assets/ui/command-palette.js`) with debounced `AbortController` live image/album search and quick actions (upload, new album, theme, layout, copy format, sidebar).
- **Immersive Dual-Pane Lightbox, Split Inspector & Zero-Friction Upload Flow**:
  - Extracted `public/assets/ui/lightbox-viewer.js` with an always-dark media stage (`--pg-stage`), wheel/click/keyboard zoom & pan (`+`/`-`/`0`), keyboard shortcuts (`←`/`→`/`Esc`/`c`/`i`), mobile swipe gestures, collapsible `340px` **Split Inspector** (bottom sheet on mobile) pinning 1-click Copy & Download at the top, and **0** extra list API fetches on close.
  - Promoted `#toast-stack` to Top Layer (`popover="manual"`) so notifications remain crisp above open `<dialog>` modals.
  - Extracted `public/assets/ui/upload-flow.js` with a full-viewport drag-and-drop overlay, global `Cmd/Ctrl+V` clipboard paste-to-upload (safely ignored inside editable inputs), remembered default album/visibility/EXIF settings, transfer-vs-processing progress states, and a prominent **Batch Copy Bar** on upload completion while preserving resumable chunked uploads (`>= 4 MiB`), remote URL uploads, and discard confirmation.
- **Editorial Share Albums, 2-Column Grouped Settings/Admin & Portable E2E Suite**:
  - Refined unlisted/shared album showcase headers (`3:2` bounded broken-cover fallback framing, clean breadcrumb deduplication, distraction-free visitor toolbar, mobile single-row header).
  - Reorganized Account Settings and Site Administration (`public/assets/ui/settings-shell.js` + `styles/admin.css`) into a grouped 2-column layout with a sticky dirty-save/revert bar and keyboard moderation review shortcuts (`j`/`k`/`x`/`a`/`r`).
  - Added the portable end-to-end Playwright verification suite (`tests/ux-v2-browser.mjs`) covering all 5 UX v2 surfaces across `1440×900`, `1024×768`, and `390×844` in Light & Dark themes, and removed superseded legacy browser test scripts (`tests/browser-phase4.mjs`, `tests/ux13/`, `tests/ux14/`, `tests/pro15/`).

### Upgrade & Compatibility Notes
- **Zero Breaking Changes**: SQLite `schema 7`, private object storage profiles/fingerprints, ACL/CSRF/CSP guarantees, `/api/1/upload`, `/upload-plugin`, and all legacy `/image/` & `/album/` URLs remain 100% intact.
- Run `php bin/build-assets.php` (or deploy via `./scripts/deploy.sh`) to generate the new 41+ file hashed static release bundle.

## [v1.0.0] - 2026-12-09

### Highlights
- **Initial Open-Source Release**: Standalone PHP 8.2 + SQLite (`schema 7`, WAL) + native ESM image & media gallery with zero Composer or frontend bundler dependencies.
- **Gallery, Lightbox & Media**: Photo-first responsive grid (6/5/4/3/1 columns), 24-item SQL-indexed pagination, in-place `<dialog>` lightbox, 360° panorama viewer, EXIF allowlist reading & lossless stripping, sensitive content controls, upload expiration, deduplication, and bounded `ffmpeg`/`ffprobe` video support.
- **Upload & Integration Surface**: Drag-and-drop/paste uploads, resumable chunked uploads (`/api/uploads`), SSRF-guarded remote URL uploads, embeddable upload widget (`/upload-plugin`), classic `/api/1/upload` + ShareX export, GitHub OAuth, TOTP 2FA, and SMTP/Brevo encrypted mail queue.
- **Private Object Storage & Delivery**: Local, S3-compatible, and Aliyun OSS drivers with per-request ACL verification, short-lived method-bound signed redirects, custom media origins (`APP_MEDIA_ORIGINS`), and 4-tier responsive WebP previews (`320 / 480 / 768 / 1024`).
- **Governance & Moderation**: Role-based moderation queue, nested/password-protected albums, private-site link-sharing exceptions (`PrivateSiteShare`), CIDR allow/deny & rate limiting, optional Turnstile/hCaptcha/reCAPTCHA v3 verification, Markdown pages, watermarks, and versioned consent controls.
- **CI, Releases & Atomic Deployment**: Added GitHub Actions CI & tag-driven Release workflows (`pagenest-gallery-<tag>.tar.gz` + `SHA256SUMS.txt`), deterministic static asset builder (`bin/build-assets.php`), optional gitignored `config/local.php` site overrides, sanitized `deploy/*.example` templates, and atomic `releases/` + `current` deployment/rollback scripts.
