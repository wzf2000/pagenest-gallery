<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AiVision;
use Gallery\App;
use Gallery\AlbumAccess;
use Gallery\AuditLog;
use Gallery\ContentMetadata;
use Gallery\HttpError;
use Gallery\MediaDetails;
use Gallery\MediaPolicy;
use Gallery\Roles;
use Gallery\SearchIndex;
use Gallery\Storage\StorageManager;
use Gallery\UploadService;
use Gallery\Webhooks;
use PDO;

final class MediaModule
{
    private UploadService $uploads;

    public function __construct(private App $app)
    {
        $this->uploads = new UploadService($app);
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/1/upload') {
            $this->legacy($method);
        }
        if ($path === '/api/images/bulk') {
            if ($method !== 'POST') {
                throw new HttpError(405, '批量操作需要 POST 请求');
            }
            $this->bulk();
        }
        if ($path === '/api/images') {
            if ($method === 'GET') {
                $this->listing();
            }
            if ($method === 'POST') {
                $this->app->requireFeature('uploads');
                $this->app->authorizeMutation(true);
                $result = $this->uploads->upload($this->uploads->files(), $this->app->input());
                $this->app->json([
                    'items' => array_map(fn (array $row): array => $this->app->imageView($row), $result['items']),
                    'delete_tokens' => (object) $result['delete_tokens'],
                ], 201);
            }
            throw new HttpError(405, '此接口不支持该请求方法');
        }
        if (preg_match('#^/api/images/([a-f0-9]{20})$#D', $path, $matches)) {
            $row = $this->find($matches[1]);
            if ($method === 'GET') {
                if (!$this->app->imageVisible($row)) {
                    throw new HttpError(404, '未找到该图片');
                }
                $view = $this->app->imageView($row);
                if (($this->app->features['ai_tagging'] ?? false) && $this->app->user !== null
                    && ($row['user_id'] === $this->app->user['id'] || Roles::current($this->app) === 'admin')) {
                    $view['ai_job'] = AiVision::latestJobForImage($this->app->db, $row['id']);
                }
                $this->app->json(['image' => $view]);
            }
            if ($method === 'PATCH') {
                $this->edit($row);
            }
            if ($method === 'DELETE') {
                $this->delete($row);
            }
            throw new HttpError(405, '此接口不支持该请求方法');
        }
        if (preg_match('#^/media/([a-f0-9]{20})/(original|thumb|medium)$#D', $path, $matches)) {
            if (!in_array($method, ['GET', 'HEAD'], true)) {
                throw new HttpError(405, '媒体仅支持 GET 和 HEAD');
            }
            $this->stream($this->find($matches[1]), $matches[2], $method);
        }
        return false;
    }

    private function listing(): never
    {
        $q = $_GET['q'] ?? '';
        $album = $_GET['album'] ?? '';
        $scope = $_GET['scope'] ?? '';
        $username = $_GET['user'] ?? '';
        $tag = $_GET['tag'] ?? '';
        $category = $_GET['category'] ?? '';
        if (!is_string($q) || !is_string($album) || !is_string($scope) || !is_string($username)
            || !is_string($tag) || !is_string($category)) {
            throw new HttpError(422, '查询参数格式无效');
        }
        if ($username !== '' && !preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $username)) {
            throw new HttpError(422, '用户名格式无效');
        }
        if ($scope !== '' && $username !== '') {
            throw new HttpError(422, '请只选择一种图片浏览范围');
        }
        if ($album !== '') {
            $this->app->requireFeature('albums');
        }
        $q = $this->uploads->text($q, 200, '搜索词');
        if ($q !== '') {
            $this->app->requireFeature('search');
        }
        $pageString = $_GET['page'] ?? '1';
        if (!is_string($pageString) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageString)) {
            throw new HttpError(422, '页码无效');
        }
        $page = (int) $pageString;
        $sort = $_GET['sort'] ?? 'recent';
        $orders = [
            'recent' => 'i.created_at DESC, i.id DESC',
            'oldest' => 'i.created_at ASC, i.id ASC',
            'name' => 'i.title COLLATE NOCASE ASC, i.id ASC',
            'largest' => 'i.size DESC, i.id DESC',
        ];
        if (!is_string($sort) || !isset($orders[$sort])) {
            throw new HttpError(422, '排序方式无效');
        }
        $parameters = [];
        $clauses = [];
        $imageVisibility = new \Gallery\VisibleImages($this->app);
        $discovery = true;
        $userId = $this->app->user['id'] ?? null;
        if ($scope !== '' && $scope !== 'mine') {
            throw new HttpError(422, '浏览范围无效');
        }
        $profileId = null;
        if ($username !== '') {
            $this->app->requireFeature('accounts');
            $query = $this->app->db->prepare('SELECT id, profile_private, content_blocked FROM users WHERE username = ?');
            $query->execute([$username]);
            $profile = $query->fetch();
            if (!$profile || !(new \Gallery\MediaPolicy($this->app))->profileVisible($profile)) {
                throw new HttpError(404, '未找到该用户');
            }
            $profileId = $profile['id'];
            $clauses[] = 'i.user_id = ?';
            $parameters[] = $profileId;
        }
        if ($scope === 'mine' || ($profileId !== null && $profileId === $userId)) {
            $discovery = false;
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($scope === 'mine') {
                $clauses[] = 'i.user_id = ?';
                $parameters[] = $user['id'];
            }
            // Parent permissions still apply if an invalid/inconsistent import ever exists.
            $clauses[] = '(i.album_id IS NULL OR a.visibility <> \'private\' OR a.user_id = ?)';
            $parameters[] = $user['id'];
        } elseif ($album !== '' && $profileId === null) {
            $discovery = false;
            $this->app->requireFeature('albums');
            $albumRow = $this->findAlbum($album);
            if (!$this->app->albumVisible($albumRow)) {
                throw new HttpError(404, '未找到该相册');
            }
            if ($userId !== null && $albumRow['user_id'] === $userId) {
                $clauses[] = '(i.visibility <> \'private\' OR i.user_id = ?)';
                $parameters[] = $userId;
            } else {
                $clauses[] = $imageVisibility->nonOwnerAlbumMembers();
            }
        } else {
            $clauses[] = "i.visibility = 'public'";
            $clauses[] = "(i.album_id IS NULL OR a.visibility = 'public')";
        }
        if ($album !== '') {
            if (!preg_match('/^[a-f0-9]{20}$/D', $album)) {
                throw new HttpError(404, '未找到该相册');
            }
            $clauses[] = 'i.album_id = ?';
            $parameters[] = $album;
        }
        if ($q !== '') {
            $escaped = strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
            $clauses[] = "(i.title LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\' OR i.filename LIKE ? ESCAPE '\\')";
            array_push($parameters, '%' . $escaped . '%', '%' . $escaped . '%', '%' . $escaped . '%');
        }
        foreach (['tag' => $tag, 'category' => $category] as $filter => $value) {
            if ($value === '') {
                continue;
            }
            $this->app->requireFeature($filter === 'tag' ? 'tags' : 'categories');
            if (!preg_match('/^[a-f0-9]{20}$/D', $value)) {
                throw new HttpError(422, '标签或分类标识无效');
            }
            $clauses[] = $filter === 'tag'
                ? 'EXISTS (SELECT 1 FROM image_tags it WHERE it.image_id = i.id AND it.tag_id = ?)'
                : 'i.category_id = ?';
            $parameters[] = $value;
        }
        $limit = 24;
        $offset = ($page - 1) * $limit;
        // Count and page one consistent read snapshot. The exact SQL predicate
        // uses the same ancestor ACL and strict expiry parser as media reads;
        // only one page of full image metadata reaches PHP.
        $transaction = !$this->app->db->inTransaction();
        if ($transaction) $this->app->db->beginTransaction();
        try {
            [$visible, $visibilityParameters] = $imageVisibility->predicate('i', $discovery);
            $clauses[] = '(' . $visible . ')';
            array_push($parameters, ...$visibilityParameters);
            $where = implode(' AND ', $clauses);
            $from = ' FROM images i LEFT JOIN albums a ON a.id = i.album_id WHERE ' . $where;
            $query = $this->app->db->prepare('SELECT COUNT(*)' . $from);
            $query->execute($parameters);
            $total = (int) $query->fetchColumn();
            $query->closeCursor();
            $query = $this->app->db->prepare('SELECT i.id' . $from . ' ORDER BY ' . $orders[$sort] . ' LIMIT ' . $limit . ' OFFSET ' . $offset);
            $query->execute($parameters);
            $ids = $query->fetchAll(PDO::FETCH_COLUMN);
            $query->closeCursor();
            $rows = [];
            if ($ids !== []) {
                $query = $this->app->db->prepare('SELECT * FROM images WHERE id IN (' . implode(',', array_fill(0, count($ids), '?')) . ')');
                $query->execute($ids);
                foreach ($query->fetchAll(PDO::FETCH_ASSOC) as $row) $rows[$row['id']] = $row;
                $query->closeCursor();
            }
            ContentMetadata::prime($this->app, array_values($rows));
            $items = [];
            foreach ($ids as $id) {
                $row = $rows[$id] ?? null;
                // A second ordinary ACL check keeps output fail-closed if the
                // policy is extended without also extending its SQL mirror.
                if ($row !== null && $this->app->imageVisible($row, $discovery)) $items[] = $this->app->imageView($row);
            }
            if ($transaction) $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($transaction && $this->app->db->inTransaction()) $this->app->db->rollBack();
            throw $error;
        }
        $this->app->json([
            'items' => $items,
            'page' => $page,
            'total' => $total,
            'pages' => max(1, (int) ceil($total / $limit)),
            'sort' => $sort,
        ]);
    }

    private function bulk(): never
    {
        $this->app->requireFeature('uploads');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $action = $input['action'] ?? null;
        $ids = $input['ids'] ?? null;
        if (!is_string($action) || !in_array($action, ['delete', 'move', 'visibility'], true)) {
            throw new HttpError(422, '批量操作类型无效');
        }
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
        $visibility = null;
        if ($action === 'visibility' || ($action === 'move' && array_key_exists('visibility', $input))) {
            $visibility = $this->uploads->visibility($input['visibility'] ?? null);
        }
        if ($action === 'move') {
            $this->app->requireFeature('albums');
            if (!array_key_exists('album_id', $input)) {
                throw new HttpError(422, '请选择目标相册，或明确移出相册');
            }
        }
        $placeholders = implode(', ', array_fill(0, count($ids), '?'));
        $items = [];
        $rows = [];
        $this->app->db->beginTransaction();
        $queued = 0;
        $trashed = false;
        try {
            $query = $this->app->db->prepare('SELECT * FROM images WHERE id IN (' . $placeholders . ') AND user_id = ? AND deleted_at IS NULL');
            $query->execute([...$ids, $user['id']]);
            foreach ($query->fetchAll() as $row) {
                $rows[$row['id']] = $row;
            }
            if (count($rows) !== count($ids)) {
                throw new HttpError(404, '所选图片中存在无权操作或已删除的图片');
            }
            $targetAlbum = $action === 'move' ? $this->uploads->albumId($input['album_id']) : null;
            if ($action === 'delete') {
                $permanent = ($input['permanent'] ?? false) === true;
                $useTrash = !$permanent && ($this->app->features['trash'] ?? false);
                if ($useTrash) {
                    $trashed = true;
                    $now = $this->app->now();
                    $days = (new MediaPolicy($this->app))->settings(false)['trash_retention_days'];
                    $purgeAfter = gmdate('Y-m-d\TH:i:s\Z', time() + $days * 86400);
                    $query = $this->app->db->prepare(
                        'UPDATE images SET deleted_at = ?, deleted_by = ?, purge_after = ?, updated_at = ? '
                        . 'WHERE id IN (' . $placeholders . ') AND user_id = ? AND deleted_at IS NULL'
                    );
                    $query->execute([$now, $user['id'], $purgeAfter, $now, ...$ids, $user['id']]);
                    SearchIndex::removeMany($this->app->db, $ids);
                    AuditLog::record($this->app, 'image.bulk_trash', 'image', count($ids) === 1 ? $ids[0] : '', [
                        'ids' => $ids,
                        'count' => count($ids),
                        'purge_after' => $purgeAfter,
                    ]);
                } else {
                    $queued = TrashModule::purgeRows($this->app, array_values($rows));
                    AuditLog::record($this->app, 'image.bulk_delete', 'image', count($ids) === 1 ? $ids[0] : '', [
                        'ids' => $ids,
                        'count' => count($ids),
                        'permanent' => true,
                        'queued_objects' => $queued,
                    ]);
                }
            } else {
                $statement = $this->app->db->prepare($action === 'move'
                    ? 'UPDATE images SET album_id = ?, visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?'
                    : 'UPDATE images SET visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?');
                $now = $this->app->now();
                foreach ($ids as $id) {
                    $row = $rows[$id];
                    $nextVisibility = $visibility ?? $this->movedVisibility($row, $targetAlbum);
                    $values = [$nextVisibility, $now, $id, $user['id']];
                    if ($action === 'move') {
                        array_unshift($values, $targetAlbum);
                    }
                    $statement->execute($values);
                    $items[] = $this->find($id);
                }
            }
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        if ($action === 'delete') {
            if ($queued > 0) {
                $this->cleanupAfterDelete(min(300, max(5, $queued + 2)));
            }
            Webhooks::dispatch($this->app, 'image.deleted', [
                'image_id' => count($ids) === 1 ? $ids[0] : '',
                'image_ids' => $ids,
                'count' => count($ids),
                'permanent' => !$trashed,
                'trashed' => $trashed,
                'actor_id' => $user['id'],
                'actor_username' => $user['username'] ?? '',
            ]);
        }
        $response = [
            'ok' => true,
            'count' => count($ids),
            'ids' => $ids,
            'items' => array_map(fn (array $row): array => $this->app->imageView($row), $items),
        ];
        if ($action === 'delete') {
            $response['trashed'] = $trashed;
        }
        $this->app->json($response);
    }

    private function edit(array $row): never
    {
        $this->app->requireFeature('uploads');
        $this->app->authorizeMutation();
        if ($row['user_id'] !== $this->app->user['id'] || ($row['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到可编辑的图片');
        }
        $input = $this->app->input();
        $metadata = new ContentMetadata($this->app);
        $metadataFields = $metadata->validateInput($input);
        $updates = (new MediaDetails($this->app))->editFields($input, $row);
        if (array_key_exists('title', $input)) {
            $updates['title'] = $this->uploads->text($input['title'], 200, '标题');
            if ($updates['title'] === '') {
                throw new HttpError(422, '图片标题不能为空');
            }
        }
        if (array_key_exists('description', $input)) {
            $updates['description'] = $this->uploads->text($input['description'], 5_000, '描述');
        }
        if (array_key_exists('visibility', $input)) {
            $updates['visibility'] = $this->uploads->visibility($input['visibility']);
        }
        if (array_key_exists('album_id', $input)) {
            $this->app->requireFeature('albums');
            $updates['album_id'] = $this->uploads->albumId($input['album_id']);
            if (!array_key_exists('visibility', $input)) {
                $updates['visibility'] = $this->movedVisibility($row, $updates['album_id']);
            }
        }
        if ($updates === [] && $metadataFields === []) {
            throw new HttpError(422, '请提供要修改的图片字段');
        }
        $updates['updated_at'] = $this->app->now();
        $assignments = array_map(static fn (string $key): string => $key . ' = ?', array_keys($updates));
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('UPDATE images SET ' . implode(', ', $assignments) . ' WHERE id = ?');
            $query->execute([...array_values($updates), $row['id']]);
            $metadata->apply($row['id'], $input, false, false);
            SearchIndex::syncImage($this->app->db, $row['id']);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['image' => $this->app->imageView($this->find($row['id']))]);
    }

    private function delete(array $row): never
    {
        $this->app->requireFeature('uploads');
        $this->app->authorizeMutation(true);
        $owned = $this->app->user !== null && $row['user_id'] === $this->app->user['id'];
        if (!$owned) {
            $input = $this->app->input();
            $token = $input['delete_token'] ?? '';
            if ($row['user_id'] !== null || !is_string($token) || !is_string($row['delete_hash'])
                || !hash_equals($row['delete_hash'], hash('sha256', $token))) {
                throw new HttpError(404, '未找到可删除的图片');
            }
        }
        if (($row['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到可删除的图片');
        }
        $input = $this->app->input();
        $permanent = in_array($_GET['permanent'] ?? null, ['1', 'true', 'yes'], true)
            || (($input['permanent'] ?? false) === true);
        $useTrash = $owned && !$permanent && ($this->app->features['trash'] ?? false);
        if ($useTrash) {
            $now = $this->app->now();
            $days = (new MediaPolicy($this->app))->settings(false)['trash_retention_days'];
            $purgeAfter = gmdate('Y-m-d\TH:i:s\Z', time() + $days * 86400);
            $this->app->db->beginTransaction();
            try {
                $stmt = $this->app->db->prepare(
                    'UPDATE images SET deleted_at = ?, deleted_by = ?, purge_after = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL'
                );
                $stmt->execute([$now, $this->app->user['id'], $purgeAfter, $now, $row['id']]);
                if ($stmt->rowCount() !== 1) {
                    throw new HttpError(404, '未找到可删除的图片');
                }
                SearchIndex::remove($this->app->db, $row['id']);
                AuditLog::record($this->app, 'image.trash', 'image', $row['id'], [
                    'size' => (int) $row['size'],
                    'purge_after' => $purgeAfter,
                ]);
                $this->app->db->commit();
            } catch (\Throwable $error) {
                if ($this->app->db->inTransaction()) {
                    $this->app->db->rollBack();
                }
                throw $error;
            }
            Webhooks::dispatch($this->app, 'image.deleted', [
                'image_id' => $row['id'],
                'image_ids' => [$row['id']],
                'count' => 1,
                'permanent' => false,
                'trashed' => true,
                'actor_id' => $this->app->user['id'],
                'actor_username' => $this->app->user['username'] ?? '',
            ]);
            $this->app->json([
                'ok' => true,
                'trashed' => true,
                'purge_after' => $purgeAfter,
            ]);
        }

        $queued = 0;
        $this->app->db->beginTransaction();
        try {
            $queued = TrashModule::purgeRows($this->app, [$row]);
            AuditLog::record($this->app, 'image.delete', 'image', $row['id'], [
                'size' => (int) $row['size'],
                'permanent' => true,
                'guest' => !$owned,
                'queued_objects' => $queued,
            ], $this->app->user ?? ['id' => 'guest', 'username' => 'guest', 'role' => 'guest']);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->cleanupAfterDelete(max(5, $queued + 2));
        Webhooks::dispatch($this->app, 'image.deleted', [
            'image_id' => $row['id'],
            'image_ids' => [$row['id']],
            'count' => 1,
            'permanent' => true,
            'trashed' => false,
            'actor_id' => $this->app->user['id'] ?? null,
            'actor_username' => $this->app->user['username'] ?? 'guest',
        ]);
        $this->app->json(['ok' => true, 'trashed' => false]);
    }

    private function cleanupAfterDelete(int $limit): void
    {
        try {
            (new StorageManager($this->app))->runCleanup($limit);
        } catch (\Throwable) {
            // The logical deletion is already committed. Durable cleanup jobs
            // remain available to the worker when the provider recovers.
            error_log('Gallery: deferred media cleanup remains queued.');
        }
    }

    private function movedVisibility(array $row, ?string $targetAlbum): string
    {
        if ($row['album_id'] === null || $row['album_id'] === $targetAlbum) {
            return $row['visibility'];
        }
        $parent = $this->findAlbum($row['album_id']);
        $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
        $restriction = (new AlbumAccess($this->app))->inheritedRestriction($parent);
        return $rank[$restriction] > $rank[$row['visibility']]
            ? $restriction
            : $row['visibility'];
    }

    private function stream(array $row, string $variant, string $method): never
    {
        if (!$this->app->imageVisible($row)) {
            throw new HttpError(404, '未找到该图片');
        }
        (new \Gallery\MediaDelivery($this->app))->media($row, $variant, $method);
        $storage = new StorageManager($this->app);
        $public = $row['visibility'] === 'public' && ($row['moderation_status'] ?? 'approved') === 'approved';
        if ($row['album_id'] !== null) {
            $public = $public && (new AlbumAccess($this->app))->effectiveVisibility($this->findAlbum($row['album_id'])) === 'public';
        }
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
            // Range applies to GET only. No representation validators are
            // advertised yet, so an If-Range condition cannot be confirmed:
            // send the complete 200 representation in that case (RFC 9110).
            if ($method === 'GET' && array_key_exists('HTTP_RANGE', $_SERVER)
                && !isset($_SERVER['HTTP_IF_RANGE'])) {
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
            header('Cache-Control: ' . ($public ? 'public, max-age=0, must-revalidate' : 'private, no-store'));
            header('Content-Type: ' . StorageManager::variantMime($row, $variant));
            header('Accept-Ranges: bytes');
            header('Content-Length: ' . $length);
            if ($contentRange !== null) {
                header('Content-Range: ' . $contentRange);
            }
            $extension = pathinfo($row[$variant === 'original' ? 'original_path' : $variant . '_path'], PATHINFO_EXTENSION);
            $name = $row['id'] . ($variant === 'original' ? '' : '.' . $variant) . '.' . $extension;
            $disposition = ($_GET['download'] ?? '') === '1' ? 'attachment' : 'inline';
            header('Content-Disposition: ' . $disposition . '; filename="' . $name . '"');
            session_write_close();
            if ($method === 'GET' && $status !== 416) {
                // Bound both full and partial responses to the opened file's
                // measured size; never append a JSON error after media headers.
                $remaining = $length;
                while ($remaining > 0 && !connection_aborted()) {
                    $chunk = fread($handle, min(65536, $remaining));
                    if ($chunk === false || $chunk === '') {
                        error_log('Gallery: media read ended before the declared response length.');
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

    /** One byte interval, with overflow-safe decimal comparison (RFC 9110). */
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

    private function legacy(string $method): never
    {
        try {
            $this->app->requireFeature('api_v1');
            $this->app->requireFeature('uploads');
            if ($method !== 'POST') {
                throw new HttpError(405, '上传 API 仅支持 POST 请求');
            }
            $input = $this->app->input();
            $key = $_SERVER['HTTP_X_API_KEY'] ?? $input['key'] ?? $_GET['key'] ?? null;
            if ($key !== null) {
                if (!is_string($key)) {
                    throw new HttpError(401, 'API 密钥格式无效');
                }
                $this->app->resolveApiKey($key);
            }
            if (!$this->app->apiAuthenticated) {
                throw new HttpError(401, '请提供有效的 X-API-Key、Bearer 或 key 参数');
            }
            $this->app->requireApiScope('upload');
            $this->app->authorizeMutation();
            $format = $input['format'] ?? $_GET['format'] ?? 'json';
            if (!is_string($format) || !in_array($format, ['json', 'txt', 'redirect'], true)) {
                throw new HttpError(422, '输出格式必须为 json、txt 或 redirect');
            }
            if (isset($input['album']) && !isset($input['album_id'])) {
                $input['album_id'] = $input['album'];
            }
            if (isset($_FILES['files']) || isset($_FILES['source'])) {
                $files = $this->uploads->files();
                if (count($files) !== 1) {
                    throw new HttpError(422, '兼容上传 API 每次仅接受一个文件');
                }
                $result = $this->uploads->upload($files, $input);
            } else {
                $source = $input['source'] ?? null;
                if (!is_string($source)) {
                    throw new HttpError(422, '请提供 multipart 文件或 Base64 source');
                }
                $result = $this->uploads->uploadBase64($source, $input);
            }
            $row = $result['items'][0];
            $view = $this->app->imageView($row);
            if ($format === 'txt') {
                header('Content-Type: text/plain; charset=utf-8');
                echo $view['url'];
                exit;
            }
            if ($format === 'redirect') {
                header('Location: ' . $view['url_viewer'], true, 303);
                exit;
            }
            $asset = static fn (string $url, string $extension, string $mime): array => [
                'filename' => $row['id'] . '.' . $extension,
                'name' => $row['id'],
                'mime' => $mime,
                'extension' => $extension,
                'url' => $url,
            ];
            $image = [
                'id' => $row['id'],
                'id_encoded' => $row['id'],
                'title' => $row['title'],
                'description' => $row['description'],
                'filename' => $row['filename'],
                'name' => pathinfo($row['filename'], PATHINFO_FILENAME),
                'mime' => $row['mime'],
                'extension' => $row['extension'],
                'width' => (int) $row['width'],
                'height' => (int) $row['height'],
                'size' => (int) $row['size'],
                'url' => $view['url'],
                'url_viewer' => $view['url_viewer'],
                'display_url' => $view['medium_url'],
                'image' => $asset($view['url'], $row['extension'], $row['mime']),
                'thumb' => $asset($view['thumb_url'], 'png', 'image/png'),
                'medium' => $asset($view['medium_url'], 'png', 'image/png'),
                // Account-owned files are removed using an authenticated DELETE request.
                'delete_url' => null,
            ];
            $this->app->json(['status_code' => 200, 'success' => ['message' => 'image uploaded', 'code' => 200], 'image' => $image, 'status_txt' => 'OK']);
        } catch (HttpError $error) {
            $this->app->json(['status_code' => $error->status, 'error' => ['message' => $error->getMessage(), 'code' => $error->status], 'status_txt' => 'ERROR'], $error->status);
        }
    }

    private function find(string $id): array
    {
        $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
        $query->execute([$id]);
        $row = $query->fetch();
        if (!$row) {
            throw new HttpError(404, '未找到该图片');
        }
        return $row;
    }

    private function findAlbum(string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该相册');
        }
        $album = $this->app->albumRecord($id);
        if (!$album) {
            throw new HttpError(404, '未找到该相册');
        }
        return $album;
    }
}
