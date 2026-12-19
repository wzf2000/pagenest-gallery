<?php
declare(strict_types=1);

namespace Gallery;

/** Rebuild only a derived aggregate snapshot; content, permissions and objects are immutable here. */
final class StatsRepair
{
    private const KEY = 'maintenance.aggregate_counts';
    private const FIELDS = ['users', 'active_users', 'albums', 'images', 'bytes', 'pending', 'expired', 'pending_cleanup'];

    public function __construct(private readonly App $app)
    {
    }

    private function totals(): array
    {
        $db = $this->app->db;
        $users = $db->query("SELECT COUNT(*) AS users,COALESCE(SUM(status='active'),0) AS active_users FROM users")->fetch();
        $media = $db->prepare("SELECT COUNT(*) AS images,COALESCE(SUM(size),0) AS bytes,COALESCE(SUM(moderation_status='pending'),0) AS pending,COALESCE(SUM(expires_at IS NOT NULL AND expires_at<=?),0) AS expired FROM images WHERE deleted_at IS NULL");
        $media->execute([$this->app->now()]);
        $images = $media->fetch();
        return ['users' => (int) $users['users'], 'active_users' => (int) $users['active_users'],
            'albums' => (int) $db->query('SELECT COUNT(*) FROM albums')->fetchColumn(),
            'images' => (int) $images['images'], 'bytes' => (int) $images['bytes'],
            'pending' => (int) $images['pending'], 'expired' => (int) $images['expired'],
            'pending_cleanup' => (int) $db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn()];
    }

    public function inspect(): array
    {
        Roles::requireAdmin($this->app);
        $owned = !$this->app->db->inTransaction();
        if ($owned) $this->app->db->beginTransaction();
        try {
            $result = $this->snapshot();
            if ($owned) $this->app->db->commit();
            return $result;
        } catch (\Throwable $error) {
            if ($owned && $this->app->db->inTransaction()) $this->app->db->rollBack();
            throw $error;
        }
    }

    private function snapshot(): array
    {
        $totals = $this->totals();
        $query = $this->app->db->prepare('SELECT value FROM site_settings WHERE name=?');
        $query->execute([self::KEY]);
        $raw = $query->fetchColumn();
        $cached = null;
        $cachedAt = null;
        if (is_string($raw)) {
            $value = json_decode($raw, true);
            if (is_array($value) && is_array($value['totals'] ?? null)
                && is_string($value['updated_at'] ?? null)
                && preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/D', $value['updated_at'])
                && array_keys($value['totals']) === self::FIELDS
                && count(array_filter($value['totals'], static fn ($v): bool => is_int($v) && $v >= 0)) === count(self::FIELDS)) {
                $cached = $value['totals'];
                $cachedAt = $value['updated_at'];
            }
        }
        $mismatches = [];
        foreach ($totals as $field => $value) {
            if ($cached === null || ($cached[$field] ?? null) !== $value) $mismatches[] = $field;
        }
        return ['totals' => $totals, 'cached' => $cached, 'cached_at' => $cachedAt,
            'needs_rebuild' => $mismatches !== [], 'mismatched_fields' => $mismatches,
            'checked_at' => $this->app->now(), 'writes_performed' => false,
            'content_modified' => false, 'cloud_objects_modified' => false,
            'scope' => 'aggregate_snapshot_only'];
    }

    public function rebuild(bool $execute): array
    {
        Roles::requireAdmin($this->app);
        if (!$execute) return $this->inspect() + ['execute' => false];
        $db = $this->app->db;
        $db->exec('BEGIN IMMEDIATE');
        try {
            $before = $this->snapshot();
            $query = $db->prepare('INSERT INTO site_settings(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
            $query->execute([self::KEY, json_encode(['totals' => $before['totals'], 'updated_at' => $this->app->now()], JSON_THROW_ON_ERROR)]);
            $after = $this->snapshot();
            $db->exec('COMMIT');
            $after['writes_performed'] = true;
            $after['execute'] = true;
            return $after;
        } catch (\Throwable $error) {
            $db->exec('ROLLBACK');
            throw $error;
        }
    }
}
