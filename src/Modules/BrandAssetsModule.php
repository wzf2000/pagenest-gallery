<?php
declare(strict_types=1);
namespace Gallery\Modules;

use Gallery\App;
use Gallery\BrandAssets;
use Gallery\HttpError;
use Gallery\MediaPolicy;

final class BrandAssetsModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        $assets = new BrandAssets($this->app);
        if (preg_match('#^/brand-assets/(logo|favicon)$#D', $path, $matches)
            || preg_match('#^/api/manage/brand-assets/(watermark)$#D', $path, $matches)) {
            if (!in_array($method, ['GET', 'HEAD'], true)) throw new HttpError(405, '品牌素材只支持 GET 或 HEAD');
            $assets->stream($matches[1], $method === 'HEAD');
        }
        if (!in_array($path, ['/api/manage/brand-assets', '/api/manage/watermark'], true)) return false;
        $assets->administrator();
        if ($path === '/api/manage/brand-assets' && $method === 'GET') $this->app->json($assets->state());
        if ($path === '/api/manage/brand-assets' && in_array($method, ['POST', 'DELETE'], true)) {
            $this->app->authorizeMutation();
            $input = $this->app->input();
            if (array_diff(array_keys($input), ['kind', 'csrf']) !== []) throw new HttpError(422, '品牌素材只接受类型和上传文件');
            if ($method === 'POST') {
                if (!isset($_FILES['file']) || !is_array($_FILES['file'])) throw new HttpError(422, '请选择品牌图片');
                $assets->upload($input['kind'] ?? null, $_FILES['file']);
            } else $assets->remove($input['kind'] ?? null);
            $this->app->json($assets->state());
        }
        if ($path === '/api/manage/watermark' && $method === 'PATCH') {
            $this->app->authorizeMutation();
            $input = $this->app->input();
            if ($input === [] || array_diff(array_keys($input), ['enabled', 'opacity', 'position'])) throw new HttpError(422, '只可修改水印开关、透明度和位置');
            $values = [];
            foreach (['enabled' => 'watermark_enabled', 'opacity' => 'watermark_opacity', 'position' => 'watermark_position'] as $key => $field) if (array_key_exists($key, $input)) $values[$field] = $input[$key];
            (new MediaPolicy($this->app))->updateSettings($values);
            $this->app->json($assets->state());
        }
        throw new HttpError(405, '此品牌管理入口不支持该请求方法');
    }
}
