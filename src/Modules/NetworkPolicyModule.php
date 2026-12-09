<?php
declare(strict_types=1);
namespace Gallery\Modules;
use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\NetworkPolicy;
use Gallery\Roles;

final class NetworkPolicyModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/manage/network') return false;
        AuthSession::browser($this->app); Roles::requireAdmin($this->app);
        $this->app->requireFeature('management');
        $policy = new NetworkPolicy($this->app);
        if ($method === 'GET') {
            try { $this->app->json(['network' => $policy->settings(), 'needs_repair' => false]); }
            catch (HttpError $error) {
                if ($error->status !== 503) throw $error;
                $this->app->json(['network' => NetworkPolicy::normalize([]), 'needs_repair' => true]);
            }
        }
        if ($method !== 'PATCH') throw new HttpError(405, '网络策略仅支持GET或PATCH');
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if (array_key_exists('rules', $input) || array_key_exists('trusted_proxies', $input)) $this->app->requireFeature('ip_bans');
        if (array_key_exists('limits', $input)) $this->app->requireFeature('upload_limits');
        $this->app->json(['network' => $policy->update($input)]);
    }
}
