<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\HttpError;
use Gallery\MediaDetails;
use Gallery\MediaPolicy;
use Gallery\ProfileMedia;
use Gallery\AccountRecovery;
use Gallery\VisibleImages;
use PDO;

final class ProfileModule
{
    public const PORTFOLIO_LAYOUTS = ['justified', 'grid', 'editorial'];
    public const MAX_SOCIAL_LINKS = 5;

    public static function normalizeLayout(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::PORTFOLIO_LAYOUTS, true)) {
            return 'justified';
        }
        return $value;
    }

    /** @return list<array{label:string,url:string}> */
    public static function decodeSocialLinks(mixed $raw): array
    {
        if (!is_string($raw) || trim($raw) === '') {
            return [];
        }
        try {
            $decoded = json_decode($raw, true, 6, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return [];
        }
        if (!is_array($decoded) || !array_is_list($decoded)) {
            return [];
        }
        $clean = [];
        foreach (array_slice($decoded, 0, self::MAX_SOCIAL_LINKS) as $item) {
            if (!is_array($item)) {
                continue;
            }
            $label = trim((string) ($item['label'] ?? ''));
            $url = trim((string) ($item['url'] ?? ''));
            if ($label === '' || mb_strlen($label, 'UTF-8') > 32 || $url === '' || mb_strlen($url, 'UTF-8') > 2048) {
                continue;
            }
            $parts = parse_url($url);
            if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
                || empty($parts['host']) || isset($parts['user']) || isset($parts['pass'])
                || filter_var($url, FILTER_VALIDATE_URL) === false) {
                continue;
            }
            $clean[] = ['label' => $label, 'url' => $url];
        }
        return $clean;
    }

    /** @return list<array{label:string,url:string}> */
    private static function validateSocialLinks(mixed $value): array
    {
        if (!is_array($value) || !array_is_list($value)) {
            throw new HttpError(422, '社交链接需为数组列表');
        }
        if (count($value) > self::MAX_SOCIAL_LINKS) {
            throw new HttpError(422, '最多可添加 5 条社交链接');
        }
        $clean = [];
        foreach ($value as $item) {
            if (!is_array($item) || array_diff(array_keys($item), ['label', 'url']) !== []) {
                throw new HttpError(422, '社交链接条目仅包含 label 和 url 字段');
            }
            $label = $item['label'] ?? null;
            $url = $item['url'] ?? null;
            if (!is_string($label) || !mb_check_encoding($label, 'UTF-8') || preg_match('/\p{Cc}/u', $label)) {
                throw new HttpError(422, '社交链接名称格式无效');
            }
            $label = trim($label);
            $labelLen = mb_strlen($label, 'UTF-8');
            if ($labelLen < 1 || $labelLen > 32) {
                throw new HttpError(422, '社交链接名称需为 1–32 个字符');
            }
            if (!is_string($url) || !mb_check_encoding($url, 'UTF-8') || preg_match('/\p{Cc}/u', $url)) {
                throw new HttpError(422, '社交链接地址格式无效');
            }
            $url = trim($url);
            if ($url === '' || mb_strlen($url, 'UTF-8') > 2048) {
                throw new HttpError(422, '社交链接地址不能为空且不超过 2048 个字符');
            }
            $parts = parse_url($url);
            if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
                || empty($parts['host']) || isset($parts['user']) || isset($parts['pass'])
                || filter_var($url, FILTER_VALIDATE_URL) === false) {
                throw new HttpError(422, '社交链接需要完整的 HTTP 或 HTTPS 地址，且不能包含登录凭据');
            }
            $clean[] = ['label' => $label, 'url' => $url];
        }
        return $clean;
    }
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (preg_match('#^/profile-media/([a-f0-9]{20})/(avatar|cover)$#D', $path, $matches)) {
            if (!in_array($method, ['GET', 'HEAD'], true)) {
                throw new HttpError(405, '资料图片仅支持 GET 或 HEAD 请求');
            }
            (new ProfileMedia($this->app))->stream($matches[1], $matches[2], $method === 'HEAD');
        }
        if ($path === '/api/account/media') {
            $this->app->requireFeature('accounts');
            $this->app->requireFeature('profile_media');
            $this->app->requireUser();
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '资料图片需要浏览器登录会话，请勿附带 API 密钥');
            }
            if (!in_array($method, ['POST', 'DELETE'], true)) {
                throw new HttpError(405, '资料图片仅支持 POST 或 DELETE 请求');
            }
            $this->app->authorizeMutation();
            $input = $this->app->input();
            $kind = $input['kind'] ?? null;
            if (!is_string($kind) || !in_array($kind, ['avatar', 'cover'], true)) {
                throw new HttpError(422, '请选择头像或背景图片');
            }
            $media = new ProfileMedia($this->app);
            if ($method === 'POST') {
                if (!isset($_FILES['file']) || !is_array($_FILES['file'])) {
                    throw new HttpError(422, '请选择资料图片');
                }
                $media->upload($kind, $_FILES['file']);
            } else {
                $media->remove($kind);
            }
            $this->app->json(['profile' => $this->profile(), 'user' => $this->publicUser()]);
        }
        if (preg_match('#^/api/users/([A-Za-z0-9_-]{3,32})$#D', $path, $matches)) {
            $this->app->requireFeature('accounts');
            if ($method !== 'GET') {
                throw new HttpError(405, '个人主页仅支持 GET 请求');
            }
            $this->show($matches[1]);
        }
        if ($path !== '/api/account/profile') {
            return false;
        }
        $this->app->requireFeature('accounts');
        $this->app->requireUser();
        if ($this->app->apiAuthenticated) {
            throw new HttpError(400, '账户资料需要浏览器登录会话，请勿附带 API 密钥');
        }
        if ($method === 'GET') {
            $this->app->json(['profile' => $this->profile()]);
        }
        if ($method === 'PATCH') {
            $this->update();
        }
        throw new HttpError(405, '账户资料仅支持 GET 或 PATCH 请求');
    }

    private function show(string $username): never
    {
        $query = $this->app->db->prepare('SELECT id, username, display_name, bio, website, portfolio_layout, social_links_json, created_at, avatar_path, cover_path, profile_private, content_blocked, status FROM users WHERE username = ?');
        $query->execute([$username]);
        $user = $query->fetch();
        if (!$user) {
            $alias = $this->app->db->prepare('SELECT u.id,u.username,u.display_name,u.bio,u.website,u.portfolio_layout,u.social_links_json,u.created_at,u.avatar_path,u.cover_path,u.profile_private,u.content_blocked,u.status FROM username_aliases a JOIN users u ON u.id=a.user_id WHERE a.username=?');
            $alias->execute([$username]); $user=$alias->fetch();
        }
        if (!$user || !(new MediaPolicy($this->app))->profileVisible($user)) {
            throw new HttpError(404, '未找到该用户');
        }
        $owned = $this->app->user !== null && $this->app->user['id'] === $user['id'];
        // Use the shared ACL so password/ancestor restrictions and moderation
        // apply to counters exactly as they do to the corresponding listings.
        $query = $this->app->db->prepare('SELECT * FROM images WHERE user_id = ? AND deleted_at IS NULL');
        $query->execute([$user['id']]);
        $user['images'] = 0;
        while ($image = $query->fetch()) {
            if ($this->app->imageVisible($image, !$owned)) {
                $user['images']++;
            }
        }
        $user['albums'] = null;
        if ($this->app->features['albums']) {
            $query = $this->app->db->prepare('SELECT * FROM albums WHERE user_id = ?');
            $query->execute([$user['id']]);
            $user['albums'] = 0;
            while ($album = $query->fetch()) {
                if ($this->app->albumVisible($album, !$owned)) {
                    $user['albums']++;
                }
            }
        }
        $user['owned'] = $owned;
        $user['portfolio_layout'] = self::normalizeLayout($user['portfolio_layout'] ?? 'justified');
        $user['social_links'] = self::decodeSocialLinks($user['social_links_json'] ?? '[]');
        $user['featured_albums'] = ($this->app->features['albums'] ?? false)
            ? $this->featuredAlbums((string) $user['id'])
            : [];
        $user['url'] = '/user/' . rawurlencode($user['username']);
        $feedPublic = ($this->app->features['rss_feeds'] ?? false)
            && empty($this->app->config['site']['private'])
            && !((bool) ($user['profile_private'] ?? false))
            && !((bool) ($user['content_blocked'] ?? false))
            && ($user['status'] ?? 'active') === 'active';
        $user['feed_url'] = $feedPublic ? '/user/' . rawurlencode($user['username']) . '/feed.xml' : null;
        $user += (new ProfileMedia($this->app))->urls($user);
        unset($user['avatar_path'], $user['cover_path'], $user['profile_private'], $user['content_blocked'], $user['status'], $user['social_links_json']);
        $this->app->json(['user' => $user]);
    }

    /** @return list<array<string, mixed>> */
    private function featuredAlbums(string $ownerId): array
    {
        if (!empty($this->app->config['site']['private']) && $this->app->user === null) {
            return [];
        }
        $stmt = $this->app->db->prepare(
            "SELECT * FROM albums WHERE user_id = ? AND is_featured = 1 AND visibility = 'public' AND password_hash IS NULL ORDER BY updated_at DESC, id DESC LIMIT 24"
        );
        $stmt->execute([$ownerId]);
        $candidates = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if ($candidates === []) {
            return [];
        }
        $access = new AlbumAccess($this->app);
        $publicAlbums = [];
        foreach ($candidates as $album) {
            $chain = $access->chain($album);
            if ($chain === []) {
                continue;
            }
            $allPublicUnlocked = true;
            foreach ($chain as $node) {
                if (($node['visibility'] ?? 'private') !== 'public' || !empty($node['password_hash'])) {
                    $allPublicUnlocked = false;
                    break;
                }
            }
            if (!$allPublicUnlocked || !$access->visible($album, true)) {
                continue;
            }
            $publicAlbums[] = $album;
            if (count($publicAlbums) >= 6) {
                break;
            }
        }
        if ($publicAlbums === []) {
            return [];
        }
        $visibility = new VisibleImages($this->app);
        [$predicate, $visParams] = $visibility->predicate('i', true);
        $from = " FROM images i JOIN albums a ON a.id = i.album_id WHERE ($predicate) AND i.visibility = 'public' AND i.album_id = ?";
        $countStmt = $this->app->db->prepare('SELECT COUNT(*)' . $from);
        $latestStmt = $this->app->db->prepare('SELECT i.id, i.user_id, i.sensitive, i.mime, i.width, i.height, i.is_panorama' . $from . ' ORDER BY i.created_at DESC, i.id DESC LIMIT 1');
        $explicitStmt = $this->app->db->prepare('SELECT i.id, i.user_id, i.sensitive, i.mime, i.width, i.height, i.is_panorama' . $from . ' AND i.id = ? LIMIT 1');
        $mediaDetails = new MediaDetails($this->app);
        $result = [];
        foreach ($publicAlbums as $album) {
            $countStmt->execute([...$visParams, $album['id']]);
            $imageCount = (int) $countStmt->fetchColumn();
            $countStmt->closeCursor();
            $cover = null;
            if (is_string($album['cover_image_id'] ?? null) && $album['cover_image_id'] !== '') {
                $explicitStmt->execute([...$visParams, $album['id'], $album['cover_image_id']]);
                $cover = $explicitStmt->fetch(PDO::FETCH_ASSOC) ?: null;
                $explicitStmt->closeCursor();
            }
            if ($cover === null) {
                $latestStmt->execute([...$visParams, $album['id']]);
                $cover = $latestStmt->fetch(PDO::FETCH_ASSOC) ?: null;
                $latestStmt->closeCursor();
            }
            $coverId = $cover['id'] ?? null;
            $coverBlurred = $cover !== null && (bool) ($mediaDetails->view($cover)['sensitive_blurred'] ?? false);
            $result[] = [
                'id' => (string) $album['id'],
                'title' => (string) $album['title'],
                'description' => (string) ($album['description'] ?? ''),
                'image_count' => $imageCount,
                'cover_image_id' => $coverId,
                'cover_url' => $coverId === null ? null : $this->app->baseUrl() . '/media/' . rawurlencode($coverId) . '/thumb',
                'cover_width' => (int) ($cover['width'] ?? 0),
                'cover_height' => (int) ($cover['height'] ?? 0),
                'cover_focal_x' => max(0, min(100, (int) ($album['cover_focal_x'] ?? 50))),
                'cover_focal_y' => max(0, min(100, (int) ($album['cover_focal_y'] ?? 50))),
                'cover_sensitive_blurred' => $coverBlurred,
                'is_featured' => true,
                'url' => '/album/' . rawurlencode((string) $album['id']),
            ];
        }
        return $result;
    }

    private function profile(): array
    {
        return (new AccountRecovery($this->app))->profile($this->app->requireUser()['id']);
    }

    private function update(): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        $allowed = ['display_name', 'bio', 'website', 'portfolio_layout', 'social_links'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '只可修改显示名称、简介、个人网站、作品集布局和社交链接');
        }
        $fields = [];
        foreach (['display_name', 'bio', 'website'] as $name) {
            if (!array_key_exists($name, $input)) {
                continue;
            }
            $value = $input[$name];
            $maximum = ['display_name' => 80, 'bio' => 1000, 'website' => 2048][$name];
            $controlPattern = $name === 'bio' ? '/(?![\t\r\n])\p{Cc}/u' : '/\p{Cc}/u';
            if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || mb_strlen($value, 'UTF-8') > $maximum
                || preg_match($controlPattern, $value)) {
                throw new HttpError(422, '资料格式无效或长度超出限制');
            }
            $value = trim($value);
            if ($name === 'website' && $value !== '') {
                $parts = parse_url($value);
                if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
                    || empty($parts['host']) || isset($parts['user']) || isset($parts['pass'])
                    || filter_var($value, FILTER_VALIDATE_URL) === false) {
                    throw new HttpError(422, '个人网站需要完整的 HTTP 或 HTTPS 地址，且不能包含登录凭据');
                }
            }
            $fields[$name] = $value;
        }
        if (array_key_exists('portfolio_layout', $input)) {
            $layout = $input['portfolio_layout'];
            if (!is_string($layout) || !in_array($layout, self::PORTFOLIO_LAYOUTS, true)) {
                throw new HttpError(422, '作品集布局必须为 justified、grid 或 editorial');
            }
            $fields['portfolio_layout'] = $layout;
        }
        if (array_key_exists('social_links', $input)) {
            $links = self::validateSocialLinks($input['social_links']);
            $fields['social_links_json'] = json_encode($links, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        }
        $sets = array_map(static fn (string $name): string => $name . ' = ?', array_keys($fields));
        $query = $this->app->db->prepare('UPDATE users SET ' . implode(', ', $sets) . ' WHERE id = ?');
        $query->execute([...array_values($fields), $this->app->user['id']]);
        $profile = $this->profile();
        $this->app->user['display_name'] = $profile['display_name'];
        $user = $this->publicUser();
        $this->app->json(['profile' => $profile, 'user' => $user]);
    }

    private function publicUser(): array
    {
        return array_intersect_key($this->app->user, array_flip(['id', 'username', 'display_name', 'created_at', 'role']))
            + (new ProfileMedia($this->app))->urls($this->app->user);
    }
}
