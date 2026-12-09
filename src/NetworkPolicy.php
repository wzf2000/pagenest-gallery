<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Bounded network rules and fixed-window quotas; never trusts an arbitrary header. */
final class NetworkPolicy
{
    private static ?\WeakMap $cache = null;
    private const SETTING = 'network.policy';
    private const WINDOWS = ['minute' => 60, 'hour' => 3600, 'day' => 86400];

    public function __construct(private readonly App $app) {}

    public static function normalize(array $input): array
    {
        if (array_diff(array_keys($input), ['trusted_proxies', 'rules', 'limits'])) throw new HttpError(422, '网络设置字段无效');
        $result = $input + ['trusted_proxies' => [], 'rules' => [], 'limits' => []];
        foreach (['trusted_proxies' => 64, 'rules' => 256, 'limits' => 18] as $name => $max) {
            if (!is_array($result[$name]) || !array_is_list($result[$name]) || count($result[$name]) > $max) throw new HttpError(422, '网络设置数量或格式无效');
        }
        $trusted = [];
        foreach ($result['trusted_proxies'] as $value) {
            $network = ClientAddress::cidr($value);
            if ($network === null || str_ends_with($network, '/0') || in_array($network, $trusted, true)) throw new HttpError(422, '请填写唯一且明确的可信代理网段，不能信任整个互联网');
            $trusted[] = $network;
        }
        $rules = []; $seen = [];
        foreach ($result['rules'] as $rule) {
            if (!is_array($rule) || array_is_list($rule) || array_diff(array_keys($rule), ['cidr', 'action', 'expires_at', 'reason'])) throw new HttpError(422, 'IP规则格式无效');
            $network = ClientAddress::cidr($rule['cidr'] ?? null);
            $action = $rule['action'] ?? null; $expires = $rule['expires_at'] ?? null; $reason = $rule['reason'] ?? '';
            if ($network === null || !in_array($action, ['allow', 'deny'], true) || isset($seen[$network])) throw new HttpError(422, '请填写唯一的允许或封禁网段');
            if ($expires !== null) {
                if (!is_string($expires) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/D', $expires)) throw new HttpError(422, '规则到期时间需要为UTC秒时间');
                $date = \DateTimeImmutable::createFromFormat('!Y-m-d\TH:i:s\Z', $expires, new \DateTimeZone('UTC'));
                if (!$date || $date->format('Y-m-d\TH:i:s\Z') !== $expires) throw new HttpError(422, '规则到期时间无效');
            }
            if (!is_string($reason) || !mb_check_encoding($reason, 'UTF-8') || mb_strlen($reason) > 200 || preg_match('/[\x00-\x1f\x7f]/u', $reason)) throw new HttpError(422, '规则说明最多200字且不能含控制字符');
            $rules[] = ['cidr' => $network, 'action' => $action, 'expires_at' => $expires, 'reason' => trim($reason)];
            $seen[$network] = true;
        }
        $limits = []; $seen = [];
        foreach ($result['limits'] as $limit) {
            if (!is_array($limit) || array_is_list($limit) || array_diff(array_keys($limit), ['action', 'scope', 'window', 'maximum'])) throw new HttpError(422, '限流规则格式无效');
            $action = $limit['action'] ?? null; $scope = $limit['scope'] ?? null; $window = $limit['window'] ?? null; $maximum = $limit['maximum'] ?? null;
            if (!in_array($action, ['login', 'register', 'upload'], true) || !in_array($scope, ['ip', 'account'], true)
                || !is_string($window) || !isset(self::WINDOWS[$window]) || !is_int($maximum) || $maximum < 1 || $maximum > 100000) throw new HttpError(422, '限流窗口或次数无效');
            $key = $action . ':' . $scope . ':' . $window;
            if (isset($seen[$key])) throw new HttpError(422, '同一动作、身份和时间窗口只可配置一次');
            $limits[] = ['action' => $action, 'scope' => $scope, 'window' => $window, 'maximum' => $maximum]; $seen[$key] = true;
        }
        return ['trusted_proxies' => $trusted, 'rules' => $rules, 'limits' => $limits];
    }

    public function settings(): array
    {
        self::$cache ??= new \WeakMap();
        if (isset(self::$cache[$this->app])) return self::$cache[$this->app];
        $q = $this->app->db->prepare('SELECT value FROM site_settings WHERE name=?'); $q->execute([self::SETTING]); $raw = $q->fetchColumn();
        if ($raw === false) return self::$cache[$this->app] = self::normalize([]);
        try {
            if (!is_string($raw) || strlen($raw) > 131072) throw new \RuntimeException();
            $data = json_decode($raw, true, 12, JSON_THROW_ON_ERROR);
            if (!is_array($data) || array_is_list($data)) throw new \RuntimeException();
            return self::$cache[$this->app] = self::normalize($data);
        } catch (\Throwable) { throw new HttpError(503, '网络策略不可用，请由管理员修复配置'); }
    }

    private static function denied(string $ip, array $rules, string $now): bool
    {
        $deny = false;
        foreach ($rules as $rule) {
            if ($rule['expires_at'] !== null && $rule['expires_at'] <= $now) continue;
            if (!ClientAddress::contains($rule['cidr'], $ip)) continue;
            if ($rule['action'] === 'allow') return false;
            $deny = true;
        }
        return $deny;
    }

    private function legacyBanned(string $ip, string $now): bool
    {
        $q = $this->app->db->prepare('SELECT ip FROM ip_bans WHERE ip=? AND (expires_at IS NULL OR expires_at>?)');
        $q->execute([$ip, $now]);
        $blocked = $q->fetchColumn() !== false;
        $q->closeCursor();
        return $blocked;
    }

    public function update(array $input): array
    {
        AuthSession::browser($this->app); Roles::requireAdmin($this->app);
        try { $current = $this->settings(); }
        catch (HttpError $error) {
            // Only a complete, explicitly validated replacement repairs a
            // corrupted setting; ordinary traffic still fails closed.
            if ($error->status !== 503 || array_diff(['trusted_proxies', 'rules', 'limits'], array_keys($input))) throw $error;
            $current = self::normalize([]);
        }
        if ($input === [] || array_diff(array_keys($input), ['trusted_proxies', 'rules', 'limits'])) throw new HttpError(422, '请提供要更新的网络规则');
        $next = self::normalize(array_replace($current, $input));
        $ip = ClientAddress::resolve($_SERVER, $next['trusted_proxies']);
        if (self::denied($ip, $next['rules'], $this->app->now())) throw new HttpError(422, '新规则会封禁当前管理来源，请先设置明确允许规则');
        // Changing proxy trust can reveal an address that the old exact-ban
        // list already blocks. Match the subsequent request's access decision
        // before committing, including when a CIDR allow rule also matches.
        if (($this->app->features['ip_bans'] ?? false) && $this->legacyBanned($ip, $this->app->now())) {
            throw new HttpError(422, '新代理设置会使当前管理来源命中已有 IP 封禁，请先解除对应封禁');
        }
        $q = $this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
        $q->execute([self::SETTING, json_encode($next, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR)]);
        self::$cache ??= new \WeakMap(); self::$cache[$this->app] = $next;
        return $next;
    }

    public function checkRequest(): void
    {
        if (!($this->app->features['ip_bans'] ?? false)) return;
        try { $settings = $this->settings(); }
        catch (HttpError $error) {
            $path = parse_url($_SERVER['REQUEST_URI'] ?? '', PHP_URL_PATH);
            if ($error->status === 503 && $path === '/api/manage/network'
                && Roles::current($this->app) === 'admin') return;
            throw $error;
        }
        $ip = ClientAddress::resolve($_SERVER, $settings['trusted_proxies']);
        if (self::denied($ip, $settings['rules'], $this->app->now())) throw new HttpError(403, '该来源暂不可访问本站');
        // An allow rule only exempts this rule set, never an existing exact ban.
        if ($this->legacyBanned($ip, $this->app->now())) throw new HttpError(403, '该来源暂不可访问本站');
    }

    public function consume(string $action, int $count = 1, ?string $accountIdentity = null, ?string $resolvedAccountId = null): void
    {
        if (!in_array($action, ['login', 'register', 'upload'], true) || $count < 1 || $count > 100000) throw new \InvalidArgumentException('Invalid quota request.');
        if ($resolvedAccountId !== null && ($action !== 'login' || !preg_match('/^[a-f0-9]{20}$/D', $resolvedAccountId))) throw new \InvalidArgumentException('Invalid resolved login account.');
        if (!($this->app->features['upload_limits'] ?? false)) return;
        $settings = $this->settings(); $ip = ClientAddress::resolve($_SERVER, $settings['trusted_proxies']);
        $account = $resolvedAccountId ?? ($this->app->user['id'] ?? null);
        if ($account === null && is_string($accountIdentity) && $accountIdentity !== '' && strlen($accountIdentity) <= 254) $account = 'name:' . mb_strtolower(trim($accountIdentity), 'UTF-8');
        $selected = [];
        foreach ($settings['limits'] as $limit) {
            if ($limit['action'] !== $action || ($limit['scope'] === 'account' && $account === null)) continue;
            $selected[] = $limit;
        }
        if (!$selected) return;
        $now = time(); $db = $this->app->db;
        $db->exec('SAVEPOINT network_quota');
        try {
            $q = $db->prepare(<<<'SQL'
INSERT INTO rate_limits(bucket,attempts,window_start) SELECT ?,?,? WHERE CAST(? AS INTEGER)<=CAST(? AS INTEGER)
ON CONFLICT(bucket) DO UPDATE SET
 attempts=CASE WHEN rate_limits.window_start<>excluded.window_start THEN excluded.attempts ELSE rate_limits.attempts+excluded.attempts END,
 window_start=excluded.window_start
WHERE rate_limits.window_start<>excluded.window_start OR rate_limits.attempts+excluded.attempts<=CAST(? AS INTEGER)
SQL);
            foreach ($selected as $limit) {
                $seconds = self::WINDOWS[$limit['window']]; $start = intdiv($now, $seconds) * $seconds;
                $identity = $limit['scope'] === 'ip' ? $ip : $account;
                $bucket = 'network-rate:' . $action . ':' . $limit['scope'] . ':' . $limit['window'] . ':' . hash('sha256', $identity);
                $q->execute([$bucket, $count, $start, $count, $limit['maximum'], $limit['maximum']]);
                if ($q->rowCount() !== 1) {
                    header('Retry-After: ' . ($start + $seconds - $now));
                    throw new HttpError(429, '该操作在当前时间窗口已达上限，请稍后重试');
                }
            }
            $db->exec('RELEASE SAVEPOINT network_quota');
        } catch (\Throwable $error) {
            $db->exec('ROLLBACK TO SAVEPOINT network_quota'); $db->exec('RELEASE SAVEPOINT network_quota');
            throw $error;
        }
    }
}
