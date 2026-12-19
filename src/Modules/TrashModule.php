<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\HttpError;
use Gallery\MediaDelivery;
use Gallery\MediaPolicy;
use Gallery\Roles;
use Gallery\SearchIndex;
use Gallery\ShareLinks;
use Gallery\Storage\StorageManager;
use Gallery\Webhooks;
use PDO;

/** Soft-delete Recycle Bin endpoints and private trashed thumbnail delivery. */
final class TrashModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/trash') {
            $this->app->requireFeature('trash');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method === 'GET') {
                $this->listing($user);
            }
            if ($method === 'DELETE') {
                $this->app->authorizeMutation();
                $this->emptyTrash($user);
            }
            throw new HttpError(405, '回收站接口不支持此请求方法');
        }
        if ($path === '/api/trash/restore') {
            $this->app->requireFeature('trash');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'POST') {
                throw new HttpError(405, '还原图片需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->restore($user);
        }
        if (preg_match('#^/api/trash/([a-f0-9]{20})/thumb$#D', $path, $matches)) {
            $this->app->requireFeature('trash');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if (!in_array($method, ['GET', 'HEAD'], true)) {
                throw new HttpError(405, '回收站缩略图仅支持 GET 或 HEAD');
            }
            $this->streamThumb($user, $matches[1], $method);
        }
        if (preg_match('#^/api/trash/([a-f0-9]{20})$#D', $path, $matches)) {
            $this->app->requireFeature('trash');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'DELETE') {
                throw new HttpError(405, '彻底删除回收站图片需要 DELETE 请求');
            }
            $this->app->authorizeMutation();
            $this->purgeOne($user, $matches[1]);
        }
        return false;
    }

    /**
     * Permanently remove image rows inside an active DB transaction and enqueue
     * unreferenced storage objects into storage_cleanup.
     *
     * @param array<int, array<string, mixed>> $rows
     */
    public static function purgeRows(App $app, array $rows): int
    {
        if ($rows === []) {
            return 0;
        }
        if (!$app->db->inTransaction()) {
            throw new \LogicException('Image purge must run inside a database transaction.');
        }
        $ids = array_column($rows, 'id');
        $marks = implode(',', array_fill(0, count($ids), '?'));

        $retainedStmt = $app->db->prepare("SELECT * FROM retained_media_assets WHERE image_id IN ($marks) AND state = 'ready'");
        $retainedStmt->execute($ids);
        $retainedByImage = [];
        foreach ($retainedStmt->fetchAll(PDO::FETCH_ASSOC) as $asset) {
            $retainedByImage[$asset['image_id']][] = $asset;
        }

        $app->db->prepare("DELETE FROM legacy_aliases WHERE target_id IN ($marks) AND kind IN ('image', 'media')")->execute($ids);
        $app->db->prepare("UPDATE albums SET cover_image_id = NULL WHERE cover_image_id IN ($marks)")->execute($ids);
        ShareLinks::deleteForImages($app->db, $ids);
        SearchIndex::removeMany($app->db, $ids);
        $deleteStmt = $app->db->prepare("DELETE FROM images WHERE id IN ($marks)");
        $deleteStmt->execute($ids);

        $storage = new StorageManager($app);
        $queued = 0;
        foreach ($rows as $row) {
            $counts = $storage->queueRemovalIfUnreferenced($row, $retainedByImage[$row['id']] ?? []);
            $queued += $counts['queued'];
        }
        return $queued;
    }

    private function listing(array $user): never
    {
        $pageStr = $_GET['page'] ?? '1';
        $q = $_GET['q'] ?? '';
        $scope = $_GET['scope'] ?? 'mine';
        if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
            throw new HttpError(422, '页码无效');
        }
        if (!is_string($q) || !mb_check_encoding($q, 'UTF-8') || mb_strlen($q, 'UTF-8') > 200 || str_contains($q, "\0")) {
            throw new HttpError(422, '搜索词格式无效');
        }
        if (!is_string($scope) || !in_array($scope, ['', 'mine', 'all'], true)) {
            throw new HttpError(422, '回收站范围无效');
        }
        if ($scope === 'all' && Roles::current($this->app) !== 'admin') {
            throw new HttpError(403, '需要管理员权限才能查看全站回收站');
        }

        $page = (int) $pageStr;
        $q = trim($q);
        $where = ['i.deleted_at IS NOT NULL'];
        $params = [];
        if ($scope !== 'all') {
            $where[] = 'i.user_id = ?';
            $params[] = $user['id'];
        }
        if ($q !== '') {
            $escaped = strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
            $like = '%' . $escaped . '%';
            $where[] = "(i.title LIKE ? ESCAPE '\\' OR i.filename LIKE ? ESCAPE '\\' OR COALESCE(u.username,'') LIKE ? ESCAPE '\\')";
            array_push($params, $like, $like, $like);
        }

        $whereSql = implode(' AND ', $where);
        $from = " FROM images i LEFT JOIN albums a ON a.id = i.album_id LEFT JOIN users u ON u.id = i.user_id WHERE $whereSql";
        $summaryStmt = $this->app->db->prepare("SELECT COUNT(*) AS total, COALESCE(SUM(i.size), 0) AS total_bytes" . $from);
        $summaryStmt->execute($params);
        $summary = $summaryStmt->fetch(PDO::FETCH_ASSOC) ?: [];
        $total = (int) ($summary['total'] ?? 0);
        $totalBytes = (int) ($summary['total_bytes'] ?? 0);

        $limit = 24;
        $offset = ($page - 1) * $limit;
        $rowsStmt = $this->app->db->prepare(
            'SELECT i.*, a.title AS album_title, u.username AS owner_username, u.display_name AS owner_display_name'
            . $from . ' ORDER BY i.deleted_at DESC, i.id DESC LIMIT ' . $limit . ' OFFSET ' . $offset
        );
        $rowsStmt->execute($params);
        $rows = $rowsStmt->fetchAll(PDO::FETCH_ASSOC);

        $nowTs = time();
        $base = $this->app->baseUrl();
        $items = [];
        foreach ($rows as $row) {
            $daysRemaining = null;
            if (is_string($row['purge_after'] ?? null) && $row['purge_after'] !== '') {
                try {
                    $purgeTs = (new \DateTimeImmutable($row['purge_after']))->getTimestamp();
                    $daysRemaining = max(0, (int) ceil(($purgeTs - $nowTs) / 86400));
                } catch (\Throwable) {
                    $daysRemaining = null;
                }
            }
            $items[] = [
                'id' => $row['id'],
                'user_id' => $row['user_id'],
                'album_id' => $row['album_id'],
                'album_title' => $row['album_title'],
                'title' => $row['title'],
                'filename' => $row['filename'],
                'mime' => $row['mime'],
                'extension' => $row['extension'],
                'width' => (int) $row['width'],
                'height' => (int) $row['height'],
                'size' => (int) $row['size'],
                'visibility' => $row['visibility'],
                'deleted_at' => $row['deleted_at'],
                'deleted_by' => $row['deleted_by'],
                'purge_after' => $row['purge_after'],
                'days_remaining' => $daysRemaining,
                'owned' => $row['user_id'] === $user['id'],
                'owner_username' => $row['owner_username'],
                'owner_display_name' => $row['owner_display_name'],
                'thumb_url' => $base . '/api/trash/' . rawurlencode($row['id']) . '/thumb',
            ];
        }

        $retentionDays = (new MediaPolicy($this->app))->settings(false)['trash_retention_days'];
        $this->app->json([
            'items' => $items,
            'page' => $page,
            'pages' => max(1, (int) ceil($total / $limit)),
            'total' => $total,
            'total_bytes' => $totalBytes,
            'retention_days' => $retentionDays,
            'scope' => $scope === 'all' ? 'all' : 'mine',
        ]);
    }

    private function restore(array $user): never
    {
        $input = $this->app->input();
        $ids = $input['ids'] ?? null;
        if (!is_array($ids) || !array_is_list($ids) || count($ids) < 1 || count($ids) > 100) {
            throw new HttpError(422, '每次请选择 1–100 张图片');
        }
        foreach ($ids as $id) {
            if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)) {
                throw new HttpError(422, '图片标识无效');
            }
        }
        if (count(array_unique($ids)) !== count($ids)) {
            throw new HttpError(422, '图片选择中包含重复项');
        }
        $isAdmin = Roles::current($this->app) === 'admin';
        $marks = implode(',', array_fill(0, count($ids), '?'));
        $now = $this->app->now();

        $this->app->db->beginTransaction();
        try {
            $sql = "SELECT * FROM images WHERE id IN ($marks) AND deleted_at IS NOT NULL" . ($isAdmin ? '' : ' AND user_id = ?');
            $params = $isAdmin ? $ids : [...$ids, $user['id']];
            $stmt = $this->app->db->prepare($sql);
            $stmt->execute($params);
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
            if (count($rows) !== count($ids)) {
                throw new HttpError(404, '所选图片中存在无权操作或不在回收站中的记录');
            }

            $albumCheck = $this->app->db->prepare('SELECT 1 FROM albums WHERE id = ?');
            $clearAlbumIds = [];
            foreach ($rows as $row) {
                if ($row['album_id'] !== null && $row['album_id'] !== '') {
                    $albumCheck->execute([$row['album_id']]);
                    if (!$albumCheck->fetchColumn()) {
                        $clearAlbumIds[] = $row['id'];
                    }
                }
            }
            if ($clearAlbumIds !== []) {
                $clearMarks = implode(',', array_fill(0, count($clearAlbumIds), '?'));
                $this->app->db->prepare("UPDATE images SET album_id = NULL WHERE id IN ($clearMarks)")->execute($clearAlbumIds);
            }

            $restoreStmt = $this->app->db->prepare(
                "UPDATE images SET deleted_at = NULL, deleted_by = NULL, purge_after = NULL, updated_at = ? WHERE id IN ($marks) AND deleted_at IS NOT NULL"
            );
            $restoreStmt->execute([$now, ...$ids]);
            SearchIndex::syncMany($this->app->db, $ids);
            AuditLog::record($this->app, 'image.restore', 'image', count($ids) === 1 ? $ids[0] : '', [
                'ids' => $ids,
                'count' => count($ids),
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $this->app->json(['ok' => true, 'count' => count($ids), 'ids' => $ids]);
    }

    private function purgeOne(array $user, string $id): never
    {
        $isAdmin = Roles::current($this->app) === 'admin';
        $queued = 0;
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ? AND deleted_at IS NOT NULL');
            $stmt->execute([$id]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            if (!$row || (!$isAdmin && $row['user_id'] !== $user['id'])) {
                throw new HttpError(404, '未找到该回收站图片');
            }
            $queued = self::purgeRows($this->app, [$row]);
            AuditLog::record($this->app, 'image.purge', 'image', $id, [
                'size' => (int) $row['size'],
                'user_id' => $row['user_id'],
                'queued_objects' => $queued,
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        if ($queued > 0) {
            try {
                (new StorageManager($this->app))->runCleanup(max(5, $queued + 2));
            } catch (\Throwable) {
                error_log('Gallery: deferred trash purge cleanup remains queued.');
            }
        }
        Webhooks::dispatch($this->app, 'image.deleted', [
            'image_id' => $id,
            'image_ids' => [$id],
            'count' => 1,
            'permanent' => true,
            'trashed' => false,
            'actor_id' => $user['id'],
            'actor_username' => $user['username'] ?? '',
        ]);
        $this->app->json(['ok' => true, 'id' => $id]);
    }

    private function emptyTrash(array $user): never
    {
        $rows = [];
        $totalBytes = 0;
        $remaining = 0;
        $queued = 0;

        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare('SELECT * FROM images WHERE user_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at ASC, id ASC LIMIT 500');
            $stmt->execute([$user['id']]);
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
            if ($rows !== []) {
                foreach ($rows as $row) {
                    $totalBytes += (int) $row['size'];
                }
                $queued = self::purgeRows($this->app, $rows);
                $remStmt = $this->app->db->prepare('SELECT COUNT(*) FROM images WHERE user_id = ? AND deleted_at IS NOT NULL');
                $remStmt->execute([$user['id']]);
                $remaining = (int) $remStmt->fetchColumn();
                AuditLog::record($this->app, 'trash.empty', 'user', $user['id'], [
                    'count' => count($rows),
                    'bytes' => $totalBytes,
                    'remaining' => $remaining,
                    'queued_objects' => $queued,
                ]);
            }
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        if ($queued > 0) {
            try {
                (new StorageManager($this->app))->runCleanup(min(300, max(10, $queued + 5)));
            } catch (\Throwable) {
                error_log('Gallery: deferred empty-trash cleanup remains queued.');
            }
        }
        if ($rows !== []) {
            $purgedIds = array_column($rows, 'id');
            Webhooks::dispatch($this->app, 'image.deleted', [
                'image_id' => count($purgedIds) === 1 ? $purgedIds[0] : '',
                'image_ids' => $purgedIds,
                'count' => count($purgedIds),
                'permanent' => true,
                'trashed' => false,
                'actor_id' => $user['id'],
                'actor_username' => $user['username'] ?? '',
            ]);
        }

        $this->app->json([
            'ok' => true,
            'count' => count($rows),
            'bytes' => $totalBytes,
            'remaining' => $remaining,
        ]);
    }

    private function streamThumb(array $user, string $id, string $method): never
    {
        $stmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ? AND deleted_at IS NOT NULL');
        $stmt->execute([$id]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        if (!$row || ($row['user_id'] !== $user['id'] && Roles::current($this->app) !== 'admin')) {
            throw new HttpError(404, '未找到该回收站图片');
        }
        (new MediaDelivery($this->app))->trashThumb($row, $method);
        $storage = new StorageManager($this->app);
        $asset = null;
        $handle = null;
        $previousAbort = ignore_user_abort(true);
        try {
            if ($method === 'HEAD') {
                $size = $storage->size($row, 'thumb');
            } else {
                $asset = $storage->materialize($row, 'thumb');
                $handle = @fopen($asset['path'], 'rb');
                $stat = $handle !== false ? fstat($handle) : false;
                if ($stat === false || !is_int($stat['size']) || $stat['size'] < 0) {
                    throw new HttpError(404, '预览图暂不可用');
                }
                $size = $stat['size'];
            }
            http_response_code(200);
            header('Cache-Control: private, no-store');
            header('Vary: Cookie, Authorization');
            header('Content-Type: ' . StorageManager::variantMime($row, 'thumb'));
            header('Content-Length: ' . $size);
            header('Content-Disposition: inline; filename="' . $row['id'] . '.th.' . pathinfo($row['thumb_path'], PATHINFO_EXTENSION) . '"');
            session_write_close();
            if ($method === 'GET' && $size > 0) {
                $remaining = $size;
                while ($remaining > 0 && !connection_aborted()) {
                    $chunk = fread($handle, min(65536, $remaining));
                    if ($chunk === false || $chunk === '') {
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
}
