<?php
declare(strict_types=1);

namespace Gallery;

use Closure;
use Gallery\Storage\StorageManager;
use PDO;

/**
 * Optional async OpenAI-compatible Vision & screenshot OCR pipeline.
 * Disabled by default via config/features.php (ai_tagging => false).
 */
final class AiVision
{
    public const SETTING_KEY = 'ai.vision';
    public const KEY_AAD = 'gallery-ai-api-key-v1';
    public const TASKS = ['caption', 'tags', 'ocr'];
    public const MAX_ATTEMPTS = 5;
    public const MAX_IMAGE_BYTES = 4_194_304;
    public const MAX_RESPONSE_BYTES = 1_048_576;
    public const DEFAULT_TIMEOUT_SECONDS = 30;
    public const MIN_TIMEOUT_SECONDS = 2;
    public const MAX_TIMEOUT_SECONDS = 120;
    public const MAX_TAGS = 10;
    public const MAX_TOTAL_IMAGE_TAGS = 20;
    public const MAX_CAPTION_CHARS = 500;
    public const MAX_OCR_CHARS = 10_000;

    private static ?\WeakMap $tablePresence = null;

    public function __construct(private readonly App $app)
    {
    }

    public static function available(PDO $db): bool
    {
        self::$tablePresence ??= new \WeakMap();
        if (isset(self::$tablePresence[$db])) {
            return self::$tablePresence[$db];
        }
        $exists = (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ai_jobs'")->fetchColumn();
        return self::$tablePresence[$db] = $exists;
    }

    public static function isLoopbackAddress(string $address): bool
    {
        $binary = @inet_pton($address);
        if ($binary === false) {
            return false;
        }
        if (strlen($binary) === 4) {
            return ord($binary[0]) === 127;
        }
        return $binary === inet_pton('::1');
    }

    /**
     * Cloud metadata, link-local, and RFC1918 addresses are always denied.
     * Loopback (127.0.0.0/8, ::1) is allowed ONLY when allowLoopback is explicitly true.
     */
    public static function isAllowedAddress(string $address, bool $allowLoopback): bool
    {
        if ($allowLoopback && self::isLoopbackAddress($address)) {
            return true;
        }
        return RemoteImageFetcher::publicAddress($address);
    }

    public static function validateEndpointUrl(string $url, bool $allowLoopback): array
    {
        if ($url === '' || strlen($url) > 4096 || preg_match('/[^\x21-\x7E]|\\\\/', $url)
            || preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i', $url)) {
            throw new HttpError(422, 'AI 服务端点地址格式无效');
        }
        try {
            $parts = parse_url($url);
        } catch (\ValueError) {
            $parts = false;
        }
        if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
            || !isset($parts['host']) || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) {
            throw new HttpError(422, 'AI 服务端点仅支持不含凭据和片段的 HTTP 或 HTTPS 地址');
        }
        $scheme = strtolower($parts['scheme']);
        $port = $parts['port'] ?? ($scheme === 'https' ? 443 : 80);
        if (!is_int($port) || $port < 1 || $port > 65535) {
            throw new HttpError(422, 'AI 服务端点端口无效');
        }
        $host = strtolower((string) $parts['host']);
        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            $host = substr($host, 1, -1);
        }
        $literal = filter_var($host, FILTER_VALIDATE_IP) !== false;
        $isLocalhost = false;
        if ($literal) {
            if (!self::isAllowedAddress($host, $allowLoopback)) {
                throw new HttpError(422, $allowLoopback
                    ? 'AI 服务端点禁止指向内网、链路本地或云元数据 IP（仅允许公网或显式开启后的本机回环地址）'
                    : 'AI 服务端点禁止指向内网、回环、链路本地或云元数据 IP');
            }
            $host = (string) inet_ntop((string) inet_pton($host));
        } else {
            if (strlen($host) > 253
                || preg_match('/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+))*$/iD', $host)) {
                throw new HttpError(422, '请填写有效的 AI 服务端点域名');
            }
            if ($host === 'localhost') {
                if (!$allowLoopback) {
                    throw new HttpError(422, '未显式允许本机回环地址时，禁止使用 localhost');
                }
                $isLocalhost = true;
            } else {
                foreach (['.localhost', '.local', '.internal', '.arpa', '.localdomain', '.lan', '.home'] as $suffix) {
                    if (str_ends_with($host, $suffix)) {
                        throw new HttpError(422, 'AI 服务端点禁止指向保留或内网域名');
                    }
                }
                if (!str_contains($host, '.')
                    || !preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/D', $host)) {
                    throw new HttpError(422, '请填写有效的公网域名或 IP 地址');
                }
            }
        }
        $authority = str_contains($host, ':') ? '[' . $host . ']' : $host;
        $defaultPort = $scheme === 'https' ? 443 : 80;
        $authority .= ($port !== $defaultPort ? ':' . $port : '');
        $path = $parts['path'] ?? '/';
        if ($path === '') {
            $path = '/';
        }
        $canonical = $scheme . '://' . $authority . $path;
        if (isset($parts['query'])) {
            $canonical .= '?' . $parts['query'];
        }
        return [
            'url' => $canonical,
            'scheme' => $scheme,
            'host' => $host,
            'port' => $port,
            'path' => $path,
            'literal' => $literal,
            'is_localhost' => $isLocalhost,
            'query' => $parts['query'] ?? '',
            'authority' => $authority,
        ];
    }

    /** Resolve final /chat/completions POST target from base or full endpoint URL. */
    public static function resolveCompletionsUrl(array $target): string
    {
        $path = (string) ($target['path'] ?? '/');
        if ($path === '' || $path === '/') {
            $resolvedPath = '/v1/chat/completions';
        } elseif (preg_match('#/(?:v\d+(?:alpha|beta)?|openai)/?$#i', $path)) {
            $resolvedPath = rtrim($path, '/') . '/chat/completions';
        } else {
            $resolvedPath = $path;
        }
        $url = $target['scheme'] . '://' . $target['authority'] . $resolvedPath;
        if (($target['query'] ?? '') !== '') {
            $url .= '?' . $target['query'];
        }
        return $url;
    }

    public function config(bool $includeCipher = false): array
    {
        $defaults = [
            'endpoint_url' => '',
            'model' => '',
            'api_key_cipher' => '',
            'auto_on_upload' => false,
            'allow_loopback' => false,
            'tasks' => self::TASKS,
            'timeout_seconds' => self::DEFAULT_TIMEOUT_SECONDS,
        ];
        $stmt = $this->app->db->prepare('SELECT value FROM site_settings WHERE name = ?');
        $stmt->execute([self::SETTING_KEY]);
        $raw = $stmt->fetchColumn();
        $stmt->closeCursor();

        $merged = $defaults;
        if (is_string($raw) && $raw !== '') {
            try {
                $decoded = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
                if (is_array($decoded) && !array_is_list($decoded)) {
                    if (is_string($decoded['endpoint_url'] ?? null)) {
                        $merged['endpoint_url'] = $decoded['endpoint_url'];
                    }
                    if (is_string($decoded['model'] ?? null)) {
                        $merged['model'] = $decoded['model'];
                    }
                    if (is_string($decoded['api_key_cipher'] ?? null)) {
                        $merged['api_key_cipher'] = $decoded['api_key_cipher'];
                    }
                    if (is_bool($decoded['auto_on_upload'] ?? null)) {
                        $merged['auto_on_upload'] = $decoded['auto_on_upload'];
                    }
                    if (is_bool($decoded['allow_loopback'] ?? null)) {
                        $merged['allow_loopback'] = $decoded['allow_loopback'];
                    }
                    if (is_array($decoded['tasks'] ?? null) && $decoded['tasks'] !== []) {
                        $validTasks = array_values(array_unique(array_intersect($decoded['tasks'], self::TASKS)));
                        if ($validTasks !== []) {
                            $merged['tasks'] = $validTasks;
                        }
                    }
                    if (is_int($decoded['timeout_seconds'] ?? null)
                        && $decoded['timeout_seconds'] >= self::MIN_TIMEOUT_SECONDS
                        && $decoded['timeout_seconds'] <= self::MAX_TIMEOUT_SECONDS) {
                        $merged['timeout_seconds'] = $decoded['timeout_seconds'];
                    }
                }
            } catch (\Throwable) {
                $merged = $defaults;
            }
        }
        if (!$includeCipher) {
            unset($merged['api_key_cipher']);
        }
        return $merged;
    }

    public function publicConfig(): array
    {
        $cfg = $this->config(true);
        return [
            'endpoint_url' => $cfg['endpoint_url'],
            'model' => $cfg['model'],
            'has_api_key' => $cfg['api_key_cipher'] !== '',
            'auto_on_upload' => $cfg['auto_on_upload'],
            'allow_loopback' => $cfg['allow_loopback'],
            'tasks' => $cfg['tasks'],
            'timeout_seconds' => $cfg['timeout_seconds'],
            'configured' => $cfg['endpoint_url'] !== '' && $cfg['model'] !== '',
        ];
    }

    public function stats(): array
    {
        $stats = [
            'pending' => 0,
            'processing' => 0,
            'done' => 0,
            'failed' => 0,
            'total' => 0,
            'unanalyzed_images' => 0,
        ];
        if (!self::available($this->app->db)) {
            return $stats;
        }
        $rows = $this->app->db->query('SELECT state, COUNT(*) AS cnt FROM ai_jobs GROUP BY state')->fetchAll(PDO::FETCH_ASSOC);
        foreach ($rows as $row) {
            $state = (string) ($row['state'] ?? '');
            $cnt = (int) ($row['cnt'] ?? 0);
            if (array_key_exists($state, $stats)) {
                $stats[$state] = $cnt;
                $stats['total'] += $cnt;
            }
        }
        $now = $this->app->now();
        $unanalyzedStmt = $this->app->db->prepare(
            "SELECT COUNT(*) FROM images i "
            . "WHERE i.deleted_at IS NULL AND i.mime LIKE 'image/%' "
            . "AND (i.expires_at IS NULL OR i.expires_at > ?) "
            . "AND i.ai_caption = '' AND i.ocr_text = '' "
            . "AND NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.image_id = i.id AND j.state IN ('pending', 'processing', 'done'))"
        );
        $unanalyzedStmt->execute([$now]);
        $stats['unanalyzed_images'] = (int) $unanalyzedStmt->fetchColumn();
        $unanalyzedStmt->closeCursor();
        return $stats;
    }

    public function adminState(): array
    {
        $jobs = $this->listJobs(['page' => '1', 'per_page' => '15']);
        return [
            'config' => $this->publicConfig(),
            'stats' => $jobs['stats'],
            'recent_jobs' => $jobs['items'],
            'available_tasks' => self::TASKS,
        ];
    }

    public function updateConfig(array $input): array
    {
        $allowed = ['endpoint_url', 'model', 'api_key', 'clear_api_key', 'auto_on_upload', 'allow_loopback', 'tasks', 'timeout_seconds'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, 'AI 配置字段无效');
        }
        $current = $this->config(true);

        $allowLoopback = array_key_exists('allow_loopback', $input)
            ? MediaDetails::boolean($input['allow_loopback'], '允许本机回环地址')
            : (bool) $current['allow_loopback'];

        $autoOnUpload = array_key_exists('auto_on_upload', $input)
            ? MediaDetails::boolean($input['auto_on_upload'], '上传时自动分析')
            : (bool) $current['auto_on_upload'];

        $endpointUrl = (string) $current['endpoint_url'];
        if (array_key_exists('endpoint_url', $input)) {
            if (!is_string($input['endpoint_url'])) {
                throw new HttpError(422, 'AI 服务端点地址格式无效');
            }
            $rawUrl = trim($input['endpoint_url']);
            if ($rawUrl === '') {
                $endpointUrl = '';
            } else {
                $endpointUrl = self::validateEndpointUrl($rawUrl, $allowLoopback)['url'];
            }
        } elseif ($endpointUrl !== '') {
            // Re-validate existing endpoint whenever allow_loopback may have changed.
            $endpointUrl = self::validateEndpointUrl($endpointUrl, $allowLoopback)['url'];
        }

        $model = (string) $current['model'];
        if (array_key_exists('model', $input)) {
            if (!is_string($input['model']) || !mb_check_encoding($input['model'], 'UTF-8')
                || preg_match('/[\x00-\x1F\x7F]/', $input['model'])) {
                throw new HttpError(422, '模型名称格式无效');
            }
            $model = trim($input['model']);
            if (mb_strlen($model, 'UTF-8') > 160) {
                throw new HttpError(422, '模型名称不能超过 160 个字符');
            }
        }

        $tasks = $current['tasks'];
        if (array_key_exists('tasks', $input)) {
            $tasks = $this->validateTasks($input['tasks']);
        }

        $timeoutSeconds = (int) $current['timeout_seconds'];
        if (array_key_exists('timeout_seconds', $input)) {
            $rawTimeout = $input['timeout_seconds'];
            if (!is_int($rawTimeout) || $rawTimeout < self::MIN_TIMEOUT_SECONDS || $rawTimeout > self::MAX_TIMEOUT_SECONDS) {
                throw new HttpError(422, '请求超时时间需为 ' . self::MIN_TIMEOUT_SECONDS . '–' . self::MAX_TIMEOUT_SECONDS . ' 秒之间的整数');
            }
            $timeoutSeconds = $rawTimeout;
        }

        $apiKeyCipher = (string) $current['api_key_cipher'];
        $clearKey = array_key_exists('clear_api_key', $input)
            ? MediaDetails::boolean($input['clear_api_key'], '清除 API 密钥')
            : false;
        if ($clearKey) {
            $apiKeyCipher = '';
        } elseif (array_key_exists('api_key', $input)) {
            $rawKey = $input['api_key'];
            if ($rawKey === null || $rawKey === '') {
                $apiKeyCipher = '';
            } else {
                if (!is_string($rawKey) || !mb_check_encoding($rawKey, 'UTF-8')
                    || preg_match('/[\x00-\x1F\x7F]/', $rawKey) || strlen($rawKey) > 1024) {
                    throw new HttpError(422, 'API 密钥格式无效或超过 1024 字节');
                }
                $apiKeyCipher = Secrets::encryptWithApp($this->app, $rawKey, self::KEY_AAD);
            }
        }

        $stored = [
            'endpoint_url' => $endpointUrl,
            'model' => $model,
            'api_key_cipher' => $apiKeyCipher,
            'auto_on_upload' => $autoOnUpload,
            'allow_loopback' => $allowLoopback,
            'tasks' => $tasks,
            'timeout_seconds' => $timeoutSeconds,
        ];
        $encoded = json_encode($stored, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);

        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'INSERT INTO site_settings (name, value) VALUES (?, ?) '
                . 'ON CONFLICT(name) DO UPDATE SET value = excluded.value'
            );
            $stmt->execute([self::SETTING_KEY, $encoded]);
            $parsedHost = $endpointUrl !== '' ? (string) parse_url($endpointUrl, PHP_URL_HOST) : '';
            AuditLog::record($this->app, 'ai.settings_update', 'ai_vision', 'config', [
                'configured' => $endpointUrl !== '' && $model !== '',
                'endpoint_host' => $parsedHost,
                'model' => $model,
                'has_api_key' => $apiKeyCipher !== '',
                'auto_on_upload' => $autoOnUpload,
                'allow_loopback' => $allowLoopback,
                'tasks' => $tasks,
                'timeout_seconds' => $timeoutSeconds,
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return [
            'ok' => true,
            'config' => $this->publicConfig(),
            'stats' => $this->stats(),
        ];
    }

    public function listJobs(array $params): array
    {
        if (!self::available($this->app->db)) {
            return ['items' => [], 'stats' => $this->stats(), 'page' => 1, 'per_page' => 20, 'pages' => 1, 'total' => 0];
        }
        $pageStr = $params['page'] ?? '1';
        $perPageStr = $params['per_page'] ?? '20';
        $state = $params['state'] ?? '';
        $imageId = $params['image_id'] ?? '';

        if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
            throw new HttpError(422, '页码无效');
        }
        if (!is_string($perPageStr) || !preg_match('/^[1-9][0-9]{0,2}$/D', $perPageStr) || (int) $perPageStr > 100) {
            throw new HttpError(422, '每页数量需为 1–100');
        }
        if (!is_string($state) || !in_array($state, ['', 'pending', 'processing', 'done', 'failed'], true)) {
            throw new HttpError(422, '任务状态筛选无效');
        }
        if (!is_string($imageId) || ($imageId !== '' && !preg_match('/^[a-f0-9]{20}$/D', $imageId))) {
            throw new HttpError(422, '图片标识无效');
        }

        $where = [];
        $args = [];
        if ($state !== '') {
            $where[] = 'j.state = ?';
            $args[] = $state;
        }
        if ($imageId !== '') {
            $where[] = 'j.image_id = ?';
            $args[] = $imageId;
        }
        $whereSql = $where === [] ? '' : (' WHERE ' . implode(' AND ', $where));
        $from = ' FROM ai_jobs j LEFT JOIN images i ON i.id = j.image_id LEFT JOIN users u ON u.id = j.user_id' . $whereSql;

        $countStmt = $this->app->db->prepare('SELECT COUNT(*)' . $from);
        $countStmt->execute($args);
        $total = (int) $countStmt->fetchColumn();
        $countStmt->closeCursor();

        $page = (int) $pageStr;
        $perPage = (int) $perPageStr;
        $pages = max(1, (int) ceil($total / $perPage));
        $offset = ($page - 1) * $perPage;

        $stmt = $this->app->db->prepare(
            'SELECT j.*, i.title AS image_title, i.filename AS image_filename, i.deleted_at AS image_deleted_at, u.username AS username'
            . $from . ' ORDER BY j.created_at DESC, j.id DESC LIMIT ' . $perPage . ' OFFSET ' . $offset
        );
        $stmt->execute($args);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $items = array_map([$this, 'jobView'], $rows);
        return [
            'items' => $items,
            'stats' => $this->stats(),
            'page' => $page,
            'per_page' => $perPage,
            'pages' => $pages,
            'total' => $total,
        ];
    }

    public static function latestJobForImage(PDO $db, string $imageId): ?array
    {
        if (!self::available($db) || !preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            return null;
        }
        $stmt = $db->prepare(
            'SELECT id, image_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at '
            . 'FROM ai_jobs WHERE image_id = ? ORDER BY created_at DESC, id DESC LIMIT 1'
        );
        $stmt->execute([$imageId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            return null;
        }
        $tasks = json_decode((string) ($row['tasks_json'] ?? '[]'), true);
        return [
            'id' => $row['id'],
            'state' => $row['state'],
            'tasks' => is_array($tasks) ? array_values(array_intersect($tasks, self::TASKS)) : self::TASKS,
            'attempts' => (int) $row['attempts'],
            'next_attempt_at' => $row['next_attempt_at'],
            'last_error' => (string) ($row['last_error'] ?? ''),
            'created_at' => $row['created_at'],
            'finished_at' => $row['finished_at'],
        ];
    }

    public function enqueueForImage(string $imageId, ?array $tasks = null, ?array $actor = null, bool $recordAudit = false): array
    {
        if (!self::available($this->app->db)) {
            throw new HttpError(503, 'AI 任务队列尚未初始化');
        }
        if (!preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            throw new HttpError(404, '未找到可分析的图片');
        }
        $imgStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
        $imgStmt->execute([$imageId]);
        $image = $imgStmt->fetch(PDO::FETCH_ASSOC);
        $imgStmt->closeCursor();

        if (!$image || ($image['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到可分析的图片');
        }
        if (is_string($image['expires_at'] ?? null) && $image['expires_at'] !== '' && $image['expires_at'] <= $this->app->now()) {
            throw new HttpError(404, '未找到可分析的图片');
        }
        if ($actor !== null) {
            $isOwner = $image['user_id'] !== null && $image['user_id'] === ($actor['id'] ?? '');
            $isAdmin = ($actor['role'] ?? '') === 'admin';
            if (!$isOwner && !$isAdmin) {
                throw new HttpError(404, '未找到可分析的图片');
            }
        }
        if (!str_starts_with((string) ($image['mime'] ?? ''), 'image/')) {
            throw new HttpError(422, '仅支持对图片文件执行 AI 识别与 OCR 分析');
        }

        $resolvedTasks = $tasks !== null ? $this->validateTasks($tasks) : $this->config()['tasks'];
        if ($actor !== null) {
            AuthSession::rateLimit($this->app, 'ai-analyze-user', (string) $actor['id'], 20, 60);
            AuthSession::rateLimit($this->app, 'ai-analyze-ip', $this->app->clientAddress(), 30, 60);
        }

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $activeStmt = $this->app->db->prepare(
                "SELECT j.*, i.title AS image_title, i.filename AS image_filename, i.deleted_at AS image_deleted_at "
                . "FROM ai_jobs j JOIN images i ON i.id = j.image_id "
                . "WHERE j.image_id = ? AND j.state IN ('pending', 'processing') "
                . 'ORDER BY j.created_at DESC, j.id DESC LIMIT 1'
            );
            $activeStmt->execute([$imageId]);
            $existing = $activeStmt->fetch(PDO::FETCH_ASSOC);
            $activeStmt->closeCursor();
            if ($existing) {
                $this->app->db->exec('COMMIT');
                return ['created' => false, 'job' => $this->jobView($existing)];
            }

            $jobId = $this->app->id();
            $now = $this->app->now();
            $tasksJson = json_encode(array_values($resolvedTasks), JSON_THROW_ON_ERROR);
            $jobUserId = $actor['id'] ?? $image['user_id'] ?? null;
            $ins = $this->app->db->prepare(
                'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) '
                . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
            );
            $ins->execute([$jobId, $imageId, $jobUserId, $tasksJson, $now, $now]);

            if ($recordAudit) {
                AuditLog::record($this->app, 'ai.analyze', 'image', $imageId, [
                    'job_id' => $jobId,
                    'tasks' => $resolvedTasks,
                ], $actor);
            }
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            try {
                $this->app->db->exec('ROLLBACK');
            } catch (\Throwable) {
            }
            throw $error;
        }

        $fetchStmt = $this->app->db->prepare(
            'SELECT j.*, i.title AS image_title, i.filename AS image_filename, i.deleted_at AS image_deleted_at, u.username AS username '
            . 'FROM ai_jobs j LEFT JOIN images i ON i.id = j.image_id LEFT JOIN users u ON u.id = j.user_id WHERE j.id = ?'
        );
        $fetchStmt->execute([$jobId]);
        $row = $fetchStmt->fetch(PDO::FETCH_ASSOC);
        $fetchStmt->closeCursor();
        return ['created' => true, 'job' => $this->jobView($row ?: [])];
    }

    /** Enqueue upload-time AI analysis jobs only when ai_tagging, auto_on_upload, endpoint and model are ready. */
    public static function enqueueOnUpload(App $app, array $items): int
    {
        if (!($app->features['ai_tagging'] ?? false) || $items === [] || !self::available($app->db)) {
            return 0;
        }
        try {
            $service = new self($app);
            $cfg = $service->config();
            if (!$cfg['auto_on_upload'] || $cfg['endpoint_url'] === '' || $cfg['model'] === '') {
                return 0;
            }
            $tasksJson = json_encode(array_values($cfg['tasks']), JSON_THROW_ON_ERROR);
            $now = $app->now();
            $checkActive = $app->db->prepare(
                "SELECT 1 FROM ai_jobs WHERE image_id = ? AND state IN ('pending', 'processing') LIMIT 1"
            );
            $insert = $app->db->prepare(
                'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) '
                . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
            );
            $queued = 0;
            foreach ($items as $item) {
                if (!is_array($item) || !empty($item['duplicate_reused'])) {
                    continue;
                }
                if (($item['deleted_at'] ?? null) !== null || !str_starts_with((string) ($item['mime'] ?? ''), 'image/')) {
                    continue;
                }
                $imageId = (string) ($item['id'] ?? '');
                if (!preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
                    continue;
                }
                $checkActive->execute([$imageId]);
                $exists = (bool) $checkActive->fetchColumn();
                $checkActive->closeCursor();
                if ($exists) {
                    continue;
                }
                $ownerId = $item['user_id'] ?? ($app->user['id'] ?? null);
                $insert->execute([$app->id(), $imageId, $ownerId, $tasksJson, $now, $now]);
                ++$queued;
            }
            return $queued;
        } catch (\Throwable $error) {
            error_log('Gallery: AI upload enqueue failed: ' . $error->getMessage());
            return 0;
        }
    }

    public function backfill(array $input, array $actor): array
    {
        if (array_diff(array_keys($input), ['limit', 'tasks']) !== []) {
            throw new HttpError(422, '批量回填参数无效');
        }
        $limit = $input['limit'] ?? 50;
        if (!is_int($limit) || $limit < 1 || $limit > 500) {
            throw new HttpError(422, '回填数量上限需为 1–500 之间的整数');
        }
        $cfg = $this->config();
        if ($cfg['endpoint_url'] === '' || $cfg['model'] === '') {
            throw new HttpError(422, '请先配置并保存 AI 服务端点与模型');
        }
        $tasks = array_key_exists('tasks', $input) ? $this->validateTasks($input['tasks']) : $cfg['tasks'];
        $tasksJson = json_encode(array_values($tasks), JSON_THROW_ON_ERROR);
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $select = $this->app->db->prepare(
                "SELECT i.id, i.user_id FROM images i "
                . "WHERE i.deleted_at IS NULL AND i.mime LIKE 'image/%' "
                . "AND (i.expires_at IS NULL OR i.expires_at > ?) "
                . "AND i.ai_caption = '' AND i.ocr_text = '' "
                . "AND NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.image_id = i.id AND j.state IN ('pending', 'processing', 'done')) "
                . 'ORDER BY i.created_at DESC, i.id DESC LIMIT ?'
            );
            $select->bindValue(1, $now);
            $select->bindValue(2, $limit, PDO::PARAM_INT);
            $select->execute();
            $candidates = $select->fetchAll(PDO::FETCH_ASSOC);
            $select->closeCursor();

            $insert = $this->app->db->prepare(
                'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) '
                . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
            );
            $queued = 0;
            foreach ($candidates as $row) {
                $insert->execute([
                    $this->app->id(),
                    $row['id'],
                    $row['user_id'] ?? $actor['id'],
                    $tasksJson,
                    $now,
                    $now,
                ]);
                ++$queued;
            }
            AuditLog::record($this->app, 'ai.backfill', 'ai_jobs', '', [
                'queued' => $queued,
                'limit' => $limit,
                'tasks' => $tasks,
            ], $actor);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            try {
                $this->app->db->exec('ROLLBACK');
            } catch (\Throwable) {
            }
            throw $error;
        }

        return [
            'ok' => true,
            'queued' => $queued,
            'limit' => $limit,
            'stats' => $this->stats(),
        ];
    }

    /** Process due AI Vision / OCR jobs from CLI worker. */
    public function processPending(
        int $limit = 10,
        bool $dryRun = false,
        ?Closure $resolver = null,
        ?Closure $transport = null
    ): array {
        if ($limit < 1 || $limit > 100) {
            throw new \InvalidArgumentException('Worker limit must be between 1 and 100.');
        }
        $pendingTotal = self::available($this->app->db)
            ? (int) $this->app->db->query("SELECT COUNT(*) FROM ai_jobs WHERE state = 'pending'")->fetchColumn()
            : 0;
        if (!($this->app->features['ai_tagging'] ?? false)) {
            return [
                'ok' => true,
                'enabled' => false,
                'mode' => $dryRun ? 'dry-run' : 'execute',
                'due' => 0,
                'done' => 0,
                'retried' => 0,
                'failed' => 0,
                'pending' => $pendingTotal,
                'writes_performed' => false,
            ];
        }

        $now = $this->app->now();
        if ($dryRun) {
            $dueStmt = $this->app->db->prepare(
                'SELECT COUNT(*) FROM ai_jobs j JOIN images i ON i.id = j.image_id '
                . "WHERE j.state = 'pending' AND j.next_attempt_at <= ? AND j.attempts < ? "
                . "AND i.deleted_at IS NULL AND i.mime LIKE 'image/%' AND (i.expires_at IS NULL OR i.expires_at > ?)"
            );
            $dueStmt->execute([$now, self::MAX_ATTEMPTS, $now]);
            $due = min($limit, (int) $dueStmt->fetchColumn());
            $dueStmt->closeCursor();
            return [
                'ok' => true,
                'enabled' => true,
                'mode' => 'dry-run',
                'due' => $due,
                'done' => 0,
                'retried' => 0,
                'failed' => 0,
                'pending' => $pendingTotal,
                'writes_performed' => false,
            ];
        }

        $lockPath = $this->app->config['var_dir'] . '/ai-worker.lock';
        if (is_link($lockPath)) {
            throw new \RuntimeException('Invalid AI worker lock.');
        }
        $lock = fopen($lockPath, 'c');
        if ($lock === false) {
            throw new \RuntimeException('Unable to open AI worker lock.');
        }
        chmod($lockPath, 0600);

        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) {
                return [
                    'ok' => true,
                    'enabled' => true,
                    'mode' => 'execute',
                    'busy' => true,
                    'due' => 0,
                    'done' => 0,
                    'retried' => 0,
                    'failed' => 0,
                    'pending' => $pendingTotal,
                    'writes_performed' => false,
                ];
            }

            // Reclaim stale 'processing' jobs left behind if a previous worker exited abruptly.
            $reclaim = $this->app->db->prepare(
                "UPDATE ai_jobs SET state = 'pending' WHERE state = 'processing' AND next_attempt_at <= ?"
            );
            $reclaim->execute([$now]);

            $dueStmt = $this->app->db->prepare(
                'SELECT j.* FROM ai_jobs j '
                . "WHERE j.state = 'pending' AND j.next_attempt_at <= ? AND j.attempts < ? "
                . 'ORDER BY j.next_attempt_at ASC, j.created_at ASC, j.id ASC LIMIT ?'
            );
            $dueStmt->bindValue(1, $now);
            $dueStmt->bindValue(2, self::MAX_ATTEMPTS, PDO::PARAM_INT);
            $dueStmt->bindValue(3, $limit, PDO::PARAM_INT);
            $dueStmt->execute();
            $jobs = $dueStmt->fetchAll(PDO::FETCH_ASSOC);
            $dueStmt->closeCursor();

            $cfg = $this->config(true);
            $done = 0;
            $retried = 0;
            $failed = 0;

            $markProcessing = $this->app->db->prepare(
                "UPDATE ai_jobs SET state = 'processing', next_attempt_at = ? WHERE id = ?"
            );
            $markRetry = $this->app->db->prepare(
                "UPDATE ai_jobs SET state = 'pending', attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?"
            );
            $markFailed = $this->app->db->prepare(
                "UPDATE ai_jobs SET state = 'failed', attempts = ?, last_error = ?, finished_at = ? WHERE id = ?"
            );

            foreach ($jobs as $job) {
                $imgStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
                $imgStmt->execute([$job['image_id']]);
                $imageRow = $imgStmt->fetch(PDO::FETCH_ASSOC);
                $imgStmt->closeCursor();

                $jobNow = $this->app->now();
                $expired = $imageRow && is_string($imageRow['expires_at'] ?? null) && $imageRow['expires_at'] !== '' && $imageRow['expires_at'] <= $jobNow;
                if (!$imageRow || ($imageRow['deleted_at'] ?? null) !== null || $expired || !str_starts_with((string) ($imageRow['mime'] ?? ''), 'image/')) {
                    $markFailed->execute([(int) $job['attempts'], 'Image is deleted, expired, or unsupported.', $jobNow, $job['id']]);
                    ++$failed;
                    continue;
                }

                $timeout = max(self::MIN_TIMEOUT_SECONDS, min(self::MAX_TIMEOUT_SECONDS, (int) $cfg['timeout_seconds']));
                $processingLease = gmdate('Y-m-d\TH:i:s\Z', time() + max(180, $timeout + 60));
                $markProcessing->execute([$processingLease, $job['id']]);

                $apiKey = '';
                try {
                    if ($cfg['endpoint_url'] === '' || $cfg['model'] === '') {
                        throw new \RuntimeException('AI endpoint URL or model is not configured.');
                    }
                    $allowLoopback = (bool) $cfg['allow_loopback'];
                    $target = self::validateEndpointUrl((string) $cfg['endpoint_url'], $allowLoopback);
                    $target['url'] = self::resolveCompletionsUrl($target);
                    $deadline = microtime(true) + $timeout;

                    if ($target['literal']) {
                        $addresses = [$target['host']];
                    } elseif ($target['is_localhost']) {
                        $addresses = ['127.0.0.1'];
                    } elseif ($resolver !== null) {
                        $addresses = $resolver($target['host'], max(0.5, $deadline - microtime(true)));
                    } else {
                        $addresses = $this->resolveHost($target['host'], $deadline);
                    }

                    if (!is_array($addresses) || $addresses === [] || count($addresses) > 16) {
                        throw new \RuntimeException('AI endpoint hostname returned no valid addresses.');
                    }
                    foreach ($addresses as $addr) {
                        if (!is_string($addr) || !self::isAllowedAddress($addr, $allowLoopback)) {
                            throw new \RuntimeException('SSRF policy blocked resolved AI endpoint address.');
                        }
                    }
                    $target['address'] = (string) inet_ntop((string) inet_pton($addresses[0]));

                    if ($cfg['api_key_cipher'] !== '') {
                        $apiKey = Secrets::decryptWithApp($this->app, (string) $cfg['api_key_cipher'], self::KEY_AAD);
                    }

                    $decodedTasks = json_decode((string) ($job['tasks_json'] ?? '[]'), true);
                    $jobTasks = is_array($decodedTasks)
                        ? array_values(array_unique(array_intersect($decodedTasks, self::TASKS)))
                        : [];
                    if ($jobTasks === []) {
                        $jobTasks = $cfg['tasks'];
                    }

                    $preview = $this->loadBoundedImageBytes($imageRow);
                    $requestBody = $this->buildVisionRequestBody((string) $cfg['model'], $jobTasks, $preview['mime'], $preview['bytes']);
                    $headers = [
                        'Content-Type: application/json; charset=utf-8',
                        'Accept: application/json',
                    ];
                    if ($apiKey !== '') {
                        $headers[] = 'Authorization: Bearer ' . $apiKey;
                    }

                    $response = $transport !== null
                        ? $transport($target, $requestBody, $headers, max(0.5, $deadline - microtime(true)))
                        : $this->postJson($target, $requestBody, $headers, max(0.5, $deadline - microtime(true)));

                    if (!is_array($response) || !is_int($response['status'] ?? null)
                        || !is_string($response['primary_ip'] ?? null)
                        || @inet_pton($response['primary_ip']) !== @inet_pton($target['address'])) {
                        throw new \RuntimeException('AI endpoint returned invalid response metadata.');
                    }
                    if ($response['status'] < 200 || $response['status'] >= 300) {
                        throw new \RuntimeException('HTTP ' . $response['status']);
                    }

                    $parsed = $this->parseModelResponse((string) ($response['body'] ?? ''), $jobTasks);
                    $applied = $this->applyResult($job['id'], $imageRow['id'], $jobTasks, $parsed);
                    if ($applied) {
                        ++$done;
                    } else {
                        ++$failed;
                    }
                } catch (\Throwable $error) {
                    $attempts = (int) $job['attempts'] + 1;
                    $message = self::sanitizeErrorMessage($error->getMessage(), $apiKey);
                    if ($attempts >= self::MAX_ATTEMPTS) {
                        $markFailed->execute([$attempts, $message, $this->app->now(), $job['id']]);
                        ++$failed;
                    } else {
                        $delay = min(3600, 30 * (2 ** ($attempts - 1)));
                        $nextAttempt = gmdate('Y-m-d\TH:i:s\Z', time() + $delay);
                        $markRetry->execute([$attempts, $nextAttempt, $message, $job['id']]);
                        ++$retried;
                    }
                }
            }

            $remaining = (int) $this->app->db->query("SELECT COUNT(*) FROM ai_jobs WHERE state = 'pending'")->fetchColumn();
            return [
                'ok' => true,
                'enabled' => true,
                'mode' => 'execute',
                'due' => count($jobs),
                'done' => $done,
                'retried' => $retried,
                'failed' => $failed,
                'pending' => $remaining,
                'writes_performed' => true,
            ];
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    /** @return array{mime:string,bytes:string} */
    private function loadBoundedImageBytes(array $imageRow): array
    {
        $storage = new StorageManager($this->app);
        foreach (['medium', 'thumb'] as $variant) {
            $size = null;
            try {
                $size = $storage->size($imageRow, $variant);
            } catch (\Throwable) {
                $size = null;
            }
            if ($size !== null && $size > 0 && $size <= self::MAX_IMAGE_BYTES) {
                $asset = $storage->materialize($imageRow, $variant);
                try {
                    $bytes = file_get_contents($asset['path'], false, null, 0, self::MAX_IMAGE_BYTES + 1);
                    if (is_string($bytes) && $bytes !== '' && strlen($bytes) <= self::MAX_IMAGE_BYTES) {
                        return [
                            'mime' => StorageManager::variantMime($imageRow, $variant),
                            'bytes' => $bytes,
                        ];
                    }
                } finally {
                    if ($asset['temporary'] && is_file($asset['path'])) {
                        @unlink($asset['path']);
                    }
                }
            }
        }

        // Last-resort GD JPEG recompression from bounded thumb/medium if PNG derivatives exceeded 4 MiB.
        foreach (['thumb', 'medium'] as $variant) {
            $asset = null;
            try {
                $asset = $storage->materialize($imageRow, $variant);
                $rawSize = @filesize($asset['path']);
                if ($rawSize === false || $rawSize <= 0 || $rawSize > 32 * 1024 * 1024) {
                    continue;
                }
                $raw = file_get_contents($asset['path']);
                $src = is_string($raw) ? @imagecreatefromstring($raw) : false;
                unset($raw);
                if (!$src instanceof \GdImage) {
                    continue;
                }
                try {
                    ob_start();
                    imagejpeg($src, null, 80);
                    $jpeg = ob_get_clean();
                } finally {
                    imagedestroy($src);
                }
                if (is_string($jpeg) && $jpeg !== '' && strlen($jpeg) <= self::MAX_IMAGE_BYTES) {
                    return ['mime' => 'image/jpeg', 'bytes' => $jpeg];
                }
            } catch (\Throwable) {
            } finally {
                if ($asset !== null && $asset['temporary'] && is_file($asset['path'])) {
                    @unlink($asset['path']);
                }
            }
        }

        throw new \RuntimeException('Preview image exceeds maximum byte limit for AI analysis.');
    }

    private function buildVisionRequestBody(string $model, array $tasks, string $mime, string $bytes): string
    {
        $instructions = [];
        if (in_array('caption', $tasks, true)) {
            $instructions[] = '"caption": concise natural-language description of the image (<= 300 chars; empty string only if impossible)';
        }
        if (in_array('tags', $tasks, true)) {
            $instructions[] = '"tags": array of 1 to 10 concise lowercase/descriptive keywords without commas';
        }
        if (in_array('ocr', $tasks, true)) {
            $instructions[] = '"ocr_text": verbatim visible text, screenshot labels, headings, or codes found in the image (empty string "" if no readable text)';
        }

        $prompt = 'Analyze this image and return ONLY a single valid JSON object with these keys: '
            . implode('; ', $instructions)
            . '. Do not include markdown fences or extra commentary.';

        $dataUri = 'data:' . $mime . ';base64,' . base64_encode($bytes);
        $payload = [
            'model' => $model,
            'temperature' => 0.2,
            'max_tokens' => 700,
            'response_format' => ['type' => 'json_object'],
            'messages' => [
                [
                    'role' => 'system',
                    'content' => 'You are an image cataloging and OCR extraction assistant. Always respond with valid JSON only.',
                ],
                [
                    'role' => 'user',
                    'content' => [
                        ['type' => 'text', 'text' => $prompt],
                        ['type' => 'image_url', 'image_url' => ['url' => $dataUri]],
                    ],
                ],
            ],
        ];
        return json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    }

    /** @return array{caption:?string,tags:array<int,array{name:string,name_key:string}>,ocr_text:?string} */
    public function parseModelResponse(string $rawBody, array $tasks): array
    {
        if (trim($rawBody) === '') {
            throw new \RuntimeException('AI endpoint returned empty response.');
        }
        try {
            $decoded = json_decode($rawBody, true, 64, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new \RuntimeException('AI endpoint returned invalid JSON.');
        }
        if (!is_array($decoded)) {
            throw new \RuntimeException('AI endpoint returned unexpected payload.');
        }
        if (isset($decoded['error'])) {
            $errMsg = is_array($decoded['error'])
                ? (string) ($decoded['error']['message'] ?? 'Provider error')
                : (string) $decoded['error'];
            throw new \RuntimeException('Provider error: ' . $errMsg);
        }

        $parsed = null;
        $contentText = null;
        $message = $decoded['choices'][0]['message'] ?? null;
        if (is_array($message) && array_key_exists('content', $message)) {
            if (is_string($message['content'])) {
                $contentText = $message['content'];
            } elseif (is_array($message['content'])) {
                $parts = [];
                foreach ($message['content'] as $part) {
                    if (is_array($part) && is_string($part['text'] ?? null)) {
                        $parts[] = $part['text'];
                    }
                }
                $contentText = implode("\n", $parts);
            }
        } elseif (is_string($decoded['choices'][0]['text'] ?? null)) {
            $contentText = $decoded['choices'][0]['text'];
        } elseif (array_key_exists('caption', $decoded) || array_key_exists('ocr_text', $decoded) || array_key_exists('tags', $decoded)) {
            $parsed = $decoded;
        }

        if ($parsed === null) {
            if (!is_string($contentText) || trim($contentText) === '') {
                throw new \RuntimeException('AI endpoint response missing choices content.');
            }
            $parsed = $this->extractJsonObject($contentText);
        }

        $caption = null;
        if (in_array('caption', $tasks, true)) {
            $rawCaption = is_string($parsed['caption'] ?? null) ? $parsed['caption'] : '';
            $caption = $this->sanitizeCaption($rawCaption);
        }

        $ocrText = null;
        if (in_array('ocr', $tasks, true)) {
            $rawOcr = is_string($parsed['ocr_text'] ?? null) ? $parsed['ocr_text'] : '';
            $ocrText = $this->sanitizeOcrText($rawOcr);
        }

        $tags = [];
        if (in_array('tags', $tasks, true) && is_array($parsed['tags'] ?? null)) {
            $tags = $this->normalizeTags($parsed['tags']);
        }

        return [
            'caption' => $caption,
            'tags' => $tags,
            'ocr_text' => $ocrText,
        ];
    }

    private function extractJsonObject(string $contentText): array
    {
        $candidate = trim($contentText);
        if (preg_match('/^```(?:json)?\s*\R?(.*?)\R?```\s*$/si', $candidate, $fence)) {
            $candidate = trim($fence[1]);
        }
        $decoded = json_decode($candidate, true);
        if (is_array($decoded) && !array_is_list($decoded)) {
            return $decoded;
        }
        $start = strpos($candidate, '{');
        $end = strrpos($candidate, '}');
        if ($start !== false && $end !== false && $end > $start) {
            $slice = substr($candidate, $start, $end - $start + 1);
            $decoded = json_decode($slice, true);
            if (is_array($decoded) && !array_is_list($decoded)) {
                return $decoded;
            }
        }
        throw new \RuntimeException('AI model output is not valid JSON.');
    }

    private function sanitizeCaption(string $value): string
    {
        if (!mb_check_encoding($value, 'UTF-8')) {
            $value = mb_convert_encoding($value, 'UTF-8', 'UTF-8');
        }
        $clean = preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $value) ?? '';
        $clean = trim(preg_replace('/\p{Z}+/u', ' ', $clean) ?? '');
        return mb_substr($clean, 0, self::MAX_CAPTION_CHARS, 'UTF-8');
    }

    private function sanitizeOcrText(string $value): string
    {
        if (!mb_check_encoding($value, 'UTF-8')) {
            $value = mb_convert_encoding($value, 'UTF-8', 'UTF-8');
        }
        $clean = str_replace(["\r\n", "\r"], "\n", $value);
        $clean = preg_replace('/(?![\t\n])\p{Cc}/u', '', $clean) ?? '';
        $clean = trim($clean);
        return mb_substr($clean, 0, self::MAX_OCR_CHARS, 'UTF-8');
    }

    /** @return array<int, array{name:string,name_key:string}> */
    private function normalizeTags(array $rawTags): array
    {
        $tags = [];
        foreach ($rawTags as $entry) {
            if (!is_string($entry)) {
                continue;
            }
            if (!mb_check_encoding($entry, 'UTF-8')) {
                $entry = mb_convert_encoding($entry, 'UTF-8', 'UTF-8');
            }
            foreach (preg_split('/[,，]/u', $entry) ?: [] as $part) {
                $part = preg_replace('/\p{Cc}+/u', ' ', $part) ?? '';
                if (class_exists(\Normalizer::class)) {
                    $normalized = \Normalizer::normalize($part, \Normalizer::FORM_KC);
                    if (is_string($normalized)) {
                        $part = $normalized;
                    }
                }
                $part = trim(preg_replace('/\p{Z}+/u', ' ', $part) ?? '');
                if ($part === '' || mb_strlen($part, 'UTF-8') > 50) {
                    continue;
                }
                $key = mb_strtolower($part, 'UTF-8');
                if (!isset($tags[$key])) {
                    $tags[$key] = ['name' => $part, 'name_key' => $key];
                    if (count($tags) >= self::MAX_TAGS) {
                        return array_values($tags);
                    }
                }
            }
        }
        return array_values($tags);
    }

    private function applyResult(string $jobId, string $imageId, array $tasks, array $parsed): bool
    {
        $now = $this->app->now();
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $imgStmt = $this->app->db->prepare('SELECT id, deleted_at FROM images WHERE id = ?');
            $imgStmt->execute([$imageId]);
            $image = $imgStmt->fetch(PDO::FETCH_ASSOC);
            $imgStmt->closeCursor();

            if (!$image || ($image['deleted_at'] ?? null) !== null) {
                $failStmt = $this->app->db->prepare(
                    "UPDATE ai_jobs SET state = 'failed', attempts = attempts + 1, last_error = ?, finished_at = ? WHERE id = ?"
                );
                $failStmt->execute(['Image was deleted during analysis.', $now, $jobId]);
                $this->app->db->exec('COMMIT');
                return false;
            }

            $sets = ['updated_at = ?'];
            $params = [$now];
            if ($parsed['caption'] !== null) {
                $sets[] = 'ai_caption = ?';
                $params[] = $parsed['caption'];
            }
            if ($parsed['ocr_text'] !== null) {
                $sets[] = 'ocr_text = ?';
                $params[] = $parsed['ocr_text'];
            }
            $params[] = $imageId;
            $this->app->db->prepare('UPDATE images SET ' . implode(', ', $sets) . ' WHERE id = ?')->execute($params);

            if ($parsed['tags'] !== [] && ($this->app->features['tags'] ?? false)) {
                $existingStmt = $this->app->db->prepare(
                    'SELECT t.name_key FROM image_tags it JOIN tags t ON t.id = it.tag_id WHERE it.image_id = ?'
                );
                $existingStmt->execute([$imageId]);
                $existingKeys = [];
                foreach ($existingStmt->fetchAll(PDO::FETCH_COLUMN) as $k) {
                    if (is_string($k)) {
                        $existingKeys[$k] = true;
                    }
                }
                $existingStmt->closeCursor();
                $totalTags = count($existingKeys);

                $createTag = $this->app->db->prepare(
                    'INSERT INTO tags (id, name, name_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING'
                );
                $findTag = $this->app->db->prepare('SELECT id FROM tags WHERE name_key = ?');
                $attachTag = $this->app->db->prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES (?, ?)');
                foreach ($parsed['tags'] as $tag) {
                    if (isset($existingKeys[$tag['name_key']])) {
                        continue;
                    }
                    if ($totalTags >= self::MAX_TOTAL_IMAGE_TAGS) {
                        break;
                    }
                    $createTag->execute([$this->app->id(), $tag['name'], $tag['name_key'], $now]);
                    $findTag->execute([$tag['name_key']]);
                    $tagId = $findTag->fetchColumn();
                    $findTag->closeCursor();
                    if (is_string($tagId) && $tagId !== '') {
                        $attachTag->execute([$imageId, $tagId]);
                        $existingKeys[$tag['name_key']] = true;
                        ++$totalTags;
                    }
                }
            }

            SearchIndex::syncImage($this->app->db, $imageId);

            $doneStmt = $this->app->db->prepare(
                "UPDATE ai_jobs SET state = 'done', attempts = attempts + 1, last_error = '', finished_at = ? WHERE id = ?"
            );
            $doneStmt->execute([$now, $jobId]);
            $this->app->db->exec('COMMIT');
            return true;
        } catch (\Throwable $error) {
            try {
                $this->app->db->exec('ROLLBACK');
            } catch (\Throwable) {
            }
            throw $error;
        }
    }

    private function resolveHost(string $host, float $deadline): array
    {
        $php = PHP_BINDIR . '/php';
        if (!function_exists('proc_open') || !is_executable($php)) {
            throw new \RuntimeException('DNS resolver binary unavailable.');
        }
        $code = <<<'PHP'
$records = @dns_get_record($argv[1], DNS_A | DNS_AAAA);
$ips = [];
foreach ($records ?: [] as $record) {
    if (isset($record['ip'])) $ips[] = $record['ip'];
    if (isset($record['ipv6'])) $ips[] = $record['ipv6'];
}
echo json_encode(array_values(array_unique($ips)));
PHP;
        $process = @proc_open(
            [$php, '-r', $code, $host],
            [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
            $pipes,
            null,
            ['PATH' => '/usr/bin:/bin', 'LANG' => 'C']
        );
        if (!is_resource($process)) {
            throw new \RuntimeException('Unable to spawn DNS resolver.');
        }
        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $output = '';
        try {
            do {
                if (microtime(true) >= $deadline) {
                    throw new \RuntimeException('DNS resolution timed out.');
                }
                $output .= stream_get_contents($pipes[1]);
                stream_get_contents($pipes[2]);
                if (strlen($output) > 16384) {
                    throw new \RuntimeException('DNS response exceeded limit.');
                }
                $status = proc_get_status($process);
                if (!$status['running']) {
                    $output .= stream_get_contents($pipes[1]);
                    break;
                }
                usleep(10_000);
            } while (true);
            $ips = json_decode($output, true);
            if (!is_array($ips) || !array_is_list($ips)) {
                throw new \RuntimeException('Unable to parse DNS resolution.');
            }
            return $ips;
        } finally {
            if (proc_get_status($process)['running']) {
                proc_terminate($process, 9);
            }
            fclose($pipes[1]);
            fclose($pipes[2]);
            proc_close($process);
        }
    }

    private function postJson(array $target, string $body, array $headers, float $remaining): array
    {
        if (!extension_loaded('curl')) {
            throw new \RuntimeException('cURL extension is required for AI endpoint calls.');
        }
        $curl = curl_init($target['url']);
        if ($curl === false) {
            throw new \RuntimeException('Unable to initialize HTTP client.');
        }
        $responseBody = '';
        $exceeded = false;
        $options = [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $body,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_MAXREDIRS => 0,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_PROXY => '',
            CURLOPT_NOPROXY => '*',
            CURLOPT_NETRC => CURL_NETRC_IGNORED,
            CURLOPT_HTTPAUTH => CURLAUTH_NONE,
            CURLOPT_UNRESTRICTED_AUTH => false,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_TIMEOUT_MS => max(500, (int) floor($remaining * 1000)),
            CURLOPT_CONNECTTIMEOUT_MS => max(500, min(10_000, (int) floor($remaining * 1000))),
            CURLOPT_USERAGENT => 'PageNest-Gallery-AI/3.0',
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => false,
            CURLOPT_WRITEFUNCTION => static function ($ch, string $chunk) use (&$responseBody, &$exceeded): int {
                $len = strlen($chunk);
                if (strlen($responseBody) + $len > self::MAX_RESPONSE_BYTES) {
                    $exceeded = true;
                    return 0;
                }
                $responseBody .= $chunk;
                return $len;
            },
            CURLOPT_IPRESOLVE => str_contains($target['address'], ':') ? CURL_IPRESOLVE_V6 : CURL_IPRESOLVE_V4,
        ];
        if (!$target['literal']) {
            $address = str_contains($target['address'], ':') ? '[' . $target['address'] . ']' : $target['address'];
            $options[CURLOPT_RESOLVE] = [$target['host'] . ':' . $target['port'] . ':' . $address];
        }
        if (defined('CURLOPT_DISALLOW_USERNAME_IN_URL')) {
            $options[CURLOPT_DISALLOW_USERNAME_IN_URL] = true;
        }
        if (defined('CURLOPT_PRE_PROXY')) {
            $options[CURLOPT_PRE_PROXY] = '';
        }
        try {
            curl_setopt_array($curl, $options);
            $result = curl_exec($curl);
            if ($exceeded) {
                throw new \RuntimeException('AI endpoint response exceeded size limit.');
            }
            if ($result === false) {
                $errNo = curl_errno($curl);
                throw new \RuntimeException($errNo === CURLE_OPERATION_TIMEDOUT ? 'Request timeout' : ('cURL error #' . $errNo));
            }
            return [
                'status' => (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE),
                'primary_ip' => (string) curl_getinfo($curl, CURLINFO_PRIMARY_IP),
                'body' => $responseBody,
            ];
        } finally {
            curl_close($curl);
        }
    }

    /** @return array<int, string> */
    private function validateTasks(mixed $value): array
    {
        if (!is_array($value) || !array_is_list($value) || $value === []) {
            throw new HttpError(422, '请至少选择一项 AI 分析任务');
        }
        $clean = [];
        foreach ($value as $task) {
            if (!is_string($task) || !in_array($task, self::TASKS, true)) {
                throw new HttpError(422, 'AI 分析任务类型无效');
            }
            if (!in_array($task, $clean, true)) {
                $clean[] = $task;
            }
        }
        return $clean;
    }

    private function jobView(array $row): array
    {
        if ($row === []) {
            return [];
        }
        $tasks = json_decode((string) ($row['tasks_json'] ?? '[]'), true);
        if (!is_array($tasks)) {
            $tasks = self::TASKS;
        }
        $deleted = ($row['image_deleted_at'] ?? null) !== null;
        return [
            'id' => $row['id'],
            'image_id' => $row['image_id'],
            'image_title' => $row['image_title'] ?? '',
            'image_filename' => $row['image_filename'] ?? '',
            'thumb_url' => (!$deleted && isset($row['image_id'])) ? ('/media/' . rawurlencode((string) $row['image_id']) . '/thumb') : null,
            'user_id' => $row['user_id'] ?? null,
            'username' => $row['username'] ?? '',
            'tasks' => array_values(array_intersect($tasks, self::TASKS)),
            'state' => $row['state'],
            'attempts' => (int) ($row['attempts'] ?? 0),
            'next_attempt_at' => $row['next_attempt_at'],
            'last_error' => (string) ($row['last_error'] ?? ''),
            'created_at' => $row['created_at'],
            'finished_at' => $row['finished_at'] ?? null,
        ];
    }

    private static function sanitizeErrorMessage(string $message, string $apiKey = ''): string
    {
        $clean = $message;
        if ($apiKey !== '') {
            $clean = str_replace($apiKey, '[redacted-key]', $clean);
        }
        $clean = preg_replace('/https?:\/\/\S+/i', '[redacted-url]', $clean) ?? 'AI job failed';
        $clean = preg_replace('/Bearer\s+\S+/i', 'Bearer [redacted]', $clean) ?? $clean;
        $clean = preg_replace('/\b(?:sk|key)-[A-Za-z0-9_-]{8,}\b/i', '[redacted-key]', $clean) ?? $clean;
        $clean = preg_replace('/[\x00-\x1F\x7F]/', ' ', $clean) ?? 'AI job failed';
        return mb_substr(trim($clean) ?: 'AI job failed', 0, 500, 'UTF-8');
    }
}
