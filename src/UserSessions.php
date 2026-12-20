<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Active browser session tracking, HMAC hashing, UA parsing, and revocation controls (schema 11). */
final class UserSessions
{
    public const TOUCH_INTERVAL_SECONDS = 300;
    public const MIN_TTL_SECONDS = 604800; // 7 days
    public const REVOKED_RETENTION_SECONDS = 2592000; // 30 days
    private const MAX_USER_AGENT_LENGTH = 255;

    private static ?\WeakMap $tablePresence = null;

    public function __construct(private readonly App $app)
    {
    }

    public static function available(PDO $db): bool
    {
        self::$tablePresence ??= new \WeakMap();
        if (isset(self::$tablePresence[$db])) {
            return self::$tablePresence[$db];
        }
        $exists = (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'")->fetchColumn();
        return self::$tablePresence[$db] = $exists;
    }

    public static function sessionHash(App $app, string $sessionId): string
    {
        $key = $app->config['secret_key'] ?? null;
        if (!is_string($key) || strlen($key) !== 32) {
            throw new \RuntimeException('Session signing key is unavailable.');
        }
        $domainKey = hash_hmac('sha256', 'user-sessions-v1', $key, true);
        return hash_hmac('sha256', $sessionId, $domainKey);
    }

    public static function currentSessionId(): ?string
    {
        if (session_status() !== PHP_SESSION_ACTIVE) {
            return null;
        }
        $id = session_id();
        return is_string($id) && $id !== '' ? $id : null;
    }

    public static function currentSessionHash(App $app): ?string
    {
        $id = self::currentSessionId();
        return $id === null ? null : self::sessionHash($app, $id);
    }

    public static function recordCurrent(App $app, string $userId, ?string $oldSessionHash = null): void
    {
        if (!self::available($app->db)) {
            return;
        }
        $hash = self::currentSessionHash($app);
        if ($hash === null) {
            return;
        }
        $now = $app->now();
        $expiresAt = gmdate('Y-m-d\TH:i:s\Z', time() + self::sessionTtl($app));
        $ip = self::normalizedIp($app);
        $ua = self::normalizedUserAgent();

        if ($oldSessionHash !== null && !hash_equals($oldSessionHash, $hash)) {
            $revokeOld = $app->db->prepare(
                'UPDATE user_sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL'
            );
            $revokeOld->execute([$now, $oldSessionHash]);
        }

        $stmt = $app->db->prepare(
            'INSERT INTO user_sessions (id, user_id, session_hash, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL) '
            . 'ON CONFLICT(session_hash) DO UPDATE SET '
            . 'user_id = excluded.user_id, '
            . 'ip_address = excluded.ip_address, '
            . 'user_agent = excluded.user_agent, '
            . 'created_at = excluded.created_at, '
            . 'last_seen_at = excluded.last_seen_at, '
            . 'expires_at = excluded.expires_at, '
            . 'revoked_at = NULL'
        );
        $stmt->execute([$app->id(), $userId, $hash, $ip, $ua, $now, $now, $expiresAt]);
    }

    /**
     * Validates the current browser session against user_sessions.
     * Lazily backfills valid legacy sessions and throttles last_seen_at writes to once per 5 minutes.
     */
    public static function validateAndTouch(App $app, string $userId): bool
    {
        if (!self::available($app->db)) {
            return true;
        }
        $hash = self::currentSessionHash($app);
        if ($hash === null) {
            return false;
        }
        $stmt = $app->db->prepare(
            'SELECT id, user_id, last_seen_at, expires_at, revoked_at FROM user_sessions WHERE session_hash = ? LIMIT 1'
        );
        $stmt->execute([$hash]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$row) {
            self::recordCurrent($app, $userId);
            return true;
        }
        if ((string) $row['user_id'] !== $userId) {
            return false;
        }
        if (is_string($row['revoked_at'] ?? null) && $row['revoked_at'] !== '') {
            return false;
        }
        $nowTs = time();
        $expiresTs = self::parseTimestamp((string) ($row['expires_at'] ?? ''));
        if ($expiresTs === null || $expiresTs <= $nowTs) {
            return false;
        }
        $lastSeenTs = self::parseTimestamp((string) ($row['last_seen_at'] ?? ''));
        if ($lastSeenTs === null || ($nowTs - $lastSeenTs) >= self::TOUCH_INTERVAL_SECONDS) {
            $update = $app->db->prepare(
                'UPDATE user_sessions SET last_seen_at = ?, ip_address = ?, user_agent = ? '
                . 'WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
            );
            $update->execute([
                $app->now(),
                self::normalizedIp($app),
                self::normalizedUserAgent(),
                $row['id'],
                $userId,
            ]);
        }
        return true;
    }

    public static function revokeCurrent(App $app, ?string $userId = null): void
    {
        if (!self::available($app->db)) {
            return;
        }
        $hash = self::currentSessionHash($app);
        if ($hash === null) {
            return;
        }
        $now = $app->now();
        if ($userId !== null) {
            $stmt = $app->db->prepare(
                'UPDATE user_sessions SET revoked_at = ? WHERE session_hash = ? AND user_id = ? AND revoked_at IS NULL'
            );
            $stmt->execute([$now, $hash, $userId]);
            return;
        }
        $stmt = $app->db->prepare(
            'UPDATE user_sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL'
        );
        $stmt->execute([$now, $hash]);
    }

    public static function revokeAllForUser(PDO $db, string $userId, string $now): int
    {
        if (!self::available($db)) {
            return 0;
        }
        $stmt = $db->prepare(
            'UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'
        );
        $stmt->execute([$now, $userId]);
        return $stmt->rowCount();
    }

    public static function purgeExpired(PDO $db, string $now, bool $execute = false): int
    {
        if (!self::available($db)) {
            return 0;
        }
        $nowTs = self::parseTimestamp($now) ?? time();
        $revokedCutoff = gmdate('Y-m-d\TH:i:s\Z', $nowTs - self::REVOKED_RETENTION_SECONDS);
        if (!$execute) {
            $stmt = $db->prepare(
                'SELECT COUNT(*) FROM user_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)'
            );
            $stmt->execute([$now, $revokedCutoff]);
            return (int) $stmt->fetchColumn();
        }
        $stmt = $db->prepare(
            'DELETE FROM user_sessions WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)'
        );
        $stmt->execute([$now, $revokedCutoff]);
        return $stmt->rowCount();
    }

    /** Pure PHP User-Agent parser (zero external libraries). */
    public static function parseUserAgent(string $ua): array
    {
        $clean = trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $ua));
        $os = 'Unknown';
        if ($clean !== '') {
            if (preg_match('/(?:iPhone|iPad|iPod|CPU (?:iPhone )?OS\s+\d)/i', $clean) === 1) {
                $os = 'iOS';
            } elseif (preg_match('/Android/i', $clean) === 1) {
                $os = 'Android';
            } elseif (preg_match('/(?:Windows NT|Win64|Win32|Windows)/i', $clean) === 1) {
                $os = 'Windows';
            } elseif (preg_match('/(?:Macintosh|Mac OS X|macOS)/i', $clean) === 1) {
                $os = 'macOS';
            } elseif (preg_match('/(?:Linux|X11|Ubuntu|Fedora|Debian)/i', $clean) === 1) {
                $os = 'Linux';
            }
        }

        $browser = 'Unknown';
        if ($clean !== '') {
            if (preg_match('#(?:Edg|EdgA|EdgiOS|Edge)/#i', $clean) === 1) {
                $browser = 'Edge';
            } elseif (preg_match('#(?:Firefox|FxiOS)/#i', $clean) === 1) {
                $browser = 'Firefox';
            } elseif (preg_match('#(?:Chrome|CriOS)/#i', $clean) === 1) {
                $browser = 'Chrome';
            } elseif (preg_match('#Safari/#i', $clean) === 1) {
                $browser = 'Safari';
            }
        }

        if ($browser !== 'Unknown' && $os !== 'Unknown') {
            $deviceLabel = $browser . ' · ' . $os;
        } elseif ($browser !== 'Unknown') {
            $deviceLabel = $browser;
        } elseif ($os !== 'Unknown') {
            $deviceLabel = $os;
        } else {
            $deviceLabel = 'Unknown';
        }

        return [
            'os' => $os,
            'browser' => $browser,
            'device_label' => $deviceLabel,
        ];
    }

    public function listActive(string $userId): array
    {
        if (!self::available($this->app->db)) {
            return ['items' => [], 'active_api_keys_count' => $this->activeApiKeysCount($userId)];
        }
        $now = $this->app->now();
        $currentHash = self::currentSessionHash($this->app);

        $stmt = $this->app->db->prepare(
            'SELECT id, session_hash, ip_address, user_agent, created_at, last_seen_at, expires_at '
            . 'FROM user_sessions '
            . 'WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? '
            . 'ORDER BY last_seen_at DESC, created_at DESC'
        );
        $stmt->execute([$userId, $now]);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $items = [];
        foreach ($rows as $row) {
            $ua = (string) ($row['user_agent'] ?? '');
            $parsed = self::parseUserAgent($ua);
            $isCurrent = $currentHash !== null && hash_equals($currentHash, (string) $row['session_hash']);
            $items[] = [
                'id' => (string) $row['id'],
                'device_label' => $parsed['device_label'],
                'os' => $parsed['os'],
                'browser' => $parsed['browser'],
                'ip_address' => (string) ($row['ip_address'] ?? ''),
                'user_agent' => $ua,
                'created_at' => (string) $row['created_at'],
                'last_seen_at' => (string) $row['last_seen_at'],
                'expires_at' => (string) $row['expires_at'],
                'is_current' => $isCurrent,
            ];
        }

        usort($items, static function (array $a, array $b): int {
            if ($a['is_current'] !== $b['is_current']) {
                return $a['is_current'] ? -1 : 1;
            }
            $cmp = strcmp($b['last_seen_at'], $a['last_seen_at']);
            if ($cmp !== 0) {
                return $cmp;
            }
            return strcmp($b['created_at'], $a['created_at']);
        });

        return [
            'items' => $items,
            'active_api_keys_count' => $this->activeApiKeysCount($userId),
        ];
    }

    public function revokeOne(array $user, string $sessionId): array
    {
        if (!self::available($this->app->db)) {
            throw new HttpError(404, '未找到该设备会话');
        }
        $now = $this->app->now();
        $currentHash = self::currentSessionHash($this->app);

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $stmt = $this->app->db->prepare(
                'SELECT id, session_hash, revoked_at FROM user_sessions WHERE id = ? AND user_id = ? LIMIT 1'
            );
            $stmt->execute([$sessionId, $user['id']]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            $stmt->closeCursor();
            if (!$row || (is_string($row['revoked_at'] ?? null) && $row['revoked_at'] !== '')) {
                throw new HttpError(404, '未找到该设备会话');
            }
            $isCurrent = $currentHash !== null && hash_equals($currentHash, (string) $row['session_hash']);
            $upd = $this->app->db->prepare(
                'UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
            );
            $upd->execute([$now, $sessionId, $user['id']]);
            if ($upd->rowCount() !== 1) {
                throw new HttpError(404, '未找到该设备会话');
            }
            AuditLog::record($this->app, 'session.revoke', 'user_session', $sessionId, [
                'is_current' => $isCurrent,
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        if ($isCurrent) {
            $_SESSION = [];
            if (!session_regenerate_id(true)) {
                throw new \RuntimeException('Unable to rotate browser session.');
            }
            $_SESSION['csrf'] = bin2hex(random_bytes(32));
            $this->app->user = null;
            return ['ok' => true, 'signed_out' => true, 'csrf' => $_SESSION['csrf']];
        }

        return ['ok' => true, 'signed_out' => false];
    }

    public function revokeOthers(array $user): array
    {
        if (!self::available($this->app->db)) {
            return ['ok' => true, 'revoked_count' => 0];
        }
        $currentHash = self::currentSessionHash($this->app);
        if ($currentHash === null) {
            throw new HttpError(401, '请先登录');
        }
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $stmt = $this->app->db->prepare(
                'UPDATE user_sessions SET revoked_at = ? '
                . 'WHERE user_id = ? AND revoked_at IS NULL AND session_hash <> ?'
            );
            $stmt->execute([$now, $user['id'], $currentHash]);
            $revokedCount = $stmt->rowCount();
            AuditLog::record($this->app, 'session.revoke_others', 'user', (string) $user['id'], [
                'revoked_count' => $revokedCount,
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        return ['ok' => true, 'revoked_count' => $revokedCount];
    }

    public function revokeAllApiKeys(array $user): array
    {
        $this->app->requireFeature('api_keys');
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $stmt = $this->app->db->prepare('DELETE FROM api_keys WHERE user_id = ?');
            $stmt->execute([$user['id']]);
            $revokedCount = $stmt->rowCount();
            AuditLog::record($this->app, 'api_key.revoke_all', 'user', (string) $user['id'], [
                'revoked_count' => $revokedCount,
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        return ['ok' => true, 'revoked_count' => $revokedCount];
    }

    private function activeApiKeysCount(string $userId): int
    {
        if (!($this->app->features['api_keys'] ?? false)) {
            return 0;
        }
        $stmt = $this->app->db->prepare(
            "SELECT COUNT(*) FROM api_keys WHERE user_id = ? AND (expires_at IS NULL OR expires_at = '' OR expires_at > ?)"
        );
        $stmt->execute([$userId, $this->app->now()]);
        return (int) $stmt->fetchColumn();
    }

    private static function sessionTtl(App $app): int
    {
        $configured = (int) ($app->config['session_ttl_seconds'] ?? 0);
        $iniLifetime = (int) ini_get('session.gc_maxlifetime');
        return max(self::MIN_TTL_SECONDS, $configured, $iniLifetime);
    }

    private static function normalizedIp(App $app): string
    {
        if (PHP_SAPI === 'cli') {
            return 'cli';
        }
        return mb_substr($app->clientAddress(), 0, 64, 'UTF-8');
    }

    private static function normalizedUserAgent(): string
    {
        $raw = $_SERVER['HTTP_USER_AGENT'] ?? '';
        if (!is_string($raw)) {
            return '';
        }
        $clean = trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $raw));
        if (!mb_check_encoding($clean, 'UTF-8')) {
            $clean = mb_convert_encoding($clean, 'UTF-8', 'UTF-8');
        }
        return mb_substr($clean, 0, self::MAX_USER_AGENT_LENGTH, 'UTF-8');
    }

    private static function parseTimestamp(string $iso): ?int
    {
        if ($iso === '') {
            return null;
        }
        try {
            $dt = new \DateTimeImmutable($iso);
            return $dt->getTimestamp();
        } catch (\Throwable) {
            return null;
        }
    }
}
