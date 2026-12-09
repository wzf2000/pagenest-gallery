<?php
declare(strict_types=1);
namespace Gallery\Modules;
use Gallery\App;
use Gallery\AbuseProtection;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\Roles;

final class AbuseModule
{
    public function __construct(private readonly App $app) {}
    public function handle(string $method,string $path): bool
    {
        if($path!=='/api/manage/abuse')return false;
        Roles::requireAdmin($this->app);AuthSession::browser($this->app);
        $policy=new AbuseProtection($this->app);
        if($method==='GET')$this->app->json(['abuse'=>$policy->adminState()]);
        if($method==='PATCH'){
            $this->app->authorizeMutation();$this->app->json(['abuse'=>$policy->update($this->app->input())]);
        }
        throw new HttpError(405,'防滥用设置仅支持GET或PATCH');
    }
}
