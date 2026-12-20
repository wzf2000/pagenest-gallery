<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\ContentMetadata;
use Gallery\EntityTags;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\ProfileMedia;
use Gallery\SearchIndex;
use Gallery\SearchQuery;
use Gallery\VisibleImages;
use Gallery\VisualIndex;
use PDO;

/** ACL-filtered search and album/profile tag editing. */
final class SearchModule
{
    private array $owners = [];
    private array $imageTags = [];
    private array $albumTags = [];
    private array $userTags = [];
    private array $categories = [];

    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/search') {
            $this->app->requireFeature('search');
            if ($method !== 'GET') throw new HttpError(405, '搜索仅支持 GET 请求');
            $this->search();
        }
        if (preg_match('#^/api/albums/([a-f0-9]{20})/tags$#D', $path, $match)) {
            $this->app->requireFeature('albums');
            $this->app->requireFeature('tags');
            $album = $this->app->albumRecord($match[1]);
            if (!$album || !$this->app->albumVisible($album)) throw new HttpError(404, '未找到该相册');
            $editable = $this->app->user !== null && $album['user_id'] === $this->app->user['id'];
            $this->entity($method, 'album', $album['id'], $editable);
        }
        if ($path === '/api/account/tags') {
            $this->app->requireFeature('accounts');
            $this->app->requireFeature('tags');
            $user = $this->app->requireUser();
            if ($this->app->apiAuthenticated) throw new HttpError(400, '个人资料标签需要浏览器登录会话');
            $this->entity($method, 'user', $user['id'], true);
        }
        if (preg_match('#^/api/users/([A-Za-z0-9_-]{3,32})/tags$#D', $path, $match)) {
            $this->app->requireFeature('accounts');
            $this->app->requireFeature('tags');
            if ($method !== 'GET') throw new HttpError(405, '个人主页标签仅支持 GET 请求');
            $q = $this->app->db->prepare('SELECT * FROM users WHERE username=?');
            $q->execute([$match[1]]); $user = $q->fetch();
            if (!$user || !(new MediaPolicy($this->app))->profileVisible($user)) throw new HttpError(404, '未找到该用户');
            $this->app->json(['tags' => (new EntityTags($this->app))->view('user', $user['id']), 'editable' => false]);
        }
        return false;
    }

    private function entity(string $method, string $kind, string $id, bool $editable): never
    {
        $tags = new EntityTags($this->app);
        if ($method === 'GET') $this->app->json(['tags' => $tags->view($kind, $id), 'editable' => $editable]);
        if ($method !== 'PATCH') throw new HttpError(405, '标签仅支持 GET 或 PATCH 请求');
        $this->app->requireUser();
        if (!$editable) throw new HttpError(404, '未找到可修改的内容');
        $this->app->authorizeMutation();
        $this->app->json(['tags' => $tags->update($kind, $id, $this->app->input()), 'editable' => true]);
    }

    private function search(): never
    {
        $query = new SearchQuery($_GET);
        if ($query->type === 'albums' || $query->uses('album')) $this->app->requireFeature('albums');
        if ($query->type === 'users') $this->app->requireFeature('accounts');
        if ($query->uses('tag')) $this->app->requireFeature('tags');
        if ($query->uses('category')) $this->app->requireFeature('categories');
        if ($query->mine) $this->app->requireUser();
        if ($query->type === 'images') {
            $this->searchImages($query);
        }
        $this->loadMetadata();
        $table = $query->type === 'albums' ? 'albums' : 'users';
        $found = [];
        $policy = new MediaPolicy($this->app);
        foreach ($this->app->db->query('SELECT * FROM ' . $table) as $row) {
            $ownerId = $query->type === 'users' ? $row['id'] : $row['user_id'];
            if ($query->mine && $ownerId !== $this->app->user['id']) continue;
            if ($query->type === 'albums' && !$this->app->albumVisible($row, !$query->mine)) continue;
            if ($query->type === 'users') {
                if (($row['status'] ?? 'active') !== 'active' || !$policy->profileVisible($row)) continue;
                // Discovery cannot reveal a private profile just because the
                // current viewer happens to own it or manage the site.
                if (!$query->mine && ((bool) $row['profile_private'] || (bool) $row['content_blocked'])) continue;
            }
            $owner = $ownerId === null ? null : ($this->owners[$ownerId] ?? null);
            $ownerVisible = $owner !== null && $policy->profileVisible($owner);
            $tags = $query->type === 'albums' ? ($this->albumTags[$row['id']] ?? []) : ($this->userTags[$row['id']] ?? []);
            $context = ['username' => $ownerVisible ? $owner['username'] : '', 'tags' => $tags,
                'category' => $this->categories[$row['category_id'] ?? ''] ?? [],
                'visibility' => $query->type === 'users' ? ((bool) $row['profile_private'] ? 'private' : 'public') : $row['visibility']];
            if ($query->matches($row, $context)) $found[] = $row;
        }
        $query->sort($found);
        $total = count($found);
        $items = [];
        foreach (array_slice($found, ($query->page - 1) * $query->perPage, $query->perPage) as $row) {
            $items[] = $query->type === 'albums' ? $this->albumView($row, !$query->mine) : $this->userView($row);
        }
        $this->app->json(['type' => $query->type, 'items' => $items, 'total' => $total,
            'page' => $query->page, 'per_page' => $query->perPage, 'pages' => max(1, (int) ceil($total / $query->perPage)), 'query' => $query->query]);
    }

    private function searchImages(SearchQuery $query): never
    {
        $this->app->json($this->executeImageSearch($query));
    }

    /**
     * Reusable ACL-enforced image search engine for /api/search and Smart Albums.
     *
     * @param array{owner_id?:?string,force_discovery?:bool,allow_favorite_filter?:bool,allow_culling_filter?:bool} $options
     * @return array<string, mixed>
     */
    public function executeImageSearch(SearchQuery $query, array $options = []): array
    {
        $ownerFilter = $options['owner_id'] ?? null;
        $forceDiscovery = (bool) ($options['force_discovery'] ?? false);
        $allowFavoriteFilter = (bool) ($options['allow_favorite_filter'] ?? true);
        $allowCullingFilter = (bool) ($options['allow_culling_filter'] ?? $allowFavoriteFilter);
        $discovery = $forceDiscovery ? true : !$query->mine;
        $visibility = new VisibleImages($this->app);
        [$visibleSql, $params] = $visibility->predicate('i', $discovery);
        $clauses = ['(' . $visibleSql . ')'];

        if (is_string($ownerFilter) && $ownerFilter !== '') {
            $clauses[] = 'i.user_id = ?';
            $params[] = $ownerFilter;
        } elseif ($query->mine) {
            $clauses[] = 'i.user_id = ?';
            $params[] = $this->app->user['id'];
        }

        if ($query->uses('color')) {
            $this->app->db->sqliteCreateFunction(
                'gallery_color_match',
                static fn (mixed $dominant, mixed $palette, mixed $spec): int =>
                    VisualIndex::colorMatchesSpec(
                        is_string($dominant) ? $dominant : null,
                        is_string($palette) ? $palette : null,
                        (string) $spec
                    ) ? 1 : 0,
                3
            );
        }

        $ftsParts = [];
        $needsAlbumJoin = false;
        $isManager = $this->app->isManager();
        $viewerId = $this->app->user['id'] ?? '';
        $tagsEnabled = (bool) ($this->app->features['tags'] ?? false);

        foreach ($query->terms() as [$field, $value]) {
            switch ($field) {
                case 'text':
                    if (SearchIndex::canUseFts($value)) {
                        $ftsParts[] = SearchIndex::phrase($value);
                    } else {
                        $like = '%' . self::escapeLike($value) . '%';
                        $tagClause = $tagsEnabled
                            ? " OR EXISTS (SELECT 1 FROM image_tags it JOIN tags t ON t.id = it.tag_id WHERE it.image_id = i.id AND t.name LIKE ? ESCAPE '\\')"
                            : '';
                        $clauses[] = "(i.title LIKE ? ESCAPE '\\' OR i.description LIKE ? ESCAPE '\\' OR i.filename LIKE ? ESCAPE '\\' OR i.ai_caption LIKE ? ESCAPE '\\' OR i.ocr_text LIKE ? ESCAPE '\\'{$tagClause})";
                        array_push($params, $like, $like, $like, $like, $like);
                        if ($tagClause !== '') {
                            $params[] = $like;
                        }
                    }
                    break;
                case 'title':
                    if (SearchIndex::canUseFts($value)) {
                        $ftsParts[] = 'title : ' . SearchIndex::phrase($value);
                    } else {
                        $clauses[] = "i.title LIKE ? ESCAPE '\\'";
                        $params[] = '%' . self::escapeLike($value) . '%';
                    }
                    break;
                case 'description':
                    if (SearchIndex::canUseFts($value)) {
                        $ftsParts[] = 'description : ' . SearchIndex::phrase($value);
                    } else {
                        $clauses[] = "i.description LIKE ? ESCAPE '\\'";
                        $params[] = '%' . self::escapeLike($value) . '%';
                    }
                    break;
                case 'user':
                    if ($isManager) {
                        $clauses[] = 'EXISTS (SELECT 1 FROM users su WHERE su.id = i.user_id AND su.username = ?)';
                        $params[] = $value;
                    } else {
                        $clauses[] = 'EXISTS (SELECT 1 FROM users su WHERE su.id = i.user_id AND su.username = ? AND (su.id = ? OR (su.profile_private = 0 AND su.content_blocked = 0)))';
                        $params[] = $value;
                        $params[] = $viewerId;
                    }
                    break;
                case 'tag':
                    $clauses[] = 'EXISTS (SELECT 1 FROM image_tags it JOIN tags t ON t.id = it.tag_id WHERE it.image_id = i.id AND (t.id = ? OR t.name_key = ?))';
                    $params[] = $value;
                    $params[] = SearchIndex::fold($value);
                    break;
                case 'category':
                    $clauses[] = 'EXISTS (SELECT 1 FROM categories c WHERE c.id = i.category_id AND (c.id = ? OR c.name_key = ?))';
                    $params[] = $value;
                    $params[] = SearchIndex::fold($value);
                    break;
                case 'visibility':
                    $clauses[] = 'i.visibility = ?';
                    $params[] = $value;
                    break;
                case 'after':
                    $clauses[] = 'i.created_at >= ?';
                    $params[] = $value;
                    break;
                case 'before':
                    $clauses[] = 'i.created_at < ?';
                    $params[] = $value;
                    break;
                case 'min_size':
                    $clauses[] = 'i.size >= ?';
                    $params[] = $value;
                    break;
                case 'max_size':
                    $clauses[] = 'i.size <= ?';
                    $params[] = $value;
                    break;
                case 'min_width':
                    $clauses[] = 'i.width >= ?';
                    $params[] = $value;
                    break;
                case 'max_width':
                    $clauses[] = 'i.width <= ?';
                    $params[] = $value;
                    break;
                case 'min_height':
                    $clauses[] = 'i.height >= ?';
                    $params[] = $value;
                    break;
                case 'max_height':
                    $clauses[] = 'i.height <= ?';
                    $params[] = $value;
                    break;
                case 'camera':
                    $like = '%' . self::escapeLike($value) . '%';
                    $clauses[] = "(COALESCE(i.exif_mode, 'preserve') = 'preserve' AND json_valid(i.exif_json) = 1 AND ("
                        . "COALESCE(json_extract(i.exif_json, '$.make'), '') LIKE ? ESCAPE '\\' "
                        . "OR COALESCE(json_extract(i.exif_json, '$.model'), '') LIKE ? ESCAPE '\\' "
                        . "OR (COALESCE(json_extract(i.exif_json, '$.make'), '') || ' ' || COALESCE(json_extract(i.exif_json, '$.model'), '')) LIKE ? ESCAPE '\\'"
                        . '))';
                    array_push($params, $like, $like, $like);
                    break;
                case 'lens':
                    $like = '%' . self::escapeLike($value) . '%';
                    $clauses[] = "(COALESCE(i.exif_mode, 'preserve') = 'preserve' AND json_valid(i.exif_json) = 1 AND "
                        . "COALESCE(json_extract(i.exif_json, '$.lens_model'), '') LIKE ? ESCAPE '\\')";
                    $params[] = $like;
                    break;
                case 'mime':
                    if ($value === 'image' || $value === 'video') {
                        $clauses[] = "i.mime LIKE '" . $value . "/%'";
                    } else {
                        $clauses[] = 'i.mime = ?';
                        $params[] = $value;
                    }
                    break;
                case 'panorama':
                    $clauses[] = 'i.is_panorama = ?';
                    $params[] = $value ? 1 : 0;
                    break;
                case 'color':
                    $clauses[] = 'gallery_color_match(i.dominant_color, i.palette_json, ?) = 1';
                    $params[] = (string) $value;
                    break;
                case 'favorite':
                    if (!$allowFavoriteFilter || $this->app->user === null) {
                        $clauses[] = '0 = 1';
                    } else {
                        if (!$query->mine && (!is_string($ownerFilter) || $ownerFilter !== $this->app->user['id'])) {
                            $clauses[] = 'i.user_id = ?';
                            $params[] = $this->app->user['id'];
                        }
                        $clauses[] = 'i.is_favorite = ?';
                        $params[] = $value ? 1 : 0;
                    }
                    break;
                case 'rating':
                    if (!$allowCullingFilter || $this->app->user === null) {
                        $clauses[] = '0 = 1';
                    } else {
                        if (!$query->mine && (!is_string($ownerFilter) || $ownerFilter !== $this->app->user['id'])) {
                            $clauses[] = 'i.user_id = ?';
                            $params[] = $this->app->user['id'];
                        }
                        $op = in_array($value['op'], ['=', '>=', '<=', '>', '<'], true) ? $value['op'] : '=';
                        $clauses[] = 'i.rating ' . $op . ' ?';
                        $params[] = (int) $value['value'];
                    }
                    break;
                case 'flag':
                    if (!$allowCullingFilter || $this->app->user === null) {
                        $clauses[] = '0 = 1';
                    } else {
                        if (!$query->mine && (!is_string($ownerFilter) || $ownerFilter !== $this->app->user['id'])) {
                            $clauses[] = 'i.user_id = ?';
                            $params[] = $this->app->user['id'];
                        }
                        $clauses[] = 'i.cull_flag = ?';
                        $params[] = (string) $value;
                    }
                    break;
                case 'album':
                    $needsAlbumJoin = true;
                    $clauses[] = "(i.album_id = ? OR COALESCE(a.title, '') LIKE ? ESCAPE '\\')";
                    $params[] = $value;
                    $params[] = '%' . self::escapeLike($value) . '%';
                    break;
            }
        }

        if ($ftsParts !== []) {
            if (!SearchIndex::available($this->app->db)) {
                throw new HttpError(503, '全文检索索引尚未就绪');
            }
            $clauses[] = 'i.id IN (SELECT image_id FROM images_fts WHERE images_fts MATCH ?)';
            $params[] = implode(' AND ', $ftsParts);
        }

        if ($query->sort === 'title') {
            $this->app->db->sqliteCreateCollation(
                'GALLERY_FOLD',
                static fn (string $a, string $b): int => strcmp(SearchIndex::fold($a), SearchIndex::fold($b))
            );
        }
        $orderBy = match ($query->sort) {
            'oldest' => 'i.created_at ASC, i.id ASC',
            'size' => 'i.size DESC, i.id DESC',
            'title' => 'i.title COLLATE GALLERY_FOLD ASC, i.id ASC',
            default => 'i.created_at DESC, i.id DESC',
        };

        $join = $needsAlbumJoin ? ' LEFT JOIN albums a ON a.id = i.album_id' : '';
        $from = ' FROM images i' . $join . ' WHERE ' . implode(' AND ', $clauses);
        $limit = $query->perPage;
        $offset = ($query->page - 1) * $limit;

        $transaction = !$this->app->db->inTransaction();
        if ($transaction) {
            $this->app->db->beginTransaction();
        }
        try {
            $countStmt = $this->app->db->prepare('SELECT COUNT(*)' . $from);
            $countStmt->execute($params);
            $total = (int) $countStmt->fetchColumn();
            $countStmt->closeCursor();

            $idStmt = $this->app->db->prepare('SELECT i.id' . $from . ' ORDER BY ' . $orderBy . ' LIMIT ' . $limit . ' OFFSET ' . $offset);
            $idStmt->execute($params);
            $ids = $idStmt->fetchAll(PDO::FETCH_COLUMN);
            $idStmt->closeCursor();

            $rows = [];
            if ($ids !== []) {
                $marks = implode(',', array_fill(0, count($ids), '?'));
                $rowStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($marks)");
                $rowStmt->execute($ids);
                foreach ($rowStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $rows[$row['id']] = $row;
                }
                $rowStmt->closeCursor();
            }

            ContentMetadata::prime($this->app, array_values($rows));
            $items = [];
            foreach ($ids as $id) {
                $row = $rows[$id] ?? null;
                if ($row !== null && $this->app->imageVisible($row, $discovery)) {
                    $items[] = $this->app->imageView($row);
                }
            }
            if ($transaction) {
                $this->app->db->commit();
            }
        } catch (\Throwable $error) {
            if ($transaction && $this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return [
            'type' => 'images',
            'items' => $items,
            'total' => $total,
            'page' => $query->page,
            'per_page' => $query->perPage,
            'pages' => max(1, (int) ceil($total / $query->perPage)),
            'query' => $query->query,
        ];
    }

    private static function escapeLike(string $value): string
    {
        return strtr($value, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
    }

    private function loadMetadata(): void
    {
        foreach ($this->app->db->query('SELECT id,username,profile_private,content_blocked FROM users') as $owner) $this->owners[$owner['id']] = $owner;
        if ($this->app->features['tags']) {
            foreach ([['image_tags','image_id','imageTags'], ['album_tags','album_id','albumTags'], ['user_tags','user_id','userTags']] as [$table, $column, $property]) {
                foreach ($this->app->db->query("SELECT e.{$column} entity_id,t.id,t.name FROM {$table} e JOIN tags t ON t.id=e.tag_id") as $tag) {
                    $this->{$property}[$tag['entity_id']][] = $tag['id'];
                    $this->{$property}[$tag['entity_id']][] = $tag['name'];
                }
            }
        }
        if ($this->app->features['categories']) foreach ($this->app->db->query('SELECT id,name FROM categories') as $category) $this->categories[$category['id']] = [$category['id'], $category['name']];
    }

    private function albumView(array $album, bool $discovery): array
    {
        $access = new AlbumAccess($this->app);
        $q = $this->app->db->prepare('SELECT * FROM images WHERE album_id=? AND deleted_at IS NULL ORDER BY created_at DESC,id DESC');
        $q->execute([$album['id']]); $count = 0; $cover = null; $explicit = null;
        foreach ($q as $image) {
            if (!$this->app->imageVisible($image, $discovery)) continue;
            $count++; $cover ??= $image;
            if ($image['id'] === ($album['cover_image_id'] ?? null)) $explicit = $image;
        }
        $cover = $explicit ?? $cover;
        $coverId = $cover['id'] ?? null;
        $blurred = $cover !== null && (bool) ($this->app->imageView($cover)['sensitive_blurred'] ?? false);
        return [
            'id' => $album['id'], 'user_id' => $album['user_id'], 'title' => $album['title'], 'description' => $album['description'],
            'visibility' => $album['visibility'], 'effective_visibility' => $access->effectiveVisibility($album),
            'created_at' => $album['created_at'], 'updated_at' => $album['updated_at'], 'owned' => $album['user_id'] === ($this->app->user['id'] ?? null),
            'image_count' => $count, 'cover_image_id' => $coverId,
            'cover_url' => $coverId === null ? null : $this->app->baseUrl() . '/media/' . rawurlencode($coverId) . '/thumb',
            'cover_mime' => $cover['mime'] ?? null,
            'cover_width' => (int)($cover['width'] ?? 0),
            'cover_height' => (int)($cover['height'] ?? 0),
            'cover_is_panorama' => (bool)($cover['is_panorama'] ?? false),
            'cover_sensitive_blurred' => $blurred, 'sensitive_blurred' => $blurred,
            'parent_id' => $album['parent_id'], 'locked' => false, 'password_protected' => !empty($album['password_hash']),
            'is_featured' => (bool) ($album['is_featured'] ?? false),
            'cover_focal_x' => max(0, min(100, (int) ($album['cover_focal_x'] ?? 50))),
            'cover_focal_y' => max(0, min(100, (int) ($album['cover_focal_y'] ?? 50))),
            'url' => '/album/' . rawurlencode($album['id']),
        ];
    }

    private function userView(array $user): array
    {
        return array_intersect_key($user, array_flip(['id','username','display_name','bio','website','created_at']))
            + (new ProfileMedia($this->app))->urls($user)
            + ['url' => '/user/' . rawurlencode($user['username']), 'owned' => $user['id'] === ($this->app->user['id'] ?? null)];
    }
}
