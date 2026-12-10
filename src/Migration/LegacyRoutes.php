<?php
declare(strict_types=1);

namespace Gallery\Migration;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\HttpError;
use Gallery\MediaPolicy;

/** Explicit, offline-imported aliases. No legacy salts or path guessing at runtime. */
final class LegacyRoutes
{
    public function __construct(private readonly App $app)
    {
    }

    /**
     * Aliases use decoded, UTF-8 paths. Decode once; encoded separators, dot
     * segments and ambiguous double-encoding never become alternate spellings.
     */
    public static function normalizePath(string $path): ?string
    {
        if ($path === '' || strlen($path) > 4096 || $path[0] !== '/'
            || preg_match('/%(?![A-Fa-f0-9]{2})/', $path)
            || preg_match('/%(?:2f|5c)/i', $path)) {
            return null;
        }
        $decoded = rawurldecode($path);
        if (!mb_check_encoding($decoded, 'UTF-8') || preg_match('/[\x00-\x1F\x7F\\\\]/', $decoded)
            || preg_match('/%[A-Fa-f0-9]{2}/', $decoded) || str_contains($decoded, '//')) {
            return null;
        }
        $decoded = rtrim($decoded, '/') ?: '/';
        foreach (explode('/', substr($decoded, 1)) as $part) {
            if ($part === '.' || $part === '..') return null;
        }
        return $decoded;
    }

    public function lookup(string $path): ?array
    {
        $canonical = self::normalizePath($path);
        if ($canonical === null || $canonical === '/' || self::reserved($canonical)) return null;
        // Databases created before the optional migration feature need no
        // aliases; absence must not disrupt an ordinary independent install.
        if (!$this->app->db->query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_aliases'")->fetchColumn()) {
            return null;
        }
        $query = $this->app->db->prepare('SELECT kind, target_id, variant FROM legacy_aliases WHERE path = ?');
        $query->execute([$canonical]);
        $alias = $query->fetch();
        if (!$alias && preg_match('#^/(image|album)/[^/]+\.([A-Za-z0-9]{1,128})$#D', $canonical, $parts)) {
            // Titles may change over time. Only an explicitly recorded bare
            // public ID grants a historical slug the same mapping; no salt,
            // numeric-ID decoding or target guessing is used here.
            $query->execute(['/' . $parts[1] . '/' . $parts[2]]);
            $candidate = $query->fetch();
            if ($candidate && $candidate['kind'] === $parts[1]) $alias = $candidate;
        }
        if (!$alias) return null;
        if (!in_array($alias['kind'], ['image', 'album', 'user', 'media'], true)
            || !is_string($alias['target_id']) || !preg_match('/^[a-f0-9]{20}$/D', $alias['target_id'])
            || ($alias['kind'] === 'media' && !in_array($alias['variant'], ['original', 'thumb', 'medium', 'frame'], true))) {
            throw new HttpError(404, '未找到该页面或媒体');
        }
        return $alias;
    }

    public function mediaPath(array $alias): string
    {
        return '/media/' . $alias['target_id'] . '/' . $alias['variant'];
    }

    /** Page aliases check the same ACL before revealing their new target. */
    public function redirect(string $method, array $alias): void
    {
        if (!in_array($method, ['GET', 'HEAD'], true)) {
            throw new HttpError(405, '旧链接仅支持 GET 或 HEAD 请求');
        }
        $id = $alias['target_id'];
        if ($alias['kind'] === 'image') {
            $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
            $query->execute([$id]);
            $row = $query->fetch();
            if (!$row || !$this->app->imageVisible($row)) throw new HttpError(404, '未找到该图片');
            $target = '/image/' . $id;
        } elseif ($alias['kind'] === 'album') {
            $this->app->requireFeature('albums');
            $query = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
            $query->execute([$id]);
            $row = $query->fetch();
            if (!$row) throw new HttpError(404, '未找到该相册');
            $access = (new AlbumAccess($this->app))->inspect($row);
            // A known password album may show its existing minimal unlock
            // prompt; locked ancestors and private nodes remain undisclosed.
            if (!$access['allowed'] && !($access['locked'] && $access['unlock_album_id'] === $id)) {
                throw new HttpError(404, '未找到该相册');
            }
            $target = '/album/' . $id;
        } else {
            $this->app->requireFeature('accounts');
            $query = $this->app->db->prepare('SELECT id, username, profile_private, content_blocked FROM users WHERE id = ?');
            $query->execute([$id]);
            $user = $query->fetch();
            $username = $user['username'] ?? null;
            if (!$user || !(new MediaPolicy($this->app))->profileVisible($user)
                || !is_string($username) || !preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $username)) {
                throw new HttpError(404, '未找到该用户');
            }
            $target = '/user/' . rawurlencode($username);
            if ($alias['variant'] === 'albums') $target .= '/albums';
        }
        // Query parameters are not carried into native routes: only explicitly
        // mapped paths carry compatibility. In particular no deletion token is
        // interpreted as a mutation or passed to a new route.
        header('Location: ' . $target, true, 302);
    }

    private static function reserved(string $path): bool
    {
        foreach (['/api', '/media', '/assets', '/auth', '/profile-media'] as $prefix) {
            if ($path === $prefix || str_starts_with($path, $prefix . '/')) return true;
        }
        if ($path === '/oembed') return true;
        // Native pages always win over legacy usernames or imported aliases.
        // This also prevents an alias accidentally redirecting to itself.
        return (bool) preg_match('#^/(?:explore(?:/recent|/albums|/tags|/categories)?|search/(?:images|albums|users)|upload|login|signup|api-v1|plugin|account/(?:password-forgot|password-reset|email-confirm|email-pending|two-factor)|settings/(?:api|modules|profile|password|connections|security|media|storage)|user/[A-Za-z0-9_-]{3,32}(?:/albums)?|mine|albums|trash|modules|image/[a-f0-9]{20}|album/[a-f0-9]{20}|tag/[a-f0-9]{20}|category/[a-f0-9]{20}|manage(?:/[a-z-]+)?|page/[a-z0-9-]{1,80})?$#D', $path);
    }
}
