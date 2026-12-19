#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\Database;
use Gallery\ImageMetadata;
use Gallery\MediaPolicy;
use Gallery\Storage\StorageManager;
use Gallery\UploadService;

umask(0077);

function printRebuildDerivativesUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/rebuild-derivatives.php [--dry-run | --execute] [--limit=50] [--var /abs/var_dir]

Options:
  --var PATH     Override APP_VAR_DIR with an existing absolute directory.
  --limit N      Maximum images to convert per run (1..500, default 50).
  --dry-run      Count legacy PNG derivatives without modifying files or database (default).
  --execute      Regenerate .th.webp (320px, q=82) and .md.webp (1280px, q=85) from originals,
                 update database paths atomically, and enqueue unreferenced PNG derivatives for cleanup.
  --help         Show this help text.
TEXT . "\n";
}

try {
    $mode = null;
    $varOverride = null;
    $limitRaw = '50';
    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printRebuildDerivativesUsage();
            exit(0);
        }
        if ($arg === '--dry-run' || $arg === '--execute') {
            if ($mode !== null && $mode !== $arg) {
                throw new InvalidArgumentException('Conflicting mode flags.');
            }
            $mode = $arg;
        } elseif ($arg === '--var') {
            $varOverride = $args[++$i] ?? '';
        } elseif (str_starts_with($arg, '--var=')) {
            $varOverride = substr($arg, 6);
        } elseif ($arg === '--limit') {
            $limitRaw = $args[++$i] ?? '';
        } elseif (str_starts_with($arg, '--limit=')) {
            $limitRaw = substr($arg, 8);
        } else {
            throw new InvalidArgumentException('Unknown option: ' . $arg);
        }
    }

    if (!is_string($limitRaw) || !preg_match('/^[1-9][0-9]{0,2}$/D', $limitRaw) || (int) $limitRaw > 500) {
        throw new InvalidArgumentException('Limit must be an integer between 1 and 500.');
    }
    $limit = (int) $limitRaw;
    $execute = $mode === '--execute';

    if ($varOverride !== null) {
        if (!is_string($varOverride) || !str_starts_with($varOverride, '/') || is_link($varOverride) || str_contains($varOverride, "\0")) {
            throw new InvalidArgumentException('Invalid var directory.');
        }
        $cleanVar = rtrim($varOverride, '/') ?: '/';
        $realOverride = realpath($cleanVar);
        if ($realOverride === false || $realOverride !== $cleanVar || !is_dir($realOverride)) {
            throw new RuntimeException('Var directory does not exist or does not resolve cleanly.');
        }
        putenv('APP_VAR_DIR=' . $realOverride);
    }

    $varDir = getenv('APP_VAR_DIR') ?: dirname(__DIR__) . '/var';
    $varDir = rtrim($varDir, '/') ?: '/';
    $realVar = realpath($varDir);
    if ($realVar === false || $realVar !== $varDir || !is_dir($realVar) || is_link($varDir)) {
        throw new RuntimeException('Var directory is unavailable.');
    }
    $dbPath = $realVar . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

    $webpSupported = UploadService::supportsWebp();
    $candidateWhere = "deleted_at IS NULL AND mime LIKE 'image/%' AND (thumb_path LIKE '%.th.png' OR medium_path LIKE '%.md.png')";

    if (!$execute) {
        $db = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $db->exec('PRAGMA busy_timeout = 5000');
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if ($version < Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
        }
        $totalCandidates = (int) $db->query('SELECT COUNT(*) FROM images WHERE ' . $candidateWhere)->fetchColumn();
        $stmt = $db->prepare('SELECT id FROM images WHERE ' . $candidateWhere . ' ORDER BY created_at ASC, id ASC LIMIT ?');
        $stmt->bindValue(1, $limit, PDO::PARAM_INT);
        $stmt->execute();
        $batchCount = count($stmt->fetchAll(PDO::FETCH_COLUMN));
        $stmt->closeCursor();

        echo json_encode([
            'ok' => true,
            'mode' => 'dry-run',
            'dry_run' => true,
            'webp_supported' => $webpSupported,
            'limit' => $limit,
            'total_candidates' => $totalCandidates,
            'candidates' => $batchCount,
            'converted' => 0,
            'skipped' => 0,
            'failed' => 0,
            'queued_cleanup' => 0,
            'writes_performed' => false,
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
    }

    if (!$webpSupported) {
        throw new RuntimeException('PHP GD WebP encoding (imagewebp) is not available in this environment.');
    }

    $app = new App();
    $db = $app->db;
    $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($version < Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
    }
    if ($version > Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema is newer than this application.');
    }

    $totalCandidates = (int) $db->query('SELECT COUNT(*) FROM images WHERE ' . $candidateWhere)->fetchColumn();
    $stmt = $db->prepare('SELECT * FROM images WHERE ' . $candidateWhere . ' ORDER BY created_at ASC, id ASC LIMIT ?');
    $stmt->bindValue(1, $limit, PDO::PARAM_INT);
    $stmt->execute();
    $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
    $stmt->closeCursor();

    $storage = new StorageManager($app);
    $policy = new MediaPolicy($app);
    $incoming = $realVar . '/incoming';
    if (is_link($incoming) || (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming))) {
        throw new RuntimeException('Unable to create incoming working directory.');
    }

    $converted = 0;
    $skipped = 0;
    $failed = 0;
    $queuedCleanup = 0;
    $bytesBefore = 0;
    $bytesAfter = 0;
    $errors = [];

    foreach ($rows as $row) {
        $id = (string) $row['id'];
        $oldThumb = (string) $row['thumb_path'];
        $oldMedium = (string) $row['medium_path'];
        $newThumb = str_ends_with($oldThumb, '.th.png') ? substr($oldThumb, 0, -4) . '.webp' : $oldThumb;
        $newMedium = str_ends_with($oldMedium, '.md.png') ? substr($oldMedium, 0, -4) . '.webp' : $oldMedium;
        if (($newThumb === $oldThumb && $newMedium === $oldMedium)
            || !StorageManager::validPath($newThumb) || !StorageManager::validPath($newMedium)) {
            ++$skipped;
            continue;
        }

        $asset = null;
        $image = null;
        $tmpThumb = null;
        $tmpMedium = null;
        $profileId = (string) ($row['storage_profile'] ?? 'local');
        $fingerprint = (string) ($row['storage_fingerprint'] ?? '');
        try {
            $asset = $storage->materialize($row, 'original');
            $rawBytes = @file_get_contents($asset['path']);
            if ($rawBytes === false || $rawBytes === '') {
                throw new RuntimeException('Original media file unreadable.');
            }
            $image = @imagecreatefromstring($rawBytes);
            unset($rawBytes);
            if (!$image instanceof GdImage) {
                throw new RuntimeException('Original media could not be decoded by GD.');
            }
            try {
                $capture = ImageMetadata::read($asset['path'], (string) $row['mime']);
                $orientation = (int) ($capture['orientation'] ?? 1);
                if ($orientation !== 1) {
                    $image = UploadService::orientImage($image, $orientation);
                }
            } catch (Throwable) {
                // Keep decoded pixel orientation if EXIF header cannot be parsed.
            }
            $policy->applyWatermark($image);
            $frameWidth = imagesx($image);
            $frameHeight = imagesy($image);

            if ($profileId === 'local') {
                if (str_ends_with($oldThumb, '.th.png') && is_file($storage->localPath($oldThumb))) {
                    $bytesBefore += (int) (@filesize($storage->localPath($oldThumb)) ?: 0);
                }
                if (str_ends_with($oldMedium, '.md.png') && is_file($storage->localPath($oldMedium))) {
                    $bytesBefore += (int) (@filesize($storage->localPath($oldMedium)) ?: 0);
                }
            }

            if ($newThumb !== $oldThumb) {
                $tmpThumb = tempnam($incoming, 'deriv-th-');
                if ($tmpThumb === false) {
                    throw new RuntimeException('Unable to create temporary thumbnail file.');
                }
                UploadService::writeDerivative($image, $frameWidth, $frameHeight, 320, $tmpThumb, 82, true);
                $bytesAfter += (int) (@filesize($tmpThumb) ?: 0);
                $storage->putObjectFile($row, $newThumb, $tmpThumb, 'image/webp');
                $tmpThumb = $profileId === 'local' ? null : $tmpThumb;
            }
            if ($newMedium !== $oldMedium) {
                $tmpMedium = tempnam($incoming, 'deriv-md-');
                if ($tmpMedium === false) {
                    throw new RuntimeException('Unable to create temporary medium file.');
                }
                UploadService::writeDerivative($image, $frameWidth, $frameHeight, 1280, $tmpMedium, 85, true);
                $bytesAfter += (int) (@filesize($tmpMedium) ?: 0);
                $storage->putObjectFile($row, $newMedium, $tmpMedium, 'image/webp');
                $tmpMedium = $profileId === 'local' ? null : $tmpMedium;
            }

            $db->beginTransaction();
            try {
                $upd = $db->prepare(
                    'UPDATE images SET thumb_path = ?, medium_path = ?, updated_at = ? '
                    . 'WHERE id = ? AND thumb_path = ? AND medium_path = ? AND deleted_at IS NULL'
                );
                $upd->execute([$newThumb, $newMedium, $app->now(), $id, $oldThumb, $oldMedium]);
                if ($upd->rowCount() !== 1) {
                    $db->rollBack();
                    if ($newThumb !== $oldThumb) {
                        $storage->enqueueKeyIfUnreferenced($id, $profileId, $fingerprint, $newThumb);
                    }
                    if ($newMedium !== $oldMedium) {
                        $storage->enqueueKeyIfUnreferenced($id, $profileId, $fingerprint, $newMedium);
                    }
                    ++$skipped;
                    continue;
                }
                if ($newThumb !== $oldThumb && $storage->enqueueKeyIfUnreferenced($id, $profileId, $fingerprint, $oldThumb)) {
                    ++$queuedCleanup;
                }
                if ($newMedium !== $oldMedium && $storage->enqueueKeyIfUnreferenced($id, $profileId, $fingerprint, $oldMedium)) {
                    ++$queuedCleanup;
                }
                $db->commit();
                ++$converted;
            } catch (Throwable $error) {
                if ($db->inTransaction()) {
                    $db->rollBack();
                }
                throw $error;
            }
        } catch (Throwable $error) {
            ++$failed;
            if (count($errors) < 10) {
                $errors[] = ['id' => $id, 'error' => $error->getMessage()];
            }
        } finally {
            if ($image instanceof GdImage) {
                imagedestroy($image);
            }
            if (is_string($tmpThumb) && is_file($tmpThumb)) {
                @unlink($tmpThumb);
            }
            if (is_string($tmpMedium) && is_file($tmpMedium)) {
                @unlink($tmpMedium);
            }
            if ($asset !== null && $asset['temporary'] && is_file($asset['path'])) {
                @unlink($asset['path']);
            }
        }
    }

    $cleanup = null;
    if ($queuedCleanup > 0) {
        $cleanup = $storage->runCleanup(min(300, max(10, $queuedCleanup + 5)));
    }
    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }

    echo json_encode([
        'ok' => true,
        'mode' => 'execute',
        'dry_run' => false,
        'webp_supported' => true,
        'limit' => $limit,
        'total_candidates' => $totalCandidates,
        'candidates' => count($rows),
        'converted' => $converted,
        'skipped' => $skipped,
        'failed' => $failed,
        'queued_cleanup' => $queuedCleanup,
        'bytes_before' => $bytesBefore,
        'bytes_after' => $bytesAfter,
        'bytes_saved' => max(0, $bytesBefore - $bytesAfter),
        'cleanup' => $cleanup,
        'errors' => $errors,
        'writes_performed' => $converted > 0,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($failed > 0 && $converted === 0 ? 1 : 0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Derivative rebuild failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
