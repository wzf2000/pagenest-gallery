<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\UserSessions;

/** Browser-authenticated active session management and mass API key revocation endpoints. */
final class SessionsModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/account/sessions') {
            $user = AuthSession::browser($this->app);
            if ($method !== 'GET') {
                throw new HttpError(405, '活跃会话列表仅支持 GET 请求');
            }
            $this->app->json((new UserSessions($this->app))->listActive((string) $user['id']));
        }

        if ($path === '/api/account/sessions/revoke-others') {
            $user = AuthSession::browser($this->app);
            if ($method !== 'POST') {
                throw new HttpError(405, '下线其他设备需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json((new UserSessions($this->app))->revokeOthers($user));
        }

        if (preg_match('#^/api/account/sessions/([a-f0-9]{20})$#D', $path, $matches)) {
            $user = AuthSession::browser($this->app);
            if ($method !== 'DELETE') {
                throw new HttpError(405, '撤销会话需要 DELETE 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json((new UserSessions($this->app))->revokeOne($user, $matches[1]));
        }

        if ($path === '/api/account/api-keys/revoke-all') {
            $user = AuthSession::browser($this->app);
            if ($method !== 'POST') {
                throw new HttpError(405, '吊销全部 API 密钥需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json((new UserSessions($this->app))->revokeAllApiKeys($user));
        }

        return false;
    }
}
