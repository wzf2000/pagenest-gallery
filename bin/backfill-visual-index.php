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
use Gallery\Storage\StorageManager;
use Gallery\UploadService;
use Gallery\VisualIndex;

umask(0077);

function printBackfillVisualUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/backfill-visual-index.php [--dry-run | --execute] [--limit=200] [--var /abs/var_dir]

Options:
  --var PATH     Override APP_VAR_DIR with an existing absolute directory.
  --limit N      Maximum images to index per run (1..1000, default 200).
  --dry-run      Count unindexed static images without modifying the database (default).
  --execute      Compute 64-bit dHash, 4x16-bit buckets, and dominant 5-color palettes via GD.
  --help         Show this help text.
TEXT . "\n";
}

try {
    $mode = null;
    $varOverride = null;
    $limitRaw = '200';
    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printBackfillVisualUsage();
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

    if (!is_string($limitRaw) || !preg_match('/^[1-9][0-9]{0,3}$/D', $limitRaw) || (int) $limitRaw > 1000) {
        throw new InvalidArgumentException('Limit must be an integer between 1 and 1000.');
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

    $candidateWhere = "deleted_at IS NULL AND mime LIKE 'image/%' AND (dhash IS NULL OR dominant_color IS NULL)";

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
            'limit' => $limit,
            'total_candidates' => $totalCandidates,
            'candidates' => $batchCount,
            'indexed' => 0,
            'skipped' => 0,
            'failed' => 0,
            'writes_performed' => false,
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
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
    $updateStmt = $db->prepare(
        'UPDATE images SET dhash = ?, dhash_b0 = ?, dhash_b1 = ?, dhash_b2 = ?, dhash_b3 = ?, '
        . 'dominant_color = ?, color_hue = ?, palette_json = ? '
        . 'WHERE id = ? AND deleted_at IS NULL'
    );

    $indexed = 0;
    $skipped = 0;
    $failed = 0;
    $errors = [];

    foreach ($rows as $row) {
        $id = (string) $row['id'];
        $asset = null;
        $image = null;
        try {
            $asset = $storage->materialize($row, 'original');
            $rawBytes = @file_get_contents($asset['path']);
            if ($rawBytes === false || $rawBytes === '') {
                throw new RuntimeException('Original media file unreadable.');
            }
            $image = @imagecreatefromstring($rawBytes);
            unset($rawBytes);
            if (!$image instanceof GdImage) {
                ++$skipped;
                continue;
            }
            try {
                $capture = ImageMetadata::read($asset['path'], (string) $row['mime']);
                $orientation = (int) ($capture['orientation'] ?? 1);
                if ($orientation !== 1) {
                    $image = UploadService::orientImage($image, $orientation);
                }
            } catch (Throwable) {
                // Keep decoded orientation when EXIF header cannot be parsed.
            }
            $visual = VisualIndex::extractFromGd($image);
            if ($visual['dhash'] === null) {
                ++$skipped;
                continue;
            }
            $updateStmt->execute([
                $visual['dhash'],
                $visual['dhash_b0'],
                $visual['dhash_b1'],
                $visual['dhash_b2'],
                $visual['dhash_b3'],
                $visual['dominant_color'],
                $visual['color_hue'],
                $visual['palette_json'],
                $id,
            ]);
            if ($updateStmt->rowCount() === 1) {
                ++$indexed;
            } else {
                ++$skipped;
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
            if ($asset !== null && $asset['temporary'] && is_file($asset['path'])) {
                @unlink($asset['path']);
            }
        }
    }

    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }

    echo json_encode([
        'ok' => true,
        'mode' => 'execute',
        'dry_run' => false,
        'limit' => $limit,
        'total_candidates' => $totalCandidates,
        'candidates' => count($rows),
        'indexed' => $indexed,
        'skipped' => $skipped,
        'failed' => $failed,
        'errors' => $errors,
        'writes_performed' => $indexed > 0,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($failed > 0 && $indexed === 0 ? 1 : 0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Visual index backfill failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
