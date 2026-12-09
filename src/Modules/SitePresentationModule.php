<?php
declare(strict_types=1);
namespace Gallery\Modules;
use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\SitePresentation;

final class SitePresentationModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method,string $path): bool
    {
        if (!in_array($path,['/api/manage/presentation','/api/cookie-consent'],true)) return false;
        $display=new SitePresentation($this->app);
        if ($path==='/api/manage/presentation') {
            AuthSession::browser($this->app); $this->app->requireAdmin();
            if ($method==='GET') $this->app->json(['settings'=>$display->settings(),'display'=>$display->publicState()]);
            if ($method==='PATCH') {
                $this->app->authorizeMutation();
                $settings=$display->update($this->app->input());
                $this->app->json(['settings'=>$settings,'display'=>$display->publicState()]);
            }
            throw new HttpError(405,'站点展示管理仅支持 GET 或 PATCH');
        }
        if ($method==='GET') $this->app->json(['display'=>$display->publicState()]);
        if ($this->app->apiAuthenticated) throw new HttpError(400,'Cookie 选择需要浏览器会话，请勿附带 API 密钥');
        if ($method==='POST') {
            $this->app->authorizeMutation(true);
            AuthSession::rateLimit($this->app,'cookie-choice',$this->app->clientAddress(),120,900);
            $this->app->json(['ok'=>true,'display'=>$display->choose($this->app->input())]);
        }
        if ($method==='DELETE') {
            $this->app->authorizeMutation(true);
            $this->app->json(['ok'=>true,'display'=>$display->revoke()]);
        }
        throw new HttpError(405,'Cookie 选择仅支持 GET、POST 或 DELETE');
    }
}
