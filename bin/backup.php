#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\Config;

umask(0077);

function printBackupUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/backup.php [--var=<dir>] [--out=<dir>] [--keep=<N>] [--dry-run | --execute] [--help]

Options:
  --var PATH     Override APP_VAR_DIR with an existing absolute directory.
  --out PATH     Output directory for backups (default: <var_dir>/backups; must not be inside public/).
  --keep N       Number of newest pagenest-db-*.sqlite backups to retain on --execute (default: 7).
  --dry-run      Report planned snapshot path, schema version, and pruning list without writing (default).
  --execute      Create WAL-consistent hot backup via SQLite VACUUM INTO, verify quick_check, write .sha256, and rotate.
  --help, -h     Show this help text.
TEXT . "\n";
}

function canonicalPath(string $path): string
{
    $isAbs = str_starts_with($path, '/');
    if (!$isAbs) {
        $cwd = getcwd();
        $path = ($cwd === false ? '' : $cwd) . '/' . $path;
    }
    $segments = explode('/', str_replace('\\', '/', $path));
    $stack = [];
    foreach ($segments as $seg) {
        if ($seg === '' || $seg === '.') {
            continue;
        }
        if ($seg === '..') {
            array_pop($stack);
            continue;
        }
        $stack[] = $seg;
    }
    $normalized = '/' . implode('/', $stack);

    $probe = $normalized;
    $tail = [];
    while (!file_exists($probe) && !is_link($probe)) {
        $parent = dirname($probe);
        if ($parent === $probe) {
            break;
        }
        array_unshift($tail, basename($probe));
        $probe = $parent;
    }
    $real = realpath($probe);
    if ($real !== false) {
        return $tail === [] ? $real : rtrim($real, '/') . '/' . implode('/', $tail);
    }
    return $normalized;
}

function isInsideDirectory(string $candidate, string $directory): bool
{
    $normCandidate = rtrim($candidate, '/');
    $normDir = rtrim($directory, '/');
    if ($normDir === '') {
        return false;
    }
    return $normCandidate === $normDir || str_starts_with($normCandidate, $normDir . '/');
}

function hasSymlinkComponent(string $path): bool
{
    $probe = rtrim($path, '/');
    while ($probe !== '' && $probe !== '/') {
        if (is_link($probe)) {
            return true;
        }
        $parent = dirname($probe);
        if ($parent === $probe) {
            break;
        }
        $probe = $parent;
    }
    return false;
}

/** @return array<int, string> */
function existingBackupFiles(string $outDir): array
{
    if (!is_dir($outDir) || is_link($outDir)) {
        return [];
    }
    $entries = scandir($outDir);
    if ($entries === false) {
        return [];
    }
    $matches = [];
    foreach ($entries as $name) {
        if (preg_match('/^pagenest-db-\d{8}-\d{6}(?:-\d{2})?\.sqlite$/D', $name) === 1) {
            $full = $outDir . '/' . $name;
            if (is_file($full) && !is_link($full)) {
                $matches[] = $full;
            }
        }
    }
    usort($matches, static function (string $a, string $b): int {
        $mtA = (int) (@filemtime($a) ?: 0);
        $mtB = (int) (@filemtime($b) ?: 0);
        if ($mtA !== $mtB) {
            return $mtB <=> $mtA;
        }
        return strcmp(basename($b), basename($a));
    });
    return $matches;
}

function nextBackupPath(string $outDir, string $stamp): string
{
    $base = $outDir . '/pagenest-db-' . $stamp . '.sqlite';
    if (!file_exists($base) && !is_link($base)) {
        return $base;
    }
    for ($i = 1; $i <= 99; $i++) {
        $candidate = sprintf('%s/pagenest-db-%s-%02d.sqlite', $outDir, $stamp, $i);
        if (!file_exists($candidate) && !is_link($candidate)) {
            return $candidate;
        }
    }
    throw new \RuntimeException('Too many backup files created within the same second.');
}

function jsonError(string $message, int $exitCode = 1): never
{
    fwrite(STDERR, json_encode(['ok' => false, 'error' => $message], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
    exit($exitCode);
}

try {
    $execute = false;
    $dryRunFlag = false;
    $varOverride = null;
    $outOverride = null;
    $keep = 7;

    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printBackupUsage();
            exit(0);
        } elseif ($arg === '--execute') {
            $execute = true;
        } elseif ($arg === '--dry-run') {
            $dryRunFlag = true;
        } elseif ($arg === '--var' && isset($args[$i + 1])) {
            $varOverride = $args[++$i];
        } elseif (str_starts_with($arg, '--var=')) {
            $varOverride = substr($arg, 6);
        } elseif ($arg === '--out' && isset($args[$i + 1])) {
            $outOverride = $args[++$i];
        } elseif (str_starts_with($arg, '--out=')) {
            $outOverride = substr($arg, 6);
        } elseif ($arg === '--keep' && isset($args[$i + 1])) {
            $rawKeep = $args[++$i];
            if (preg_match('/^[1-9][0-9]{0,3}$/D', $rawKeep) !== 1) {
                throw new InvalidArgumentException('--keep must be a positive integer (1..9999).');
            }
            $keep = (int) $rawKeep;
        } elseif (str_starts_with($arg, '--keep=')) {
            $rawKeep = substr($arg, 7);
            if (preg_match('/^[1-9][0-9]{0,3}$/D', $rawKeep) !== 1) {
                throw new InvalidArgumentException('--keep must be a positive integer (1..9999).');
            }
            $keep = (int) $rawKeep;
        } else {
            throw new InvalidArgumentException('Unknown or incomplete argument: ' . $arg);
        }
    }

    if ($execute && $dryRunFlag) {
        throw new InvalidArgumentException('Conflicting flags: specify either --dry-run or --execute.');
    }
    $dryRun = !$execute;

    if ($varOverride !== null) {
        $trimmedVar = rtrim($varOverride, '/');
        if ($trimmedVar === '' || !str_starts_with($trimmedVar, '/')) {
            throw new InvalidArgumentException('--var must be an absolute directory path.');
        }
        $varDir = realpath($trimmedVar);
        if ($varDir === false || !is_dir($varDir)) {
            throw new RuntimeException('Specified --var directory does not exist.');
        }
    } else {
        $config = Config::load();
        $varDir = rtrim((string) $config['var_dir'], '/');
        if ($varDir === '' || !is_dir($varDir)) {
            throw new RuntimeException('Configured APP_VAR_DIR does not exist.');
        }
        $varDir = realpath($varDir) ?: $varDir;
    }

    $dbPath = $varDir . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database file not found in var_dir.');
    }

    $rawOut = $outOverride !== null && trim($outOverride) !== ''
        ? trim($outOverride)
        : $varDir . '/backups';
    $resolvedOut = canonicalPath($rawOut);
    $publicRoot = realpath(dirname(__DIR__) . '/public');
    if ($publicRoot !== false && isInsideDirectory($resolvedOut, $publicRoot)) {
        throw new InvalidArgumentException('Refusing backup output directory inside public webroot.');
    }
    if (is_link(rtrim($rawOut, '/'))) {
        throw new InvalidArgumentException('Refusing symlinked backup output directory.');
    }

    $stamp = gmdate('Ymd-His');
    $backupPath = nextBackupPath($resolvedOut, $stamp);
    $existingBefore = existingBackupFiles($resolvedOut);

    if ($dryRun) {
        $ro = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        ]);
        $schemaVersion = (int) $ro->query('PRAGMA user_version')->fetchColumn();
        $ro = null;
        clearstatcache(true, $dbPath);
        $dbBytes = (int) (@filesize($dbPath) ?: 0);

        $wouldKeepOld = max(0, $keep - 1);
        $wouldPrune = array_slice($existingBefore, $wouldKeepOld);
        echo json_encode([
            'ok' => true,
            'dry_run' => true,
            'backup_file' => $backupPath,
            'size_bytes' => $dbBytes,
            'sha256' => null,
            'schema_version' => $schemaVersion,
            'quick_check' => 'skipped',
            'keep' => $keep,
            'pruned_files' => array_values($wouldPrune),
        ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
        exit(0);
    }

    if (!is_dir($resolvedOut) && !mkdir($resolvedOut, 0700, true) && !is_dir($resolvedOut)) {
        throw new RuntimeException('Unable to create backup output directory.');
    }
    @chmod($resolvedOut, 0700);
    $realOut = realpath($resolvedOut);
    if ($realOut === false || ($publicRoot !== false && isInsideDirectory($realOut, $publicRoot))) {
        throw new RuntimeException('Backup output directory failed safety check.');
    }
    $backupPath = nextBackupPath($realOut, $stamp);
    $checksumPath = $backupPath . '.sha256';

    $db = new PDO('sqlite:' . $dbPath, null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    ]);
    $db->exec('PRAGMA busy_timeout = 5000');
    $quoted = "'" . str_replace("'", "''", $backupPath) . "'";
    $db->exec('VACUUM INTO ' . $quoted);
    $db = null;

    if (!is_file($backupPath) || is_link($backupPath)) {
        throw new RuntimeException('Backup snapshot was not created.');
    }
    @chmod($backupPath, 0600);

    $check = new PDO('sqlite:file:' . $backupPath . '?mode=ro', null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
    ]);
    $quickRows = $check->query('PRAGMA quick_check')->fetchAll(PDO::FETCH_COLUMN);
    $quickOk = count($quickRows) === 1 && strtolower(trim((string) $quickRows[0])) === 'ok';
    $schemaVersion = (int) $check->query('PRAGMA user_version')->fetchColumn();
    $check = null;
    if (!$quickOk) {
        @unlink($backupPath);
        throw new RuntimeException('Backup integrity quick_check failed.');
    }

    clearstatcache(true, $backupPath);
    $sizeBytes = (int) (@filesize($backupPath) ?: 0);
    $sha256 = hash_file('sha256', $backupPath);
    if (!is_string($sha256) || strlen($sha256) !== 64) {
        @unlink($backupPath);
        throw new RuntimeException('Failed to compute SHA-256 checksum for backup.');
    }
    if (file_put_contents($checksumPath, $sha256 . '  ' . basename($backupPath) . "\n", LOCK_EX) === false) {
        throw new RuntimeException('Failed to write SHA-256 checksum file.');
    }
    @chmod($checksumPath, 0600);

    // Rotate older backups while always preserving the snapshot just created.
    $allAfter = existingBackupFiles($realOut);
    $ordered = [$backupPath];
    foreach ($allAfter as $candidate) {
        if ($candidate !== $backupPath) {
            $ordered[] = $candidate;
        }
    }
    $toPrune = array_slice($ordered, $keep);
    $pruned = [];
    foreach ($toPrune as $oldFile) {
        if (@unlink($oldFile)) {
            $pruned[] = $oldFile;
        }
        $oldHash = $oldFile . '.sha256';
        if (is_file($oldHash) && !is_link($oldHash)) {
            @unlink($oldHash);
        }
    }

    echo json_encode([
        'ok' => true,
        'dry_run' => false,
        'backup_file' => $backupPath,
        'checksum_file' => $checksumPath,
        'size_bytes' => $sizeBytes,
        'sha256' => $sha256,
        'schema_version' => $schemaVersion,
        'quick_check' => 'ok',
        'keep' => $keep,
        'pruned_files' => $pruned,
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
} catch (InvalidArgumentException $error) {
    jsonError($error->getMessage(), 2);
} catch (\Throwable $error) {
    jsonError($error->getMessage(), 1);
}
