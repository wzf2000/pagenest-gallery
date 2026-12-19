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
        if ($path === '/api/account/storage') {
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'GET') {
                throw new HttpError(405, '存储统计接口仅支持 GET 请求');
            }
            $this->app->json((new StorageGovernance($this->app))->personalBreakdown($user['id']));
        }
        if ($path === '/api/account/storage/near-duplicates') {
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'GET') {
                throw new HttpError(405, '视觉相似检测接口仅支持 GET 请求');
            }
            $thresholdRaw = $_GET['threshold'] ?? '8';
            if (!is_string($thresholdRaw) || !preg_match('/^(?:0|[1-9][0-9]*)$/D', $thresholdRaw) || (int) $thresholdRaw > 24) {
                throw new HttpError(422, '相似度阈值需为 0–24 的整数');
            }
            $threshold = (int) $thresholdRaw;
            $groups = (new StorageGovernance($this->app))->nearDuplicateGroups($user['id'], $threshold, 50);
            $this->app->json([
                'threshold' => $threshold,
                'groups' => $groups,
            ]);
        }
        if ($path === '/api/account/storage/dedupe') {
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'POST') {
                throw new HttpError(405, '个人重复文件合并仅支持 POST 请求');
            }
            $this->app->authorizeMutation();
            $input = $this->app->input();
            if (array_diff(array_keys($input), ['sha256', 'keep_id']) !== []) {
                throw new HttpError(422, '重复文件合并参数无效');
            }
            $sha256 = $input['sha256'] ?? null;
            $keepId = $input['keep_id'] ?? null;
            if (!is_string($sha256) || ($keepId !== null && !is_string($keepId))) {
                throw new HttpError(422, '文件指纹或保留标识无效');
            }
            $result = (new StorageGovernance($this->app))->dedupeOwnGroup($user, $sha256, $keepId);
            $this->app->json(['ok' => true, 'dedupe' => $result]);
        }
        return false;
    }
}
