<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use Gallery\StorageGovernance;

/** Account-scoped storage usage, quota, and duplicate inspection endpoint. */
final class StorageGovernanceModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/account/storage') {
            return false;
        }
        $this->app->requireFeature('accounts');
        $user = $this->app->requireUser();
        if ($method !== 'GET') {
            throw new HttpError(405, '存储统计接口仅支持 GET 请求');
        }
        $this->app->json((new StorageGovernance($this->app))->personalBreakdown($user['id']));
    }
}
