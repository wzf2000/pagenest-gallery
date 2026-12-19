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

    /**
     * Find visually similar (near-duplicate) active images owned by the same user,
     * excluding exact SHA-256 duplicate pairs. Uses 4x16-bit LSH buckets for sub-quadratic recall.
     */
    public function nearDuplicateGroups(?string $ownerId, int $threshold = 8, int $limit = 50): array
    {
        if ($threshold < 0 || $threshold > 24) {
            throw new HttpError(422, '相似度阈值需为 0–24 的整数');
        }
        $limit = max(1, min(100, $limit));
        $sql = 'SELECT i.id, i.user_id, u.username, i.title, i.filename, i.mime, i.size, i.width, i.height,'
            . ' i.sha256, i.visibility, i.album_id, a.title AS album_title, i.created_at,'
            . ' i.dhash, i.dhash_b0, i.dhash_b1, i.dhash_b2, i.dhash_b3'
            . ' FROM images i'
            . ' LEFT JOIN users u ON u.id = i.user_id'
            . ' LEFT JOIN albums a ON a.id = i.album_id'
            . " WHERE i.user_id IS NOT NULL AND i.deleted_at IS NULL AND i.mime LIKE 'image/%' AND i.dhash IS NOT NULL";
        $params = [];
        if ($ownerId !== null) {
            $sql .= ' AND i.user_id = ?';
            $params[] = $ownerId;
        }
        $sql .= ' ORDER BY i.created_at DESC, i.id DESC LIMIT 2000';
        $stmt = $this->app->db->prepare($sql);
        $stmt->execute($params);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (count($rows) < 2) {
            return [];
        }

        // Partition strictly per owner and group candidate pairs via the 4x16-bit LSH buckets.
        $byOwner = [];
        foreach ($rows as $row) {
            $hash = strtolower((string) ($row['dhash'] ?? ''));
            if (strlen($hash) !== 16 || !ctype_xdigit($hash)) {
                continue;
            }
            $row['dhash'] = $hash;
            $byOwner[(string) $row['user_id']][] = $row;
        }

        $out = [];
        $base = $this->app->baseUrl();
        foreach ($byOwner as $uid => $ownerRows) {
            $n = count($ownerRows);
            if ($n < 2) {
                continue;
            }
            $buckets = [];
            for ($i = 0; $i < $n; $i++) {
                $r = $ownerRows[$i];
                $b0 = (int) ($r['dhash_b0'] ?? hexdec(substr($r['dhash'], 0, 4)));
                $b1 = (int) ($r['dhash_b1'] ?? hexdec(substr($r['dhash'], 4, 4)));
                $b2 = (int) ($r['dhash_b2'] ?? hexdec(substr($r['dhash'], 8, 4)));
                $b3 = (int) ($r['dhash_b3'] ?? hexdec(substr($r['dhash'], 12, 4)));
                $buckets["0:$b0"][] = $i;
                $buckets["1:$b1"][] = $i;
                $buckets["2:$b2"][] = $i;
                $buckets["3:$b3"][] = $i;
            }

            $parent = range(0, $n - 1);
            $find = static function (int $x) use (&$parent): int {
                while ($parent[$x] !== $x) {
                    $parent[$x] = $parent[$parent[$x]];
                    $x = $parent[$x];
                }
                return $x;
            };
            $union = static function (int $a, int $b) use (&$parent, $find): void {
                $ra = $find($a);
                $rb = $find($b);
                if ($ra !== $rb) {
                    $parent[$rb] = $ra;
                }
            };

            $seenPairs = [];
            $edgeDistances = [];
            foreach ($buckets as $indices) {
                $count = count($indices);
                if ($count < 2 || $count > 200) {
                    continue;
                }
                for ($x = 0; $x < $count; $x++) {
                    $i = $indices[$x];
                    for ($y = $x + 1; $y < $count; $y++) {
                        $j = $indices[$y];
                        $a = min($i, $j);
                        $b = max($i, $j);
                        $pairKey = "$a:$b";
                        if (isset($seenPairs[$pairKey])) {
                            continue;
                        }
                        $seenPairs[$pairKey] = true;
                        if ($ownerRows[$a]['sha256'] === $ownerRows[$b]['sha256']) {
                            continue;
                        }
                        $dist = VisualIndex::hammingDistance($ownerRows[$a]['dhash'], $ownerRows[$b]['dhash']);
                        if ($dist !== null && $dist <= $threshold) {
                            $union($a, $b);
                            $edgeDistances[$pairKey] = $dist;
                        }
                    }
                }
            }

            if ($edgeDistances === []) {
                continue;
            }
            $components = [];
            for ($i = 0; $i < $n; $i++) {
                $root = $find($i);
                $components[$root][] = $i;
            }

            foreach ($components as $memberIndices) {
                if (count($memberIndices) < 2) {
                    continue;
                }
                $uniqueSha = [];
                foreach ($memberIndices as $idx) {
                    $uniqueSha[$ownerRows[$idx]['sha256']] = true;
                }
                if (count($uniqueSha) < 2) {
                    continue;
                }
                // Compute min/max distance within component.
                $minDist = 64;
                $maxDist = 0;
                $perItemBest = [];
                for ($x = 0; $x < count($memberIndices); $x++) {
                    $i = $memberIndices[$x];
                    for ($y = $x + 1; $y < count($memberIndices); $y++) {
                        $j = $memberIndices[$y];
                        $dist = VisualIndex::hammingDistance($ownerRows[$i]['dhash'], $ownerRows[$j]['dhash']);
                        if ($dist === null) {
                            continue;
                        }
                        if ($ownerRows[$i]['sha256'] !== $ownerRows[$j]['sha256']) {
                            $minDist = min($minDist, $dist);
                            $maxDist = max($maxDist, $dist);
                        }
                        $perItemBest[$i] = isset($perItemBest[$i]) ? min($perItemBest[$i], $dist) : $dist;
                        $perItemBest[$j] = isset($perItemBest[$j]) ? min($perItemBest[$j], $dist) : $dist;
                    }
                }
                usort($memberIndices, static function (int $a, int $b) use ($ownerRows): int {
                    $cmp = ((int) $ownerRows[$b]['size']) <=> ((int) $ownerRows[$a]['size']);
                    if ($cmp !== 0) {
                        return $cmp;
                    }
                    $cmp = strcmp((string) $ownerRows[$a]['created_at'], (string) $ownerRows[$b]['created_at']);
                    return $cmp !== 0 ? $cmp : strcmp((string) $ownerRows[$a]['id'], (string) $ownerRows[$b]['id']);
                });

                $items = [];
                $totalBytes = 0;
                foreach ($memberIndices as $idx) {
                    $row = $ownerRows[$idx];
                    $size = (int) $row['size'];
                    $totalBytes += $size;
                    $bestDist = $perItemBest[$idx] ?? $minDist;
                    $encodedId = rawurlencode((string) $row['id']);
                    $items[] = [
                        'id' => (string) $row['id'],
                        'title' => (string) $row['title'],
                        'filename' => (string) $row['filename'],
                        'mime' => (string) $row['mime'],
                        'size' => $size,
                        'width' => (int) $row['width'],
                        'height' => (int) $row['height'],
                        'sha256' => (string) $row['sha256'],
                        'visibility' => (string) $row['visibility'],
                        'album_id' => $row['album_id'],
                        'album_title' => $row['album_title'],
                        'created_at' => (string) $row['created_at'],
                        'distance' => $bestDist,
                        'similarity' => round((64 - $bestDist) / 64 * 100, 1),
                        'thumb_url' => $base . '/media/' . $encodedId . '/thumb',
                        'url_viewer' => $base . '/image/' . $encodedId,
                    ];
                }
                $keepSize = $items[0]['size'] ?? 0;
                $out[] = [
                    'user_id' => $uid,
                    'username' => (string) ($ownerRows[$memberIndices[0]]['username'] ?? ''),
                    'count' => count($items),
                    'min_distance' => $minDist,
                    'max_distance' => $maxDist,
                    'similarity' => round((64 - $minDist) / 64 * 100, 1),
                    'total_bytes' => $totalBytes,
                    'reclaimable_bytes' => max(0, $totalBytes - $keepSize),
                    'recommended_keep_id' => $items[0]['id'],
                    'items' => $items,
                ];
            }
        }

        usort($out, static function (array $a, array $b): int {
            if ($a['min_distance'] !== $b['min_distance']) {
                return $a['min_distance'] <=> $b['min_distance'];
            }
            return $b['reclaimable_bytes'] <=> $a['reclaimable_bytes'];
        });
        return array_slice($out, 0, $limit);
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
