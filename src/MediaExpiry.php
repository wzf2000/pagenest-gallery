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
        $now = $this->app->now();
        $dueWhere = '((expires_at IS NOT NULL AND expires_at<=?) OR (deleted_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after<=?))';
        $q = $this->app->db->prepare('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN expires_at IS NOT NULL AND expires_at<=? THEN 1 ELSE 0 END),0) AS media_due, COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after<=? THEN 1 ELSE 0 END),0) AS trash_due FROM images WHERE ' . $dueWhere);
        $q->execute([$now, $now, $now, $now]);
        $counts = $q->fetch() ?: [];
        $expired = (int) ($counts['total'] ?? 0);
        $purgedSessions = UserSessions::purgeExpired($this->app->db, $now, false);
        $purgedWatermarkCache = ShareWatermark::purgeExpiredCache($this->app->config['var_dir'], false);
        $report = ['ok' => true, 'mode' => $execute ? 'execute' : 'dry-run', 'expired' => $expired,
            'expired_media' => (int) ($counts['media_due'] ?? 0), 'expired_trash' => (int) ($counts['trash_due'] ?? 0),
            'selected' => min($limit, $expired), 'deleted_images' => 0, 'purged_trash_images' => 0, 'queued_objects' => 0,
            'purged_sessions' => $purgedSessions, 'purged_watermark_cache' => $purgedWatermarkCache,
            'failed_images' => 0, 'cleanup' => null, 'business_writes_performed' => false];
        if (!$execute) return $report;
        $lockPath = $this->app->config['var_dir'] . '/media-expiry.lock';
        if (is_link($lockPath)) throw new \RuntimeException('Invalid expiry lock.');
        $lock = fopen($lockPath, 'c+');
        if ($lock === false) throw new \RuntimeException('Unable to open expiry lock.');
        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) return $report + ['busy' => true];
            $q = $this->app->db->prepare('SELECT id FROM images WHERE ' . $dueWhere . ' ORDER BY COALESCE(purge_after, expires_at), id LIMIT ?');
            $q->bindValue(1, $now); $q->bindValue(2, $now); $q->bindValue(3, $limit, PDO::PARAM_INT); $q->execute();
            $ids = $q->fetchAll(PDO::FETCH_COLUMN); $q->closeCursor();
            $report['selected'] = count($ids);
            foreach ($ids as $id) {
                $this->app->db->beginTransaction();
                try {
                    $this->app->db->exec('UPDATE images SET id=id WHERE 0');
                    $query = $this->app->db->prepare('SELECT * FROM images WHERE id=? AND ' . $dueWhere);
                    $query->execute([$id, $now, $now]); $row = $query->fetch(); $query->closeCursor();
                    if (!$row) { $this->app->db->rollBack(); continue; }
                    $before = (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn();
                    (new StorageManager($this->app))->queueRemoval($row);
                    $query = $this->app->db->prepare("DELETE FROM legacy_aliases WHERE target_id=? AND kind IN ('image','media')");
                    $query->execute([$id]);
                    $query = $this->app->db->prepare('UPDATE albums SET cover_image_id=NULL WHERE cover_image_id=?');
                    $query->execute([$id]);
                    SearchIndex::remove($this->app->db, $id);
                    ShareLinks::deleteForImages($this->app->db, [$id]);
                    $query = $this->app->db->prepare('DELETE FROM images WHERE id=? AND ' . $dueWhere);
                    $query->execute([$id, $now, $now]);
                    if ($query->rowCount() !== 1) throw new \RuntimeException('Expiry row changed during maintenance.');
                    $after = (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn();
                    $isTrashPurge = ($row['deleted_at'] ?? null) !== null;
                    AuditLog::record($this->app, 'image.expiry_purge', 'image', $id, [
                        'reason' => $isTrashPurge ? 'trash_retention_expired' : 'media_expired',
                        'user_id' => $row['user_id'],
                        'size' => (int) $row['size'],
                    ], ['id' => null, 'username' => 'system/expiry']);
                    $this->app->db->commit();
                    ++$report['deleted_images'];
                    if ($isTrashPurge) ++$report['purged_trash_images'];
                    $report['queued_objects'] += $after - $before;
                    $report['business_writes_performed'] = true;
                } catch (\Throwable) {
                    if ($this->app->db->inTransaction()) $this->app->db->rollBack();
                    ++$report['failed_images'];
                }
            }
            // Object failures do not restore a deleted/expired image. Its
            // queue record retains the pinned profile and is safely retried.
            if ($cleanupLimit > 0) $report['cleanup'] = (new StorageManager($this->app))->runCleanup($cleanupLimit);
            $report['purged_sessions'] = UserSessions::purgeExpired($this->app->db, $now, true);
            $report['purged_watermark_cache'] = ShareWatermark::purgeExpiredCache($this->app->config['var_dir'], true);
            if (($report['cleanup']['removed'] ?? 0) > 0 || ($report['cleanup']['failed'] ?? 0) > 0 || $report['purged_sessions'] > 0 || $report['purged_watermark_cache'] > 0) {
                $report['business_writes_performed'] = true;
            }
            $report['ok'] = $report['failed_images'] === 0 && (($report['cleanup']['failed'] ?? 0) === 0);
            return $report;
        } finally {
            flock($lock, LOCK_UN); fclose($lock);
        }
    }
}
