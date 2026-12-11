<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

$requestPath = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if (is_string($requestPath) && in_array(rawurldecode($requestPath), ['/manifest.webmanifest', '/sw.js'], true)) {
    Gallery\AssetDelivery::serveRootAsset(rawurldecode($requestPath), $_SERVER['REQUEST_METHOD'] ?? 'GET');
}

try {
    $app = new Gallery\App();
    $app->run();
} catch (Gallery\HttpError $error) {
    http_response_code($error->status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    $body = ['status_code' => $error->status, 'error' => ['message' => $error->getMessage(), 'code' => $error->status]];
    if (str_starts_with($_SERVER['REQUEST_URI'] ?? '', '/api/1/')) {
        $body['status_txt'] = 'ERROR';
    }
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
} catch (Throwable $error) {
    $errorId = bin2hex(random_bytes(8));
    // Exception messages can contain SQL values, file paths or provider data.
    // Correlate failures without writing those details into server logs.
    error_log('Gallery: ' . $error::class . ' [incident ' . $errorId . ']');
    http_response_code(500);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode(['status_code' => 500, 'error' => ['message' => '服务暂时不可用，请查看本地服务日志', 'incident' => $errorId]], JSON_UNESCAPED_UNICODE);
}
