<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\SearchQuery;
use PDO;

/** Dynamic Smart Albums evaluating validated SearchQuery + VisibleImages ACLs on every read. */
final class SmartAlbumsModule
{
    private const MAX_PER_USER = 100;
    private const VALID_SORTS = ['newest', 'oldest', 'title', 'size'];
    private const VALID_VISIBILITIES = ['public', 'unlisted', 'private'];

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (!preg_match('#^/api/smart-albums(?:/([a-f0-9]{20}))?/?$#D', $path, $match)) {
            return false;
        }
        $this->app->requireFeature('smart_albums');
        $this->app->requireFeature('search');

        $id = $match[1] ?? null;
        if ($id === null) {
            if ($method === 'GET') {
                $this->list();
            }
            if ($method === 'POST') {
                $this->create();
            }
            throw new HttpError(405, '智能相册列表仅支持 GET 或 POST 请求');
        }

        if ($method === 'GET') {
            $this->show($id);
        }
        if ($method === 'PATCH') {
            $this->update($id);
        }
        if ($method === 'DELETE') {
            $this->delete($id);
        }
        throw new HttpError(405, '智能相册仅支持 GET、PATCH 或 DELETE 请求');
    }

    private function list(): never
    {
        $scope = $_GET['scope'] ?? '';
        if (!is_string($scope) || !in_array($scope, ['', 'mine', 'public'], true)) {
            throw new HttpError(422, '智能相册范围无效');
        }
        if ($scope === 'mine') {
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            $stmt = $this->app->db->prepare(
                'SELECT * FROM smart_albums WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100'
            );
            $stmt->execute([$user['id']]);
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
            $stmt->closeCursor();
        } else {
            $rows = $this->app->db->query(
                "SELECT * FROM smart_albums WHERE visibility = 'public' ORDER BY updated_at DESC, id DESC LIMIT 100"
            )->fetchAll(PDO::FETCH_ASSOC);
        }

        $policy = new MediaPolicy($this->app);
        $search = new SearchModule($this->app);
        $items = [];
        foreach ($rows as $row) {
            $isOwner = $this->app->user !== null && hash_equals((string) $row['user_id'], (string) $this->app->user['id']);
            if (!$isOwner) {
                $owner = $this->ownerRecord((string) $row['user_id']);
                if ($owner === null || !$policy->profileVisible($owner)) {
                    continue;
                }
            }
            $summary = $this->evaluateSummary($search, $row, $isOwner);
            $items[] = $this->view($row, $isOwner, $summary);
        }
        $this->app->json(['items' => $items]);
    }

    private function show(string $id): never
    {
        $row = $this->find($id);
        $isOwner = $this->app->user !== null && hash_equals((string) $row['user_id'], (string) $this->app->user['id']);
        if (!$isOwner) {
            if (($row['visibility'] ?? 'private') === 'private') {
                throw new HttpError(404, '未找到该智能相册');
            }
            $owner = $this->ownerRecord((string) $row['user_id']);
            if ($owner === null || (bool) ($owner['content_blocked'] ?? false)) {
                throw new HttpError(404, '未找到该智能相册');
            }
            if (($row['visibility'] ?? 'private') === 'public' && !(new MediaPolicy($this->app))->profileVisible($owner)) {
                throw new HttpError(404, '未找到该智能相册');
            }
        }

        $page = $_GET['page'] ?? '1';
        $perPage = $_GET['per_page'] ?? '24';
        $sortOverride = $_GET['sort'] ?? '';
        if (!is_string($page) || !is_string($perPage) || !is_string($sortOverride)) {
            throw new HttpError(422, '查询参数格式无效');
        }
        $sort = $sortOverride !== '' ? $sortOverride : (string) ($row['sort'] ?? 'newest');
        if (!in_array($sort, self::VALID_SORTS, true)) {
            throw new HttpError(422, '智能相册排序方式无效');
        }

        $query = new SearchQuery([
            'type' => 'images',
            'q' => (string) $row['query_text'],
            'sort' => $sort,
            'scope' => $isOwner ? 'mine' : '',
            'page' => $page,
            'per_page' => $perPage,
        ]);
        $result = (new SearchModule($this->app))->executeImageSearch($query, [
            'owner_id' => (string) $row['user_id'],
            'force_discovery' => !$isOwner,
            'allow_favorite_filter' => $isOwner,
            'allow_culling_filter' => $isOwner,
        ]);

        $coverUrl = null;
        $coverImageId = null;
        $coverBlurred = false;
        if ($result['items'] !== []) {
            $first = $result['items'][0];
            $coverImageId = $first['id'] ?? null;
            $coverUrl = $first['thumb_url'] ?? null;
            $coverBlurred = (bool) ($first['sensitive_blurred'] ?? false);
        }
        $view = $this->view($row, $isOwner, [
            'image_count' => $result['total'],
            'cover_image_id' => $coverImageId,
            'cover_url' => $coverUrl,
            'cover_sensitive_blurred' => $coverBlurred,
        ]);

        $this->app->json([
            'smart_album' => $view,
            'items' => $result['items'],
            'total' => $result['total'],
            'page' => $result['page'],
            'per_page' => $result['per_page'],
            'pages' => $result['pages'],
            'sort' => $sort,
        ]);
    }

    private function create(): never
    {
        $this->app->requireFeature('accounts');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $fields = $this->fields($input, true);

        $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM smart_albums WHERE user_id = ?');
        $countStmt->execute([$user['id']]);
        if ((int) $countStmt->fetchColumn() >= self::MAX_PER_USER) {
            throw new HttpError(409, '每个账号最多创建 ' . self::MAX_PER_USER . ' 个智能相册');
        }

        $id = $this->app->id();
        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'INSERT INTO smart_albums (id, user_id, title, description, query_text, sort, visibility, created_at, updated_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $stmt->execute([
                $id,
                $user['id'],
                $fields['title'],
                $fields['description'],
                $fields['query_text'],
                $fields['sort'],
                $fields['visibility'],
                $now,
                $now,
            ]);
            AuditLog::record($this->app, 'smart_album.create', 'smart_album', $id, [
                'title' => $fields['title'],
                'query_text' => $fields['query_text'],
                'visibility' => $fields['visibility'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $row = $this->find($id);
        $summary = $this->evaluateSummary(new SearchModule($this->app), $row, true);
        $this->app->json(['smart_album' => $this->view($row, true, $summary)], 201);
    }

    private function update(string $id): never
    {
        $this->app->requireFeature('accounts');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $fields = $this->fields($input, false);
        if ($fields === []) {
            throw new HttpError(422, '请提供要修改的智能相册字段');
        }

        $this->app->db->beginTransaction();
        try {
            $existing = $this->find($id);
            if (!hash_equals((string) $existing['user_id'], (string) $user['id'])) {
                throw new HttpError(404, '未找到该智能相册');
            }
            // Validate combined query_text + sort cleanly.
            $combinedQuery = $fields['query_text'] ?? (string) $existing['query_text'];
            $combinedSort = $fields['sort'] ?? (string) $existing['sort'];
            new SearchQuery([
                'type' => 'images',
                'q' => $combinedQuery,
                'sort' => $combinedSort,
            ]);

            $fields['updated_at'] = $this->app->now();
            $sets = [];
            $params = [];
            foreach ($fields as $col => $val) {
                $sets[] = $col . ' = ?';
                $params[] = $val;
            }
            $params[] = $id;
            $params[] = $user['id'];
            $stmt = $this->app->db->prepare('UPDATE smart_albums SET ' . implode(', ', $sets) . ' WHERE id = ? AND user_id = ?');
            $stmt->execute($params);
            AuditLog::record($this->app, 'smart_album.update', 'smart_album', $id, [
                'fields' => array_keys($fields),
                'visibility' => $fields['visibility'] ?? $existing['visibility'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $row = $this->find($id);
        $summary = $this->evaluateSummary(new SearchModule($this->app), $row, true);
        $this->app->json(['smart_album' => $this->view($row, true, $summary)]);
    }

    private function delete(string $id): never
    {
        $this->app->requireFeature('accounts');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();

        $this->app->db->beginTransaction();
        try {
            $existing = $this->find($id);
            if (!hash_equals((string) $existing['user_id'], (string) $user['id'])) {
                throw new HttpError(404, '未找到该智能相册');
            }
            $stmt = $this->app->db->prepare('DELETE FROM smart_albums WHERE id = ? AND user_id = ?');
            $stmt->execute([$id, $user['id']]);
            if ($stmt->rowCount() !== 1) {
                throw new HttpError(404, '未找到该智能相册');
            }
            AuditLog::record($this->app, 'smart_album.delete', 'smart_album', $id, [
                'title' => (string) $existing['title'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $this->app->json(['ok' => true]);
    }

    private function fields(array $input, bool $creating): array
    {
        $allowed = ['title', 'description', 'query_text', 'sort', 'visibility'];
        if (array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '智能相册参数包含不支持的字段');
        }
        $fields = [];
        if ($creating || array_key_exists('title', $input)) {
            $title = $input['title'] ?? null;
            if (!is_string($title) || !mb_check_encoding($title, 'UTF-8') || preg_match('/\p{Cc}/u', $title)) {
                throw new HttpError(422, '请填写有效的智能相册名称');
            }
            $title = trim($title);
            if ($title === '' || mb_strlen($title, 'UTF-8') > 200) {
                throw new HttpError(422, '智能相册名称需为 1–200 个字符');
            }
            $fields['title'] = $title;
        }
        if ($creating || array_key_exists('description', $input)) {
            $description = $input['description'] ?? '';
            if (!is_string($description) || !mb_check_encoding($description, 'UTF-8') || mb_strlen($description, 'UTF-8') > 2000) {
                throw new HttpError(422, '智能相册描述需为不超过 2000 字的有效文字');
            }
            $fields['description'] = trim($description);
        }
        if ($creating || array_key_exists('sort', $input)) {
            $sort = $input['sort'] ?? 'newest';
            if (!is_string($sort) || !in_array($sort, self::VALID_SORTS, true)) {
                throw new HttpError(422, '智能相册排序方式无效');
            }
            $fields['sort'] = $sort;
        }
        if ($creating || array_key_exists('visibility', $input)) {
            $visibility = $input['visibility'] ?? 'private';
            if (!is_string($visibility) || !in_array($visibility, self::VALID_VISIBILITIES, true)) {
                throw new HttpError(422, '可见范围必须为公开、仅链接可见或私密');
            }
            $fields['visibility'] = $visibility;
        }
        if ($creating || array_key_exists('query_text', $input)) {
            $queryText = $input['query_text'] ?? '';
            if (!is_string($queryText)) {
                throw new HttpError(422, '检索条件必须为字符串');
            }
            $validated = new SearchQuery([
                'type' => 'images',
                'q' => $queryText,
                'sort' => $fields['sort'] ?? 'newest',
            ]);
            $fields['query_text'] = $validated->query;
        }
        return $fields;
    }

    /** @return array{image_count:int,cover_image_id:?string,cover_url:?string,cover_sensitive_blurred:bool} */
    private function evaluateSummary(SearchModule $search, array $row, bool $isOwner): array
    {
        try {
            $query = new SearchQuery([
                'type' => 'images',
                'q' => (string) $row['query_text'],
                'sort' => in_array($row['sort'] ?? 'newest', self::VALID_SORTS, true) ? (string) $row['sort'] : 'newest',
                'scope' => $isOwner ? 'mine' : '',
                'page' => '1',
                'per_page' => '1',
            ]);
            $result = $search->executeImageSearch($query, [
                'owner_id' => (string) $row['user_id'],
                'force_discovery' => !$isOwner,
                'allow_favorite_filter' => $isOwner,
                'allow_culling_filter' => $isOwner,
            ]);
            $first = $result['items'][0] ?? null;
            return [
                'image_count' => (int) $result['total'],
                'cover_image_id' => is_array($first) ? ($first['id'] ?? null) : null,
                'cover_url' => is_array($first) ? ($first['thumb_url'] ?? null) : null,
                'cover_sensitive_blurred' => is_array($first) && (bool) ($first['sensitive_blurred'] ?? false),
            ];
        } catch (\Throwable) {
            return [
                'image_count' => 0,
                'cover_image_id' => null,
                'cover_url' => null,
                'cover_sensitive_blurred' => false,
            ];
        }
    }

    private function view(array $row, bool $isOwner, array $summary): array
    {
        return [
            'id' => (string) $row['id'],
            'user_id' => (string) $row['user_id'],
            'title' => (string) $row['title'],
            'description' => (string) ($row['description'] ?? ''),
            'query_text' => (string) ($row['query_text'] ?? ''),
            'sort' => (string) ($row['sort'] ?? 'newest'),
            'visibility' => (string) ($row['visibility'] ?? 'private'),
            'owned' => $isOwner,
            'image_count' => (int) ($summary['image_count'] ?? 0),
            'cover_image_id' => $summary['cover_image_id'] ?? null,
            'cover_url' => $summary['cover_url'] ?? null,
            'cover_sensitive_blurred' => (bool) ($summary['cover_sensitive_blurred'] ?? false),
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
            'url' => '/smart-album/' . rawurlencode((string) $row['id']),
        ];
    }

    private function find(string $id): array
    {
        $stmt = $this->app->db->prepare('SELECT * FROM smart_albums WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            throw new HttpError(404, '未找到该智能相册');
        }
        return $row;
    }

    private function ownerRecord(string $userId): ?array
    {
        $stmt = $this->app->db->prepare('SELECT id, username, profile_private, content_blocked FROM users WHERE id = ?');
        $stmt->execute([$userId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        return $row ?: null;
    }
}
