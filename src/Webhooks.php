<?php
declare(strict_types=1);

namespace Gallery;

use Closure;
use PDO;

/** Encrypted webhook registry, strict SSRF guard, async outbox & multi-provider delivery worker. */
final class Webhooks
{
    public const PROVIDERS = ['custom', 'feishu', 'telegram', 'discord'];
    public const EVENTS = ['image.uploaded', 'image.deleted', 'image.moderated', 'share.created', 'share.proofing_updated', 'share.limit_reached', 'quota.warning', 'auth.passkey_added', 'invite.redeemed'];
    public const TEST_EVENT = 'webhook.test';
    public const MAX_ATTEMPTS = 5;
    private const TIMEOUT_SECONDS = 10;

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
        $exists = (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'webhooks'")->fetchColumn()
            && (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'webhook_deliveries'")->fetchColumn();
        return self::$tablePresence[$db] = $exists;
    }

    public static function allowLoopback(): bool
    {
        return getenv('APP_WEBHOOK_ALLOW_LOOPBACK') === '1';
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

    public static function isAllowedAddress(string $address, bool $allowLoopback): bool
    {
        if ($allowLoopback && self::isLoopbackAddress($address)) {
            return true;
        }
        return RemoteImageFetcher::publicAddress($address);
    }

    /** Validate URL syntax and enforce strict SSRF policy (never trusting redirects or credentials). */
    public static function validateTargetUrl(string $url): array
    {
        if ($url === '' || strlen($url) > 4096 || preg_match('/[^\x21-\x7E]|\\\\/', $url)
            || preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i', $url)) {
            throw new HttpError(422, 'Webhook 地址格式无效');
        }
        try {
            $parts = parse_url($url);
        } catch (\ValueError) {
            $parts = false;
        }
        if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
            || !isset($parts['host']) || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) {
            throw new HttpError(422, 'Webhook 仅支持不含凭据和片段的 HTTP 或 HTTPS 地址');
        }
        $scheme = strtolower($parts['scheme']);
        $port = $parts['port'] ?? ($scheme === 'https' ? 443 : 80);
        if (!is_int($port) || $port < 1 || $port > 65535) {
            throw new HttpError(422, 'Webhook 端口无效');
        }
        $host = strtolower((string) $parts['host']);
        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            $host = substr($host, 1, -1);
        }
        $allowLoopback = self::allowLoopback();
        $literal = filter_var($host, FILTER_VALIDATE_IP) !== false;
        $isLocalhost = false;
        if ($literal) {
            if (!self::isAllowedAddress($host, $allowLoopback)) {
                throw new HttpError(422, 'Webhook 目标地址不能为内网、回环、链路本地或云元数据 IP');
            }
            $host = (string) inet_ntop((string) inet_pton($host));
        } else {
            if (strlen($host) > 253
                || preg_match('/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+))*$/iD', $host)) {
                throw new HttpError(422, '请填写有效的公网域名 Webhook 地址');
            }
            if ($host === 'localhost') {
                if (!$allowLoopback) {
                    throw new HttpError(422, 'Webhook 目标地址不能指向 localhost 或内网主机');
                }
                $isLocalhost = true;
            } else {
                foreach (['.localhost', '.local', '.internal', '.arpa', '.localdomain', '.lan', '.home'] as $suffix) {
                    if (str_ends_with($host, $suffix)) {
                        throw new HttpError(422, 'Webhook 目标地址不能指向保留或内网域名');
                    }
                }
                if (!str_contains($host, '.')
                    || !preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/D', $host)) {
                    throw new HttpError(422, '请填写有效的公网域名或 IP Webhook 地址');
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
            'literal' => $literal,
            'is_localhost' => $isLocalhost,
            'query' => $parts['query'] ?? '',
        ];
    }

    public static function maskUrl(string $url): string
    {
        $parts = @parse_url($url);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            return 'https://***';
        }
        $scheme = strtolower((string) $parts['scheme']);
        $host = (string) $parts['host'];
        $port = isset($parts['port']) ? ':' . (int) $parts['port'] : '';
        $path = (string) ($parts['path'] ?? '/');
        if ($path === '' || $path === '/') {
            $maskedPath = '/';
        } elseif (strlen($path) <= 8) {
            $maskedPath = '/...';
        } else {
            $maskedPath = '/...' . substr($path, -4);
        }
        $query = isset($parts['query']) && $parts['query'] !== '' ? '?...' : '';
        return $scheme . '://' . $host . $port . $maskedPath . $query;
    }

    /** Enqueue async webhook deliveries for enabled subscribers; never blocks on network. */
    public static function dispatch(App $app, string $event, array $data): void
    {
        if (!($app->features['webhooks'] ?? false)) {
            return;
        }
        if (!in_array($event, self::EVENTS, true) || !self::available($app->db)) {
            return;
        }
        try {
            $stmt = $app->db->query('SELECT id, events_json FROM webhooks WHERE enabled = 1 ORDER BY created_at ASC, id ASC');
            $hooks = $stmt ? $stmt->fetchAll(PDO::FETCH_ASSOC) : [];
            if ($hooks === []) {
                return;
            }
            $now = $app->now();
            $siteName = (string) ($app->config['site']['name'] ?? 'PageNest Gallery');
            $baseUrl = $app->baseUrl();
            $safeData = self::sanitizeData($data);
            $insert = $app->db->prepare(
                'INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at, sent_at) '
                . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
            );
            foreach ($hooks as $hook) {
                $events = json_decode((string) ($hook['events_json'] ?? '[]'), true);
                if (!is_array($events) || !in_array($event, $events, true)) {
                    continue;
                }
                $deliveryId = $app->id();
                $payload = [
                    'event' => $event,
                    'delivery_id' => $deliveryId,
                    'timestamp' => $now,
                    'site' => [
                        'name' => $siteName,
                        'base_url' => $baseUrl,
                    ],
                    'data' => $safeData,
                ];
                $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
                $insert->execute([$deliveryId, $hook['id'], $event, $json, $now, $now]);
            }
        } catch (\Throwable $error) {
            error_log('Gallery: webhook enqueue failed: ' . $error->getMessage());
        }
    }

    public function listForAdmin(): array
    {
        $rows = $this->app->db->query('SELECT * FROM webhooks ORDER BY created_at DESC, id DESC')->fetchAll(PDO::FETCH_ASSOC);
        $statsRows = $this->app->db->query(
            'SELECT webhook_id,'
            . " SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending_count,"
            . " SUM(CASE WHEN state = 'sent' THEN 1 ELSE 0 END) AS sent_count,"
            . " SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed_count"
            . ' FROM webhook_deliveries GROUP BY webhook_id'
        )->fetchAll(PDO::FETCH_ASSOC);
        $statsByHook = [];
        foreach ($statsRows as $s) {
            $statsByHook[$s['webhook_id']] = [
                'pending' => (int) $s['pending_count'],
                'sent' => (int) $s['sent_count'],
                'failed' => (int) $s['failed_count'],
            ];
        }

        $lastByHook = [];
        $lastStmt = $this->app->db->query(
            'SELECT id, webhook_id, event, state, attempts, last_error, created_at, sent_at '
            . 'FROM webhook_deliveries ORDER BY created_at DESC, id DESC LIMIT 200'
        );
        foreach ($lastStmt->fetchAll(PDO::FETCH_ASSOC) as $d) {
            if (!isset($lastByHook[$d['webhook_id']])) {
                $d['attempts'] = (int) $d['attempts'];
                $lastByHook[$d['webhook_id']] = $d;
            }
        }

        $items = [];
        foreach ($rows as $row) {
            $items[] = $this->view($row, $statsByHook[$row['id']] ?? ['pending' => 0, 'sent' => 0, 'failed' => 0], $lastByHook[$row['id']] ?? null);
        }
        return [
            'items' => $items,
            'available_events' => self::EVENTS,
            'available_providers' => self::PROVIDERS,
        ];
    }

    public function create(array $input): array
    {
        if (array_diff(array_keys($input), ['name', 'provider', 'url', 'secret', 'events', 'enabled']) !== []) {
            throw new HttpError(422, 'Webhook 配置字段无效');
        }
        $name = $this->validateName($input['name'] ?? null);
        $provider = $this->validateProvider($input['provider'] ?? null);
        $urlRaw = $input['url'] ?? null;
        if (!is_string($urlRaw)) {
            throw new HttpError(422, '请填写 Webhook 地址');
        }
        $target = self::validateTargetUrl(trim($urlRaw));
        $secret = $this->validateSecret($input['secret'] ?? '');
        $events = $this->validateEvents($input['events'] ?? null);
        $enabled = array_key_exists('enabled', $input) ? MediaDetails::boolean($input['enabled'], '启用状态') : true;

        $count = (int) $this->app->db->query('SELECT COUNT(*) FROM webhooks')->fetchColumn();
        if ($count >= 50) {
            throw new HttpError(409, '最多支持配置 50 个 Webhook 订阅');
        }

        $id = $this->app->id();
        $now = $this->app->now();
        $urlCipher = Secrets::encryptWithApp($this->app, $target['url'], 'gallery-webhook-url-v1');
        $secretCipher = $secret === '' ? '' : Secrets::encryptWithApp($this->app, $secret, 'gallery-webhook-secret-v1');

        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'INSERT INTO webhooks (id, name, provider, url_cipher, secret_cipher, events_json, enabled, created_at, updated_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $stmt->execute([
                $id,
                $name,
                $provider,
                $urlCipher,
                $secretCipher,
                json_encode($events, JSON_THROW_ON_ERROR),
                (int) $enabled,
                $now,
                $now,
            ]);
            AuditLog::record($this->app, 'webhook.create', 'webhook', $id, [
                'name' => $name,
                'provider' => $provider,
                'events' => $events,
                'enabled' => $enabled,
                'has_secret' => $secret !== '',
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        return $this->view($this->find($id));
    }

    public function update(string $id, array $input): array
    {
        if ($input === [] || array_diff(array_keys($input), ['name', 'provider', 'url', 'secret', 'clear_secret', 'events', 'enabled']) !== []) {
            throw new HttpError(422, 'Webhook 更新字段无效');
        }
        $existing = $this->find($id);
        $name = array_key_exists('name', $input) ? $this->validateName($input['name']) : (string) $existing['name'];
        $provider = array_key_exists('provider', $input) ? $this->validateProvider($input['provider']) : (string) $existing['provider'];
        $events = array_key_exists('events', $input) ? $this->validateEvents($input['events']) : (json_decode((string) $existing['events_json'], true) ?: []);
        $enabled = array_key_exists('enabled', $input) ? MediaDetails::boolean($input['enabled'], '启用状态') : (bool) (int) $existing['enabled'];

        $urlCipher = (string) $existing['url_cipher'];
        if (array_key_exists('url', $input)) {
            if (!is_string($input['url'])) {
                throw new HttpError(422, 'Webhook 地址无效');
            }
            $target = self::validateTargetUrl(trim($input['url']));
            $urlCipher = Secrets::encryptWithApp($this->app, $target['url'], 'gallery-webhook-url-v1');
        }

        $secretCipher = (string) $existing['secret_cipher'];
        if (($input['clear_secret'] ?? false) === true) {
            $secretCipher = '';
        } elseif (array_key_exists('secret', $input)) {
            if ($input['secret'] === null || $input['secret'] === '') {
                $secretCipher = '';
            } else {
                $secret = $this->validateSecret($input['secret']);
                $secretCipher = Secrets::encryptWithApp($this->app, $secret, 'gallery-webhook-secret-v1');
            }
        }

        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'UPDATE webhooks SET name = ?, provider = ?, url_cipher = ?, secret_cipher = ?, events_json = ?, enabled = ?, updated_at = ? WHERE id = ?'
            );
            $stmt->execute([
                $name,
                $provider,
                $urlCipher,
                $secretCipher,
                json_encode($events, JSON_THROW_ON_ERROR),
                (int) $enabled,
                $now,
                $id,
            ]);
            AuditLog::record($this->app, 'webhook.update', 'webhook', $id, [
                'name' => $name,
                'provider' => $provider,
                'events' => $events,
                'enabled' => $enabled,
                'has_secret' => $secretCipher !== '',
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        return $this->view($this->find($id));
    }

    public function delete(string $id): void
    {
        $existing = $this->find($id);
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare('DELETE FROM webhooks WHERE id = ?');
            $stmt->execute([$id]);
            if ($stmt->rowCount() !== 1) {
                throw new HttpError(404, '未找到该 Webhook');
            }
            AuditLog::record($this->app, 'webhook.delete', 'webhook', $id, [
                'name' => $existing['name'],
                'provider' => $existing['provider'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
    }

    public function enqueueTest(string $id): array
    {
        $hook = $this->find($id);
        if (!(bool) (int) $hook['enabled']) {
            throw new HttpError(409, '请先启用该 Webhook 再发送测试事件');
        }
        $deliveryId = $this->app->id();
        $now = $this->app->now();
        $payload = [
            'event' => self::TEST_EVENT,
            'delivery_id' => $deliveryId,
            'timestamp' => $now,
            'site' => [
                'name' => (string) ($this->app->config['site']['name'] ?? 'PageNest Gallery'),
                'base_url' => $this->app->baseUrl(),
            ],
            'data' => [
                'webhook_id' => $hook['id'],
                'webhook_name' => $hook['name'],
                'provider' => $hook['provider'],
                'message' => 'PageNest Gallery webhook test delivery',
                'triggered_by' => $this->app->user['username'] ?? 'admin',
            ],
        ];
        $json = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);

        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare(
                'INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at, sent_at) '
                . "VALUES (?, ?, ?, ?, 'pending', 0, ?, '', ?, NULL)"
            );
            $stmt->execute([$deliveryId, $hook['id'], self::TEST_EVENT, $json, $now, $now]);
            AuditLog::record($this->app, 'webhook.test', 'webhook', $hook['id'], [
                'delivery_id' => $deliveryId,
                'name' => $hook['name'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return [
            'id' => $deliveryId,
            'webhook_id' => $hook['id'],
            'event' => self::TEST_EVENT,
            'state' => 'pending',
            'attempts' => 0,
            'next_attempt_at' => $now,
            'created_at' => $now,
        ];
    }

    public function retryDelivery(string $deliveryId): array
    {
        $stmt = $this->app->db->prepare(
            'SELECT d.id, d.webhook_id, d.event, d.state, w.name AS webhook_name '
            . 'FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = ?'
        );
        $stmt->execute([$deliveryId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            throw new HttpError(404, '未找到该 Webhook 投递记录');
        }

        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            $update = $this->app->db->prepare(
                "UPDATE webhook_deliveries SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = '', sent_at = NULL WHERE id = ?"
            );
            $update->execute([$now, $deliveryId]);
            AuditLog::record($this->app, 'webhook.retry', 'webhook_delivery', $deliveryId, [
                'webhook_id' => $row['webhook_id'],
                'event' => $row['event'],
                'previous_state' => $row['state'],
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return [
            'id' => $deliveryId,
            'webhook_id' => (string) $row['webhook_id'],
            'event' => (string) $row['event'],
            'state' => 'pending',
            'attempts' => 0,
            'next_attempt_at' => $now,
            'last_error' => '',
            'sent_at' => null,
        ];
    }

    public function listDeliveries(array $params): array
    {
        $pageStr = $params['page'] ?? '1';
        $perPageStr = $params['per_page'] ?? '20';
        $state = $params['state'] ?? '';
        $webhookId = $params['webhook_id'] ?? '';
        $event = $params['event'] ?? '';

        if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
            throw new HttpError(422, '页码无效');
        }
        if (!is_string($perPageStr) || !preg_match('/^[1-9][0-9]{0,2}$/D', $perPageStr) || (int) $perPageStr > 100) {
            throw new HttpError(422, '每页数量需为 1–100');
        }
        if (!is_string($state) || !in_array($state, ['', 'pending', 'sent', 'failed'], true)) {
            throw new HttpError(422, '投递状态筛选无效');
        }
        if (!is_string($webhookId) || ($webhookId !== '' && !preg_match('/^[a-f0-9]{20}$/D', $webhookId))) {
            throw new HttpError(422, 'Webhook 标识无效');
        }
        if (!is_string($event) || ($event !== '' && !in_array($event, [...self::EVENTS, self::TEST_EVENT], true))) {
            throw new HttpError(422, '事件类型筛选无效');
        }

        $where = [];
        $args = [];
        if ($state !== '') {
            $where[] = 'd.state = ?';
            $args[] = $state;
        }
        if ($webhookId !== '') {
            $where[] = 'd.webhook_id = ?';
            $args[] = $webhookId;
        }
        if ($event !== '') {
            $where[] = 'd.event = ?';
            $args[] = $event;
        }
        $whereSql = $where === [] ? '' : (' WHERE ' . implode(' AND ', $where));
        $from = ' FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id' . $whereSql;

        $countStmt = $this->app->db->prepare('SELECT COUNT(*)' . $from);
        $countStmt->execute($args);
        $total = (int) $countStmt->fetchColumn();
        $page = (int) $pageStr;
        $perPage = (int) $perPageStr;
        $pages = max(1, (int) ceil($total / $perPage));
        $offset = ($page - 1) * $perPage;

        $stmt = $this->app->db->prepare(
            'SELECT d.id, d.webhook_id, w.name AS webhook_name, w.provider, d.event, d.state, d.attempts, d.next_attempt_at, d.last_error, d.created_at, d.sent_at'
            . $from . ' ORDER BY d.created_at DESC, d.id DESC LIMIT ' . $perPage . ' OFFSET ' . $offset
        );
        $stmt->execute($args);
        $items = $stmt->fetchAll(PDO::FETCH_ASSOC);
        foreach ($items as &$item) {
            $item['attempts'] = (int) $item['attempts'];
        }
        unset($item);

        return [
            'items' => $items,
            'page' => $page,
            'per_page' => $perPage,
            'pages' => $pages,
            'total' => $total,
        ];
    }

    /** Deliver due pending webhooks in background CLI worker. */
    public function deliverPending(
        int $limit = 20,
        bool $dryRun = false,
        ?Closure $resolver = null,
        ?Closure $transport = null
    ): array {
        if ($limit < 1 || $limit > 200) {
            throw new \InvalidArgumentException('Delivery limit must be between 1 and 200.');
        }
        $pendingTotal = (int) $this->app->db->query("SELECT COUNT(*) FROM webhook_deliveries WHERE state = 'pending'")->fetchColumn();
        if (!($this->app->features['webhooks'] ?? false)) {
            return [
                'ok' => true,
                'enabled' => false,
                'mode' => $dryRun ? 'dry-run' : 'execute',
                'due' => 0,
                'sent' => 0,
                'retried' => 0,
                'failed' => 0,
                'pending' => $pendingTotal,
            ];
        }

        $now = $this->app->now();
        $dueStmt = $this->app->db->prepare(
            'SELECT d.*, w.name AS webhook_name, w.provider, w.url_cipher, w.secret_cipher '
            . 'FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id '
            . "WHERE d.state = 'pending' AND d.next_attempt_at <= ? AND d.attempts < ? AND w.enabled = 1 "
            . 'ORDER BY d.next_attempt_at ASC, d.created_at ASC, d.id ASC LIMIT ?'
        );
        $dueStmt->bindValue(1, $now);
        $dueStmt->bindValue(2, self::MAX_ATTEMPTS, PDO::PARAM_INT);
        $dueStmt->bindValue(3, $limit, PDO::PARAM_INT);
        $dueStmt->execute();
        $items = $dueStmt->fetchAll(PDO::FETCH_ASSOC);
        $dueStmt->closeCursor();

        if ($dryRun) {
            return [
                'ok' => true,
                'enabled' => true,
                'mode' => 'dry-run',
                'due' => count($items),
                'sent' => 0,
                'retried' => 0,
                'failed' => 0,
                'pending' => $pendingTotal,
                'writes_performed' => false,
            ];
        }

        $lockPath = $this->app->config['var_dir'] . '/webhook-delivery.lock';
        if (is_link($lockPath)) {
            throw new \RuntimeException('Invalid webhook delivery lock.');
        }
        $lock = fopen($lockPath, 'c');
        if ($lock === false) {
            throw new \RuntimeException('Unable to open webhook delivery lock.');
        }
        chmod($lockPath, 0600);
        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) {
                return [
                    'ok' => true,
                    'enabled' => true,
                    'mode' => 'execute',
                    'busy' => true,
                    'due' => count($items),
                    'sent' => 0,
                    'retried' => 0,
                    'failed' => 0,
                    'pending' => $pendingTotal,
                ];
            }

            $sent = 0;
            $retried = 0;
            $failed = 0;
            $allowLoopback = self::allowLoopback();

            $markSent = $this->app->db->prepare(
                "UPDATE webhook_deliveries SET state = 'sent', attempts = attempts + 1, last_error = '', sent_at = ? WHERE id = ?"
            );
            $markRetry = $this->app->db->prepare(
                "UPDATE webhook_deliveries SET state = 'pending', attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?"
            );
            $markFailed = $this->app->db->prepare(
                "UPDATE webhook_deliveries SET state = 'failed', attempts = ?, last_error = ? WHERE id = ?"
            );

            foreach ($items as $item) {
                try {
                    $url = Secrets::decryptWithApp($this->app, (string) $item['url_cipher'], 'gallery-webhook-url-v1');
                    $secret = $item['secret_cipher'] !== ''
                        ? Secrets::decryptWithApp($this->app, (string) $item['secret_cipher'], 'gallery-webhook-secret-v1')
                        : '';
                    $target = self::validateTargetUrl($url);
                    $deadline = microtime(true) + self::TIMEOUT_SECONDS;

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
                        throw new \RuntimeException('Webhook hostname returned no valid addresses.');
                    }
                    foreach ($addresses as $addr) {
                        if (!is_string($addr) || !self::isAllowedAddress($addr, $allowLoopback)) {
                            throw new \RuntimeException('SSRF policy blocked resolved webhook address.');
                        }
                    }
                    $target['address'] = (string) inet_ntop((string) inet_pton($addresses[0]));

                    $envelope = json_decode((string) $item['payload_json'], true, 32, JSON_THROW_ON_ERROR);
                    if (!is_array($envelope)) {
                        throw new \RuntimeException('Invalid queued webhook payload.');
                    }
                    $timestamp = time();
                    [$body, $headers] = $this->formatForProvider(
                        (string) $item['provider'],
                        (string) $item['event'],
                        (string) $item['id'],
                        $envelope,
                        $secret,
                        $timestamp,
                        $target
                    );

                    $response = $transport !== null
                        ? $transport($target, $body, $headers, max(0.5, $deadline - microtime(true)))
                        : $this->post($target, $body, $headers, max(0.5, $deadline - microtime(true)));

                    if (!is_array($response) || !is_int($response['status'] ?? null)
                        || !is_string($response['primary_ip'] ?? null)
                        || @inet_pton($response['primary_ip']) !== @inet_pton($target['address'])) {
                        throw new \RuntimeException('Webhook endpoint returned invalid response metadata.');
                    }
                    if ($response['status'] < 200 || $response['status'] >= 300) {
                        throw new \RuntimeException('HTTP ' . $response['status']);
                    }

                    $markSent->execute([$this->app->now(), $item['id']]);
                    ++$sent;
                } catch (\Throwable $error) {
                    $attempts = (int) $item['attempts'] + 1;
                    $message = self::sanitizeErrorMessage($error->getMessage());
                    if ($attempts >= self::MAX_ATTEMPTS) {
                        $markFailed->execute([$attempts, $message, $item['id']]);
                        ++$failed;
                    } else {
                        $delay = min(3600, 30 * (2 ** ($attempts - 1)));
                        $nextAttempt = gmdate('Y-m-d\TH:i:s\Z', time() + $delay);
                        $markRetry->execute([$attempts, $nextAttempt, $message, $item['id']]);
                        ++$retried;
                    }
                }
            }

            $remaining = (int) $this->app->db->query("SELECT COUNT(*) FROM webhook_deliveries WHERE state = 'pending'")->fetchColumn();
            return [
                'ok' => true,
                'enabled' => true,
                'mode' => 'execute',
                'due' => count($items),
                'sent' => $sent,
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

    /** @return array{0:string,1:array<int,string>} */
    private function formatForProvider(
        string $provider,
        string $event,
        string $deliveryId,
        array $envelope,
        string $secret,
        int $timestamp,
        array $target
    ): array {
        $tsStr = (string) $timestamp;
        $summary = $this->summarizeEvent($event, $envelope);

        if ($provider === 'feishu') {
            $card = [
                'header' => [
                    'title' => ['tag' => 'plain_text', 'content' => $summary['title']],
                    'template' => in_array($event, ['image.deleted', 'quota.warning', 'share.limit_reached'], true) ? 'orange' : 'green',
                ],
                'elements' => [
                    [
                        'tag' => 'markdown',
                        'content' => $summary['markdown'],
                    ],
                ],
            ];
            $payload = ['msg_type' => 'interactive', 'card' => $card];
            if ($secret !== '') {
                $payload['timestamp'] = $tsStr;
                $payload['sign'] = base64_encode(hash_hmac('sha256', '', $tsStr . "\n" . $secret, true));
            }
            $body = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            return [$body, ['Content-Type: application/json; charset=utf-8']];
        }

        if ($provider === 'telegram') {
            $esc = static fn (string $v): string => htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
            $lines = ['<b>' . $esc($summary['title']) . '</b>', $esc($summary['text'])];
            $payload = [
                'text' => implode("\n", $lines),
                'parse_mode' => 'HTML',
                'disable_web_page_preview' => true,
            ];
            if ($target['query'] !== '') {
                parse_str($target['query'], $queryParams);
                if (is_string($queryParams['chat_id'] ?? null) && $queryParams['chat_id'] !== '') {
                    $payload['chat_id'] = $queryParams['chat_id'];
                }
            }
            $body = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            return [$body, ['Content-Type: application/json; charset=utf-8']];
        }

        if ($provider === 'discord') {
            $color = in_array($event, ['image.deleted', 'quota.warning', 'share.limit_reached'], true) ? 12138540 : 3496008;
            $payload = [
                'content' => $summary['title'],
                'embeds' => [[
                    'title' => $summary['title'],
                    'description' => $summary['text'],
                    'color' => $color,
                    'timestamp' => (string) ($envelope['timestamp'] ?? gmdate('Y-m-d\TH:i:s\Z', $timestamp)),
                ]],
            ];
            $body = json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
            return [$body, ['Content-Type: application/json; charset=utf-8']];
        }

        // Default 'custom' signed JSON contract
        $envelope['delivery_id'] = $deliveryId;
        $body = json_encode($envelope, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        $headers = [
            'Content-Type: application/json; charset=utf-8',
            'X-PageNest-Event: ' . $event,
            'X-PageNest-Delivery: ' . $deliveryId,
            'X-PageNest-Timestamp: ' . $tsStr,
        ];
        if ($secret !== '') {
            $sig = hash_hmac('sha256', $tsStr . '.' . $body, $secret);
            $headers[] = 'X-PageNest-Signature-256: sha256=' . $sig;
        }
        return [$body, $headers];
    }

    private function summarizeEvent(string $event, array $envelope): array
    {
        $site = (string) ($envelope['site']['name'] ?? 'PageNest Gallery');
        $data = is_array($envelope['data'] ?? null) ? $envelope['data'] : [];
        $parts = [];
        foreach ($data as $k => $v) {
            if (is_array($v)) {
                $parts[] = $k . ': ' . implode(', ', array_map('strval', array_slice($v, 0, 5)));
            } elseif (is_bool($v)) {
                $parts[] = $k . ': ' . ($v ? 'true' : 'false');
            } elseif ($v !== null && $v !== '') {
                $parts[] = $k . ': ' . mb_substr((string) $v, 0, 120, 'UTF-8');
            }
        }
        $detailText = $parts === [] ? $event : implode(' · ', array_slice($parts, 0, 6));
        $title = "[{$site}] {$event}";
        $markdown = "**事件**: `{$event}`\n" . implode("\n", array_map(static fn (string $line): string => '- ' . $line, array_slice($parts, 0, 6)));
        return ['title' => $title, 'text' => $detailText, 'markdown' => $markdown];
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

    private function post(array $target, string $body, array $headers, float $remaining): array
    {
        if (!extension_loaded('curl')) {
            throw new \RuntimeException('cURL extension is required for webhook delivery.');
        }
        $curl = curl_init($target['url']);
        if ($curl === false) {
            throw new \RuntimeException('Unable to initialize HTTP client.');
        }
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
            CURLOPT_CONNECTTIMEOUT_MS => max(500, min(5000, (int) floor($remaining * 1000))),
            CURLOPT_USERAGENT => 'PageNest-Gallery-Webhook/3.0',
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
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
            if ($result === false) {
                $errNo = curl_errno($curl);
                throw new \RuntimeException($errNo === CURLE_OPERATION_TIMEDOUT ? 'Request timeout' : ('cURL error #' . $errNo));
            }
            return [
                'status' => (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE),
                'primary_ip' => (string) curl_getinfo($curl, CURLINFO_PRIMARY_IP),
            ];
        } finally {
            curl_close($curl);
        }
    }

    private function find(string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该 Webhook');
        }
        $stmt = $this->app->db->prepare('SELECT * FROM webhooks WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            throw new HttpError(404, '未找到该 Webhook');
        }
        return $row;
    }

    private function view(array $row, ?array $stats = null, ?array $lastDelivery = null): array
    {
        $maskedUrl = 'https://***';
        try {
            $rawUrl = Secrets::decryptWithApp($this->app, (string) $row['url_cipher'], 'gallery-webhook-url-v1');
            $maskedUrl = self::maskUrl($rawUrl);
        } catch (\Throwable) {
            $maskedUrl = 'encrypted://unavailable';
        }
        $events = json_decode((string) ($row['events_json'] ?? '[]'), true);
        if (!is_array($events)) {
            $events = [];
        }
        $view = [
            'id' => $row['id'],
            'name' => $row['name'],
            'provider' => $row['provider'],
            'url_masked' => $maskedUrl,
            'has_secret' => ($row['secret_cipher'] ?? '') !== '',
            'events' => array_values($events),
            'enabled' => (bool) (int) $row['enabled'],
            'created_at' => $row['created_at'],
            'updated_at' => $row['updated_at'],
        ];
        if ($stats !== null) {
            $view['stats'] = $stats;
        }
        if ($lastDelivery !== null) {
            $view['last_delivery'] = $lastDelivery;
        }
        return $view;
    }

    private function validateName(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || preg_match('/[\x00-\x1F\x7F]/', $value)) {
            throw new HttpError(422, 'Webhook 名称格式无效');
        }
        $name = trim($value);
        if ($name === '' || mb_strlen($name, 'UTF-8') > 80) {
            throw new HttpError(422, 'Webhook 名称需为 1–80 个字符');
        }
        return $name;
    }

    private function validateProvider(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::PROVIDERS, true)) {
            throw new HttpError(422, 'Webhook 提供商必须为 custom、feishu、telegram 或 discord');
        }
        return $value;
    }

    private function validateSecret(mixed $value): string
    {
        if ($value === null || $value === '') {
            return '';
        }
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')
            || preg_match('/[\x00-\x1F\x7F]/', $value) || strlen($value) > 512) {
            throw new HttpError(422, 'Webhook 签名密钥格式无效或超过 512 字节');
        }
        return $value;
    }

    /** @return array<int,string> */
    private function validateEvents(mixed $value): array
    {
        if (!is_array($value) || !array_is_list($value) || $value === []) {
            throw new HttpError(422, '请至少选择一个 Webhook 订阅事件');
        }
        $clean = [];
        foreach ($value as $event) {
            if (!is_string($event) || !in_array($event, self::EVENTS, true)) {
                throw new HttpError(422, 'Webhook 事件类型无效');
            }
            if (!in_array($event, $clean, true)) {
                $clean[] = $event;
            }
        }
        return $clean;
    }

    private static function sanitizeData(array $data): array
    {
        $clean = [];
        foreach ($data as $key => $value) {
            $name = (string) $key;
            if (preg_match('/(?:password|secret|token|cipher|access_key|api_key|^key$)/i', $name)) {
                continue;
            }
            if (is_array($value)) {
                $clean[$name] = count($value) > 50 ? array_slice(self::sanitizeData($value), 0, 50, true) : self::sanitizeData($value);
            } elseif (is_string($value)) {
                $clean[$name] = mb_substr($value, 0, 500, 'UTF-8');
            } elseif (is_int($value) || is_float($value) || is_bool($value) || $value === null) {
                $clean[$name] = $value;
            }
        }
        return $clean;
    }

    private static function sanitizeErrorMessage(string $message): string
    {
        $clean = preg_replace('/https?:\/\/\S+/i', '[redacted-url]', $message) ?? 'Delivery failed';
        $clean = preg_replace('/[\x00-\x1F\x7F]/', ' ', $clean) ?? 'Delivery failed';
        return mb_substr(trim($clean) ?: 'Delivery failed', 0, 500, 'UTF-8');
    }
}
