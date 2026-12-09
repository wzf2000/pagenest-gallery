<?php
declare(strict_types=1);
namespace Gallery\Modules;

use Gallery\AccessConsent;
use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;

final class ConsentModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if (!in_array($path, ['/api/consent','/api/manage/consent'], true)) return false;
        $consent = new AccessConsent($this->app);
        if ($path === '/api/manage/consent') {
            AuthSession::browser($this->app); $this->app->requireAdmin();
            if ($method === 'GET') $this->app->json(['consent'=>$consent->publicState()]);
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json(['consent'=>$consent->update($this->app->input())]);
            }
            throw new HttpError(405, '访问确认管理仅支持GET或PATCH');
        }
        if ($method === 'GET') $this->app->json(['consent'=>$consent->publicState()]);
        if ($this->app->apiAuthenticated) throw new HttpError(400, '访问确认需要浏览器会话，请勿附带API密钥');
        if ($method === 'POST') {
            $this->app->authorizeMutation(true);
            AuthSession::rateLimit($this->app, 'access-consent', $this->app->clientAddress(), 60, 900);
            $this->app->json(['ok'=>true,'consent'=>$consent->accept($this->app->input())]);
        }
        if ($method === 'DELETE') {
            $this->app->authorizeMutation(true);
            $this->app->json(['ok'=>true,'consent'=>$consent->revoke()]);
        }
        throw new HttpError(405, '访问确认仅支持GET、POST或DELETE');
    }
}
