# Pro15 focused regression checks

These tests preserve the ten independent Pro optimization rounds. They use synthetic state only. No test in this directory accepts a production runtime or a production service origin. Browser checks connect only to the already-running `http://127.0.0.1:18815` fixture rooted at `/tmp/img-wzf-pro15`; backend R5/R6 start their own random-loopback service and fresh temporary database.

## Existing fixture

Use the included `qa-server.py` guarded controller (`python3 tests/pro15/qa-server.py start --root /tmp/img-wzf-pro15`) to provide a fresh `/tmp/pro15-qa/runtime`. The source tree must be complete, including `schema/`, and its fixture descriptor must be private0600 with `format:pro15-synthetic-fixture-v1` and `synthetic_only:true`.

The prepared fixture has240 image rows,8 albums and3 fake roles (`admin`, `manager`, ordinary member). The primary album has80 images, exactly25 of which are pending with titles `Pro15 Review 01` through `Pro15 Review 25`; their IDs are in `fixture.pending_ids`. `pro15-moderation-fixture.mjs` validates the runtime, owner and title before restoring only those25 synthetic statuses around R3/R4.

**Seed rows share60 generated physical JPEG files. Never API-delete a seeded image or populated seeded album.** Moderation checks change and restore statuses only. Any future deletion case must first upload a uniquely named independent file with duplicate reuse disabled and verify the returned ID before deleting it.

The controller clears inherited application/integration settings and proxies, uses local storage, and installs only fake CAPTCHA placeholders. Its temporary PHP service disables curl/socket/mail transports and URL fopen. A required fake proof cannot cause a real provider request: server verification fails closed503 in that environment. This is not successful real provider verification.

The browser helper also clears all case variants of HTTP_PROXY/HTTPS_PROXY/ALL_PROXY, sets both NO_PROXY forms to `*`, and aborts outside requests unless explicitly fulfilled by its fixed-provider mock registry. Allowed mock requests are counted separately and never call `route.fetch` externally. R2's CAPTCHA SDK and R10's pending analytics fetches are local simulation/failure injection, **not real third-party validation, traffic or timing benchmarks**.

## Run the frozen checks

From the temporary stage root:

```sh
node tests/pro15/round01.mjs
node tests/pro15/round02.mjs
node tests/pro15/round03.mjs
node tests/pro15/round04.mjs
python3 tests/pro15/pro15-network-self-lockout.py
python3 tests/pro15/pro15-login-quota.py
node tests/pro15/round07.mjs
node tests/pro15/round08.mjs
node tests/pro15/round09.mjs
node tests/pro15/round10.mjs
```

R5 and R6 are the two Python regressions rather than placeholder browser rounds. Their default source is `Path(__file__).resolve().parents[2]`, the project root from this nested directory; a run from a saved production checkout must explicitly select an independent Pro15 temporary copy with `--root`. Both reject non-Pro15 temporary source paths, including `/home/.../replacement` and `/www/...` production paths. Neither accepts an existing runtime. Each creates, verifies and removes its own temporary service/database. R6 additionally disables curl/socket/mail in its own PHP process; R5 clears all integration credential settings and invokes the repository's fresh HTTP-test service.

`pro15-check-lib.mjs` takes all normal browser checks through `checkRound(number, async(context) => ...)` and verifies the fake administrator ID/role. `createActor` offers isolated fake member/manager contexts for permission counterexamples. It records every active JS/CSS source below `public/assets` and `shell.html`, ignores immutable `releases`, rejects source edits during capture and confirms the served main module matches source. It checks horizontal overflow, JavaScript errors and unmocked external requests, then reclaims its own contexts' sessions.

Before each browser round, the helper validates the synthetic descriptor and clears only `/tmp/pro15-qa/runtime/gallery.sqlite`'s `rate_limits`. This prevents repeated QA setup logins from exhausting the real ten-attempt login limit across many rounds. It does not change product quotas or touch production. R5/R6 test actual quota behavior in their separately created databases, without this browser-harness reset.

Browser configuration uses `PRO15_ROOT`, `PRO15_BASE_URL`, `PRO15_FIXTURE`, `PRO15_OUTPUT_DIR`, `PRO15_OUTPUT_ROOT`, `PRO15_ROUND`, `PLAYWRIGHT_CORE_PATH`, `BROWSER_BIN`. CLI accepts `--root`, `--base`, `--fixture`, `--output`, `--round`. Guards remain strict: only the independent Pro15 `/tmp` stage/runtime, exact18815 origin and `/tmp/evidence/validation/pro15/*` outputs are permitted. R10 screenshots follow the chosen `config.output` alongside its report so alternate replay output does not overwrite the original capture.

Use a fresh output label for replays. Reports/screenshots must contain only synthetic content; never copy fixture credentials, cookies, server state/log or integration placeholders into public evidence. Routing and fetch injection disable normal cache measurement and do not establish WAN speed or real analytics-provider delivery.

## Related compatibility regressions

`../pro-ui9.mjs` retains preferred-route, route-version, delayed-generation and failed-proof assertions and additionally checks that reopening the upload on the same route but a new dialog generation creates a new challenge. Its fake DOM models only operations actually required by the current mount helper.

`../browser-pro9.mjs` and `../pro-presentation-browser9.mjs` reopen the real `#cookie-settings` entry after a saved choice before changing analytics preferences. They retain event payload, permission, anonymized route, revocation and no-external-script assertions. The integration browser's own PHP server has outbound curl/socket/mail transports disabled; its SDK and statistics responses are explicitly fulfilled locally. These regressions use independent environments and must not be pointed at the shared18815 service.

## Cleanup

The browser helper cleans only sessions it created, and policy-changing rounds restore their previous synthetic settings in `finally`. The shared18815 service remains for the operator's guarded stop after all rounds. Never use `killall`, stop production18771 or remove real media. Only after PID/UID/cwd/runtime/port validation and stopped-service proof may the whole owned `/tmp/pro15-qa` fixture be removed.


Final review helpers: `node tests/pro15/review-recovery.mjs --round review-recovery` covers a failed new review-list GET with explicit retry instead of stale approval controls; `node tests/pro15/final-review.mjs --round final-reviewed` captures five Pro admin flows at desktop/mobile widths. They are supplementary and do not count as additional development rounds. The included controller must stop the owned18815 service before removing the all-synthetic runtime.
