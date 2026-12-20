# API & Implementation Contract

WordPress site asset protocol v1 is defined in [SITE-ASSETS-CONTRACT.md](SITE-ASSETS-CONTRACT.md). Ordinary gallery credentials and routes remain separate.

Current version: 0.5.0. Existing routes remain compatible; new response fields are additive.

Standalone PHP 8.2 implementation in namespace `Gallery` using SQLite (`schema 10`). Public document root is `public/`; database and original/derived media live outside `public/` under `APP_VAR_DIR` (default `var/`).

`src/bootstrap.php` autoloads `Gallery\\*` from `src/`. `App` owns PDO `$db`, array `$config`, array `$features`, nullable array `$user`, bool `$apiAuthenticated`. Modules implement constructor `(App $app)` and `handle(string $method, string $path): bool`. A handled response terminates using `$app->json(array $body, int $status=200): never`. Return false for unmatched route. Throw `HttpError($status, $message)` for client errors.

Shared App methods: `input(): array` parses JSON or form body, `requireFeature(string): void`, `requireUser(): array`, `authorizeMutation(bool $allowGuest=false): void` (requires logged in actor unless guest allowed; session CSRF or valid bearer token), `resolveApiKey(?string $explicit=null): void`, `id(): string`, `now(): string`, `baseUrl(): string`, `imageVisible(array $row, bool $discovery=false): bool`, `albumVisible(array $row, bool $discovery=false): bool`, `imageView(array $row): array`.

CSRF: GET `/api/session` returns `{user: null|{id,username,display_name,created_at}, csrf: string}`. All browser writes send `X-CSRF-Token`. Bearer API keys bypass CSRF and resolve `$app->user` for supported API operations; auth and account-profile operations require browser sessions and reject Bearer credentials. Legacy `/api/1/upload` accepts multipart or strict Base64 `source`, and JSON/txt/redirect response formats. Remote URLs use the bounded public-web fetcher through both `/api/images/from-url` and the compatibility `/api/1/upload` adapter. New guest compatibility is an explicit subset, not all original actions.

The default private-site setting redirects anonymous content pages to `/login` and returns 401 for anonymous library/image/album/user/account APIs. Auth pages, session/site/features endpoints remain reachable. This page gate does not globally privatize `/media`: known public/unlisted media URLs still follow the item-and-parent ACL, and private media require ownership.

Tables (all IDs TEXT random 20 hex characters):

* users(id, username UNIQUE NOCASE, email UNIQUE NOCASE, password_hash, created_at, display_name DEFAULT '', bio DEFAULT '', website DEFAULT '', session_version DEFAULT 0)
* api_keys(id, user_id FK, token_hash UNIQUE, name, created_at)
* albums(id, user_id FK, title, description, visibility, created_at, updated_at)
* images(id, user_id nullable FK, album_id nullable FK, title, description, filename, mime, extension, width INTEGER, height INTEGER, size INTEGER, sha256, visibility, original_path, thumb_path, medium_path, delete_hash nullable, created_at, updated_at)
* rate_limits(bucket TEXT PRIMARY KEY, attempts INTEGER, window_start INTEGER)

Visibility: `public`, `unlisted`, `private`. Gallery/search lists only public images and public parent albums, plus owner-only items when `scope=mine` or the `user` filter selects the current owner. Other users' profile listings remain public discovery. Detail/media permit unlisted with random URL and private only to owner; parent album always imposes its own access. Anonymous uploads may be public or unlisted; private requires account. Album ownership is mandatory for assignment. Nonempty album deletion returns 409. Moving an image retains stricter inherited privacy unless visibility is explicitly changed through the supported edit/bulk endpoint.

Modules/features: `accounts`, `uploads`, `guest_uploads`, `albums`, `search`, `api_v1`, `api_keys`; feature switches in `config/features.php` can only disable routes/behavior, never remove ACL checks.

Routes and response bodies:

* GET /api/health -> `{ok:true,version:...}`
* GET /api/features -> `{features:{...},limits:{max_upload_bytes,max_pixels,max_batch},stage:"prototype"}`
* GET /api/session -> above
* POST /api/auth/register `{username,email,password}` -> `{user,csrf}` 201, creates session
* POST /api/auth/login `{username,password}` -> `{user,csrf}`; `username` accepts a username or email
* POST /api/auth/logout -> `{ok:true,csrf}`
* POST /api/auth/password `{current_password,password,revoke_keys?:boolean}` -> `{user,csrf,revoked_keys:boolean}`; browser/CSRF only, requires current password, expires other browser sessions and keeps the current browser signed in. Default `revoke_keys:false` preserves API keys.
* GET /api/account/profile -> `{profile:{username,email,display_name,bio,website,created_at}}`; current browser account only
* PATCH /api/account/profile `{display_name?,bio?,website?}` -> `{profile,user}`; browser/CSRF only. At least one allowed field; username/email changes and unknown fields rejected. Display name ≤80, bio ≤1000, website ≤2048 Unicode characters; website empty or HTTP(S) URL without credentials.
* GET /api/users/:username -> `{user:{id,username,display_name,bio,website,created_at,url,owned,images,albums}}`; counts reflect viewer visibility, albums null when disabled; never includes email, password hash or session version
* GET /api/keys -> `{items:[{id,name,created_at}]}` (never token/hash)
* POST /api/keys `{name}` -> `{id,name,key}` 201 (key shown once)
* DELETE /api/keys/:id -> `{ok:true}`
* GET /api/images?q=&page=1&album=&scope=mine&user=&sort=recent -> `{items:[image],page,total,pages}`; `user` selects an existing username, `scope` and `user` are mutually exclusive; sort is recent/oldest/name/largest
* POST /api/images multipart `files[]` images or enabled MP4/MOV/WebM video, title?, description?, visibility?, album_id? -> `{items:[image],delete_tokens:{id:token}}` 201. Keep batch bounded. May upload `source` as one file for compatibility. UI shows guest deletion tokens once.
* GET /api/images/:id -> `{image}`
* PATCH /api/images/:id `{title,description,visibility,album_id}` owner only -> `{image}`
* DELETE /api/images/:id owner or valid guest `delete_token` + browser CSRF -> `{ok:true}`
* GET /media/:id/original|thumb|medium -> authenticated file streaming, image content type, no execution. Public files may cache publicly only when item AND album are public. Private or unlisted use private/no-store.
* POST /api/1/upload -> Classic v1 upload response `{status_code:200,success:{message:"image uploaded",code:200},image:{id,title,filename,name,mime,extension,width,height,size,url,url_viewer,display_url,image:{filename,name,mime,extension,url},thumb:{...},medium:{...},delete_url},status_txt:"OK"}`. Errors include status_code,error:{message,code},status_txt.
* GET /api/albums -> `{items:[album]}` supports scope=mine or user=username; public discovery excludes unlisted/private, detail owner/unlisted policy.
* POST /api/albums `{title,description,visibility,image_ids?}` -> `{album}` 201; optional image_ids is 1–100 unique owned image IDs, creating and assigning within one transaction; a bad/missing/non-owned ID rejects the entire operation. Assignment also requires uploads enabled.
* GET /api/albums/:id -> `{album}` (images fetched via /api/images?album=...)
* PATCH /api/albums/:id `{title,description,visibility}` -> `{album}`
* DELETE /api/albums/:id -> `{ok:true}` if empty, otherwise 409

image JSON fields: id, user_id, album_id, title, description, filename, mime, extension, width, height, size, visibility, created_at, updated_at, url, url_viewer (`/image/:id`), thumb_url, medium_url, owned bool, effective_visibility, album_visibility, album_title, owner (`null` or `{username,display_name,url}`). Never return storage paths, delete_hash, sha256, email or password hash in media/profile-discovery responses. Album JSON has id,user_id,title,description,visibility,created_at,updated_at,owned,image_count,cover_url,cover_image_id.

Errors: `{error:{message:string},status_code:int}`. Web frontend is vanilla module JS under `public/assets/`, CSS and `public/shell.html`. Tests use HTTP with a separate temporary runtime directory and synthetic images. SQLite schema 7 is an additive migration of the independent prototype only; see [MIGRATION.md](MIGRATION.md).


## Version 0.5 additions

Existing sessions and response fields remain supported. Safe session users may additionally include `role`, `avatar_url`, `cover_url`. `POST /api/auth/login` now returns either the established `{user,csrf,next}` or `{two_factor_required:true,user:null,csrf,next:"/account/two-factor"}`. The latter grants no authenticated access. GitHub login uses the same second-factor gate; turning off enrollment never bypasses an existing factor.

### Identity and profile

| Route | Contract |
| --- | --- |
| GET `/api/auth/providers` | `{github:{enabled,configured}}`, no credentials |
| POST `/api/auth/github/start` | Browser + CSRF; `{mode:"login"|"link"|"reauth",next?}` -> `{url}` at fixed GitHub authorization host with state/PKCE |
| GET `/auth/github/callback` | One-use state-bound browser callback, exchanges code at fixed GitHub hosts and redirects to safe local route; no access token persisted/returned |
| GET `/api/account/connections` | Browser account -> `{github:{enabled,configured,connected,login,created_at},has_password}` |
| DELETE `/api/account/connections/github` | Browser + CSRF + `{current_password}`; refuses removal of sole login method |
| POST `/api/account/password/set` | Browser + CSRF + `{password}` after recent GitHub reauthentication, only when no local password exists |
| GET `/api/account/two-factor` | Browser account -> `{enabled,available,recovery_codes_remaining}` |
| POST `/api/account/two-factor/setup` | Browser + CSRF + `{current_password}` -> one-time `{secret,otpauth_uri}` setup data |
| POST `/api/account/two-factor/enable` | Browser + CSRF + `{code}` -> `{enabled,recovery_codes,user,csrf}`; eight one-use recovery codes shown here only |
| POST `/api/account/two-factor/disable` | Browser + CSRF + `{current_password,code}`; requires current factor/recovery code |
| POST `/api/auth/two-factor` | Pending-login browser + CSRF + `{code}`; validates TOTP/recovery, completes session and safe next |
| POST `/api/account/media` | Browser + CSRF multipart `{kind:avatar|cover,file}` -> `{profile,user}`; re-encoded PNG |
| DELETE `/api/account/media` | Browser + CSRF JSON `{kind:avatar|cover}` -> `{profile,user}` |
| GET/HEAD `/profile-media/:userId/avatar|cover` | Private-site browser gate, no arbitrary filesystem paths; profile-media feature required |

GitHub registration requires a verified email and never merges an existing account by matching email. Account secrets and storage paths are excluded from public user/profile/media JSON. TOTP secret ciphertext uses the stable private application key; recovery codes are hashed. A disabled account cannot complete password, GitHub or pending second-factor login.

### Organization

`POST /api/images` and owner `PATCH /api/images/:id` additionally accept `tags` (array of up to20 names, each1–50 characters) and nullable `category_id`. Upload multipart uses array fields; JSON edit uses arrays. Images may return `tags:[{id,name}]`, `category:null|{id,name}` and `moderation_status` when applicable. `GET /api/images` adds `tag=<id>` and `category=<id>` filters; both retain item/ancestor/moderation privacy. Disabled metadata modules reject corresponding mutations/filters and omit disabled response fields.

GET `/api/tags` and `/api/categories` -> `{items:[{id,name,description,created_at,image_count,url}]}`; `q` is a name-prefix query and `scope=mine` gives owner-visible counts. GET corresponding `/:id` returns `{tag}` or `{category}`. POST collection `{name,description?}`, PATCH `/:id` `{name?,description?}` and DELETE `/:id` require administrator and CSRF. Names normalize for uniqueness; public tags include only discoverable image, album or user associations; private/blocked relations do not contribute. Admin `include_empty=1` includes unattached tags without changing counts.

Albums add nullable `parent_id`, password set/remove through `password` (8–256 characters or `null`), and explicit nullable `cover_image_id`. Parents must share ownership; cycles and depth above8 fail. `GET /api/albums?parent=` lists roots and `?parent=<id>` children, in addition to existing scope/user selection. Owner updates moving out of protected ancestry retain stricter privacy.

GET `/api/albums/:id` may return a minimal `{album:{id,title,locked:true,owned:false,unlock_album_id}}` for an otherwise accessible locked album. POST `/api/albums/:id/unlock` browser + CSRF + `{password}` grants a session proof tied to the album's access version; wrong password attempts are bounded. Authenticated ownership bypasses its own password; private-site entry still requires login. Normal album JSON additionally includes `parent_id`, `parent`, `breadcrumbs`, `children`, `password_protected`, `locked:false` and effective visibility. Covers, counts, children and thumbnails always apply ancestry ACL; password-protected descendants are excluded from public discovery.

### Management and policy

`management` must be enabled; ordinary users receive403. Content managers may GET `/api/manage/overview`, GET `/api/manage/images?status=all|approved|pending|rejected&q=&page=1`, and POST `/api/manage/images/moderate` `{ids:[1..100 unique ids],action:"approve"|"reject"}`. Batch moderation is atomic and also requires the moderation feature. Manager media access is explicit staff access, not public discovery.

Administrator-only operations:

| Route | Contract |
| --- | --- |
| GET `/api/manage/users?q=&page=1` | Paginated account metadata including role/status/email, never password/identity secrets |
| PATCH `/api/manage/users/:id` | `{role?:user|manager|admin,status?:active|disabled}`; retains last active admin, changes invalidate old sessions |
| GET/PATCH `/api/manage/settings` | `{settings}`; editable fields `moderate_uploads:bool`, `uploads_per_minute:0..100000`, `watermark_enabled:bool`, `deduplicate_uploads:bool`, effective `allowed_mimes` and byte/pixel/batch restrictions within server ceilings, and `site:{name?,home_title?,home_description?,home_cta?,home_mode?,footer_text?}`; only approved text/display fields, no API-supplied watermark paths, scripts or credentials |
| GET/POST `/api/manage/pages`, PATCH/DELETE `/api/manage/pages/:id` | Page fields `slug`, `title`, `body`, `status:draft|published`, `format:plain|markdown`; bounded safe renderer |
| GET/POST `/api/manage/ip-bans`, DELETE `/api/manage/ip-bans/:ip` | Single validated IPv4/IPv6 plus reason/optional expiry, prevents banning current admin source |

GET `/api/pages/:slug` -> `{page:{slug,title,body,format,rendered_html,updated_at}}` only for published pages with the module and site gate satisfied. HTML `/page/:slug` preserves plain text or safely renders the Markdown subset; raw authored HTML never executes. New uploads follow configured pending policy, account/IP batch rate limits and derivative watermark; original bytes are unchanged. Pending/rejected media stay hidden from other users across listing/detail/media; owner/staff can inspect.

### Media formats, video and byte intervals

GET `/api/features` adds `limits.supported_image_mimes`, the intersection of actual GD decoder capabilities and administrator-effective format restrictions, plus `limits.allowed_mimes` for all effective upload formats. This host supports JPEG/PNG/GIF/WebP/BMP; AVIF is not advertised here. `video_uploads` is effectively disabled if fixed `/usr/bin/ffmpeg`, `/usr/bin/ffprobe` or `proc_open` is unavailable. File multipart `/api/images` and file source `/api/1/upload` accept enabled MP4/MOV/WebM; Base64 and `/api/images/from-url` remain image-only.

Videos are bounded to10 MiB,40 million display pixels and24 hours. FFprobe/FFmpeg commands run without a shell, closed stdin, protocol/demuxer restrictions, process/output bounds and external MOV/MP4 reference rejection. They preserve original bytes/MIME, derive first-frame PNG posters(max1280) and thumbnails(max320), and retain standard owner/ancestor/moderation/storage/deletion semantics. Display rotation/aspect ratio is respected. No transcoding or all-codec browser playback is claimed. The same `/image/:id` route renders controls/poster and HTML video embed text, with original-download fallback; oEmbed now supports safe video responses as well as photos, subject to its stricter public embedding policy.

GET `/media/:id/original|thumb|medium` supports one `Range: bytes=N-M`, `bytes=N-` or `bytes=-N`. Valid intervals return206 with exact Content-Range/Length; malformed, unsatisfiable or multiple intervals return416, empty body and `Content-Range: bytes */size`. HEAD ignores Range, and unconfirmed If-Range returns the full200 representation. ACL runs first. Object-backed GET currently materializes the bounded full object before slicing, then removes temporary data; this is not provider-side ranged fetch optimization.

### Account-owned resumable files

All `/api/uploads` routes require accounts, uploads, `chunked_uploads`, current ownership, and browser CSRF or a valid owner Bearer key. Guests use ordinary multipart.

| Route | Contract |
| --- | --- |
| POST `/api/uploads` | `{filename,size,sha256,fields?:{title?,description?,visibility?,album_id?,tags?,category_id?}}` -> `{upload}`201; size1–10 MiB and complete lower-case SHA256 |
| GET `/api/uploads/:id` | `{upload:{id,filename,sha256,size,chunk_size:1048576,chunk_count,received:[1-based indexes],expires_at,state:pending|complete}}` |
| PUT `/api/uploads/:id/chunks/:index` | `application/octet-stream` exact expected bytes (1 MiB except last); out-of-order allowed, identical retry idempotent, conflicting bytes reject |
| POST `/api/uploads/:id/complete` | Assembles and checks full-file hash, then normal upload pipeline; `{items,delete_tokens}`201 once, repeated completion200 with same image |
| DELETE `/api/uploads/:id` | Cancels pending jobs/parts only; completed jobs return409 and keep the job/image recovery association |

Jobs expire in24 hours; maximum3 unexpired pending jobs/account and30 starts/IP/hour. Owner isolation covers every route, including API-key callers. Image insertion and marking job complete share one transaction, avoiding duplicate media after a lost completion response. If its result media was deleted, retry returns410. Bounded CLI `bin/uploads-cleanup.php` defaults dry-run and removes only expired controlled parts/jobs, never completed media.

The UI uses chunks for exactly one file >=4 MiB when authenticated and Web Crypto is available; other cases retain multipart. Local resume records contain account/job IDs and digests, not credentials/file bytes. Refresh requires reselecting the same file. Changed metadata cancels/restarts only a pending job. If completion already committed (including a cancel/complete race), recover the same image idempotently and PATCH the current fields; keep recovery proof if updating fails. Missing/expired saved jobs (404/410) clear the stale local record, stop this automatic retry and tell the user to inspect their gallery before another explicit upload. This avoids silently leaving a published old copy while creating a private duplicate. Backend5 focused groups and the schema1→4 preservation/idempotence/future-version regression pass; the separate focused chunk-browser group also passes3 cases: skip received chunks after reload/reselection; restart a still-pending job when public metadata becomes private; and recover a committed result whose response was lost, PATCH private/title/tags on the same image without another image/job and refuse all guest variants.

### Public-web image upload

POST `/api/images/from-url` JSON `{url,title?,description?,visibility?,album_id?,tags?,category_id?}` -> `{items:[image],delete_tokens:{id:token}}` with201, same shape as file upload. Requires `remote_uploads` and `uploads`; browser CSRF or valid Bearer applies, anonymous access also requires guest uploads and the site gate. Metadata and target ownership validate before network work. It uses the existing validation/derivative/metadata/quota/moderation/watermark/storage pipeline. A failed fetch consumes the separate10-attempt/IP/minute network-work quota; successful image insertion also applies the normal image quota once.

Only canonical public HTTP80/HTTPS443 URLs without credentials/fragments are accepted. All DNS answers at every hop must be public; private, loopback, carrier-grade NAT, mapped or special-use addresses fail. Connections pin an exact vetted IP and verify the actual peer, ignore proxy configuration, and keep TLS verification. Up to3 manually checked redirects,15 seconds across DNS and requests, and10 MiB cumulative response bodies. Runtime needs cURL, `proc_open` and executable `PHP_BINDIR/php` for bounded DNS resolution; missing support returns503 rather than using unbounded resolution. Unknown fields, invalid destinations, excessive redirects or invalid images reject with cleanup. The upload panel preserves its local file queue and options on remote errors. The legacyv1 URL adapter reuses this exact bounded destination/fetch policy.

### Sharing and storage

GET `/oembed?url=<same-origin-viewer-URL>&format=json&maxwidth=&maxheight=` -> photo oEmbed JSON (`type`, `version`, `url`, preview dimensions, thumbnail/provider/optional author). Only approved public/unlisted content with no private/password ancestry is embeddable; private-site login gate still applies. No external oEmbed URL fetch; `format=xml` and safe video HTML are supported. Dimensions are actual existing medium/thumb variants within the requested1–8192 bounds; too-small bounds return422.

GET `/api/sharex-config` requires browser login and accounts/API keys/v1 features, downloads a `.sxcu` JSON uploader with literal `API_KEY` placeholder. It neither creates nor discloses a key. Standard `/api/1/upload` remains the upload protocol.

Media URLs remain `/media/:id/:variant` regardless of storage backend. Each image stores `storage_profile` and a location fingerprint internally; those provider credentials and object paths do not appear in image JSON. Reads authorize before a remote request. New active storage does not rewrite prior rows. Persistent cleanup/journals cover failed uploads, process exits and deletion retries; server-side configuration and CLI are documented in [INTEGRATIONS.md](INTEGRATIONS.md).

Schema3 adds user role/status/password-enabled and profile paths; GitHub identities; encrypted TOTP/recovery hashes; nested/password/cover album state; tag/category relations; moderation state; storage profile/fingerprint/cleanup; settings/pages/IP rules. Prior images default to approved/local, prior accounts to active ordinary users.

## Legacy Path Aliases

The optional `legacy_aliases` table maps registered historical image, album, user, and media URLs under the same ACL rules (302 redirect for viewer pages; internal `/media` dispatch with HEAD/Range for media paths without exposing storage directly). Native API/page routes take precedence, and ambiguous or invalid paths are rejected.

## Schema7 / Free and shared workflow additions

Routes below are additive. Browser account and administrator mutations require a browser session plus CSRF; a Bearer key never replaces fresh account proof or administrator browser authorization. Tokens, encrypted queued bodies, storage keys/locations, password hashes and private file paths are not returned.

| Route | Current contract |
| --- | --- |
| GET `/api/auth/mail-status` | Safe provider configured/registration-confirmation status |
| POST `/api/auth/password-forgot`, `/api/auth/email-resend` | `{email}`; uniform known/unknown-account message, bounded rate; queues encrypted mail only |
| POST `/api/auth/password-reset` | `{token,password}`; one-use expiring proof, revoke sessions/keys, preserve TOTP; no automatic login |
| POST `/api/auth/email-confirm` | `{token}`; activates new registration or confirms the pending replacement address |
| POST `/api/account/username` | `{username,current_password?}` with current password or recent supported provider proof; reserves old name and profile redirect |
| POST/DELETE `/api/account/email` | Request `{email,current_password?}` or cancel pending change; address changes only after confirmation |
| GET/PATCH `/api/account/media-preferences` | Sensitive display, EXIF and strict `profile_private` preference; existing image/album permissions do not change |
| POST `/api/images/:id/capture-info` | Explicit allowed owner/staff read of safe capture metadata; no arbitrary path/URL |
| GET `/api/search` | `type=images|albums|users`, defined operators, scope/sort/page; ACL precedes counts and pagination |
| GET/PATCH `/api/albums/:id/tags`, `/api/account/tags` | Owned entity tag associations; public discovery hides private relationships |
| GET `/api/tags/popular`, `/api/tags/suggest` | ACL-filtered discovery and bounded prefix suggestions |
| GET `/api/manage/storage`; GET/POST `/api/manage/maintenance` | Configuration-only storage diagnostics and explicit derived-stat snapshot repair; no cloud mutation or credential response |
| GET/POST/DELETE `/api/manage/brand-assets`; PATCH `/api/manage/watermark` | Controlled raster uploads and visual watermark settings; no API-supplied server path |
| GET/HEAD `/brand-assets/logo|favicon` | System brand PNG only; watermark preview stays private |
| POST `/api/manage/pages/preview`; GET `/api/manage/pages/:id` | Admin safe plain/Markdown preview and editor reads; existing CRUD includes `format` |
| GET/POST/DELETE `/api/consent`; GET/PATCH `/api/manage/consent` | Default-off, server-signed versioned acknowledgement; does not grant content identity |
| GET/HEAD `/media/:id/frame` | Registered typed auxiliary frame, shared item ACL and expiry before bytes |

Ordinary, URL and resumable upload metadata additionally accepts `sensitive`, `expires_at` or `expires_in` (mutually exclusive), `exif_mode=preserve|remove`, `is_panorama`, and `deduplicate`. Deduplication is opt-in and owner-scoped; conflicting choices return409 without rewriting an older image. File-byte processing choices cannot be changed on an already completed resumable result by silently reuploading. Existing privacy/metadata PATCH remains available for mutable fields.

The compatibility v1 adds common `image`/name/privacy/nsfw/expiration mappings and bounded URL sources. `/json` exposes only upload/list/delete main workflows. Guest proof groups are hashed and cannot claim account-owned items; deletion capability is returned only at creation, never in general listings. GET/HEAD `/image/:id/delete/:proof` displays confirmation only; POST requires CSRF and the exact capability. `/upload-plugin` supports only configured exact parent origins plus source/channel matching; it never returns delete secrets.

Image JSON adds safe EXIF and capture-policy fields, `sensitive`, `sensitive_blurred`, `expires_at`, `is_panorama` and `duplicate_reused`. Existing optional captions and identity data remain subject to content/profile ACL. Raw GPS/EXIF data and provider metadata are not dumped into JSON.

Published pages include `format` and server-owned `rendered_html`. Raw HTML input stays inert; the renderer implements a bounded Markdown subset and the UI reconstructs permitted elements/links. Plain pages preserve their text bytes.

## Optional Pro configuration

| Route | Role and scope |
| --- | --- |
| GET/PATCH `/api/manage/abuse` | Browser admin; bounded literal words/action policy, fixed-provider CAPTCHA readiness, no secret values |
| GET/PATCH `/api/manage/network` | Browser admin; trusted proxy CIDRs, allow/deny/expiry and atomic time-window quotas |
| GET/PATCH `/api/manage/presentation-routes` | Browser admin; validated viewer prefixes/slug and core-language policy |
| GET/POST `/api/language` | Bounded language selection; browser CSRF on change |
| GET/PATCH `/api/manage/presentation` | Browser admin; safe banners, Cookie text, controlled analytics settings |
| GET/POST/DELETE `/api/cookie-consent` | Explicit versioned necessary/analytics choice, signed HttpOnly proof and withdrawal |

Public `site.presentation` carries safe routes/language metadata; `site.display` carries safe rendered banners, Cookie choice and public analytics options. Fixed official CAPTCHA providers may add only required CSP sources when configured. Analytics only extends validated `connect-src`, never executes third-party scripts, defaults off and waits for explicit signed consent. The age-consent gate uses451 for protected APIs/media and does not supersede401/private ACL. Necessary auth/recovery/configuration repair endpoints remain reachable.

This contract does not cover arbitrary raw HTML/CommonMark, full EXIF writeback, full-site translation/SEO, or live third-party CAPTCHA/analytics service testing.

## Version 3.0.0 (Schema 8) additions

All `v3.0.0` routes and database columns (`schema/008-v3/*.sql`, `PRAGMA user_version = 8`) preserve full backward compatibility with v1/v2 endpoints, storage fingerprints, and ACL invariants.

### Feature Flags (`config/features.php` / `APP_FEATURES`)

| Flag | Default | Scope |
| --- | --- | --- |
| `trash` | `true` | Soft-delete Recycle Bin (`/api/trash*`, `/trash`), configurable `trash_retention_days` (`1..3650`, default `30`) |
| `zip_export` | `true` | ACL-checked streaming ZIP archive export (`POST /api/export/zip`) |
| `timeline` | `true` | Chronological Timeline API & view (`GET /api/timeline`, `/timeline`) |
| `share_links` | `true` | Revocable multi-link sharing (`/api/shares*`, `/s/:token*`) |
| `webhooks` | `true` | Admin async Webhook registry, delivery logs, and `bin/webhook-deliver.php` |
| `ai_tagging` | `false` | Optional async OpenAI-compatible AI Vision & screenshot OCR pipeline (`/api/manage/ai*`, `/api/images/:id/ai-analyze`, `bin/ai-worker.php`) |
| `heic_server_transcode` | `false` | Optional bounded server-side HEIC/HEIF transcode (`heif-convert` / `magick`) |

### Phase 1 — Recycle Bin, Quotas, Duplicate Governance & Audit Log

| Route | Contract |
| --- | --- |
| `DELETE /api/images/:id`, `POST /api/images/bulk` (`action:"delete"`) | Moves owned items to Recycle Bin (`deleted_at`, `deleted_by`, `purge_after`) when `trash` enabled unless `?permanent=1` or `permanent:true`. Soft-deleted rows are excluded from public discovery, `/media/:id/:variant`, search, timeline, ZIP exports, and share links. |
| `GET /api/trash` | Authenticated browser/API user (`?q=&page=1&scope=mine|all`; `scope=all` requires `admin`). Returns `{items,page,pages,total,total_bytes,retention_days,scope}` with private `thumb_url` (`/api/trash/:id/thumb`). |
| `POST /api/trash/restore` | `{ids:[1..100]}` -> restores trashed items, clears missing album refs if deleted, re-syncs `images_fts`, records `image.restore` audit log. |
| `DELETE /api/trash/:id`, `DELETE /api/trash` | Permanently deletes trashed item(s), queues unreferenced objects in `storage_cleanup`, records `image.purge` / `trash.empty`. |
| `GET/HEAD /api/trash/:id/thumb` | Owner or admin read of trashed thumbnail only; never uses public `/media/`. |
| `GET /api/account/storage` | Personal quota, active/trash byte counts, `by_album`, `by_type`, `by_month`, `largest_files`, and `duplicate_groups`. |
| `GET /api/manage/storage` | Admin browser -> `{storage, analytics}` (totals, top users, duplicate groups, storage profile reference counts; no credentials/paths). |
| `POST /api/manage/storage/dedupe` | Admin browser + CSRF + `{sha256, user_id?, keep_id?}` -> safely merges duplicate rows for one owner, reassigns covers/tags/aliases/share links, queues physical deletion only if unreferenced. |
| `PATCH /api/manage/users/:id/quota` | Admin browser + CSRF + `{quota_bytes: null | >=0}` -> updates per-user storage cap and writes `user.quota_update` audit event. |
| `GET /api/manage/audit` | Admin browser -> `{items,actions,page,per_page,pages,total}` supporting `?action=&actor=&q=&page=&per_page=`. |

### Phase 2 — FTS5 Search, Timeline & Streaming ZIP Export

- `GET /api/search`: `type=images` queries `images_fts` (`tokenize='trigram'`) across `title`, `description`, `filename`, `tags_text`, `ai_caption`, and `ocr_text` (with indexed SQL `LIKE` fallback for 1–2 char queries), plus extended operators `camera:`, `mime:`, `panorama:`, and `album:`.
- `GET /api/timeline`: `?scope=public|mine&media=all|image|video|panorama&month=YYYY-MM&page=1&per_page=24` -> `{items,months,page,per_page,pages,total,scope,media,month}` ordered by `COALESCE(captured_at, created_at) DESC, id DESC`.
- `POST /api/export/zip`: `{album_id}` or `{image_ids:[...]}` (mutually exclusive) -> streams `application/zip` with `Content-Disposition: attachment`, enforcing `zip_export_max_files` / `zip_export_max_bytes` and per-item ACL checks.

### Phase 3 — Revocable Share Links, Scoped API Tokens & Webhooks

| Route | Contract |
| --- | --- |
| `GET/POST /api/shares` | Owner lists (`?target_type=&target_id=`) or creates share links `{target_type:"image"\|"album",target_id,label?,password?,allow_download?,expires_at?\|expires_in?}` -> `{share}` 201 (`token` unique random URL capability). |
| `PATCH/DELETE /api/shares/:id` | Owner updates `label`, `allow_download`, `password`/`clear_password`, `expires_at`/`expires_in`, `revoked:bool`, or permanently deletes share link. |
| `GET /api/s/:token` | Visitor read (`X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`); locked shares return `{locked:true,items:[],target:null}` with zero target/owner leaks. |
| `POST /api/s/:token/unlock` | Browser + CSRF + `{password}` unlocks share token in session (also aliased at `/api/shares/:token/unlock`). |
| `GET/HEAD /s/:token/media/:id/:variant` | Token-scoped media stream; rejects `?download=1` with `403` when `allow_download=0`; confines access strictly to target image or album images. |
| `GET/POST /api/keys` | Extended with `scopes` subset of `["upload","read","manage"]`, optional `album_id` pinning, `expires_days`/`expires_at`, and `last_used_at` / `last_used_ip`. `App::enforceApiScope()` enforces scopes on Bearer requests. |
| `GET/POST /api/manage/webhooks`, `PATCH/DELETE /api/manage/webhooks/:id` | Admin browser + CSRF; `provider` in `custom|feishu|telegram|discord`; `url` and `secret` encrypted via `Gallery\Secrets` (never returned in plaintext, only `url_masked` + `has_secret`); strict SSRF validation. |
| `POST /api/manage/webhooks/:id/test`, `GET /api/manage/webhooks/deliveries` | Enqueues `webhook.test` delivery (`201`) or inspects paginated delivery outbox (`?state=&webhook_id=&event=`). |

### Phase 4 — Capabilities, PWA & Companion CLI/MCP

- `GET /api/features` and `GET /api/session` include `media_capabilities` (`webp`, `avif`, `heic_server_transcode`, etc.) used to gate client compression options.
- `GET/HEAD /manifest.webmanifest` and `GET/HEAD /sw.js` served at webroot via `AssetDelivery::serveRootAsset()`; Service Worker caches `/assets/releases/*` immutable files only (never `/api/*` or `/media/*`) and forwards Web Share Target POST payloads cleanly into `/upload?shared=1`.
- Companion zero-dependency Node.js 22 CLI (`integrations/mcp-cli/pagenest-cli.mjs`) and STDIO MCP Server (`integrations/mcp-cli/pagenest-mcp.mjs`) expose `upload_image`, `search_images`, `list_albums`, and `create_share_link` over existing scoped Bearer APIs.

### Phase 5 — Optional Async AI Vision & Screenshot OCR (`ai_tagging`)

All `/api/manage/ai*` routes and `/api/images/:id/ai-analyze` return `403` when `ai_tagging` is `false` (default).

| Route | Contract |
| --- | --- |
| `GET /api/manage/ai` | Admin browser -> `{config:{endpoint_url,model,has_api_key,auto_on_upload,allow_loopback,tasks,timeout_seconds,configured}, stats:{pending,processing,done,failed,total,unanalyzed_images}, recent_jobs, available_tasks}`. Never returns plaintext API key. |
| `PATCH /api/manage/ai` | Admin browser + CSRF -> updates `endpoint_url`, `model`, encrypted `api_key` / `clear_api_key`, `auto_on_upload`, `allow_loopback`, `tasks` (subset of `["caption","tags","ocr"]`), `timeout_seconds` (`2..120`). Enforces SSRF policy (permanently blocks `169.254.169.254`, link-local, RFC1918, non-HTTP(S); permits `127.0.0.1` / `::1` / `localhost` only when `allow_loopback:true`). |
| `POST /api/manage/ai/backfill` | Admin browser + CSRF + `{limit?: 1..500, tasks?}` -> enqueues active unanalyzed image rows into `ai_jobs` without duplicating `pending`/`processing`/`done` items. |
| `GET /api/manage/ai/jobs` | Admin browser (`?page=&per_page=&state=&image_id=`) -> paginated `ai_jobs` records with sanitized errors. |
| `POST /api/images/:id/ai-analyze` | Enabled `ai_tagging` + logged-in owner or admin + CSRF + rate limit -> enqueues `ai_jobs` (`201`, or `200` with `already_queued:true` if already active). Rejects soft-deleted, expired, or non-image MIME items. |

- `imageView()` adds `captured_at`, `ai_caption`, and `ocr_text` (and `GET /api/images/:id` adds `ai_job` for owner/admin when `ai_tagging` is enabled).

### Schema 8 / 9 / 10 / 11 CLI Workers (`bin/`)

- `bin/migrate.php [--check | --backup-only | --execute] [--var=/abs/dir]` (supports `schema 7/8/9/10 → 11` verified backups and transactional upgrades)
- `bin/rebuild-search-index.php [--dry-run | --execute] [--var=/abs/dir]`
- `bin/rebuild-derivatives.php [--dry-run | --execute] [--limit=50] [--var=/abs/dir]` (Wave A legacy PNG → WebP derivative backfill)
- `bin/backfill-visual-index.php [--dry-run | --execute] [--limit=200] [--var=/abs/dir]` (Wave C GD dHash + 5-color palette backfill)
- `bin/storage-migrate.php --from=PROFILE --to=PROFILE [--batch=50] [--verify-sha256] [--delete-source] [--image=ID] [--dry-run | --execute] [--var=/abs/dir]` (Wave D resumable cross-profile migration)
- `bin/export-archive.php --out=/abs/dir [--user=USERNAME] [--include-trash] [--dry-run | --execute] [--var=/abs/dir]` (Wave D portable Takeout export)
- `bin/import-archive.php --in=/abs/dir --user=USERNAME [--dry-run | --execute] [--var=/abs/dir]` (Wave D idempotent Takeout import)
- `bin/webhook-deliver.php [--var=/abs/dir] [--limit=20] [--dry-run | --execute]`
- `bin/ai-worker.php [--var=/abs/dir] [--limit=10] [--dry-run | --execute]` (returns `{ok:true,enabled:false}` when `ai_tagging` is off; processes due jobs with 5-attempt exponential backoff and immediate `SearchIndex::syncImage()` FTS5 sync)

## Post-v3.0.0 Waves A–D Additions (`schema 8` → `schema 9`)

### Wave A (`v3.1.0`, `schema 8`) — WebP Derivatives, S3 SigV4, `ETag`/`304`, Share Hardening & Batch Tools
- **WebP Derivatives**: New uploads generate `.th.webp` (320px, q=82) and `.md.webp` (1280px, q=85) when GD supports WebP; existing `.png` rows stay readable and can be converted via `bin/rebuild-derivatives.php`.
- **S3 SigV4 Presigned Redirects & `ETag`/`304`**: `ObjectClient::presignedUrl()` supports `driver === 's3'` (`AWS4-HMAC-SHA256`, `response-content-disposition`, `response-cache-control`) alongside OSS V4; `MediaModule::stream()` emits weak `ETag` and honors `If-None-Match` (`304 Not Modified`) on non-Range GETs.
- **Share Hardening & Visitor ZIP**: `ShareLinks::resolveMediaTarget()` rejects `variant=original` with `403` for non-video images when `allow_download=0`; added `POST /api/s/:token/zip` for unlocked album shares with `allow_download=1`.
- **Extended Bulk, Search & Self-Dedupe**: `POST /api/images/bulk` adds `add_tags`, `remove_tags`, `replace_tags`, `category`, `sensitive`, and `ai_analyze`; `GET /api/images` unifies FTS5 for `?q=` and adds `sort=captured`; added `POST /api/account/storage/dedupe` scoped strictly to the authenticated owner.

### Wave B (`v3.2.0`, `schema 8`) — Canvas Editor, Video Poster Frame & Folder Albums
- **Custom Video Poster Frame (`POST /api/images/:id/video-poster`)**: Authenticated owner/admin supplies `{poster_at: number >= 0}`; extracts the exact frame using bounded `VideoService::extractFrameAt()`, regenerates `.th.webp`/`.md.webp`, swaps paths atomically, and queues old superseded derivative keys in `storage_cleanup`.
- **Native Canvas Image Editor & Recursive Folder Upload**: Client-side zero-dep `public/assets/ui/image-editor.js` (crop presets, rotate/flip, mosaic/redaction/annotations, Undo/Redo) and recursive directory drag-and-drop / `webkitdirectory` folder-to-nested-album upload flow.

### Wave C (`v3.3.0`, `schema 9`) — Visual Intelligence (dHash & Color), Favorites, Smart Albums & Manual Order
- **Schema 9 (`schema/009-v33/*.sql`, `Gallery\Schema9`)**: Additive columns `images.dhash`, `images.dhash_b0..b3`, `images.dominant_color`, `images.color_hue`, `images.palette_json`, `images.is_favorite`, `images.album_position`, `albums.default_sort`, and table `smart_albums`; feature flag `smart_albums => true`.
- **Color Search & Visual Similarity**:
  - `GET /api/search?type=images&q=color:<name|#RRGGBB>` powered by `Gallery\VisualIndex`.
  - `GET /api/images/:id/similar?threshold=0..24&limit=1..50` (ACL-enforced LSH 4×16-bit bucket lookup).
  - `GET /api/account/storage/near-duplicates` (owner) and `GET /api/manage/storage/near-duplicates` (admin).
- **Favorites**: `POST /api/images/:id/favorite` (`{favorite?: bool}` toggle/set, owner only); `favorite:1`/`favorite:0` operator on `/api/search` (owner scoped) and `GET /api/images?scope=mine&favorite=1`. `is_favorite` is emitted on `imageView()` strictly to the owner.
- **Smart Albums**: `GET/POST /api/smart-albums` and `GET/PATCH/DELETE /api/smart-albums/:id` dynamically evaluate validated `SearchQuery` + `VisibleImages::predicate()` on every read without bypassing ACLs.
- **Manual Album Ordering**: `PATCH /api/albums/:id/order` (`{image_ids:[1..500], set_default_sort?: bool}`) persists `images.album_position`; `albums.default_sort` supports `recent | oldest | captured | title | manual`, and `GET /api/images?album=:id` honors it by default.

### Wave D (`v3.4.0`, `schema 9`, Zero DDL) — Storage Migration, Portable Takeout & 9-Tool MCP Ecosystem
- **Resumable Storage Profile Migration (`bin/storage-migrate.php`)**: Never edits profile configs in place; migrates image variants and ready `retained_media_assets` across distinct profiles (`local ↔ oss ↔ s3/r2`), verifies SHA-256 (`--verify-sha256`) and target byte sizes (plus private ACL verification on remote uploads), commits `storage_profile`/`storage_fingerprint` atomically per image inside `BEGIN IMMEDIATE`, and queues unreferenced source keys in `storage_cleanup` **only after commit** when `--delete-source` is specified.
- **Portable Takeout Archive (`bin/export-archive.php`, `bin/import-archive.php`)**: Exports `format: "pagenest-takeout-v1"` `manifest.json` (`0600`) + SHA-256-verified originals under `<out>/media/` (`0700`/`0600`), excluding all secrets/hashes/internal storage paths. Imports idempotently into an existing target user with strict containment/symlink/SHA-256 validation, topological nested-album creation, tags/categories/smart albums, `is_favorite`/`album_position`/`ai_caption`/`ocr_text`/visual index restoration, and immediate `SearchIndex::syncImage()` FTS5 updates.
- **Zero-Dependency Node.js 22 CLI & 9-Tool MCP Server (`integrations/mcp-cli/`)**: Exposes `upload_image`, `search_images` (documenting `color:`, `favorite:`, `camera:`, `mime:`, `panorama:`, `album:`, etc.), `get_image`, `update_image`, `delete_image`, `list_albums`, `create_album`, `create_share_link`, and `trigger_ai_analyze` (`enabled: false` structured notice when `ai_tagging` is off), plus matching CLI commands (`get`, `update`, `delete`, `albums create`, `ai analyze`).

## Post-v3.0.0 Waves E–G Additions (`schema 9` → `schema 10`)

### Wave E (`v3.5.0`, `schema 9`, Zero DDL) — Slideshow, Split Compare, Blog Embeds & Accent Themes
- **Ambient Slideshow & Curtain-Split Compare**: Client-side zero-dep `public/assets/ui/slideshow.js` (`p` shortcut, crossfade, Ken Burns, shuffle, `prefers-reduced-motion`) and `public/assets/ui/compare-viewer.js` (`#compare-dialog` vertical curtain slider + side-by-side metadata diff + Recycle Bin action).
- **Frameless Blog Embed Widgets (`embed_widgets => true`)**:
  - `GET/HEAD /embed/album/:id` and `GET/HEAD /embed/s/:token` supporting `?theme=auto|light|dark&layout=justified|grid|strip&cols=2..6&caption=1|0&limit=1..48`.
  - Removes `X-Frame-Options` and emits `frame-ancestors *` strictly ONLY on `200 OK` responses from `/embed/*`. All other routes and error responses retain `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
  - Public/unlisted password-free albums and shares only; `script-src` and `style-src` stay strictly `'self'`; share modals include a 1-click `<iframe>` snippet generator.
- **Editorial Accent Theme Customizer**: `GET/HEAD /api/theme.css?a=<6hex>` serves dynamically computed WCAG AA contrast-guarded CSS custom properties; `/manage/display` persists curated presets (`forest`, `terracotta`, `slate`, `olive`, `plum`) or custom hex in `site_settings` (`site.display`), injected FOUC-free in `App.php`.

### Wave F (`v3.6.0`, `schema 10`) — Privacy-First Opt-In GPS Map, EXIF Scrubber & Photo Gear Stats
- **Schema 10 (`schema/010-v36/10-privacy-gps.sql`, `Gallery\Schema10`)**: Additive columns `images.gps_lat REAL`, `images.gps_lng REAL`, `users.store_location INTEGER NOT NULL DEFAULT 0`, and index `images_user_gps`; feature flag `photo_map => true`.
- **Opt-In TIFF GPS Parsing & Preferences**: `PATCH /api/account/media-preferences` accepts `store_location: bool` (defaults to `false`). Pure PHP TIFF GPS IFD (`0x8825`, `II`/`MM`) parsing runs only when `store_location=true` and `exif_mode='preserve'`. `gps_lat`/`gps_lng` are never stored in `exif_json` and never exposed on public `imageView()`, share links, `/embed/*`, or `/oembed`; owner `imageView()` emits boolean `has_location` only.
- **Retroactive EXIF/GPS Scrubber**: `POST /api/images/:id/strip-exif` and `POST /api/images/bulk` (`action: "strip_exif"`) losslessly remove APP1/GPS/IPTC/COM/trailing metadata from static image originals, protect shared `original_path` siblings, recompute `sha256`/`size`, clear `exif_json`/`gps_lat`/`gps_lng`/`captured_at`, and write `AuditLog` (`image.strip_exif`).
- **Offline SVG Footprints Map**: `GET /api/map/points?year=YYYY&camera=&grid=0.25..30` (requires `photo_map` and owner login; `401` for guests) returns clustered coordinates with zero external tile calls; rendered at `/map` via embedded self-hosted SVG continent paths.
- **Photography EXIF & Camera Gear Analytics**: `GET /api/account/photo-stats` (owner login) returns `totals`, Top 10 `cameras`, `focal_lengths`, `apertures`, `isos`, 12-month `monthly` activity, and `formats`, rendered at `/settings/stats` with zero-dep inline SVG charts.

### Wave G (`v3.7.0`, `schema 10`, Zero DDL) — Public RSS/Atom Feeds & Batch Link Exporter
- **Feature Flag & Reserved Route**: `config/features.php` `'rss_feeds' => true`; `'feed.xml'` added to `SiteRoutes::RESERVED`.
- **Public Atom 1.0 Discovery Feeds (`src/Modules/FeedModule.php`)**:
  - `GET/HEAD /feed.xml` (site-wide latest 50 public items) and `GET/HEAD /user/:username/feed.xml` (public user portfolio feed, latest 50 items).
  - Returns `403` when `rss_feeds` is disabled, `405` for non-GET/HEAD, and `404` when `APP_SITE_PRIVATE=1` or target user has `profile_private=1`, `content_blocked=1`, or `status <> 'active'`.
  - Strictly session-independent SQL + ancestor album validation: only `visibility='public'`, `moderation_status='approved'`, `deleted_at IS NULL`, `sensitive=0`, unexpired, active unblocked owner, and public password-free album chains are included. `gps_lat`, `gps_lng`, and `exif_json` are never selected or emitted.
  - Emits `Content-Type: application/atom+xml; charset=utf-8`, `Cache-Control: public, max-age=60`, weak `ETag` supporting `If-None-Match` (`304 Not Modified`), `ENT_XML1` escaping with illegal XML control-character stripping, and `<link rel="enclosure">` pointing to `medium` previews.
  - `GET /api/users/:username` adds additive `feed_url` (`"/user/<username>/feed.xml"` when publicly discoverable, otherwise `null`). Public HTML shells inject `<link rel="alternate" type="application/atom+xml" title="..." href="/feed.xml">` only when `rss_feeds` is enabled and `APP_SITE_PRIVATE=0`.
- **Multi-Format Batch Link Exporter (`public/assets/ui/bulk-export-links.js`)**: Pure client-side `<dialog id="bulk-links-dialog">` launched from `#bulk-toolbar` (`#bulk-export-links-btn`), exporting selected items as Direct URL, Markdown, HTML `<img>` (`loading="lazy"`, safe attribute escaping), BBCode, pretty JSON, or RFC 4180 CSV across `original` / `medium` / `thumb` / `viewer` URL variants with copy and `.txt`/`.json`/`.csv` download.

## Post-v3.0.0 Waves H–J Additions (`schema 10` → `schema 11`, `v3.1.0`)

### Wave H (`v3.8`, `schema 10`, Zero DDL) — Diagnostics, Tag Hygiene & Upload Preflight
- **System Diagnostics (`/manage/diagnostics`)**: Admin browser-only `GET /api/manage/diagnostics` (PHP runtime/extensions, codec probes, SQLite DB/`-wal`/`-shm` sizes, `var_dir` free disk, queue depths across `storage_cleanup`, `webhook_deliveries`, `ai_jobs`, `account_mail_outbox`, `upload_jobs`) and `POST /api/manage/diagnostics/check` (read-only `PRAGMA quick_check` + `StatsRepair::inspect()`, `AuditLog`: `diagnostics.check`).
- **Tag Merge & Orphan Pruning**: Admin transactional `POST /api/tags/merge` (`{source_ids[], target_id}` -> merges `image_tags`, `album_tags`, `user_tags`, runs `SearchIndex::syncMany()`, records `tag.merge`) and `POST /api/tags/prune-unused` (records `tag.prune_unused`).
- **Zero-Byte Upload Preflight**: Rate-limited `POST /api/uploads/preflight` (`{hashes:[{sha256,size}]}`, max 50) returns owned matching image IDs so duplicate uploads skip transfer; `ChunkUploads::create()` honors configured `max_upload_bytes` (capped at `256 MiB`).

### Wave I (`v3.9`, `schema 11`) — Client Proofing, Write-Only Drop Links & Share Insights
- **Unified `schema 11` (`schema/011-v39/001-proofing-drops-sessions.sql`, `Gallery\Schema11`)**: Adds `share_links.{allow_proofing,proofing_max_picks,watermark_mode,watermark_text}`, `share_proofing_picks`, `drop_links`, `share_daily_stats`, and `user_sessions`.
- **Client Proofing (`client_proofing => true`)**:
  - `POST /api/s/:token/proofing` (anonymous visitor session + signed HttpOnly cookie + CSRF + rate limit): `{image_id, picked?, rating?: 0..5, comment?, client_label?}`; emits webhook `share.proofing_updated`.
  - Owner endpoints: `GET /api/shares/:id/proofing`, `POST /api/shares/:id/proofing/save-album`, `POST /api/shares/:id/proofing/zip` (`zip_export => true`).
- **Collaborative Write-Only Drop Links (`drop_links => true`)**:
  - Owner endpoints: `GET/POST /api/drops`, `PATCH/DELETE /api/drops/:id`.
  - Public write-only endpoints (`noindex`, `no-referrer`, zero read access to album contents): `GET /api/drop/:token`, `POST /api/drop/:token/unlock`, `POST /api/drop/:token/upload` (enforces caps, quota, rate limits, default `require_moderation = 1`).
- **Zero-Tracker Daily Share Insights**: `GET /api/shares/:id/insights?days=7..90` returns UTC daily aggregate `views`/`downloads` (zero IPs/fingerprints).

### Wave J (`v4.0`, `schema 11`, Zero New DDL) — Active Sessions & Non-Destructive Share Watermarks
- **Active Sessions & Device Control (`Gallery\UserSessions`, `Gallery\Modules\SessionsModule`)**:
  - All endpoints require `accounts => true`, browser session auth (Bearer API keys rejected with `400`), and CSRF on mutations (`403`).
  - `GET /api/account/sessions`: lists active non-expired, non-revoked sessions ordered by `is_current DESC, last_seen_at DESC` with `id, device_label, os, browser, ip_address, user_agent, created_at, last_seen_at, expires_at, is_current` (never exposes `session_hash`), plus `active_api_keys_count`.
  - `DELETE /api/account/sessions/:id`: revokes one owned session (`404` for other users or missing; logs out caller if revoking self); `AuditLog`: `session.revoke`.
  - `POST /api/account/sessions/revoke-others`: revokes all other active sessions without resetting password or signing out caller -> `{ok, revoked_count}`; `AuditLog`: `session.revoke_others`.
  - `POST /api/account/api-keys/revoke-all`: deletes all API keys owned by caller -> `{ok, revoked_count}`; `AuditLog`: `api_key.revoke_all`.
  - `bin/media-expiry.php` (`MediaExpiry::run()`) reports and purges expired or >30-day revoked `user_sessions` (`purged_sessions`) and >14-day watermark cache files (`purged_watermark_cache`).
- **Non-Destructive Per-Share Watermarks (`Gallery\ShareWatermark`)**:
  - `POST /api/shares` and `PATCH /api/shares/:id` accept `watermark_mode` (`none|corner|tiled`; invalid -> `422`; non-`none` when `watermarks` is disabled -> `403`) and `watermark_text` (trimmed `<= 48` chars; longer -> `422`).
  - `GET /api/shares` returns `watermark_mode` and `watermark_text`; `GET /api/s/:token` returns `share.watermark_mode` without leaking internal paths.
  - `GET|HEAD /s/:token/media/:id/medium` dynamically applies `corner` or `tiled` GD watermark strictly for static `JPEG`/`PNG`/`WebP` images (videos and GIFs pass through), skips OSS/S3 presigned redirects, stores bounded cache in `var_dir/cache/wm/` (max 250 files / 128 MiB), emits `ETag` + `If-None-Match` (`304 Not Modified`) with `Cache-Control: private, no-cache, must-revalidate` and `X-Content-Type-Options: nosniff`, and never mutates stored `original`/`medium`/`thumb` files.

## Post-v3.1.0 Wave K Additions (`schema 11`, Zero DDL)

- **Search Operator `lens:`**: `SearchQuery` and `SearchModule` support parameterized `lens:` matching against `exif_json.lens_model` (only when `exif_mode='preserve'`), usable on `/search/images` and Smart Albums.
- **Dead-Letter Queue Retry**:
  - `POST /api/manage/webhooks/deliveries/:id/retry`: Admin browser + CSRF + `webhooks` feature flag; resets delivery to `state='pending'`, `attempts=0`, `next_attempt_at=now`, `last_error=''`, `sent_at=NULL` (`404` if missing; `AuditLog`: `webhook.retry`).
  - `POST /api/manage/diagnostics/retry-queue`: Admin browser + CSRF with `{ "queue": "webhook_deliveries" | "ai_jobs" | "storage_cleanup" }` (invalid -> `422`); resets matching failed rows to pending (`AuditLog`: `diagnostics.retry_queue`) -> `{ ok, queue, requeued_count }`.
- **Audit Log Streaming Export**:
  - `GET /api/manage/audit/export?format=csv|json`: Admin browser-only streaming export reusing `action`, `actor`, and `q` filters (bounded at 10,000 rows; invalid format -> `422`). CSV output uses RFC 4180 quoting and neutralizes formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) with a leading single quote `'`.
- **Online Hot SQLite Backup**:
  - `POST /api/manage/diagnostics/backup`: Admin browser + CSRF + rate-limited (`5/hr`); generates temporary `VACUUM INTO` snapshot in `var_dir/tmp/`, verifies `PRAGMA quick_check`, logs `diagnostics.backup`, streams `application/vnd.sqlite3` with `Cache-Control: no-store`, and unlinks all temp files inside `finally`.
- **Upload Preflight Bearer Auth**:
  - `POST /api/uploads/preflight` explicitly enforces `upload` API key scope (`403` for read-only tokens) while continuing to require CSRF on cookie-authenticated browser sessions.

## Post-v3.1.0 Waves L–M Additions (`schema 11` → `schema 12`, `v3.2.0`)

### Wave L (`feat/v3.2-culling-portfolio`, Unified `schema 12`) — Owner Culling, Portfolio Showcase & Batch Rename
- **Unified `schema 12` (`schema/012-v42/001-culling-portfolio-governance.sql`, `Gallery\Schema12`)**: Adds `images.{rating,cull_flag,license}`, `albums.{is_featured,cover_focal_x,cover_focal_y}`, `users.{portfolio_layout,social_links_json}`, `share_links.{max_views,max_downloads,download_count}`, `invite_codes`, and `user_passkeys`.
- **Owner Culling & Licensing**: Private `rating` (`0..5`) and `cull_flag` (`none|pick|reject`) via `PATCH /api/images/:id` and `POST /api/images/bulk` (`rating:`/`flag:` `SearchQuery` operators); allowlisted `license` emitted in Lightbox, `/s/:token`, and Atom `<rights>`.
- **Portfolio Showcase & Batch Rename**: Featured albums (`is_featured`), cover focal points (`cover_focal_x/y`), `portfolio_layout`, up to 5 validated HTTPS `social_links`, and `action: 'rename'` pattern renaming (`{n}`, `{n:03}`, `{date}`, `{title}`, `{camera}`).

### Wave M (`feat/v3.2-governance-passkeys`, `schema 12`, Zero DDL) — Governance, Passkeys, OIDC & Burn-After-Read Shares
- **Registration Governance & Invite Codes (`invite_codes => true`, `Gallery\InviteCodes`, `Gallery\Modules\InvitesModule`)**:
  - `site_settings` key `auth.registration_mode` (`open|invite_only|closed`, default `'open'`) exposed in `GET /api/site` & `GET /api/auth/providers` and updated via `PATCH /api/manage/settings` (`422` invalid).
  - Admin browser-only CSRF-protected endpoints: `GET /api/manage/invites`, `POST /api/manage/invites` (`201 {code, invite}`, plaintext returned once; stores SHA-256 `code_hash` + `code_prefix`), `DELETE /api/manage/invites/:id` (revokes invite, `404` missing).
  - `POST /api/auth/register` rejects `403` when `closed`, atomically redeems `invite_code` inside `BEGIN IMMEDIATE` when `invite_only`, applies `default_quota_bytes` to `users.quota_bytes`, and emits webhook `invite.redeemed`. `OAuthModule` auto-registration enforces `closed`/`invite_only` while linked users keep signing in.
- **Passkeys / WebAuthn (`passkeys => true`, `Gallery\WebAuthn`, `Gallery\Modules\PasskeyModule`)**:
  - User browser-only endpoints: `GET /api/account/passkeys`, `POST /api/account/passkeys/register/options` (max 10/user), `POST /api/account/passkeys/register/verify` (`201`, `AuditLog`: `auth.passkey_added`, Webhook: `auth.passkey_added`), `PATCH /api/account/passkeys/:id`, `DELETE /api/account/passkeys/:id` (`404` cross-user).
  - Passwordless sign-in endpoints (browser + CSRF + rate limits): `POST /api/auth/passkey/options`, `POST /api/auth/passkey/verify` (strict bounded CBOR + ES256/RS256 `openssl_verify()` + clone `signCount` rollback guard + `session_regenerate_id(true)` + `UserSessions::recordCurrent()`).
- **Generic OIDC SSO (`oidc_login => false` by default, `Gallery\OidcCredentials`, `Gallery\OidcClient`)**:
  - `GET /api/auth/providers` returns `oidc: { enabled, configured, name }` and `registration_mode`.
  - Endpoints: `POST /api/auth/oidc/start`, `GET /auth/oidc/callback`, `DELETE /api/account/connections/oidc` (reusing `oauth_accounts` with `provider='oidc'` and PKCE S256).
- **Burn-After-Read & Download Caps (`share_links`)**:
  - `POST /api/shares` and `PATCH /api/shares/:id` accept `max_views` (`0..100000`, `1` = burn-after-read) and `max_downloads` (`0..100000`).
  - `GET /api/s/:token` (`page=1`) atomically checks and increments `view_count`, returning `410` when exhausted; media preview endpoints (`/thumb`, `/medium`) remain intact for the first view. `/s/:token/media/:id/original` downloads and `POST /api/s/:token/zip` atomically enforce `max_downloads` (`410` when exhausted).
- **Security Webhook Events**: Added `auth.passkey_added`, `invite.redeemed`, and `share.limit_reached` to `Webhooks::EVENTS`.
