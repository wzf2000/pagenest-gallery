<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\HttpError;
use Gallery\SiteRoutes;
use Gallery\Migration\LegacyRoutes;

/** Public metadata sharing and an explicit, credential-free uploader template. */
final class SharingModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (!in_array($path, ['/oembed', '/api/sharex-config'], true)) {
            return false;
        }
        if ($method !== 'GET') {
            throw new HttpError(405, '分享配置接口仅支持 GET 请求');
        }
        if ($path === '/api/sharex-config') {
            $this->shareX();
        }
        $this->oembed();
    }

    private function oembed(): never
    {
        $this->app->requireFeature('oembed');
        if ($this->app->config['site']['private'] && $this->app->user === null) {
            throw new HttpError(401, '请先登录以访问本站内容');
        }
        $format = $_GET['format'] ?? 'json';
        if (!is_string($format) || !in_array($format, ['json', 'xml'], true)) {
            throw new HttpError(422, 'oEmbed 格式需为 json 或 xml');
        }
        $url = $_GET['url'] ?? null;
        if (!is_string($url) || strlen($url) > 2048 || preg_match('/[\x00-\x20\x7F\\\\]/', $url)) {
            throw new HttpError(422, '请提供本站图片页面的完整 URL');
        }
        $parts = parse_url($url);
        $base = parse_url($this->app->baseUrl());
        if ($parts === false || $this->origin($parts) !== $this->origin($base)
            || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) {
            throw new HttpError(422, 'oEmbed 只接受本站图片页面，不会抓取外部地址');
        }
        $viewer = rtrim($parts['path'] ?? '', '/') ?: '/';
        // Imported identities have priority. Optional presentation routes only
        // normalize a path that has no explicit legacy mapping.
        $alias = (new LegacyRoutes($this->app))->lookup($viewer);
        if ($alias !== null) {
            if ($alias['kind'] !== 'image') throw new HttpError(422, 'oEmbed 只接受本站图片页面，不会抓取外部地址');
            $id = $alias['target_id'];
        } else {
            $viewer = (new SiteRoutes($this->app))->normalize($viewer);
            if (!preg_match('#^/image/([a-f0-9]{20})$#D', $viewer, $matches)) {
                throw new HttpError(422, 'oEmbed 只接受本站图片页面，不会抓取外部地址');
            }
            $id = $matches[1];
        }
        $maximumWidth = $this->bound($_GET['maxwidth'] ?? null);
        $maximumHeight = $this->bound($_GET['maxheight'] ?? ($_GET['maxHeight'] ?? null));
        $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
        $query->execute([$id]);
        $image = $query->fetch();
        if (!$image || !$this->app->imageVisible($image) || ($image['moderation_status'] ?? 'approved') !== 'approved') {
            throw new HttpError(404, '未找到可分享的图片');
        }
        $owner = null;
        if ($image['user_id'] !== null) {
            $query = $this->app->db->prepare('SELECT username, display_name, profile_private, content_blocked, status FROM users WHERE id = ?');
            $query->execute([$image['user_id']]);
            $owner = $query->fetch();
            // Staff previews do not grant a public embed for blocked content.
            if (!$owner || (bool) $owner['content_blocked'] || $owner['status'] !== 'active') {
                throw new HttpError(404, '未找到可分享的图片');
            }
        }
        $visibility = $image['visibility'];
        if ($image['album_id'] !== null) {
            $query = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
            $query->execute([$image['album_id']]);
            $album = $query->fetch();
            if (!$album || !(new AlbumAccess($this->app))->visible($album)) {
                throw new HttpError(404, '未找到可分享的图片');
            }
            $parent = (new AlbumAccess($this->app))->effectiveVisibility($album);
            $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
            if ($rank[$parent] > $rank[$visibility]) {
                $visibility = $parent;
            }
        }
        // Embedding supplies no user/session grant to the external viewer.
        // Owner and manager privileges must never turn protected data public.
        if ($visibility === 'private' || ($visibility === 'unlisted' && $this->app->user === null)) {
            throw new HttpError(401, '该图片不提供公开嵌入信息');
        }
        [$thumbWidth, $thumbHeight] = $this->dimensions($image, 320);
        $media = $this->app->baseUrl() . '/media/' . rawurlencode($image['id']);
        $body = [
            'version' => '1.0', 'title' => $image['title'],
            'thumbnail_url' => $media . '/thumb', 'thumbnail_width' => $thumbWidth, 'thumbnail_height' => $thumbHeight,
            'provider_name' => $this->app->publicSite()['name'], 'provider_url' => $this->app->baseUrl() . '/',
            'cache_age' => 0,
        ];
        if (str_starts_with($image['mime'], 'video/')) {
            [$width, $height] = $this->videoDimensions($image, $maximumWidth, $maximumHeight);
            $body += [
                'type' => 'video', 'width' => $width, 'height' => $height,
                'html' => '<video controls playsinline preload="metadata" width="' . $width . '" height="' . $height
                    . '" src="' . $this->htmlAttribute($media . '/original')
                    . '" poster="' . $this->htmlAttribute($media . '/medium') . '"></video>',
            ];
        } else {
            $variant = null;
            foreach (['medium' => 1280, 'thumb' => 320] as $name => $maximum) {
                [$width, $height] = $this->dimensions($image, $maximum);
                if ($width <= $maximumWidth && $height <= $maximumHeight) {
                    $variant = [$name, $width, $height];
                    break;
                }
            }
            if ($variant === null) {
                throw new HttpError(422, '指定尺寸小于已有预览图；请扩大 maxwidth/maxheight');
            }
            [$name, $width, $height] = $variant;
            $body += ['type' => 'photo', 'url' => $media . '/' . $name, 'width' => $width, 'height' => $height];
        }
        if ($owner && $this->app->features['accounts'] && !(bool) $owner['profile_private']) {
            $body['author_name'] = $owner['display_name'] ?: $owner['username'];
            $body['author_url'] = $this->app->baseUrl() . (new SiteRoutes($this->app))->viewer('user', $owner['username']);
        }
        $this->response($body, $format);
    }

    private function shareX(): never
    {
        $this->app->requireFeature('accounts');
        $this->app->requireFeature('api_keys');
        $this->app->requireFeature('api_v1');
        $this->app->requireUser();
        if ($this->app->apiAuthenticated) {
            throw new HttpError(400, '请在浏览器登录后下载上传配置');
        }
        header('Content-Disposition: attachment; filename="gallery.sxcu"');
        $this->app->json([
            'Name' => $this->app->publicSite()['name'],
            'DestinationType' => 'ImageUploader', 'RequestMethod' => 'POST',
            'RequestURL' => $this->app->baseUrl() . '/api/1/upload',
            'Headers' => ['X-API-Key' => 'API_KEY'],
            'Body' => 'MultipartFormData', 'Arguments' => ['format' => 'json'], 'FileFormName' => 'source',
            'URL' => '{json:image.url}', 'ThumbnailURL' => '{json:image.thumb.url}',
            'ErrorMessage' => '{json:error.message}',
        ]);
    }

    private function origin(array $url): ?string
    {
        $scheme = strtolower($url['scheme'] ?? '');
        $host = strtolower($url['host'] ?? '');
        if (!in_array($scheme, ['http', 'https'], true) || $host === '') {
            return null;
        }
        return $scheme . '://' . $host . ':' . ($url['port'] ?? ($scheme === 'https' ? 443 : 80));
    }

    private function bound(mixed $value): int
    {
        if ($value === null) {
            return 8192;
        }
        if (!is_string($value) || !preg_match('/^[1-9][0-9]{0,3}$/D', $value) || (int) $value > 8192) {
            throw new HttpError(422, '嵌入尺寸需为 1–8192 的整数');
        }
        return (int) $value;
    }

    private function dimensions(array $image, int $maximum): array
    {
        $scale = min(1.0, $maximum / max((int) $image['width'], (int) $image['height']));
        return [max(1, (int) round((int) $image['width'] * $scale)), max(1, (int) round((int) $image['height'] * $scale))];
    }

    private function videoDimensions(array $image, int $maximumWidth, int $maximumHeight): array
    {
        $width = max(1, (int) $image['width']);
        $height = max(1, (int) $image['height']);
        $scale = min(1.0, $maximumWidth / $width, $maximumHeight / $height);
        return [max(1, (int) floor($width * $scale)), max(1, (int) floor($height * $scale))];
    }

    private function htmlAttribute(string $value): string
    {
        return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
    }

    private function response(array $body, string $format): never
    {
        // Results can depend on a browser grant, and media permissions may
        // change later. Never emit public cache headers or signed cloud URLs.
        header('Cache-Control: private, no-store');
        header('Vary: Cookie, Authorization');
        if ($format === 'json') $this->app->json($body);
        header('Content-Type: text/xml; charset=UTF-8');
        echo '<?xml version="1.0" encoding="UTF-8"?>' . "\n<oembed>\n";
        foreach ($body as $name => $value) {
            // Field names are the fixed scalar oEmbed vocabulary above. Strip
            // non-XML controls from migrated text and encode markup as text.
            $text = preg_replace('/[^\x{9}\x{A}\x{D}\x{20}-\x{D7FF}\x{E000}-\x{FFFD}\x{10000}-\x{10FFFF}]/u', '', (string) $value);
            $text = htmlspecialchars($text ?? '', ENT_QUOTES | ENT_XML1 | ENT_SUBSTITUTE, 'UTF-8');
            echo '  <' . $name . '>' . $text . '</' . $name . ">\n";
        }
        echo '</oembed>';
        exit;
    }
}
