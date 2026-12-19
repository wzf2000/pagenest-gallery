<?php
declare(strict_types=1);
namespace Gallery;

use Gallery\Storage\ObjectClient;
use Gallery\Storage\StorageManager;

/** Keeps canonical links stable while an authorized browser reads a private OSS object. */
final class MediaDelivery
{
    public function __construct(private readonly App $app) {}

    public function media(array $image, string $variant, string $method): bool
    {
        if (!in_array($variant, ['original','thumb','medium'], true)) throw new \InvalidArgumentException('Invalid media variant.');
        $key = $image[match ($variant) {'original'=>'original_path','thumb'=>'thumb_path','medium'=>'medium_path'}] ?? null;
        if (!is_string($key) || !StorageManager::validPath($key)) throw new \RuntimeException('Invalid managed media path.');
        return $this->redirect($image, $key, $method, $variant);
    }

    public function trashThumb(array $image, string $method): bool
    {
        if (($image['deleted_at'] ?? null) === null) {
            throw new HttpError(404, '未找到该图片');
        }
        $key = $image['thumb_path'] ?? null;
        if (!is_string($key) || !StorageManager::validPath($key)) {
            throw new \RuntimeException('Invalid managed media path.');
        }
        return $this->redirect($image, $key, $method, 'thumb', true);
    }

    public function shareMedia(array $image, string $variant, string $method, bool $allowDownload, string $shareId): bool
    {
        if (!in_array($variant, ['original', 'thumb', 'medium'], true)) {
            throw new \InvalidArgumentException('Invalid media variant.');
        }
        if (!$allowDownload && (($_GET['download'] ?? '') === '1')) {
            throw new HttpError(403, '该分享链接已禁止下载原图');
        }
        $key = $image[match ($variant) {'original' => 'original_path', 'thumb' => 'thumb_path', 'medium' => 'medium_path'}] ?? null;
        if (!is_string($key) || !StorageManager::validPath($key)) {
            throw new \RuntimeException('Invalid managed media path.');
        }
        return $this->redirect($image, $key, $method, $variant, true, $shareId);
    }

    public function retained(array $image, array $asset, string $method): bool
    {
        if (($this->app->config['media_delivery'] ?? 'proxy') !== 'oss-redirect') return false;
        RetainedMedia::validate($asset);
        if ($asset['image_id'] !== $image['id'] || $asset['state'] !== 'ready') {
            throw new HttpError(404, '未找到该辅助图片');
        }
        if ($asset['storage_profile'] === 'local') return false;
        if ($asset['storage_profile'] !== $image['storage_profile'] || $asset['fingerprint'] !== $image['storage_fingerprint']) throw new HttpError(503, '辅助媒体存储位置不一致');
        return $this->redirect($image, $asset['object_key'], $method, 'retained:'.$asset['kind']);
    }

    private function redirect(array $image, string $key, string $method, string $variant, bool $allowTrashed = false, ?string $shareId = null): bool
    {
        if (($this->app->config['media_delivery'] ?? 'proxy') !== 'oss-redirect') return false;
        if (!$allowTrashed && !$this->app->imageVisible($image)) throw new HttpError(404, '未找到该图片');
        // WebGL needs an origin-clean texture. Private OSS has no assumed CORS
        // policy: keep rare panoramas on the checked, temporary proxy path.
        if ((bool)($image['is_panorama'] ?? false)) return false;
        $profileId = $image['storage_profile'] ?? 'local';
        if ($profileId === 'local') return false;
        $profile = $this->app->config['storage']['profiles'][$profileId] ?? null;
        if (!is_array($profile) || !is_string($image['storage_fingerprint'] ?? null)
            || !hash_equals(StorageManager::fingerprint($profile), $image['storage_fingerprint'])) {
            throw new HttpError(503, '媒体存储配置暂不可用');
        }
        if (!in_array($profile['driver'] ?? null, ['oss', 's3'], true)) return false;
        $ttl = $this->app->config['media_url_ttl'] ?? 60;
        if (!is_int($ttl) || $ttl < 30 || $ttl > 300) throw new \RuntimeException('Invalid media read lifetime.');
        $now = time();
        $expiresAt = is_string($image['expires_at'] ?? null) ? (new \DateTimeImmutable($image['expires_at']))->getTimestamp() : null;
        if ($expiresAt !== null && $expiresAt <= $now) throw new HttpError(404, '未找到该图片');
        $origin = $this->app->config['media_origins'][$profileId] ?? null;
        if ($origin !== null && !is_string($origin)) throw new \RuntimeException('Invalid browser media origin.');
        $download = ($_GET['download'] ?? '') === '1';
        $previewWidth = null;
        if (!$download && ($profile['driver'] ?? '') === 'oss' && $variant === 'medium'
            && in_array($image['mime'] ?? '', ['image/jpeg', 'image/png', 'image/webp'], true)
            && isset($_GET['preview_width'])) {
            $value = $_GET['preview_width'];
            if (!is_string($value) || !in_array($value, ['320', '480', '768', '1024'], true)) {
                throw new HttpError(422, '图片预览尺寸无效');
            }
            $previewWidth = (int) $value;
        }
        if ($previewWidth !== null && $method === 'HEAD') {
            // OSS HeadObject reports the stored object's size even when an IMG
            // resize is requested. Never label that as processed-image data.
            header('Allow: GET');
            throw new HttpError(405, '动态图片预览仅支持 GET');
        }
        // Cross-origin anchors cannot reliably apply their download attribute.
        // Sign the response disposition itself, retaining the proxy's safe name.
        $filename = null;
        if ($download) {
            $filename = substr(preg_replace('/[^A-Za-z0-9._-]/', '_', (string)($image['filename'] ?? 'download')), 0, 255);
            if ($filename === '' || $filename === '.' || $filename === '..') $filename = 'download';
        }
        // Only timestamps are retained, within this browser session, after ACL.
        // Stable, still-valid capabilities let the browser reuse object bytes
        // on album -> viewer -> back without re-downloading every thumbnail.
        $cacheKey = hash('sha256', json_encode([
            $this->app->user['id'] ?? null, $this->app->user['role'] ?? null,
            $shareId,
            $image['storage_fingerprint'], $key, $variant, $image['sha256'] ?? '',
            $image['visibility'] ?? '', $image['album_id'] ?? null,
            $image['moderation_status'] ?? '', $image['updated_at'] ?? '',
            $method, $download, $filename, $expiresAt, $origin, $ttl, $previewWidth,
            $previewWidth === null ? null : ObjectClient::PREVIEW_PIPELINE,
        ], JSON_THROW_ON_ERROR));
        $entries = is_array($_SESSION['media_capabilities_v1'] ?? null) ? $_SESSION['media_capabilities_v1'] : [];
        $capability = BrowserMediaCache::capability($entries, $cacheKey, $now, $ttl, $expiresAt);
        if (session_status() === PHP_SESSION_ACTIVE) {
            $_SESSION['media_capabilities_v1'] = $entries;
            session_write_close();
        }
        $url = ObjectClient::presignedUrl($profile, $method, $key, $capability['until'] - $capability['stamp'],
            gmdate('Ymd\THis\Z', $capability['stamp']), deliveryOrigin: $origin,
            disposition: $download ? 'attachment' : 'inline', downloadFilename: $filename,
            cacheUntil: $capability['until'], previewWidth: $previewWidth);
        header('Cache-Control: private, no-store');
        header('Pragma: no-cache');
        header('Referrer-Policy: no-referrer');
        header('Vary: Cookie, Authorization');
        header('Location: '.$url, true, 302);
        if (session_status() === PHP_SESSION_ACTIVE) session_write_close();
        exit;
    }

    public function origins(): array
    {
        if (($this->app->config['media_delivery'] ?? 'proxy') !== 'oss-redirect') return [];
        $origins=[];
        foreach ($this->app->config['storage']['profiles'] ?? [] as $id => $profile) {
            if (!is_array($profile) || !in_array($profile['driver'] ?? '', ['oss', 's3'], true)) continue;
            $override=$this->app->config['media_origins'][$id] ?? null;
            if ($override!==null && !is_string($override)) throw new \RuntimeException('Invalid browser media origin.');
            $origin=ObjectClient::browserOrigin($profile, $override);
            if ($origin!==null) $origins[]=$origin;
        }
        return array_values(array_unique($origins));
    }

    /** One public origin hint, never a capability or all historical providers. */
    public function activeOrigin(): ?string
    {
        if (($this->app->config['media_delivery'] ?? 'proxy') !== 'oss-redirect') return null;
        $active = $this->app->config['storage']['active'] ?? 'local';
        $profile = $this->app->config['storage']['profiles'][$active] ?? null;
        if (!is_array($profile) || !in_array($profile['driver'] ?? '', ['oss', 's3'], true)) return null;
        return ObjectClient::browserOrigin($profile, $this->app->config['media_origins'][$active] ?? null);
    }
}
