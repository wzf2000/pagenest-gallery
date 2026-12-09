# Test Suite

## Running CI Checks

```sh
# Fast core suite (PHP lint, JS ESM syntax, Python syntax, core unit & integration tests, static asset build)
./scripts/run-ci-tests.sh

# Extended headless regression suite (used by GitHub Actions CI & Release workflows)
./scripts/run-ci-tests.sh --full
```

Set `PHP_BIN` if your PHP 8.2 binary is not on `PATH` (for example `PHP_BIN=/usr/bin/php8.2 ./scripts/run-ci-tests.sh --full`).

## Browser Tests (Optional)

Playwright-based browser scripts (`tests/browser-*.mjs`, `tests/ux12-browser.mjs`, `tests/shared-pages8.py`, `tests/ux13/`, `tests/ux14/`, `tests/pro15/`) require `playwright-core` (or `PLAYWRIGHT_CORE_PATH`) and a Chromium binary (`BROWSER_BIN`). All test suites use isolated temporary SQLite runtime directories and synthetic fixtures.
