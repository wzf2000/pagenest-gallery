#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\ConfigExtras;
use Gallery\Database;
use Gallery\RetainedMedia;
use Gallery\Storage\ObjectClient;
use Gallery\Storage\StorageManager;

umask(0077);

function storageMigrateUsage(): string
{
    return <<<'TEXT'
Usage: php bin/storage-migrate.php --from=PROFILE --to=PROFILE [options]

Options:
  --var=PATH         Override APP_VAR_DIR with an existing absolute directory.
  --from=PROFILE     Source storage profile ID (e.g. local, oss, s3 profile ID).
  --to=PROFILE       Destination storage profile ID (must differ from --from).
  --batch=N          Maximum images to migrate per run (1..500, default 50).
  --verify-sha256    Strictly verify original SHA-256 (and byte size) before & after copy.
  --delete-source    Enqueue unreferenced source keys in storage_cleanup AFTER commit.
  --image=ID         Optional 20-hex single image ID filter.
  --dry-run          Preview candidate rows without writing DB or objects (default).
  --execute          Perform migration and atomically update profile/fingerprint per image.
  --help             Show this help text.
TEXT;
}

/** @return array<string, mixed> */
function storageMigrateArgs(array $argv): array
{
    $flags = ['verify-sha256', 'delete-source', 'dry-run', 'execute', 'help'];
    $fields = ['var', 'from', 'to', 'batch', 'image'];
    $values = [];
    for ($i = 1; $i < count($argv); $i++) {
        $arg = $argv[$i];
        if ($arg === '-h') {
            $values['help'] = true;
            continue;
        }
        if (!str_starts_with($arg, '--')) {
            throw new InvalidArgumentException('Only named CLI options are accepted.');
        }
        $parts = explode('=', substr($arg, 2), 2);
        $name = $parts[0];
        if (array_key_exists($name, $values)) {
            throw new InvalidArgumentException('Duplicate option: --' . $name);
        }
        if (in_array($name, $flags, true)) {
            if (count($parts) !== 1) {
                throw new InvalidArgumentException('Flag option does not take a value: --' . $name);
            }
            $values[$name] = true;
        } elseif (in_array($name, $fields, true)) {
            $val = $parts[1] ?? ($argv[++$i] ?? null);
            if (!is_string($val) || $val === '' || str_starts_with($val, '--')) {
                throw new InvalidArgumentException('Missing value for option: --' . $name);
            }
            $values[$name] = $val;
        } else {
            throw new InvalidArgumentException('Unknown option: --' . $name);
        }
    }
    if (isset($values['help'])) {
        return $values;
    }
    if (isset($values['dry-run'], $values['execute'])) {
        throw new InvalidArgumentException('Conflicting mode flags: choose --dry-run or --execute.');
    }
    foreach (['from', 'to'] as $key) {
        $profileId = $values[$key] ?? '';
        if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $profileId)) {
            throw new InvalidArgumentException('Invalid storage profile ID for --' . $key);
        }
    }
    if ($values['from'] === $values['to']) {
        throw new InvalidArgumentException('Source (--from) and destination (--to) profiles must differ.');
    }
    $batchRaw = $values['batch'] ?? '50';
    if (!preg_match('/^[1-9][0-9]{0,2}$/D', $batchRaw) || (int) $batchRaw > 500) {
        throw new InvalidArgumentException('Batch size must be an integer between 1 and 500.');
    }
    $values['batch'] = (int) $batchRaw;
    if (isset($values['image']) && !preg_match('/^[a-f0-9]{20}$/D', $values['image'])) {
        throw new InvalidArgumentException('Invalid --image filter; expected 20 lowercase hex characters.');
    }
    return $values;
}

function resolveSafeVarDir(?string $override): string
{
    if ($override !== null) {
        if (!str_starts_with($override, '/') || preg_match('/[\x00-\x1f\x7f]/', $override)) {
            throw new InvalidArgumentException('Var directory must be an absolute path.');
        }
        $clean = rtrim($override, '/') ?: '/';
        $cursor = '';
        foreach (explode('/', $clean) as $part) {
            if ($part === '') {
                continue;
            }
            if ($part === '.' || $part === '..') {
                throw new InvalidArgumentException('Var directory must not contain relative segments.');
            }
            $cursor .= '/' . $part;
            if (is_link($cursor)) {
                throw new InvalidArgumentException('Var directory must not traverse symbolic links.');
            }
        }
        $real = realpath($clean);
        if ($real === false || $real !== $clean || !is_dir($real)) {
            throw new RuntimeException('Var directory does not exist or does not resolve cleanly.');
        }
        putenv('APP_VAR_DIR=' . $real);
        return $real;
    }
    $raw = getenv('APP_VAR_DIR') ?: dirname(__DIR__) . '/var';
    $clean = rtrim($raw, '/') ?: '/';
    $real = realpath($clean);
    if ($real === false || $real !== $clean || !is_dir($real) || is_link($clean)) {
        throw new RuntimeException('Var directory is unavailable.');
    }
    return $real;
}

/** @return array{id:string,driver:string,fingerprint:string,profile:?array,client:?ObjectClient} */
function resolveStorageEndpoint(array $storageConfig, string $profileId, bool $instantiateClient): array
{
    if ($profileId === 'local') {
        return [
            'id' => 'local',
            'driver' => 'local',
            'fingerprint' => '',
            'profile' => null,
            'client' => null,
        ];
    }
    $profile = $storageConfig['profiles'][$profileId] ?? null;
    if (!is_array($profile) || !in_array($profile['driver'] ?? null, ['oss', 's3'], true)) {
        throw new InvalidArgumentException('Storage profile is not configured: ' . $profileId);
    }
    $client = new ObjectClient($profile);
    return [
        'id' => $profileId,
        'driver' => (string) $profile['driver'],
        'fingerprint' => StorageManager::fingerprint($profile),
        'profile' => $profile,
        'client' => $instantiateClient ? $client : null,
    ];
}

function normalizeProfileId(mixed $value): string
{
    if (!is_string($value) || $value === '') {
        return 'local';
    }
    return $value;
}

function assertNoSymlinkAncestors(string $root, string $relative): void
{
    $cursor = rtrim($root, '/');
    foreach (explode('/', $relative) as $segment) {
        if ($segment === '' || $segment === '.' || $segment === '..') {
            throw new RuntimeException('Unsafe media path segment.');
        }
        $cursor .= '/' . $segment;
        if (is_link($cursor)) {
            throw new RuntimeException('Refusing symbolic link in managed media path.');
        }
    }
}

function writeLocalAtomic(string $destPath, string $srcPath, string $varRoot, string $relativeKey, bool $verifySha256, string $expectedSha256): int
{
    assertNoSymlinkAncestors($varRoot, $relativeKey);
    $dir = dirname($destPath);
    if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
        throw new RuntimeException('Unable to create destination media directory.');
    }
    $srcSize = filesize($srcPath);
    if ($srcSize === false || $srcSize < 0) {
        throw new RuntimeException('Source file size unavailable.');
    }
    $tmp = tempnam($dir, '.mig-');
    if ($tmp === false) {
        throw new RuntimeException('Unable to allocate temporary destination file.');
    }
    try {
        $in = fopen($srcPath, 'rb');
        $out = fopen($tmp, 'wb');
        if ($in === false || $out === false) {
            if (is_resource($in)) {
                fclose($in);
            }
            if (is_resource($out)) {
                fclose($out);
            }
            throw new RuntimeException('Unable to open files for local migration copy.');
        }
        try {
            $copied = stream_copy_to_stream($in, $out);
            if ($copied === false || $copied !== $srcSize || !fflush($out)) {
                throw new RuntimeException('Incomplete local migration copy.');
            }
            if (function_exists('fsync')) {
                fsync($out);
            }
        } finally {
            fclose($in);
            fclose($out);
        }
        @chmod($tmp, 0600);
        if (!rename($tmp, $destPath)) {
            throw new RuntimeException('Unable to commit migrated local file.');
        }
        $tmp = null;
        clearstatcache(true, $destPath);
        if (!is_file($destPath) || is_link($destPath) || filesize($destPath) !== $srcSize) {
            throw new RuntimeException('Destination local file byte-count mismatch.');
        }
        if ($verifySha256) {
            $destHash = hash_file('sha256', $destPath);
            if (!is_string($destHash) || !hash_equals($expectedSha256, $destHash)) {
                throw new RuntimeException('Destination local file SHA-256 mismatch.');
            }
        }
        return (int) $srcSize;
    } finally {
        if (is_string($tmp) && is_file($tmp)) {
            @unlink($tmp);
        }
    }
}

function sanitizeMigrationError(Throwable $error): string
{
    $msg = trim($error->getMessage());
    if ($msg === '') {
        return 'Storage migration failed for this item.';
    }
    $msg = preg_replace('/[\x00-\x1f\x7f]+/', ' ', $msg) ?? 'Storage migration failed.';
    return mb_substr($msg, 0, 240, 'UTF-8');
}

function countByProfile(PDO $db, string $profileId): int
{
    if ($profileId === 'local') {
        return (int) $db->query("SELECT COUNT(*) FROM images WHERE storage_profile = 'local' OR storage_profile = ''")->fetchColumn();
    }
    $stmt = $db->prepare('SELECT COUNT(*) FROM images WHERE storage_profile = ?');
    $stmt->execute([$profileId]);
    $count = (int) $stmt->fetchColumn();
    $stmt->closeCursor();
    return $count;
}

$lock = null;
try {
    $opts = storageMigrateArgs($argv);
    if (isset($opts['help'])) {
        echo storageMigrateUsage() . "\n";
        exit(0);
    }
    $execute = isset($opts['execute']);
    $verifySha256 = isset($opts['verify-sha256']);
    $deleteSource = isset($opts['delete-source']);
    $batch = (int) $opts['batch'];
    $imageFilter = $opts['image'] ?? null;
    $fromId = (string) $opts['from'];
    $toId = (string) $opts['to'];

    $varDir = resolveSafeVarDir($opts['var'] ?? null);
    $dbPath = $varDir . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

    // Validate profiles without writing secret.key or contacting the network.
    $storageConfig = ConfigExtras::storage();
    $fromEndpoint = resolveStorageEndpoint($storageConfig, $fromId, $execute);
    $toEndpoint = resolveStorageEndpoint($storageConfig, $toId, $execute);

    if (!$execute) {
        $ro = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $ro->exec('PRAGMA busy_timeout = 5000');
        $version = (int) $ro->query('PRAGMA user_version')->fetchColumn();
        if ($version < Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
        }
        if ($version > Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema is newer than this application.');
        }
        $skipped = 0;
        if ($imageFilter !== null) {
            $stmt = $ro->prepare('SELECT id, storage_profile, storage_fingerprint FROM images WHERE id = ?');
            $stmt->execute([$imageFilter]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            $stmt->closeCursor();
            if (!$row) {
                $candidates = 0;
            } else {
                $rowProfile = normalizeProfileId($row['storage_profile'] ?? '');
                if ($rowProfile === $toId && ($toId === 'local' || hash_equals($toEndpoint['fingerprint'], (string) ($row['storage_fingerprint'] ?? '')))) {
                    $candidates = 0;
                    $skipped = 1;
                } elseif ($rowProfile === $fromId) {
                    $candidates = 1;
                } else {
                    $candidates = 0;
                    $skipped = 1;
                }
            }
        } else {
            $candidates = min($batch, countByProfile($ro, $fromId));
        }
        $totalSource = countByProfile($ro, $fromId);
        $alreadyTarget = countByProfile($ro, $toId);

        echo json_encode([
            'ok' => true,
            'mode' => 'dry-run',
            'from' => $fromId,
            'to' => $toId,
            'batch' => $batch,
            'verify_sha256' => $verifySha256,
            'delete_source' => $deleteSource,
            'image_filter' => $imageFilter,
            'candidates' => $candidates,
            'migrated' => 0,
            'skipped' => $skipped,
            'failed' => 0,
            'queued_source_deletions' => 0,
            'remaining_candidates' => $totalSource,
            'already_on_target' => $alreadyTarget,
            'errors' => [],
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
    }

    $lockPath = $varDir . '/storage-migrate.lock';
    if (is_link($lockPath)) {
        throw new RuntimeException('Refusing symlinked migration lock file.');
    }
    $lock = fopen($lockPath, 'c');
    if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) {
        throw new RuntimeException('Another storage migration process is currently running.');
    }
    @chmod($lockPath, 0600);

    $app = new App();
    $db = $app->db;
    $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($version < Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
    }
    if ($version > Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema is newer than this application.');
    }

    // Re-bind endpoints from the loaded app config to stay strictly aligned.
    $fromEndpoint = resolveStorageEndpoint($app->config['storage'], $fromId, true);
    $toEndpoint = resolveStorageEndpoint($app->config['storage'], $toId, true);
    $storage = new StorageManager($app);

    if ($imageFilter !== null) {
        $stmt = $db->prepare('SELECT * FROM images WHERE id = ?');
        $stmt->execute([$imageFilter]);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
    } elseif ($fromId === 'local') {
        $stmt = $db->prepare(
            "SELECT * FROM images WHERE storage_profile = 'local' OR storage_profile = '' "
            . 'ORDER BY created_at ASC, id ASC LIMIT ?'
        );
        $stmt->bindValue(1, $batch, PDO::PARAM_INT);
        $stmt->execute();
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
    } else {
        $stmt = $db->prepare(
            'SELECT * FROM images WHERE storage_profile = ? ORDER BY created_at ASC, id ASC LIMIT ?'
        );
        $stmt->bindValue(1, $fromId, PDO::PARAM_STR);
        $stmt->bindValue(2, $batch, PDO::PARAM_INT);
        $stmt->execute();
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
    }

    $stagingDir = $varDir . '/remote-read';
    if (is_link($stagingDir)) {
        throw new RuntimeException('Refusing symlinked remote-read staging directory.');
    }
    if (!is_dir($stagingDir) && !mkdir($stagingDir, 0700, true) && !is_dir($stagingDir)) {
        throw new RuntimeException('Unable to create remote-read staging directory.');
    }

    $candidates = 0;
    $migrated = 0;
    $skipped = 0;
    $failed = 0;
    $queuedSourceDeletions = 0;
    $errors = [];

    $retainedStmt = $db->prepare("SELECT * FROM retained_media_assets WHERE image_id = ? AND state = 'ready'");
    $recheckStmt = $db->prepare('SELECT id, storage_profile, storage_fingerprint, original_path, thumb_path, medium_path FROM images WHERE id = ?');
    $updateImageStmt = $db->prepare('UPDATE images SET storage_profile = ?, storage_fingerprint = ? WHERE id = ?');
    $updateRetainedStmt = $db->prepare("UPDATE retained_media_assets SET storage_profile = ?, fingerprint = ? WHERE image_id = ? AND kind = ? AND state = 'ready'");

    foreach ($rows as $row) {
        $imageId = (string) ($row['id'] ?? '');
        $rowProfile = normalizeProfileId($row['storage_profile'] ?? '');
        $rowFingerprint = (string) ($row['storage_fingerprint'] ?? '');

        if ($rowProfile === $toId && ($toId === 'local' || hash_equals($toEndpoint['fingerprint'], $rowFingerprint))) {
            ++$skipped;
            continue;
        }
        if ($rowProfile !== $fromId) {
            ++$skipped;
            continue;
        }
        ++$candidates;

        $tempFiles = [];
        $txOpen = false;
        try {
            if ($fromId !== 'local' && !hash_equals($fromEndpoint['fingerprint'], $rowFingerprint)) {
                throw new RuntimeException('Source storage fingerprint does not match configured profile.');
            }

            // Deduplicate object keys while preserving exact MIME types (original first).
            $mediaEntries = [];
            foreach (['original', 'thumb', 'medium'] as $variant) {
                $col = $variant . '_path';
                $key = $row[$col] ?? null;
                if (!is_string($key) || !StorageManager::validPath($key)) {
                    throw new RuntimeException('Invalid managed media key on variant: ' . $variant);
                }
                if (!isset($mediaEntries[$key])) {
                    $mediaEntries[$key] = [
                        'key' => $key,
                        'variant' => $variant,
                        'mime' => StorageManager::variantMime($row, $variant),
                        'is_original' => $variant === 'original',
                    ];
                }
            }

            $retainedStmt->execute([$imageId]);
            $retainedRows = $retainedStmt->fetchAll(PDO::FETCH_ASSOC);
            $retainedStmt->closeCursor();

            $plannedAssets = [];
            foreach ($mediaEntries as $entry) {
                $plannedAssets[] = [
                    'asset_kind' => 'media',
                    'key' => $entry['key'],
                    'mime' => $entry['mime'],
                    'is_original' => $entry['is_original'],
                    'orig_profile' => $fromId,
                    'orig_fingerprint' => $fromId === 'local' ? '' : $fromEndpoint['fingerprint'],
                    'expected_sha256' => $entry['is_original'] ? strtolower((string) ($row['sha256'] ?? '')) : '',
                    'expected_size' => $entry['is_original'] ? (int) ($row['size'] ?? 0) : 0,
                ];
            }
            foreach ($retainedRows as $asset) {
                RetainedMedia::validate($asset);
                $assetOrigProfile = normalizeProfileId($asset['storage_profile'] ?? '');
                $assetOrigFp = $assetOrigProfile === 'local' ? '' : (string) ($asset['fingerprint'] ?? '');
                if ($assetOrigProfile !== 'local') {
                    if ($assetOrigProfile !== $fromId || !hash_equals($fromEndpoint['fingerprint'], $assetOrigFp)) {
                        throw new RuntimeException('Retained asset storage profile/fingerprint differs from source profile.');
                    }
                }
                $plannedAssets[] = [
                    'asset_kind' => (string) $asset['kind'],
                    'key' => (string) $asset['object_key'],
                    'mime' => (string) $asset['mime'],
                    'is_original' => false,
                    'orig_profile' => $assetOrigProfile,
                    'orig_fingerprint' => $assetOrigFp,
                    'expected_sha256' => strtolower((string) $asset['sha256']),
                    'expected_size' => (int) $asset['size'],
                ];
            }

            // Stage reads, verify checksums/sizes, and write/upload all objects to destination BEFORE any DB change.
            $migratedRetainedMeta = [];
            foreach ($plannedAssets as $item) {
                $key = $item['key'];
                $kind = $item['asset_kind'];
                $srcProfile = $item['orig_profile'];

                if ($srcProfile === 'local') {
                    $srcRel = $kind === 'media' ? 'media/' . $key : $key;
                    assertNoSymlinkAncestors($varDir, $srcRel);
                    $srcPath = $kind === 'media'
                        ? $storage->localPath($key)
                        : RetainedMedia::localPath($varDir, $key, $kind, $imageId);
                    if (!is_file($srcPath) || is_link($srcPath)) {
                        throw new RuntimeException('Source local file missing or unsafe.');
                    }
                } else {
                    $srcPath = tempnam($stagingDir, 'mig-src-');
                    if ($srcPath === false) {
                        throw new RuntimeException('Unable to allocate temporary download file.');
                    }
                    @chmod($srcPath, 0600);
                    $tempFiles[] = $srcPath;
                    $fromEndpoint['client']->download($key, $srcPath);
                }

                $srcSize = filesize($srcPath);
                if ($srcSize === false || $srcSize < 1) {
                    throw new RuntimeException('Source object is missing or empty.');
                }
                $computedSha = hash_file('sha256', $srcPath);
                if (!is_string($computedSha)) {
                    throw new RuntimeException('Unable to hash source object.');
                }
                if ($item['is_original'] && $verifySha256) {
                    if (!preg_match('/^[a-f0-9]{64}$/D', $item['expected_sha256'])
                        || !hash_equals($item['expected_sha256'], $computedSha)) {
                        throw new RuntimeException('Original image SHA-256 verification failed.');
                    }
                    if ($item['expected_size'] > 0 && $srcSize !== $item['expected_size']) {
                        throw new RuntimeException('Original image byte size verification failed.');
                    }
                } elseif ($kind !== 'media') {
                    if ($srcSize !== $item['expected_size'] || !hash_equals($item['expected_sha256'], $computedSha)) {
                        throw new RuntimeException('Retained asset integrity verification failed.');
                    }
                }

                // Write to destination without touching source object.
                if ($toId === 'local') {
                    $destRel = $kind === 'media' ? 'media/' . $key : $key;
                    $destPath = $kind === 'media'
                        ? $storage->localPath($key)
                        : RetainedMedia::localPath($varDir, $key, $kind, $imageId);
                    writeLocalAtomic($destPath, $srcPath, $varDir, $destRel, $verifySha256 || $kind !== 'media', $computedSha);
                } else {
                    if ($srcProfile === $toId && ($item['orig_fingerprint'] === $toEndpoint['fingerprint'])) {
                        continue;
                    }
                    // ObjectClient::put enforces private ACL header + anonymous HEAD verification.
                    $toEndpoint['client']->put($key, $srcPath, $item['mime']);
                    $remoteSize = $toEndpoint['client']->head($key);
                    if ($remoteSize !== $srcSize) {
                        throw new RuntimeException('Destination object byte-count mismatch after upload.');
                    }
                }

                if ($kind !== 'media') {
                    $migratedRetainedMeta[] = [
                        'kind' => $kind,
                        'key' => $key,
                        'orig_profile' => $srcProfile,
                        'orig_fingerprint' => $item['orig_fingerprint'],
                    ];
                }
            }

            // Atomically flip the image row and its ready retained assets inside BEGIN IMMEDIATE.
            $db->exec('BEGIN IMMEDIATE');
            $txOpen = true;
            $recheckStmt->execute([$imageId]);
            $current = $recheckStmt->fetch(PDO::FETCH_ASSOC);
            $recheckStmt->closeCursor();
            if (!$current) {
                $db->exec('ROLLBACK');
                $txOpen = false;
                ++$skipped;
                continue;
            }
            $currProfile = normalizeProfileId($current['storage_profile'] ?? '');
            $currFingerprint = (string) ($current['storage_fingerprint'] ?? '');
            if ($currProfile === $toId && ($toId === 'local' || hash_equals($toEndpoint['fingerprint'], $currFingerprint))) {
                $db->exec('ROLLBACK');
                $txOpen = false;
                ++$skipped;
                continue;
            }
            if ($currProfile !== $fromId || ($fromId !== 'local' && !hash_equals($fromEndpoint['fingerprint'], $currFingerprint))) {
                $db->exec('ROLLBACK');
                $txOpen = false;
                throw new RuntimeException('Image storage identity changed during migration.');
            }
            if ($current['original_path'] !== $row['original_path']
                || $current['thumb_path'] !== $row['thumb_path']
                || $current['medium_path'] !== $row['medium_path']) {
                $db->exec('ROLLBACK');
                $txOpen = false;
                throw new RuntimeException('Image variant paths changed during migration; retry next batch.');
            }

            $updateImageStmt->execute([$toId, $toEndpoint['fingerprint'], $imageId]);
            foreach ($migratedRetainedMeta as $rm) {
                $updateRetainedStmt->execute([$toId, $toEndpoint['fingerprint'], $imageId, $rm['kind']]);
            }
            $db->exec('COMMIT');
            $txOpen = false;
            ++$migrated;

            // ONLY after DB commit succeeded and --delete-source is explicitly set,
            // safely enqueue unreferenced old keys in storage_cleanup (never delete pre-commit!).
            if ($deleteSource) {
                $db->exec('BEGIN IMMEDIATE');
                $txOpen = true;
                $oldFp = $fromId === 'local' ? '' : $fromEndpoint['fingerprint'];
                foreach (array_keys($mediaEntries) as $mediaKey) {
                    if ($storage->enqueueKeyIfUnreferenced($imageId, $fromId, $oldFp, $mediaKey, 'media')) {
                        ++$queuedSourceDeletions;
                    }
                }
                foreach ($migratedRetainedMeta as $rm) {
                    if ($rm['orig_profile'] !== $toId || $rm['orig_fingerprint'] !== $toEndpoint['fingerprint']) {
                        if ($storage->enqueueKeyIfUnreferenced($imageId, $rm['orig_profile'], $rm['orig_fingerprint'], $rm['key'], $rm['kind'])) {
                            ++$queuedSourceDeletions;
                        }
                    }
                }
                $db->exec('COMMIT');
                $txOpen = false;
            }
        } catch (Throwable $error) {
            if ($txOpen) {
                try {
                    $db->exec('ROLLBACK');
                } catch (Throwable) {
                }
            }
            ++$failed;
            if (count($errors) < 50) {
                $errors[] = ['id' => $imageId, 'error' => sanitizeMigrationError($error)];
            }
        } finally {
            foreach ($tempFiles as $tmp) {
                if (is_file($tmp)) {
                    @unlink($tmp);
                }
            }
        }
    }

    $remaining = countByProfile($db, $fromId);
    $alreadyTarget = countByProfile($db, $toId);
    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }

    echo json_encode([
        'ok' => $failed === 0,
        'mode' => 'execute',
        'from' => $fromId,
        'to' => $toId,
        'batch' => $batch,
        'verify_sha256' => $verifySha256,
        'delete_source' => $deleteSource,
        'image_filter' => $imageFilter,
        'candidates' => $candidates,
        'migrated' => $migrated,
        'skipped' => $skipped,
        'failed' => $failed,
        'queued_source_deletions' => $queuedSourceDeletions,
        'remaining_candidates' => $remaining,
        'already_on_target' => $alreadyTarget,
        'errors' => $errors,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($failed > 0 ? 1 : 0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => sanitizeMigrationError($error),
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
} finally {
    if (is_resource($lock)) {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}
