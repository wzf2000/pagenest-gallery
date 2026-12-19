<?php
declare(strict_types=1);

namespace Gallery;

/** Account-owned, fixed-size resumable uploads; paths never come from request input. */
final class ChunkUploads
{
    public const CHUNK_SIZE = 1048576;
    private const TTL = 86400;

    public function __construct(private readonly App $app) {}

    public function create(array $input): array
    {
        $user = $this->app->requireUser();
        $filename = $input['filename'] ?? null; $size = $input['size'] ?? null; $hash = $input['sha256'] ?? null;
        if (!is_string($filename) || $filename === '' || !mb_check_encoding($filename, 'UTF-8') || mb_strlen($filename) > 180
            || preg_match('/[\\\\\/\p{Cc}]/u', $filename) || in_array($filename, ['.', '..'], true)) throw new HttpError(422, '文件名无效');
        $maxChunkedBytes = min((int) $this->app->config['max_upload_bytes'], 256 * self::CHUNK_SIZE);
        if (!is_int($size) || $size < 1 || $size > $maxChunkedBytes) throw new HttpError(413, '分片上传文件为空或超过大小限制');
        if (!is_string($hash) || !preg_match('/^[a-f0-9]{64}$/D', $hash)) throw new HttpError(422, '请提供完整文件的 SHA256');
        $fields = $input['fields'] ?? [];
        if (!is_array($fields) || (array_is_list($fields) && $fields !== [])
            || array_diff(array_keys($fields), ['title','description','visibility','album_id','tags','category_id','sensitive','expires_at','expires_in','exif_mode','is_panorama','deduplicate']) !== []) throw new HttpError(422, '上传元数据无效');
        $uploads = new UploadService($this->app);
        if (array_key_exists('title', $fields)) $fields['title'] = $uploads->text($fields['title'], 200, '标题');
        if (array_key_exists('description', $fields)) $fields['description'] = $uploads->text($fields['description'], 5000, '描述');
        $fields['visibility'] = $uploads->visibility($fields['visibility'] ?? 'public');
        $resolvedAlbum = $uploads->albumId($fields['album_id'] ?? null);
        if ($resolvedAlbum !== null || array_key_exists('album_id', $fields)) {
            $fields['album_id'] = $resolvedAlbum;
        }
        (new ContentMetadata($this->app))->validateInput($fields);
        (new MediaDetails($this->app))->validateUpload($fields);
        AuthSession::rateLimit($this->app, 'chunk-start-ip', $this->app->clientAddress(), 30, 3600);
        $id = $this->app->id(); $now = $this->app->now(); $expires = gmdate('Y-m-d\TH:i:s\Z', time() + self::TTL);
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $query = $this->app->db->prepare("SELECT COUNT(*) FROM upload_jobs WHERE user_id=? AND state='pending' AND expires_at>?");
            $query->execute([$user['id'], $now]);
            if ((int) $query->fetchColumn() >= 3) throw new HttpError(429, '最多同时保留 3 个未完成上传，请先完成或取消');
            $skipQuotaPrecheck = false;
            if (!empty($fields['deduplicate'])) {
                $dupCheck = $this->app->db->prepare('SELECT 1 FROM images WHERE user_id=? AND deleted_at IS NULL AND (source_sha256=? OR sha256=?) LIMIT 1');
                $dupCheck->execute([$user['id'], $hash, $hash]);
                $skipQuotaPrecheck = (bool) $dupCheck->fetchColumn();
            }
            if (!$skipQuotaPrecheck) {
                StorageQuota::assertAvailable($this->app, $user['id'], $size, true);
            }
            $query = $this->app->db->prepare("INSERT INTO upload_jobs(id,user_id,filename,size,sha256,fields_json,state,created_at,expires_at) VALUES(?,?,?,?,?,?,'pending',?,?)");
            $query->execute([$id, $user['id'], $filename, $size, $hash, json_encode($fields, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR), $now, $expires]);
            $this->directory($id, true);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            $this->app->db->exec('ROLLBACK');
            $this->removeParts($id);
            throw $error;
        }
        return $this->status($id);
    }

    public function status(string $id): array
    {
        return $this->withJob($id, fn (array $job): array => $this->view($job));
    }

    public function put(string $id, int $index, string $bytes): array
    {
        return $this->withJob($id, function (array $job) use ($id, $index, $bytes): array {
            if ($job['state'] !== 'pending') throw new HttpError(409, '上传已经完成，不能再写入分片');
            $expected = $this->expectedSize($job, $index);
            if (strlen($bytes) !== $expected) throw new HttpError(422, '分片大小与声明不一致');
            $directory = $this->directory($id, true); $path = $directory . '/' . $index . '.part';
            if (file_exists($path) || is_link($path)) {
                $existing = $this->readPart($path, $expected);
                if (!hash_equals(hash('sha256', $existing), hash('sha256', $bytes))) throw new HttpError(409, '已收到不同内容的同编号分片，请取消后重新上传');
                return $this->view($job);
            }
            $temporary = $directory . '/.' . bin2hex(random_bytes(12)) . '.tmp'; $handle = null;
            try {
                $handle = fopen($temporary, 'xb');
                if ($handle === false || fwrite($handle, $bytes) !== $expected || !fflush($handle)) throw new \RuntimeException('Unable to stage upload chunk.');
                if (function_exists('fsync') && !fsync($handle)) throw new \RuntimeException('Unable to flush upload chunk.');
                fclose($handle); $handle = null;
                if (!rename($temporary, $path)) throw new \RuntimeException('Unable to finalize upload chunk.');
                chmod($path, 0600);
            } finally {
                if (is_resource($handle)) fclose($handle);
                if (is_file($temporary)) unlink($temporary);
            }
            return $this->view($job);
        });
    }

    public function complete(string $id): array
    {
        return $this->withJob($id, function (array $job) use ($id): array {
            if ($job['state'] === 'complete') return ['items' => [$this->completedImage($job)], 'delete_tokens' => [], 'created' => false];
            $received = $this->received($job); $count = $this->count($job);
            if (count($received) !== $count) throw new HttpError(409, '尚有分片未上传，请继续上传缺少的分片');
            $incoming = $this->app->config['var_dir'] . '/incoming';
            if (is_link($incoming)) throw new \RuntimeException('Unsafe incoming upload directory.');
            if (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming)) throw new \RuntimeException('Unable to create incoming upload directory.');
            $temporary = tempnam($incoming, 'chunks-');
            if ($temporary === false) throw new \RuntimeException('Unable to assemble upload.');
            try {
                $handle = fopen($temporary, 'wb');
                if ($handle === false) throw new \RuntimeException('Unable to open assembled upload.');
                $hash = hash_init('sha256'); $total = 0;
                try {
                    $directory = $this->directory($id, false);
                    for ($index = 1; $index <= $count; ++$index) {
                        $bytes = $this->readPart($directory . '/' . $index . '.part', $this->expectedSize($job, $index));
                        hash_update($hash, $bytes); $length = strlen($bytes);
                        if (fwrite($handle, $bytes) !== $length) throw new \RuntimeException('Unable to assemble upload chunk.');
                        $total += $length;
                    }
                    if (!fflush($handle) || $total !== (int) $job['size']) throw new \RuntimeException('Assembled upload size mismatch.');
                } finally { fclose($handle); }
                if (!hash_equals($job['sha256'], hash_final($hash))) throw new HttpError(422, '完整文件 SHA256 不一致，请取消后重新开始');
                $fields = json_decode($job['fields_json'], true, 32, JSON_THROW_ON_ERROR);
                $result = (new UploadService($this->app))->uploadManagedFile($temporary, $fields, $job['filename'], function (array $items) use ($id, $job): void {
                    if (!$this->app->db->inTransaction() || count($items) !== 1 || ($items[0]['user_id'] ?? null) !== $job['user_id']) throw new \RuntimeException('Upload job completion requires the image transaction.');
                    $query = $this->app->db->prepare("UPDATE upload_jobs SET state='complete',image_id=? WHERE id=? AND user_id=? AND state='pending' AND expires_at>?");
                    $query->execute([$items[0]['id'], $id, $job['user_id'], $this->app->now()]);
                    if ($query->rowCount() !== 1) throw new HttpError(409, '上传任务状态已变化，请刷新重试');
                });
                // The database commit is authoritative. Cleanup failures can be
                // retried by the expiry job without creating a second image.
                if (!$this->removeParts($id)) error_log('Gallery: completed upload chunk cleanup is pending.');
                return $result + ['created' => true];
            } finally {
                if (is_file($temporary)) unlink($temporary);
            }
        });
    }

    public function cancel(string $id): void
    {
        $this->withJob($id, function (array $job) use ($id): void {
            // A lost completion response must remain recoverable. Removing a
            // completed job here could orphan a public image while a retry
            // creates a second, more private copy of the same upload.
            if ($job['state'] !== 'pending') throw new HttpError(409, '上传已经完成，请先取回上传结果并修改现有文件');
            $query = $this->app->db->prepare("DELETE FROM upload_jobs WHERE id=? AND user_id=? AND state='pending'");
            $query->execute([$id, $job['user_id']]);
            if ($query->rowCount() !== 1) throw new HttpError(409, '上传任务状态已变化，请刷新后取回结果');
            if (!$this->removeParts($id)) error_log('Gallery: cancelled upload chunk cleanup is pending.');
        });
    }

    /** Trusted CLI housekeeping only; completed image records and media are never deleted. */
    public function cleanup(bool $execute = false, int $limit = 100): array
    {
        if ($limit < 1 || $limit > 1000) throw new \InvalidArgumentException('Cleanup limit must be 1..1000.');
        $query = $this->app->db->prepare('SELECT id FROM upload_jobs WHERE expires_at<=? ORDER BY expires_at,id LIMIT ?');
        $query->bindValue(1, $this->app->now()); $query->bindValue(2, $limit, \PDO::PARAM_INT); $query->execute();
        $ids = $query->fetchAll(\PDO::FETCH_COLUMN); $report = ['mode' => $execute ? 'execute' : 'dry-run', 'expired' => count($ids), 'removed' => 0, 'busy' => 0, 'orphans_removed' => 0, 'failed' => 0];
        if (!$execute) return $report;
        foreach ($ids as $id) {
            $lock = null;
            try {
                $lock = $this->lock($id, false);
                if ($lock === null) { ++$report['busy']; continue; }
                $query = $this->app->db->prepare('DELETE FROM upload_jobs WHERE id=? AND expires_at<=?'); $query->execute([$id, $this->app->now()]);
                if ($query->rowCount() === 1) { $this->removeParts($id) ? ++$report['removed'] : ++$report['failed']; }
            } catch (\Throwable) { ++$report['failed']; }
            finally { if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); $this->removeLockIfAbsent($id); } }
        }
        // A deleted user can leave temporary parts after the FK removes its job.
        // Only stale, canonical managed directories are candidates; never recurse.
        $root = $this->root(false);
        if (is_dir($root)) foreach (new \DirectoryIterator($root) as $entry) {
            if ($report['orphans_removed'] >= $limit) break;
            $id = $entry->getFilename();
            if (!preg_match('/^[a-f0-9]{20}$/D', $id) || $entry->isLink() || !$entry->isDir() || $entry->getMTime() > time() - self::TTL) continue;
            $query = $this->app->db->prepare('SELECT 1 FROM upload_jobs WHERE id=?'); $query->execute([$id]);
            if ($query->fetchColumn()) continue;
            $lock = null;
            try {
                $lock = $this->lock($id, false); if ($lock === null) { ++$report['busy']; continue; }
                $query->execute([$id]);
                if (!$query->fetchColumn()) $this->removeParts($id) ? ++$report['orphans_removed'] : ++$report['failed'];
            } catch (\Throwable) { ++$report['failed']; }
            finally { if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); $this->removeLockIfAbsent($id); } }
        }
        return $report;
    }

    private function withJob(string $id, \Closure $operation): mixed
    {
        $user = $this->app->requireUser(); $this->find($id, $user['id']);
        $lock = $this->lock($id, true);
        try {
            $job = $this->find($id, $user['id']);
            if ($job['expires_at'] <= $this->app->now()) throw new HttpError(410, '上传任务已过期，请重新开始');
            return $operation($job);
        } finally { flock($lock, LOCK_UN); fclose($lock); $this->removeLockIfAbsent($id); }
    }

    private function find(string $id, string $user): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) throw new HttpError(404, '未找到上传任务');
        $query = $this->app->db->prepare('SELECT * FROM upload_jobs WHERE id=? AND user_id=?'); $query->execute([$id, $user]);
        $job = $query->fetch(); if (!$job) throw new HttpError(404, '未找到上传任务');
        return $job;
    }

    private function view(array $job): array
    {
        return ['id' => $job['id'], 'filename' => $job['filename'], 'sha256' => $job['sha256'], 'size' => (int) $job['size'],
            'chunk_size' => self::CHUNK_SIZE, 'chunk_count' => $this->count($job), 'received' => $this->received($job), 'expires_at' => $job['expires_at'], 'state' => $job['state']];
    }

    private function completedImage(array $job): array
    {
        if ($job['image_id'] === null) throw new HttpError(410, '已完成上传对应的文件已经删除');
        $query = $this->app->db->prepare('SELECT * FROM images WHERE id=? AND user_id=? AND deleted_at IS NULL'); $query->execute([$job['image_id'], $job['user_id']]);
        $row = $query->fetch(); if (!$row) throw new HttpError(410, '已完成上传对应的文件已经删除');
        if (!$this->app->imageVisible($row)) throw new HttpError(404, '未找到可访问的文件');
        return $row;
    }

    private function count(array $job): int { return (int) ceil((int) $job['size'] / self::CHUNK_SIZE); }
    private function expectedSize(array $job, int $index): int
    {
        $count = $this->count($job);
        if ($index < 1 || $index > $count) throw new HttpError(422, '分片编号超出范围');
        return $index === $count ? (int) $job['size'] - ($count - 1) * self::CHUNK_SIZE : self::CHUNK_SIZE;
    }

    private function received(array $job): array
    {
        $directory = $this->directory($job['id'], false); $received = [];
        if (!is_dir($directory)) return [];
        for ($index = 1; $index <= $this->count($job); ++$index) {
            $path = $directory . '/' . $index . '.part';
            if (is_link($path)) throw new \RuntimeException('Unsafe upload chunk.');
            if (is_file($path)) {
                $stat = lstat($path);
                if ($stat !== false && ($stat['mode'] & 0170000) === 0100000 && $stat['size'] === $this->expectedSize($job, $index)) $received[] = $index;
            }
        }
        return $received;
    }

    private function readPart(string $path, int $expected): string
    {
        $stat = lstat($path);
        if ($stat === false || ($stat['mode'] & 0170000) !== 0100000 || $stat['size'] !== $expected || ($stat['nlink'] ?? 1) !== 1) throw new HttpError(409, '分片不完整或不可读取');
        $handle = fopen($path, 'rb'); if ($handle === false) throw new \RuntimeException('Unable to read upload chunk.');
        try {
            $opened = fstat($handle);
            if ($opened === false || $opened['ino'] !== $stat['ino'] || $opened['dev'] !== $stat['dev']) throw new \RuntimeException('Upload chunk changed during access.');
            $bytes = stream_get_contents($handle, $expected + 1);
            if (!is_string($bytes) || strlen($bytes) !== $expected) throw new HttpError(409, '分片不完整或不可读取');
            return $bytes;
        } finally { fclose($handle); }
    }

    private function root(bool $create): string
    {
        $root = $this->app->config['var_dir'] . '/upload-parts';
        if (is_link($root)) throw new \RuntimeException('Unsafe upload parts directory.');
        if (!is_dir($root) && $create && !mkdir($root, 0700, true) && !is_dir($root)) throw new \RuntimeException('Unable to create upload parts directory.');
        return $root;
    }

    private function directory(string $id, bool $create): string
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) throw new \RuntimeException('Invalid managed upload identifier.');
        $directory = $this->root($create) . '/' . $id;
        if (is_link($directory)) throw new \RuntimeException('Unsafe upload job directory.');
        if (!is_dir($directory) && $create && !mkdir($directory, 0700) && !is_dir($directory)) throw new \RuntimeException('Unable to create upload job directory.');
        return $directory;
    }

    private function lock(string $id, bool $blocking): mixed
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) throw new \RuntimeException('Invalid upload lock identifier.');
        $path = $this->root(true) . '/' . $id . '.lock';
        if (is_link($path)) throw new \RuntimeException('Unsafe upload job lock.');
        $handle = fopen($path, 'c'); if ($handle === false) throw new \RuntimeException('Unable to open upload job lock.');
        $stat = fstat($handle); $named = lstat($path);
        if ($stat === false || $named === false || ($stat['mode'] & 0170000) !== 0100000 || ($stat['nlink'] ?? 1) !== 1 || $stat['ino'] !== $named['ino'] || $stat['dev'] !== $named['dev']) { fclose($handle); throw new \RuntimeException('Unsafe upload job lock.'); }
        chmod($path, 0600);
        if (!flock($handle, LOCK_EX | ($blocking ? 0 : LOCK_NB))) {
            fclose($handle);
            if ($blocking) throw new \RuntimeException('Unable to lock upload job.');
            return null;
        }
        return $handle;
    }

    private function removeParts(string $id): bool
    {
        try { $directory = $this->directory($id, false); } catch (\Throwable) { return false; }
        if (!is_dir($directory)) return true;
        $ok = true;
        foreach (new \DirectoryIterator($directory) as $entry) {
            if ($entry->isDot()) continue;
            $name = $entry->getFilename();
            if (!preg_match('/^(?:[1-9][0-9]{0,2}\.part|\.[a-f0-9]{24}\.tmp)$/D', $name) || ($entry->isDir() && !$entry->isLink())) { $ok = false; continue; }
            if (!unlink($entry->getPathname())) $ok = false;
        }
        return $ok && rmdir($directory);
    }

    private function removeLockIfAbsent(string $id): void
    {
        $query = $this->app->db->prepare('SELECT 1 FROM upload_jobs WHERE id=?'); $query->execute([$id]);
        if (!$query->fetchColumn()) {
            $path = $this->root(false) . '/' . $id . '.lock';
            if (is_file($path) && !is_link($path)) unlink($path);
        }
    }
}
