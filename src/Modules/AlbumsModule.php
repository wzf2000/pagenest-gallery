<?php

declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AlbumAccess;
use Gallery\AuditLog;
use Gallery\HttpError;
use Gallery\ShareLinks;
use PDO;

final class AlbumsModule
{
    private ?\Gallery\VisibleImages $imageVisibility = null;
    private array $imageSummaries = [];

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (!preg_match('~^/api/albums(?:/([a-f0-9]{20})(/unlock|/order)?)?/?$~D', $path, $match)) {
            return false;
        }
        $this->app->requireFeature('albums');
        $id = $match[1] ?? null;
        if (isset($match[2])) {
            if ($match[2] === '/order') {
                if ($method !== 'PATCH') {
                    throw new HttpError(405, '调整相册排序需要 PATCH 请求');
                }
                $this->reorder($id);
            }
            if ($method !== 'POST') {
                throw new HttpError(405, '解锁相册需要 POST 请求');
            }
            $this->unlock($id);
        }

        if ($id === null) {
            if ($method === 'GET') {
                $this->list();
            }
            if ($method === 'POST') {
                $this->create();
            }
        } else {
            if ($method === 'GET') {
                $album = $this->find($id);
                $access = (new AlbumAccess($this->app))->inspect($album);
                if (!$access['allowed']) {
                    if ($access['locked'] && $access['unlock_album_id'] === $album['id']) {
                        $this->app->json(['album' => ['id' => $album['id'], 'title' => $album['title'],
                            'locked' => true, 'owned' => false, 'unlock_album_id' => $album['id']]]);
                    }
                    throw new HttpError(404, '未找到该相册');
                }
                $this->app->json(['album' => $this->view($album, false)]);
            }
            if ($method === 'PATCH') {
                $this->update($id);
            }
            if ($method === 'DELETE') {
                $this->delete($id);
            }
        }

        throw new HttpError(405, '此接口不支持该请求方法');
    }

    private function list(): never
    {
        $scope = $_GET['scope'] ?? '';
        if (!is_string($scope) || !in_array($scope, ['', 'mine'], true)) {
            throw new HttpError(422, '相册浏览范围无效');
        }
        $username = $_GET['user'] ?? '';
        if (!is_string($username) || ($username !== '' && !preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $username))) {
            throw new HttpError(422, '用户名格式无效');
        }
        if ($scope !== '' && $username !== '') {
            throw new HttpError(422, '请只选择一种相册浏览范围');
        }
        $parent = $_GET['parent'] ?? null;
        if ($parent !== null && (!is_string($parent) || ($parent !== '' && !preg_match('/^[a-f0-9]{20}$/D', $parent)))) {
            throw new HttpError(422, '父相册标识无效');
        }

        $where = "visibility = 'public'";
        $params = [];
        $discovery = true;
        if ($scope === 'mine') {
            $user = $this->app->requireUser();
            $where = 'user_id = ?';
            $params[] = $user['id'];
            $discovery = false;
        } elseif ($username !== '') {
            $this->app->requireFeature('accounts');
            $query = $this->app->db->prepare('SELECT id, profile_private, content_blocked FROM users WHERE username = ?');
            $query->execute([$username]);
            $profile = $query->fetch();
            if (!$profile || !(new \Gallery\MediaPolicy($this->app))->profileVisible($profile)) {
                throw new HttpError(404, '未找到该用户');
            }
            $userId = $profile['id'];
            $discovery = $this->app->user === null || $this->app->user['id'] !== $userId;
            $where = 'user_id = ?' . ($discovery ? " AND visibility = 'public'" : '');
            $params[] = $userId;
        }

        if ($parent !== null) {
            if ($parent === '') {
                $where .= ' AND parent_id IS NULL';
            } else {
                if (!(new AlbumAccess($this->app))->visible($this->find($parent))) {
                    throw new HttpError(404, '未找到该相册');
                }
                $where .= ' AND parent_id = ?';
                $params[] = $parent;
            }
        }
        $statement = $this->app->db->prepare(
            'SELECT * FROM albums WHERE ' . $where . ' ORDER BY created_at DESC, id DESC LIMIT 200'
        );
        $statement->execute($params);
        $albums = $statement->fetchAll(PDO::FETCH_ASSOC);
        $statement->closeCursor();
        $visible = [];
        foreach ($albums as $album) {
            if ((new AlbumAccess($this->app))->visible($album, $discovery)) {
                $visible[] = $album;
            }
        }
        $this->prepareImageSummaries($visible, $discovery);
        $items = array_map(fn (array $album): array => $this->view($album, $discovery), $visible);
        $this->app->json(['items' => $items]);
    }

    private function create(): never
    {
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $fields = $this->fields($input, true);
        $imageIds = [];
        if (array_key_exists('image_ids', $input)) {
            $this->app->requireFeature('uploads');
            $imageIds = $input['image_ids'];
            if (!is_array($imageIds) || !array_is_list($imageIds) || count($imageIds) < 1 || count($imageIds) > 100) {
                throw new HttpError(422, '每次请选择 1–100 张图片');
            }
            foreach ($imageIds as $imageId) {
                if (!is_string($imageId) || !preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
                    throw new HttpError(422, '图片标识无效');
                }
            }
            if (count(array_unique($imageIds)) !== count($imageIds)) {
                throw new HttpError(422, '图片选择中包含重复项');
            }
        }
        $id = $this->app->id();
        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            $fields['parent_id'] = $this->parentId($input['parent_id'] ?? null, null, $user['id']);
            $images = [];
            if ($imageIds !== []) {
                $placeholders = implode(', ', array_fill(0, count($imageIds), '?'));
                $query = $this->app->db->prepare(
                    'SELECT i.* FROM images i '
                    . 'WHERE i.id IN (' . $placeholders . ') AND i.user_id = ? AND i.deleted_at IS NULL'
                );
                $query->execute([...$imageIds, $user['id']]);
                $images = $query->fetchAll(PDO::FETCH_ASSOC);
                if (count($images) !== count($imageIds)) {
                    throw new HttpError(404, '所选图片中存在无权操作或已删除的图片');
                }
            }
            $statement = $this->app->db->prepare(
                'INSERT INTO albums (id, user_id, title, description, visibility, default_sort, is_featured, cover_focal_x, cover_focal_y, created_at, updated_at, parent_id, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $statement->execute([
                $id, $user['id'], $fields['title'], $fields['description'], $fields['visibility'],
                $fields['default_sort'] ?? 'recent',
                $fields['is_featured'] ?? 0,
                $fields['cover_focal_x'] ?? 50,
                $fields['cover_focal_y'] ?? 50,
                $now, $now,
                $fields['parent_id'], $fields['password_hash'] ?? null,
            ]);
            $move = $this->app->db->prepare('UPDATE images SET album_id = ?, visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?');
            $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
            foreach ($images as $image) {
                $visibility = $image['visibility'];
                if ($image['album_id'] !== null) {
                    $parentVisibility = (new AlbumAccess($this->app))->inheritedRestriction($this->find($image['album_id']));
                    // Moving out of a restricted parent must not silently publish its images.
                    if ($rank[$parentVisibility] > $rank[$visibility]) {
                        $visibility = $parentVisibility;
                    }
                }
                $move->execute([$id, $visibility, $now, $image['id'], $user['id']]);
            }
            if (array_key_exists('cover_image_id', $input)) {
                $this->setCover($id, $input['cover_image_id'], $user['id']);
            }
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['album' => $this->view($this->find($id), false)], 201);
    }

    private function update(string $id): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        $fields = $this->fields($input, false);
        $this->app->db->beginTransaction();
        try {
            // Tree validation and the write share one SQLite snapshot. Concurrent
            // opposite moves cannot both commit a cycle after separate reads.
            $album = $this->owned($id);
            if (array_key_exists('parent_id', $input)) {
                $fields['parent_id'] = $this->parentId($input['parent_id'], $id, $album['user_id']);
                if ($fields['parent_id'] !== ($album['parent_id'] ?? null)) {
                    // Retain the previous inherited barrier for every descendant.
                    $oldRestriction = empty($album['parent_id']) ? 'public'
                        : (new AlbumAccess($this->app))->inheritedRestriction($this->find($album['parent_id']));
                    $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
                    $visibility = $fields['visibility'] ?? $album['visibility'];
                    if ($rank[$oldRestriction] > $rank[$visibility]) {
                        $fields['visibility'] = $oldRestriction;
                    }
                }
            }
            if (array_key_exists('cover_image_id', $input)) {
                $fields['cover_image_id'] = $this->coverId($id, $input['cover_image_id'], $album['user_id']);
            }
            if ($fields === []) {
                throw new HttpError(422, '请提供要修改的相册信息');
            }
            $sets = [];
            $params = [];
            foreach ($fields as $name => $value) {
                $sets[] = $name . ' = ?';
                $params[] = $value;
            }
            if (array_key_exists('password_hash', $fields)) {
                $sets[] = 'access_version = access_version + 1';
            }
            $sets[] = 'updated_at = ?';
            $params[] = $this->app->now();
            $params[] = $album['id'];
            $params[] = $album['user_id'];
            $statement = $this->app->db->prepare('UPDATE albums SET ' . implode(', ', $sets) . ' WHERE id = ? AND user_id = ?');
            $statement->execute($params);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['album' => $this->view($this->find($id), false)]);
    }

    private function delete(string $id): never
    {
        $this->app->authorizeMutation();
        $this->app->db->beginTransaction();
        try {
            $album = $this->owned($id);
            $hasActive = $this->app->db->prepare('SELECT 1 FROM images WHERE album_id = ? AND deleted_at IS NULL LIMIT 1');
            $hasActive->execute([$album['id']]);
            $hasChild = $this->app->db->prepare('SELECT 1 FROM albums WHERE parent_id = ? LIMIT 1');
            $hasChild->execute([$album['id']]);
            if ($hasActive->fetchColumn() !== false || $hasChild->fetchColumn() !== false) {
                throw new HttpError(409, '请先移走或删除相册内的图片和子相册，再删除相册');
            }
            // Detach only soft-deleted images while clamping visibility up to the deleted
            // album's inherited restriction so a later trash restore cannot leak content.
            $trashedStmt = $this->app->db->prepare('SELECT id, visibility FROM images WHERE album_id = ? AND deleted_at IS NOT NULL');
            $trashedStmt->execute([$album['id']]);
            $trashed = $trashedStmt->fetchAll(PDO::FETCH_ASSOC);
            if ($trashed !== []) {
                $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
                $restriction = (new AlbumAccess($this->app))->inheritedRestriction($album);
                $detach = $this->app->db->prepare('UPDATE images SET album_id = NULL, visibility = ? WHERE id = ?');
                foreach ($trashed as $item) {
                    $vis = $rank[$restriction] > ($rank[$item['visibility']] ?? 0) ? $restriction : $item['visibility'];
                    $detach->execute([$vis, $item['id']]);
                }
            }
            $statement = $this->app->db->prepare(
                'DELETE FROM albums WHERE id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM images WHERE album_id = ?) AND NOT EXISTS (SELECT 1 FROM albums WHERE parent_id = ?)'
            );
            $statement->execute([$album['id'], $album['user_id'], $album['id'], $album['id']]);
            if ($statement->rowCount() !== 1) {
                throw new HttpError(409, '请先移走或删除相册内的图片和子相册，再删除相册');
            }
            ShareLinks::deleteForTarget($this->app->db, 'album', $album['id']);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['ok' => true]);
    }

    private function find(string $id): array
    {
        $statement = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
        $statement->execute([$id]);
        $album = $statement->fetch(PDO::FETCH_ASSOC);
        if ($album === false) {
            throw new HttpError(404, '未找到该相册');
        }
        return $album;
    }

    private function owned(string $id): array
    {
        $user = $this->app->requireUser();
        $album = $this->find($id);
        if (!hash_equals((string) $album['user_id'], (string) $user['id'])) {
            // Do not disclose the existence or metadata of another owner's album.
            throw new HttpError(404, '未找到该相册');
        }
        return $album;
    }

    private function fields(array $input, bool $creating): array
    {
        $fields = [];
        if ($creating || array_key_exists('title', $input)) {
            $title = $input['title'] ?? null;
            if (!is_string($title) || !mb_check_encoding($title, 'UTF-8')) {
                throw new HttpError(422, '请填写有效的相册名称');
            }
            $title = trim($title);
            if ($title === '' || mb_strlen($title, 'UTF-8') > 200) {
                throw new HttpError(422, '相册名称需要 1–200 个字符');
            }
            $fields['title'] = $title;
        }

        if ($creating || array_key_exists('description', $input)) {
            $description = $input['description'] ?? '';
            if (!is_string($description) || !mb_check_encoding($description, 'UTF-8') || mb_strlen($description, 'UTF-8') > 5000) {
                throw new HttpError(422, '相册描述需为有效文字，且不超过 5000 个字符');
            }
            $fields['description'] = trim($description);
        }

        if ($creating || array_key_exists('visibility', $input)) {
            $visibility = $input['visibility'] ?? 'public';
            if (!is_string($visibility) || !in_array($visibility, ['public', 'unlisted', 'private'], true)) {
                throw new HttpError(422, '可见性必须为公开、仅链接可见或私密');
            }
            $fields['visibility'] = $visibility;
        }
        if ($creating || array_key_exists('default_sort', $input)) {
            $defaultSort = $input['default_sort'] ?? 'recent';
            if (!is_string($defaultSort) || !in_array($defaultSort, ['recent', 'oldest', 'captured', 'title', 'manual'], true)) {
                throw new HttpError(422, '默认排序方式无效');
            }
            $fields['default_sort'] = $defaultSort;
        }
        if ($creating || array_key_exists('is_featured', $input)) {
            $fields['is_featured'] = (int) (array_key_exists('is_featured', $input)
                ? \Gallery\MediaDetails::boolean($input['is_featured'], '精选展示')
                : false);
        }
        foreach (['cover_focal_x' => '封面水平焦点', 'cover_focal_y' => '封面垂直焦点'] as $coordKey => $coordLabel) {
            if ($creating || array_key_exists($coordKey, $input)) {
                $coordVal = $input[$coordKey] ?? 50;
                if (!is_int($coordVal) || $coordVal < 0 || $coordVal > 100) {
                    throw new HttpError(422, $coordLabel . '需为 0–100 的整数');
                }
                $fields[$coordKey] = $coordVal;
            }
        }
        if (array_key_exists('password', $input)) {
            $password = $input['password'];
            if ($password === null) {
                $fields['password_hash'] = null;
            } else {
                if (!is_string($password) || !mb_check_encoding($password, 'UTF-8')
                    || mb_strlen($password, 'UTF-8') < 8 || mb_strlen($password, 'UTF-8') > 256 || strlen($password) > 1024) {
                    throw new HttpError(422, '相册密码需要 8–256 个字符');
                }
                $fields['password_hash'] = password_hash($password, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
            }
        }
        return $fields;
    }

    private function reorder(string $id): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['image_ids', 'set_default_sort']) !== []) {
            throw new HttpError(422, '排序参数包含不支持的字段');
        }
        $imageIds = $input['image_ids'] ?? null;
        if (!is_array($imageIds) || !array_is_list($imageIds) || count($imageIds) < 1 || count($imageIds) > 500) {
            throw new HttpError(422, '请提供 1–500 个有序图片标识');
        }
        foreach ($imageIds as $imgId) {
            if (!is_string($imgId) || !preg_match('/^[a-f0-9]{20}$/D', $imgId)) {
                throw new HttpError(422, '图片标识格式无效');
            }
        }
        if (count(array_unique($imageIds)) !== count($imageIds)) {
            throw new HttpError(422, '排序列表不能包含重复图片');
        }
        $setDefaultSort = $input['set_default_sort'] ?? false;
        if (!is_bool($setDefaultSort)) {
            throw new HttpError(422, 'set_default_sort 需为布尔值');
        }

        $now = $this->app->now();
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $album = $this->owned($id);
            $marks = implode(', ', array_fill(0, count($imageIds), '?'));
            $check = $this->app->db->prepare(
                "SELECT id FROM images WHERE id IN ($marks) AND album_id = ? AND user_id = ? AND deleted_at IS NULL"
            );
            $check->execute([...$imageIds, $album['id'], $album['user_id']]);
            $foundIds = $check->fetchAll(PDO::FETCH_COLUMN);
            $check->closeCursor();
            if (count($foundIds) !== count($imageIds)) {
                throw new HttpError(422, '排序列表包含不属于此相册或已删除的图片');
            }

            $restStmt = $this->app->db->prepare(
                "SELECT id FROM images WHERE album_id = ? AND user_id = ? AND deleted_at IS NULL AND id NOT IN ($marks) "
                . 'ORDER BY COALESCE(album_position, 2147483647) ASC, created_at DESC, id DESC'
            );
            $restStmt->execute([$album['id'], $album['user_id'], ...$imageIds]);
            $remainingIds = $restStmt->fetchAll(PDO::FETCH_COLUMN);
            $restStmt->closeCursor();

            $updatePos = $this->app->db->prepare(
                'UPDATE images SET album_position = ? WHERE id = ? AND album_id = ? AND user_id = ?'
            );
            $position = 1;
            foreach ($imageIds as $imgId) {
                $updatePos->execute([$position++, $imgId, $album['id'], $album['user_id']]);
            }
            foreach ($remainingIds as $imgId) {
                $updatePos->execute([$position++, (string) $imgId, $album['id'], $album['user_id']]);
            }

            if ($setDefaultSort) {
                $this->app->db->prepare("UPDATE albums SET default_sort = 'manual', updated_at = ? WHERE id = ? AND user_id = ?")
                    ->execute([$now, $album['id'], $album['user_id']]);
            } else {
                $this->app->db->prepare('UPDATE albums SET updated_at = ? WHERE id = ? AND user_id = ?')
                    ->execute([$now, $album['id'], $album['user_id']]);
            }
            AuditLog::record($this->app, 'album.reorder', 'album', $album['id'], [
                'count' => count($imageIds),
                'set_default_sort' => $setDefaultSort,
            ]);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        $this->app->json([
            'ok' => true,
            'ordered_count' => count($imageIds),
            'album' => $this->view($this->find($id), false),
        ]);
    }

    private function unlock(string $id): never
    {
        if ($this->app->apiAuthenticated) {
            throw new HttpError(400, '相册解锁需要浏览器会话');
        }
        $this->app->authorizeMutation(true);
        $album = $this->find($id);
        $access = new AlbumAccess($this->app);
        $check = $album;
        $check['password_hash'] = null;
        if (!$access->visible($check)) {
            throw new HttpError(404, '未找到该相册');
        }
        $password = $this->app->input()['password'] ?? null;
        if (!is_string($password) || strlen($password) > 1024) {
            throw new HttpError(422, '请正确填写相册密码');
        }
        $bucket = 'album-unlock:' . hash('sha256', $id . "\0" . $this->app->clientAddress());
        $now = time();
        $query = $this->app->db->prepare(<<<'SQL'
INSERT INTO rate_limits (bucket, attempts, window_start) VALUES (?, 1, ?)
ON CONFLICT(bucket) DO UPDATE SET
 attempts = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.attempts + 1 END,
 window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END
SQL);
        $query->execute([$bucket, $now, $now - 900, $now - 900]);
        $query = $this->app->db->prepare('SELECT attempts FROM rate_limits WHERE bucket = ?');
        $query->execute([$bucket]);
        if ((int) $query->fetchColumn() > 10) {
            header('Retry-After: 900');
            throw new HttpError(429, '尝试次数过多，请稍后再试');
        }
        if (!empty($album['password_hash']) && !password_verify($password, $album['password_hash'])) {
            throw new HttpError(403, '相册密码错误');
        }
        $access->unlock($album);
        $query = $this->app->db->prepare('DELETE FROM rate_limits WHERE bucket = ?');
        $query->execute([$bucket]);
        $this->app->json(['album' => $this->view($album, false)]);
    }

    private function parentId(mixed $value, ?string $currentId, string $owner): ?string
    {
        if ($value === null || $value === '') {
            $parent = null;
            $chain = [];
        } else {
            if (!is_string($value) || !preg_match('/^[a-f0-9]{20}$/D', $value)) {
                throw new HttpError(422, '父相册标识无效');
            }
            $parent = $this->find($value);
            if ($parent['user_id'] !== $owner) {
                throw new HttpError(404, '未找到可使用的父相册');
            }
            $chain = (new AlbumAccess($this->app))->chain($parent);
            if ($chain === []) {
                throw new HttpError(422, '父相册层级无效');
            }
            foreach ($chain as $node) {
                if ($node['id'] === $currentId || $node['user_id'] !== $owner) {
                    throw new HttpError(422, '相册不能移入自身或子相册');
                }
            }
        }
        $depth = $currentId === null ? 1 : $this->subtreeDepth($currentId);
        if (count($chain) + $depth > AlbumAccess::MAX_DEPTH) {
            throw new HttpError(422, '相册最多支持 8 层');
        }
        return $parent['id'] ?? null;
    }

    private function subtreeDepth(string $id): int
    {
        $queue = [[$id, 1]];
        $seen = [];
        $maximum = 1;
        $query = $this->app->db->prepare('SELECT id FROM albums WHERE parent_id = ?');
        while ($queue !== []) {
            [$current, $depth] = array_shift($queue);
            if (isset($seen[$current]) || $depth > AlbumAccess::MAX_DEPTH || count($seen) >= 1000) {
                throw new HttpError(422, '相册层级循环、过深或超出本次操作数量');
            }
            $seen[$current] = true;
            $maximum = max($maximum, $depth);
            $query->execute([$current]);
            foreach ($query->fetchAll(PDO::FETCH_COLUMN) as $child) {
                $queue[] = [$child, $depth + 1];
            }
        }
        return $maximum;
    }

    private function coverId(string $albumId, mixed $value, string $owner): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        if (!is_string($value) || !preg_match('/^[a-f0-9]{20}$/D', $value)) {
            throw new HttpError(422, '封面图片标识无效');
        }
        $query = $this->app->db->prepare('SELECT id FROM images WHERE id = ? AND album_id = ? AND user_id = ? AND deleted_at IS NULL');
        $query->execute([$value, $albumId, $owner]);
        if ($query->fetchColumn() === false) {
            throw new HttpError(404, '封面必须是本人在此相册中的图片');
        }
        return $value;
    }

    private function setCover(string $albumId, mixed $value, string $owner): void
    {
        $cover = $this->coverId($albumId, $value, $owner);
        $query = $this->app->db->prepare('UPDATE albums SET cover_image_id = ? WHERE id = ? AND user_id = ?');
        $query->execute([$cover, $albumId, $owner]);
    }

    private function view(array $album, bool $discovery): array
    {
        $access = new AlbumAccess($this->app);
        if (!$access->visible($album, $discovery)) {
            throw new HttpError(404, '未找到该相册');
        }
        $owned = $this->app->user !== null && $album['user_id'] === $this->app->user['id'];
        $this->prepareImageSummaries([$album], $discovery);
        $summary = $this->imageSummaries[(int)$discovery][$album['id']] ?? null;
        $count = (int)($summary['image_count'] ?? 0);
        $coverId = $summary['id'] ?? null;
        $coverBlurred = $summary === null ? false : (new \Gallery\MediaDetails($this->app))->view($summary)['sensitive_blurred'];
        $sharedGuest = $this->app->user === null && $this->app->config['site']['private'];
        $breadcrumbs = [];
        $children = [];
        if (!$sharedGuest) {
            $breadcrumbs = array_map(static fn (array $item): array => [
                'id' => $item['id'], 'title' => $item['title'], 'url' => '/album/' . rawurlencode($item['id']),
            ], $access->chain($album));
            $query = $this->app->db->prepare('SELECT * FROM albums WHERE parent_id = ? ORDER BY created_at DESC, id DESC LIMIT 200');
            $query->execute([$album['id']]);
            while ($child = $query->fetch(PDO::FETCH_ASSOC)) {
                if ((!$owned && $child['visibility'] !== 'public') || !$access->visible($child, $discovery)) {
                    continue;
                }
                $children[] = ['id' => $child['id'], 'title' => $child['title'], 'url' => '/album/' . rawurlencode($child['id']),
                    'owned' => $this->app->user !== null && $child['user_id'] === $this->app->user['id']];
            }
        }
        return [
            'id' => $album['id'], 'user_id' => $album['user_id'], 'title' => $album['title'],
            'description' => $album['description'], 'visibility' => $album['visibility'],
            'effective_visibility' => $access->effectiveVisibility($album),
            'created_at' => $album['created_at'], 'updated_at' => $album['updated_at'], 'owned' => $owned,
            'image_count' => $count, 'cover_image_id' => $coverId,
            'cover_url' => $coverId === null ? null : $this->app->baseUrl() . '/media/' . rawurlencode($coverId) . '/thumb',
            'cover_mime' => $summary['mime'] ?? null,
            'cover_width' => (int)($summary['width'] ?? 0),
            'cover_height' => (int)($summary['height'] ?? 0),
            'cover_is_panorama' => (bool)($summary['is_panorama'] ?? false),
            'cover_sensitive_blurred' => $coverId !== null && $coverBlurred,
            'parent_id' => $sharedGuest ? null : ($album['parent_id'] ?? null),
            'parent' => count($breadcrumbs) > 1 ? $breadcrumbs[count($breadcrumbs) - 2] : null,
            'breadcrumbs' => $breadcrumbs, 'children' => $children,
            'password_protected' => !empty($album['password_hash']), 'locked' => false,
            'default_sort' => (string) ($album['default_sort'] ?? 'recent'),
            'is_featured' => (bool) ($album['is_featured'] ?? false),
            'cover_focal_x' => max(0, min(100, (int) ($album['cover_focal_x'] ?? 50))),
            'cover_focal_y' => max(0, min(100, (int) ($album['cover_focal_y'] ?? 50))),
        ];
    }

    /** One grouped read for the whole album page, rather than a PHP walk of every image. */
    private function prepareImageSummaries(array $albums, bool $discovery): void
    {
        $mode = (int)$discovery;
        $ids = [];
        foreach ($albums as $album) {
            if (!array_key_exists($album['id'], $this->imageSummaries[$mode] ?? [])) $ids[] = $album['id'];
        }
        if ($ids === []) return;
        foreach ($ids as $id) $this->imageSummaries[$mode][$id] = null;
        $this->imageVisibility ??= new \Gallery\VisibleImages($this->app);
        [$predicate, $params] = $this->imageVisibility->predicate('i', $discovery);
        $idsSql = implode(',', array_map($this->app->db->quote(...), $ids));
        $listed = "i.visibility = 'public'";
        if (!$discovery) {
            $listed = '(' . $this->imageVisibility->nonOwnerAlbumMembers() . ' OR a.user_id = ?)';
            $params[] = $this->app->user['id'] ?? null;
        }
        $from = " FROM images i JOIN albums a ON a.id=i.album_id WHERE ($predicate) AND ($listed)";
        $query = $this->app->db->prepare("SELECT i.album_id,COUNT(*) AS image_count" . $from . " AND i.album_id IN ($idsSql) GROUP BY i.album_id");
        $query->execute($params);
        $counts = [];
        foreach ($query->fetchAll(PDO::FETCH_ASSOC) as $row) $counts[$row['album_id']] = (int)$row['image_count'];
        $query->closeCursor();
        $columns = 'SELECT i.id,i.album_id,i.user_id,i.sensitive,i.mime,i.width,i.height,i.is_panorama';
        $latest = $this->app->db->prepare($columns . $from . ' AND i.album_id=? ORDER BY i.created_at DESC,i.id DESC LIMIT 1');
        $explicit = $this->app->db->prepare($columns . $from . ' AND i.album_id=? AND i.id=? LIMIT 1');
        foreach ($albums as $album) {
            $id = $album['id'];
            if (!in_array($id, $ids, true) || !isset($counts[$id])) continue;
            $cover = null;
            if (is_string($album['cover_image_id'] ?? null)) {
                $explicit->execute([...$params, $id, $album['cover_image_id']]);
                $cover = $explicit->fetch(PDO::FETCH_ASSOC) ?: null;
                $explicit->closeCursor();
            }
            if ($cover === null) {
                $latest->execute([...$params, $id]);
                $cover = $latest->fetch(PDO::FETCH_ASSOC) ?: null;
                $latest->closeCursor();
            }
            if ($cover !== null) $this->imageSummaries[$mode][$id] = $cover + ['image_count' => $counts[$id]];
        }
    }
}
