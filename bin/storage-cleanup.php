#!/usr/bin/env php
<?php
declare(strict_types=1);

use Gallery\App;
use Gallery\Storage\StorageManager;

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require dirname(__DIR__) . '/src/bootstrap.php';
$limit = $argv[1] ?? '30';
if (!preg_match('/^[1-9][0-9]{0,2}$/D', $limit) || (int) $limit > 300) {
    fwrite(STDERR, "Usage: php bin/storage-cleanup.php [1..300]\n");
    exit(2);
}
try {
    $result = (new StorageManager(new App()))->runCleanup((int) $limit);
    echo json_encode($result, JSON_THROW_ON_ERROR) . "\n";
    exit($result['failed'] > 0 ? 1 : 0);
} catch (Throwable) {
    // Configuration and provider errors may involve credentials; keep CLI
    // diagnostics generic and inspect trusted configuration separately.
    fwrite(STDERR, "Storage cleanup failed; check private configuration and storage availability.\n");
    exit(1);
}
