<?php
declare(strict_types=1);
namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\LanguagePreferences;
use Gallery\SiteRoutes;

final class PresentationRoutesModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method,string $path): bool
    {
        if ($path==='/api/manage/presentation-routes') {
            AuthSession::browser($this->app);$this->app->requireAdmin();
            $routes=new SiteRoutes($this->app);
            if ($method==='GET') $this->app->json(['presentation'=>$routes->publicState(),'configuration_valid'=>$routes->state()['configuration_valid']]);
            if ($method==='PATCH') {
                $this->app->authorizeMutation();$this->app->json(['presentation'=>$routes->update($this->app->input())]);
            }
            throw new HttpError(405,'页面路由管理仅支持GET或PATCH');
        }
        if ($path==='/api/language') {
            if ($method==='GET') $this->app->json(['presentation'=>(new SiteRoutes($this->app))->publicState()]);
            if ($method==='POST') {
                if ($this->app->apiAuthenticated) throw new HttpError(400,'界面语言选择需要浏览器会话');
                $this->app->authorizeMutation(true);
                $this->app->json(['presentation'=>(new LanguagePreferences($this->app))->choose($this->app->input())]);
            }
            throw new HttpError(405,'语言选择仅支持GET或POST');
        }
        return false;
    }
}
