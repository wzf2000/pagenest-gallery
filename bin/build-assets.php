#!/usr/bin/env php
<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

$root = $argv[1] ?? dirname(__DIR__);
if (!is_dir($root)) {
    fwrite(STDERR, "Invalid project root: {$root}\n");
    exit(2);
}

try {
    $manifest = \Gallery\AssetDelivery::buildManifest(realpath($root) ?: $root);
    echo json_encode([
        'ok' => true,
        'format' => $manifest['format'],
        'version' => $manifest['version'],
        'prefix' => $manifest['prefix'],
        'files_count' => count($manifest['files']),
    ], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n";
} catch (\Throwable $e) {
    fwrite(STDERR, 'Asset release build failed: ' . $e->getMessage() . "\n");
    exit(1);
}
