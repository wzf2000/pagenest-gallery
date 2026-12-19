<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\ProfileMedia;
use Gallery\AccountRecovery;

final class ProfileModule
{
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
        $query = $this->app->db->prepare('SELECT id, username, display_name, bio, website, created_at, avatar_path, cover_path, profile_private, content_blocked, status FROM users WHERE username = ?');
        $query->execute([$username]);
        $user = $query->fetch();
        if (!$user) {
            $alias = $this->app->db->prepare('SELECT u.id,u.username,u.display_name,u.bio,u.website,u.created_at,u.avatar_path,u.cover_path,u.profile_private,u.content_blocked,u.status FROM username_aliases a JOIN users u ON u.id=a.user_id WHERE a.username=?');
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
        $user['url'] = '/user/' . rawurlencode($user['username']);
        $feedPublic = ($this->app->features['rss_feeds'] ?? false)
            && empty($this->app->config['site']['private'])
            && !((bool) ($user['profile_private'] ?? false))
            && !((bool) ($user['content_blocked'] ?? false))
            && ($user['status'] ?? 'active') === 'active';
        $user['feed_url'] = $feedPublic ? '/user/' . rawurlencode($user['username']) . '/feed.xml' : null;
        $user += (new ProfileMedia($this->app))->urls($user);
        unset($user['avatar_path'], $user['cover_path'], $user['profile_private'], $user['content_blocked'], $user['status']);
        $this->app->json(['user' => $user]);
    }

    private function profile(): array
    {
        return (new AccountRecovery($this->app))->profile($this->app->requireUser()['id']);
    }

    private function update(): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        $allowed = ['display_name', 'bio', 'website'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '只可修改显示名称、简介和个人网站');
        }
        $fields = [];
        foreach ($allowed as $name) {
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
