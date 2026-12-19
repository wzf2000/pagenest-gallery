<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Storage\StorageManager;
use PDO;

/** Storage analytics, largest-file inspection, and safe same-owner duplicate governance. */
final class StorageGovernance
{
    public function __construct(private readonly App $app)
    {
    }

    public function personalBreakdown(string $userId): array
    {
        $usage = StorageQuota::userUsage($this->app, $userId, true);
        $albumsCount = 0;
        if ($this->app->features['albums'] ?? false) {
            $stmt = $this->app->db->prepare('SELECT COUNT(*) FROM albums WHERE user_id = ?');
            $stmt->execute([$userId]);
            $albumsCount = (int) $stmt->fetchColumn();
        }

        $byAlbumStmt = $this->app->db->prepare(
            "SELECT i.album_id, COALESCE(a.title, '') AS album_title, COUNT(*) AS images, COALESCE(SUM(i.size), 0) AS bytes"
            . ' FROM images i LEFT JOIN albums a ON a.id = i.album_id'
            . ' WHERE i.user_id = ? AND i.deleted_at IS NULL'
            . ' GROUP BY i.album_id ORDER BY bytes DESC, images DESC LIMIT 50'
        );
        $byAlbumStmt->execute([$userId]);
        $byAlbum = array_map(static fn (array $r): array => [
            'album_id' => $r['album_id'],
            'album_title' => $r['album_id'] === null ? '' : (string) $r['album_title'],
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $byAlbumStmt->fetchAll(PDO::FETCH_ASSOC));

        $byTypeStmt = $this->app->db->prepare(
            'SELECT mime, COUNT(*) AS images, COALESCE(SUM(size), 0) AS bytes'
            . ' FROM images WHERE user_id = ? AND deleted_at IS NULL'
            . ' GROUP BY mime ORDER BY bytes DESC, images DESC'
        );
        $byTypeStmt->execute([$userId]);
        $byType = array_map(static fn (array $r): array => [
            'mime' => (string) $r['mime'],
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $byTypeStmt->fetchAll(PDO::FETCH_ASSOC));

        $byMonthStmt = $this->app->db->prepare(
            'SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS images, COALESCE(SUM(size), 0) AS bytes'
            . ' FROM images WHERE user_id = ? AND deleted_at IS NULL'
            . ' GROUP BY month ORDER BY month DESC LIMIT 24'
        );
        $byMonthStmt->execute([$userId]);
        $byMonth = array_map(static fn (array $r): array => [
            'month' => (string) $r['month'],
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $byMonthStmt->fetchAll(PDO::FETCH_ASSOC));

        $largestStmt = $this->app->db->prepare(
            'SELECT id, title, filename, mime, size, width, height, created_at'
            . ' FROM images WHERE user_id = ? AND deleted_at IS NULL'
            . ' ORDER BY size DESC, created_at DESC, id DESC LIMIT 10'
        );
        $largestStmt->execute([$userId]);
        $largest = $this->formatImageList($largestStmt->fetchAll(PDO::FETCH_ASSOC));

        $duplicates = $this->duplicateGroupsForOwner($userId, 50);

        return [
            'quota' => $usage,
            'counts' => [
                'active_images' => $usage['active_images'],
                'trash_images' => $usage['trash_images'],
                'albums' => $albumsCount,
            ],
            'by_album' => $byAlbum,
            'by_type' => $byType,
            'by_month' => $byMonth,
            'largest_files' => $largest,
            'duplicate_groups' => $duplicates,
        ];
    }

    /** Keep strictly free of storage credentials, bucket/endpoint info, or physical paths. */
    public function adminAnalytics(): array
    {
        Roles::requireAdmin($this->app);
        $db = $this->app->db;
        $defaultQuota = StorageQuota::defaultQuotaBytes($this->app);

        $summaryRow = $db->query(
            'SELECT COUNT(*) AS total_images,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_images,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash_images,'
            . ' COALESCE(SUM(size), 0) AS total_bytes,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN size ELSE 0 END), 0) AS active_bytes,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN size ELSE 0 END), 0) AS trash_bytes'
            . ' FROM images'
        )->fetch(PDO::FETCH_ASSOC) ?: [];

        $byAlbum = array_map(static fn (array $r): array => [
            'album_id' => $r['album_id'],
            'album_title' => $r['album_id'] === null ? '' : (string) $r['album_title'],
            'username' => (string) ($r['username'] ?? ''),
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $db->query(
            "SELECT i.album_id, COALESCE(a.title, '') AS album_title, COALESCE(u.username, '') AS username,"
            . ' COUNT(*) AS images, COALESCE(SUM(i.size), 0) AS bytes'
            . ' FROM images i LEFT JOIN albums a ON a.id = i.album_id LEFT JOIN users u ON u.id = a.user_id'
            . ' WHERE i.deleted_at IS NULL'
            . ' GROUP BY i.album_id ORDER BY bytes DESC, images DESC LIMIT 20'
        )->fetchAll(PDO::FETCH_ASSOC));

        $byType = array_map(static fn (array $r): array => [
            'mime' => (string) $r['mime'],
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $db->query(
            'SELECT mime, COUNT(*) AS images, COALESCE(SUM(size), 0) AS bytes'
            . ' FROM images WHERE deleted_at IS NULL GROUP BY mime ORDER BY bytes DESC, images DESC'
        )->fetchAll(PDO::FETCH_ASSOC));

        $byMonth = array_map(static fn (array $r): array => [
            'month' => (string) $r['month'],
            'images' => (int) $r['images'],
            'bytes' => (int) $r['bytes'],
        ], $db->query(
            'SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS images, COALESCE(SUM(size), 0) AS bytes'
            . ' FROM images WHERE deleted_at IS NULL GROUP BY month ORDER BY month DESC LIMIT 24'
        )->fetchAll(PDO::FETCH_ASSOC));

        $topUsers = array_map(static function (array $r) use ($defaultQuota): array {
            $userQuota = $r['quota_bytes'] === null ? null : (int) $r['quota_bytes'];
            $effective = StorageQuota::resolveLimit($userQuota, $defaultQuota);
            return [
                'id' => (string) $r['id'],
                'username' => (string) $r['username'],
                'display_name' => (string) $r['display_name'],
                'active_images' => (int) $r['active_images'],
                'trash_images' => (int) $r['trash_images'],
                'used_bytes' => (int) $r['used_bytes'],
                'quota_bytes' => $userQuota,
                'effective_quota_bytes' => $effective['limit_bytes'],
                'quota_source' => $effective['source'],
            ];
        }, $db->query(
            'SELECT u.id, u.username, u.display_name, u.quota_bytes,'
            . ' COALESCE(SUM(CASE WHEN i.deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_images,'
            . ' COALESCE(SUM(CASE WHEN i.deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash_images,'
            . ' COALESCE(SUM(i.size), 0) AS used_bytes'
            . ' FROM users u LEFT JOIN images i ON i.user_id = u.id'
            . ' GROUP BY u.id ORDER BY used_bytes DESC, active_images DESC, u.created_at ASC LIMIT 20'
        )->fetchAll(PDO::FETCH_ASSOC));

        $largest = $this->formatImageList($db->query(
            'SELECT i.id, i.title, i.filename, i.mime, i.size, i.width, i.height, i.created_at, u.username'
            . ' FROM images i LEFT JOIN users u ON u.id = i.user_id'
            . ' WHERE i.deleted_at IS NULL ORDER BY i.size DESC, i.created_at DESC, i.id DESC LIMIT 15'
        )->fetchAll(PDO::FETCH_ASSOC));

        $duplicateGroups = $this->duplicateGroupsForOwner(null, 50);
        $reclaimableTotal = 0;
        foreach ($duplicateGroups as $group) {
            $reclaimableTotal += (int) $group['reclaimable_bytes'];
        }

        return [
            'summary' => [
                'total_images' => (int) ($summaryRow['total_images'] ?? 0),
                'active_images' => (int) ($summaryRow['active_images'] ?? 0),
                'trash_images' => (int) ($summaryRow['trash_images'] ?? 0),
                'total_bytes' => (int) ($summaryRow['total_bytes'] ?? 0),
                'active_bytes' => (int) ($summaryRow['active_bytes'] ?? 0),
                'trash_bytes' => (int) ($summaryRow['trash_bytes'] ?? 0),
                'default_quota_bytes' => $defaultQuota,
                'duplicate_groups_count' => count($duplicateGroups),
                'reclaimable_bytes' => $reclaimableTotal,
            ],
            'by_album' => $byAlbum,
            'by_type' => $byType,
            'by_month' => $byMonth,
            'top_users' => $topUsers,
            'largest_files' => $largest,
            'duplicate_groups' => $duplicateGroups,
        ];
    }

    /** Safely merge one same-owner active duplicate group; never delete objects still referenced by any row. */
    public function dedupeGroup(string $userId, string $sha256, ?string $keepId = null): array
    {
        Roles::requireAdmin($this->app);
        return $this->dedupeGroupInternal($userId, $sha256, $keepId, 'storage.dedupe', null);
    }

    /** Owner self-service duplicate merge, strictly scoped to the authenticated owner's own images. */
    public function dedupeOwnGroup(array $user, string $sha256, ?string $keepId = null): array
    {
        return $this->dedupeGroupInternal((string) $user['id'], $sha256, $keepId, 'account.storage.dedupe', $user);
    }

    private function dedupeGroupInternal(string $userId, string $sha256, ?string $keepId, string $auditAction, ?array $actor): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $userId)) {
            throw new HttpError(422, '用户标识无效');
        }
        if (!preg_match('/^[a-f0-9]{64}$/D', $sha256)) {
            throw new HttpError(422, '文件校验和无效');
        }
        if ($keepId !== null && $keepId !== '' && !preg_match('/^[a-f0-9]{20}$/D', $keepId)) {
            throw new HttpError(422, '保留图片标识无效');
        }
        $keepId = $keepId === '' ? null : $keepId;

        $db = $this->app->db;
        $storage = new StorageManager($this->app);
        $dupIds = [];
        $reclaimedBytes = 0;
        $queuedObjects = 0;
        $skippedShared = 0;
        $canonicalId = '';

        $db->beginTransaction();
        try {
            $stmt = $db->prepare('SELECT * FROM images WHERE user_id = ? AND sha256 = ? AND deleted_at IS NULL ORDER BY created_at ASC, id ASC');
            $stmt->execute([$userId, $sha256]);
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
            if (count($rows) < 2) {
                throw new HttpError(409, '该重复文件组不足 2 条有效图片记录，无需合并');
            }

            $canonical = null;
            if ($keepId !== null) {
                foreach ($rows as $row) {
                    if ($row['id'] === $keepId) {
                        $canonical = $row;
                        break;
                    }
                }
                if ($canonical === null) {
                    throw new HttpError(404, '指定保留的图片不在此重复组中');
                }
            } else {
                $canonical = $rows[0];
            }
            $canonicalId = $canonical['id'];

            $duplicates = [];
            foreach ($rows as $row) {
                if ($row['id'] !== $canonicalId) {
                    $duplicates[] = $row;
                    $dupIds[] = $row['id'];
                    $reclaimedBytes += (int) $row['size'];
                }
            }
            $marks = implode(',', array_fill(0, count($dupIds), '?'));

            // Preserve album covers, tags, legacy aliases, and share/job links on the canonical row.
            $db->prepare('UPDATE albums SET cover_image_id = ? WHERE cover_image_id IN (' . $marks . ')')
                ->execute([$canonicalId, ...$dupIds]);
            $db->prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) SELECT ?, tag_id FROM image_tags WHERE image_id IN (' . $marks . ')')
                ->execute([$canonicalId, ...$dupIds]);
            $db->prepare("UPDATE legacy_aliases SET target_id = ? WHERE target_id IN ($marks) AND kind IN ('image', 'media')")
                ->execute([$canonicalId, ...$dupIds]);
            $db->prepare('UPDATE upload_jobs SET image_id = ? WHERE image_id IN (' . $marks . ')')
                ->execute([$canonicalId, ...$dupIds]);
            if ($db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'share_links'")->fetchColumn()) {
                $db->prepare("UPDATE share_links SET target_id = ? WHERE target_type = 'image' AND target_id IN ($marks)")
                    ->execute([$canonicalId, ...$dupIds]);
            }

            // Capture retained assets before ON DELETE CASCADE removes them with images.
            $retainedStmt = $db->prepare("SELECT * FROM retained_media_assets WHERE image_id IN ($marks) AND state = 'ready'");
            $retainedStmt->execute($dupIds);
            $retainedByImage = [];
            foreach ($retainedStmt->fetchAll(PDO::FETCH_ASSOC) as $asset) {
                $retainedByImage[$asset['image_id']][] = $asset;
            }

            SearchIndex::removeMany($db, $dupIds);
            $deleteStmt = $db->prepare("DELETE FROM images WHERE id IN ($marks) AND user_id = ? AND deleted_at IS NULL");
            $deleteStmt->execute([...$dupIds, $userId]);
            if ($deleteStmt->rowCount() !== count($dupIds)) {
                throw new HttpError(409, '重复图片状态已变化，请刷新后重试');
            }
            SearchIndex::syncImage($db, $canonicalId);

            foreach ($duplicates as $dup) {
                $counts = $storage->queueRemovalIfUnreferenced($dup, $retainedByImage[$dup['id']] ?? []);
                $queuedObjects += $counts['queued'];
                $skippedShared += $counts['skipped_shared'];
            }

            AuditLog::record($this->app, $auditAction, 'image', $canonicalId, [
                'user_id' => $userId,
                'sha256' => $sha256,
                'kept_id' => $canonicalId,
                'removed_ids' => $dupIds,
                'removed_count' => count($dupIds),
                'reclaimed_bytes' => $reclaimedBytes,
                'queued_objects' => $queuedObjects,
                'skipped_shared_objects' => $skippedShared,
            ], $actor);

            $db->commit();
        } catch (\Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            }
            throw $error;
        }

        $cleanup = null;
        if ($queuedObjects > 0) {
            try {
                $cleanup = $storage->runCleanup(min(300, max(10, $queuedObjects + 5)));
            } catch (\Throwable) {
                error_log('Gallery: deferred dedupe media cleanup remains queued.');
            }
        }

        return [
            'ok' => true,
            'kept_id' => $canonicalId,
            'removed_ids' => $dupIds,
            'removed_count' => count($dupIds),
            'reclaimed_bytes' => $reclaimedBytes,
            'queued_objects' => $queuedObjects,
            'skipped_shared_objects' => $skippedShared,
            'cleanup' => $cleanup,
        ];
    }

    private function duplicateGroupsForOwner(?string $ownerId, int $limit): array
    {
        $sql = 'SELECT i.user_id, u.username, i.sha256, COUNT(*) AS cnt, COALESCE(SUM(i.size), 0) AS total_bytes'
            . ' FROM images i LEFT JOIN users u ON u.id = i.user_id'
            . ' WHERE i.user_id IS NOT NULL AND i.deleted_at IS NULL';
        $params = [];
        if ($ownerId !== null) {
            $sql .= ' AND i.user_id = ?';
            $params[] = $ownerId;
        }
        $sql .= ' GROUP BY i.user_id, i.sha256 HAVING cnt > 1 ORDER BY total_bytes DESC, cnt DESC LIMIT ' . max(1, min(100, $limit));
        $stmt = $this->app->db->prepare($sql);
        $stmt->execute($params);
        $groups = $stmt->fetchAll(PDO::FETCH_ASSOC);
        if ($groups === []) {
            return [];
        }

        $itemsStmt = $this->app->db->prepare(
            'SELECT i.id, i.title, i.filename, i.mime, i.size, i.width, i.height, i.visibility, i.album_id, i.created_at, a.title AS album_title'
            . ' FROM images i LEFT JOIN albums a ON a.id = i.album_id'
            . ' WHERE i.user_id = ? AND i.sha256 = ? AND i.deleted_at IS NULL'
            . ' ORDER BY i.created_at ASC, i.id ASC LIMIT 30'
        );

        $out = [];
        $base = $this->app->baseUrl();
        foreach ($groups as $group) {
            $itemsStmt->execute([$group['user_id'], $group['sha256']]);
            $rows = $itemsStmt->fetchAll(PDO::FETCH_ASSOC);
            if (count($rows) < 2) {
                continue;
            }
            $items = [];
            $totalBytes = 0;
            foreach ($rows as $row) {
                $size = (int) $row['size'];
                $totalBytes += $size;
                $id = rawurlencode($row['id']);
                $items[] = [
                    'id' => $row['id'],
                    'title' => $row['title'],
                    'filename' => $row['filename'],
                    'mime' => $row['mime'],
                    'size' => $size,
                    'width' => (int) $row['width'],
                    'height' => (int) $row['height'],
                    'visibility' => $row['visibility'],
                    'album_id' => $row['album_id'],
                    'album_title' => $row['album_title'],
                    'created_at' => $row['created_at'],
                    'thumb_url' => $base . '/media/' . $id . '/thumb',
                    'url_viewer' => $base . '/image/' . $id,
                ];
            }
            $keepSize = $items[0]['size'] ?? 0;
            $out[] = [
                'user_id' => $group['user_id'],
                'username' => (string) ($group['username'] ?? ''),
                'sha256' => $group['sha256'],
                'count' => (int) $group['cnt'],
                'total_bytes' => $totalBytes,
                'reclaimable_bytes' => max(0, $totalBytes - $keepSize),
                'recommended_keep_id' => $items[0]['id'],
                'items' => $items,
            ];
        }
        return $out;
    }

    private function formatImageList(array $rows): array
    {
        $base = $this->app->baseUrl();
        $out = [];
        foreach ($rows as $row) {
            $id = rawurlencode($row['id']);
            $item = [
                'id' => $row['id'],
                'title' => $row['title'],
                'filename' => $row['filename'],
                'mime' => $row['mime'],
                'size' => (int) $row['size'],
                'width' => (int) $row['width'],
                'height' => (int) $row['height'],
                'created_at' => $row['created_at'],
                'thumb_url' => $base . '/media/' . $id . '/thumb',
                'url_viewer' => $base . '/image/' . $id,
            ];
            if (array_key_exists('username', $row)) {
                $item['username'] = (string) ($row['username'] ?? '');
            }
            $out[] = $item;
        }
        return $out;
    }
}
