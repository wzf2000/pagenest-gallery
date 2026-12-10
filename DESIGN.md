# PageNest Gallery — Design System (`DESIGN.md`)

> Single source of truth for PageNest Gallery's UX v2 visual language, layout architecture, interaction ergonomics, and accessibility floor.

---

## 1. Product Mode & Visual Philosophy

PageNest Gallery serves two complementary modes on one unified design system:

- **Operate Mode (Authenticated Workspace)**: A calm, keyboard-first image hosting workbench for writers and power users. Speed to upload, speed to copy Markdown/direct URLs, and effortless album/tag retrieval outrank decorative ornament.
- **Experience Mode (Lightbox & Public Unlisted Share Pages)**: An unhurried, quiet exhibition space. Chrome recedes; photographs and visual rhythm lead from the first viewport.

**Visual World — PageNest Editorial Craft**:
Shared with the broader PageNest family (`PageNest` theme & `PageNest Drive`): warm paper surfaces, forest pine accents, restrained `1px` hairlines, generous breathing room, `tabular-nums` metadata alignment, and low-fatigue slate-pine dark mode. Avoid loud gradients, glossy glassmorphism overuse, heavy drop shadows, and cluttered chrome.

---

## 2. Design Tokens

All surfaces, ink roles, borders, typography, spacing, radii, and elevation values live in `public/assets/styles/tokens.css` as CSS custom properties (`--pg-*`). No component stylesheet may hardcode raw hex brand colors.

### 2.1 Color & Surface Palette

| Semantic Token | Light (Warm Paper) | Dark (Slate-Pine) | Usage |
| :--- | :--- | :--- | :--- |
| `--pg-bg` | `#F7F6F2` | `#141816` | Page canvas |
| `--pg-surface` | `#FFFFFF` | `#1B211E` | Primary cards, topbar, sidebar, modals, inspector |
| `--pg-surface-soft` | `#EFECE6` | `#232B27` | Hover fills, segmented control wells, subtle badges |
| `--pg-surface-raised` | `#E6E2D8` | `#2C3631` | Skeleton placeholders, pressed fills, media framing |
| `--pg-accent-tint` | `#EAF0EC` | `#22332B` | Active nav item background, selected row tint |
| `--pg-ink` | `#1D2621` | `#EEF2EF` | Primary headings & body copy |
| `--pg-ink-secondary` | `#4E5B54` | `#B3C0B8` | Metadata labels, descriptions, secondary buttons |
| `--pg-ink-muted` | `#6F7D75` | `#84948B` | Hints, timestamps, subtle icons (≥ 4.5:1 on surface) |
| `--pg-line` | `#E2DDD3` | `#2E3933` | Standard `1px` structural hairlines |
| `--pg-line-strong` | `#CFC8BA` | `#3F4E46` | Input borders, interactive focus/hover borders |
| `--pg-accent` | `#355848` | `#7CB096` | Primary CTA, active tab indicator, focus rings |
| `--pg-accent-hover` | `#254034` | `#9BC6B1` | Primary CTA hover |
| `--pg-accent-ink` | `#FFFFFF` | `#0F1A14` | Text/icons on `--pg-accent` |
| `--pg-secondary` | `#7A6348` | `#C4AD8D` | Warm editorial highlight (tags, counts, section markers) |
| `--pg-danger` | `#B9382C` | `#F28B82` | Destructive actions & error states |
| `--pg-success` | `#2E6F4E` | `#7CC49A` | Copy confirmation, upload completed |
| `--pg-stage` | `#121513` | `#0C0F0D` | Immersive lightbox media stage (always dark so photos pop) |

### 2.2 Typography

- **UI Sans**: `-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", sans-serif`
- **Monospace (URLs, Markdown snippets, SHA-256, EXIF values, shortcuts)**: `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`
- **Tabular Numerals**: Apply `font-variant-numeric: tabular-nums` on all counts, file sizes, dimensions, pagination indicators, upload percentages, and timestamps.
- **Type Scale**:
  - Page heading (`h1`): `22px` / `1.3` / `600` (`letter-spacing: -0.02em`)
  - Section heading (`h2`): `16px` / `1.4` / `600`
  - Body / inputs: `14px` / `1.55` / `400` (minimum `16px` on mobile inputs to prevent iOS auto-zoom)
  - Compact UI / metadata / badges: `12px` / `1.45` / `500`

### 2.3 Spacing, Radii & Elevation

- **Base scale**: `4px` grid (`4, 8, 12, 16, 20, 24, 32, 48`)
- **Radii**:
  - Inputs, buttons, nav pills, badges: `8px` (`--pg-radius-sm`)
  - Cards, album covers, popovers, toasts: `10px` (`--pg-radius-md`)
  - Dialogs, auth card, upload drawer, command palette: `14px` (`--pg-radius-lg`)
  - Image wall tiles: `4px` (subtle corner softness without cropping visual content)
- **Borders & Shadows**:
  - Prefer `1px solid var(--pg-line)` for structural separation.
  - Reserve soft elevation solely for floating overlays (`--pg-shadow-float: 0 12px 32px rgba(20, 28, 24, 0.12), 0 2px 6px rgba(20, 28, 24, 0.06)` in light; deeper subtle shadow + hairline border in dark).

---

## 3. Adaptive Dual-Mode Layout Architecture

### 3.1 Authenticated Workspace (Desktop `≥ 1024px`)
- **Top Bar (`52px`, sticky)**:
  - Left: Sidebar collapse toggle + brand mark/name (when sidebar collapsed) + active view breadcrumb/title.
  - Center: Clickable search trigger button (`搜索图片、相册或标签…` + `⌘K` badge) opening the Command & Quick-Search Palette.
  - Right: Primary **上传** button (`--pg-accent`), theme toggle, and compact account avatar menu.
- **Collapsible Left Sidebar (`200px` expanded / `0px` collapsed, persisted in `localStorage`)**:
  - **图库**: 全部图片 (`/mine` or `/`), 相册 (`/albums`), 探索 (`/explore`, when enabled), 标签 (`/tags`), 高级搜索 (`/search/images`).
  - **协作与工具**: API 密钥 (`/api-v1`), 嵌入插件 (`/plugin`).
  - **治理与设置**: 个人设置 (`/settings/profile`), 站点管理 (`/manage`, staff/admin only).
- **Tablet (`768px–1023px`)**: Sidebar collapses to a slide-over drawer by default so the gallery wall stays wide.
- **Mobile (`< 768px`)**: Top bar keeps drawer menu button, site title, search trigger, and upload action; sticky bottom floating dock appears for multi-select batch operations (with `safe-area-inset-bottom` clearance and `≥ 40px` touch targets).

### 3.2 Experience Mode (Unlisted Shared Albums, Standalone Shared Images & Auth Gate)
- Automatically hides the workspace sidebar (`body[data-shell-mode="showcase"]`).
- **Unlisted Shared Album Page**: Centered editorial album header (title, description, photo count badge, layout toggle) above a full-bleed Justified/Square gallery wall — no management clutter or account noise.
- **Auth Gate (`body.page-auth`)**: Retains optional custom `auth_background` image (or forest-pine editorial gradient fallback) with a subtle dark scrim, centered `380px` warm-paper editorial auth card (`14px` radius, clear labeled inputs with proper borders, full-width pine submit button, GitHub OAuth & CAPTCHA slot cleanly integrated).

---

## 4. Core Surfaces & Interaction Specifications

### 4.1 Gallery Wall (Justified Grid + Square Grid)
- **Default View — Justified Grid (等高拼图流)**:
  - Preserves each photo's native aspect ratio with zero cropping while aligning every row edge-to-edge cleanly.
  - Uses each item's `width` and `height` from `/api/images` JSON to compute row geometry deterministically before image bytes finish loading (zero CLS!).
  - Target row height adapts by viewport (`240px` desktop comfortable, `180px` compact, `150px` mobile); final incomplete row stays naturally left-aligned without over-stretching.
  - Continues selecting the exact 4-tier WebP preview width (`320 / 480 / 768 / 1024`) from rendered tile width × DPR.
- **Secondary View — Square Grid (方形网格)**:
  - Uniform `1:1` grid with responsive column preferences (`6/5/4/3/1`) for dense visual scanning.
- **1-Click Hover Copy on Cards**:
  - Hovering or focusing a card reveals:
    - Top-left: Subtle selection checkbox (expands to `40×40` in selection mode).
    - Top-right: **一键复制** pill button displaying the active preferred format (e.g. `MD` / `URL` / `HTML` / `BB`), clicking copies immediately and flashes `已复制` + toast without opening the lightbox. A small format caret or settings switch remembers the user's preferred format in `localStorage`.
    - Bottom: Soft scrim with truncated title and resolution/size metadata (`tabular-nums`).
- **Pagination & Cache Discipline**:
  - Keep existing 24-item SQL-indexed pagination, jump-to-page shortcuts, 10s owner-isolated JSON cache, and zero-refetch lightbox return.

### 4.2 Immersive Dual-Pane Lightbox & Split Inspector
- Opens in native `<dialog>` preserving background DOM, scroll position, and focus return.
- **Left Pane — Dark Media Stage (`--pg-stage`)**:
  - Top overlay bar: Return/close (`Esc`), position counter (`3 / 24`, `tabular-nums`), zoom controls (`-`, `100%`, `+`, fit), fullscreen, and **Inspector toggle (`i`)**.
  - Interactive canvas: Click-to-zoom / wheel-zoom / drag-pan for images; native controls for video; integrated 360° panorama canvas when `is_panorama` is true; mobile horizontal swipe for prev/next.
  - Keyboard shortcuts (disabled when typing in inputs): `←`/`→` prev/next, `Esc` close, `c` copy preferred format, `i` toggle Inspector, `+`/`-`/`0` zoom.
- **Right Pane — Collapsible Split Inspector (`340px` on desktop; bottom sheet on mobile)**:
  1. **Quick Copy Block (Top priority)**: Format tabs (`Markdown` / `直链` / `HTML` / `BBCode`) + one-click Copy button + Download original (`?download=1`).
  2. **Metadata Summary**: Title, description, dimensions, file size, MIME, upload date, visibility badge, expiration (all `tabular-nums`).
  3. **EXIF & Capture Info**: Clean key-value grid (camera, lens/model, exposure, orientation) when present.
  4. **Inline Organization (Owner/Staff)**: Album picker, tag editor, visibility toggle, sensitive flag, and destructive Delete with confirmation.

### 4.3 Zero-Friction Global Upload Flow
- **Global Drag-and-Drop Overlay**: Dragging image/video files anywhere over an authenticated workspace shows a full-viewport translucent forest-pine drop frame (`松开即可添加到上传队列`).
- **Global Clipboard Paste (`Cmd/Ctrl+V`)**: When authenticated and focus is NOT inside an `<input>`, `<textarea>`, or `[contenteditable]`, pasting image files opens/appends to the upload drawer immediately.
- **Upload Drawer / Panel**:
  - Compact visual queue cards with instant thumbnail preview, file size, per-file progress bar (with honest transfer vs server-processing states), and resumable chunk status for files `≥ 4 MiB`.
  - Remembered defaults: target album, visibility, EXIF strip preference, and preferred copy format.
  - **Batch Copy Bar on Completion**: Immediately presents **「复制全部 Markdown」** (or preferred format) plus per-item one-click copy and album assignment.
  - Preserves existing explicit discard confirmation when closing a non-empty unuploaded queue.

### 4.4 Command & Quick-Search Palette (`⌘K` / `Ctrl+K`)
- Lightweight native `<dialog>` triggered by `⌘K` / `Ctrl+K` or topbar search button (and `/` when not typing).
- Instant sections:
  - Live debounced search across Images & Albums (`/api/search`), showing tiny thumbnails and 1-click jump or copy.
  - Quick Actions: 上传图片、新建相册、切换亮/暗主题、折叠侧栏、切换默认复制格式、前往我的图片/相册/设置/管理。

### 4.5 Grouped Settings & Administration
- Replace the flat horizontal wrap of 10+ tabs with a clear **2-Column Settings/Admin Shell** (left grouped category nav + right max-`760px` editorial form cards with sticky save bar on dirty state):
  - **个人设置**: 个人资料与头像封面 · 账号邮箱与密码 · 登录安全（2FA / GitHub） · 媒体与上传偏好 · API 密钥。
  - **站点管理**: 审核队列 · 站点与展示（品牌/水印/页面/横幅/语言） · 存储与维护 · 安全与风控（IP 限流/验证码/禁用词/访问同意）。

---

## 5. Motion, Accessibility & Performance Floor

- **Motion**: Fast, purposeful CSS transitions (`140ms–200ms cubic-bezier(0.2, 0.8, 0.2, 1)`); zero decorative bounce or infinite shimmer. Strictly honor `@media (prefers-reduced-motion: reduce)`.
- **Accessibility**:
  - WCAG AA contrast (`≥ 4.5:1` body text, `≥ 3:1` UI boundaries/icons) verified in both Light and Dark themes.
  - Visible `:focus-visible` ring (`2px solid var(--pg-accent)`, `outline-offset: 2px`) on every interactive control.
  - Keyboard-only completion for upload, copy, lightbox navigation, bulk selection, and command palette; `≥ 40px` touch targets on mobile.
- **Performance Invariants (Non-Negotiable)**:
  - Zero runtime JS/CSS framework dependencies; total uncompressed CSS+JS stays lean and passes `bin/build-assets.php` content-hash bundling.
  - Preserve 4-tier WebP preview selection, 10s owner-isolated JSON cache, 60s private OSS signed redirects, per-request ACL enforcement, and `AssetDelivery.php` anti-symlink security.
