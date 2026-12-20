<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\HttpError;
use Gallery\MediaDetails;
use Gallery\MediaPolicy;
use Gallery\SiteRoutes;
use Gallery\Storage\StorageManager;
use Gallery\VisibleImages;
use PDO;

/**
 * Public Atom 1.0 discovery feeds (GET /feed.xml, GET /user/:username/feed.xml).
 *
 * Security & privacy boundaries:
 * - Returns 403 when `rss_feeds` is disabled.
 * - Returns 404 in private-site mode (`APP_SITE_PRIVATE=1`) or for private/blocked/inactive users.
 * - Output is strictly anonymous/session-independent so `Cache-Control: public, max-age=60`
 *   never leaks private, unlisted, sensitive, pending, expired, deleted, or locked-album items.
 * - GPS coordinates and EXIF payloads are never selected or emitted.
 */
final class FeedModule
{
    private const MAX_ITEMS = 50;
    private const CANDIDATE_LIMIT = 150;

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        $isSiteFeed = $path === '/feed.xml';
        $userMatch = !$isSiteFeed && preg_match('#^/user/([A-Za-z0-9_-]{3,32})/feed\.xml$#D', $path, $um) === 1;
        if (!$isSiteFeed && !$userMatch) {
            return false;
        }

        $this->app->requireFeature('rss_feeds');
        if (!in_array($method, ['GET', 'HEAD'], true)) {
            throw new HttpError(405, '订阅源仅支持 GET 或 HEAD 请求');
        }
        if (!empty($this->app->config['site']['private'])) {
            throw new HttpError(404, '未找到该订阅源');
        }

        $profile = null;
        if ($userMatch) {
            if (!($this->app->features['accounts'] ?? false)) {
                throw new HttpError(404, '未找到该用户订阅源');
            }
            $profile = $this->loadPublicProfile($um[1]);
            if ($profile === null) {
                throw new HttpError(404, '未找到该用户订阅源');
            }
        }

        $xml = $this->renderAtomFeed($profile);
        $etag = 'W/"' . substr(hash('sha256', $xml), 0, 24) . '"';

        header('Content-Type: application/atom+xml; charset=utf-8');
        header('Cache-Control: public, max-age=60');
        header('ETag: ' . $etag);
        header('X-Content-Type-Options: nosniff');

        $ifNoneMatch = $_SERVER['HTTP_IF_NONE_MATCH'] ?? '';
        if (is_string($ifNoneMatch) && self::etagMatches($ifNoneMatch, $etag)) {
            http_response_code(304);
            return true;
        }

        http_response_code(200);
        if ($method !== 'HEAD') {
            echo $xml;
        }
        return true;
    }

    private function loadPublicProfile(string $username): ?array
    {
        $stmt = $this->app->db->prepare(
            'SELECT id, username, display_name, bio, profile_private, content_blocked, status '
            . 'FROM users WHERE username = ?'
        );
        $stmt->execute([$username]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$row) {
            return null;
        }
        if ((bool) ($row['profile_private'] ?? false)
            || (bool) ($row['content_blocked'] ?? false)
            || ($row['status'] ?? '') !== 'active') {
            return null;
        }
        return $row;
    }

    private function renderAtomFeed(?array $profile): string
    {
        $base = rtrim($this->app->baseUrl(), '/');
        $site = $this->app->publicSite();
        $siteName = trim((string) ($site['name'] ?? 'PageNest Gallery')) ?: 'PageNest Gallery';
        $siteRoutes = new SiteRoutes($this->app);
        $storage = new StorageManager($this->app);

        $rows = $this->fetchPublicEntries($profile);

        if ($profile !== null) {
            $displayName = trim((string) ($profile['display_name'] ?? '')) ?: (string) $profile['username'];
            $feedUrl = $base . '/user/' . rawurlencode((string) $profile['username']) . '/feed.xml';
            $altUrl = $base . $siteRoutes->viewer('user', (string) $profile['username']);
            $feedTitle = $displayName . ' — ' . $siteName;
            $bio = trim((string) ($profile['bio'] ?? ''));
            $feedSubtitle = $bio !== '' ? mb_substr($bio, 0, 280, 'UTF-8') : ($displayName . ' (@' . $profile['username'] . ')');
        } else {
            $feedUrl = $base . '/feed.xml';
            $altUrl = $base . '/explore/recent';
            $feedTitle = $siteName;
            $desc = trim((string) ($site['home_description'] ?? ''));
            $feedSubtitle = $desc !== '' ? mb_substr($desc, 0, 280, 'UTF-8') : 'Public media feed';
        }

        $updatedAt = $this->app->now();
        if ($rows !== []) {
            $latestTs = 0;
            foreach ($rows as $row) {
                $ts = self::parseTimestamp($row['updated_at'] ?? ($row['created_at'] ?? null));
                if ($ts > $latestTs) {
                    $latestTs = $ts;
                }
            }
            if ($latestTs > 0) {
                $updatedAt = gmdate('Y-m-d\TH:i:s\Z', $latestTs);
            }
        }

        $lines = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<feed xmlns="http://www.w3.org/2005/Atom">',
            '  <id>' . self::xmlText($feedUrl) . '</id>',
            '  <title>' . self::xmlText($feedTitle) . '</title>',
            '  <subtitle>' . self::xmlText($feedSubtitle) . '</subtitle>',
            '  <link rel="self" type="application/atom+xml" href="' . self::xmlText($feedUrl) . '"/>',
            '  <link rel="alternate" type="text/html" href="' . self::xmlText($altUrl) . '"/>',
            '  <updated>' . self::xmlText($updatedAt) . '</updated>',
            '  <generator>PageNest Gallery</generator>',
        ];

        $ownerCache = [];
        foreach ($rows as $row) {
            $id = (string) $row['id'];
            $encodedId = rawurlencode($id);
            $rawTitle = trim((string) ($row['title'] ?? ''));
            if ($rawTitle === '') {
                $rawTitle = trim((string) ($row['filename'] ?? '')) ?: $id;
            }

            $entryId = $base . '/image/' . $encodedId;
            $viewerUrl = $base . $siteRoutes->viewer('image', $id, $rawTitle);
            $enclosureUrl = $base . '/media/' . $encodedId . '/medium';
            $enclosureMime = $this->mediumMime($row);
            $enclosureLength = $this->mediumLength($storage, $row);

            $published = self::normalizeTimestamp($row['created_at'] ?? null, $updatedAt);
            $entryUpdated = self::normalizeTimestamp($row['updated_at'] ?? ($row['created_at'] ?? null), $published);
            $summary = $this->buildSummary($row);

            $lines[] = '  <entry>';
            $lines[] = '    <id>' . self::xmlText($entryId) . '</id>';
            $lines[] = '    <title>' . self::xmlText($rawTitle) . '</title>';
            $lines[] = '    <link rel="alternate" type="text/html" href="' . self::xmlText($viewerUrl) . '"/>';
            $lines[] = '    <link rel="enclosure" type="' . self::xmlText($enclosureMime) . '" length="' . $enclosureLength . '" href="' . self::xmlText($enclosureUrl) . '"/>';
            $lines[] = '    <published>' . self::xmlText($published) . '</published>';
            $lines[] = '    <updated>' . self::xmlText($entryUpdated) . '</updated>';

            $ownerId = $row['user_id'] ?? null;
            if (is_string($ownerId) && $ownerId !== '' && ($this->app->features['accounts'] ?? false)) {
                if (!array_key_exists($ownerId, $ownerCache)) {
                    $ownerStmt = $this->app->db->prepare(
                        'SELECT username, display_name, profile_private, content_blocked, status FROM users WHERE id = ?'
                    );
                    $ownerStmt->execute([$ownerId]);
                    $ownerCache[$ownerId] = $ownerStmt->fetch(PDO::FETCH_ASSOC) ?: null;
                    $ownerStmt->closeCursor();
                }
                $owner = $ownerCache[$ownerId];
                if ($owner !== null
                    && !((bool) ($owner['profile_private'] ?? false))
                    && !((bool) ($owner['content_blocked'] ?? false))
                    && ($owner['status'] ?? '') === 'active') {
                    $authorName = trim((string) ($owner['display_name'] ?? '')) ?: (string) $owner['username'];
                    $authorUri = $base . $siteRoutes->viewer('user', (string) $owner['username']);
                    $lines[] = '    <author>';
                    $lines[] = '      <name>' . self::xmlText($authorName) . '</name>';
                    $lines[] = '      <uri>' . self::xmlText($authorUri) . '</uri>';
                    $lines[] = '    </author>';
                }
            }

            $lines[] = '    <summary>' . self::xmlText($summary) . '</summary>';
            $licenseLabel = MediaDetails::licenseLabel((string) ($row['license'] ?? ''));
            if ($licenseLabel !== '') {
                $lines[] = '    <rights>' . self::xmlText($licenseLabel) . '</rights>';
            }
            $lines[] = '  </entry>';
        }

        $lines[] = '</feed>';
        return implode("\n", $lines) . "\n";
    }

    /** @return list<array<string, mixed>> */
    private function fetchPublicEntries(?array $profile): array
    {
        // Reuse VisibleImages so gallery_expiry_visible() and album discovery predicates apply,
        // then layer session-independent public/non-sensitive/active-owner guards on top.
        $visibility = new VisibleImages($this->app);
        [$visSql, $visParams] = $visibility->predicate('i', true);

        $publicAlbumIds = $this->strictPublicAlbumIds();
        $albumClause = $publicAlbumIds === []
            ? "(i.album_id IS NULL OR i.album_id = '')"
            : "(i.album_id IS NULL OR i.album_id = '' OR i.album_id IN ("
                . implode(',', array_map($this->app->db->quote(...), $publicAlbumIds))
                . '))';

        $clauses = [
            '(' . $visSql . ')',
            "i.visibility = 'public'",
            "i.moderation_status = 'approved'",
            'i.deleted_at IS NULL',
            'i.sensitive = 0',
            '(i.expires_at IS NULL OR gallery_expiry_visible(i.expires_at) = 1)',
            "(i.user_id IS NULL OR i.user_id = '' OR EXISTS ("
                . "SELECT 1 FROM users fo WHERE fo.id = i.user_id AND fo.content_blocked = 0 AND fo.status = 'active'"
                . '))',
            $albumClause,
        ];
        $params = $visParams;

        if ($profile !== null) {
            $clauses[] = 'i.user_id = ?';
            $params[] = $profile['id'];
        }

        // Deliberately omit gps_lat, gps_lng, and exif_json from the SELECT list.
        $sql = 'SELECT i.id, i.user_id, i.album_id, i.title, i.description, i.filename, i.mime, '
            . 'i.extension, i.width, i.height, i.size, i.visibility, i.moderation_status, '
            . 'i.sensitive, i.deleted_at, i.expires_at, i.medium_path, i.storage_profile, i.license, '
            . 'i.created_at, i.updated_at '
            . 'FROM images i WHERE ' . implode(' AND ', $clauses)
            . ' ORDER BY i.created_at DESC, i.id DESC LIMIT ' . self::CANDIDATE_LIMIT;

        $stmt = $this->app->db->prepare($sql);
        $stmt->execute($params);
        $publicAlbumSet = array_fill_keys($publicAlbumIds, true);
        $items = [];
        while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
            if (($row['visibility'] ?? '') !== 'public'
                || ($row['moderation_status'] ?? '') !== 'approved'
                || ($row['deleted_at'] ?? null) !== null
                || (int) ($row['sensitive'] ?? 0) !== 0
                || !MediaPolicy::expiryVisible($row['expires_at'] ?? null)) {
                continue;
            }
            $albumId = $row['album_id'] ?? null;
            if (is_string($albumId) && $albumId !== '' && !isset($publicAlbumSet[$albumId])) {
                continue;
            }
            $items[] = $row;
            if (count($items) >= self::MAX_ITEMS) {
                break;
            }
        }
        $stmt->closeCursor();
        return $items;
    }

    /**
     * Strictly anonymous album allowlist: every ancestor must be public, password-free,
     * and owned by an active, unblocked account (no owner/manager session bypass).
     *
     * @return list<string>
     */
    private function strictPublicAlbumIds(): array
    {
        $albumsById = [];
        $rows = $this->app->db->query('SELECT id, user_id, parent_id, visibility, password_hash FROM albums')->fetchAll(PDO::FETCH_ASSOC);
        foreach ($rows as $row) {
            $albumsById[(string) $row['id']] = $row;
        }
        if ($albumsById === []) {
            return [];
        }

        $ownerState = [];
        foreach ($this->app->db->query('SELECT id, status, content_blocked FROM users')->fetchAll(PDO::FETCH_ASSOC) as $u) {
            $ownerState[(string) $u['id']] = ($u['status'] ?? '') === 'active' && !((bool) ($u['content_blocked'] ?? false));
        }

        $allowed = [];
        foreach ($albumsById as $id => $album) {
            $cur = $album;
            $seen = [];
            $depth = 0;
            $ok = true;
            while (true) {
                $curId = (string) ($cur['id'] ?? '');
                if ($curId === '' || isset($seen[$curId]) || $depth >= AlbumAccess::MAX_DEPTH) {
                    $ok = false;
                    break;
                }
                $seen[$curId] = true;
                $depth++;

                if (($cur['visibility'] ?? 'private') !== 'public' || !empty($cur['password_hash'])) {
                    $ok = false;
                    break;
                }
                $ownerId = (string) ($cur['user_id'] ?? '');
                if ($ownerId === '' || !($ownerState[$ownerId] ?? false)) {
                    $ok = false;
                    break;
                }

                $parentId = $cur['parent_id'] ?? null;
                if ($parentId === null || $parentId === '') {
                    break;
                }
                $parentKey = (string) $parentId;
                if (!isset($albumsById[$parentKey])) {
                    $ok = false;
                    break;
                }
                $cur = $albumsById[$parentKey];
            }
            if ($ok) {
                $allowed[] = $id;
            }
        }
        return $allowed;
    }

    private function mediumMime(array $row): string
    {
        try {
            return StorageManager::variantMime($row, 'medium');
        } catch (\Throwable) {
            $ext = strtolower(pathinfo((string) ($row['medium_path'] ?? ''), PATHINFO_EXTENSION));
            return $ext === 'webp' ? 'image/webp' : 'image/png';
        }
    }

    private function mediumLength(StorageManager $storage, array $row): int
    {
        $profileId = (string) ($row['storage_profile'] ?? 'local');
        if ($profileId === 'local') {
            try {
                $path = $storage->localPath((string) ($row['medium_path'] ?? ''));
                $size = @filesize($path);
                if (is_int($size) && $size >= 0) {
                    return $size;
                }
            } catch (\Throwable) {
                // Fall back to recorded image byte count below.
            }
        }
        return max(0, (int) ($row['size'] ?? 0));
    }

    private function buildSummary(array $row): string
    {
        $description = trim((string) ($row['description'] ?? ''));
        if ($description !== '') {
            return mb_substr($description, 0, 500, 'UTF-8');
        }
        $dims = max(0, (int) ($row['width'] ?? 0)) . '×' . max(0, (int) ($row['height'] ?? 0));
        $ext = strtoupper(trim((string) ($row['extension'] ?? '')));
        return $ext !== '' ? ($dims . ' · ' . $ext) : $dims;
    }

    private static function xmlText(string $value): string
    {
        $value = preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F]/', '', $value) ?? '';
        $escaped = htmlspecialchars($value, ENT_QUOTES | ENT_XML1 | ENT_SUBSTITUTE, 'UTF-8');
        return preg_replace('/[^\x{9}\x{A}\x{D}\x{20}-\x{D7FF}\x{E000}-\x{FFFD}\x{10000}-\x{10FFFF}]/u', '', $escaped) ?? '';
    }

    private static function parseTimestamp(mixed $raw): int
    {
        if (!is_string($raw) || trim($raw) === '') {
            return 0;
        }
        $ts = strtotime($raw);
        return $ts === false ? 0 : $ts;
    }

    private static function normalizeTimestamp(mixed $raw, string $fallback): string
    {
        $ts = self::parseTimestamp($raw);
        return $ts > 0 ? gmdate('Y-m-d\TH:i:s\Z', $ts) : $fallback;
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
}
