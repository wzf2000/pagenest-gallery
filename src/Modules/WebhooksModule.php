<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\Roles;
use Gallery\Webhooks;

/** Admin-only Webhook configuration, test dispatch, and delivery outbox inspection. */
final class WebhooksModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/manage/webhooks') {
            $this->guard();
            $service = new Webhooks($this->app);
            if ($method === 'GET') {
                $this->app->json($service->listForAdmin());
            }
            if ($method === 'POST') {
                $this->app->authorizeMutation();
                $this->app->json(['webhook' => $service->create($this->app->input())], 201);
            }
            throw new HttpError(405, 'Webhook 接口不支持此请求方法');
        }
        if ($path === '/api/manage/webhooks/deliveries') {
            $this->guard();
            if ($method !== 'GET') {
                throw new HttpError(405, '投递日志仅支持 GET 请求');
            }
            $this->app->json((new Webhooks($this->app))->listDeliveries($_GET));
        }
        if (preg_match('#^/api/manage/webhooks/deliveries/([a-f0-9]{20})/retry$#D', $path, $match)) {
            $this->guard();
            if ($method !== 'POST') {
                throw new HttpError(405, '重试投递需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $delivery = (new Webhooks($this->app))->retryDelivery($match[1]);
            $this->app->json(['ok' => true, 'delivery' => $delivery]);
        }
        if (preg_match('#^/api/manage/webhooks/([a-f0-9]{20})/test$#D', $path, $match)) {
            $this->guard();
            if ($method !== 'POST') {
                throw new HttpError(405, '测试发送需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $delivery = (new Webhooks($this->app))->enqueueTest($match[1]);
            $this->app->json(['ok' => true, 'queued' => true, 'delivery' => $delivery], 201);
        }
        if (preg_match('#^/api/manage/webhooks/([a-f0-9]{20})$#D', $path, $match)) {
            $this->guard();
            $service = new Webhooks($this->app);
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json(['webhook' => $service->update($match[1], $this->app->input())]);
            }
            if ($method === 'DELETE') {
                $this->app->authorizeMutation();
                $service->delete($match[1]);
                $this->app->json(['ok' => true]);
            }
            throw new HttpError(405, 'Webhook 接口不支持此请求方法');
        }
        return false;
    }

    private function guard(): void
    {
        $this->app->requireFeature('management');
        $this->app->requireFeature('webhooks');
        Roles::requireAdmin($this->app);
        AuthSession::browser($this->app);
    }
}
