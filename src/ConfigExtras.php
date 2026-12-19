<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Storage\ObjectClient;

/** Server-only integration configuration. Never expose this array through API responses. */
final class ConfigExtras
{
    public static function load(string $var): array
    {
        return [
            'secret_key' => self::secretKey($var),
            'github' => GitHubCredentials::load(),
            'mail' => MailConfig::loadFile(getenv('APP_MAIL_AUTH_FILE') ?: ''),
            'captcha' => CaptchaConfig::loadFile(getenv('APP_CAPTCHA_AUTH_FILE') ?: ''),
            'require_email_confirmation' => self::boolean('APP_REQUIRE_EMAIL_CONFIRMATION', false),
            'upload_plugin_origins' => json_decode(getenv('APP_UPLOAD_PLUGIN_ORIGINS') ?: '[]', true, 8, JSON_THROW_ON_ERROR),
            'storage' => self::storage(),
            'zip_export_max_files' => self::integer('APP_ZIP_MAX_FILES', 100, 1, 1000),
            'zip_export_max_bytes' => self::integer('APP_ZIP_MAX_BYTES', 512 * 1024 * 1024, 1, 2 * 1024 * 1024 * 1024),
            'policy' => [
                'moderate_uploads' => self::boolean('APP_MODERATE_UPLOADS', false),
                'uploads_per_minute' => self::integer('APP_UPLOADS_PER_MINUTE', 0, 0, 100000),
                'watermark_enabled' => self::boolean('APP_WATERMARK_ENABLED', false),
                'watermark_path' => self::absolutePath('APP_WATERMARK_PATH'),
                'watermark_opacity' => self::integer('APP_WATERMARK_OPACITY', 70, 0, 100),
                'watermark_position' => self::choice('APP_WATERMARK_POSITION', 'bottom-right', ['top-left','top-right','bottom-left','bottom-right','center']),
            ],
        ];
    }

    /** Storage-only CLI loading performs no secret-key or target-directory writes. */
    public static function storage(): array
    {
        $fileProfile = StorageCredentials::load();
        $profiles = [];
        $raw = getenv('APP_STORAGE_PROFILES');
        if ($raw !== false && $raw !== '') {
            $profiles = json_decode($raw, true, 32, JSON_THROW_ON_ERROR);
            if (!is_array($profiles) || (array_is_list($profiles) && $profiles !== [])) {
                throw new \RuntimeException('APP_STORAGE_PROFILES must be a JSON object.');
            }
        }
        $driver = self::choice('APP_STORAGE_DRIVER', $fileProfile['driver'] ?? ($fileProfile ? 'oss' : 'local'), ['local','oss','s3']);
        $active = getenv('APP_STORAGE_PROFILE') ?: $driver;
        if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $active)) {
            throw new \RuntimeException('Invalid active storage profile.');
        }
        if ($driver !== 'local') {
            $profile = $fileProfile + ($profiles[$active] ?? []);
            if (!is_array($profile)) throw new \RuntimeException('Invalid object storage profile.');
            $profile['driver'] = $driver;
            foreach (['endpoint'=>'ENDPOINT','region'=>'REGION','bucket'=>'BUCKET','access_key_id'=>'ACCESS_KEY_ID','access_key_secret'=>'ACCESS_KEY_SECRET','session_token'=>'SESSION_TOKEN','prefix'=>'PREFIX'] as $key => $suffix) {
                $value = getenv('APP_STORAGE_' . $suffix);
                if ($value !== false) $profile[$key] = $value;
            }
            $profile += ['prefix'=>'gallery','session_token'=>''];
            if (getenv('APP_STORAGE_PATH_STYLE') !== false) $profile['path_style'] = self::boolean('APP_STORAGE_PATH_STYLE', false);
            if (getenv('APP_STORAGE_ALLOW_HTTP_LOOPBACK') !== false) $profile['allow_http_loopback'] = self::boolean('APP_STORAGE_ALLOW_HTTP_LOOPBACK', false);
            $profiles[$active] = $profile;
        }
        foreach ($profiles as $id => $profile) {
            if (!is_string($id) || $id === 'local' || !preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $id) || !is_array($profile)) {
                throw new \RuntimeException('Invalid object storage profile registry.');
            }
            // Constructor validation performs no network requests; HTTP is allowed
            // only for explicitly enabled literal-loopback fixture profiles.
            new ObjectClient($profile);
        }
        if ($active !== 'local' && !isset($profiles[$active])) {
            throw new \RuntimeException('Active object storage profile is not configured.');
        }
        return ['active'=>$active,'profiles'=>$profiles];
    }

    private static function secretKey(string $var): string
    {
        $raw = getenv('APP_SECRET_KEY');
        if ($raw !== false && $raw !== '') {
            $key = preg_match('/^[a-fA-F0-9]{64}$/D', $raw) ? hex2bin($raw) : base64_decode($raw, true);
            if (!is_string($key) || strlen($key) !== 32) throw new \RuntimeException('APP_SECRET_KEY must encode exactly 32 bytes as hex or Base64.');
            return $key;
        }
        if (!is_dir($var) && !mkdir($var, 0700, true) && !is_dir($var)) throw new \RuntimeException('Unable to create private configuration directory.');
        $file = rtrim($var, '/') . '/secret.key';
        if (is_link($file) || is_link($file . '.lock')) throw new \RuntimeException('Private application key must be a regular file.');
        $lock = fopen($file . '.lock', 'c');
        if ($lock === false) throw new \RuntimeException('Unable to open private key lock.');
        chmod($file . '.lock', 0600);
        try {
            if (!flock($lock, LOCK_EX)) throw new \RuntimeException('Unable to lock private application key.');
            if (is_file($file)) {
                $key = file_get_contents($file);
                if (!is_string($key) || strlen($key) !== 32) throw new \RuntimeException('Private application key is invalid; restore it from backup.');
                return $key;
            }
            $key = random_bytes(32); $temporary = tempnam($var, 'key-');
            if ($temporary === false) throw new \RuntimeException('Unable to stage private application key.');
            try {
                chmod($temporary, 0600);
                if (file_put_contents($temporary, $key) !== 32 || !rename($temporary, $file)) throw new \RuntimeException('Unable to save private application key.');
            } finally {
                if (is_file($temporary)) unlink($temporary);
            }
            return $key;
        } finally {
            flock($lock, LOCK_UN); fclose($lock);
        }
    }

    private static function credential(string $name): string
    {
        $value = getenv($name) ?: '';
        if (strlen($value) > 8192 || preg_match('/[\x00-\x20\x7f]/', $value)) throw new \RuntimeException('Invalid integration credential configuration.');
        return $value;
    }

    private static function absolutePath(string $name): string
    {
        $value = getenv($name) ?: '';
        if ($value !== '' && (!str_starts_with($value, '/') || str_contains($value, "\0"))) throw new \RuntimeException($name . ' must be an absolute local path.');
        return $value;
    }

    private static function boolean(string $name, bool $default): bool
    {
        $value = getenv($name);
        if ($value === false || $value === '') return $default;
        if (!in_array($value, ['0','1'], true)) throw new \RuntimeException($name . ' must be 0 or 1.');
        return $value === '1';
    }

    private static function integer(string $name, int $default, int $minimum, int $maximum): int
    {
        $value = getenv($name);
        if ($value === false || $value === '') return $default;
        if (!preg_match('/^[0-9]{1,12}$/D', $value) || (int) $value < $minimum || (int) $value > $maximum) throw new \RuntimeException($name . ' is outside its supported range.');
        return (int) $value;
    }

    private static function choice(string $name, string $default, array $allowed): string
    {
        $value = getenv($name);
        if ($value === false || $value === '') return $default;
        if (!in_array($value, $allowed, true)) throw new \RuntimeException('Invalid ' . $name . ' value.');
        return $value;
    }
}
