# Test Suite

## Running CI Checks

```sh
# Fast core suite (PHP lint, JS ESM syntax, Python syntax, core unit & integration tests, static asset build)
./scripts/run-ci-tests.sh

# Extended headless regression suite (used by GitHub Actions CI & Release workflows)
./scripts/run-ci-tests.sh --full
```

Set `PHP_BIN` if your PHP 8.2 binary is not on `PATH` (for example `PHP_BIN=/usr/bin/php8.2 ./scripts/run-ci-tests.sh --full`).

## UX v2 Browser E2E Verification Suite

Run the standalone Playwright end-to-end suite covering all 5 UX v2 surfaces across `1440×900`, `1024×768`, and `390×844` viewports in Light and Dark themes:

```sh
# Auto-discovers PHP, playwright-core, and Chromium (or set PHP_BIN / PLAYWRIGHT_CORE_PATH / BROWSER_BIN)
node tests/ux-v2-browser.mjs

# Optional screenshots & report output directory
node tests/ux-v2-browser.mjs --output /tmp/ux-v2-qa
```

All browser suites run exclusively against isolated temporary SQLite runtimes and synthetic fixtures (`tests/ux12-fixture.php`). Note that legacy v1 browser scripts (`tests/browser-phase5.mjs`, `tests/browser-free7.mjs`, `tests/browser-shared8.mjs`, `tests/browser-pro9.mjs`, `tests/ux12-browser.mjs`) predate UX v2's dual-mode workspace sidebar and 2-column grouped settings layout and are retained only for targeted functional reference (while `tests/browser-phase4.mjs`, `tests/ux13/`, `tests/ux14/`, and `tests/pro15/` have been removed after being superseded by `tests/ux-v2-browser.mjs`).
