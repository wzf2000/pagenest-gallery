<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Storage\StorageManager;
use PDO;

/** Explicit bounded maintenance; media bytes are deleted only through the durable queue. */
final class MediaExpiry
{
    public function __construct(private readonly App $app) {}

    public function run(bool $execute = false, int $limit = 100, int $cleanupLimit = 300): array
    {
        if ($limit < 1 || $limit > 1000 || $cleanupLimit < 0 || $cleanupLimit > 300) {
            throw new \InvalidArgumentException('Expiry limits are invalid.');
        }
        $q = $this->app->db->prepare('SELECT COUNT(*) FROM images WHERE expires_at IS NOT NULL AND expires_at<=?');
        $q->execute([$this->app->now()]);
        $expired = (int) $q->fetchColumn();
        $report = ['ok' => true, 'mode' => $execute ? 'execute' : 'dry-run', 'expired' => $expired,
            'selected' => min($limit, $expired), 'deleted_images' => 0, 'queued_objects' => 0,
            'failed_images' => 0, 'cleanup' => null, 'business_writes_performed' => false];
        if (!$execute) return $report;
        $lockPath = $this->app->config['var_dir'] . '/media-expiry.lock';
        if (is_link($lockPath)) throw new \RuntimeException('Invalid expiry lock.');
        $lock = fopen($lockPath, 'c+');
        if ($lock === false) throw new \RuntimeException('Unable to open expiry lock.');
        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) return $report + ['busy' => true];
            $q = $this->app->db->prepare('SELECT id FROM images WHERE expires_at IS NOT NULL AND expires_at<=? ORDER BY expires_at,id LIMIT ?');
            $q->bindValue(1, $this->app->now()); $q->bindValue(2, $limit, PDO::PARAM_INT); $q->execute();
            $ids = $q->fetchAll(PDO::FETCH_COLUMN); $q->closeCursor();
            $report['selected'] = count($ids);
            foreach ($ids as $id) {
                $this->app->db->beginTransaction();
                try {
                    $this->app->db->exec('UPDATE images SET id=id WHERE 0');
                    $query = $this->app->db->prepare('SELECT * FROM images WHERE id=? AND expires_at IS NOT NULL AND expires_at<=?');
                    $query->execute([$id, $this->app->now()]); $row = $query->fetch(); $query->closeCursor();
                    if (!$row) { $this->app->db->rollBack(); continue; }
                    $before = (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn();
                    (new StorageManager($this->app))->queueRemoval($row);
                    $query = $this->app->db->prepare("DELETE FROM legacy_aliases WHERE target_id=? AND kind IN ('image','media')");
                    $query->execute([$id]);
                    $query = $this->app->db->prepare('UPDATE albums SET cover_image_id=NULL WHERE cover_image_id=?');
                    $query->execute([$id]);
                    $query = $this->app->db->prepare('DELETE FROM images WHERE id=? AND expires_at IS NOT NULL AND expires_at<=?');
                    $query->execute([$id, $this->app->now()]);
                    if ($query->rowCount() !== 1) throw new \RuntimeException('Expiry row changed during maintenance.');
                    $after = (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn();
                    $this->app->db->commit();
                    ++$report['deleted_images']; $report['queued_objects'] += $after - $before;
                    $report['business_writes_performed'] = true;
                } catch (\Throwable) {
                    if ($this->app->db->inTransaction()) $this->app->db->rollBack();
                    ++$report['failed_images'];
                }
            }
            // Object failures do not restore a deleted/expired image. Its
            // queue record retains the pinned profile and is safely retried.
            if ($cleanupLimit > 0) $report['cleanup'] = (new StorageManager($this->app))->runCleanup($cleanupLimit);
            if (($report['cleanup']['removed'] ?? 0) > 0 || ($report['cleanup']['failed'] ?? 0) > 0) $report['business_writes_performed'] = true;
            $report['ok'] = $report['failed_images'] === 0 && (($report['cleanup']['failed'] ?? 0) === 0);
            return $report;
        } finally {
            flock($lock, LOCK_UN); fclose($lock);
        }
    }
}
