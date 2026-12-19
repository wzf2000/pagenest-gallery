<?php
declare(strict_types=1);

namespace Gallery;

/**
 * Exact, request-local image predicates. Album ACLs are resolved once from their
 * small metadata set, then SQLite counts and pages visible images directly.
 * Nothing is persisted between requests or shared between sessions.
 */
final class VisibleImages
{
    private array $albumIds = [];

    public function __construct(private readonly App $app)
    {
        $app->db->sqliteCreateFunction('gallery_expiry_visible',
            static fn (mixed $expires): int => MediaPolicy::expiryVisible($expires) ? 1 : 0, 1);
    }

    /** @return array{0:string,1:array} */
    public function predicate(string $alias = 'i', bool $discovery = false): array
    {
        if (!preg_match('/^[a-z]+$/D', $alias)) throw new \InvalidArgumentException('Invalid query alias.');
        $uid = $this->app->user['id'] ?? null;
        $manager = !$discovery && $this->app->isManager();
        $parts = [
            "$alias.deleted_at IS NULL",
            "($alias.expires_at IS NULL OR gallery_expiry_visible($alias.expires_at) = 1)",
        ];
        $parts[] = "($alias.user_id IS NULL OR $alias.user_id = '' OR EXISTS (SELECT 1 FROM users visibility_owner WHERE visibility_owner.id = $alias.user_id"
            . ($manager ? ')' : ' AND visibility_owner.content_blocked = 0)') . ')';
        if ($manager) return [implode(' AND ', $parts), []];
        $parameters = [];
        if ($discovery) {
            $parts[] = "$alias.visibility = 'public'";
            $parts[] = "$alias.moderation_status = 'approved'";
            if ((new MediaDetails($this->app))->preferences()['sensitive_mode'] === 'hide') {
                $parts[] = "($alias.sensitive = 0 OR $alias.user_id = ?)";
                $parameters[] = $uid;
            }
        } else {
            $parts[] = "($alias.visibility <> 'private' OR $alias.user_id = ?)";
            $parameters[] = $uid;
            $parts[] = "($alias.moderation_status = 'approved' OR $alias.user_id = ?)";
            $parameters[] = $uid;
        }
        $allowed = $this->allowedAlbumIds($discovery);
        // IDs come from stored rows and are quoted by PDO, not request input.
        // Avoid SQLite's low variable limit on accounts with many albums.
        $membership = $allowed === [] ? '0' : "$alias.album_id IN (" . implode(',', array_map($this->app->db->quote(...), $allowed)) . ')';
        $parts[] = "($alias.album_id IS NULL OR $alias.album_id = '' OR $membership)";
        return [implode(' AND ', $parts), $parameters];
    }

    /** Ordinary album members, plus the restored old opt-in for specific migrated images. */
    public function nonOwnerAlbumMembers(): string
    {
        $ordinary = "i.visibility = 'public'";
        if ($this->app->user === null || (new MediaDetails($this->app))->preferences()['sensitive_mode'] !== 'show') {
            return $ordinary;
        }
        $query = $this->app->db->query("SELECT value FROM site_settings WHERE name = 'migration.sensitive_album_listings'");
        $value = $query->fetchColumn();
        $query->closeCursor();
        if (!is_string($value) || strlen($value) > 4096) {
            return $ordinary;
        }
        $pairs = json_decode($value, true, 4);
        if (!is_array($pairs) || $pairs === [] || array_is_list($pairs) || count($pairs) > 64) {
            return $ordinary;
        }

        $restored = [];
        foreach ($pairs as $image => $album) {
            if (!is_string($image) || !is_string($album)
                || !preg_match('/^[a-f0-9]{20}$/D', $image) || !preg_match('/^[a-f0-9]{20}$/D', $album)) {
                return $ordinary;
            }
            $restored[] = '(i.id = ' . $this->app->db->quote($image)
                . ' AND i.album_id = ' . $this->app->db->quote($album) . ')';
        }
        return "($ordinary OR (a.visibility = 'unlisted' AND i.visibility = 'unlisted' AND i.sensitive = 1 AND i.moderation_status = 'approved' AND ("
            . implode(' OR ', $restored) . ')))';
    }

    public function allowedAlbumIds(bool $discovery): array
    {
        $key = $discovery ? 1 : 0;
        if (isset($this->albumIds[$key])) return $this->albumIds[$key];
        $access = new AlbumAccess($this->app);
        $rows = $this->app->db->query('SELECT * FROM albums')->fetchAll();
        $ids = [];
        foreach ($rows as $album) if ($access->visible($album, $discovery)) $ids[] = $album['id'];
        return $this->albumIds[$key] = $ids;
    }
}
