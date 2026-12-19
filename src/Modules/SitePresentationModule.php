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
        if ($path==='/api/theme.css') {
            if (!in_array($method,['GET','HEAD'],true)) throw new HttpError(405,'主题样式仅支持 GET 或 HEAD');
            $display=new SitePresentation($this->app);
            if (isset($_GET['a'])) {
                $raw=$_GET['a'];
                if (!is_string($raw)||!preg_match('/^[0-9a-fA-F]{6}$/D',$raw)) throw new HttpError(400,'主题色值参数无效');
                $validated=SitePresentation::validateAccent('#'.$raw);
                $accent=SitePresentation::resolveAccent($validated);
            } else {
                $accent=$display->themeAccent();
            }
            header('Content-Type: text/css; charset=utf-8');
            header('X-Content-Type-Options: nosniff');
            header('Cache-Control: no-cache');
            if ($method!=='HEAD') echo SitePresentation::themeCss($accent);
            return true;
        }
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
