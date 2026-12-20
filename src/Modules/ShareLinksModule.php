<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use Gallery\MediaDelivery;
use Gallery\ShareLinks;
use Gallery\ShareWatermark;
use Gallery\Storage\StorageManager;
use Gallery\ZipStreamer;

/** Revocable multi-link share management and token-scoped visitor showcase endpoints. */
final class ShareLinksModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        // Owner management endpoints
        if ($path === '/api/shares') {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            $service = new ShareLinks($this->app);
            if ($method === 'GET') {
                $targetType = $_GET['target_type'] ?? null;
                $targetId = $_GET['target_id'] ?? null;
                if ($targetType !== null && !is_string($targetType)) {
                    throw new HttpError(422, '目标类型参数无效');
                }
                if ($targetId !== null && !is_string($targetId)) {
                    throw new HttpError(422, '目标标识参数无效');
                }
                $this->app->json(['items' => $service->listForOwner($user['id'], $targetType, $targetId)]);
            }
            if ($method === 'POST') {
                $this->app->authorizeMutation();
                $this->app->json(['share' => $service->create($user, $this->app->input())], 201);
            }
            throw new HttpError(405, '分享管理接口不支持此请求方法');
        }

        if (preg_match('#^/api/shares/([a-f0-9]{20})/proofing/save-album$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('client_proofing');
            $this->app->requireFeature('accounts');
            if ($method !== 'POST') {
                throw new HttpError(405, '归档选片结果需要 POST 请求');
            }
            $user = $this->app->requireUser();
            $this->app->authorizeMutation();
            $this->app->json((new ShareLinks($this->app))->saveProofingAlbum($user, $match[1], $this->app->input()), 201);
        }

        if (preg_match('#^/api/shares/([a-f0-9]{20})/proofing/zip$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('client_proofing');
            $this->app->requireFeature('zip_export');
            $this->app->requireFeature('accounts');
            if ($method !== 'POST') {
                throw new HttpError(405, '导出选片 ZIP 需要 POST 请求');
            }
            $user = $this->app->requireUser();
            $this->app->authorizeMutation();
            $target = (new ShareLinks($this->app))->resolveProofingZipTarget($user, $match[1], $this->app->input());
            $maxBytes = max(1, (int) ($this->app->config['zip_export_max_bytes'] ?? (512 * 1024 * 1024)));
            ZipStreamer::stream(new StorageManager($this->app), $target['rows'], $target['download_name'], $maxBytes);
        }

        if (preg_match('#^/api/shares/([a-f0-9]{20})/proofing$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('client_proofing');
            $this->app->requireFeature('accounts');
            if ($method !== 'GET') {
                throw new HttpError(405, '选片汇总仅支持 GET 请求');
            }
            $user = $this->app->requireUser();
            $this->app->json((new ShareLinks($this->app))->proofingSummary($user, $match[1], $_GET));
        }

        if (preg_match('#^/api/shares/([a-f0-9]{20})/insights$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('accounts');
            if ($method !== 'GET') {
                throw new HttpError(405, '分享洞察仅支持 GET 请求');
            }
            $user = $this->app->requireUser();
            $daysRaw = $_GET['days'] ?? '30';
            if (!is_string($daysRaw) || !preg_match('/^[1-9][0-9]{0,2}$/D', $daysRaw)) {
                throw new HttpError(422, '统计天数需为 7–90 的整数');
            }
            $days = (int) $daysRaw;
            if ($days < 7 || $days > 90) {
                throw new HttpError(422, '统计天数需为 7–90 的整数');
            }
            $this->app->json((new ShareLinks($this->app))->insights($user, $match[1], $days));
        }

        if (preg_match('#^/api/shares/([a-f0-9]{20})$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            $service = new ShareLinks($this->app);
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json(['share' => $service->update($user, $match[1], $this->app->input())]);
            }
            if ($method === 'DELETE') {
                $this->app->authorizeMutation();
                $service->delete($user, $match[1]);
                $this->app->json(['ok' => true]);
            }
            throw new HttpError(405, '分享链接接口不支持此请求方法');
        }

        // Visitor API: GET /api/s/:token
        if (preg_match('#^/api/s/([A-Za-z0-9_-]{8,64})$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            if ($method !== 'GET') {
                throw new HttpError(405, '分享访问接口仅支持 GET 请求');
            }
            $pageStr = $_GET['page'] ?? '1';
            if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
                throw new HttpError(422, '页码无效');
            }
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            $this->app->json((new ShareLinks($this->app))->visitorPayload($match[1], (int) $pageStr));
        }

        // Visitor unlock API: POST /api/s/:token/unlock (and /api/shares/:token/unlock alias)
        if (preg_match('#^/api/(?:s|shares)/([A-Za-z0-9_-]{8,64})/unlock$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            if ($method !== 'POST') {
                throw new HttpError(405, '解锁分享需要 POST 请求');
            }
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '分享解锁需要浏览器会话');
            }
            $this->app->authorizeMutation(true);
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            $password = $this->app->input()['password'] ?? null;
            $this->app->json((new ShareLinks($this->app))->unlock($match[1], $password));
        }

        // Visitor proofing API: POST /api/s/:token/proofing
        if (preg_match('#^/api/s/([A-Za-z0-9_-]{8,64})/proofing$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('client_proofing');
            if ($method !== 'POST') {
                throw new HttpError(405, '提交选片需要 POST 请求');
            }
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '客户选片需要浏览器会话');
            }
            $this->app->authorizeMutation(true);
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            $this->app->json((new ShareLinks($this->app))->submitProofing($match[1], $this->app->input()));
        }

        // Visitor album ZIP download: POST /api/s/:token/zip
        if (preg_match('#^/api/s/([A-Za-z0-9_-]{8,64})/zip$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            $this->app->requireFeature('zip_export');
            if ($method !== 'POST') {
                throw new HttpError(405, '分享打包导出仅支持 POST 请求');
            }
            $this->app->authorizeMutation(true);
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            $service = new ShareLinks($this->app);
            $target = $service->resolveAlbumZipTarget($match[1]);
            $service->consumeDownload($target['share']);
            $service->recordDailyStat((string) $target['share']['id'], 'downloads');
            $maxBytes = max(1, (int) ($this->app->config['zip_export_max_bytes'] ?? (512 * 1024 * 1024)));
            ZipStreamer::stream(new StorageManager($this->app), $target['rows'], $target['download_name'], $maxBytes);
        }

        // Token-scoped media delivery: GET|HEAD /s/:token/media/:id/:variant
        if (preg_match('#^/s/([A-Za-z0-9_-]{8,64})/media/([a-f0-9]{20})/(original|thumb|medium)$#D', $path, $match)) {
            $this->app->requireFeature('share_links');
            if (!in_array($method, ['GET', 'HEAD'], true)) {
                throw new HttpError(405, '分享媒体仅支持 GET 和 HEAD');
            }
            $download = ($_GET['download'] ?? '') === '1';
            $service = new ShareLinks($this->app);
            $resolved = $service->resolveMediaTarget($match[1], $match[2], $match[3], $download);
            $isVideo = str_starts_with((string) ($resolved['image']['mime'] ?? ''), 'video/');
            $rangeHeader = trim((string) ($_SERVER['HTTP_RANGE'] ?? ''));
            $isDownloadStart = $method === 'GET'
                && $match[3] === 'original'
                && ($download || !$isVideo)
                && ($rangeHeader === '' || str_starts_with(strtolower($rangeHeader), 'bytes=0-'));
            if ($isDownloadStart) {
                $service->consumeDownload($resolved['share']);
                if ($download && $resolved['allow_download']) {
                    $service->recordDailyStat((string) $resolved['share']['id'], 'downloads');
                }
            }
            $this->streamShareMedia($resolved['image'], $match[3], $method, $resolved['allow_download'], $resolved['share'], $download);
        }

        return false;
    }

    private function streamShareMedia(array $row, string $variant, string $method, bool $allowDownload, array $share, bool $download): never
    {
        $shareId = (string) $share['id'];
        $wmMode = (string) ($share['watermark_mode'] ?? 'none');
        $applyWatermark = ($this->app->features['watermarks'] ?? false)
            && $variant === 'medium'
            && in_array($wmMode, ['corner', 'tiled'], true)
            && ShareWatermark::supportsMime((string) ($row['mime'] ?? ''));

        if ($applyWatermark) {
            $this->streamWatermarkedMedium($row, $share, $method, $wmMode);
        }

        (new MediaDelivery($this->app))->shareMedia($row, $variant, $method, $allowDownload, $shareId);

        $storage = new StorageManager($this->app);
        $asset = null;
        $handle = null;
        $previousAbort = ignore_user_abort(true);
        try {
            if ($method === 'HEAD') {
                $size = $storage->size($row, $variant);
            } else {
                $asset = $storage->materialize($row, $variant);
                $handle = @fopen($asset['path'], 'rb');
                $stat = $handle !== false ? fstat($handle) : false;
                if ($stat === false || !is_int($stat['size']) || $stat['size'] < 0) {
                    throw new HttpError(404, '图片文件暂不可用');
                }
                $size = $stat['size'];
            }
            $status = 200;
            $start = 0;
            $length = $size;
            $contentRange = null;
            if ($method === 'GET' && array_key_exists('HTTP_RANGE', $_SERVER) && !isset($_SERVER['HTTP_IF_RANGE'])) {
                $range = self::byteRange((string) $_SERVER['HTTP_RANGE'], $size);
                if ($range === null) {
                    $status = 416;
                    $length = 0;
                    $contentRange = 'bytes */' . $size;
                } else {
                    [$start, $end] = $range;
                    $status = 206;
                    $length = $end - $start + 1;
                    $contentRange = 'bytes ' . $start . '-' . $end . '/' . $size;
                }
            }
            if ($method === 'GET' && $status !== 416 && fseek($handle, $start) !== 0) {
                throw new HttpError(503, '媒体文件暂不可读取');
            }
            http_response_code($status);
            header('Cache-Control: private, no-store');
            header('Pragma: no-cache');
            header('Referrer-Policy: no-referrer');
            header('X-Robots-Tag: noindex, nofollow');
            header('Vary: Cookie');
            header('Content-Type: ' . StorageManager::variantMime($row, $variant));
            header('Accept-Ranges: bytes');
            header('Content-Length: ' . $length);
            if ($contentRange !== null) {
                header('Content-Range: ' . $contentRange);
            }
            $extension = pathinfo($row[$variant === 'original' ? 'original_path' : $variant . '_path'], PATHINFO_EXTENSION);
            $name = $row['id'] . ($variant === 'original' ? '' : '.' . $variant) . '.' . $extension;
            $disposition = ($download && $allowDownload) ? 'attachment' : 'inline';
            header('Content-Disposition: ' . $disposition . '; filename="' . $name . '"');
            session_write_close();
            if ($method === 'GET' && $status !== 416) {
                $remaining = $length;
                while ($remaining > 0 && !connection_aborted()) {
                    $chunk = fread($handle, min(65536, $remaining));
                    if ($chunk === false || $chunk === '') {
                        error_log('Gallery: share media read ended before the declared response length.');
                        break;
                    }
                    echo $chunk;
                    $remaining -= strlen($chunk);
                }
            }
        } finally {
            if (is_resource($handle)) {
                fclose($handle);
            }
            if ($asset !== null && $asset['temporary']) {
                @unlink($asset['path']);
            }
            ignore_user_abort((bool) $previousAbort);
        }
        exit;
    }

    /** Renders and streams a non-destructive watermarked preview without ever redirecting to object storage. */
    private function streamWatermarkedMedium(array $row, array $share, string $method, string $wmMode): never
    {
        $descriptor = ShareWatermark::cacheDescriptor(
            $this->app,
            $row,
            $wmMode,
            (string) ($share['watermark_text'] ?? '')
        );
        $cached = ShareWatermark::lookupCache($descriptor);
        if ($cached !== null
            && !array_key_exists('HTTP_RANGE', $_SERVER)
            && isset($_SERVER['HTTP_IF_NONE_MATCH'])
            && ShareWatermark::etagMatches((string) $_SERVER['HTTP_IF_NONE_MATCH'], $cached['etag'])) {
            $this->sendWatermarkNotModified($cached['etag']);
        }

        $previousAbort = ignore_user_abort(true);
        $sourceAsset = null;
        $handle = null;
        try {
            if ($cached === null) {
                $storage = new StorageManager($this->app);
                $sourceAsset = $storage->materialize($row, 'medium');
                $rendered = ShareWatermark::render($descriptor, $wmMode, $sourceAsset['path']);
            } else {
                $rendered = $cached;
            }
            if (!array_key_exists('HTTP_RANGE', $_SERVER)
                && isset($_SERVER['HTTP_IF_NONE_MATCH'])
                && ShareWatermark::etagMatches((string) $_SERVER['HTTP_IF_NONE_MATCH'], $rendered['etag'])) {
                $this->sendWatermarkNotModified($rendered['etag']);
            }

            $size = (int) $rendered['size'];
            if ($method !== 'HEAD') {
                $handle = @fopen($rendered['path'], 'rb');
                $stat = $handle !== false ? fstat($handle) : false;
                if ($stat === false || !is_int($stat['size']) || $stat['size'] < 0) {
                    throw new HttpError(503, '水印预览文件暂不可读取');
                }
                $size = $stat['size'];
            }
            $status = 200;
            $start = 0;
            $length = $size;
            $contentRange = null;
            if ($method === 'GET' && array_key_exists('HTTP_RANGE', $_SERVER) && !isset($_SERVER['HTTP_IF_RANGE'])) {
                $range = self::byteRange((string) $_SERVER['HTTP_RANGE'], $size);
                if ($range === null) {
                    $status = 416;
                    $length = 0;
                    $contentRange = 'bytes */' . $size;
                } else {
                    [$start, $end] = $range;
                    $status = 206;
                    $length = $end - $start + 1;
                    $contentRange = 'bytes ' . $start . '-' . $end . '/' . $size;
                }
            }
            if ($method === 'GET' && $status !== 416 && fseek($handle, $start) !== 0) {
                throw new HttpError(503, '水印预览文件暂不可读取');
            }

            http_response_code($status);
            header('Cache-Control: private, no-cache, must-revalidate');
            header('Pragma: no-cache');
            header('ETag: ' . $rendered['etag']);
            header('X-Content-Type-Options: nosniff');
            header('Referrer-Policy: no-referrer');
            header('X-Robots-Tag: noindex, nofollow');
            header('Vary: Cookie');
            header('Content-Type: ' . $rendered['mime']);
            header('Accept-Ranges: bytes');
            header('Content-Length: ' . $length);
            if ($contentRange !== null) {
                header('Content-Range: ' . $contentRange);
            }
            $name = $row['id'] . '.medium.' . $rendered['ext'];
            header('Content-Disposition: inline; filename="' . $name . '"');
            session_write_close();
            if ($method === 'GET' && $status !== 416) {
                $remaining = $length;
                while ($remaining > 0 && !connection_aborted()) {
                    $chunk = fread($handle, min(65536, $remaining));
                    if ($chunk === false || $chunk === '') {
                        error_log('Gallery: watermarked share media read ended before the declared response length.');
                        break;
                    }
                    echo $chunk;
                    $remaining -= strlen($chunk);
                }
            }
        } finally {
            if (is_resource($handle)) {
                fclose($handle);
            }
            if ($sourceAsset !== null && $sourceAsset['temporary']) {
                @unlink($sourceAsset['path']);
            }
            ignore_user_abort((bool) $previousAbort);
        }
        exit;
    }

    private function sendWatermarkNotModified(string $etag): never
    {
        http_response_code(304);
        header('ETag: ' . $etag);
        header('Cache-Control: private, no-cache, must-revalidate');
        header('Pragma: no-cache');
        header('X-Content-Type-Options: nosniff');
        header('Referrer-Policy: no-referrer');
        header('X-Robots-Tag: noindex, nofollow');
        header('Vary: Cookie');
        session_write_close();
        exit;
    }

    private static function byteRange(string $header, int $size): ?array
    {
        if ($size === 0 || strlen($header) > 256
            || !preg_match('/^bytes=([0-9]*)-([0-9]*)$/iD', trim($header), $parts)
            || ($parts[1] === '' && $parts[2] === '')) {
            return null;
        }
        if ($parts[1] === '') {
            $suffix = self::boundedDecimal($parts[2], $size);
            return $suffix === 0 ? null : [max(0, $size - $suffix), $size - 1];
        }
        $start = self::boundedDecimal($parts[1], $size);
        if ($start >= $size) {
            return null;
        }
        $end = $parts[2] === '' ? $size - 1 : min(self::boundedDecimal($parts[2], $size), $size - 1);
        return $end < $start ? null : [$start, $end];
    }

    private static function boundedDecimal(string $digits, int $maximum): int
    {
        $digits = ltrim($digits, '0');
        if ($digits === '') {
            return 0;
        }
        $bound = (string) $maximum;
        return strlen($digits) > strlen($bound) || (strlen($digits) === strlen($bound) && strcmp($digits, $bound) >= 0)
            ? $maximum : (int) $digits;
    }
}
