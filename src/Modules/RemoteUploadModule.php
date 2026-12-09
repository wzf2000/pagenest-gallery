<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\ContentMetadata;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\RemoteImageFetcher;
use Gallery\UploadService;

final class RemoteUploadModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/images/from-url') {
            return false;
        }
        $this->app->requireFeature('remote_uploads');
        $this->app->requireFeature('uploads');
        if ($method !== 'POST') {
            throw new HttpError(405, '远程图片上传需要 POST 请求');
        }
        if ($this->app->user === null) {
            $this->app->requireFeature('guest_uploads');
        }
        $this->app->authorizeMutation(true);
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['url', 'title', 'description', 'visibility', 'album_id', 'tags', 'category_id', 'sensitive', 'expires_at', 'expires_in', 'exif_mode', 'is_panorama', 'deduplicate', 'captcha_token', 'cf-turnstile-response', 'h-captcha-response', 'g-recaptcha-response']) !== []) {
            throw new HttpError(422, '远程上传字段无效');
        }
        $url = $input['url'] ?? null;
        if (!is_string($url)) {
            throw new HttpError(422, '请填写远程图片链接');
        }
        $upload = new UploadService($this->app);
        // Check metadata/target privileges before spending any network request.
        $upload->visibility($input['visibility'] ?? 'public');
        $upload->albumId($input['album_id'] ?? null);
        $upload->text($input['description'] ?? '', 5000, '描述');
        if (array_key_exists('title', $input)) {
            $upload->text($input['title'], 200, '标题');
        }
        (new ContentMetadata($this->app))->validateInput($input);
        (new \Gallery\MediaDetails($this->app))->validateUpload($input);
        // A rejected remote fetch still consumes this small network-work quota;
        // the normal upload pipeline charges its separate image quota only once.
        AuthSession::rateLimit($this->app, 'remote-fetch-ip', $this->app->clientAddress(), 10, 60);
        unset($input['url']);
        $asset = (new RemoteImageFetcher($this->app->config['var_dir'] . '/incoming', $this->app->config['max_upload_bytes']))->fetch($url);
        try {
            $mime = (new \finfo(FILEINFO_MIME_TYPE))->file($asset['path']);
            if (!is_string($mime) || !str_starts_with($mime, 'image/')) {
                throw new HttpError(415, '网址上传仅支持图片；视频请从本机文件选择上传');
            }
            $result = $upload->uploadManagedFile($asset['path'], $input, $asset['filename']);
            $response = [
                'items' => array_map(fn (array $row): array => $this->app->imageView($row), $result['items']),
                'delete_tokens' => (object) $result['delete_tokens'],
            ];
        } finally {
            // UploadService may already have moved the staging file. Always
            // reclaim it when validation, quota or object storage fails.
            if (is_file($asset['path'])) {
                @unlink($asset['path']);
            }
        }
        $this->app->json($response, 201);
    }
}
