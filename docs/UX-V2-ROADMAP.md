# PageNest Gallery — UX v2 Modernization Roadmap

This document translates [DESIGN.md](../DESIGN.md) into a concrete, low-risk **4-Phase incremental roadmap** that transforms PageNest Gallery from its legacy layout into a cohesive PageNest-family editorial image workbench — without touching backend `schema 7`, breaking ACL/OSS delivery, or abandoning the zero-build native ESM architecture.

---

## 1. Current State Diagnosis

Auditing the live `v1.0.0` frontend (`public/shell.html`, `public/assets/style.css` [1,037 lines], `public/assets/app.js` [2,292 lines], plus 19 feature modules) surfaces five root bottlenecks:

1. **Fragmented Visual Identity**: Default `#126bd6` blue chrome clashes with the PageNest family's warm paper (`#F7F6F2`) and forest pine (`#355848`) editorial design system; the login page hardcodes a separate `#006edb` 310px underline-input card.
2. **High-Friction Copy Loop**: Getting a Markdown or direct link from the gallery wall currently requires clicking an image → opening the viewer → switching to the embed codes tab → selecting & copying. There is no 1-click hover copy or remembered copy format.
3. **Upload Interruptions**: Uploading requires clicking the top button to open a full modal; there is no global drag-and-drop overlay, no global `Cmd/Ctrl+V` clipboard paste upload, and no batch "Copy all Markdown" button on completion.
4. **Monolithic Frontend Files**: `public/assets/app.js` (2,292 lines) mixes routing, API caching, auth screens, grid layout, lightbox, upload modal, settings, and admin chrome, while `style.css` appends phase patches linearly.
5. **Flat Navigation Overload**: Settings and admin screens sprawl across 10+ horizontal tabs that overflow on smaller laptops and bury key workflows.

---

## 2. Zero-Build Modular Refactoring Architecture

To keep the repository's zero-Composer / zero-bundler architecture and preserve `src/AssetDelivery.php` intact:

### 2.1 `AssetDelivery.php` Compatibility Rules
- `AssetDelivery::collect()` recursively gathers every `.css`, `.js`, `.json`, `.svg` file under `public/assets/` (excluding `releases/` and refusing symlinks).
- **CSS**: Link modular stylesheets explicitly in `public/shell.html` (avoiding CSS `@import` network waterfalls); `AssetDelivery::html()` automatically rewrites every `href="/assets/..."` to `/assets/releases/<sha256>/...`.
- **JS**: Native relative ESM imports (`./ui/justified-grid.js`, `./ui/lightbox.js`, etc.) resolve naturally inside `/assets/releases/<sha256>/` with zero bundler or path rewriting.

### 2.2 Target Frontend Module Layout

```text
public/assets/
├── styles/
│   ├── tokens.css           # Light/Dark PageNest editorial tokens, reset, typography
│   ├── shell.css            # Dual-mode layout (collapsible sidebar, topbar, mobile nav)
│   ├── gallery.css          # Justified grid, square grid, hover copy, albums, pager
│   ├── lightbox.css         # Dark media stage, zoom/pan, Split Inspector, 360° & video
│   ├── upload.css           # Global drop zone, upload drawer/modal, batch copy bar
│   ├── auth.css             # Editorial login/signup/recovery card & consent screens
│   └── admin.css            # Grouped 2-column settings, moderation, tables, editors
├── ui/
│   ├── preferences.js       # Copy format, sidebar state, grid mode, upload defaults
│   ├── justified-grid.js    # Deterministic zero-CLS row layout + 4-tier WebP sizing
│   ├── lightbox-viewer.js   # Dual-pane lightbox, zoom/pan, keyboard & touch gestures
│   ├── upload-flow.js       # Global drag/paste listeners, queue UI, batch copy bar
│   ├── command-palette.js   # ⌘K quick search & action palette
│   └── shell-nav.js         # Sidebar collapse, dual-mode showcase detection, mobile drawer
└── app.js                   # Slimmed router, state coordinator, and module wiring
```

Existing backend-coupled feature modules (`search-ui.js`, `management-ui.js`, `identity-ui.js`, `account-mail-ui.js`, `metadata-ui.js`, `panorama-viewer.js`, `resumable-upload.js`, etc.) remain compatible and adopt `--pg-*` tokens progressively.

---

## 3. Four-Phase Rollout Plan

Each phase is shippable on its own, passes `./scripts/run-ci-tests.sh --full`, is visually verified on remote staging via desktop (`1440×900`, `1024×768`) + mobile (`390×844`) Playwright captures in Light & Dark themes, and deploys only after explicit confirmation.

### Phase 1 — Design Foundation, Modular CSS & Dual-Mode Shell
**Goal**: Establish the PageNest editorial identity across the entire app and replace the legacy chrome & login page.
- Extract `public/assets/styles/tokens.css` (Light Warm Paper `#F7F6F2` / `#355848` & Dark Slate-Pine `#141816` / `#7CB096`) and split `style.css` into clean domain stylesheets linked from `public/shell.html`.
- Implement the **Adaptive Dual-Mode Shell** (`ui/shell-nav.js` + `styles/shell.css`):
  - Authenticated desktop: `52px` streamlined topbar + `200px` collapsible left sidebar (persisted in `localStorage`).
  - Guest / `unlisted` showcase mode: automatic zero-sidebar full-width presentation.
  - Mobile: clean slide-over drawer + preserved bottom floating batch dock.
- Redesign the **Auth Gate** (`styles/auth.css`): modern `380px` warm-paper card honoring optional `config/local.php` `auth_background`, clean bordered inputs, clear focus states, and CAPTCHA/GitHub OAuth layout parity.
- **Exit Criteria**: All 44 headless CI tests green; Light/Dark contrast AA verified; zero horizontal overflow across `390px` / `768px` / `1024px` / `1440px`; `bin/build-assets.php` builds cleanly.

### Phase 2 — Justified Image Wall, 1-Click Hover Copy & `⌘K` Command Palette
**Goal**: Deliver the #1 daily speed upgrade for writers: instant visual scanning, 1-second Markdown copying, and keyboard jumping.
- Implement `ui/justified-grid.js` (zero-CLS Justified Grid using API `width`/`height`, smooth resize recalculation, natural left-aligned last row) alongside the existing Square Grid toggle and responsive WebP 4-tier preview width calculation.
- Add **1-Click Hover Copy** on image cards with remembered preferred format (`Markdown` / `URL` / `HTML` / `BBCode`) via `ui/preferences.js`, instant copied feedback, and full keyboard accessibility.
- Build the **`⌘K` / `Ctrl+K` Command Palette** (`ui/command-palette.js`) for instant debounced image/album search + quick actions (upload, new album, switch theme, switch copy format, collapse sidebar).
- **Exit Criteria**: CLS `≈ 0` on 24-item walls; hover copy works via mouse and keyboard without triggering lightbox; lightbox-return still performs **0** extra list API requests; 4-tier WebP preview widths verified.

### Phase 3 — Immersive Dual-Pane Lightbox, Split Inspector & Zero-Friction Upload Flow
**Goal**: Elevate media viewing and uploading to mature-gallery polish.
- Extract & rebuild the lightbox (`ui/lightbox-viewer.js` + `styles/lightbox.css`):
  - Always-dark media stage (`--pg-stage`) with wheel/click zoom, drag-pan, smooth image cross-transition, keyboard shortcuts (`←`/`→`/`Esc`/`c`/`i`/`+`/`-`/`0`), and mobile horizontal swipe gestures.
  - Collapsible `340px` **Split Inspector** (bottom sheet on mobile) placing 1-click Copy & Download at the top, followed by clean `tabular-nums` metadata, EXIF grid, and inline album/tag/visibility/delete controls.
  - Full compatibility with video playback, 360° panorama canvas, and sensitive-content blur/reveal gates.
- Extract & upgrade the upload pipeline (`ui/upload-flow.js` + `styles/upload.css`):
  - Full-viewport drag-and-drop overlay when dragging files over any authenticated page.
  - Global `Cmd/Ctrl+V` paste-to-upload (strictly ignored when focus is in an input, textarea, or editable field).
  - Remembered default target album & visibility, clear transfer-vs-processing progress states, and **「复制全部 Markdown / 直链」** batch action bar on completion.
  - Preserve existing resumable chunk uploads (`≥ 4 MiB`), remote URL uploads, and explicit unuploaded-queue discard confirmation.
- **Exit Criteria**: Resumable chunked upload, paste upload, drop upload, batch copy, lightbox zoom/pan/swipe, and 360°/video fallback all pass staging browser verification.

### Phase 4 — Editorial Share Albums, Grouped Settings/Admin & Visual QA Suite
**Goal**: Finish the experience on every secondary surface and establish lasting visual regression protection.
- Redesign **Unlisted Shared Album & Album Detail Pages**: editorial cover header, typography hierarchy, clean cover-error container framing, and distraction-free showcase layout for visitors.
- Reorganize **Settings & Administration** into a grouped 2-column layout (`styles/admin.css`) with sticky dirty-save bar, cleaner moderation review cards (with keyboard approve/reject shortcuts), and refined brand/page/network-policy forms.
- Build a clean, portable **UX v2 Playwright Verification Suite** (`tests/ux-v2-browser.mjs`) covering Light/Dark snapshots, dual-mode shell, justified grid, hover copy, `⌘K`, dual-pane lightbox, global paste/drop upload, and mobile `390px` touch ergonomics; archive legacy clone-era layout-assertion scripts (`tests/browser-phase4.mjs`, `tests/ux13/`, `tests/ux14/`, `tests/pro15/`) cleanly once superseded.
- **Exit Criteria**: Full staging visual + functional sign-off across all 5 surfaces; `v2.0.0` (or `v1.1.0`–`v1.4.0` per phase) tagged via GitHub Releases and deployed atomically.

---

## 4. Guardrails & Non-Breaking Boundaries

1. **Zero Backend Contract Breakage**: No SQLite schema changes (`schema 7` stays untouched), no changes to storage profiles/fingerprints, and no weakening of ACL, CSRF, CSP, or `PrivateSiteShare` rules.
2. **Legacy Routes Intact**: All historical `/image/...`, `/album/...`, `/media/:id/:variant`, `/api/1/upload`, and `/upload-plugin` URLs remain 100% compatible.
3. **CI Always Green**: Every phase PR/commit keeps `./scripts/run-ci-tests.sh --full` passing on GitHub Actions (`ubuntu-latest`) and remote staging (`PHP 8.2.35`).
4. **Explicit Production Release Gate**: Every phase is verified on remote staging first and only promoted to production via `./scripts/deploy.sh` after explicit approval, retaining the prior release for instant `--rollback`.
