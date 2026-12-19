<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\DropLinks;
use Gallery\HttpError;

/** Collaborative write-only upload drop links (/api/drops* and /api/drop/:token*). */
final class DropModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        // Owner management endpoints
        if ($path === '/api/drops') {
            $this->app->requireFeature('drop_links');
            $this->app->requireFeature('uploads');
            $this->app->requireFeature('albums');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            $service = new DropLinks($this->app);
            if ($method === 'GET') {
                $albumId = $_GET['album_id'] ?? null;
                if ($albumId !== null && !is_string($albumId)) {
                    throw new HttpError(422, '相册标识参数无效');
                }
                $this->app->json(['items' => $service->listForOwner($user['id'], $albumId)]);
            }
            if ($method === 'POST') {
                $this->app->authorizeMutation();
                $this->app->json(['drop' => $service->create($user, $this->app->input())], 201);
            }
            throw new HttpError(405, '收集链接管理接口不支持此请求方法');
        }

        if (preg_match('#^/api/drops/([a-f0-9]{20})$#D', $path, $match)) {
            $this->app->requireFeature('drop_links');
            $this->app->requireFeature('uploads');
            $this->app->requireFeature('albums');
            $this->app->requireFeature('accounts');
            $user = $this->app->requireUser();
            $service = new DropLinks($this->app);
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json(['drop' => $service->update($user, $match[1], $this->app->input())]);
            }
            if ($method === 'DELETE') {
                $this->app->authorizeMutation();
                $permanent = ($_GET['permanent'] ?? '') === '1';
                $this->app->json($service->revokeOrDelete($user, $match[1], $permanent));
            }
            throw new HttpError(405, '收集链接接口不支持此请求方法');
        }

        // Public visitor metadata: GET /api/drop/:token (zero-read of album contents!)
        if (preg_match('#^/api/drop/([A-Za-z0-9_-]{8,64})$#D', $path, $match)) {
            $this->app->requireFeature('drop_links');
            $this->app->requireFeature('uploads');
            $this->app->requireFeature('albums');
            if ($method !== 'GET') {
                throw new HttpError(405, '收集箱信息仅支持 GET 请求');
            }
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            $this->app->json((new DropLinks($this->app))->visitorInfo($match[1]));
        }

        // Public visitor unlock: POST /api/drop/:token/unlock
        if (preg_match('#^/api/drop/([A-Za-z0-9_-]{8,64})/unlock$#D', $path, $match)) {
            $this->app->requireFeature('drop_links');
            $this->app->requireFeature('uploads');
            $this->app->requireFeature('albums');
            if ($method !== 'POST') {
                throw new HttpError(405, '解锁收集链接需要 POST 请求');
            }
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '解锁收集链接需要浏览器会话');
            }
            $this->app->authorizeMutation(true);
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            $password = $this->app->input()['password'] ?? null;
            $this->app->json((new DropLinks($this->app))->unlock($match[1], $password));
        }

        // Public visitor write-only upload: POST /api/drop/:token/upload
        if (preg_match('#^/api/drop/([A-Za-z0-9_-]{8,64})/upload$#D', $path, $match)) {
            $this->app->requireFeature('drop_links');
            $this->app->requireFeature('uploads');
            $this->app->requireFeature('albums');
            if ($method !== 'POST') {
                throw new HttpError(405, '收集投递上传需要 POST 请求');
            }
            if ($this->app->apiAuthenticated) {
                throw new HttpError(400, '收集投递需要浏览器会话');
            }
            $this->app->authorizeMutation(true);
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            $files = $this->extractFiles();
            $this->app->json((new DropLinks($this->app))->upload($match[1], $files, $_POST), 201);
        }

        return false;
    }

    private function extractFiles(): array
    {
        $present = array_values(array_filter(
            ['files', 'file', 'source'],
            static fn (string $k): bool => isset($_FILES[$k])
        ));
        if (count($present) !== 1) {
            throw new HttpError(422, '请选择要上传的图片或视频文件（files[] 或 file）');
        }
        $entry = $_FILES[$present[0]];
        if (!is_array($entry) || !isset($entry['error'], $entry['tmp_name'], $entry['name'], $entry['size'])) {
            throw new HttpError(422, '上传数据不完整');
        }
        if (!is_array($entry['name'])) {
            return [$entry];
        }
        $maxBatch = max(1, (int) ($this->app->config['max_batch'] ?? 10));
        if (count($entry['name']) === 0 || count($entry['name']) > $maxBatch) {
            throw new HttpError(422, '本次上传的文件数量超出限制');
        }
        $files = [];
        foreach (array_keys($entry['name']) as $key) {
            $file = [];
            foreach (['name', 'tmp_name', 'error', 'size'] as $field) {
                if (!is_array($entry[$field]) || !array_key_exists($key, $entry[$field]) || is_array($entry[$field][$key])) {
                    throw new HttpError(422, '上传字段格式无效');
                }
                $file[$field] = $entry[$field][$key];
            }
            $files[] = $file;
        }
        return $files;
    }
}
