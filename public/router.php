<?php
declare(strict_types=1);

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if (is_string($path)) {
    $decoded = rawurldecode($path);
    if (str_starts_with($decoded, '/assets/')) {
        require dirname(__DIR__) . '/src/bootstrap.php';
        \Gallery\AssetDelivery::serve($path, $_SERVER['REQUEST_METHOD'] ?? 'GET');
    }
    if (in_array($decoded, ['/manifest.webmanifest', '/sw.js'], true)) {
        require dirname(__DIR__) . '/src/bootstrap.php';
        \Gallery\AssetDelivery::serveRootAsset($decoded, $_SERVER['REQUEST_METHOD'] ?? 'GET');
    }
}
require __DIR__ . '/index.php';
