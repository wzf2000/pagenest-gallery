<?php
declare(strict_types=1);

namespace Gallery\Storage;

use Gallery\App;
use Gallery\HttpError;
use Gallery\RetainedMedia;

/** Private object storage, with per-row profile pinning and recoverable cleanup. */
final class StorageManager
{
    private array $pending = [];

    public function __construct(private readonly App $app)
    {
    }

    public function activeProfile(): string
    {
        $active = $this->app->config['storage']['active'] ?? 'local';
        if (!is_string($active) || !preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $active)) {
            throw new \RuntimeException('Invalid active storage profile.');
        }
        return $active;
    }

    public static function fingerprint(array $profile): string
    {
        $descriptor = [
            'driver' => $profile['driver'] ?? '',
            'endpoint' => rtrim(strtolower($profile['endpoint'] ?? ''), '/'),
            'region' => $profile['region'] ?? '',
            'bucket' => $profile['bucket'] ?? '',
            'prefix' => trim($profile['prefix'] ?? '', '/'),
            'path_style' => (bool) ($profile['path_style'] ?? false),
        ];
        return hash('sha256', json_encode($descriptor, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
    }

    public static function validPath(string $relative): bool
    {
        return (bool) preg_match('#^\d{4}/\d{2}/\d{2}/[a-f0-9]{20}(?:\.(?:th|md))?\.(?:jpg|png|gif|webp|bmp|avif|mp4|mov|webm)$#D', $relative);
    }

    public function localPath(string $relative): string
    {
        if (!self::validPath($relative)) {
            throw new \RuntimeException('Invalid managed media path.');
        }
        return $this->app->config['storage_dir'] . '/' . $relative;
    }

    /** Called after validation/derivatives, before inserting the image row. */
    public function store(array $row): array
    {
        if (!isset($this->pending[$row['id']])) {
            $this->reserve($row);
        }
        $reserved = $this->pending[$row['id']]['row'];
        $row['storage_profile'] = $reserved['storage_profile'];
        $row['storage_fingerprint'] = $reserved['storage_fingerprint'];
        $this->pending[$row['id']]['row'] = $row;
        if ($row['storage_profile'] === 'local') {
            return $row;
        }
        $client = new ObjectClient($this->profile($row['storage_profile'], $row['storage_fingerprint']));
        foreach ($this->paths($row) as $index => $key) {
            $mime = $index === 0
                ? $row['mime']
                : match (strtolower(pathinfo($key, PATHINFO_EXTENSION))) {
                    'webp' => 'image/webp',
                    'jpg', 'jpeg' => 'image/jpeg',
                    'gif' => 'image/gif',
                    'avif' => 'image/avif',
                    'bmp' => 'image/bmp',
                    default => 'image/png',
                };
            $client->put($key, $this->localPath($key), $mime);
        }
        return $row;
    }

    /** Reserve cleanup before the first original or derivative file is written. */
    public function reserve(array $row): void
    {
        if (isset($this->pending[$row['id']])) {
            throw new \LogicException('An image storage reservation already exists.');
        }
        $profileId = $this->activeProfile();
        $row['storage_profile'] = $profileId;
        $row['storage_fingerprint'] = '';
        if ($profileId !== 'local') {
            $profile = $this->profile($profileId);
            $row['storage_fingerprint'] = self::fingerprint($profile);
            // Validate configuration before producing even local staging files.
            new ObjectClient($profile);
        }
        $keys = $this->paths($row);
        $journal = [
            'version' => 1, 'image_id' => $row['id'], 'profile' => $profileId,
            'fingerprint' => $row['storage_fingerprint'], 'keys' => $keys,
            'created_at' => $this->app->now(),
        ];
        [$file, $handle] = $this->writeJournal($journal);
        // Retain an exclusive OS lock until the DB transaction commits or rolls
        // back. A crashed process releases it, allowing a cleanup worker to
        // distinguish an orphan from an upload that is still in progress.
        $this->pending[$row['id']] = ['row' => $row, 'journal' => $file, 'handle' => $handle];
    }

    /** A post-commit cleanup failure must not turn a committed upload into an error. */
    public function commitPending(): void
    {
        foreach ($this->pending as $item) {
            $clean = $item['row']['storage_profile'] === 'local'
                || $this->removeLocalPaths($this->paths($item['row']));
            if ($clean) {
                @unlink($item['journal']);
            }
            flock($item['handle'], LOCK_UN);
            fclose($item['handle']);
        }
        $this->pending = [];
    }

    public function rollbackPending(): void
    {
        foreach ($this->pending as $item) {
            $clean = true;
            $row = $item['row'];
            try {
                if ($row['storage_profile'] !== 'local') {
                    $client = new ObjectClient($this->profile($row['storage_profile'], $row['storage_fingerprint']));
                    // Include the failed PUT: the server may have accepted its body
                    // before the connection broke. DELETE is deliberately idempotent.
                    foreach ($this->paths($row) as $key) {
                        try { $client->delete($key); } catch (\Throwable) { $clean = false; }
                    }
                }
            } catch (\Throwable) {
                $clean = false;
            }
            if (!$this->removeLocalPaths($this->paths($row))) {
                $clean = false;
            }
            if ($clean) {
                @unlink($item['journal']);
            }
            flock($item['handle'], LOCK_UN);
            fclose($item['handle']);
        }
        $this->pending = [];
    }

    /** ACL must be checked by the caller before any object request is made. */
    public function materialize(array $row, string $variant): array
    {
        $key = $this->variantPath($row, $variant);
        $profileId = $row['storage_profile'] ?? 'local';
        if ($profileId === 'local') {
            $path = $this->localPath($key);
            if (!is_file($path)) {
                throw new HttpError(404, '图片文件暂不可用');
            }
            return ['path' => $path, 'temporary' => false];
        }
        $client = new ObjectClient($this->profile($profileId, $row['storage_fingerprint'] ?? ''));
        $directory = $this->directory('remote-read');
        $path = tempnam($directory, 'object-');
        if ($path === false) {
            throw new \RuntimeException('Unable to create temporary object file.');
        }
        chmod($path, 0600);
        try {
            $client->download($key, $path);
            return ['path' => $path, 'temporary' => true];
        } catch (\Throwable $error) {
            @unlink($path);
            throw $error;
        }
    }

    /** The caller must authorize the owning image before reading this typed asset. */
    public function materializeRetained(array $image, array $asset): array
    {
        RetainedMedia::validate($asset);
        if ($asset['image_id'] !== $image['id'] || $asset['state'] !== 'ready') throw new HttpError(404, '辅助图片暂不可用');
        if ($asset['storage_profile'] === 'local') {
            $path = RetainedMedia::localPath($this->app->config['var_dir'], $asset['object_key'], $asset['kind'], $image['id']);
            if (!is_file($path) || filesize($path) !== (int) $asset['size'] || hash_file('sha256', $path) !== $asset['sha256']) throw new HttpError(404, '辅助图片暂不可用');
            return ['path'=>$path,'temporary'=>false];
        }
        if ($asset['storage_profile'] !== $image['storage_profile'] || $asset['fingerprint'] !== $image['storage_fingerprint']) throw new HttpError(503, '辅助媒体存储位置不一致');
        $client = new ObjectClient($this->profile($asset['storage_profile'], $asset['fingerprint']));
        $path = tempnam($this->directory('remote-read'), 'retained-');
        if ($path === false) throw new \RuntimeException('Unable to stage retained media.');
        chmod($path, 0600);
        try {
            $size = $client->download($asset['object_key'], $path);
            if ($size !== (int) $asset['size'] || hash_file('sha256', $path) !== $asset['sha256']) throw new HttpError(503, '辅助媒体校验失败');
            return ['path'=>$path,'temporary'=>true];
        } catch (\Throwable $error) { @unlink($path); throw $error; }
    }

    public function size(array $row, string $variant): int
    {
        $key = $this->variantPath($row, $variant);
        $profileId = $row['storage_profile'] ?? 'local';
        if ($profileId === 'local') {
            $size = @filesize($this->localPath($key));
            if ($size === false) {
                throw new HttpError(404, '图片文件暂不可用');
            }
            return $size;
        }
        return (new ObjectClient($this->profile($profileId, $row['storage_fingerprint'] ?? '')))->head($key);
    }

    /** Enqueue in the same transaction that deletes the corresponding DB image. */
    public function queueRemoval(array $row): void
    {
        $this->queueRemovalIfUnreferenced($row);
    }

    /** Upload a generated derivative file for an existing managed image row. */
    public function putObjectFile(array $row, string $key, string $localFile, string $mime): void
    {
        if (!self::validPath($key)) {
            throw new \RuntimeException('Invalid managed media path.');
        }
        $profileId = $row['storage_profile'] ?? 'local';
        if ($profileId === 'local') {
            $dest = $this->localPath($key);
            $dir = dirname($dest);
            if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
                throw new \RuntimeException('Unable to create derivative directory.');
            }
            if (!rename($localFile, $dest)) {
                throw new \RuntimeException('Unable to move derivative file.');
            }
            @chmod($dest, 0600);
            return;
        }
        $client = new ObjectClient($this->profile($profileId, $row['storage_fingerprint'] ?? ''));
        $client->put($key, $localFile, $mime);
    }

    /** Enqueue a superseded object key only if no other image row references it. */
    public function enqueueKeyIfUnreferenced(string $excludeImageId, string $profileId, string $fingerprint, string $key, string $assetKind = 'media'): bool
    {
        if ($assetKind === 'media') {
            if ($this->isImageObjectReferencedElsewhere($excludeImageId, $profileId, $fingerprint, $key)) {
                return false;
            }
        } elseif ($this->isRetainedObjectReferencedElsewhere($excludeImageId, $profileId, $fingerprint, $key)) {
            return false;
        }
        $this->enqueue($profileId, $fingerprint, $key, $assetKind);
        return true;
    }

    /** @return array{queued:int,skipped_shared:int} */
    public function queueRemovalIfUnreferenced(array $row, ?array $preloadedRetained = null): array
    {
        $profileId = $row['storage_profile'] ?? 'local';
        $fingerprint = $row['storage_fingerprint'] ?? '';
        $imageId = (string) ($row['id'] ?? '');
        $queued = 0;
        $skipped = 0;
        foreach ($this->paths($row) as $key) {
            if ($this->isImageObjectReferencedElsewhere($imageId, $profileId, $fingerprint, $key)) {
                $skipped++;
                continue;
            }
            $this->enqueue($profileId, $fingerprint, $key);
            $queued++;
        }
        if ($preloadedRetained === null) {
            $query = $this->app->db->prepare("SELECT * FROM retained_media_assets WHERE image_id=? AND state='ready'");
            $query->execute([$imageId]);
            $retainedRows = $query->fetchAll();
        } else {
            $retainedRows = $preloadedRetained;
        }
        foreach ($retainedRows as $asset) {
            RetainedMedia::validate($asset);
            if ($asset['storage_profile'] !== 'local' && ($asset['storage_profile'] !== $profileId || $asset['fingerprint'] !== $fingerprint)) {
                throw new \RuntimeException('Retained storage identity differs.');
            }
            if ($this->isRetainedObjectReferencedElsewhere($imageId, $asset['storage_profile'], $asset['fingerprint'], $asset['object_key'])) {
                $skipped++;
                continue;
            }
            $this->enqueue($asset['storage_profile'], $asset['fingerprint'], $asset['object_key'], $asset['kind']);
            $queued++;
        }
        return ['queued' => $queued, 'skipped_shared' => $skipped];
    }

    private function isImageObjectReferencedElsewhere(string $excludeImageId, string $profileId, string $fingerprint, string $key): bool
    {
        $stmt = $this->app->db->prepare(
            "SELECT 1 FROM images WHERE id <> ? AND (storage_profile = ? OR (? = 'local' AND storage_profile = '')) AND storage_fingerprint = ?"
            . ' AND (original_path = ? OR thumb_path = ? OR medium_path = ?) LIMIT 1'
        );
        $stmt->execute([$excludeImageId, $profileId, $profileId, $fingerprint, $key, $key, $key]);
        return (bool) $stmt->fetchColumn();
    }

    private function isRetainedObjectReferencedElsewhere(string $excludeImageId, string $profileId, string $fingerprint, string $key): bool
    {
        $stmt = $this->app->db->prepare(
            "SELECT 1 FROM retained_media_assets WHERE image_id <> ? AND (storage_profile = ? OR (? = 'local' AND storage_profile = '')) AND fingerprint = ? AND object_key = ? LIMIT 1"
        );
        $stmt->execute([$excludeImageId, $profileId, $profileId, $fingerprint, $key]);
        return (bool) $stmt->fetchColumn();
    }

    public function remove(array $row): void
    {
        $this->queueRemoval($row);
        $this->runCleanup(3);
    }

    public function runCleanup(int $limit = 30): array
    {
        if ($this->app->db->inTransaction()) {
            throw new \LogicException('Storage cleanup must run outside a database transaction.');
        }
        $limit = max(1, min(300, $limit));
        $this->recoverJournals($limit);
        $query = $this->app->db->prepare('SELECT * FROM storage_cleanup ORDER BY created_at, id LIMIT ?');
        $query->bindValue(1, $limit, \PDO::PARAM_INT);
        $query->execute();
        $result = ['removed' => 0, 'failed' => 0, 'pending' => 0];
        foreach ($query->fetchAll() as $job) {
            try {
                $kind = $job['asset_kind'] ?? 'media';
                if (!($kind === 'media' ? self::validPath($job['object_key']) : RetainedMedia::validKey($job['object_key'], $kind))) {
                    throw new \RuntimeException('Invalid cleanup path.');
                }
                if ($job['profile'] === 'local') {
                    $path = $kind === 'media' ? $this->localPath($job['object_key']) : RetainedMedia::localPath($this->app->config['var_dir'], $job['object_key'], $kind, substr(basename($job['object_key']), 0, 20));
                    if (is_file($path) && !unlink($path)) {
                        throw new \RuntimeException('Local file deletion failed.');
                    }
                } else {
                    (new ObjectClient($this->profile($job['profile'], $job['fingerprint'])))->delete($job['object_key']);
                }
                $delete = $this->app->db->prepare('DELETE FROM storage_cleanup WHERE id = ?');
                $delete->execute([$job['id']]);
                ++$result['removed'];
            } catch (\Throwable) {
                // Never persist provider response bodies, signed URLs or credentials.
                $update = $this->app->db->prepare('UPDATE storage_cleanup SET attempts = attempts + 1, last_error = ? WHERE id = ?');
                $update->execute(['Storage cleanup failed; check profile configuration and provider availability.', $job['id']]);
                ++$result['failed'];
            }
        }
        $result['pending'] = (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn();
        return $result;
    }

    public function status(): array
    {
        $active = $this->activeProfile();
        $configured = true;
        $driver = 'local';
        if ($active !== 'local') {
            try { $profile = $this->profile($active); new ObjectClient($profile); $driver = $profile['driver']; }
            catch (\Throwable) { $configured = false; $driver = 'unavailable'; }
        }
        return ['profile' => $active, 'driver' => $driver, 'configured' => $configured,
            'pending_cleanup' => (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn()];
    }

    private function profile(string $id, ?string $fingerprint = null): array
    {
        $profile = $this->app->config['storage']['profiles'][$id] ?? null;
        if (!is_array($profile) || !in_array($profile['driver'] ?? null, ['oss', 's3'], true)) {
            throw new HttpError(503, '图片存储配置暂不可用');
        }
        if ($fingerprint !== null && (!preg_match('/^[a-f0-9]{64}$/D', $fingerprint) || !hash_equals($fingerprint, self::fingerprint($profile)))) {
            throw new HttpError(503, '图片存储配置已变更，请恢复原存储配置');
        }
        return $profile;
    }

    private function paths(array $row): array
    {
        $paths = [];
        foreach (['original_path', 'thumb_path', 'medium_path'] as $column) {
            $path = $row[$column] ?? null;
            if (!is_string($path) || !self::validPath($path)) {
                throw new \RuntimeException('Invalid managed image path.');
            }
            $paths[] = $path;
        }
        return array_values(array_unique($paths));
    }

    private function variantPath(array $row, string $variant): string
    {
        $column = match ($variant) { 'original' => 'original_path', 'thumb' => 'thumb_path', 'medium' => 'medium_path', default => throw new \InvalidArgumentException('Invalid media variant.') };
        $key = $row[$column] ?? null;
        if (!is_string($key) || !self::validPath($key)) {
            throw new \RuntimeException('Invalid managed image path.');
        }
        return $key;
    }

    /** Migrated derivatives keep their original encoding; new ones remain PNG. */
    public static function variantMime(array $row, string $variant): string
    {
        if ($variant === 'original') return $row['mime'];
        $path = $row[$variant . '_path'] ?? '';
        return match (strtolower(pathinfo($path, PATHINFO_EXTENSION))) {
            'jpg', 'jpeg' => 'image/jpeg', 'gif' => 'image/gif',
            'webp' => 'image/webp', 'bmp' => 'image/bmp', 'avif' => 'image/avif',
            'png' => 'image/png', default => throw new \RuntimeException('Invalid derivative format.'),
        };
    }

    private function directory(string $name): string
    {
        $path = $this->app->config['var_dir'] . '/' . $name;
        if (!is_dir($path) && !mkdir($path, 0700, true) && !is_dir($path)) {
            throw new \RuntimeException('Unable to create storage working directory.');
        }
        return $path;
    }

    private function writeJournal(array $data): array
    {
        $file = $this->directory('storage-journal') . '/' . $data['image_id'] . '.json';
        $handle = fopen($file, 'x+b');
        if ($handle === false || !flock($handle, LOCK_EX)) {
            if (is_resource($handle)) fclose($handle);
            throw new \RuntimeException('Unable to record storage rollback journal.');
        }
        chmod($file, 0600);
        $json = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        if (fwrite($handle, $json) !== strlen($json) || !fflush($handle)) {
            flock($handle, LOCK_UN); fclose($handle); @unlink($file);
            throw new \RuntimeException('Unable to flush storage rollback journal.');
        }
        if (function_exists('fsync')) fsync($handle);
        return [$file, $handle];
    }

    private function enqueue(string $profile, string $fingerprint, string $key, string $assetKind = 'media'): void
    {
        if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $profile) || !($assetKind === 'media' ? self::validPath($key) : RetainedMedia::validKey($key, $assetKind))
            || ($profile !== 'local' && !preg_match('/^[a-f0-9]{64}$/D', $fingerprint))) {
            throw new \RuntimeException('Invalid cleanup reference.');
        }
        $id = hash('sha256', $profile . "\0" . $fingerprint . "\0" . $key);
        $query = $this->app->db->prepare('INSERT OR IGNORE INTO storage_cleanup (id, profile, fingerprint, object_key, created_at, attempts, last_error, asset_kind) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
        $query->execute([$id, $profile, $fingerprint, $key, $this->app->now(), '', $assetKind]);
    }

    private function removeLocalPaths(array $keys): bool
    {
        $success = true;
        foreach ($keys as $key) {
            $path = $this->localPath($key);
            if (is_file($path) && !@unlink($path)) $success = false;
        }
        return $success;
    }

    private function recoverJournals(int $limit): void
    {
        $directory = $this->directory('storage-journal');
        $files = glob($directory . '/*.json') ?: [];
        $processed = 0;
        foreach ($files as $file) {
            if ($processed >= $limit) break;
            if (is_link($file) || !preg_match('/^[a-f0-9]{20}\.json$/D', basename($file))) continue;
            $handle = fopen($file, 'r+b');
            if ($handle === false) continue;
            if (!flock($handle, LOCK_EX | LOCK_NB)) { fclose($handle); continue; }
            try {
                $raw = stream_get_contents($handle, 16_385);
                if (!is_string($raw) || strlen($raw) > 16_384) continue;
                $journal = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
                if (!is_array($journal) || ($journal['version'] ?? null) !== 1
                    || ($journal['image_id'] ?? '') . '.json' !== basename($file)
                    || !is_array($journal['keys'] ?? null) || count($journal['keys']) < 1 || count($journal['keys']) > 3) continue;
                foreach ($journal['keys'] as $key) if (!is_string($key) || !self::validPath($key)) throw new \RuntimeException('Invalid journal key.');
                $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
                $query->execute([$journal['image_id']]);
                $row = $query->fetch();
                if ($row) {
                    if (($row['storage_profile'] ?? 'local') !== ($journal['profile'] ?? null)
                        || ($row['storage_fingerprint'] ?? '') !== ($journal['fingerprint'] ?? null)
                        || $this->paths($row) !== $journal['keys']) continue;
                    if ($row['storage_profile'] !== 'local' && !$this->removeLocalPaths($journal['keys'])) continue;
                } else {
                    $this->app->db->beginTransaction();
                    try {
                        foreach ($journal['keys'] as $key) {
                            $this->enqueue($journal['profile'], $journal['fingerprint'], $key);
                            // A rollback can also leave staging files when a
                            // disk or permission failure prevented unlinking.
                            $this->enqueue('local', '', $key);
                        }
                        $this->app->db->commit();
                    } catch (\Throwable $error) {
                        if ($this->app->db->inTransaction()) $this->app->db->rollBack();
                        throw $error;
                    }
                    $this->removeLocalPaths($journal['keys']);
                }
                @unlink($file);
                ++$processed;
            } catch (\Throwable) {
                error_log('Gallery: storage journal recovery needs attention.');
            } finally {
                flock($handle, LOCK_UN); fclose($handle);
            }
        }
    }
}
