<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\GitHubClient;
use Gallery\HttpError;
use Gallery\InviteCodes;
use Gallery\OidcClient;
use Gallery\OidcCredentials;
use PDOException;

final class OAuthModule
{
    public function __construct(
        private readonly App $app,
        private readonly ?GitHubClient $client = null,
        private readonly ?OidcClient $oidcClient = null
    ) {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/auth/providers' && $method === 'GET') {
            $this->app->json([
                'github' => ['enabled' => $this->enabled(), 'configured' => $this->configured()],
                'oidc' => [
                    'enabled' => $this->oidcEnabled(),
                    'configured' => $this->oidcConfigured(),
                    'name' => $this->oidcName(),
                ],
                'registration_mode' => InviteCodes::registrationMode($this->app),
            ]);
        }
        if ($path === '/api/auth/github/start') {
            if ($method !== 'POST') throw new HttpError(405, 'GitHub 授权需要 POST 请求');
            $this->requireEnabled(); $this->browser(); $this->app->authorizeMutation(true); $this->start();
        }
        if ($path === '/auth/github/callback') {
            if ($method !== 'GET') throw new HttpError(405, 'GitHub 回调需要 GET 请求');
            $mode = $_SESSION['github_oauth']['mode'] ?? 'login';
            try { $this->requireEnabled(); $this->browser(); $this->callback(); }
            catch (HttpError $error) {
                $code = $this->errorCode($error);
                unset($_SESSION['github_oauth']);
                $target = $mode !== 'login' && $this->app->user !== null ? '/settings/connections' : '/login';
                header('Location: ' . $target . '?oauth_error=' . $code, true, 303);
                exit;
            }
        }
        if ($path === '/api/auth/oidc/start') {
            if ($method !== 'POST') throw new HttpError(405, 'OIDC 授权需要 POST 请求');
            $this->requireOidcEnabled(); $this->browser('OIDC'); $this->app->authorizeMutation(true); $this->startOidc();
        }
        if ($path === '/auth/oidc/callback') {
            if ($method !== 'GET') throw new HttpError(405, 'OIDC 回调需要 GET 请求');
            $mode = $_SESSION['oidc_oauth']['mode'] ?? 'login';
            try { $this->requireOidcEnabled(); $this->browser('OIDC'); $this->callbackOidc(); }
            catch (HttpError $error) {
                $code = $this->errorCode($error);
                unset($_SESSION['oidc_oauth']);
                $target = $mode !== 'login' && $this->app->user !== null ? '/settings/connections' : '/login';
                header('Location: ' . $target . '?oauth_error=' . $code, true, 303);
                exit;
            }
        }
        if ($path === '/api/account/connections') {
            AuthSession::browser($this->app);
            if ($method !== 'GET') throw new HttpError(405, '关联账号列表需要 GET 请求');
            $this->connections();
        }
        if ($path === '/api/account/connections/github') {
            $user = AuthSession::browser($this->app);
            if ($method !== 'DELETE') throw new HttpError(405, '取消关联需要 DELETE 请求');
            $this->app->authorizeMutation(); $this->unlink($user, 'github');
        }
        if ($path === '/api/account/connections/oidc') {
            $user = AuthSession::browser($this->app);
            if ($method !== 'DELETE') throw new HttpError(405, '取消关联需要 DELETE 请求');
            $this->app->authorizeMutation(); $this->unlink($user, 'oidc');
        }
        return false;
    }

    private function errorCode(HttpError $error): string
    {
        if (isset($_GET['error'])) {
            return 'cancelled';
        }
        if (in_array($error->getMessage(), ['registration_closed', 'invite_required'], true)) {
            return $error->getMessage();
        }
        return match ($error->status) {
            403 => 'expired',
            409 => str_contains($error->getMessage(), '邮箱') ? 'email_conflict' : 'identity_conflict',
            default => 'provider_error',
        };
    }

    private function enabled(): bool
    {
        return ($this->app->features['accounts'] ?? false) && ($this->app->features['github_login'] ?? false);
    }

    private function configured(): bool
    {
        $config = $this->app->config['github'] ?? [];
        return is_string($config['client_id'] ?? null) && $config['client_id'] !== ''
            && is_string($config['client_secret'] ?? null) && $config['client_secret'] !== '';
    }

    private function requireEnabled(): void
    {
        $this->app->requireFeature('accounts'); $this->app->requireFeature('github_login');
        if (!$this->configured()) throw new HttpError(503, 'GitHub 登录尚未配置，请联系站点管理员');
    }

    private function oidcEnabled(): bool
    {
        return ($this->app->features['accounts'] ?? false) && ($this->app->features['oidc_login'] ?? false);
    }

    private function oidcConfigured(): bool
    {
        return OidcCredentials::configured($this->app->config['oidc'] ?? []);
    }

    private function oidcName(): string
    {
        $name = $this->app->config['oidc']['name'] ?? 'SSO';
        return is_string($name) && trim($name) !== '' ? trim($name) : 'SSO';
    }

    private function requireOidcEnabled(): void
    {
        $this->app->requireFeature('accounts');
        $this->app->requireFeature('oidc_login');
        if (!$this->oidcConfigured()) {
            throw new HttpError(503, 'OIDC 单点登录尚未配置，请联系站点管理员');
        }
    }

    private function browser(string $provider = 'GitHub'): void
    {
        if ($this->app->apiAuthenticated) throw new HttpError(400, $provider . ' 登录需要浏览器会话，请勿附带 API 密钥');
    }

    private function start(): never
    {
        $input = $this->app->input(); $mode = $input['mode'] ?? 'login';
        if (!is_string($mode) || !in_array($mode, ['login', 'link', 'reauth'], true)) throw new HttpError(422, 'GitHub 授权操作无效');
        if ($mode !== 'login') $this->app->requireUser();
        elseif ($this->app->user !== null) throw new HttpError(409, '已登录，请通过关联账号页面绑定或重新验证 GitHub');
        AuthSession::rateLimit($this->app, 'github-start', $this->app->clientAddress(), 30, 900);
        $verifier = rtrim(strtr(base64_encode(random_bytes(48)), '+/', '-_'), '=');
        $state = bin2hex(random_bytes(32));
        $defaultNext = $mode === 'login' ? '/' : '/settings/connections';
        $_SESSION['github_oauth'] = [
            'state' => $state, 'verifier' => $verifier, 'expires_at' => time() + 600, 'mode' => $mode,
            'user_id' => $this->app->user['id'] ?? null, 'session_version' => (int) ($_SESSION['session_version'] ?? 0),
            'next' => AuthSession::safeNext($input['next'] ?? $defaultNext, $defaultNext),
        ];
        $query = http_build_query([
            'client_id' => $this->app->config['github']['client_id'], 'redirect_uri' => $this->redirectUri(),
            'scope' => 'user:email', 'state' => $state,
            'code_challenge' => rtrim(strtr(base64_encode(hash('sha256', $verifier, true)), '+/', '-_'), '='),
            'code_challenge_method' => 'S256',
        ], '', '&', PHP_QUERY_RFC3986);
        $this->app->json(['url' => 'https://github.com/login/oauth/authorize?' . $query]);
    }

    private function callback(): never
    {
        $pending = $_SESSION['github_oauth'] ?? null; unset($_SESSION['github_oauth']);
        $state = $_GET['state'] ?? null; $code = $_GET['code'] ?? null;
        if (!is_array($pending) || ($pending['expires_at'] ?? 0) < time() || !is_string($state)
            || !hash_equals($pending['state'], $state)) throw new HttpError(403, 'GitHub 授权状态已失效，请重新开始');
        if (isset($_GET['error'])) throw new HttpError(422, 'GitHub 授权已取消，请返回登录页重试');
        if (!is_string($code) || !preg_match('/^[A-Za-z0-9_-]{1,512}$/D', $code)) throw new HttpError(422, 'GitHub 授权码无效');
        $mode = $pending['mode'];
        if ($mode === 'login' && $this->app->user !== null) {
            throw new HttpError(403, '浏览器已登录其他账号，请重新开始 GitHub 授权');
        }
        if ($mode !== 'login' && ($this->app->user === null || $this->app->user['id'] !== $pending['user_id']
            || (int) ($_SESSION['session_version'] ?? 0) !== $pending['session_version'])) {
            throw new HttpError(403, '当前账号已变化，请重新开始关联');
        }
        $identity = ($this->client ?? new GitHubClient($this->app->config['github']))->identity($code, $pending['verifier'], $this->redirectUri());
        $query = $this->app->db->prepare("SELECT u.* FROM oauth_accounts o JOIN users u ON u.id=o.user_id WHERE o.provider='github' AND o.provider_user_id=?");
        $query->execute([$identity['id']]); $linked = $query->fetch();
        if ($mode === 'link') {
            if ($linked && $linked['id'] !== $this->app->user['id']) throw new HttpError(409, '此 GitHub 账号已关联其他本站账号');
            $query = $this->app->db->prepare("SELECT provider_user_id FROM oauth_accounts WHERE provider='github' AND user_id=?");
            $query->execute([$this->app->user['id']]); $existing = $query->fetchColumn();
            if ($existing !== false && (string) $existing !== $identity['id']) throw new HttpError(409, '本站账号已关联其他 GitHub，请先取消原关联');
            if (!$linked) {
                try {
                    $query = $this->app->db->prepare("INSERT INTO oauth_accounts(provider,provider_user_id,user_id,provider_login,created_at) VALUES('github',?,?,?,?)");
                    $query->execute([$identity['id'], $this->app->user['id'], $identity['login'], $this->app->now()]);
                } catch (PDOException $error) {
                    if (($error->errorInfo[1] ?? null) === 19) throw new HttpError(409, 'GitHub 关联已变化，请刷新重试');
                    throw $error;
                }
            }
            $this->rememberReauth($this->app->user['id']); $this->redirect($pending['next']);
        }
        if ($mode === 'reauth') {
            if (!$linked || $linked['id'] !== $this->app->user['id']) throw new HttpError(403, '请使用当前本站账号已关联的 GitHub 账号');
            $this->rememberReauth($linked['id']); $this->redirect($pending['next']);
        }
        if ($linked === false) $linked = $this->register($identity, 'github');
        if (($linked['status'] ?? 'active') !== 'active') throw new HttpError(403, '该账号当前不可登录');
        $query = $this->app->db->prepare("UPDATE oauth_accounts SET provider_login=? WHERE provider='github' AND provider_user_id=?");
        $query->execute([$identity['login'], $identity['id']]);
        $result = AuthSession::beginLogin($this->app, $linked, (int) $linked['session_version'], $pending['next'], 'github');
        if ($result['two_factor_required'] ?? false) {
            header('Location: /account/two-factor', true, 303);
            exit;
        }
        $this->redirect($result['next']);
    }

    private function startOidc(): never
    {
        $input = $this->app->input();
        $mode = $input['mode'] ?? 'login';
        if (!is_string($mode) || !in_array($mode, ['login', 'link'], true)) {
            throw new HttpError(422, 'OIDC 授权操作无效');
        }
        if ($mode !== 'login') {
            $this->app->requireUser();
        } elseif ($this->app->user !== null) {
            throw new HttpError(409, '已登录，请通过关联账号页面绑定外部身份');
        }
        AuthSession::rateLimit($this->app, 'oidc-start', $this->app->clientAddress(), 30, 900);
        $verifier = rtrim(strtr(base64_encode(random_bytes(48)), '+/', '-_'), '=');
        $state = bin2hex(random_bytes(32));
        $defaultNext = $mode === 'login' ? '/' : '/settings/connections';
        $_SESSION['oidc_oauth'] = [
            'state' => $state,
            'verifier' => $verifier,
            'expires_at' => time() + 600,
            'mode' => $mode,
            'user_id' => $this->app->user['id'] ?? null,
            'session_version' => (int) ($_SESSION['session_version'] ?? 0),
            'next' => AuthSession::safeNext($input['next'] ?? $defaultNext, $defaultNext),
        ];
        $challenge = rtrim(strtr(base64_encode(hash('sha256', $verifier, true)), '+/', '-_'), '=');
        $client = $this->oidcClient ?? new OidcClient($this->app->config['oidc'] ?? []);
        $this->app->json(['url' => $client->authorizeUrl($this->oidcRedirectUri(), $state, $challenge)]);
    }

    private function callbackOidc(): never
    {
        $pending = $_SESSION['oidc_oauth'] ?? null;
        unset($_SESSION['oidc_oauth']);
        $state = $_GET['state'] ?? null;
        $code = $_GET['code'] ?? null;
        if (!is_array($pending) || ($pending['expires_at'] ?? 0) < time() || !is_string($state)
            || !hash_equals($pending['state'], $state)) {
            throw new HttpError(403, 'OIDC 授权状态已失效，请重新开始');
        }
        if (isset($_GET['error'])) {
            throw new HttpError(422, 'OIDC 授权已取消，请返回登录页重试');
        }
        if (!is_string($code) || !preg_match('/^[A-Za-z0-9._~-]{1,1024}$/D', $code)) {
            throw new HttpError(422, 'OIDC 授权码无效');
        }
        $mode = $pending['mode'];
        if ($mode === 'login' && $this->app->user !== null) {
            throw new HttpError(403, '浏览器已登录其他账号，请重新开始 OIDC 授权');
        }
        if ($mode !== 'login' && ($this->app->user === null || $this->app->user['id'] !== $pending['user_id']
            || (int) ($_SESSION['session_version'] ?? 0) !== $pending['session_version'])) {
            throw new HttpError(403, '当前账号已变化，请重新开始关联');
        }
        $identity = ($this->oidcClient ?? new OidcClient($this->app->config['oidc'] ?? []))->identity($code, $pending['verifier'], $this->oidcRedirectUri());
        $query = $this->app->db->prepare("SELECT u.* FROM oauth_accounts o JOIN users u ON u.id=o.user_id WHERE o.provider='oidc' AND o.provider_user_id=?");
        $query->execute([$identity['id']]);
        $linked = $query->fetch();
        if ($mode === 'link') {
            if ($linked && $linked['id'] !== $this->app->user['id']) {
                throw new HttpError(409, '此 OIDC 账号已关联其他本站账号');
            }
            $query = $this->app->db->prepare("SELECT provider_user_id FROM oauth_accounts WHERE provider='oidc' AND user_id=?");
            $query->execute([$this->app->user['id']]);
            $existing = $query->fetchColumn();
            if ($existing !== false && (string) $existing !== $identity['id']) {
                throw new HttpError(409, '本站账号已关联其他 OIDC 身份，请先取消原关联');
            }
            if (!$linked) {
                try {
                    $query = $this->app->db->prepare("INSERT INTO oauth_accounts(provider,provider_user_id,user_id,provider_login,created_at) VALUES('oidc',?,?,?,?)");
                    $query->execute([$identity['id'], $this->app->user['id'], $identity['login'], $this->app->now()]);
                } catch (PDOException $error) {
                    if (($error->errorInfo[1] ?? null) === 19) {
                        throw new HttpError(409, 'OIDC 关联已变化，请刷新重试');
                    }
                    throw $error;
                }
            }
            $this->redirect($pending['next']);
        }
        if ($linked === false) {
            $linked = $this->register($identity, 'oidc');
        }
        if (($linked['status'] ?? 'active') !== 'active') {
            throw new HttpError(403, '该账号当前不可登录');
        }
        $query = $this->app->db->prepare("UPDATE oauth_accounts SET provider_login=? WHERE provider='oidc' AND provider_user_id=?");
        $query->execute([$identity['login'], $identity['id']]);
        $result = AuthSession::beginLogin($this->app, $linked, (int) $linked['session_version'], $pending['next'], 'oidc');
        if ($result['two_factor_required'] ?? false) {
            header('Location: /account/two-factor', true, 303);
            exit;
        }
        $this->redirect($result['next']);
    }

    private function register(array $identity, string $provider = 'github'): array
    {
        InviteCodes::assertOAuthRegistrationAllowed($this->app);
        $query = $this->app->db->prepare('SELECT 1 FROM users WHERE email=?'); $query->execute([$identity['email']]);
        if ($query->fetchColumn()) throw new HttpError(409, '此邮箱已有本站账号，请先用原方式登录，再在账户设置中关联第三方登录');
        $prefix = $provider === 'oidc' ? 'sso_' : 'gh_';
        $username = preg_replace('/[^A-Za-z0-9_-]/', '_', $identity['login']);
        if (strlen($username) < 3) $username = $prefix . $username;
        $username = substr($username, 0, 32); $candidate = $username;
        $query = $this->app->db->prepare('SELECT 1 FROM users WHERE username=? UNION ALL SELECT 1 FROM username_aliases WHERE username=?');
        for ($attempt = 0; $attempt < 8; $attempt++) {
            $query->execute([$candidate, $candidate]);
            if (!$query->fetchColumn()) break;
            $candidate = substr($username, 0, 23) . '_' . bin2hex(random_bytes(4));
        }
        $user = ['id' => $this->app->id(), 'username' => $candidate, 'display_name' => $identity['display_name'], 'created_at' => $this->app->now(), 'session_version' => 0];
        $this->app->db->beginTransaction();
        try {
            // This random verifier is never disclosed and password login is explicitly disabled.
            $query = $this->app->db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,display_name,password_enabled) VALUES(?,?,?,?,?,?,0)');
            $query->execute([$user['id'], $candidate, $identity['email'], password_hash(bin2hex(random_bytes(48)), PASSWORD_DEFAULT), $user['created_at'], $identity['display_name']]);
            $query = $this->app->db->prepare('INSERT INTO oauth_accounts(provider,provider_user_id,user_id,provider_login,created_at) VALUES(?,?,?,?,?)');
            $query->execute([$provider, $identity['id'], $user['id'], $identity['login'], $user['created_at']]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) $this->app->db->rollBack();
            if ($error instanceof PDOException && ($error->errorInfo[1] ?? null) === 19) throw new HttpError(409, '账号信息已变化，请重新登录或关联已有账号');
            throw $error;
        }
        return $user;
    }

    private function connections(): never
    {
        $query = $this->app->db->prepare('SELECT provider,provider_login,created_at FROM oauth_accounts WHERE user_id=?');
        $query->execute([$this->app->user['id']]);
        $rows = [];
        foreach ($query->fetchAll() as $entry) {
            $rows[$entry['provider']] = $entry;
        }
        $gh = $rows['github'] ?? null;
        $oidc = $rows['oidc'] ?? null;
        $query = $this->app->db->prepare('SELECT password_enabled FROM users WHERE id=?'); $query->execute([$this->app->user['id']]);
        $this->app->json([
            'github' => [
                'enabled' => $this->enabled(),
                'configured' => $this->configured(),
                'connected' => (bool) $gh,
                'login' => $gh['provider_login'] ?? null,
                'created_at' => $gh['created_at'] ?? null,
            ],
            'oidc' => [
                'enabled' => $this->oidcEnabled(),
                'configured' => $this->oidcConfigured(),
                'name' => $this->oidcName(),
                'connected' => (bool) $oidc,
                'login' => $oidc['provider_login'] ?? null,
                'created_at' => $oidc['created_at'] ?? null,
            ],
            'has_password' => (bool) $query->fetchColumn(),
        ]);
    }

    private function unlink(array $user, string $provider = 'github'): never
    {
        $input = $this->app->input(); $password = $input['current_password'] ?? null;
        if (!is_string($password) || strlen($password) > 1024) throw new HttpError(422, '请填写当前本站密码');
        AuthSession::rateLimit($this->app, $provider . '-unlink', $user['id'] . "\0" . $this->app->clientAddress(), 10, 900);
        $query = $this->app->db->prepare('SELECT password_hash,password_enabled FROM users WHERE id=?'); $query->execute([$user['id']]); $row = $query->fetch();
        if (!$row || !(bool) $row['password_enabled']) throw new HttpError(409, '请先设置本站密码，保留可用的登录方式后再取消第三方账号关联');
        if (!password_verify($password, $row['password_hash'])) throw new HttpError(401, '当前密码错误');
        $query = $this->app->db->prepare('DELETE FROM oauth_accounts WHERE provider=? AND user_id=?'); $query->execute([$provider, $user['id']]);
        if ($provider === 'github') {
            unset($_SESSION['github_reauthenticated_at'], $_SESSION['github_reauthenticated_user']);
        }
        $this->app->json(['ok' => true]);
    }

    private function rememberReauth(string $userId): void
    {
        $_SESSION['github_reauthenticated_at'] = time(); $_SESSION['github_reauthenticated_user'] = $userId;
    }
    private function redirectUri(): string { return $this->app->baseUrl() . '/auth/github/callback'; }
    private function oidcRedirectUri(): string { return $this->app->baseUrl() . '/auth/oidc/callback'; }
    private function redirect(string $next): never { header('Location: ' . AuthSession::safeNext($next), true, 303); exit; }
}
