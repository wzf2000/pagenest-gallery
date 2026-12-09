<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\MediaDetails;

final class MediaPreferencesModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if (preg_match('#^/api/images/([a-f0-9]{20})/capture-info$#D', $path, $match)) {
            $this->app->requireFeature('accounts');
            $this->app->requireUser();
            if ($method !== 'POST') throw new HttpError(405, '读取已有图片拍摄信息需要POST');
            $this->app->authorizeMutation();
            if ($this->app->input() !== []) throw new HttpError(422, '读取拍摄信息不接受外部路径或选项');
            $row = (new MediaDetails($this->app))->refreshCaptureInfo($match[1]);
            $this->app->json(['image' => $this->app->imageView($row)]);
        }
        if ($path !== '/api/account/media-preferences') return false;
        $this->app->requireFeature('accounts');
        $this->app->requireUser();
        AuthSession::browser($this->app);
        $details = new MediaDetails($this->app);
        if ($method === 'GET') $this->app->json(['preferences' => $details->preferences()]);
        if ($method === 'PATCH') {
            $this->app->authorizeMutation();
            $this->app->json(['preferences' => $details->updatePreferences($this->app->input())]);
        }
        throw new HttpError(405, '媒体偏好仅支持GET或PATCH');
    }
}
