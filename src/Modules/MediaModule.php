<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AiVision;
use Gallery\App;
use Gallery\AlbumAccess;
use Gallery\AuditLog;
use Gallery\ContentMetadata;
use Gallery\HttpError;
use Gallery\ImageMetadata;
use Gallery\MediaDetails;
use Gallery\MediaPolicy;
use Gallery\Roles;
use Gallery\SearchIndex;
use Gallery\Storage\StorageManager;
use Gallery\UploadService;
use Gallery\VideoService;
use Gallery\VisibleImages;
use Gallery\VisualIndex;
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
        if (preg_match('#^/api/images/([a-f0-9]{20})/video-poster$#D', $path, $matches)) {
            if ($method !== 'POST') {
                throw new HttpError(405, '设置视频封面需要 POST 请求');
            }
            $this->videoPoster($this->find($matches[1]));
        }
        if (preg_match('#^/api/images/([a-f0-9]{20})/strip-exif$#D', $path, $matches)) {
            if ($method !== 'POST') {
                throw new HttpError(405, '清除 EXIF/GPS 需要 POST 请求');
            }
            $this->stripExif($this->find($matches[1]));
        }
        if (preg_match('#^/api/images/([a-f0-9]{20})/similar$#D', $path, $matches)) {
            if ($method !== 'GET') {
                throw new HttpError(405, '相似图片查询仅支持 GET 请求');
            }
            $this->similar($this->find($matches[1]));
        }
        if (preg_match('#^/api/images/([a-f0-9]{20})/favorite$#D', $path, $matches)) {
            if ($method !== 'POST') {
                throw new HttpError(405, '收藏操作仅支持 POST 请求');
            }
            $this->favorite($this->find($matches[1]));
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
        $favorite = $_GET['favorite'] ?? '';
        if (!is_string($favorite) || ($favorite !== '' && !in_array($favorite, ['0', '1'], true))) {
            throw new HttpError(422, '收藏筛选参数无效');
        }
        if ($favorite !== '' && $scope !== 'mine') {
            throw new HttpError(422, '收藏筛选仅适用于个人图库范围');
        }
        $ratingMinRaw = $_GET['rating_min'] ?? '';
        if (!is_string($ratingMinRaw) || ($ratingMinRaw !== '' && !preg_match('/^[1-5]$/D', $ratingMinRaw))) {
            throw new HttpError(422, '最低评分筛选参数无效（需为 1–5）');
        }
        $ratingMin = $ratingMinRaw === '' ? null : (int) $ratingMinRaw;
        $cullFlag = $_GET['cull_flag'] ?? '';
        if (!is_string($cullFlag) || ($cullFlag !== '' && !in_array($cullFlag, MediaDetails::CULL_FLAGS, true))) {
            throw new HttpError(422, '选片标记筛选参数无效');
        }
        $orders = [
            'recent' => 'i.created_at DESC, i.id DESC',
            'oldest' => 'i.created_at ASC, i.id ASC',
            'captured' => 'COALESCE(i.captured_at, i.created_at) DESC, i.id DESC',
            'name' => 'i.title COLLATE NOCASE ASC, i.id ASC',
            'title' => 'i.title COLLATE NOCASE ASC, i.id ASC',
            'largest' => 'i.size DESC, i.id DESC',
            'manual' => 'COALESCE(i.album_position, 2147483647) ASC, i.created_at DESC, i.id DESC',
        ];
        $rawSort = $_GET['sort'] ?? '';
        if (!is_string($rawSort)) {
            throw new HttpError(422, '排序方式无效');
        }
        $sort = $rawSort;
        $albumRow = null;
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
            if ($album !== '' && preg_match('/^[a-f0-9]{20}$/D', $album)) {
                $candidateAlbum = $this->findAlbum($album);
                if (hash_equals((string) $candidateAlbum['user_id'], (string) $user['id'])) {
                    $albumRow = $candidateAlbum;
                }
            }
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
        if ($sort === '') {
            $albumDefault = is_array($albumRow) ? (string) ($albumRow['default_sort'] ?? 'recent') : 'recent';
            $sort = isset($orders[$albumDefault]) ? $albumDefault : 'recent';
        } elseif (!isset($orders[$sort])) {
            throw new HttpError(422, '排序方式无效');
        }
        if ($favorite !== '') {
            $clauses[] = 'i.is_favorite = ?';
            $parameters[] = (int) $favorite;
        }
        if ($ratingMin !== null || $cullFlag !== '') {
            $isOwnerListing = $userId !== null && (
                $scope === 'mine'
                || ($profileId !== null && $profileId === $userId)
                || ($albumRow !== null && hash_equals((string) ($albumRow['user_id'] ?? ''), (string) $userId))
            );
            if (!$isOwnerListing) {
                throw new HttpError(422, '选片筛选仅适用于本人图库或本人相册');
            }
            $clauses[] = 'i.user_id = ?';
            $parameters[] = $userId;
            if ($ratingMin !== null) {
                $clauses[] = 'i.rating >= ?';
                $parameters[] = $ratingMin;
            }
            if ($cullFlag !== '') {
                $clauses[] = 'i.cull_flag = ?';
                $parameters[] = $cullFlag;
            }
        }
        if ($album !== '') {
            if (!preg_match('/^[a-f0-9]{20}$/D', $album)) {
                throw new HttpError(404, '未找到该相册');
            }
            $clauses[] = 'i.album_id = ?';
            $parameters[] = $album;
        }
        if ($q !== '') {
            if (SearchIndex::canUseFts($q) && SearchIndex::available($this->app->db)) {
                $clauses[] = 'i.id IN (SELECT image_id FROM images_fts WHERE images_fts MATCH ?)';
                $parameters[] = SearchIndex::phrase($q);
            } else {
                $escaped = strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
                $like = '%' . $escaped . '%';
                $tagClause = ($this->app->features['tags'] ?? false)
                    ? " OR EXISTS (SELECT 1 FROM image_tags it JOIN tags t ON t.id = it.tag_id WHERE it.image_id = i.id AND t.name LIKE ? ESCAPE '\\')"
                    : '';
                $clauses[] = "(i.title LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\' OR i.filename LIKE ? ESCAPE '\\' OR i.ai_caption LIKE ? ESCAPE '\\' OR i.ocr_text LIKE ? ESCAPE '\\'{$tagClause})";
                array_push($parameters, $like, $like, $like, $like, $like);
                if ($tagClause !== '') {
                    $parameters[] = $like;
                }
            }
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
        $allowedActions = ['delete', 'move', 'visibility', 'add_tags', 'remove_tags', 'replace_tags', 'category', 'sensitive', 'rating', 'cull_flag', 'license', 'rename', 'ai_analyze', 'strip_exif'];
        if (!is_string($action) || !in_array($action, $allowedActions, true)) {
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
        $metadata = new ContentMetadata($this->app);
        $bulkTags = [];
        if (in_array($action, ['add_tags', 'remove_tags', 'replace_tags'], true)) {
            $this->app->requireFeature('tags');
            $rawTags = $input['tags'] ?? null;
            if (!is_array($rawTags) || !array_is_list($rawTags) || count($rawTags) > 20) {
                throw new HttpError(422, '标签需要为数组，每张图片最多 20 个标签');
            }
            if ($action !== 'replace_tags' && $rawTags === []) {
                throw new HttpError(422, '请至少填写一个标签');
            }
            $deduped = [];
            foreach ($rawTags as $rawTag) {
                $tag = ContentMetadata::name($rawTag, 50, '标签');
                $deduped[$tag['name_key']] ??= $tag;
            }
            $bulkTags = array_values($deduped);
        }
        $bulkCategoryId = null;
        if ($action === 'category') {
            $this->app->requireFeature('categories');
            if (!array_key_exists('category_id', $input)) {
                throw new HttpError(422, '请选择目标分类，或传入 null 清空分类');
            }
            $bulkCategoryId = $metadata->validateInput(['category_id' => $input['category_id']])['category_id'] ?? null;
        }
        $bulkSensitive = null;
        if ($action === 'sensitive') {
            if (!array_key_exists('sensitive', $input)) {
                throw new HttpError(422, '请指定敏感内容标记状态');
            }
            $bulkSensitive = MediaDetails::boolean($input['sensitive'], '敏感内容');
        }
        $bulkRating = null;
        if ($action === 'rating') {
            if (!array_key_exists('rating', $input)) {
                throw new HttpError(422, '请提供评分（0–5 的整数）');
            }
            $bulkRating = MediaDetails::validateRating($input['rating']);
        }
        $bulkCullFlag = null;
        if ($action === 'cull_flag') {
            if (!array_key_exists('cull_flag', $input)) {
                throw new HttpError(422, '请提供选片标记（none、pick 或 reject）');
            }
            $bulkCullFlag = MediaDetails::validateCullFlag($input['cull_flag']);
        }
        $bulkLicense = null;
        if ($action === 'license') {
            if (!array_key_exists('license', $input)) {
                throw new HttpError(422, '请提供版权许可选项');
            }
            $bulkLicense = MediaDetails::validateLicense($input['license']);
        }
        $renamePattern = null;
        $renameStart = 1;
        if ($action === 'rename') {
            $rawPattern = $input['pattern'] ?? null;
            if (!is_string($rawPattern) || !mb_check_encoding($rawPattern, 'UTF-8') || preg_match('/\p{Cc}/u', $rawPattern)) {
                throw new HttpError(422, '重命名模板无效');
            }
            $renamePattern = trim($rawPattern);
            $patLen = mb_strlen($renamePattern, 'UTF-8');
            if ($patLen < 1 || $patLen > 120) {
                throw new HttpError(422, '重命名模板长度需为 1–120 个字符');
            }
            if (array_key_exists('start_index', $input)) {
                $rawStart = $input['start_index'];
                if (!is_int($rawStart) || $rawStart < 0 || $rawStart > 99999) {
                    throw new HttpError(422, '起始序号需为 0–99999 的整数');
                }
                $renameStart = $rawStart;
            }
        }
        $aiTasksJson = null;
        if ($action === 'ai_analyze') {
            $this->app->requireFeature('ai_tagging');
            if (!AiVision::available($this->app->db)) {
                throw new HttpError(503, 'AI 任务队列尚未初始化');
            }
            $aiCfg = (new AiVision($this->app))->config();
            $aiTasksJson = json_encode(array_values($aiCfg['tasks']), JSON_THROW_ON_ERROR);
        }
        if ($action === 'strip_exif') {
            $this->bulkStripExif($ids, $user);
        }
        $placeholders = implode(', ', array_fill(0, count($ids), '?'));
        $items = [];
        $rows = [];
        $this->app->db->beginTransaction();
        $queued = 0;
        $skippedAi = 0;
        $trashed = false;
        $renamePreview = [];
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
            $now = $this->app->now();
            if ($action === 'delete') {
                $permanent = ($input['permanent'] ?? false) === true;
                $useTrash = !$permanent && ($this->app->features['trash'] ?? false);
                if ($useTrash) {
                    $trashed = true;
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
            } elseif (in_array($action, ['move', 'visibility'], true)) {
                $statement = $this->app->db->prepare($action === 'move'
                    ? 'UPDATE images SET album_id = ?, visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?'
                    : 'UPDATE images SET visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?');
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
            } elseif (in_array($action, ['add_tags', 'remove_tags', 'replace_tags'], true)) {
                if ($action === 'remove_tags') {
                    $keys = array_column($bulkTags, 'name_key');
                    $kMarks = implode(', ', array_fill(0, count($keys), '?'));
                    $findStmt = $this->app->db->prepare("SELECT id FROM tags WHERE name_key IN ($kMarks)");
                    $findStmt->execute($keys);
                    $tagIds = $findStmt->fetchAll(PDO::FETCH_COLUMN);
                    $findStmt->closeCursor();
                    if ($tagIds !== []) {
                        $tMarks = implode(', ', array_fill(0, count($tagIds), '?'));
                        $this->app->db->prepare("DELETE FROM image_tags WHERE image_id IN ($placeholders) AND tag_id IN ($tMarks)")
                            ->execute([...$ids, ...$tagIds]);
                    }
                } else {
                    $createTag = $this->app->db->prepare('INSERT INTO tags (id, name, name_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING');
                    $findTag = $this->app->db->prepare('SELECT id FROM tags WHERE name_key = ?');
                    $tagIds = [];
                    foreach ($bulkTags as $tag) {
                        $createTag->execute([$this->app->id(), $tag['name'], $tag['name_key'], $now]);
                        $findTag->execute([$tag['name_key']]);
                        $tagIds[] = (string) $findTag->fetchColumn();
                    }
                    if ($action === 'replace_tags') {
                        $this->app->db->prepare("DELETE FROM image_tags WHERE image_id IN ($placeholders)")->execute($ids);
                    }
                    $attach = $this->app->db->prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES (?, ?)');
                    $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM image_tags WHERE image_id = ?');
                    foreach ($ids as $id) {
                        foreach ($tagIds as $tagId) {
                            $attach->execute([$id, $tagId]);
                        }
                        if ($action === 'add_tags') {
                            $countStmt->execute([$id]);
                            if ((int) $countStmt->fetchColumn() > 20) {
                                throw new HttpError(422, '部分图片添加标签后超过 20 个上限，已取消本次操作');
                            }
                        }
                    }
                }
                $this->app->db->prepare("UPDATE images SET updated_at = ? WHERE id IN ($placeholders) AND user_id = ?")
                    ->execute([$now, ...$ids, $user['id']]);
                SearchIndex::syncMany($this->app->db, $ids);
                AuditLog::record($this->app, 'image.bulk_tags', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'mode' => $action,
                    'tags' => array_column($bulkTags, 'name'),
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'category') {
                $this->app->db->prepare("UPDATE images SET category_id = ?, updated_at = ? WHERE id IN ($placeholders) AND user_id = ? AND deleted_at IS NULL")
                    ->execute([$bulkCategoryId, $now, ...$ids, $user['id']]);
                AuditLog::record($this->app, 'image.bulk_category', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'category_id' => $bulkCategoryId,
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'sensitive') {
                $this->app->db->prepare("UPDATE images SET sensitive = ?, updated_at = ? WHERE id IN ($placeholders) AND user_id = ? AND deleted_at IS NULL")
                    ->execute([(int) $bulkSensitive, $now, ...$ids, $user['id']]);
                AuditLog::record($this->app, 'image.bulk_sensitive', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'sensitive' => $bulkSensitive,
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'rating') {
                $this->app->db->prepare("UPDATE images SET rating = ?, updated_at = ? WHERE id IN ($placeholders) AND user_id = ? AND deleted_at IS NULL")
                    ->execute([$bulkRating, $now, ...$ids, $user['id']]);
                AuditLog::record($this->app, 'image.bulk_rating', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'rating' => $bulkRating,
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'cull_flag') {
                $this->app->db->prepare("UPDATE images SET cull_flag = ?, updated_at = ? WHERE id IN ($placeholders) AND user_id = ? AND deleted_at IS NULL")
                    ->execute([$bulkCullFlag, $now, ...$ids, $user['id']]);
                AuditLog::record($this->app, 'image.bulk_cull_flag', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'cull_flag' => $bulkCullFlag,
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'license') {
                $this->app->db->prepare("UPDATE images SET license = ?, updated_at = ? WHERE id IN ($placeholders) AND user_id = ? AND deleted_at IS NULL")
                    ->execute([$bulkLicense, $now, ...$ids, $user['id']]);
                AuditLog::record($this->app, 'image.bulk_license', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'license' => $bulkLicense,
                ]);
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
                $freshStmt->closeCursor();
            } elseif ($action === 'rename') {
                $updateTitle = $this->app->db->prepare('UPDATE images SET title = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL');
                foreach ($ids as $offset => $id) {
                    $row = $rows[$id];
                    $seq = $renameStart + $offset;
                    $rendered = $this->renderRenamePattern((string) $renamePattern, $seq, $row);
                    $updateTitle->execute([$rendered, $now, $id, $user['id']]);
                    $renamePreview[] = [
                        'id' => $id,
                        'old_title' => (string) ($row['title'] ?? ''),
                        'new_title' => $rendered,
                    ];
                }
                SearchIndex::syncMany($this->app->db, $ids);
                AuditLog::record($this->app, 'image.bulk_rename', 'image', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'count' => count($ids),
                    'pattern' => $renamePattern,
                    'start_index' => $renameStart,
                ]);
                $freshById = [];
                $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($placeholders)");
                $freshStmt->execute($ids);
                foreach ($freshStmt->fetchAll(PDO::FETCH_ASSOC) as $freshRow) {
                    $freshById[(string) $freshRow['id']] = $freshRow;
                }
                $freshStmt->closeCursor();
                foreach ($ids as $id) {
                    if (isset($freshById[$id])) {
                        $items[] = $freshById[$id];
                    }
                }
            } elseif ($action === 'ai_analyze') {
                $checkActive = $this->app->db->prepare("SELECT 1 FROM ai_jobs WHERE image_id = ? AND state IN ('pending', 'processing') LIMIT 1");
                $insertJob = $this->app->db->prepare(
                    'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) '
                    . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
                );
                foreach ($ids as $id) {
                    $row = $rows[$id];
                    if (!str_starts_with((string) ($row['mime'] ?? ''), 'image/')) {
                        ++$skippedAi;
                        continue;
                    }
                    $checkActive->execute([$id]);
                    $active = (bool) $checkActive->fetchColumn();
                    $checkActive->closeCursor();
                    if ($active) {
                        ++$skippedAi;
                        continue;
                    }
                    $insertJob->execute([$this->app->id(), $id, $user['id'], $aiTasksJson, $now, $now]);
                    ++$queued;
                }
                AuditLog::record($this->app, 'image.bulk_ai_analyze', 'ai_jobs', count($ids) === 1 ? $ids[0] : '', [
                    'ids' => $ids,
                    'queued' => $queued,
                    'skipped' => $skippedAi,
                ]);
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
        if ($items !== []) {
            ContentMetadata::prime($this->app, $items);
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
        if ($action === 'ai_analyze') {
            $response['queued'] = $queued;
            $response['skipped'] = $skippedAi;
        }
        if ($action === 'rename') {
            $response['updated_count'] = count($renamePreview);
            $response['preview'] = $renamePreview;
        }
        $this->app->json($response);
    }

    private function renderRenamePattern(string $pattern, int $seq, array $row): string
    {
        $rawDate = (string) (($row['exif_mode'] ?? 'preserve') === 'preserve' && !empty($row['captured_at'])
            ? $row['captured_at']
            : ($row['created_at'] ?? ''));
        $date = preg_match('/^(\d{4}-\d{2}-\d{2})/', $rawDate, $dm) === 1 ? $dm[1] : '';
        $origTitle = (string) ($row['title'] ?? '');
        $camera = '';
        if (($row['exif_mode'] ?? 'preserve') === 'preserve' && is_string($row['exif_json'] ?? null)) {
            try {
                $exif = json_decode($row['exif_json'], true, 8, JSON_THROW_ON_ERROR);
                if (is_array($exif) && is_string($exif['model'] ?? null)) {
                    $camera = trim($exif['model']);
                }
            } catch (\JsonException) {
            }
        }
        $rendered = preg_replace_callback('/\{n(?::0([1-6]))?\}/', static function (array $m) use ($seq): string {
            if (!isset($m[1]) || $m[1] === '') {
                return (string) $seq;
            }
            return str_pad((string) $seq, (int) $m[1], '0', STR_PAD_LEFT);
        }, $pattern) ?? $pattern;
        $rendered = strtr($rendered, [
            '{date}' => $date,
            '{title}' => $origTitle,
            '{camera}' => $camera,
        ]);
        $rendered = preg_replace('/\p{Cc}/u', '', $rendered) ?? $rendered;
        $rendered = trim(preg_replace('/\s+/u', ' ', $rendered) ?? '');
        if ($rendered === '') {
            $rendered = trim($origTitle) !== '' ? trim($origTitle) : (string) ($row['filename'] ?? $row['id']);
        }
        return mb_substr($rendered, 0, 140, 'UTF-8');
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
        if (array_key_exists('rating', $input)) {
            $updates['rating'] = MediaDetails::validateRating($input['rating']);
        }
        if (array_key_exists('cull_flag', $input)) {
            $updates['cull_flag'] = MediaDetails::validateCullFlag($input['cull_flag']);
        }
        if (array_key_exists('license', $input)) {
            $updates['license'] = MediaDetails::validateLicense($input['license']);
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

    private function videoPoster(array $row): never
    {
        $this->app->requireFeature('video_uploads');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $isOwner = $row['user_id'] !== null && hash_equals((string) $row['user_id'], (string) $user['id']);
        $isAdmin = Roles::current($this->app) === 'admin';
        if ((!$isOwner && !$isAdmin) || ($row['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到可编辑的视频');
        }
        $mime = (string) ($row['mime'] ?? '');
        if (!str_starts_with($mime, 'video/')) {
            throw new HttpError(422, '仅支持为视频设置自定义封面帧');
        }
        $input = $this->app->input();
        $posterAtRaw = $input['poster_at'] ?? null;
        if (is_bool($posterAtRaw) || !(is_int($posterAtRaw) || is_float($posterAtRaw))) {
            throw new HttpError(422, '封面时间点必须为非负有限数字（秒）');
        }
        $posterAt = (float) $posterAtRaw;
        if (!is_finite($posterAt) || $posterAt < 0.0) {
            throw new HttpError(422, '封面时间点必须为非负有限数字（秒）');
        }

        $storage = new StorageManager($this->app);
        $asset = null;
        $frame = null;
        $tmpThumb = null;
        $tmpMedium = null;
        $uploadedKeys = [];
        $profileId = (string) ($row['storage_profile'] ?? 'local');
        $fingerprint = (string) ($row['storage_fingerprint'] ?? '');
        $newThumb = '';
        $newMedium = '';
        $derivativeExt = '';
        $duration = 0.0;

        try {
            $asset = $storage->materialize($row, 'original');
            $video = (new VideoService($this->app))->extractFrameAt($asset['path'], $mime, $posterAt);
            $frame = $video['image'];
            $duration = (float) $video['duration'];
            (new MediaPolicy($this->app))->applyWatermark($frame);

            $useWebp = UploadService::supportsWebp();
            $derivativeExt = $useWebp ? 'webp' : 'png';
            $derivativeMime = $useWebp ? 'image/webp' : 'image/png';
            $derivId = $this->app->id();
            $dateDir = gmdate('Y/m/d');
            $newThumb = $dateDir . '/' . $derivId . '.th.' . $derivativeExt;
            $newMedium = $dateDir . '/' . $derivId . '.md.' . $derivativeExt;

            $incoming = $this->app->config['var_dir'] . '/incoming';
            if (is_link($incoming) || (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming))) {
                throw new \RuntimeException('Unable to create incoming working directory.');
            }
            $tmpThumb = tempnam($incoming, 'poster-th-');
            $tmpMedium = tempnam($incoming, 'poster-md-');
            if ($tmpThumb === false || $tmpMedium === false) {
                throw new \RuntimeException('Unable to allocate temporary poster files.');
            }
            @chmod($tmpThumb, 0600);
            @chmod($tmpMedium, 0600);

            $frameWidth = imagesx($frame);
            $frameHeight = imagesy($frame);
            UploadService::writeDerivative($frame, $frameWidth, $frameHeight, 320, $tmpThumb, 82, $useWebp);
            UploadService::writeDerivative($frame, $frameWidth, $frameHeight, 1280, $tmpMedium, 85, $useWebp);

            $storage->putObjectFile($row, $newThumb, $tmpThumb, $derivativeMime);
            $uploadedKeys[] = $newThumb;
            $storage->putObjectFile($row, $newMedium, $tmpMedium, $derivativeMime);
            $uploadedKeys[] = $newMedium;
        } catch (\Throwable $error) {
            if ($uploadedKeys !== []) {
                try {
                    foreach ($uploadedKeys as $key) {
                        $storage->enqueueKeyIfUnreferenced('', $profileId, $fingerprint, $key);
                    }
                } catch (\Throwable) {
                    error_log('Gallery: failed to enqueue aborted video poster derivative cleanup.');
                }
                $this->cleanupAfterDelete(4);
            }
            throw $error;
        } finally {
            if ($frame instanceof \GdImage) {
                imagedestroy($frame);
            }
            if (is_string($tmpThumb) && is_file($tmpThumb)) {
                @unlink($tmpThumb);
            }
            if (is_string($tmpMedium) && is_file($tmpMedium)) {
                @unlink($tmpMedium);
            }
            if ($asset !== null && $asset['temporary']) {
                @unlink($asset['path']);
            }
        }

        $now = $this->app->now();
        $txOpen = false;
        $queued = 0;
        try {
            $this->app->db->exec('BEGIN IMMEDIATE');
            $txOpen = true;
            $currentStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
            $currentStmt->execute([$row['id']]);
            $current = $currentStmt->fetch();
            $currentStmt->closeCursor();
            $stillOwner = $current && $current['user_id'] !== null && hash_equals((string) $current['user_id'], (string) $user['id']);
            if (!$current || ($current['deleted_at'] ?? null) !== null || (!$stillOwner && !$isAdmin)
                || !str_starts_with((string) ($current['mime'] ?? ''), 'video/')) {
                throw new HttpError(404, '未找到可编辑的视频');
            }
            $oldThumb = (string) $current['thumb_path'];
            $oldMedium = (string) $current['medium_path'];
            $updateStmt = $this->app->db->prepare('UPDATE images SET thumb_path = ?, medium_path = ?, updated_at = ? WHERE id = ?');
            $updateStmt->execute([$newThumb, $newMedium, $now, $row['id']]);
            AuditLog::record($this->app, 'image.video_poster', 'image', $row['id'], [
                'poster_at' => round($posterAt, 3),
                'duration' => round($duration, 3),
                'format' => $derivativeExt,
                'old_thumb_path' => $oldThumb,
                'new_thumb_path' => $newThumb,
            ]);
            if ($oldThumb !== '' && $oldThumb !== $newThumb && $storage->enqueueKeyIfUnreferenced($row['id'], $profileId, $fingerprint, $oldThumb)) {
                ++$queued;
            }
            if ($oldMedium !== '' && $oldMedium !== $newMedium && $storage->enqueueKeyIfUnreferenced($row['id'], $profileId, $fingerprint, $oldMedium)) {
                ++$queued;
            }
            $this->app->db->exec('COMMIT');
            $txOpen = false;
        } catch (\Throwable $error) {
            if ($txOpen) {
                try {
                    $this->app->db->exec('ROLLBACK');
                } catch (\Throwable) {
                }
            }
            try {
                foreach ($uploadedKeys as $key) {
                    $storage->enqueueKeyIfUnreferenced('', $profileId, $fingerprint, $key);
                }
            } catch (\Throwable) {
                error_log('Gallery: failed to enqueue rolled-back video poster derivative cleanup.');
            }
            $this->cleanupAfterDelete(4);
            throw $error;
        }

        if ($queued > 0) {
            $this->cleanupAfterDelete(max(4, $queued + 1));
        }

        $view = $this->app->imageView($this->find($row['id']));
        $versionTag = substr(hash('sha256', $newThumb . ':' . $newMedium), 0, 10);
        $sepThumb = str_contains($view['thumb_url'], '?') ? '&' : '?';
        $sepMed = str_contains($view['medium_url'], '?') ? '&' : '?';
        $view['thumb_url'] .= $sepThumb . 'v=' . $versionTag;
        $view['medium_url'] .= $sepMed . 'v=' . $versionTag;
        $this->app->json([
            'ok' => true,
            'poster_at' => round($posterAt, 3),
            'image' => $view,
        ]);
    }

    private function stripExif(array $row): never
    {
        $this->app->requireFeature('uploads');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        $isOwner = $row['user_id'] !== null && hash_equals((string) $row['user_id'], (string) $user['id']);
        $isAdmin = Roles::current($this->app) === 'admin';
        if ((!$isOwner && !$isAdmin) || ($row['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到可处理的文件');
        }
        $mime = (string) ($row['mime'] ?? '');
        if (str_starts_with($mime, 'video/')) {
            throw new HttpError(422, '仅支持清除静态图片的 EXIF / GPS 元数据');
        }

        $storage = new StorageManager($this->app);
        $prepared = $this->prepareStrippedOriginal($row, $storage);
        $now = $this->app->now();
        $oldRef = null;
        $txOpen = false;
        try {
            $this->app->db->exec('BEGIN IMMEDIATE');
            $txOpen = true;
            $currentStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
            $currentStmt->execute([$row['id']]);
            $current = $currentStmt->fetch();
            $currentStmt->closeCursor();
            $stillOwner = $current && $current['user_id'] !== null && hash_equals((string) $current['user_id'], (string) $user['id']);
            if (!$current || ($current['deleted_at'] ?? null) !== null || (!$stillOwner && !$isAdmin)
                || str_starts_with((string) ($current['mime'] ?? ''), 'video/')) {
                throw new HttpError(404, '未找到可处理的文件');
            }
            $oldRef = [
                'id' => (string) $current['id'],
                'profile' => (string) ($current['storage_profile'] ?? 'local'),
                'fingerprint' => (string) ($current['storage_fingerprint'] ?? ''),
                'key' => (string) ($current['original_path'] ?? ''),
            ];
            $hadLocation = $current['gps_lat'] !== null && $current['gps_lng'] !== null;
            $update = $this->app->db->prepare(
                "UPDATE images SET original_path = ?, size = ?, sha256 = ?, source_sha256 = ?, "
                . "exif_mode = 'remove', exif_json = '{}', gps_lat = NULL, gps_lng = NULL, captured_at = NULL, updated_at = ? "
                . 'WHERE id = ?'
            );
            $update->execute([
                $prepared['key'],
                $prepared['size'],
                $prepared['sha256'],
                $prepared['sha256'],
                $now,
                $row['id'],
            ]);
            SearchIndex::syncImage($this->app->db, (string) $row['id']);
            AuditLog::record($this->app, 'image.strip_exif', 'image', (string) $row['id'], [
                'old_sha256' => (string) ($current['sha256'] ?? ''),
                'new_sha256' => $prepared['sha256'],
                'old_size' => (int) ($current['size'] ?? 0),
                'new_size' => $prepared['size'],
                'had_location' => $hadLocation,
                'method' => $prepared['method'],
            ]);
            $this->app->db->exec('COMMIT');
            $txOpen = false;
        } catch (\Throwable $error) {
            if ($txOpen) {
                try {
                    $this->app->db->exec('ROLLBACK');
                } catch (\Throwable) {
                }
            }
            try {
                $storage->enqueueKeyIfUnreferenced('', $prepared['profile'], $prepared['fingerprint'], $prepared['key']);
                $this->cleanupAfterDelete(2);
            } catch (\Throwable) {
                error_log('Gallery: failed to enqueue rolled-back stripped original cleanup.');
            }
            throw $error;
        }

        if ($oldRef !== null && $oldRef['key'] !== '' && $oldRef['key'] !== $prepared['key']) {
            try {
                if ($storage->enqueueKeyIfUnreferenced($oldRef['id'], $oldRef['profile'], $oldRef['fingerprint'], $oldRef['key'])) {
                    $this->cleanupAfterDelete(4);
                }
            } catch (\Throwable) {
                error_log('Gallery: deferred stripped old original cleanup failed to enqueue.');
            }
        }

        $this->app->json([
            'ok' => true,
            'method' => $prepared['method'],
            'old_size' => $prepared['old_size'],
            'new_size' => $prepared['size'],
            'image' => $this->app->imageView($this->find((string) $row['id'])),
        ]);
    }

    /** @param array<int, string> $ids */
    private function bulkStripExif(array $ids, array $user): never
    {
        $placeholders = implode(', ', array_fill(0, count($ids), '?'));
        $query = $this->app->db->prepare('SELECT * FROM images WHERE id IN (' . $placeholders . ') AND user_id = ? AND deleted_at IS NULL');
        $query->execute([...$ids, $user['id']]);
        $rows = [];
        foreach ($query->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $rows[(string) $row['id']] = $row;
        }
        $query->closeCursor();
        if (count($rows) !== count($ids)) {
            throw new HttpError(404, '所选图片中存在无权操作或已删除的图片');
        }

        $storage = new StorageManager($this->app);
        $preparedById = [];
        $skipped = 0;
        try {
            foreach ($ids as $id) {
                $row = $rows[$id];
                if (str_starts_with((string) ($row['mime'] ?? ''), 'video/')) {
                    ++$skipped;
                    continue;
                }
                $preparedById[$id] = $this->prepareStrippedOriginal($row, $storage);
            }
        } catch (\Throwable $error) {
            foreach ($preparedById as $prep) {
                try {
                    $storage->enqueueKeyIfUnreferenced('', $prep['profile'], $prep['fingerprint'], $prep['key']);
                } catch (\Throwable) {
                }
            }
            if ($preparedById !== []) {
                $this->cleanupAfterDelete(min(300, max(4, count($preparedById) + 2)));
            }
            throw $error;
        }

        $now = $this->app->now();
        $oldRefs = [];
        $strippedIds = array_keys($preparedById);
        $txOpen = false;
        if ($strippedIds !== []) {
            try {
                $this->app->db->exec('BEGIN IMMEDIATE');
                $txOpen = true;
                $checkStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ? AND user_id = ? AND deleted_at IS NULL');
                $updateStmt = $this->app->db->prepare(
                    "UPDATE images SET original_path = ?, size = ?, sha256 = ?, source_sha256 = ?, "
                    . "exif_mode = 'remove', exif_json = '{}', gps_lat = NULL, gps_lng = NULL, captured_at = NULL, updated_at = ? "
                    . 'WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
                );
                foreach ($preparedById as $id => $prep) {
                    $checkStmt->execute([$id, $user['id']]);
                    $current = $checkStmt->fetch(PDO::FETCH_ASSOC);
                    $checkStmt->closeCursor();
                    if (!$current || str_starts_with((string) ($current['mime'] ?? ''), 'video/')) {
                        throw new HttpError(404, '所选图片中存在已变更或已删除的图片');
                    }
                    $oldRefs[] = [
                        'id' => $id,
                        'profile' => (string) ($current['storage_profile'] ?? 'local'),
                        'fingerprint' => (string) ($current['storage_fingerprint'] ?? ''),
                        'key' => (string) ($current['original_path'] ?? ''),
                        'new_key' => $prep['key'],
                    ];
                    $hadLocation = $current['gps_lat'] !== null && $current['gps_lng'] !== null;
                    $updateStmt->execute([$prep['key'], $prep['size'], $prep['sha256'], $prep['sha256'], $now, $id, $user['id']]);
                    AuditLog::record($this->app, 'image.strip_exif', 'image', $id, [
                        'old_sha256' => (string) ($current['sha256'] ?? ''),
                        'new_sha256' => $prep['sha256'],
                        'old_size' => (int) ($current['size'] ?? 0),
                        'new_size' => $prep['size'],
                        'had_location' => $hadLocation,
                        'method' => $prep['method'],
                        'bulk' => true,
                    ]);
                }
                SearchIndex::syncMany($this->app->db, $strippedIds);
                $this->app->db->exec('COMMIT');
                $txOpen = false;
            } catch (\Throwable $error) {
                if ($txOpen) {
                    try {
                        $this->app->db->exec('ROLLBACK');
                    } catch (\Throwable) {
                    }
                }
                foreach ($preparedById as $prep) {
                    try {
                        $storage->enqueueKeyIfUnreferenced('', $prep['profile'], $prep['fingerprint'], $prep['key']);
                    } catch (\Throwable) {
                    }
                }
                $this->cleanupAfterDelete(min(300, max(4, count($preparedById) + 2)));
                throw $error;
            }

            $queued = 0;
            try {
                foreach ($oldRefs as $ref) {
                    if ($ref['key'] !== '' && $ref['key'] !== $ref['new_key']
                        && $storage->enqueueKeyIfUnreferenced($ref['id'], $ref['profile'], $ref['fingerprint'], $ref['key'])) {
                        ++$queued;
                    }
                }
            } catch (\Throwable) {
                error_log('Gallery: deferred bulk strip old original cleanup failed to enqueue.');
            }
            if ($queued > 0) {
                $this->cleanupAfterDelete(min(300, max(4, $queued + 2)));
            }
        }

        $items = [];
        if ($strippedIds !== []) {
            $sMarks = implode(', ', array_fill(0, count($strippedIds), '?'));
            $freshStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($sMarks)");
            $freshStmt->execute($strippedIds);
            $items = $freshStmt->fetchAll(PDO::FETCH_ASSOC);
            $freshStmt->closeCursor();
            ContentMetadata::prime($this->app, $items);
        }
        $this->app->json([
            'ok' => true,
            'count' => count($ids),
            'stripped' => count($strippedIds),
            'skipped' => $skipped,
            'ids' => $ids,
            'items' => array_map(fn (array $r): array => $this->app->imageView($r), $items),
        ]);
    }

    /**
     * Strip EXIF/GPS/IPTC/XMP/COM metadata to a brand-new storage key without mutating the old object.
     *
     * @return array{key:string,size:int,sha256:string,old_size:int,profile:string,fingerprint:string,method:string}
     */
    private function prepareStrippedOriginal(array $row, StorageManager $storage): array
    {
        $mime = (string) ($row['mime'] ?? '');
        $extMap = [
            'image/jpeg' => 'jpg',
            'image/png' => 'png',
            'image/gif' => 'gif',
            'image/webp' => 'webp',
            'image/bmp' => 'bmp',
            'image/avif' => 'avif',
        ];
        if (!isset($extMap[$mime])) {
            throw new HttpError(422, '当前图片格式暂不支持清除元数据');
        }
        $extension = $extMap[$mime];
        $profileId = (string) ($row['storage_profile'] ?? 'local');
        $fingerprint = (string) ($row['storage_fingerprint'] ?? '');
        $asset = null;
        $tmpClean = null;
        $tmpGd = null;
        $gdImage = null;
        $uploadedKey = null;

        try {
            $asset = $storage->materialize($row, 'original');
            $oldSize = (int) (filesize($asset['path']) ?: 0);
            $incoming = $this->app->config['var_dir'] . '/incoming';
            if (is_link($incoming) || (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming))) {
                throw new \RuntimeException('Unable to create incoming working directory.');
            }
            $tmpClean = tempnam($incoming, 'strip-exif-');
            if ($tmpClean === false) {
                throw new \RuntimeException('Unable to allocate temporary metadata stripping file.');
            }
            @chmod($tmpClean, 0600);

            $method = 'lossless';
            $stripped = false;
            if (in_array($mime, ['image/jpeg', 'image/png', 'image/webp'], true)) {
                try {
                    ImageMetadata::strip($asset['path'], $tmpClean, $mime);
                    $stripped = true;
                } catch (\UnexpectedValueException) {
                    $stripped = false;
                }
            }
            if (!$stripped) {
                $method = 'gd_reencode';
                $rawBytes = file_get_contents($asset['path']);
                $gdImage = $rawBytes === false ? false : @imagecreatefromstring($rawBytes);
                unset($rawBytes);
                if (!$gdImage instanceof \GdImage) {
                    throw new HttpError(422, '无法解析此图片以安全清除元数据');
                }
                $meta = ImageMetadata::read($asset['path'], $mime);
                $orientation = (int) ($meta['orientation'] ?? 1);
                if ($orientation > 1) {
                    $gdImage = UploadService::orientImage($gdImage, $orientation);
                }
                if ($mime === 'image/jpeg') {
                    $tmpGd = tempnam($incoming, 'strip-gd-');
                    if ($tmpGd === false) {
                        throw new \RuntimeException('Unable to allocate temporary GD file.');
                    }
                    @chmod($tmpGd, 0600);
                    if (!imagejpeg($gdImage, $tmpGd, 92)) {
                        throw new \RuntimeException('Unable to re-encode JPEG.');
                    }
                    ImageMetadata::stripJpegExif($tmpGd, $tmpClean);
                } elseif ($mime === 'image/png') {
                    imagesavealpha($gdImage, true);
                    if (!imagepng($gdImage, $tmpClean, 6)) {
                        throw new \RuntimeException('Unable to re-encode PNG.');
                    }
                } elseif ($mime === 'image/webp') {
                    if (!function_exists('imagewebp') || !imagewebp($gdImage, $tmpClean, 90)) {
                        throw new HttpError(422, '当前环境不支持重编码 WebP 以清除元数据');
                    }
                } elseif ($mime === 'image/gif') {
                    if (!imagegif($gdImage, $tmpClean)) {
                        throw new \RuntimeException('Unable to re-encode GIF.');
                    }
                } elseif ($mime === 'image/bmp') {
                    if (!function_exists('imagebmp') || !imagebmp($gdImage, $tmpClean)) {
                        throw new HttpError(422, '当前环境不支持重编码 BMP 以清除元数据');
                    }
                } elseif ($mime === 'image/avif') {
                    if (!function_exists('imageavif') || !imageavif($gdImage, $tmpClean, 85)) {
                        throw new HttpError(422, '当前环境不支持重编码 AVIF 以清除元数据');
                    }
                }
            }

            clearstatcache(true, $tmpClean);
            $newSize = filesize($tmpClean);
            if ($newSize === false || $newSize < 1 || $newSize > $this->app->config['max_upload_bytes']) {
                throw new HttpError(413, '处理后的图片体积超出限制');
            }
            $newSha256 = hash_file('sha256', $tmpClean);
            if (!is_string($newSha256)) {
                throw new \RuntimeException('Unable to hash stripped image.');
            }
            $newKey = gmdate('Y/m/d') . '/' . $this->app->id() . '.' . $extension;
            $storage->putObjectFile($row, $newKey, $tmpClean, $mime);
            $uploadedKey = $newKey;

            return [
                'key' => $newKey,
                'size' => (int) $newSize,
                'sha256' => $newSha256,
                'old_size' => $oldSize,
                'profile' => $profileId,
                'fingerprint' => $fingerprint,
                'method' => $method,
            ];
        } catch (\Throwable $error) {
            if ($uploadedKey !== null) {
                try {
                    $storage->enqueueKeyIfUnreferenced('', $profileId, $fingerprint, $uploadedKey);
                    $this->cleanupAfterDelete(2);
                } catch (\Throwable) {
                }
            }
            throw $error;
        } finally {
            if ($gdImage instanceof \GdImage) {
                imagedestroy($gdImage);
            }
            if (is_string($tmpGd) && is_file($tmpGd)) {
                @unlink($tmpGd);
            }
            if (is_string($tmpClean) && is_file($tmpClean)) {
                @unlink($tmpClean);
            }
            if ($asset !== null && $asset['temporary'] && is_file($asset['path'])) {
                @unlink($asset['path']);
            }
        }
    }

    private function similar(array $row): never
    {
        if (!$this->app->imageVisible($row)) {
            throw new HttpError(404, '未找到该图片');
        }
        $thresholdRaw = $_GET['threshold'] ?? '10';
        $limitRaw = $_GET['limit'] ?? '12';
        if (!is_string($thresholdRaw) || !preg_match('/^(?:0|[1-9][0-9]*)$/D', $thresholdRaw) || (int) $thresholdRaw > 24) {
            throw new HttpError(422, '相似度阈值需为 0–24 的整数');
        }
        if (!is_string($limitRaw) || !preg_match('/^[1-9][0-9]*$/D', $limitRaw) || (int) $limitRaw > 50) {
            throw new HttpError(422, '返回数量需为 1–50 的整数');
        }
        $threshold = (int) $thresholdRaw;
        $limit = (int) $limitRaw;

        $targetHash = is_string($row['dhash'] ?? null) ? strtolower($row['dhash']) : '';
        if (strlen($targetHash) !== 16 || !ctype_xdigit($targetHash)) {
            $this->app->json([
                'image_id' => $row['id'],
                'threshold' => $threshold,
                'items' => [],
            ]);
        }

        $b0 = (int) ($row['dhash_b0'] ?? hexdec(substr($targetHash, 0, 4)));
        $b1 = (int) ($row['dhash_b1'] ?? hexdec(substr($targetHash, 4, 4)));
        $b2 = (int) ($row['dhash_b2'] ?? hexdec(substr($targetHash, 8, 4)));
        $b3 = (int) ($row['dhash_b3'] ?? hexdec(substr($targetHash, 12, 4)));

        $visibility = new VisibleImages($this->app);
        [$visSql, $visParams] = $visibility->predicate('i', false);

        $stmt = $this->app->db->prepare(
            'SELECT i.* FROM images i WHERE (' . $visSql . ')'
            . ' AND i.id <> ? AND i.dhash IS NOT NULL'
            . ' AND (i.dhash_b0 = ? OR i.dhash_b1 = ? OR i.dhash_b2 = ? OR i.dhash_b3 = ?)'
            . ' LIMIT 500'
        );
        $stmt->execute([...$visParams, $row['id'], $b0, $b1, $b2, $b3]);
        $candidates = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $matches = [];
        foreach ($candidates as $cand) {
            $dist = VisualIndex::hammingDistance($targetHash, (string) ($cand['dhash'] ?? ''));
            if ($dist === null || $dist > $threshold) {
                continue;
            }
            if (!$this->app->imageVisible($cand, false)) {
                continue;
            }
            $matches[] = ['row' => $cand, 'distance' => $dist];
        }
        usort($matches, static function (array $a, array $b): int {
            if ($a['distance'] !== $b['distance']) {
                return $a['distance'] <=> $b['distance'];
            }
            $cmp = strcmp((string) $b['row']['created_at'], (string) $a['row']['created_at']);
            return $cmp !== 0 ? $cmp : strcmp((string) $b['row']['id'], (string) $a['row']['id']);
        });
        $matches = array_slice($matches, 0, $limit);
        ContentMetadata::prime($this->app, array_column($matches, 'row'));

        $items = [];
        foreach ($matches as $m) {
            $dist = $m['distance'];
            $items[] = $this->app->imageView($m['row']) + [
                'distance' => $dist,
                'similarity' => round((64 - $dist) / 64 * 100, 1),
            ];
        }
        $this->app->json([
            'image_id' => $row['id'],
            'threshold' => $threshold,
            'items' => $items,
        ]);
    }

    private function favorite(array $row): never
    {
        $this->app->requireFeature('accounts');
        $this->app->authorizeMutation();
        $user = $this->app->requireUser();
        if (($row['deleted_at'] ?? null) !== null || $row['user_id'] === null || !hash_equals((string) $row['user_id'], (string) $user['id'])) {
            throw new HttpError(404, '未找到可收藏的图片');
        }
        $raw = file_get_contents('php://input', false, null, 0, 1024);
        $input = ($raw === false || trim($raw) === '') && $_POST === [] ? [] : $this->app->input();
        if (array_diff(array_keys($input), ['favorite']) !== []) {
            throw new HttpError(422, '收藏参数无效');
        }
        if (array_key_exists('favorite', $input)) {
            if (!is_bool($input['favorite'])) {
                throw new HttpError(422, 'favorite 需为布尔值');
            }
            $next = $input['favorite'] ? 1 : 0;
        } else {
            $next = ((int) ($row['is_favorite'] ?? 0)) === 1 ? 0 : 1;
        }
        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'UPDATE images SET is_favorite = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL'
            );
            $stmt->execute([$next, $now, $row['id'], $user['id']]);
            if ($stmt->rowCount() !== 1) {
                throw new HttpError(404, '未找到可收藏的图片');
            }
            AuditLog::record($this->app, 'image.favorite', 'image', $row['id'], [
                'favorite' => $next === 1,
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json([
            'ok' => true,
            'favorite' => $next === 1,
            'image' => $this->app->imageView($this->find($row['id'])),
        ]);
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
        // Keep private, no-store on non-public media to prevent shared caching and preserve existing security invariants.
        $cacheControl = $public ? 'public, max-age=0, must-revalidate' : 'private, no-store';
        $sha = is_string($row['sha256'] ?? null) && preg_match('/^[a-f0-9]{64}$/D', $row['sha256'])
            ? $row['sha256']
            : hash('sha256', (string) ($row['id'] ?? '') . ':' . (string) ($row['updated_at'] ?? ''));
        $etag = $variant === 'original'
            ? 'W/"' . $sha . '-' . $variant . '"'
            : 'W/"' . $sha . '-' . substr(hash('sha256', (string) ($row[$variant . '_path'] ?? '')), 0, 12) . '-' . $variant . '"';
        if (!array_key_exists('HTTP_RANGE', $_SERVER) && isset($_SERVER['HTTP_IF_NONE_MATCH'])
            && self::etagMatches((string) $_SERVER['HTTP_IF_NONE_MATCH'], $etag)) {
            http_response_code(304);
            header('ETag: ' . $etag);
            header('Cache-Control: ' . $cacheControl);
            header('Vary: Cookie, Authorization');
            session_write_close();
            exit;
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
            header('Cache-Control: ' . $cacheControl);
            header('ETag: ' . $etag);
            header('Vary: Cookie, Authorization');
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

    private static function etagMatches(string $ifNoneMatch, string $etag): bool
    {
        $header = trim($ifNoneMatch);
        if ($header === '') {
            return false;
        }
        if ($header === '*') {
            return true;
        }
        $stripWeak = static fn (string $tag): string => str_starts_with($tag, 'W/') ? substr($tag, 2) : $tag;
        $target = $stripWeak($etag);
        foreach (explode(',', $header) as $candidate) {
            $token = trim($candidate);
            if ($token !== '' && $stripWeak($token) === $target) {
                return true;
            }
        }
        return false;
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
                'thumb' => $asset($view['thumb_url'], strtolower(pathinfo($row['thumb_path'], PATHINFO_EXTENSION)) ?: 'png', StorageManager::variantMime($row, 'thumb')),
                'medium' => $asset($view['medium_url'], strtolower(pathinfo($row['medium_path'], PATHINFO_EXTENSION)) ?: 'png', StorageManager::variantMime($row, 'medium')),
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
