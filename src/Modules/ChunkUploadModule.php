<?php
declare(strict_types=1);
namespace Gallery\Modules;
use Gallery\App;
use Gallery\ChunkUploads;
use Gallery\HttpError;

final class ChunkUploadModule
{
    public function __construct(private readonly App $app) {}
    public function handle(string $method, string $path): bool
    {
        if (!preg_match('#^/api/uploads(?:/([a-f0-9]{20})(?:/(complete|chunks/([0-9]{1,3})))?)?$#D', $path, $match)) return false;
        $this->app->requireFeature('accounts'); $this->app->requireFeature('uploads'); $this->app->requireFeature('chunked_uploads'); $this->app->requireUser();
        $service = new ChunkUploads($this->app); $id = $match[1] ?? null; $action = $match[2] ?? null;
        if ($method === 'GET' && $id !== null && $action === null) $this->app->json(['upload' => $service->status($id)]);
        $this->app->authorizeMutation();
        if ($method === 'POST' && $id === null) $this->app->json(['upload' => $service->create($this->app->input())], 201);
        if ($method === 'DELETE' && $id !== null && $action === null) { $service->cancel($id); $this->app->json(['ok' => true]); }
        if ($method === 'PUT' && $id !== null && str_starts_with((string) $action, 'chunks/')) {
            if (strtolower(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]) !== 'application/octet-stream') throw new HttpError(415, '分片需要 application/octet-stream 原始字节');
            if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > ChunkUploads::CHUNK_SIZE) throw new HttpError(413, '分片超过 1 MiB');
            $bytes = file_get_contents('php://input', false, null, 0, ChunkUploads::CHUNK_SIZE + 1);
            if (!is_string($bytes) || strlen($bytes) > ChunkUploads::CHUNK_SIZE) throw new HttpError(413, '分片超过 1 MiB');
            $this->app->json(['upload' => $service->put($id, (int) $match[3], $bytes)]);
        }
        if ($method === 'POST' && $id !== null && $action === 'complete') {
            $result = $service->complete($id);
            $this->app->json(['items' => array_map(fn (array $row): array => $this->app->imageView($row), $result['items']), 'delete_tokens' => (object) $result['delete_tokens']], $result['created'] ? 201 : 200);
        }
        throw new HttpError(405, '该分片上传接口不支持此请求方法');
    }
}
