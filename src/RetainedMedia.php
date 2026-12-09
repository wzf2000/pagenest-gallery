<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Typed auxiliary media assets; ordinary managed media paths stay unchanged. */
final class RetainedMedia
{
    public static function validKey(string $key, string $kind, ?string $imageId = null): bool
    {
        if (!in_array($kind, ['frame', 'source'], true)) return false;
        if (!preg_match('#^retained-media/([a-f0-9]{20})\.(frame|source)\.(jpg|png|gif|webp|bmp|avif|mp4|mov|webm)$#D', $key, $match)) return false;
        return $match[2] === $kind && ($imageId === null || $match[1] === $imageId)
            && ($kind !== 'frame' || !in_array($match[3], ['mp4','mov','webm'], true));
    }

    public static function mime(string $key): string
    {
        return match (pathinfo($key, PATHINFO_EXTENSION)) {
            'jpg'=>'image/jpeg', 'png'=>'image/png', 'gif'=>'image/gif', 'webp'=>'image/webp',
            'bmp'=>'image/bmp', 'avif'=>'image/avif', 'mp4'=>'video/mp4', 'mov'=>'video/quicktime',
            'webm'=>'video/webm', default=>throw new \RuntimeException('Invalid retained format.'),
        };
    }

    public static function validate(array $asset): void
    {
        if (!is_string($asset['image_id'] ?? null) || !self::validKey($asset['object_key'] ?? '', $asset['kind'] ?? '', $asset['image_id'])
            || self::mime($asset['object_key']) !== ($asset['mime'] ?? null)
            || !is_numeric($asset['size'] ?? null) || (int) $asset['size'] < 1
            || !preg_match('/^[a-f0-9]{64}$/D', $asset['sha256'] ?? '')
            || !preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $asset['storage_profile'] ?? '')
            || (($asset['storage_profile'] ?? '') !== 'local' && !preg_match('/^[a-f0-9]{64}$/D', $asset['fingerprint'] ?? ''))
            || !in_array($asset['state'] ?? null, ['planned','ready'], true)) {
            throw new \RuntimeException('Invalid retained asset reference.');
        }
    }

    public static function localPath(string $var, string $key, string $kind, string $imageId): string
    {
        if (!self::validKey($key, $kind, $imageId)) throw new \RuntimeException('Invalid retained file path.');
        $path = $var . '/' . $key;
        self::assertSafeAbsolutePath($path);
        return $path;
    }

    /** Insert only equivalent records; reconciliation never replaces unrelated assets. */
    public static function record(PDO $db, array $asset, bool $allowCloudAdoption = false): bool
    {
        self::validate($asset);
        $q = $db->prepare('SELECT * FROM retained_media_assets WHERE image_id=? AND kind=?');
        $q->execute([$asset['image_id'], $asset['kind']]); $prior = $q->fetch(); $q->closeCursor();
        if ($prior) {
            foreach (['object_key','mime','size','sha256'] as $field) {
                if ((string) $prior[$field] !== (string) $asset[$field]) throw new \RuntimeException('Retained asset identity differs.');
            }
            if ($prior['storage_profile'] !== $asset['storage_profile'] || $prior['fingerprint'] !== $asset['fingerprint']) {
                if (!$allowCloudAdoption || $prior['storage_profile'] !== 'local') throw new \RuntimeException('Retained storage identity differs.');
            }
            if ($prior['state'] === 'ready' && $asset['state'] === 'planned') return false;
            if ($prior['storage_profile'] === $asset['storage_profile'] && $prior['fingerprint'] === $asset['fingerprint'] && $prior['state'] === $asset['state']) return false;
            $q = $db->prepare('UPDATE retained_media_assets SET storage_profile=?,fingerprint=?,state=? WHERE image_id=? AND kind=?');
            $q->execute([$asset['storage_profile'],$asset['fingerprint'],$asset['state'],$asset['image_id'],$asset['kind']]);
            return true;
        }
        $columns = ['image_id','kind','object_key','mime','size','sha256','storage_profile','fingerprint','state'];
        $q = $db->prepare('INSERT INTO retained_media_assets('.implode(',', $columns).') VALUES('.implode(',', array_fill(0,count($columns),'?')).')');
        $q->execute(array_map(static fn(string $field): mixed => $asset[$field], $columns));
        return true;
    }

    private static function assertSafeAbsolutePath(string $path): void
    {
        if (!str_starts_with($path, '/') || str_contains($path, '//') || preg_match('/[\x00-\x1f\x7f\\\\]/', $path)) {
            throw new \InvalidArgumentException('An absolute safe path is required.');
        }
        $cursor = '';
        foreach (explode('/', $path) as $part) {
            if ($part === '') continue;
            if ($part === '.' || $part === '..') throw new \InvalidArgumentException('Relative path components are forbidden.');
            $cursor .= '/' . $part;
            if (is_link($cursor)) throw new \InvalidArgumentException('Symbolic links are forbidden.');
        }
    }
}
