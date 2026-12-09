# UX14 local interaction checks

These checks connect only to an already-running, independent UX14 synthetic service at `http://127.0.0.1:18814`. They do not initialize a database, start or stop a server, deploy, read production credentials, or call cloud/mail/OAuth integrations. The helper rejects other ports, source roots outside `/tmp/img-wzf-ux14*`, fixtures outside `/tmp/ux14-*`, and output outside `/tmp/evidence/validation/ux14/`.

## Supply an independent fixture service

The fixture uses the existing [`../ux12-fixture.php`](../ux12-fixture.php) generator with a complete application source tree (including schema), then reduces the synthetic album index to8 albums. Use240 image rows for a primary album containing80 entries and enough pages for boundary checks. The source-only prepared environment is `/tmp/img-wzf-ux14`; its runtime descriptor is `/tmp/ux14-qa/runtime/fixture.json` at0600, with `synthetic_only:true`, explicit fake account IDs and format `ux14-synthetic-fixture-v1`. The tests also understand the original generator's `ux12-synthetic-fixture-v1` descriptor.

Clear all inherited `APP_*` and proxy variables before starting the fixture service; configure local storage, no integration credentials and disabled external capabilities explicitly. Never reuse a production runtime. This repository does not include a fixture descriptor or credentials.

**Seeded images share their generated JPEG files. Never API-delete a seeded image or populated seeded album.** The round tests use queue-only files and local failure injection; Round04 also holds a real local upload response while injecting progress events and deletes only its separately verified new image; if adding a mutation scenario, upload a new uniquely named media with duplicate reuse disabled and delete only a separately verified returned test ID.

## Run a round

```sh
node tests/ux14/round01.mjs
node tests/ux14/round02.mjs
node tests/ux14/round10.mjs  # all ten frozen round checks are included
node tests/ux14/browser.mjs --round final --views nav,profile,album,albums,viewer,upload
```

Run with the permissions needed for local networking/Chromium. Each round uses its relative `./ux14-check-lib.mjs` import. The helper removes all case variants of HTTP_PROXY, HTTPS_PROXY and ALL_PROXY before importing Playwright; both NO_PROXY variants are `*`, and Chromium uses `--no-proxy-server`. Other HTTP(S) origins are blocked and fail the test. Request interception is for isolation and injected failures, **not a browser-cache/WAN speed measurement**.

Every report includes actual interaction assertions, four source-file fingerprints before/after (app.js, search-ui.js, style.css, shell.html), geometry, JS errors, blocked origins and the fetched main module SHA. The test fails if source changes during capture or a stale asset manifest serves a different app.js. Login must return the exact fake fixture user ID. Only the context's own session file is removed, after closing browser and context; no session-directory sweep occurs. The global visual harness also checks the native lightbox retains gallery node, route and scroll with0 additional API reads when closed.

Round02's final empty-queue expectation targets the visible, focused `#upload-choose` button, which was introduced in round03. The original earlier intermediate report remains a record of its own round's source; this persistent test targets the final UI.

## Settings

| Environment | CLI | Default / restriction |
|---|---|---|
| `UX14_ROOT` | `--root` | `/tmp/img-wzf-ux14`; only independent UX14 tmp stages |
| `UX14_BASE_URL` | `--base` | `http://127.0.0.1:18814`; exact loopback origin only |
| `UX14_FIXTURE` | `--fixture` | `/tmp/ux14-qa/runtime/fixture.json`; private0600 descriptor under UX14 tmp runtime |
| `UX14_OUTPUT_DIR` | `--output` | Exact output directory under `/tmp/evidence/validation/ux14/` |
| `UX14_OUTPUT_ROOT` | — | `/tmp/evidence/validation/ux14`; round labels create subdirectories |
| `UX14_ROUND` | `--round` | `round-NN` or `review` |
| `PLAYWRIGHT_CORE_PATH` | — | Existing absolute REA Playwright-core installation; override with a local absolute path if needed |
| `BROWSER_BIN` | — | Existing Chromium1193 headless-shell; override with a local absolute executable |

Outputs are `report.json` and `after.png`; failure saves `failure.png`. The final visual harness captures13 desktop/mobile states from6 flow groups. It is supplementary and does not itself count as10 source-edit rounds. Test evidence uses only synthetic content. Do not publish fixture.json, server state/logs, cookies or integration files.

No test here stops the shared18814 service. The release operator must use the guarded controller's PID/UID/cwd/runtime/port validation to stop only that service after all checks; production18771 and other sites are excluded.
