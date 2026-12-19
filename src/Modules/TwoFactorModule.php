<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\Totp;

final class TwoFactorModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        $challenge = $path === '/api/auth/two-factor';
        if (!$challenge && !in_array($path, [
            '/api/account/two-factor', '/api/account/two-factor/setup',
            '/api/account/two-factor/enable', '/api/account/two-factor/disable',
        ], true)) {
            return false;
        }
        $this->app->requireFeature('accounts');
        if ($this->app->apiAuthenticated) {
            throw new HttpError(400, '验证器设置和验证需要浏览器登录会话');
        }
        if ($challenge) {
            if ($method !== 'POST') {
                throw new HttpError(405, '验证器验证需要 POST 请求');
            }
            $this->app->authorizeMutation(true);
            $this->completeLogin();
        }
        $user = $this->app->requireUser();
        if ($method === 'GET' && $path === '/api/account/two-factor') {
            $factor = $this->factor($user['id']);
            $query = $this->app->db->prepare('SELECT COUNT(*) FROM user_two_factor_recovery WHERE user_id = ?');
            $query->execute([$user['id']]);
            $this->app->json(['enabled' => $factor !== null, 'available' => (bool) ($this->app->features['two_factor'] ?? false), 'recovery_codes_remaining' => (int) $query->fetchColumn()]);
        }
        if ($method !== 'POST' || $path === '/api/account/two-factor') {
            throw new HttpError(405, '验证器设置需要 POST 请求');
        }
        $this->app->authorizeMutation();
        if ($path !== '/api/account/two-factor/disable') {
            $this->app->requireFeature('two_factor');
        }
        match ($path) {
            '/api/account/two-factor/setup' => $this->setup(),
            '/api/account/two-factor/enable' => $this->enable(),
            '/api/account/two-factor/disable' => $this->disable(),
        };
    }

    private function setup(): never
    {
        $user = $this->passwordUser();
        if ($this->factor($user['id']) !== null) {
            throw new HttpError(409, '验证器已经启用');
        }
        $secret = Totp::generateSecret();
        $_SESSION['totp_setup'] = [
            'user_id' => $user['id'], 'session_version' => (int) $user['session_version'],
            'secret_cipher' => Totp::encrypt($secret, $this->key()), 'expires_at' => time() + 600,
        ];
        $issuer = mb_substr($this->app->config['site']['name'] ?? 'Gallery', 0, 100);
        $uri = 'otpauth://totp/' . rawurlencode($issuer . ':' . $user['username']) . '?' . http_build_query([
            'secret' => $secret, 'issuer' => $issuer, 'algorithm' => 'SHA1', 'digits' => 6, 'period' => 30,
        ], '', '&', PHP_QUERY_RFC3986);
        $this->app->json(['secret' => $secret, 'otpauth_uri' => $uri]);
    }

    private function enable(): never
    {
        $user = $this->currentUser();
        $setup = $_SESSION['totp_setup'] ?? null;
        if (!is_array($setup) || ($setup['user_id'] ?? null) !== $user['id']
            || (int) ($setup['session_version'] ?? -1) !== (int) $user['session_version']
            || (int) ($setup['expires_at'] ?? 0) < time()) {
            unset($_SESSION['totp_setup']);
            throw new HttpError(409, '验证器设置已过期，请重新开始');
        }
        $this->limit($user['id']);
        $code = $this->codeInput();
        $secret = Totp::decrypt($setup['secret_cipher'], $this->key());
        $counter = Totp::matchingCounter($secret, $code, time());
        if ($counter === null) {
            throw new HttpError(401, '验证码无效，请使用验证器当前显示的六位数字');
        }
        $codes = [];
        $now = $this->app->now();
        $version = (int) $user['session_version'] + 1;
        $this->app->db->beginTransaction();
        try {
            if ($this->factor($user['id']) !== null) {
                throw new HttpError(409, '验证器已经启用');
            }
            $query = $this->app->db->prepare('INSERT INTO user_two_factors (user_id, secret_cipher, last_counter, created_at) VALUES (?, ?, ?, ?)');
            $query->execute([$user['id'], $setup['secret_cipher'], $counter, $now]);
            $query = $this->app->db->prepare('INSERT INTO user_two_factor_recovery (user_id, code_hash, created_at) VALUES (?, ?, ?)');
            for ($i = 0; $i < 8; $i++) {
                $raw = strtoupper(bin2hex(random_bytes(12)));
                $codes[] = implode('-', str_split($raw, 6));
                $query->execute([$user['id'], hash('sha256', $raw), $now]);
            }
            $this->bumpVersion($user['id'], (int) $user['session_version'], $version);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        AuthSession::establish($this->app, AuthSession::publicUser($user), $version);
        $this->app->json(['enabled' => true, 'recovery_codes' => $codes, 'user' => $this->app->user, 'csrf' => $_SESSION['csrf']]);
    }

    private function disable(): never
    {
        $user = $this->passwordUser();
        if ($this->factor($user['id']) === null) {
            throw new HttpError(409, '验证器尚未启用');
        }
        $this->limit($user['id']);
        $code = $this->codeInput();
        $version = (int) $user['session_version'] + 1;
        $this->app->db->beginTransaction();
        try {
            if (!$this->consumeCode($user['id'], $code)) {
                throw new HttpError(401, '验证码或恢复码无效或已经使用');
            }
            $query = $this->app->db->prepare('DELETE FROM user_two_factors WHERE user_id = ?');
            $query->execute([$user['id']]);
            $query = $this->app->db->prepare('DELETE FROM user_two_factor_recovery WHERE user_id = ?');
            $query->execute([$user['id']]);
            $this->bumpVersion($user['id'], (int) $user['session_version'], $version);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        AuthSession::establish($this->app, AuthSession::publicUser($user), $version);
        $this->app->json(['enabled' => false, 'user' => $this->app->user, 'csrf' => $_SESSION['csrf']]);
    }

    private function completeLogin(): never
    {
        $pending = $_SESSION['pending_2fa'] ?? null;
        if (!is_array($pending) || !is_string($pending['user_id'] ?? null) || (int) ($pending['expires_at'] ?? 0) < time()) {
            unset($_SESSION['pending_2fa']);
            throw new HttpError(401, '登录验证已过期，请重新登录');
        }
        $query = $this->app->db->prepare('SELECT * FROM users WHERE id = ?');
        $query->execute([$pending['user_id']]);
        $user = $query->fetch();
        if (!$user || ($user['status'] ?? 'active') !== 'active'
            || (int) $user['session_version'] !== (int) ($pending['session_version'] ?? -1)) {
            unset($_SESSION['pending_2fa']);
            throw new HttpError(401, '账号凭据已变化，请重新登录');
        }
        $this->limit($user['id']);
        $code = $this->codeInput();
        $this->app->db->beginTransaction();
        try {
            if (!$this->consumeCode($user['id'], $code)) {
                throw new HttpError(401, '验证码或恢复码无效或已经使用');
            }
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        AuthSession::establish($this->app, AuthSession::publicUser($user), (int) $pending['session_version']);
        if (isset($pending['github_reauthenticated_at'])) {
            $_SESSION['github_reauthenticated_at'] = (int) $pending['github_reauthenticated_at'];
            $_SESSION['github_reauthenticated_user'] = $user['id'];
        }
        $next = AuthSession::safeNext($pending['next'] ?? '/');
        $this->app->json(['user' => $this->app->user, 'csrf' => $_SESSION['csrf'], 'next' => $next]);
    }

    /** Caller holds the transaction so a code is consumed once, including across browsers. */
    private function consumeCode(string $userId, string $code): bool
    {
        $factor = $this->factor($userId);
        if ($factor === null) {
            return false;
        }
        if (preg_match('/^[0-9]{6}$/D', $code)) {
            $secret = Totp::decrypt($factor['secret_cipher'], $this->key());
            $counter = Totp::matchingCounter($secret, $code, time(), (int) $factor['last_counter']);
            if ($counter === null) {
                return false;
            }
            $query = $this->app->db->prepare('UPDATE user_two_factors SET last_counter = ? WHERE user_id = ? AND last_counter < ?');
            $query->execute([$counter, $userId, $counter]);
            return $query->rowCount() === 1;
        }
        $normalized = strtoupper(str_replace(['-', ' '], '', $code));
        if (!preg_match('/^[0-9A-F]{24}$/D', $normalized)) {
            return false;
        }
        $query = $this->app->db->prepare('DELETE FROM user_two_factor_recovery WHERE user_id = ? AND code_hash = ?');
        $query->execute([$userId, hash('sha256', $normalized)]);
        return $query->rowCount() === 1;
    }

    private function currentUser(): array
    {
        $query = $this->app->db->prepare('SELECT * FROM users WHERE id = ?');
        $query->execute([$this->app->requireUser()['id']]);
        $user = $query->fetch();
        if (!$user || ($user['status'] ?? 'active') !== 'active') {
            throw new HttpError(401, '请重新登录');
        }
        return $user;
    }

    private function passwordUser(): array
    {
        $user = $this->currentUser();
        $this->limit($user['id'], 'password');
        $password = $this->app->input()['current_password'] ?? null;
        if (!is_string($password) || strlen($password) > 1024 || !($user['password_enabled'] ?? true)
            || !password_verify($password, $user['password_hash'])) {
            throw new HttpError(401, '当前密码错误；GitHub 账号请先设置本地密码');
        }
        return $user;
    }

    private function codeInput(): string
    {
        $value = $this->app->input()['code'] ?? null;
        if (!is_string($value) || strlen($value) > 128) {
            throw new HttpError(422, '请填写六位验证码或恢复码');
        }
        return trim($value);
    }

    private function factor(string $userId): ?array
    {
        $query = $this->app->db->prepare('SELECT * FROM user_two_factors WHERE user_id = ?');
        $query->execute([$userId]);
        return $query->fetch() ?: null;
    }

    private function bumpVersion(string $userId, int $old, int $new): void
    {
        $query = $this->app->db->prepare('UPDATE users SET session_version = ? WHERE id = ? AND session_version = ?');
        $query->execute([$new, $userId, $old]);
        if ($query->rowCount() !== 1) {
            throw new HttpError(409, '账号凭据已变化，请重新登录');
        }
        \Gallery\UserSessions::revokeAllForUser($this->app->db, $userId, $this->app->now());
    }

    private function key(): string
    {
        $key = $this->app->config['secret_key'] ?? null;
        if (!is_string($key) || strlen($key) !== 32) {
            throw new \RuntimeException('Authenticator encryption key is unavailable.');
        }
        return $key;
    }

    private function limit(string $userId, string $kind = 'code'): void
    {
        $now = time();
        // TOTP/recovery guesses share one user budget across source addresses;
        // rotating IPs must not multiply the six-digit guessing allowance.
        $identity = $kind === 'code' ? $userId : $userId . "\0" . $this->app->clientAddress();
        $bucket = 'two-factor-' . $kind . ':' . hash('sha256', $identity);
        $query = $this->app->db->prepare(<<<'SQL'
INSERT INTO rate_limits (bucket, attempts, window_start) VALUES (?, 1, ?)
ON CONFLICT(bucket) DO UPDATE SET
 attempts = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE attempts + 1 END,
 window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE window_start END
SQL);
        $query->execute([$bucket, $now, $now - 300, $now - 300]);
        $query = $this->app->db->prepare('SELECT attempts, window_start FROM rate_limits WHERE bucket = ?');
        $query->execute([$bucket]);
        $row = $query->fetch();
        if ((int) $row['attempts'] > 10) {
            header('Retry-After: ' . max(1, 300 - ($now - (int) $row['window_start'])));
            throw new HttpError(429, '验证尝试过多，请稍后重试');
        }
    }

}
