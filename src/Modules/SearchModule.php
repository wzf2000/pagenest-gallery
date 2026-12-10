<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\EntityTags;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\ProfileMedia;
use Gallery\SearchQuery;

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
        if ($query->type === 'albums') $this->app->requireFeature('albums');
        if ($query->type === 'users') $this->app->requireFeature('accounts');
        if ($query->uses('tag')) $this->app->requireFeature('tags');
        if ($query->uses('category')) $this->app->requireFeature('categories');
        if ($query->mine) $this->app->requireUser();
        $this->loadMetadata();
        $table = match ($query->type) { 'images' => 'images', 'albums' => 'albums', 'users' => 'users' };
        $found = [];
        $policy = new MediaPolicy($this->app);
        foreach ($this->app->db->query('SELECT * FROM ' . $table . ($table === 'images' ? ' WHERE deleted_at IS NULL' : '')) as $row) {
            $ownerId = $query->type === 'users' ? $row['id'] : $row['user_id'];
            if ($query->mine && $ownerId !== $this->app->user['id']) continue;
            if ($query->type === 'images' && !$this->app->imageVisible($row, !$query->mine)) continue;
            if ($query->type === 'albums' && !$this->app->albumVisible($row, !$query->mine)) continue;
            if ($query->type === 'users') {
                if (($row['status'] ?? 'active') !== 'active' || !$policy->profileVisible($row)) continue;
                // Discovery cannot reveal a private profile just because the
                // current viewer happens to own it or manage the site.
                if (!$query->mine && ((bool) $row['profile_private'] || (bool) $row['content_blocked'])) continue;
            }
            $owner = $ownerId === null ? null : ($this->owners[$ownerId] ?? null);
            $ownerVisible = $owner !== null && $policy->profileVisible($owner);
            $tags = match ($query->type) {
                'images' => $this->imageTags[$row['id']] ?? [],
                'albums' => $this->albumTags[$row['id']] ?? [],
                'users' => $this->userTags[$row['id']] ?? [],
            };
            $context = ['username' => $ownerVisible ? $owner['username'] : '', 'tags' => $tags,
                'category' => $this->categories[$row['category_id'] ?? ''] ?? [],
                'visibility' => $query->type === 'users' ? ((bool) $row['profile_private'] ? 'private' : 'public') : $row['visibility']];
            if ($query->matches($row, $context)) $found[] = $row;
        }
        $query->sort($found);
        $total = count($found);
        $items = [];
        foreach (array_slice($found, ($query->page - 1) * $query->perPage, $query->perPage) as $row) {
            $items[] = match ($query->type) {
                'images' => $this->app->imageView($row),
                'albums' => $this->albumView($row, !$query->mine),
                'users' => $this->userView($row),
            };
        }
        $this->app->json(['type' => $query->type, 'items' => $items, 'total' => $total,
            'page' => $query->page, 'per_page' => $query->perPage, 'pages' => max(1, (int) ceil($total / $query->perPage)), 'query' => $query->query]);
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
