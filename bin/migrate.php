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
use Gallery\Schema8;
use Gallery\Schema9;
use Gallery\Schema10;
use Gallery\Schema11;
use Gallery\Schema12;

umask(0077);

function printUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/migrate.php [--check | --backup-only | --execute | --backup] [--no-backup] [--var /abs/var_dir]

Options:
  --check        Inspect schema version, integrity_check, and foreign_key_check without writes.
  --backup-only  Create a timestamped verified SQLite backup under <var_dir>/backups/ without migrating.
  --backup       Explicitly request backup before migrating (default when upgrading).
  --execute      Run transactional schema migration to target version (default if no mode flag is set).
  --no-backup    Skip automatic backup during migration (not recommended).
  --var PATH     Override APP_VAR_DIR with an existing absolute directory.
  --help         Show this help text.
TEXT . "\n";
}

/**
 * Create a consistent 0600 backup copy using SQLite VACUUM INTO and verify it.
 *
 * @return array{path:string,bytes:int,integrity:string}
 */
function createVerifiedBackup(PDO $db, string $varDir, int $version): array
{
    $backupDir = $varDir . '/backups';
    if (is_link($backupDir)) {
        throw new \RuntimeException('Refusing symlinked backup directory.');
    }
    if (!is_dir($backupDir) && !mkdir($backupDir, 0700, true) && !is_dir($backupDir)) {
        throw new \RuntimeException('Unable to create backup directory.');
    }
    chmod($backupDir, 0700);
    $stamp = gmdate('Ymd\THis\Z');
    $rand = bin2hex(random_bytes(4));
    $backupPath = $backupDir . '/gallery-v' . $version . '-' . $stamp . '-' . $rand . '.sqlite';
    $quoted = "'" . str_replace("'", "''", $backupPath) . "'";
    $db->exec('VACUUM INTO ' . $quoted);
    if (!is_file($backupPath) || is_link($backupPath)) {
        throw new \RuntimeException('Backup snapshot was not written.');
    }
    chmod($backupPath, 0600);
    $check = new PDO('sqlite:file:' . $backupPath . '?mode=ro', null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    ]);
    $integrity = (string) $check->query('PRAGMA integrity_check')->fetchColumn();
    $backupVersion = (int) $check->query('PRAGMA user_version')->fetchColumn();
    $check = null;
    if ($integrity !== 'ok' || $backupVersion !== $version) {
        throw new \RuntimeException('Backup verification failed.');
    }
    $bytes = filesize($backupPath);
    return [
        'path' => $backupPath,
        'bytes' => $bytes === false ? 0 : $bytes,
        'integrity' => $integrity,
    ];
}

try {
    $mode = null;
    $forceBackup = false;
    $noBackup = false;
    $varOverride = null;
    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printUsage();
            exit(0);
        }
        if ($arg === '--check' || $arg === '--backup-only' || $arg === '--execute') {
            if ($mode !== null && $mode !== $arg) {
                throw new InvalidArgumentException('Conflicting mode flags.');
            }
            $mode = $arg;
        } elseif ($arg === '--backup') {
            $forceBackup = true;
        } elseif ($arg === '--no-backup') {
            $noBackup = true;
        } elseif ($arg === '--var') {
            $varOverride = $args[++$i] ?? '';
        } elseif (str_starts_with($arg, '--var=')) {
            $varOverride = substr($arg, 6);
        } else {
            throw new InvalidArgumentException('Unknown option: ' . $arg);
        }
    }
    if ($forceBackup && $noBackup) {
        throw new InvalidArgumentException('Cannot combine --backup and --no-backup.');
    }
    $mode ??= '--execute';

    $varDir = $varOverride ?? Config::load()['var_dir'];
    if (!is_string($varDir) || !str_starts_with($varDir, '/') || is_link($varDir) || str_contains($varDir, "\0")) {
        throw new InvalidArgumentException('Invalid var directory.');
    }
    $varDir = rtrim($varDir, '/');
    if (!is_dir($varDir) && $mode === '--execute') {
        if (!mkdir($varDir, 0700, true) && !is_dir($varDir)) {
            throw new RuntimeException('Unable to create var directory.');
        }
    }
    $realVar = realpath($varDir);
    if ($realVar === false || $realVar !== $varDir) {
        throw new RuntimeException('Var directory does not resolve cleanly.');
    }
    $dbPath = $varDir . '/gallery.sqlite';
    if (is_link($dbPath)) {
        throw new RuntimeException('Refusing symlinked SQLite database.');
    }

    if ($mode === '--check') {
        if (!is_file($dbPath)) {
            echo json_encode([
                'ok' => true,
                'mode' => 'check',
                'exists' => false,
                'current_version' => 0,
                'target_version' => Database::TARGET_VERSION,
                'needs_migration' => true,
                'migration_files' => array_map('basename', array_merge(Schema8::files(), Schema9::files(), Schema10::files(), Schema11::files(), Schema12::files())),
            ], JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
            exit(0);
        }
        $ro = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
        $ro->exec('PRAGMA busy_timeout = 5000');
        $version = (int) $ro->query('PRAGMA user_version')->fetchColumn();
        $integrity = (string) $ro->query('PRAGMA integrity_check')->fetchColumn();
        $fkErrors = $ro->query('PRAGMA foreign_key_check')->fetchAll();
        $ok = $integrity === 'ok' && $fkErrors === [] && $version <= Database::TARGET_VERSION;
        $pendingFiles = [];
        if ($version < 8) {
            $pendingFiles = array_merge($pendingFiles, Schema8::files());
        }
        if ($version < 9) {
            $pendingFiles = array_merge($pendingFiles, Schema9::files());
        }
        if ($version < 10) {
            $pendingFiles = array_merge($pendingFiles, Schema10::files());
        }
        if ($version < 11) {
            $pendingFiles = array_merge($pendingFiles, Schema11::files());
        }
        if ($version < 12) {
            $pendingFiles = array_merge($pendingFiles, Schema12::files());
        }
        echo json_encode([
            'ok' => $ok,
            'mode' => 'check',
            'exists' => true,
            'current_version' => $version,
            'target_version' => Database::TARGET_VERSION,
            'needs_migration' => $version < Database::TARGET_VERSION,
            'integrity_check' => $integrity,
            'foreign_key_errors' => count($fkErrors),
            'migration_files' => array_map('basename', $pendingFiles),
        ], JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit($ok ? 0 : 1);
    }

    if ($mode === '--backup-only') {
        if (!is_file($dbPath)) {
            throw new RuntimeException('Database file does not exist.');
        }
        $db = Database::openRaw($varDir);
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        $backup = createVerifiedBackup($db, $varDir, $version);
        echo json_encode([
            'ok' => true,
            'mode' => 'backup-only',
            'current_version' => $version,
            'target_version' => Database::TARGET_VERSION,
            'backup_path' => $backup['path'],
            'backup_bytes' => $backup['bytes'],
            'backup_integrity' => $backup['integrity'],
        ], JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
    }

    $hadDb = is_file($dbPath);
    $db = Database::openRaw($varDir);
    $previousVersion = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($previousVersion > Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema is newer than this application.');
    }

    $backup = null;
    if ($hadDb && !$noBackup && ($previousVersion < Database::TARGET_VERSION || $forceBackup)) {
        $backup = createVerifiedBackup($db, $varDir, $previousVersion);
    }

    $migrated = false;
    if ($previousVersion < Database::TARGET_VERSION) {
        Database::migrate($db);
        $migrated = true;
    }

    $currentVersion = (int) $db->query('PRAGMA user_version')->fetchColumn();
    $integrity = (string) $db->query('PRAGMA integrity_check')->fetchColumn();
    $fkErrors = $db->query('PRAGMA foreign_key_check')->fetchAll();
    $ok = $currentVersion === Database::TARGET_VERSION && $integrity === 'ok' && $fkErrors === [];

    echo json_encode([
        'ok' => $ok,
        'mode' => 'execute',
        'previous_version' => $previousVersion,
        'current_version' => $currentVersion,
        'target_version' => Database::TARGET_VERSION,
        'migrated' => $migrated,
        'backup_path' => $backup['path'] ?? null,
        'backup_bytes' => $backup['bytes'] ?? null,
        'backup_integrity' => $backup['integrity'] ?? null,
        'integrity_check' => $integrity,
        'foreign_key_errors' => count($fkErrors),
    ], JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($ok ? 0 : 1);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Migration failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
