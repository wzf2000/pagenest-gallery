<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\AccountRecovery;
use Gallery\InviteCodes;
use Gallery\ShareLinks;
use Gallery\UserSessions;
use Gallery\Webhooks;
use PDOException;

final class AuthModule
{
    // A public, deliberately unused password hash keeps unknown-user login work comparable.
    private const DUMMY_PASSWORD_HASH = '$argon2id$v=19$m=65536,t=4,p=1$NU8zTUHSK89UubaMdP3BYw$YZJjZQjjCKTTEY0wMnxpZRPzbpsCr2dYAp+99P+xEps';

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ((new AccountRecovery($this->app))->handle($method, $path)) return true;
        if ($method === 'GET' && $path === '/api/session') {
            $accent = (new \Gallery\SitePresentation($this->app))->themeAccent();
            $this->app->json([
                'user' => $this->app->features['accounts'] ? $this->publicUser($this->app->user) : null,
                'csrf' => $_SESSION['csrf'],
                'two_factor_pending' => $this->app->user === null && is_array($_SESSION['pending_2fa'] ?? null) && ($_SESSION['pending_2fa']['expires_at'] ?? 0) >= time(),
                'media_capabilities' => \Gallery\MediaCapabilities::detect($this->app),
                'theme_accent' => $accent['value'],
                'theme_accent_meta' => $accent,
            ]);
        }
        if ($path === '/api/account/password/set') {
            AuthSession::browser($this->app);
            if ($method !== 'POST') throw new HttpError(405, '设置密码需要 POST 请求');
            $this->app->authorizeMutation();
            $this->setPassword();
        }
        if (str_starts_with($path, '/api/auth/')) {
            $this->app->requireFeature('accounts');
            if (!in_array($path, ['/api/auth/register', '/api/auth/login', '/api/auth/logout', '/api/auth/password'], true)) {
                throw new HttpError(404, '未找到该账号接口');
            }
            if ($method !== 'POST') {
                throw new HttpError(405, '该接口需要 POST 请求');
            }
            // Account authentication operates on browser sessions; bearer tokens never replace one.
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '账号登录接口需要浏览器会话，请勿附带 API 密钥');
            }
            $this->app->authorizeMutation(true);
            match ($path) {
                '/api/auth/register' => $this->register(),
                '/api/auth/login' => $this->login(),
                '/api/auth/logout' => $this->logout(),
                '/api/auth/password' => $this->changePassword(),
            };
        }
        if ($path === '/api/keys' || preg_match('#^/api/keys/([a-f0-9]{20})$#D', $path, $matches)) {
            $this->app->requireFeature('accounts');
            $this->app->requireFeature('api_keys');
            $user = $this->app->requireUser();
            if ($path === '/api/keys' && $method === 'GET') {
                $query = $this->app->db->prepare(
                    'SELECT k.id, k.name, k.scopes, k.album_id, a.title AS album_title, k.expires_at, k.last_used_at, k.last_used_ip, k.created_at '
                    . 'FROM api_keys k LEFT JOIN albums a ON a.id = k.album_id AND a.user_id = k.user_id '
                    . 'WHERE k.user_id = ? ORDER BY k.created_at DESC, k.id'
                );
                $query->execute([$user['id']]);
                $items = [];
                foreach ($query->fetchAll(\PDO::FETCH_ASSOC) as $row) {
                    $rawScopes = is_string($row['scopes'] ?? null) ? $row['scopes'] : 'upload,read,manage';
                    $scopes = array_values(array_intersect(
                        ['upload', 'read', 'manage'],
                        array_filter(array_map('trim', explode(',', $rawScopes)))
                    ));
                    $expiresAt = is_string($row['expires_at'] ?? null) && $row['expires_at'] !== '' ? $row['expires_at'] : null;
                    $items[] = [
                        'id' => $row['id'],
                        'name' => $row['name'],
                        'scopes' => $scopes,
                        'album_id' => $row['album_id'] ?: null,
                        'album_title' => $row['album_title'] ?: null,
                        'expires_at' => $expiresAt,
                        'expired' => $expiresAt !== null && !ShareLinks::isFutureTime($expiresAt),
                        'last_used_at' => $row['last_used_at'] ?: null,
                        'last_used_ip' => (string) ($row['last_used_ip'] ?? ''),
                        'created_at' => $row['created_at'],
                    ];
                }
                $this->app->json(['items' => $items]);
            }
            if ($path === '/api/keys' && $method === 'POST') {
                $this->app->authorizeMutation();
                $this->createKey($user['id']);
            }
            if ($path !== '/api/keys' && $method === 'DELETE') {
                $this->app->authorizeMutation();
                $query = $this->app->db->prepare('DELETE FROM api_keys WHERE id = ? AND user_id = ?');
                $query->execute([$matches[1], $user['id']]);
                if ($query->rowCount() !== 1) {
                    throw new HttpError(404, '未找到该 API 密钥');
                }
                AuditLog::record($this->app, 'api_key.revoke', 'api_key', $matches[1], [], $user);
                $this->app->json(['ok' => true]);
            }
            throw new HttpError(405, '该接口不支持此请求方法');
        }
        return false;
    }

    private function register(): never
    {
        if ($this->app->user !== null) throw new HttpError(409, '请先退出当前账号，再注册新账号');
        $regMode = InviteCodes::registrationMode($this->app);
        if ($regMode === 'closed') {
            throw new HttpError(403, '站点当前已暂停新用户注册');
        }
        $requiresInvite = $regMode === 'invite_only';
        if ($requiresInvite && !($this->app->features['invite_codes'] ?? false)) {
            throw new HttpError(403, '站点当前仅限邀请注册，但邀请码功能已关闭');
        }
        $this->consumeRateLimit('register-ip', $this->clientAddress(), 10, 3600);
        $input = $this->app->input();
        $inviteRaw = $requiresInvite ? ($input['invite_code'] ?? null) : null;
        if ($requiresInvite) {
            $this->consumeRateLimit('invite-redeem-ip', $this->clientAddress(), 20, 900);
            if (!is_string($inviteRaw) || trim($inviteRaw) === '') {
                throw new HttpError(422, '当前为仅限邀请注册模式，请填写有效的邀请码');
            }
        }
        $username = $this->stringField($input, 'username');
        $email = strtolower($this->stringField($input, 'email'));
        $password = $this->stringField($input, 'password', false);
        if (!preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $username)) {
            throw new HttpError(422, '用户名需为 3–32 位字母、数字、下划线或短横线');
        }
        if (strlen($email) > 254 || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            throw new HttpError(422, '请填写有效的邮箱地址');
        }
        (new \Gallery\NetworkPolicy($this->app))->consume('register', 1, $username);
        $passwordHash = $this->hashPassword($password);
        $user = [
            'id' => $this->app->id(),
            'username' => $username,
            'display_name' => '',
            'created_at' => $this->app->now(),
        ];
        $recovery = new AccountRecovery($this->app);
        $confirm = AccountRecovery::confirmationRequired($this->app);
        if ($confirm) $recovery->requireConfigured();
        $redeemedInvite = null;
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $query = $this->app->db->prepare('SELECT 1 FROM username_aliases WHERE username=?'); $query->execute([$username]);
            if ($query->fetchColumn()) throw new HttpError(409, '用户名或邮箱已被使用');
            $quotaBytes = null;
            if ($requiresInvite) {
                $redeemedInvite = InviteCodes::redeemWithinTransaction($this->app, $inviteRaw, $user['id'], $username);
                $quotaBytes = $redeemedInvite['default_quota_bytes'];
            }
            $query = $this->app->db->prepare('INSERT INTO users (id, username, email, password_hash, created_at, email_verified, quota_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)');
            $query->execute([$user['id'], $username, $email, $passwordHash, $user['created_at'], $confirm ? 0 : 1, $quotaBytes]);
            if ($redeemedInvite !== null) {
                AuditLog::record($this->app, 'invite.redeem', 'invite_code', $redeemedInvite['id'], [
                    'code_prefix' => $redeemedInvite['code_prefix'],
                    'label' => $redeemedInvite['label'],
                    'new_user_id' => $user['id'],
                    'new_username' => $username,
                    'default_quota_bytes' => $quotaBytes,
                ], ['id' => $user['id'], 'username' => $username, 'role' => 'user']);
            }
            $this->app->db->exec('COMMIT');
        } catch (PDOException $error) {
            $this->app->db->exec('ROLLBACK');
            if (($error->errorInfo[1] ?? null) === 19) throw new HttpError(409, '用户名或邮箱已被使用');
            throw $error;
        } catch (\Throwable $error) { $this->app->db->exec('ROLLBACK'); throw $error; }
        if ($redeemedInvite !== null) {
            Webhooks::dispatch($this->app, 'invite.redeemed', [
                'invite_id' => $redeemedInvite['id'],
                'code_prefix' => $redeemedInvite['code_prefix'],
                'label' => $redeemedInvite['label'],
                'uses_count' => $redeemedInvite['uses_count'],
                'max_uses' => $redeemedInvite['max_uses'],
                'default_quota_bytes' => $redeemedInvite['default_quota_bytes'],
                'user_id' => $user['id'],
                'username' => $username,
                'redeemed_at' => $user['created_at'],
            ]);
        }
        if ($confirm) {
            $recovery->queueRegistration($user + ['email'=>$email,'session_version'=>0]);
            $this->app->json(['verification_required'=>true,'user'=>null,'csrf'=>$_SESSION['csrf'],'next'=>'/account/email-pending'],201);
        }
        $this->establishSession($user);
        $this->app->json(['user' => $user, 'csrf' => $_SESSION['csrf']], 201);
    }

    private function login(): never
    {
        $input = $this->app->input();
        $username = $this->stringField($input, 'username');
        $password = $this->stringField($input, 'password', false);
        $this->consumeRateLimit('login-ip', $this->clientAddress(), 50, 900);
        $this->consumeRateLimit('login-user-ip', strtolower($username) . "\0" . $this->clientAddress(), 10, 900);
        if (strlen($username) > 254 || strlen($password) > 1024 || $password === '') {
            throw new HttpError(401, '用户名或密码错误');
        }
        $query = $this->app->db->prepare('SELECT * FROM users WHERE username = ? OR email = ?');
        $query->execute([$username, strtolower($username)]);
        $row = $query->fetch();
        $query->closeCursor();
        // Public login aliases resolve to one internal identity before quota use.
        // Unknown names retain the separate name namespace and dummy-password work.
        (new \Gallery\NetworkPolicy($this->app))->consume('login', 1, $username, $row['id'] ?? null);
        $valid = password_verify($password, $row['password_hash'] ?? self::DUMMY_PASSWORD_HASH);
        if (!$row || !$valid || !(bool) $row['password_enabled']) {
            throw new HttpError(401, '用户名或密码错误');
        }
        $algorithm = defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT;
        if (password_needs_rehash($row['password_hash'], $algorithm)) {
            $update = $this->app->db->prepare('UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?');
            $update->execute([password_hash($password, $algorithm), $row['id'], $row['password_hash']]);
        }
        if (($row['status'] ?? 'active') !== 'active') throw new HttpError(403, '该账号当前不可登录');
        if (!(bool)$row['email_verified']) throw new HttpError(403, '请先确认注册邮箱，再登录');
        // Preserve the version read with the verified password across 2FA, too.
        $this->app->json(AuthSession::beginLogin($this->app, $row, (int) $row['session_version'], AuthSession::safeNext($input['next'] ?? '/')));
    }

    private function changePassword(): never
    {
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $current = $this->stringField($input, 'current_password', false);
        $password = $this->stringField($input, 'password', false);
        $revokeKeys = array_key_exists('revoke_keys', $input) ? $input['revoke_keys'] : false;
        if (!is_bool($revokeKeys)) {
            throw new HttpError(422, '请正确选择是否撤销 API 密钥');
        }
        // Validate before hashing so malformed requests do not consume expensive work.
        $this->validatePassword($password);
        $identity = $user['id'] . "\0" . $this->clientAddress();
        $this->consumeRateLimit('password-user-ip', $identity, 10, 900);
        $query = $this->app->db->prepare('SELECT * FROM users WHERE id = ?');
        $query->execute([$user['id']]);
        $row = $query->fetch();
        if (!$row || $row['status'] !== 'active' || !(bool)$row['email_verified'] || (int)$row['session_version'] !== (int)($_SESSION['session_version'] ?? 0)) {
            throw new HttpError(401, '账号状态已变化，请重新登录');
        }
        if (!(bool) $row['password_enabled']) throw new HttpError(409, '请先重新验证 GitHub 身份，再设置本站密码');
        if (strlen($current) > 1024 || !$row || !password_verify($current, $row['password_hash'])) {
            throw new HttpError(401, '当前密码错误');
        }
        $passwordHash = $this->hashPassword($password);
        $version = (int) $row['session_version'] + 1;
        $this->app->db->beginTransaction();
        try {
            $update = $this->app->db->prepare('UPDATE users SET password_hash = ?, session_version = ? WHERE id = ? AND password_hash = ? AND session_version = ?');
            $update->execute([$passwordHash, $version, $row['id'], $row['password_hash'], $row['session_version']]);
            if ($update->rowCount() !== 1) {
                throw new HttpError(409, '密码已发生变化，请重新登录后再试');
            }
            if ($revokeKeys) {
                $query = $this->app->db->prepare('DELETE FROM api_keys WHERE user_id = ?');
                $query->execute([$row['id']]);
            }
            $this->app->db->prepare('DELETE FROM account_tokens WHERE user_id=?')->execute([$row['id']]);
            UserSessions::revokeAllForUser($this->app->db, (string) $row['id'], $this->app->now());
            $query = $this->app->db->prepare('DELETE FROM rate_limits WHERE bucket = ?');
            $query->execute(['password-user-ip:' . hash('sha256', $identity)]);
            AuditLog::record($this->app, 'auth.password_change', 'user', $row['id'], ['revoked_keys' => $revokeKeys], $row);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $public = $this->publicUser($row);
        $this->establishSession($public, $version);
        $this->app->json(['user' => $public, 'csrf' => $_SESSION['csrf'], 'revoked_keys' => $revokeKeys]);
    }

    private function validatePassword(string $password): void
    {
        if (!mb_check_encoding($password, 'UTF-8') || mb_strlen($password, 'UTF-8') < 12 || strlen($password) > 1024) {
            throw new HttpError(422, '密码至少需要 12 个字符，且不超过 1024 字节');
        }
        $algorithm = defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT;
        if ($algorithm === PASSWORD_BCRYPT && strlen($password) > 72) {
            throw new HttpError(422, '当前服务器的密码算法仅支持不超过 72 字节的密码');
        }
    }

    private function hashPassword(string $password): string
    {
        $this->validatePassword($password);
        return password_hash($password, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
    }

    private function logout(): never
    {
        UserSessions::revokeCurrent($this->app);
        $_SESSION = [];
        if (!session_regenerate_id(true)) {
            throw new \RuntimeException('Unable to rotate browser session.');
        }
        $_SESSION['csrf'] = bin2hex(random_bytes(32));
        $this->app->user = null;
        $this->app->json(['ok' => true, 'csrf' => $_SESSION['csrf']]);
    }

    private function establishSession(array $user, int $version = 0): void
    {
        AuthSession::establish($this->app, $user, $version);
    }

    private function setPassword(): never
    {
        $user = $this->app->requireUser();
        $input = $this->app->input();
        $password = $this->stringField($input, 'password', false);
        $this->validatePassword($password);
        if (($_SESSION['github_reauthenticated_user'] ?? null) !== $user['id']
            || (int) ($_SESSION['github_reauthenticated_at'] ?? 0) < time() - 600) {
            throw new HttpError(403, '请先通过 GitHub 重新验证身份，再设置本站密码');
        }
        $query = $this->app->db->prepare('SELECT * FROM users WHERE id=?'); $query->execute([$user['id']]); $row = $query->fetch();
        if (!$row || $row['status'] !== 'active' || !(bool)$row['email_verified'] || (int)$row['session_version'] !== (int)($_SESSION['session_version'] ?? 0)) {
            throw new HttpError(401, '账号状态已变化，请重新登录');
        }
        if ((bool) $row['password_enabled']) throw new HttpError(409, '本站密码已设置，请使用修改密码入口');
        $version = (int) $row['session_version'] + 1;
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('UPDATE users SET password_hash=?,password_enabled=1,session_version=? WHERE id=? AND password_enabled=0 AND session_version=?');
            $query->execute([$this->hashPassword($password), $version, $user['id'], $row['session_version']]);
            if ($query->rowCount() !== 1) throw new HttpError(409, '账号已变化，请重新验证身份');
            $this->app->db->prepare('DELETE FROM account_tokens WHERE user_id=?')->execute([$row['id']]);
            UserSessions::revokeAllForUser($this->app->db, (string) $row['id'], $this->app->now());
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->establishSession($row, $version);
        $this->app->json(['user' => $this->publicUser($row), 'csrf' => $_SESSION['csrf'], 'has_password' => true]);
    }

    private function createKey(string $userId): never
    {
        $input = $this->app->input();
        $name = array_key_exists('name', $input) ? $this->stringField($input, 'name') : '默认密钥';
        if ($name === '' || !mb_check_encoding($name, 'UTF-8') || mb_strlen($name, 'UTF-8') > 80 || preg_match('/[\x00-\x1F\x7F]/', $name)) {
            throw new HttpError(422, '密钥名称需要 1–80 个字符');
        }
        $allowedScopes = ['upload', 'read', 'manage'];
        $scopes = $allowedScopes;
        if (array_key_exists('scopes', $input)) {
            $rawScopes = $input['scopes'];
            if (!is_array($rawScopes) || !array_is_list($rawScopes) || $rawScopes === []) {
                throw new HttpError(422, 'API 密钥权限 scopes 需为非空数组（upload / read / manage）');
            }
            $selected = [];
            foreach ($rawScopes as $scope) {
                if (!is_string($scope) || !in_array($scope, $allowedScopes, true)) {
                    throw new HttpError(422, 'API 密钥包含无效权限范围：仅支持 upload、read、manage');
                }
                $selected[$scope] = true;
            }
            $scopes = array_values(array_filter($allowedScopes, static fn (string $s): bool => isset($selected[$s])));
        }

        $albumId = null;
        $albumTitle = null;
        if (array_key_exists('album_id', $input) && $input['album_id'] !== null && $input['album_id'] !== '') {
            $this->app->requireFeature('albums');
            $candidateAlbum = $input['album_id'];
            if (!is_string($candidateAlbum) || !preg_match('/^[a-f0-9]{20}$/D', $candidateAlbum)) {
                throw new HttpError(422, '绑定相册标识无效');
            }
            $albStmt = $this->app->db->prepare('SELECT id, title, user_id FROM albums WHERE id = ?');
            $albStmt->execute([$candidateAlbum]);
            $albRow = $albStmt->fetch(\PDO::FETCH_ASSOC);
            if (!$albRow || $albRow['user_id'] !== $userId) {
                throw new HttpError(404, '未找到可绑定的相册');
            }
            $albumId = $albRow['id'];
            $albumTitle = $albRow['title'];
        }

        $expiresAt = $this->parseKeyExpiry($input);

        if ($this->app->apiAuthenticated && $this->app->apiKey !== null) {
            $this->app->requireApiScope('manage');
            if (array_diff($scopes, $this->app->apiKey['scopes']) !== []) {
                throw new HttpError(403, '当前 API 密钥无权授予超出自身范围的权限');
            }
            if ($this->app->apiKey['album_id'] !== null && $albumId !== $this->app->apiKey['album_id']) {
                throw new HttpError(403, '受相册绑定的 API 密钥不能创建其他相册或全局密钥');
            }
        }

        $key = 'gw_' . rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
        $id = $this->app->id();
        $createdAt = $this->app->now();
        $scopesText = implode(',', $scopes);
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $query = $this->app->db->prepare('SELECT COUNT(*) FROM api_keys WHERE user_id = ?');
            $query->execute([$userId]); $count=(int)$query->fetchColumn(); $query->closeCursor();
            if ($count >= 50) throw new HttpError(409, '每个账号最多可保留50个API密钥，请先撤销不再使用的密钥');
            $sql = "INSERT INTO api_keys(id,user_id,token_hash,name,scopes,album_id,expires_at,created_at) SELECT ?,u.id,?,?,?,?,?,? FROM users u WHERE u.id=? AND u.status='active' AND u.email_verified=1";
            $params = [$id, hash('sha256', $key), $name, $scopesText, $albumId, $expiresAt, $createdAt, $userId];
            if ($this->app->apiAuthenticated) {
                $authorization=$_SERVER['HTTP_AUTHORIZATION']??'';
                if (!preg_match('/^Bearer ([A-Za-z0-9_-]{20,200})$/D',$authorization,$matches)) throw new HttpError(401,'API凭据已失效');
                $sql .= ' AND EXISTS(SELECT 1 FROM api_keys source WHERE source.user_id=u.id AND source.token_hash=?)';
                $params[] = hash('sha256',$matches[1]);
            } else {
                $sql .= ' AND u.session_version=?'; $params[]=(int)($_SESSION['session_version']??0);
            }
            $query=$this->app->db->prepare($sql);$query->execute($params);
            if ($query->rowCount()!==1) throw new HttpError(401,'账号凭据已失效，请重新登录');
            AuditLog::record($this->app, 'api_key.create', 'api_key', $id, [
                'name' => $name,
                'scopes' => $scopes,
                'album_id' => $albumId,
                'expires_at' => $expiresAt,
            ], ['id' => $userId]);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) { $this->app->db->exec('ROLLBACK'); throw $error; }
        $this->app->json([
            'id' => $id,
            'name' => $name,
            'key' => $key,
            'scopes' => $scopes,
            'album_id' => $albumId,
            'album_title' => $albumTitle,
            'expires_at' => $expiresAt,
            'created_at' => $createdAt,
        ], 201);
    }

    private function parseKeyExpiry(array $input): ?string
    {
        if (array_key_exists('expires_days', $input) && !array_key_exists('expires_at', $input)) {
            $raw = $input['expires_days'];
        } else {
            $raw = $input['expires_at'] ?? null;
        }
        if ($raw === null || $raw === '') {
            return null;
        }
        if (is_int($raw) || (is_string($raw) && preg_match('/^[1-9][0-9]{0,3}$/D', $raw))) {
            $days = (int) $raw;
            if ($days < 1 || $days > 3650) {
                throw new HttpError(422, 'API 密钥有效天数需在 1–3650 天以内');
            }
            return gmdate('Y-m-d\TH:i:s\Z', time() + $days * 86400);
        }
        if (!is_string($raw) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/D', $raw)) {
            throw new HttpError(422, 'API 密钥到期时间需为有效天数或带时区的 ISO 8601 日期');
        }
        try {
            $date = new \DateTimeImmutable($raw);
            $errors = \DateTimeImmutable::getLastErrors();
            if (is_array($errors) && ($errors['warning_count'] > 0 || $errors['error_count'] > 0)) {
                throw new \RuntimeException('Invalid date');
            }
            $ts = $date->getTimestamp();
            if ($ts <= time() || $ts > time() + 10 * 366 * 86400) {
                throw new \RuntimeException('Out of range');
            }
            return $date->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
        } catch (\Throwable) {
            throw new HttpError(422, '请设置未来十年以内的 API 密钥有效到期时间');
        }
    }

    private function publicUser(?array $user): ?array
    {
        if ($user === null) {
            return null;
        }
        return AuthSession::publicUser($user);
    }

    private function stringField(array $input, string $name, bool $trim = true): string
    {
        $value = $input[$name] ?? null;
        if (!is_string($value)) {
            throw new HttpError(422, '请正确填写 ' . $name);
        }
        return $trim ? trim($value) : $value;
    }

    private function clientAddress(): string
    {
        return $this->app->clientAddress();
    }

    private function consumeRateLimit(string $name, string $identity, int $maximum, int $window): void
    {
        $now = time();
        $bucket = $name . ':' . hash('sha256', $identity);
        $query = $this->app->db->prepare(<<<'SQL'
INSERT INTO rate_limits (bucket, attempts, window_start) VALUES (?, 1, ?)
ON CONFLICT(bucket) DO UPDATE SET
 attempts = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.attempts + 1 END,
 window_start = CASE WHEN rate_limits.window_start <= ? THEN excluded.window_start ELSE rate_limits.window_start END
SQL);
        $query->execute([$bucket, $now, $now - $window, $now - $window]);
        $query = $this->app->db->prepare('SELECT attempts, window_start FROM rate_limits WHERE bucket = ?');
        $query->execute([$bucket]);
        $limit = $query->fetch();
        if ((int) $limit['attempts'] > $maximum) {
            header('Retry-After: ' . max(1, (int) $limit['window_start'] + $window - $now));
            throw new HttpError(429, '尝试次数过多，请稍后重试');
        }
    }
}
