<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\AssetDelivery;
use Gallery\HttpError;
use Gallery\MediaDelivery;
use Gallery\MediaPolicy;
use Gallery\ShareLinks;
use Gallery\SitePresentation;
use Gallery\SiteRoutes;
use PDO;

/**
 * Lightweight frameless blog embed widgets (GET /embed/album/:id, GET /embed/s/:token).
 *
 * Security isolation:
 * - X-Frame-Options is removed and `frame-ancestors *` is emitted ONLY on 200 OK
 *   responses from these two routes. Every other route and every error response
 *   preserves `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
 * - script-src and style-src stay strictly `'self'` (zero `'unsafe-inline'`).
 */
final class EmbedModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        $albumMatch = preg_match('#^/embed/album/([a-f0-9]{20})$#D', $path, $am) === 1;
        $shareMatch = !$albumMatch && preg_match('#^/embed/s/([A-Za-z0-9_-]{8,64})$#D', $path, $sm) === 1;
        if (!$albumMatch && !$shareMatch) {
            return false;
        }

        try {
            $this->app->requireFeature('embed_widgets');
            if (!in_array($method, ['GET', 'HEAD'], true)) {
                throw new HttpError(405, '嵌入视图仅支持 GET 或 HEAD 请求');
            }
            $options = $this->parseOptions();
            if ($albumMatch) {
                $data = $this->loadAlbumEmbed($am[1], $options['limit']);
            } else {
                $data = $this->loadShareEmbed($sm[1], $options['limit']);
            }
            $html = $this->renderEmbedHtml($data, $options);
            header_remove('X-Frame-Options');
            header('Content-Security-Policy: ' . $this->embedCsp());
            header('X-Content-Type-Options: nosniff');
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
            header('Cache-Control: private, no-store');
            header('Content-Type: text/html; charset=utf-8');
            if ($method !== 'HEAD') {
                echo AssetDelivery::html($html, $this->app->config['root_dir']);
            }
            return true;
        } catch (HttpError $error) {
            $this->renderErrorHtml($error->status, $error->getMessage(), $method);
            return true;
        }
    }

    private function parseOptions(): array
    {
        $themeRaw = $_GET['theme'] ?? 'auto';
        $theme = is_string($themeRaw) && in_array($themeRaw, ['auto', 'light', 'dark'], true) ? $themeRaw : 'auto';

        $layoutRaw = $_GET['layout'] ?? 'justified';
        $layout = is_string($layoutRaw) && in_array($layoutRaw, ['justified', 'grid', 'strip'], true) ? $layoutRaw : 'justified';

        $colsRaw = $_GET['cols'] ?? '3';
        $cols = is_string($colsRaw) && preg_match('/^[0-9]{1,2}$/D', $colsRaw) ? (int) $colsRaw : 3;
        $cols = max(2, min(6, $cols));

        $captionRaw = $_GET['caption'] ?? '1';
        $caption = !is_string($captionRaw) || !in_array($captionRaw, ['0', 'false'], true);

        $limitRaw = $_GET['limit'] ?? '24';
        $limit = is_string($limitRaw) && preg_match('/^[0-9]{1,3}$/D', $limitRaw) ? (int) $limitRaw : 24;
        $limit = max(1, min(48, $limit));

        return [
            'theme' => $theme,
            'layout' => $layout,
            'cols' => $cols,
            'caption' => $caption,
            'limit' => $limit,
        ];
    }

    private function loadAlbumEmbed(string $albumId, int $limit): array
    {
        $this->app->requireFeature('albums');
        if (!empty($this->app->config['site']['private'])) {
            throw new HttpError(403, '私有站点不支持公开嵌入相册');
        }

        $stmt = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
        $stmt->execute([$albumId]);
        $album = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$album) {
            throw new HttpError(404, '未找到该相册或不支持嵌入');
        }

        $ownerStmt = $this->app->db->prepare('SELECT id, status, content_blocked FROM users WHERE id = ?');
        $ownerStmt->execute([$album['user_id']]);
        $owner = $ownerStmt->fetch(PDO::FETCH_ASSOC);
        $ownerStmt->closeCursor();
        if (!$owner || $owner['status'] !== 'active' || (bool) $owner['content_blocked']) {
            throw new HttpError(404, '未找到该相册或不支持嵌入');
        }

        // Strict ancestor chain ACL: every node must be public/unlisted and password-free.
        $chain = (new AlbumAccess($this->app))->chain($album);
        if ($chain === []) {
            throw new HttpError(404, '未找到该相册或不支持嵌入');
        }
        foreach ($chain as $node) {
            $visibility = (string) ($node['visibility'] ?? 'private');
            if (!in_array($visibility, ['public', 'unlisted'], true)) {
                throw new HttpError(403, '私密相册不支持外部嵌入');
            }
            if (!empty($node['password_hash'])) {
                throw new HttpError(403, '受密码保护的相册不支持外部嵌入');
            }
            $nodeOwnerStmt = $this->app->db->prepare('SELECT status, content_blocked FROM users WHERE id = ?');
            $nodeOwnerStmt->execute([$node['user_id']]);
            $nodeOwner = $nodeOwnerStmt->fetch(PDO::FETCH_ASSOC);
            $nodeOwnerStmt->closeCursor();
            if (!$nodeOwner || $nodeOwner['status'] !== 'active' || (bool) $nodeOwner['content_blocked']) {
                throw new HttpError(404, '未找到该相册或不支持嵌入');
            }
        }

        $orderSql = ($album['default_sort'] ?? 'recent') === 'manual'
            ? 'COALESCE(album_position, 2147483647) ASC, created_at DESC, id DESC'
            : match ($album['default_sort'] ?? 'recent') {
                'oldest' => 'created_at ASC, id ASC',
                'captured' => 'COALESCE(captured_at, created_at) DESC, id DESC',
                'title' => 'LOWER(title) ASC, created_at DESC',
                default => 'created_at DESC, id DESC',
            };

        $imgStmt = $this->app->db->prepare(
            "SELECT id, title, filename, mime, width, height, sensitive, expires_at, created_at "
            . "FROM images "
            . "WHERE album_id = ? AND user_id = ? AND deleted_at IS NULL AND moderation_status = 'approved' "
            . "AND visibility IN ('public', 'unlisted') "
            . "ORDER BY $orderSql LIMIT " . ($limit * 2)
        );
        $imgStmt->execute([$album['id'], $album['user_id']]);
        $base = $this->app->baseUrl();
        $siteRoutes = new SiteRoutes($this->app);
        $items = [];
        $totalCount = 0;
        while ($row = $imgStmt->fetch(PDO::FETCH_ASSOC)) {
            if (!MediaPolicy::expiryVisible($row['expires_at'] ?? null)) {
                continue;
            }
            $totalCount++;
            if (count($items) >= $limit) {
                continue;
            }
            $encodedId = rawurlencode((string) $row['id']);
            $isVideo = str_starts_with((string) ($row['mime'] ?? ''), 'video/');
            $items[] = [
                'id' => (string) $row['id'],
                'title' => (string) ($row['title'] !== '' ? $row['title'] : $row['filename']),
                'width' => max(1, (int) ($row['width'] ?? 1)),
                'height' => max(1, (int) ($row['height'] ?? 1)),
                'is_video' => $isVideo,
                'sensitive' => (bool) ($row['sensitive'] ?? false),
                'thumb_url' => $base . '/media/' . $encodedId . '/thumb',
                'medium_url' => $base . '/media/' . $encodedId . '/medium',
                'preview_url' => $base . '/media/' . $encodedId . '/medium',
                'viewer_url' => $base . $siteRoutes->viewer('image', (string) $row['id'], (string) ($row['title'] ?? '')),
            ];
        }
        $imgStmt->closeCursor();

        return [
            'kind' => 'album',
            'title' => (string) ($album['title'] ?: '相册'),
            'subtitle' => $totalCount . ' 张图片',
            'target_url' => $base . $siteRoutes->viewer('album', (string) $album['id'], (string) ($album['title'] ?? '')),
            'allow_download' => true,
            'items' => $items,
            'total' => $totalCount,
        ];
    }

    private function loadShareEmbed(string $token, int $limit): array
    {
        $this->app->requireFeature('share_links');
        $payload = (new ShareLinks($this->app))->embedPayload($token, $limit);
        $base = $this->app->baseUrl();
        $shareUrl = $base . '/s/' . rawurlencode($token);
        $allowDownload = (bool) $payload['allow_download'];
        $items = [];
        foreach ($payload['items'] as $item) {
            $isVideo = str_starts_with((string) ($item['mime'] ?? ''), 'video/');
            $thumbUrl = (string) ($item['thumb_url'] ?? '');
            $mediumUrl = (string) ($item['medium_url'] ?? $thumbUrl);
            // Strictly never expose /original URLs when allow_download is disabled.
            $previewUrl = $allowDownload && !$isVideo ? $mediumUrl : $mediumUrl;
            $items[] = [
                'id' => (string) ($item['id'] ?? ''),
                'title' => (string) (($item['title'] ?? '') !== '' ? $item['title'] : ($item['filename'] ?? '')),
                'width' => max(1, (int) ($item['width'] ?? 1)),
                'height' => max(1, (int) ($item['height'] ?? 1)),
                'is_video' => $isVideo,
                'sensitive' => (bool) ($item['sensitive'] ?? false),
                'thumb_url' => $thumbUrl,
                'medium_url' => $mediumUrl,
                'preview_url' => $previewUrl,
                'viewer_url' => $shareUrl,
            ];
        }

        return [
            'kind' => 'share',
            'title' => (string) ($payload['title'] ?: '分享内容'),
            'subtitle' => $payload['target_type'] === 'album' ? ((int) $payload['total'] . ' 张图片') : '分享图片',
            'target_url' => $shareUrl,
            'allow_download' => $allowDownload,
            'items' => $items,
            'total' => (int) $payload['total'],
        ];
    }

    private function embedCsp(): string
    {
        $imgSrc = ["'self'", 'blob:', 'data:'];
        $mediaSrc = ["'self'"];
        foreach ((new MediaDelivery($this->app))->origins() as $origin) {
            $imgSrc[] = $origin;
            $mediaSrc[] = $origin;
        }
        return implode('; ', [
            "default-src 'none'",
            "script-src 'self'",
            "style-src 'self'",
            'img-src ' . implode(' ', array_unique($imgSrc)),
            'media-src ' . implode(' ', array_unique($mediaSrc)),
            "font-src 'self'",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            "form-action 'none'",
            'frame-ancestors *',
        ]);
    }

    private function renderEmbedHtml(array $data, array $options): string
    {
        $e = static fn (string $v): string => htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $siteName = (string) ($this->app->config['site']['name'] ?? 'PageNest Gallery');
        $accent = (new SitePresentation($this->app))->themeAccent();
        $accentAttr = $accent['is_custom'] ? 'custom' : $accent['preset'];
        $customCssLink = $accent['is_custom']
            ? '<link rel="stylesheet" href="/api/theme.css?a=' . $e(substr($accent['hex'], 1)) . '">'
            : '';

        $themeAttr = $e($options['theme']);
        $layout = $options['layout'];
        $cols = (int) $options['cols'];
        $showCaption = (bool) $options['caption'];
        $allowDownload = (bool) $data['allow_download'];

        $gridClass = 'pg-embed-list pg-embed-layout-' . $e($layout) . ' pg-embed-cols-' . $cols;
        $tiles = '';
        foreach ($data['items'] as $item) {
            $titleEsc = $e($item['title']);
            $thumbEsc = $e($item['thumb_url']);
            $mediumEsc = $e($item['medium_url']);
            $viewerEsc = $e($item['viewer_url']);
            $cls = 'pg-embed-tile' . ($item['sensitive'] ? ' is-sensitive' : '');
            $src = ($layout === 'strip' || $cols <= 2 || count($data['items']) === 1) ? $mediumEsc : $thumbEsc;
            $videoBadge = $item['is_video'] ? '<span class="pg-embed-badge">视频</span>' : '';
            $captionHtml = $showCaption
                ? '<figcaption class="pg-embed-caption">' . $titleEsc . '</figcaption>'
                : '';
            $tiles .= '<figure class="' . $cls . '">'
                . '<a class="pg-embed-link" href="' . $viewerEsc . '" target="_blank" rel="noopener noreferrer"'
                . ' data-preview="' . $mediumEsc . '"'
                . ' data-title="' . $titleEsc . '"'
                . ' data-video="' . ($item['is_video'] ? '1' : '0') . '">'
                . '<img src="' . $src . '" alt="' . $titleEsc . '" width="' . $item['width'] . '" height="' . $item['height'] . '" loading="lazy" decoding="async">'
                . $videoBadge
                . '</a>'
                . $captionHtml
                . '</figure>';
        }

        if ($tiles === '') {
            $tiles = '<p class="pg-embed-empty">暂无可展示的图片。</p>';
        }

        $targetEsc = $e($data['target_url']);
        $titleEsc = $e($data['title']);
        $subtitleEsc = $e($data['subtitle']);
        $siteEsc = $e($siteName);
        $noDlAttr = $allowDownload ? '' : ' data-no-download="1"';

        return '<!doctype html>'
            . '<html lang="zh-CN" data-theme="' . $themeAttr . '" data-accent="' . $e($accentAttr) . '">'
            . '<head>'
            . '<meta charset="utf-8">'
            . '<meta name="viewport" content="width=device-width,initial-scale=1">'
            . '<meta name="robots" content="noindex,nofollow">'
            . '<meta name="referrer" content="no-referrer">'
            . '<title>' . $titleEsc . ' — ' . $siteEsc . '</title>'
            . '<link rel="stylesheet" href="/assets/styles/tokens.css">'
            . '<link rel="stylesheet" href="/assets/styles/embed.css">'
            . $customCssLink
            . '<script type="module" src="/assets/embed.js"></script>'
            . '</head>'
            . '<body class="pg-embed-body"' . $noDlAttr . '>'
            . '<div class="pg-embed-shell">'
            . '<header class="pg-embed-head">'
            . '<a class="pg-embed-title" href="' . $targetEsc . '" target="_blank" rel="noopener noreferrer">' . $titleEsc . '</a>'
            . '<span class="pg-embed-meta">' . $subtitleEsc . '</span>'
            . '</header>'
            . '<main class="' . $gridClass . '" data-layout="' . $e($layout) . '">' . $tiles . '</main>'
            . '<footer class="pg-embed-foot">'
            . '<a class="pg-embed-brand" href="' . $targetEsc . '" target="_blank" rel="noopener noreferrer">查看完整相册 · ' . $siteEsc . '</a>'
            . '</footer>'
            . '</div>'
            . '<dialog id="pg-embed-lightbox" class="pg-embed-lightbox" aria-label="图片预览">'
            . '<div class="pg-embed-lb-bar">'
            . '<span id="pg-embed-lb-title" class="pg-embed-lb-title"></span>'
            . '<div class="pg-embed-lb-actions">'
            . '<a id="pg-embed-lb-open" class="pg-embed-lb-btn" href="' . $targetEsc . '" target="_blank" rel="noopener noreferrer">打开详情</a>'
            . '<button id="pg-embed-lb-close" class="pg-embed-lb-btn" type="button" aria-label="关闭">×</button>'
            . '</div>'
            . '</div>'
            . '<div class="pg-embed-lb-stage">'
            . '<button id="pg-embed-lb-prev" class="pg-embed-lb-nav is-prev" type="button" aria-label="上一张">‹</button>'
            . '<img id="pg-embed-lb-img" alt="">'
            . '<button id="pg-embed-lb-next" class="pg-embed-lb-nav is-next" type="button" aria-label="下一张">›</button>'
            . '</div>'
            . '</dialog>'
            . '</body>'
            . '</html>';
    }

    private function renderErrorHtml(int $status, string $message, string $method): void
    {
        http_response_code($status);
        header('X-Frame-Options: DENY');
        header("Content-Security-Policy: default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        header('X-Content-Type-Options: nosniff');
        header('X-Robots-Tag: noindex, nofollow');
        header('Referrer-Policy: no-referrer');
        header('Cache-Control: no-store');
        header('Content-Type: text/html; charset=utf-8');
        if ($method === 'HEAD') {
            return;
        }
        $safeMsg = htmlspecialchars($message, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
        $html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            . '<meta name="viewport" content="width=device-width,initial-scale=1">'
            . '<meta name="robots" content="noindex,nofollow">'
            . '<title>无法嵌入</title>'
            . '<link rel="stylesheet" href="/assets/styles/tokens.css">'
            . '<link rel="stylesheet" href="/assets/styles/embed.css">'
            . '</head><body class="pg-embed-body pg-embed-error-body">'
            . '<div class="pg-embed-error" role="alert"><strong>无法加载嵌入内容</strong><p>' . $safeMsg . '</p></div>'
            . '</body></html>';
        echo AssetDelivery::html($html, $this->app->config['root_dir']);
    }
}
