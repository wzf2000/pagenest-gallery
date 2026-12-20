<?php
declare(strict_types=1);
namespace Gallery\Modules;
use Gallery\App;
use Gallery\AuthSession;
use Gallery\ChunkUploads;
use Gallery\HttpError;
use Gallery\SiteRoutes;

final class ChunkUploadModule
{
    public function __construct(private readonly App $app) {}
    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/uploads/preflight') {
            $this->app->requireFeature('uploads');
            if ($method !== 'POST') throw new HttpError(405, '上传预检仅支持 POST 请求');
            $user = $this->app->requireUser();
            $this->app->requireApiScope('upload');
            $this->app->authorizeMutation();
            AuthSession::rateLimit($this->app, 'upload-preflight', $user['id'], 60, 3600);
            $this->preflight($user);
        }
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

    private function preflight(array $user): never
    {
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['hashes']) !== []) {
            throw new HttpError(422, '预检请求参数无效');
        }
        $entries = $input['hashes'] ?? null;
        if (!is_array($entries) || !array_is_list($entries) || count($entries) < 1 || count($entries) > 50) {
            throw new HttpError(422, '请提供 1–50 个待预检文件指纹');
        }
        $requested = [];
        foreach ($entries as $entry) {
            if (!is_array($entry) || array_diff(array_keys($entry), ['sha256', 'size']) !== []) {
                throw new HttpError(422, '预检项格式无效');
            }
            $hash = $entry['sha256'] ?? null;
            $size = $entry['size'] ?? null;
            if (!is_string($hash) || !preg_match('/^[a-f0-9]{64}$/D', $hash)) {
                throw new HttpError(422, '预检文件 SHA-256 格式无效');
            }
            if (!is_int($size) || $size < 1 || $size > 256 * 1024 * 1024) {
                throw new HttpError(422, '预检文件大小无效');
            }
            $requested[$hash] = true;
        }
        $hashes = array_keys($requested);
        $marks = implode(',', array_fill(0, count($hashes), '?'));
        // Strictly scoped to the authenticated owner's non-deleted images.
        $stmt = $this->app->db->prepare(
            "SELECT * FROM images WHERE user_id = ? AND deleted_at IS NULL "
            . "AND (source_sha256 IN ($marks) OR sha256 IN ($marks)) "
            . 'ORDER BY created_at ASC, id ASC'
        );
        $stmt->execute([$user['id'], ...$hashes, ...$hashes]);
        $matches = [];
        $base = $this->app->baseUrl();
        $siteRoutes = new SiteRoutes($this->app);
        while ($row = $stmt->fetch(\PDO::FETCH_ASSOC)) {
            if (!$this->app->imageVisible($row)) {
                continue;
            }
            $id = rawurlencode((string) $row['id']);
            $item = [
                'id' => (string) $row['id'],
                'title' => (string) $row['title'],
                'filename' => (string) $row['filename'],
                'width' => (int) $row['width'],
                'height' => (int) $row['height'],
                'size' => (int) $row['size'],
                'mime' => (string) $row['mime'],
                'url' => $base . '/media/' . $id . '/original',
                'url_viewer' => $base . $siteRoutes->viewer('image', (string) $row['id'], (string) $row['title']),
                'thumb_url' => $base . '/media/' . $id . '/thumb',
                'medium_url' => $base . '/media/' . $id . '/medium',
                'visibility' => (string) $row['visibility'],
                'album_id' => $row['album_id'],
                'moderation_status' => (string) ($row['moderation_status'] ?? 'approved'),
                'owned' => true,
                'duplicate_reused' => true,
            ];
            foreach ([$row['source_sha256'] ?? '', $row['sha256'] ?? ''] as $candidate) {
                if (is_string($candidate) && isset($requested[$candidate]) && !isset($matches[$candidate])) {
                    $matches[$candidate] = $item;
                }
            }
        }
        $stmt->closeCursor();
        $this->app->json(['matches' => (object) $matches]);
    }
}
