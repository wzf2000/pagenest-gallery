<?php
declare(strict_types=1);

namespace Gallery;

final class Config
{
    public static function load(): array
    {
        // Validate server limits before loading integrations can initialize a key.
        $limits = UploadLimits::load();
        $mediaOrigins = self::mediaOrigins();
        $delivery = getenv('APP_MEDIA_DELIVERY');
        if ($delivery === false || $delivery === '') $delivery = 'proxy';
        if (!in_array($delivery, ['proxy', 'oss-redirect'], true)) {
            throw new \RuntimeException('APP_MEDIA_DELIVERY must be proxy or oss-redirect.');
        }
        $ttl = getenv('APP_MEDIA_URL_TTL');
        if ($ttl === false || $ttl === '') $ttl = '60';
        if (!preg_match('/^[1-9][0-9]{0,2}$/D', $ttl) || (int) $ttl < 30 || (int) $ttl > 300) {
            throw new \RuntimeException('APP_MEDIA_URL_TTL must be between 30 and 300 seconds.');
        }
        $root = dirname(__DIR__);
        $var = getenv('APP_VAR_DIR') ?: $root . '/var';
        if (!str_starts_with($var, '/')) {
            throw new \RuntimeException('APP_VAR_DIR must be an absolute path.');
        }
        $base = rtrim(getenv('APP_BASE_URL') ?: 'http://127.0.0.1:18762', '/');
        $url = parse_url($base);
        if (!$url || !in_array($url['scheme'] ?? '', ['http', 'https'], true)
            || empty($url['host']) || isset($url['user']) || isset($url['pass'])
            || isset($url['query']) || isset($url['fragment']) || !empty($url['path'])) {
            throw new \RuntimeException('APP_BASE_URL must be an HTTP origin without a path or credentials.');
        }
        $features = require $root . '/config/features.php';
        $override = getenv('APP_FEATURES');
        if ($override !== false && $override !== '') {
            $parsed = json_decode($override, true, 16, JSON_THROW_ON_ERROR);
            if (!is_array($parsed) || array_is_list($parsed) && $parsed !== []) {
                throw new \RuntimeException('APP_FEATURES must be a JSON object.');
            }
            foreach ($parsed as $key => $value) {
                if (!array_key_exists($key, $features) || !is_bool($value)) {
                    throw new \RuntimeException('Unknown feature or non-boolean feature value.');
                }
                $features[$key] = $value;
            }
        }
        if (!$features['accounts']) {
            $features['api_keys'] = false;
            $features['github_login'] = false;
            $features['two_factor'] = false;
            $features['profile_media'] = false;
            $features['management'] = false;
            $features['chunked_uploads'] = false;
            $features['invite_codes'] = false;
            $features['passkeys'] = false;
            $features['oidc_login'] = false;
        }
        if (!$features['api_keys']) {
            $features['api_v1'] = false;
        }
        if (!VideoService::available()) {
            $features['video_uploads'] = false;
        }
        $site = require $root . '/config/site.php';
        $localOidc = [];
        $localSiteFile = $root . '/config/local.php';
        if (is_file($localSiteFile) && !is_link($localSiteFile)) {
            $localSite = require $localSiteFile;
            if (is_array($localSite)) {
                foreach (['name', 'home_title', 'home_description', 'home_cta', 'auth_background'] as $key) {
                    if (isset($localSite[$key]) && is_string($localSite[$key])) {
                        $site[$key] = $localSite[$key];
                    }
                }
                if (isset($localSite['private']) && is_bool($localSite['private'])) {
                    $site['private'] = $localSite['private'];
                }
                if (isset($localSite['home_mode']) && in_array($localSite['home_mode'], ['landing', 'split', 'gallery', 'upload'], true)) {
                    $site['home_mode'] = $localSite['home_mode'];
                }
                if (isset($localSite['oidc']) && is_array($localSite['oidc'])) {
                    $localOidc = $localSite['oidc'];
                }
            }
        }
        $siteName = getenv('APP_SITE_NAME');
        if ($siteName !== false && trim($siteName) !== '') {
            $site['name'] = trim($siteName);
        }
        $private = getenv('APP_SITE_PRIVATE');
        if ($private !== false && $private !== '') {
            if (!in_array($private, ['0', '1'], true)) {
                throw new \RuntimeException('APP_SITE_PRIVATE must be 0 or 1.');
            }
            $site['private'] = $private === '1';
        }
        $homeMode = getenv('APP_HOME_MODE');
        if ($homeMode !== false && $homeMode !== '') {
            if (!in_array($homeMode, ['landing', 'split', 'gallery', 'upload'], true)) {
                throw new \RuntimeException('APP_HOME_MODE must be landing, split, gallery or upload.');
            }
            $site['home_mode'] = $homeMode;
        }
        return ConfigExtras::load(rtrim($var, '/')) + $limits + [
            'root_dir' => $root,
            'var_dir' => rtrim($var, '/'),
            'storage_dir' => rtrim($var, '/') . '/media',
            'base_url' => $base,
            'media_delivery' => $delivery,
            'media_url_ttl' => (int) $ttl,
            'media_origins' => $mediaOrigins,
            'features' => $features,
            'site' => $site,
            'oidc' => OidcCredentials::load($localOidc),
        ];
    }

    /** Independent browser origins never alter a pinned storage profile. */
    private static function mediaOrigins(): array
    {
        $raw = getenv('APP_MEDIA_ORIGINS');
        if ($raw === false || $raw === '') return [];
        $invalid = static fn() => new \RuntimeException('APP_MEDIA_ORIGINS must map profile IDs to HTTPS DNS origins.');
        if (strlen($raw) > 65536) throw $invalid();
        try { $parsed = json_decode($raw, false, 8, JSON_THROW_ON_ERROR); }
        catch (\Throwable) { throw $invalid(); }
        if (!$parsed instanceof \stdClass) throw $invalid();
        $origins = [];
        foreach ($parsed as $id => $value) {
            if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/D', (string) $id) || !is_string($value)) throw $invalid();
            try { $origins[(string) $id] = \Gallery\Storage\ObjectClient::deliveryOrigin($value); }
            catch (\Throwable) { throw $invalid(); }
        }
        return $origins;
    }
}
