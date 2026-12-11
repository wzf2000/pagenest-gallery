<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AiVision;
use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\Roles;

/** Optional AI Vision & screenshot OCR management and image analysis trigger endpoints. */
final class AiModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/manage/ai') {
            $this->guardAdmin();
            $service = new AiVision($this->app);
            if ($method === 'GET') {
                $this->app->json($service->adminState());
            }
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json($service->updateConfig($this->app->input()));
            }
            throw new HttpError(405, 'AI 配置接口不支持此请求方法');
        }
        if ($path === '/api/manage/ai/backfill') {
            $this->guardAdmin();
            if ($method !== 'POST') {
                throw new HttpError(405, '批量回填需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json((new AiVision($this->app))->backfill($this->app->input(), $this->app->user));
        }
        if ($path === '/api/manage/ai/jobs') {
            $this->guardAdmin();
            if ($method !== 'GET') {
                throw new HttpError(405, 'AI 任务列表仅支持 GET 请求');
            }
            $this->app->json((new AiVision($this->app))->listJobs($_GET));
        }
        if (preg_match('#^/api/images/([a-f0-9]{20})/ai-analyze$#D', $path, $match)) {
            $this->app->requireFeature('ai_tagging');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            if ($method !== 'POST') {
                throw new HttpError(405, 'AI 分析需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $input = $this->app->input();
            if ($input !== [] && array_diff(array_keys($input), ['tasks']) !== []) {
                throw new HttpError(422, 'AI 分析参数无效');
            }
            $tasks = array_key_exists('tasks', $input) ? $input['tasks'] : null;
            if ($tasks !== null && !is_array($tasks)) {
                throw new HttpError(422, 'AI 分析任务列表格式无效');
            }
            $result = (new AiVision($this->app))->enqueueForImage($match[1], $tasks, $user, true);
            $this->app->json([
                'ok' => true,
                'queued' => true,
                'already_queued' => !$result['created'],
                'job' => $result['job'],
            ], $result['created'] ? 201 : 200);
        }
        return false;
    }

    private function guardAdmin(): void
    {
        $this->app->requireFeature('management');
        $this->app->requireFeature('ai_tagging');
        Roles::requireAdmin($this->app);
        AuthSession::browser($this->app);
    }
}
