<?php
declare(strict_types=1);
namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\PageContent;
use Gallery\Roles;

/** Safe page preview/editing endpoints; ordinary page CRUD remains compatible. */
final class ContentPagesModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/manage/pages/preview') {
            $this->app->requireFeature('custom_pages'); Roles::requireAdmin($this->app); AuthSession::browser($this->app);
            if ($method !== 'POST') throw new HttpError(405, '页面预览需要 POST 请求');
            $this->app->authorizeMutation(); $input = $this->app->input();
            if (array_diff(array_keys($input), ['body', 'format']) !== []) throw new HttpError(422, '页面预览字段无效');
            $format = PageContent::format($input['format'] ?? 'plain'); $body = PageContent::validate($input['body'] ?? '');
            $this->app->json(['preview' => ['format' => $format, 'rendered_html' => PageContent::render($body, $format)]]);
        }
        if ($method === 'GET' && preg_match('#^/api/manage/pages/([a-f0-9]{20})$#D', $path, $matches)) {
            $this->app->requireFeature('custom_pages'); Roles::requireAdmin($this->app); AuthSession::browser($this->app);
            $query = $this->app->db->prepare('SELECT * FROM pages WHERE id=?'); $query->execute([$matches[1]]); $page = $query->fetch();
            if (!$page) throw new HttpError(404, '未找到该页面');
            $this->app->json(['page' => PageContent::view($page)]);
        }
        return false;
    }
}
