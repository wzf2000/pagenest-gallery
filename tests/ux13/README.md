# UX13 interaction reviews

These scripts preserve the locally verified UX rounds. They connect to an **already running independent loopback fixture service**. They do not start a server, initialize a database, load integration credentials, deploy code, connect to production, or access cloud storage/mail.

`ux13-check-lib.mjs` clears all case variants of `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` before importing Playwright. Both `NO_PROXY` variants are `*`; Chromium also uses `--no-proxy-server`. HTTP(S) requests outside the configured origin are aborted and cause review failure. Request interception is for isolation/failure scenarios; these scripts **do not measure the browser HTTP cache or WAN performance**.

## Provide a fixture first

The existing repository generator is [`../ux12-fixture.php`](../ux12-fixture.php). From the project root, an example of its explicit local generation step is:

```sh
php tests/ux12-fixture.php \
  --root "$PWD" --runtime /tmp/ux13-local/runtime --images=240
```

The runtime must be fresh and under `/tmp`. Keep its `fixture.json` at mode0600. The generator emits `ux12-synthetic-fixture-v1`; the hand-curated8-album variant emits `ux13-synthetic-fixture-v1`. Both require `synthetic_only:true` and known fake user/image/album IDs. Use240 images: Round10 navigates a third primary-album page, which a120-image fixture does not supply.

Run a separate development server with that runtime, loopback base URL, **local** storage, email confirmation disabled for fake users, and no mail/OAuth/captcha/remote-upload integration credentials. Clear inherited `APP_*` and proxy configuration before setting that synthetic environment. The server must use the complete source tree including `schema/`. Do not point it at any production runtime.

**Seeded images share60 underlying synthetic files. Do not delete a seeded image through the API:** doing so may remove files used by other fixture rows. These round scripts never delete seed media. Round9 temporarily edits an album title and restores it in `finally`; Round11 also uploads one separately named local JPEG and deletes only that returned test media in `finally`; it explicitly disables duplicate reuse and refuses cleanup of a returned seed filename. Other rounds use queue-only files or intercepted local failures. For a deletion/upload-specific scenario, create a separate new synthetic media ID or regenerate the whole isolated fixture.

## Configuration

| Environment | CLI equivalent | Meaning |
|---|---|---|
| `UX13_FIXTURE` | `--fixture` | Absolute mode0600 descriptor under `/tmp`; must match its `runtime` parent. Default `/tmp/ux13-qa/runtime/fixture.json`. |
| `UX13_BASE_URL` | `--base` | `http://127.0.0.1:<port>` for the fixture service. Ports18000–19999; production18771 is rejected. Default18813. |
| `UX13_ROOT` | `--root` | Source tree used by the fixture server. Default is this repository, resolved relative to the helper. |
| `UX13_OUTPUT_DIR` | `--output` | Exact output directory for one invocation. Do not reuse it for multiple rounds unless overwriting is intentional. |
| `UX13_OUTPUT_ROOT` | — | Parent output directory; default `/tmp/evidence/validation/ux13/reusable`. Each round gets a separate subdirectory. |
| `UX13_ROUND` | `--round` | Optional output label; the default is the fixed round number or `review` for the visual harness. |
| `PLAYWRIGHT_CORE_PATH` | — | Absolute local `playwright-core/index.mjs`; defaults to this host's existing REA dependency. Set it on other hosts. |
| `BROWSER_BIN` | — | Absolute local Chromium executable; defaults to the existing1193 headless-shell in the user's Playwright cache. |

CLI values take precedence over environment values. The runtime, descriptor and its ancestors cannot be symlinked into another location. Login must return the descriptor's synthetic user ID before an interaction runs. Output cannot overwrite the fixture runtime, a production runtime or a `/www/wwwroot/` web root. Sessions created by each test are removed only from its verified synthetic runtime.

Example against a separately started fixture service:

```sh
export UX13_FIXTURE=/tmp/ux13-local/runtime/fixture.json
export UX13_BASE_URL=http://127.0.0.1:18813
export UX13_ROOT="$PWD"
export UX13_OUTPUT_ROOT=/tmp/ux13-results
node tests/ux13/round02.mjs
node tests/ux13/round05.mjs
```

No script installs dependencies or downloads a browser. Set the two local dependency paths above when using another machine.

## Reviews

| Script | Verified interaction |
|---|---|
| `browser.mjs --views nav` | Mobile navigation/current-page markers, accessible upload trigger and Escape focus return (Round1). |
| `round02.mjs` | Search clear, outside dismissal, Escape and submitting the preserved keyword. |
| `round03.mjs` | Client file-selection feedback for mixed MIME, size and empty-file cases; queue only, no upload. |
| `round04.mjs` | Deliberate discard/continue decisions preserve the selected file and privacy option. |
| `round05.mjs` | Failed tile and viewer previews recover through their local retry controls. |
| `round06.mjs` | Whole-card selection, Space/Enter and reachable mobile bulk actions. |
| `round07.mjs` | Exact viewer position across pages, keyboard information tabs and44px mobile controls. |
| `round08.mjs` | Clipboard fallback, local success feedback and selected readonly text when all copy methods fail. |
| `round09.mjs` | Compact phone profile, retained biography, long album title and consistent cover captions. |
| `round10.mjs` | Empty-search recovery, route retry, pagination focus and filtered search-viewer context. |
| `round11.mjs` | Permanent preview failure remains navigable; keyboard retry restores useful focus; mobile toast and40px selection controls do not overlap; rejected follow-up file selection preserves completed upload results. |

`browser.mjs` also accepts `--views nav,profile,album,albums,viewer,upload`. It captures desktop1440 and phone390 views, checks visible image decoding, records source hashes and verifies that the served main module matches the inspected source. It does not submit queued uploads. Freeze the source during a round; `source_changed_during_capture:true` means its screenshots are inspection material rather than stable round acceptance.

An old generated asset manifest can keep serving an immutable previous build while source is edited. During development, remove/rebuild that manifest explicitly before reviewing. For final acceptance, build the frozen release and run the focused interaction against it. The visual harness detects a stale served main-module hash.

These are persistent interaction checks, not a substitute for the user's separate development rounds. Keep original round receipts and screenshots; do not present replaying these checks as additional product changes.
