<?php
declare(strict_types=1);

namespace Gallery;

/** Browser authentication, shared by password and external identity flows. */
final class AuthSession
{
    public static function publicUser(?array $user): ?array
    {
        if ($user === null) return null;
        return array_intersect_key($user, array_flip(['id', 'username', 'display_name', 'created_at', 'role', 'avatar_url', 'cover_url']));
    }

    public static function establish(App $app, array $user, int $version = 0): void
    {
        self::assertLoginAllowed($app, $user, $version);
        $oldSessionHash = UserSessions::currentSessionHash($app);
        $_SESSION = [];
        if (!session_regenerate_id(true)) throw new \RuntimeException('Unable to rotate browser session.');
        $_SESSION['user_id'] = $user['id'];
        $_SESSION['session_version'] = $version;
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
        $app->user = self::publicUser($user);
        UserSessions::recordCurrent($app, (string) $user['id'], $oldSessionHash);
    }

    public static function beginLogin(App $app, array $user, int $version, string $next = '/', string $via = 'password'): array
    {
        self::assertLoginAllowed($app, $user, $version);
        $query = $app->db->prepare('SELECT 1 FROM user_two_factors WHERE user_id = ?');
        $query->execute([$user['id']]);
        if ($query->fetchColumn()) {
            if (is_string($_SESSION['user_id'] ?? null)) {
                UserSessions::revokeCurrent($app);
            }
            $_SESSION = [];
            if (!session_regenerate_id(true)) throw new \RuntimeException('Unable to rotate browser session.');
            $_SESSION['csrf'] = bin2hex(random_bytes(32));
            $_SESSION['pending_2fa'] = ['user_id' => $user['id'], 'session_version' => $version, 'expires_at' => time() + 600, 'next' => self::safeNext($next)];
            if ($via === 'github') $_SESSION['pending_2fa']['github_reauthenticated_at'] = time();
            $app->user = null;
            return ['two_factor_required' => true, 'user' => null, 'csrf' => $_SESSION['csrf'], 'next' => '/account/two-factor'];
        }
        self::establish($app, $user, $version);
        if ($via === 'github') {
            $_SESSION['github_reauthenticated_at'] = time();
            $_SESSION['github_reauthenticated_user'] = $user['id'];
        }
        return ['user' => self::publicUser($user), 'csrf' => $_SESSION['csrf'], 'next' => self::safeNext($next)];
    }

    private static function assertLoginAllowed(App $app, array $user, int $version): void
    {
        $query = $app->db->prepare('SELECT status,email_verified,session_version FROM users WHERE id=?');
        $query->execute([$user['id']]); $row = $query->fetch();
        if (!$row || $row['status'] !== 'active' || (int) $row['email_verified'] !== 1 || (int) $row['session_version'] !== $version) throw new HttpError(403, '请先确认邮箱，或检查账号状态');
    }

    public static function safeNext(mixed $value, string $fallback = '/'): string
    {
        if (!is_string($value) || strlen($value) > 2048) return $fallback;
        $decoded = rawurldecode($value);
        if (!str_starts_with($decoded, '/') || str_starts_with($decoded, '//') || preg_match('/[\\\\\x00-\x20\x7f]/', $decoded)) return $fallback;
        $parts = parse_url($value);
        if ($parts === false || isset($parts['scheme']) || isset($parts['host'])) return $fallback;
        if (preg_match('#^/(?:auth/|api/|login(?:$|[/?])|signup(?:$|[/?])|account/(?:two-factor|password-forgot|password-reset|email-confirm|email-pending))#D', $parts['path'] ?? '')) return $fallback;
        return $value;
    }

    public static function browser(App $app): array
    {
        $app->requireFeature('accounts');
        if ($app->apiAuthenticated) throw new HttpError(400, '此操作需要浏览器登录会话，请勿附带 API 密钥');
        return $app->requireUser();
    }

    public static function rateLimit(App $app, string $name, string $identity, int $maximum, int $window): void
    {
        $now = time(); $bucket = $name . ':' . hash('sha256', $identity);
        $query = $app->db->prepare('INSERT INTO rate_limits(bucket,attempts,window_start) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN window_start<=? THEN 1 ELSE attempts+1 END, window_start=CASE WHEN window_start<=? THEN excluded.window_start ELSE window_start END');
        $query->execute([$bucket, $now, $now - $window, $now - $window]);
        $query = $app->db->prepare('SELECT attempts, window_start FROM rate_limits WHERE bucket=?'); $query->execute([$bucket]); $row = $query->fetch();
        if ((int) $row['attempts'] > $maximum) {
            header('Retry-After: ' . max(1, (int) $row['window_start'] + $window - $now));
            throw new HttpError(429, '尝试过于频繁，请稍后再试');
        }
    }
}
