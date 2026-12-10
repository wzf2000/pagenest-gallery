<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Per-user and site-default storage quota accounting and atomic enforcement. */
final class StorageQuota
{
    public const MAX_QUOTA_BYTES = 109951162777600; // 100 TiB

    public static function defaultQuotaBytes(App $app): ?int
    {
        $stmt = $app->db->query("SELECT value FROM site_settings WHERE name = 'default_quota_bytes'");
        $raw = $stmt->fetchColumn();
        if (is_string($raw)) {
            $decoded = json_decode($raw, true);
            if ($decoded === null) {
                return null;
            }
            if (is_int($decoded) && $decoded >= 0) {
                return min(self::MAX_QUOTA_BYTES, $decoded);
            }
        }
        $fallback = $app->config['policy']['default_quota_bytes'] ?? null;
        return is_int($fallback) && $fallback >= 0 ? min(self::MAX_QUOTA_BYTES, $fallback) : null;
    }

    public static function userQuotaOverride(App $app, string $userId): ?int
    {
        $stmt = $app->db->prepare('SELECT quota_bytes FROM users WHERE id = ?');
        $stmt->execute([$userId]);
        $val = $stmt->fetchColumn();
        if ($val === false || $val === null) {
            return null;
        }
        return max(0, min(self::MAX_QUOTA_BYTES, (int) $val));
    }

    /** @return array{limit_bytes:?int,source:string} */
    public static function resolveLimit(?int $userQuota, ?int $defaultQuota): array
    {
        if ($userQuota !== null) {
            return ['limit_bytes' => $userQuota, 'source' => 'user'];
        }
        if ($defaultQuota !== null) {
            return ['limit_bytes' => $defaultQuota, 'source' => 'site'];
        }
        return ['limit_bytes' => null, 'source' => 'unlimited'];
    }

    public static function pendingChunkBytes(App $app, string $userId): int
    {
        $stmt = $app->db->prepare("SELECT COALESCE(SUM(size), 0) FROM upload_jobs WHERE user_id = ? AND state = 'pending' AND expires_at > ?");
        $stmt->execute([$userId, $app->now()]);
        return (int) $stmt->fetchColumn();
    }

    public static function userUsage(App $app, string $userId, bool $includePendingChunks = false): array
    {
        $defaultQuota = self::defaultQuotaBytes($app);
        $userQuota = self::userQuotaOverride($app, $userId);
        $resolved = self::resolveLimit($userQuota, $defaultQuota);
        $limit = $resolved['limit_bytes'];

        $stmt = $app->db->prepare(
            'SELECT COALESCE(SUM(size), 0) AS total_bytes,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN size ELSE 0 END), 0) AS active_bytes,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN size ELSE 0 END), 0) AS trash_bytes,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END), 0) AS active_images,'
            . ' COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash_images'
            . ' FROM images WHERE user_id = ?'
        );
        $stmt->execute([$userId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
        $used = (int) ($row['total_bytes'] ?? 0);
        $activeBytes = (int) ($row['active_bytes'] ?? 0);
        $trashBytes = (int) ($row['trash_bytes'] ?? 0);
        $pendingChunks = $includePendingChunks ? self::pendingChunkBytes($app, $userId) : 0;

        $remaining = $limit === null ? null : max(0, $limit - $used);
        $percent = null;
        if ($limit !== null) {
            $percent = $limit === 0 ? 100.0 : min(100.0, round(($used / $limit) * 100, 1));
        }

        return [
            'used_bytes' => $used,
            'active_bytes' => $activeBytes,
            'trash_bytes' => $trashBytes,
            'active_images' => (int) ($row['active_images'] ?? 0),
            'trash_images' => (int) ($row['trash_images'] ?? 0),
            'pending_chunk_bytes' => $pendingChunks,
            'user_quota_bytes' => $userQuota,
            'default_quota_bytes' => $defaultQuota,
            'limit_bytes' => $limit,
            'remaining_bytes' => $remaining,
            'usage_percent' => $percent,
            'source' => $resolved['source'],
        ];
    }

    public static function assertAvailable(App $app, ?string $userId, int $additionalBytes, bool $includePendingChunks = false): void
    {
        if ($userId === null || $userId === '') {
            return;
        }
        $usage = self::userUsage($app, $userId, $includePendingChunks);
        $limit = $usage['limit_bytes'];
        if ($limit === null) {
            return;
        }
        $projected = $usage['used_bytes'] + ($includePendingChunks ? $usage['pending_chunk_bytes'] : 0) + max(0, $additionalBytes);
        if ($projected > $limit) {
            throw new HttpError(413, sprintf(
                '个人存储空间配额不足（已用 %s / 上限 %s），请清理回收站或联系管理员扩容',
                self::formatBytes($usage['used_bytes']),
                self::formatBytes($limit)
            ));
        }
    }

    public static function formatBytes(int $bytes): string
    {
        if ($bytes <= 0) {
            return '0 B';
        }
        if ($bytes < 1024) {
            return $bytes . ' B';
        }
        if ($bytes < 1048576) {
            return round($bytes / 1024, 1) . ' KB';
        }
        if ($bytes < 1073741824) {
            return round($bytes / 1048576, 2) . ' MB';
        }
        return round($bytes / 1073741824, 2) . ' GB';
    }
}
