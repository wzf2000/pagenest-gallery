# Deployment & Atomic Release Guide

PageNest Gallery supports atomic zero-downtime code deployments using versioned release directories and a `current` symlink.

## Recommended Server Directory Layout

```text
<DEPLOY_BASE_DIR>/
├── current -> releases/<version>       # Active release symlink
├── releases/
│   ├── <prev-version>/                 # Retained for instant rollback
│   └── <active-version>/               # Active code + built manifest
├── shared/
│   ├── assets-releases/                # Accumulated hashed static bundles (kept: 10)
│   ├── config/local.php                # Optional site-specific branding overrides
│   └── site-assets/                    # Optional custom assets copied into public/assets/
├── staging/                            # Isolated remote test directory (never served)
└── private/                            # Mode 0700 runtime DB, secret.key, 0600 credentials
```

## Important Nginx & PHP-FPM Details

- Point Nginx `root` to `<DEPLOY_BASE_DIR>/current/public` and set:
  ```nginx
  fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;
  ```
  Using `$realpath_root` ensures Nginx resolves `current` to the concrete release path per request so PHP OPcache never mixes old and new files across symlink flips.
- `src/AssetDelivery.php` refuses symlinks inside `public/assets/` for security. During deployment, `scripts/deploy.sh` hardlink-copies (`cp -al`) existing hashed builds from `shared/assets-releases/` into the new release's `public/assets/releases/` (zero extra disk space, zero symlinks), runs `php bin/build-assets.php`, and syncs the new hash back into `shared/assets-releases/`.
- Always validate the dedicated loopback Nginx config as the unprivileged service user (never as `root`, which can alter temp directory ownership).
- See sanitized config templates under `deploy/*.example`.

## Workflows

### 1. Remote Staging Verification

Configure local gitignored `ops/deploy.env` (see `deploy/deploy.env.example`), then run:

```sh
./scripts/sync-staging.sh
```

### 2. Deploy a GitHub Release Tag (Recommended for Production)

Create a tagged release via Git + GitHub Actions:

```sh
git tag -a v1.0.0 -m "Release v1.0.0"
git push origin v1.0.0
```

Once `.github/workflows/release.yml` finishes publishing the verified tarball and `SHA256SUMS.txt`:

```sh
./scripts/deploy.sh --from-release v1.0.0 --confirm-production
```

### 3. Deploy Directly from Clean Local Git HEAD

```sh
./scripts/deploy.sh --from-local --confirm-production
```

### 4. Instant Rollback

Atomically flip `current` back to the previous retained code release and reload PHP-FPM (never overwrites production SQLite data):

```sh
./scripts/deploy.sh --rollback --confirm-production
```
