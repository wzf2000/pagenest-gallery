#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require dirname(__DIR__) . '/src/bootstrap.php';
try {
    $execute = false; $mode = null; $limit = 100; $cleanupLimit = 300;
    for ($i = 1; $i < count($argv); ++$i) {
        if (in_array($argv[$i], ['--dry-run','--execute'], true)) {
            if ($mode !== null) throw new InvalidArgumentException();
            $mode = $argv[$i]; $execute = $mode === '--execute';
        } elseif (in_array($argv[$i], ['--limit','--cleanup-limit'], true)) {
            $name = $argv[$i]; $value = $argv[++$i] ?? '';
            if (!preg_match('/^(?:0|[1-9][0-9]{0,3})$/D', $value)) throw new InvalidArgumentException();
            if ($name === '--limit') $limit = (int) $value; else $cleanupLimit = (int) $value;
        } elseif ($argv[$i] === '--help') {
            echo "Usage: php bin/media-expiry.php [--dry-run(default)|--execute] [--limit 1..1000] [--cleanup-limit 0..300]\n";
            echo "Uses the selected independent APP_VAR_DIR; queues expired media deletion and retries private storage cleanup.\n"; exit;
        } else throw new InvalidArgumentException();
    }
    $app = new Gallery\App();
    $report = (new Gallery\MediaExpiry($app))->run($execute, $limit, $cleanupLimit);
    if (session_status() === PHP_SESSION_ACTIVE) session_destroy();
    echo json_encode($report, JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($report['ok'] ? 0 : 1);
} catch (Throwable) {
    echo json_encode(['ok' => false, 'error' => 'Unable to expire media; check arguments, private runtime and storage configuration.']) . "\n";
    exit(2);
}
