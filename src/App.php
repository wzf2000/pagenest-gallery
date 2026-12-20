<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Modules\AlbumsModule;
use Gallery\Modules\AuthModule;
use Gallery\Modules\MediaModule;
use Gallery\Modules\ProfileModule;
use Gallery\Modules\OAuthModule;
use Gallery\Modules\TwoFactorModule;
use Gallery\Modules\MetadataModule;
use Gallery\Modules\ManagementModule;
use Gallery\Modules\DiagnosticsModule;
use Gallery\Modules\InvitesModule;
use Gallery\Modules\PasskeyModule;
use Gallery\Modules\SessionsModule;
use Gallery\Modules\MapModule;
use Gallery\Modules\SharingModule;
use Gallery\Modules\RemoteUploadModule;
use Gallery\Modules\ChunkUploadModule;
use Gallery\Modules\MediaPreferencesModule;
use Gallery\Modules\SearchModule;
use Gallery\Modules\LegacyUploadModule;
use Gallery\Modules\UploadPluginModule;
use Gallery\Modules\RetainedMediaModule;
use Gallery\Modules\BrandAssetsModule;
use Gallery\Modules\ConsentModule;
use Gallery\Modules\ContentPagesModule;
use Gallery\Modules\NetworkPolicyModule;
use Gallery\Modules\AbuseModule;
use Gallery\Modules\PresentationRoutesModule;
use Gallery\Modules\SitePresentationModule;
use Gallery\Modules\StorageGovernanceModule;
use Gallery\Modules\TrashModule;
use Gallery\Modules\TimelineModule;
use Gallery\Modules\ExportModule;
use Gallery\Modules\ShareLinksModule;
use Gallery\Modules\DropModule;
use Gallery\Modules\EmbedModule;
use Gallery\Modules\FeedModule;
use Gallery\Modules\SmartAlbumsModule;
use Gallery\Modules\AiModule;
use Gallery\Modules\WebhooksModule;
use Gallery\Migration\LegacyRoutes;
use PDO;

final class App
{
    public PDO $db;
    public array $config;
    public array $features;
    public ?array $user = null;
    public bool $apiAuthenticated = false;
    public ?array $apiKey = null;
    private ?array $parsedInput = null;
    private ?MediaPolicy $contentPolicy = null;
    // Read models live for this one GET request only. Mutations always use
    // fresh records; no cached access decision survives an HTTP request.
    private bool $contentReadCache = false;
    private array $albumRows = [];
    private array $managerReads = [];
    private array $imageOwnerRows = [];

    public function __construct(?array $config = null)
    {
        umask(0077);
        $this->config = $config ?? Config::load();
        $this->features = $this->config['features'];
        foreach ([$this->config['var_dir'], $this->config['storage_dir'], $this->config['var_dir'] . '/sessions'] as $dir) {
            if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
                throw new \RuntimeException('Unable to create application storage.');
            }
        }
        $this->db = Database::open($this->config['var_dir']);
        // A private source must not become public merely because a rehearsal
        // was started without its suggested environment file. Changing this
        // restriction requires an explicit, local database/configuration action.
        $migrationPrivate = $this->db->query("SELECT value FROM site_settings WHERE name = 'migration.require_private_site'")->fetchColumn();
        if ($migrationPrivate === 'true') $this->config['site']['private'] = true;
        (new MediaPolicy($this))->applyUploadSettings();
        session_name('gallery_session');
        session_save_path($this->config['var_dir'] . '/sessions');
        session_start([
            'use_strict_mode' => true,
            'cookie_httponly' => true,
            'cookie_secure' => str_starts_with($this->baseUrl(), 'https://'),
            'cookie_samesite' => 'Lax',
            'cookie_path' => '/',
            'cookie_lifetime' => 0,
        ]);
        $_SESSION['csrf'] ??= bin2hex(random_bytes(32));
        if ($this->features['accounts'] && is_string($_SESSION['user_id'] ?? null)) {
            $query = $this->db->prepare('SELECT id, username, display_name, created_at, session_version, role, status, password_enabled, email_verified FROM users WHERE id = ?');
            $query->execute([$_SESSION['user_id']]);
            $user = $query->fetch();
            // Version zero preserves existing prototype sessions on the
            // additive migration; a password change invalidates older ones.
            if ($user && $user['status'] === 'active' && (int) $user['email_verified'] === 1 && (int) $user['session_version'] === (int) ($_SESSION['session_version'] ?? 0) && UserSessions::validateAndTouch($this, (string) $user['id'])) {
                unset($user['session_version']);
                $this->user = $user + (new ProfileMedia($this))->urls($user);
            } else {
                $_SESSION = [];
                if (!session_regenerate_id(true)) {
                    throw new \RuntimeException('Unable to rotate browser session.');
                }
                $_SESSION['csrf'] = bin2hex(random_bytes(32));
            }
        }
    }

    public function run(): void
    {
        $this->headers();
        (new MediaPolicy($this))->checkRequest();
        $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
        $path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
        if (!is_string($path) || str_contains($path, '\\') || str_contains(rawurldecode($path), "\0")) {
            throw new HttpError(400, '请求路径无效');
        }
        $path = rtrim($path, '/') ?: '/';
        if (in_array($path, ['/manifest.webmanifest', '/sw.js'], true)) {
            AssetDelivery::serveRootAsset($path, $method, $this->config['root_dir']);
        }
        $rawPath = $path;
        $siteRoutes = new SiteRoutes($this);
        $legacyRoutes = new LegacyRoutes($this);
        $legacyAlias = $legacyRoutes->lookup($path);
        if ($legacyAlias === null) $path = $siteRoutes->normalize($path);
        if ($legacyAlias !== null && $legacyAlias['kind'] === 'media') {
            // Stream through the ordinary media handler, including credentials,
            // inherited ACL, moderation, Range handling and private storage.
            $path = $legacyRoutes->mediaPath($legacyAlias);
        }
        // Explicit API credentials are considered for API/media requests only.
        if (str_starts_with($path, '/api/') || str_starts_with($path, '/media/')) {
            $this->resolveApiKey();
        }
        if ((new AccessConsent($this))->gate($method, $path)) return;
        $this->contentReadCache = $method === 'GET'
            && (bool) preg_match('#^/api/(?:images|albums|smart-albums|users|library|tags|categories|search|timeline|map)(?:/|$)#D', $path);
        $this->albumRows = $this->managerReads = $this->imageOwnerRows = [];
        $isPage = (bool) preg_match('#^/(?:consent|explore(?:/recent|/albums|/tags|/categories)?|search/(?:images|albums|users)|timeline|map|shares|smart-albums|smart-album/[a-f0-9]{20}|s/[A-Za-z0-9_-]{8,64}|drop/[A-Za-z0-9_-]{8,64}|upload|login|signup|api-v1|plugin|trash|account/(?:password-forgot|password-reset|email-confirm|email-pending|two-factor)|settings/(?:api|modules|profile|password|connections|security|media|preferences|storage|shares|stats|sessions)|user/[A-Za-z0-9_-]{3,32}(?:/albums)?|mine|albums|modules|image/[a-f0-9]{20}|album/[a-f0-9]{20}|tag/[a-f0-9]{20}|category/[a-f0-9]{20}|manage(?:/[a-z-]+)?|page/[a-z0-9-]{1,80})?$#D', $path);
        $isPage = $isPage || ($legacyAlias !== null && $legacyAlias['kind'] !== 'media');
        $isShareVisitor = ($this->features['share_links'] ?? false) && (
            preg_match('#^/s/[A-Za-z0-9_-]{8,64}(?:/media/[a-f0-9]{20}/(?:original|thumb|medium))?$#D', $path) === 1
            || (($this->features['embed_widgets'] ?? false) && preg_match('#^/embed/s/[A-Za-z0-9_-]{8,64}$#D', $path) === 1)
            || preg_match('#^/api/(?:s|shares)/[A-Za-z0-9_-]{8,64}/unlock$#D', $path) === 1
            || (($this->features['client_proofing'] ?? false) && preg_match('#^/api/s/[A-Za-z0-9_-]{8,64}/proofing$#D', $path) === 1)
            || (($this->features['zip_export'] ?? false) && preg_match('#^/api/s/[A-Za-z0-9_-]{8,64}/zip$#D', $path) === 1)
            || preg_match('#^/api/s/[A-Za-z0-9_-]{8,64}$#D', $path) === 1
        );
        $isDropVisitor = ($this->features['drop_links'] ?? false) && (
            preg_match('#^/drop/[A-Za-z0-9_-]{8,64}$#D', $path) === 1
            || preg_match('#^/api/drop/[A-Za-z0-9_-]{8,64}(?:/(?:unlock|upload))?$#D', $path) === 1
        );
        if ($isShareVisitor || $isDropVisitor) {
            header('X-Robots-Tag: noindex, nofollow');
            header('Referrer-Policy: no-referrer');
        }
        if ($this->config['site']['private'] && $this->user === null) {
            $sharedRead = $isShareVisitor || $isDropVisitor || (new PrivateSiteShare($this))->permits($method, $path, $legacyAlias);
            if ($sharedRead) {
                header('X-Robots-Tag: noindex, nofollow');
                header('Referrer-Policy: no-referrer');
            }
            if (!$sharedRead && ($path === '/api/library' || preg_match('#^/api/(?:images|albums|smart-albums|users|account|tags|categories|pages|uploads|search|trash|timeline|export|shares|drops|drop|map)(?:/|$)#D', $path))) {
                throw new HttpError(401, '请先登录以访问本站内容');
            }
            if (!$sharedRead && $isPage && !in_array($path, ['/consent', '/login', '/signup', '/account/password-forgot', '/account/password-reset', '/account/email-confirm', '/account/email-pending', '/account/two-factor'], true)) {
                $next = $_SERVER['REQUEST_URI'] ?? '/';
                $location = $next === '/' ? '/login' : '/login?next=' . rawurlencode($next);
                header('Location: ' . $location, true, 302);
                return;
            }
        }
        if ($legacyAlias !== null && $legacyAlias['kind'] !== 'media') {
            $legacyRoutes->redirect($method, $legacyAlias);
            return;
        }
        if ($siteRoutes->redirectIfNeeded($method, $rawPath, $path)) return;
        (new AbuseProtection($this))->checkRequest($method, $path);
        $this->enforceApiScope($method, $path);
        if (in_array($method, ['GET', 'HEAD'], true) && preg_match('#^/user/([A-Za-z0-9_-]{3,32})(/albums)?$#D', $path, $oldUser)) {
            $query = $this->db->prepare('SELECT u.* FROM username_aliases a JOIN users u ON u.id=a.user_id WHERE a.username=?');
            $query->execute([$oldUser[1]]); $canonical = $query->fetch();
            if ($canonical && strcasecmp($canonical['username'], $oldUser[1]) !== 0 && (new MediaPolicy($this))->profileVisible($canonical)) {
                $queryString = $_SERVER['QUERY_STRING'] ?? '';
                if (preg_match('/[\r\n]/', $queryString)) throw new HttpError(400, '查询参数无效');
                header('Location: ' . $siteRoutes->viewer('user', $canonical['username']) . ($oldUser[2] ?? '') . ($queryString !== '' ? '?' . $queryString : ''), true, 301);
                return;
            }
        }
        if ($method === 'GET' && $path === '/api/health') {
            $this->json(['ok' => true, 'version' => '0.5.0', 'stage' => 'prototype', 'database' => 'sqlite']);
        }
        if ($method === 'GET' && $path === '/api/site') {
            $this->json(['site' => $this->publicSite()]);
        }
        if ($method === 'GET' && $path === '/api/features') {
            $this->json([
                'features' => $this->features,
                'stage' => 'prototype',
                'media_capabilities' => MediaCapabilities::detect($this),
                'limits' => [
                    'max_upload_bytes' => $this->config['max_upload_bytes'],
                    'max_pixels' => $this->config['max_pixels'],
                    'max_batch' => $this->config['max_batch'],
                    'supported_image_mimes' => array_values(array_intersect(UploadService::supportedMimes(), $this->config['allowed_upload_mimes'] ?? UploadService::supportedMimes())),
                    'allowed_mimes' => $this->config['allowed_upload_mimes'] ?? UploadService::supportedMimes(),
                ],
            ]);
        }
        if ($method === 'GET' && $path === '/api/library') {
            // Use the same exact ACL predicate as listings, without loading
            // and re-checking every image in PHP merely to draw the header.
            $this->db->beginTransaction();
            try {
                $visibility = new VisibleImages($this);
                [$predicate, $parameters] = $visibility->predicate('i', true);
                $query = $this->db->prepare('SELECT COUNT(*) FROM images i WHERE '.$predicate);
                $query->execute($parameters);
                $publicImages = (int) $query->fetchColumn();
                $mine = null;
                if ($this->user !== null) {
                    [$predicate, $parameters] = $visibility->predicate('i', false);
                    $query = $this->db->prepare('SELECT COUNT(*) AS images, COALESCE(SUM(i.size),0) AS bytes FROM images i WHERE i.user_id = ? AND ('.$predicate.')');
                    $query->execute([$this->user['id'], ...$parameters]);
                    $totals = $query->fetch();
                    $albums = null;
                    if ($this->features['albums']) {
                        $query = $this->db->prepare('SELECT COUNT(*) FROM albums WHERE user_id = ?');
                        $query->execute([$this->user['id']]);
                        $albums = (int) $query->fetchColumn();
                    }
                    $mine = ['images' => (int) $totals['images'], 'albums' => $albums, 'bytes' => (int) $totals['bytes']];
                }
                $this->db->commit();
            } catch (\Throwable $error) {
                if ($this->db->inTransaction()) $this->db->rollBack();
                throw $error;
            }
            $this->json(['public' => ['images' => $publicImages], 'mine' => $mine]);
        }
        foreach ([OAuthModule::class, PasskeyModule::class, TwoFactorModule::class, AuthModule::class, SessionsModule::class, ProfileModule::class, MetadataModule::class, BrandAssetsModule::class, ConsentModule::class, ContentPagesModule::class, NetworkPolicyModule::class, AbuseModule::class, PresentationRoutesModule::class, SitePresentationModule::class, WebhooksModule::class, AiModule::class, MapModule::class, DiagnosticsModule::class, InvitesModule::class, ManagementModule::class, StorageGovernanceModule::class, TrashModule::class, TimelineModule::class, ExportModule::class, ShareLinksModule::class, DropModule::class, EmbedModule::class, FeedModule::class, SharingModule::class, SmartAlbumsModule::class, AlbumsModule::class, RemoteUploadModule::class, ChunkUploadModule::class, MediaPreferencesModule::class, SearchModule::class, LegacyUploadModule::class, UploadPluginModule::class, RetainedMediaModule::class, MediaModule::class] as $moduleClass) {
            $module = new $moduleClass($this);
            if ($module->handle($method, $path)) {
                return;
            }
        }
        if (in_array($method, ['GET', 'HEAD'], true) && $isPage) {
            header('Content-Type: text/html; charset=utf-8');
            if ($method !== 'HEAD') {
                $shell = file_get_contents($this->config['root_dir'] . '/public/shell.html');
                if ($shell === false) throw new \RuntimeException('Application shell is unavailable.');
                $siteName = htmlspecialchars((string) ($this->config['site']['name'] ?? 'PageNest Gallery'), ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
                $accent = (new SitePresentation($this))->themeAccent();
                $accentAttr = htmlspecialchars($accent['is_custom'] ? 'custom' : $accent['preset'], ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
                $accentHex = htmlspecialchars($accent['hex'], ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
                $shell = str_replace(
                    ['<html lang="zh-CN" data-theme="light">', '<title>PageNest Gallery</title>', '<span id="site-name">PageNest Gallery</span>'],
                    ['<html lang="zh-CN" data-theme="light" data-accent="' . $accentAttr . '">', '<title>' . $siteName . '</title>', '<span id="site-name">' . $siteName . '</span>'],
                    $shell
                );
                $headExtra = '<meta name="pg-accent" content="' . $accentHex . '">';
                if ($accent['is_custom']) {
                    $headExtra .= '<link id="site-theme-css" rel="stylesheet" href="/api/theme.css?a=' . rawurlencode(substr($accent['hex'], 1)) . '">';
                }
                if (($this->features['rss_feeds'] ?? false) && empty($this->config['site']['private'])) {
                    $headExtra .= '<link rel="alternate" type="application/atom+xml" title="' . $siteName . '" href="/feed.xml">';
                }
                $origin = (new MediaDelivery($this))->activeOrigin();
                if ($origin !== null) {
                    $host = htmlspecialchars($origin, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
                    $headExtra .= '<link rel="preconnect" href="'.$host.'" crossorigin>'
                        . '<link rel="dns-prefetch" href="'.$host.'">';
                }
                $shell = str_replace('</head>', $headExtra.'</head>', $shell);
                echo AssetDelivery::html($shell, $this->config['root_dir']);
            }
            return;
        }
        throw new HttpError(404, '未找到该页面或接口');
    }

    public function headers(): void
    {
        (new LanguagePreferences($this))->headers();
        header('X-Content-Type-Options: nosniff');
        header('Referrer-Policy: same-origin');
        header('X-Frame-Options: DENY');
        header('Content-Security-Policy: ' . $this->contentSecurityPolicy());
        header('Cache-Control: no-store');
    }

    /** Dedicated plugin documents may use one already-authorized exact parent origin. */
    public function contentSecurityPolicy(?string $frameAncestor = null): string
    {
        $directives = [
            'default-src' => ["'self'"], 'script-src' => ["'self'"], 'style-src' => ["'self'"],
            'img-src' => ["'self'", 'blob:', 'data:'], 'font-src' => ["'self'"], 'connect-src' => ["'self'"],
            'object-src' => ["'none'"], 'base-uri' => ["'none'"], 'frame-ancestors' => ["'none'"], 'form-action' => ["'self'"],
        ];
        if ($frameAncestor !== null) {
            $origin = parse_url($frameAncestor);
            $host = is_array($origin) ? ($origin['host'] ?? '') : '';
            $address = is_string($host) ? trim($host, '[]') : '';
            if (strlen($frameAncestor) > 2048 || preg_match('/[\x00-\x20\x7f;%\\\\]/', $frameAncestor)
                || !is_array($origin) || !in_array($origin['scheme'] ?? '', ['http', 'https'], true) || $host === ''
                || isset($origin['user']) || isset($origin['pass']) || isset($origin['query']) || isset($origin['fragment']) || !empty($origin['path'])
                || isset($origin['port']) && ($origin['port'] < 1 || $origin['port'] > 65535)
                || filter_var($address, FILTER_VALIDATE_IP) === false && !preg_match('/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/D', $host)) {
                throw new \InvalidArgumentException('Invalid frame origin.');
            }
            $directives['frame-ancestors'] = [$frameAncestor];
        }
        // Fixed CAPTCHA origins and explicitly configured analytics origins can
        // expand only their required directives. No request-supplied source is used.
        $extensions = (new AbuseProtection($this))->cspSources();
        $extensions['connect-src'] = array_merge($extensions['connect-src'] ?? [], (new SitePresentation($this))->connectSources());
        foreach ($extensions as $directive => $sources) {
            if (!in_array($directive, ['script-src', 'style-src', 'frame-src', 'connect-src'], true)) continue;
            $directives[$directive] ??= ["'self'"];
            foreach ($sources as $source) {
                if (!is_string($source) || !preg_match('#^https://(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::[0-9]{1,5})?$#Di', $source)
                    && $source !== 'https://*.hcaptcha.com') continue;
                $directives[$directive][] = $source;
            }
        }
        $policy = [];
        // Private read capabilities can redirect only to configured, validated
        // OSS origins. Image/video elements never need a wildcard or scripts.
        $directives['media-src'] = ["'self'"];
        foreach ((new MediaDelivery($this))->origins() as $origin) {
            $directives['img-src'][] = $origin;
            $directives['media-src'][] = $origin;
        }
        $activeMediaOrigin = (new MediaDelivery($this))->activeOrigin();
        if ($activeMediaOrigin !== null) $directives['connect-src'][] = $activeMediaOrigin;
        foreach ($directives as $directive => $sources) $policy[] = $directive . ' ' . implode(' ', array_unique($sources));
        return implode('; ', $policy);
    }

    public function json(array $body, int $status = 200): never
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        $body = (new SiteRoutes($this))->rewritePayload($body);
        echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        exit;
    }

    public function input(): array
    {
        if ($this->parsedInput !== null) {
            return $this->parsedInput;
        }
        $type = strtolower(explode(';', $_SERVER['CONTENT_TYPE'] ?? '')[0]);
        if ($type === 'application/json') {
            $path = rtrim((string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH), '/');
            $maximum = in_array($path, ['/api/1/upload', '/json'], true) ? $this->config['max_json_bytes'] : 2 * 1024 * 1024;
            if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > $maximum) {
                throw new HttpError(413, '请求内容过大');
            }
            $raw = file_get_contents('php://input', false, null, 0, $maximum + 1);
            if ($raw === false || strlen($raw) > $maximum) {
                throw new HttpError(413, '请求内容过大');
            }
            try {
                $input = json_decode($raw, true, 32, JSON_THROW_ON_ERROR);
            } catch (\JsonException) {
                throw new HttpError(400, 'JSON 格式无效');
            }
            if (!is_array($input) || (array_is_list($input) && $input !== [])) {
                throw new HttpError(400, '请求应为 JSON 对象');
            }
        } else {
            $input = $_POST;
        }
        return $this->parsedInput = $input;
    }

    public function requireFeature(string $name): void
    {
        if (!($this->features[$name] ?? false)) {
            throw new HttpError(403, '该功能已关闭');
        }
    }

    public function requireUser(): array
    {
        if ($this->user === null) {
            throw new HttpError(401, '请先登录');
        }
        return $this->user;
    }

    public function authorizeMutation(bool $allowGuest = false): void
    {
        if (!$allowGuest) {
            $this->requireUser();
        }
        if ($this->apiAuthenticated) {
            return;
        }
        $token = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? ($_POST['csrf'] ?? '');
        if (!is_string($token) || $token === '' || !hash_equals($_SESSION['csrf'], $token)) {
            throw new HttpError(403, '页面令牌失效，请刷新后重试');
        }
    }

    public function resolveApiKey(?string $explicit = null): void
    {
        $authorization = $_SERVER['HTTP_AUTHORIZATION'] ?? '';
        if ($explicit === null && $authorization === '') {
            return;
        }
        if ($explicit === null) {
            if (!preg_match('/^Bearer ([A-Za-z0-9_-]{20,200})$/D', $authorization, $matches)) {
                throw new HttpError(401, 'API 凭据无效');
            }
            $explicit = $matches[1];
        }
        $this->requireFeature('accounts');
        $this->requireFeature('api_keys');
        if ($explicit === '' || strlen($explicit) > 200) {
            throw new HttpError(401, 'API 密钥无效');
        }
        $query = $this->db->prepare(
            "SELECT u.id, u.username, u.display_name, u.created_at, u.role, u.status, "
            . "k.id AS key_id, k.name AS key_name, k.scopes AS key_scopes, k.album_id AS key_album_id, k.expires_at AS key_expires_at "
            . "FROM api_keys k JOIN users u ON u.id = k.user_id "
            . "WHERE k.token_hash = ? AND u.status = 'active' AND u.email_verified = 1"
        );
        $query->execute([hash('sha256', $explicit)]);
        $row = $query->fetch();
        $query->closeCursor();
        if (!$row) {
            throw new HttpError(401, 'API 密钥无效或已撤销');
        }
        $expiresAt = is_string($row['key_expires_at'] ?? null) && $row['key_expires_at'] !== ''
            ? $row['key_expires_at']
            : null;
        if ($expiresAt !== null && !ShareLinks::isFutureTime($expiresAt)) {
            throw new HttpError(401, 'API 密钥已过期');
        }
        $rawScopes = is_string($row['key_scopes'] ?? null) ? $row['key_scopes'] : 'upload,read,manage';
        $scopes = array_values(array_intersect(
            ['upload', 'read', 'manage'],
            array_filter(array_map('trim', explode(',', $rawScopes)))
        ));
        $keyId = (string) $row['key_id'];
        $keyName = (string) $row['key_name'];
        $keyAlbumId = is_string($row['key_album_id'] ?? null) && $row['key_album_id'] !== ''
            ? $row['key_album_id']
            : null;
        unset($row['key_id'], $row['key_name'], $row['key_scopes'], $row['key_album_id'], $row['key_expires_at']);
        $ip = mb_substr($this->clientAddress(), 0, 64, 'UTF-8');
        $upd = $this->db->prepare('UPDATE api_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?');
        $upd->execute([$this->now(), $ip, $keyId]);
        $this->user = $row;
        $this->apiAuthenticated = true;
        $this->apiKey = [
            'id' => $keyId,
            'name' => $keyName,
            'scopes' => $scopes,
            'album_id' => $keyAlbumId,
            'expires_at' => $expiresAt,
        ];
    }

    public function requireApiScope(string $scope): void
    {
        if (!$this->apiAuthenticated || $this->apiKey === null) {
            return;
        }
        if (!in_array($scope, $this->apiKey['scopes'], true)) {
            throw new HttpError(403, '该 API 密钥缺少所需的权限范围（' . $scope . '）');
        }
    }

    private function enforceApiScope(string $method, string $path): void
    {
        if (!$this->apiAuthenticated || $this->apiKey === null) {
            return;
        }
        if (in_array($path, ['/api/health', '/api/site', '/api/features', '/api/session', '/api/auth/providers'], true)) {
            return;
        }
        if (($path === '/api/images' && $method === 'POST')
            || ($path === '/api/images/from-url' && $method === 'POST')
            || $path === '/api/1/upload'
            || preg_match('#^/api/uploads(?:/|$)#D', $path) === 1) {
            $this->requireApiScope('upload');
            return;
        }
        if ($path === '/api/export/zip' && $method === 'POST') {
            $this->requireApiScope('read');
            return;
        }
        if (in_array($method, ['GET', 'HEAD'], true)
            && (str_starts_with($path, '/media/') || str_starts_with($path, '/api/'))
            && !preg_match('#^/api/s/[A-Za-z0-9_-]{8,64}$#D', $path)) {
            $this->requireApiScope('read');
            return;
        }
        if (in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true)
            && str_starts_with($path, '/api/')
            && !str_starts_with($path, '/api/auth/')
            && !preg_match('#^/api/(?:s|shares)/[A-Za-z0-9_-]{8,64}/unlock$#D', $path)
            && !preg_match('#^/api/drop/[A-Za-z0-9_-]{8,64}/(?:unlock|upload)$#D', $path)
            && !preg_match('#^/api/s/[A-Za-z0-9_-]{8,64}/proofing$#D', $path)
            && !in_array($path, ['/api/consent', '/api/cookie-consent', '/api/language'], true)) {
            $this->requireApiScope('manage');
        }
    }

    /** Resolves only explicitly trusted proxy chains; raw forwarding headers are not identities. */
    public function clientAddress(): string
    {
        return (new ClientAddress($this))->get();
    }

    public function id(): string
    {
        return bin2hex(random_bytes(10));
    }

    public function now(): string
    {
        return gmdate('Y-m-d\TH:i:s\Z');
    }

    public function baseUrl(): string
    {
        return $this->config['base_url'];
    }

    public function albumVisible(array $row, bool $discovery = false): bool
    {
        return (new AlbumAccess($this))->visible($row, $discovery);
    }

    public function imageVisible(array $row, bool $discovery = false): bool
    {
        if (($row['deleted_at'] ?? null) !== null) return false;
        if (!$this->contentVisible($row, $discovery) || !(new MediaDetails($this))->discoveryAllowed($row, $discovery)) return false;
        if (!$discovery && $this->isManager()) return true;
        $owned = $this->user !== null && $row['user_id'] === $this->user['id'];
        if (($row['moderation_status'] ?? 'approved') !== 'approved' && ($discovery || !$owned)) return false;
        if ($discovery ? $row['visibility'] !== 'public' : ($row['visibility'] === 'private' && !$owned)) {
            return false;
        }
        if ($row['album_id'] !== null && $row['album_id'] !== '') {
            $album = $this->albumRecord($row['album_id']);
            if (!$album || !$this->albumVisible($album, $discovery)) {
                return false;
            }
        }
        return true;
    }

    public function contentVisible(array $row, bool $discovery = false): bool
    {
        $this->contentPolicy ??= new MediaPolicy($this);
        return $this->contentPolicy->contentVisible($row, $discovery);
    }

    /** Shared raw album lookup, never a cached allow/deny result. */
    public function albumRecord(string $id): ?array
    {
        if ($this->contentReadCache && array_key_exists($id, $this->albumRows)) {
            return $this->albumRows[$id];
        }
        $query = $this->db->prepare('SELECT * FROM albums WHERE id = ?');
        $query->execute([$id]);
        $album = $query->fetch() ?: null;
        if ($this->contentReadCache) $this->albumRows[$id] = $album;
        return $album;
    }

    public function isManager(): bool
    {
        if (!($this->features['management'] ?? false) || $this->user === null) return false;
        $id = $this->user['id'];
        if ($this->contentReadCache && array_key_exists($id, $this->managerReads)) return $this->managerReads[$id];
        $manager = in_array(Roles::current($this), ['admin', 'manager'], true);
        if ($this->contentReadCache) $this->managerReads[$id] = $manager;
        return $manager;
    }

    public function requireManager(): array { return Roles::requireManager($this); }
    public function requireAdmin(): array { return Roles::requireAdmin($this); }

    public function publicSite(): array
    {
        $site = $this->config['site'];
        foreach (['name', 'home_title', 'home_description', 'home_cta', 'home_mode', 'footer_text'] as $name) {
            $query = $this->db->prepare('SELECT value FROM site_settings WHERE name = ?');
            $query->execute(['site.' . $name]);
            $value = $query->fetchColumn();
            if (is_string($value)) {
                try { $decoded = json_decode($value, true, 4, JSON_THROW_ON_ERROR); } catch (\JsonException) { continue; }
                if (is_string($decoded)) $site[$name] = $decoded;
            }
        }
        return $site + (new BrandAssets($this))->publicUrls() + ['registration_mode' => InviteCodes::registrationMode($this), 'consent' => (new AccessConsent($this))->publicState(), 'abuse' => (new AbuseProtection($this))->publicState(), 'presentation' => (new SiteRoutes($this))->publicState(), 'display' => (new SitePresentation($this))->publicState()];
    }

    public function imageView(array $row): array
    {
        $fields = ['id', 'user_id', 'album_id', 'title', 'description', 'filename', 'mime', 'extension', 'width', 'height', 'size', 'visibility', 'moderation_status', 'created_at', 'updated_at'];
        $view = array_intersect_key($row, array_flip($fields));
        foreach (['width', 'height', 'size'] as $key) {
            $view[$key] = (int) $view[$key];
        }
        $base = $this->baseUrl();
        $id = rawurlencode($row['id']);
        $owner = null;
        if ($this->features['accounts'] && $row['user_id'] !== null) {
            $ownerId = $row['user_id'];
            if ($this->contentReadCache && array_key_exists($ownerId, $this->imageOwnerRows)) {
                $ownerRow = $this->imageOwnerRows[$ownerId];
            } else {
                $query = $this->db->prepare('SELECT id,username,display_name,profile_private,content_blocked,avatar_path,cover_path FROM users WHERE id = ?');
                $query->execute([$ownerId]);
                $ownerRow = $query->fetch() ?: null;
                if ($this->contentReadCache) $this->imageOwnerRows[$ownerId] = $ownerRow;
            }
            if ($ownerRow) {
                if ((bool) $ownerRow['profile_private'] && ($this->user['id'] ?? null) !== $ownerRow['id'] && !$this->isManager()) {
                    $owner = null;
                    $view['user_id'] = null;
                } else {
                    $owner = array_intersect_key($ownerRow, array_flip(['id','username','display_name']));
                    $owner['url'] = '/user/' . rawurlencode($ownerRow['username']);
                    $owner += (new ProfileMedia($this))->urls($ownerRow);
                }
            } else {
                $owner = null;
            }
        }
        $album = null;
        if ($row['album_id'] !== null && $row['album_id'] !== '') {
            $album = $this->albumRecord($row['album_id']) ?: ['title' => null, 'visibility' => 'private'];
        }
        $effective = $row['visibility'];
        $parentVisibility = $album && isset($album['id']) ? (new AlbumAccess($this))->effectiveVisibility($album) : ($album['visibility'] ?? null);
        if (($row['moderation_status'] ?? 'approved') !== 'approved' || $parentVisibility === 'private') {
            $effective = 'private';
        } elseif ($parentVisibility === 'unlisted' && $effective === 'public') {
            $effective = 'unlisted';
        }
        $owned = $this->user !== null && $row['user_id'] === $this->user['id'];
        $result = $view + (new ContentMetadata($this))->view($row) + (new MediaDetails($this))->view($row) + [
            'captured_at' => ($row['exif_mode'] ?? 'preserve') === 'preserve' ? ($row['captured_at'] ?? null) : null,
            'ai_caption' => (string) ($row['ai_caption'] ?? ''),
            'ocr_text' => (string) ($row['ocr_text'] ?? ''),
            'license' => in_array((string) ($row['license'] ?? ''), MediaDetails::LICENSES, true) ? (string) ($row['license'] ?? '') : '',
            'dominant_color' => is_string($row['dominant_color'] ?? null) && $row['dominant_color'] !== '' ? $row['dominant_color'] : null,
            'color_hue' => isset($row['color_hue']) && $row['color_hue'] !== null ? (int) $row['color_hue'] : null,
            'palette' => VisualIndex::decodePalette($row['palette_json'] ?? null),
            'has_dhash' => is_string($row['dhash'] ?? null) && strlen($row['dhash']) === 16,
            'url' => $base . '/media/' . $id . '/original',
            'url_viewer' => $base . (new SiteRoutes($this))->viewer('image', $row['id'], $row['title']),
            'thumb_url' => $base . '/media/' . $id . '/thumb',
            'medium_url' => $base . '/media/' . $id . '/medium',
            'effective_visibility' => $effective,
            'album_visibility' => $parentVisibility,
            'album_title' => $album['title'] ?? null,
            'owned' => $owned,
            'owner' => $owner,
        ];
        if ($owned) {
            $cullFlag = (string) ($row['cull_flag'] ?? 'none');
            $result['is_favorite'] = (bool) ($row['is_favorite'] ?? false);
            $result['rating'] = max(0, min(5, (int) ($row['rating'] ?? 0)));
            $result['cull_flag'] = in_array($cullFlag, MediaDetails::CULL_FLAGS, true) ? $cullFlag : 'none';
            $result['has_location'] = isset($row['gps_lat'], $row['gps_lng'])
                && $row['gps_lat'] !== null && $row['gps_lng'] !== null;
        }
        return $result;
    }
}
