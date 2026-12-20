<?php
declare(strict_types=1);

namespace Gallery;

/** Loads optional generic OIDC SSO configuration from config/local.php or APP_OIDC_* env vars. */
final class OidcCredentials
{
    public static function load(array $localOidc = []): array
    {
        $allowLoopback = self::boolValue(
            getenv('APP_OIDC_ALLOW_HTTP_LOOPBACK'),
            (bool) ($localOidc['allow_http_loopback'] ?? false)
        );
        $config = [
            'name' => self::envOrLocal('APP_OIDC_NAME', $localOidc['name'] ?? 'SSO'),
            'authorize_url' => self::envOrLocal('APP_OIDC_AUTHORIZE_URL', $localOidc['authorize_url'] ?? ''),
            'token_url' => self::envOrLocal('APP_OIDC_TOKEN_URL', $localOidc['token_url'] ?? ''),
            'userinfo_url' => self::envOrLocal('APP_OIDC_USERINFO_URL', $localOidc['userinfo_url'] ?? ''),
            'client_id' => self::envOrLocal('APP_OIDC_CLIENT_ID', $localOidc['client_id'] ?? ''),
            'client_secret' => self::envOrLocal('APP_OIDC_CLIENT_SECRET', $localOidc['client_secret'] ?? ''),
            'scopes' => self::envOrLocal('APP_OIDC_SCOPES', $localOidc['scopes'] ?? 'openid profile email'),
            'allow_http_loopback' => $allowLoopback,
        ];
        if ($config['name'] === '') {
            $config['name'] = 'SSO';
        }
        $config['name'] = mb_substr(preg_replace('/[\x00-\x1F\x7F]/', '', $config['name']) ?: 'SSO', 0, 40, 'UTF-8');
        if ($config['scopes'] === '') {
            $config['scopes'] = 'openid profile email';
        }
        return $config;
    }

    public static function configured(array $config): bool
    {
        foreach (['authorize_url', 'token_url', 'userinfo_url'] as $key) {
            if (!self::isValidEndpointUrl($config[$key] ?? '', (bool) ($config['allow_http_loopback'] ?? false))) {
                return false;
            }
        }
        $clientId = $config['client_id'] ?? '';
        $clientSecret = $config['client_secret'] ?? '';
        return is_string($clientId) && $clientId !== '' && strlen($clientId) <= 512 && !preg_match('/[\x00-\x20\x7f]/', $clientId)
            && is_string($clientSecret) && $clientSecret !== '' && strlen($clientSecret) <= 1024 && !preg_match('/[\x00-\x20\x7f]/', $clientSecret);
    }

    public static function isValidEndpointUrl(mixed $url, bool $allowHttpLoopback = false): bool
    {
        if (!is_string($url) || $url === '' || strlen($url) > 2048 || preg_match('/[\x00-\x20\x7f\\\\]/', $url)) {
            return false;
        }
        $parts = @parse_url($url);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])
            || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) {
            return false;
        }
        $scheme = strtolower((string) $parts['scheme']);
        $host = strtolower(trim((string) $parts['host'], '[]'));
        if ($scheme === 'https') {
            return true;
        }
        if ($scheme === 'http' && $allowHttpLoopback) {
            return in_array($host, ['127.0.0.1', 'localhost', '::1'], true);
        }
        return false;
    }

    private static function envOrLocal(string $envName, mixed $fallback): string
    {
        $env = getenv($envName);
        if (is_string($env) && trim($env) !== '') {
            return trim($env);
        }
        return is_string($fallback) ? trim($fallback) : '';
    }

    private static function boolValue(string|false $env, bool $default): bool
    {
        if ($env === false || $env === '') {
            return $default;
        }
        return $env === '1' || strtolower($env) === 'true';
    }
}
