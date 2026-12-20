<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\InviteCodes;
use Gallery\Roles;

/** Admin browser-only invite code management endpoints (/api/manage/invites). */
final class InvitesModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/manage/invites' && !preg_match('#^/api/manage/invites/([a-f0-9]{20})$#D', $path, $matches)) {
            return false;
        }

        Roles::requireAdmin($this->app);
        $admin = AuthSession::browser($this->app);
        $this->app->requireFeature('invite_codes');

        if ($path === '/api/manage/invites') {
            if ($method === 'GET') {
                $this->app->json([
                    'registration_mode' => InviteCodes::registrationMode($this->app),
                    'items' => InviteCodes::listAll($this->app),
                ]);
            }
            if ($method === 'POST') {
                $this->app->authorizeMutation();
                $created = InviteCodes::create($this->app, $admin, $this->app->input());
                $this->app->json($created, 201);
            }
            throw new HttpError(405, '邀请码管理接口不支持此请求方法');
        }

        if ($method !== 'DELETE') {
            throw new HttpError(405, '吊销邀请码需要 DELETE 请求');
        }
        $this->app->authorizeMutation();
        $invite = InviteCodes::revoke($this->app, $admin, $matches[1]);
        $this->app->json(['ok' => true, 'invite' => $invite]);
    }
}
