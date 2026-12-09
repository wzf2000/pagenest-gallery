<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;

/** A consent-based uploader for explicitly allowed parent websites. */
final class UploadPluginModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if (!in_array($path, ['/upload-plugin', '/api/upload-plugin'], true)) return false;
        $this->app->requireFeature('uploads');
        if (array_key_exists('upload_plugin', $this->app->features) && !$this->app->features['upload_plugin']) {
            throw new HttpError(403, '嵌入式上传功能已关闭');
        }
        if (!in_array($method, ['GET', 'HEAD'], true)) throw new HttpError(405, '上传插件页面仅支持 GET 或 HEAD');
        if ($this->app->config['site']['private'] && $this->app->user === null) {
            header('Content-Security-Policy: default-src \'none\'; frame-ancestors \'none\'');
            throw new HttpError(403, '请先在图床登录，再重新打开上传插件；浏览器阻止第三方 Cookie 时请选择新窗口上传');
        }
        $baseOrigin = self::origin($this->app->baseUrl());
        $configured = $this->app->config['upload_plugin_origins'] ?? [];
        if (!is_array($configured) || !array_is_list($configured) || count($configured) > 100) {
            throw new HttpError(503, '上传插件来源配置无效');
        }
        $allowed = [$baseOrigin];
        foreach ($configured as $value) {
            if (!is_string($value)) throw new HttpError(503, '上传插件来源配置无效');
            try { $allowed[] = self::origin($value); }
            catch (HttpError) { throw new HttpError(503, '上传插件来源配置无效'); }
        }
        if ($path === '/api/upload-plugin') {
            if ($method === 'HEAD') return true;
            $this->app->json([
                'enabled' => true,
                'client_script' => $this->app->baseUrl() . '/assets/plugin-client.js',
                'upload_page' => $this->app->baseUrl() . '/upload-plugin',
                'requires_login' => (bool) $this->app->config['site']['private'],
                'external_origins_configured' => count(array_unique($allowed)) > 1,
                'default_mode' => 'popup',
            ]);
        }
        $parent = $_GET['parent_origin'] ?? null;
        $channel = $_GET['channel'] ?? null;
        $mode = $_GET['mode'] ?? 'popup';
        if (!is_string($parent) || !is_string($channel) || !preg_match('/^[a-f0-9]{32,64}$/D', $channel)
            || !is_string($mode) || !in_array($mode, ['popup', 'iframe'], true)) {
            throw new HttpError(422, '上传插件参数无效，请从已授权网站重新打开');
        }
        $parent = self::origin($parent);
        if (!in_array($parent, $allowed, true)) {
            header('Content-Security-Policy: default-src \'none\'; frame-ancestors \'none\'');
            throw new HttpError(403, '此网站尚未获准嵌入本站上传插件');
        }
        // Only this dedicated document relaxes the normal SAMEORIGIN header.
        // The validated, exact origin cannot inject another CSP directive.
        header_remove('X-Frame-Options');
        header('Content-Security-Policy: ' . $this->app->contentSecurityPolicy($parent));
        header('Referrer-Policy: no-referrer');
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-store');
        if ($method === 'HEAD') return true;
        $config = json_encode([
            'parentOrigin' => $parent, 'galleryOrigin' => $baseOrigin,
            'channel' => $channel, 'mode' => $mode,
            'maxUploadBytes' => (int) $this->app->config['max_upload_bytes'],
            'maxBatch' => (int) $this->app->config['max_batch'],
            'requiresLogin' => (bool) $this->app->config['site']['private'],
        ], JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_THROW_ON_ERROR);
        $template = file_get_contents($this->app->config['root_dir'] . '/public/plugin-upload.html');
        if ($template === false) throw new \RuntimeException('Upload plugin template is unavailable.');
        echo str_replace('{{PLUGIN_CONFIG}}', $config, $template);
        return true;
    }

    private static function origin(string $value): string
    {
        if ($value === '' || strlen($value) > 2048 || preg_match('/[\x00-\x20\x7f\\\\]/', $value)) {
            throw new HttpError(422, '插件网站来源无效');
        }
        $url = parse_url($value);
        if (!$url || !in_array(strtolower($url['scheme'] ?? ''), ['https', 'http'], true)
            || !is_string($url['host'] ?? null) || $url['host'] === ''
            || isset($url['user']) || isset($url['pass']) || isset($url['query']) || isset($url['fragment'])
            || !in_array($url['path'] ?? '', ['', '/'], true)) {
            throw new HttpError(422, '插件网站来源无效');
        }
        $scheme = strtolower($url['scheme']);
        $host = strtolower($url['host']);
        if (filter_var(trim($host, '[]'), FILTER_VALIDATE_IP) === false
            && !preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/D', $host)) {
            throw new HttpError(422, '插件网站来源无效');
        }
        $port = $url['port'] ?? null;
        if ($port !== null && ($port < 1 || $port > 65535)) throw new HttpError(422, '插件网站来源无效');
        $default = $scheme === 'https' ? 443 : 80;
        return $scheme . '://' . $host . ($port !== null && $port !== $default ? ':' . $port : '');
    }
}
