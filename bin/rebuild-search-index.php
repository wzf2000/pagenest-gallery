#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\Config;
use Gallery\Database;
use Gallery\SearchIndex;

umask(0077);

function printRebuildUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/rebuild-search-index.php [--dry-run | --execute] [--var /abs/var_dir]

Options:
  --var PATH     Override APP_VAR_DIR with an existing absolute directory.
  --dry-run      Inspect backfill and index counts without modifying the database.
  --execute      Backfill captured_at from exif_json and rebuild images_fts (default).
  --help         Show this help text.
TEXT . "\n";
}

try {
    $mode = null;
    $varOverride = null;
    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printRebuildUsage();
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
        } else {
            throw new InvalidArgumentException('Unknown option: ' . $arg);
        }
    }
    $execute = $mode !== '--dry-run';

    $varDir = $varOverride ?? Config::load()['var_dir'];
    if (!is_string($varDir) || !str_starts_with($varDir, '/') || is_link($varDir) || str_contains($varDir, "\0")) {
        throw new InvalidArgumentException('Invalid var directory.');
    }
    $varDir = rtrim($varDir, '/');
    $realVar = realpath($varDir);
    if ($realVar === false || $realVar !== $varDir || !is_dir($realVar)) {
        throw new RuntimeException('Var directory does not exist or does not resolve cleanly.');
    }
    $dbPath = $realVar . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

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
        $report = SearchIndex::rebuild($db, false);
    } else {
        $db = Database::openRaw($realVar);
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if ($version < Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
        }
        if ($version > Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema is newer than this application.');
        }
        $db->exec('BEGIN IMMEDIATE');
        try {
            $report = SearchIndex::rebuild($db, true);
            $db->exec('COMMIT');
        } catch (Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            } else {
                try {
                    $db->exec('ROLLBACK');
                } catch (Throwable) {
                }
            }
            throw $error;
        }
    }

    echo json_encode($report, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit(0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Search index rebuild failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
