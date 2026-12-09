<?php
declare(strict_types=1);
namespace Gallery;

/** Server-only CAPTCHA credentials; endpoint overrides are deliberately unsupported. */
final class CaptchaConfig
{
    public static function loadFile(string $file = ''): array
    {
        if ($file === '') return [];
        clearstatcache(true, $file);
        if (!str_starts_with($file, '/') || str_contains($file, "\0") || is_link($file)) self::invalid();
        $real = realpath($file); $info = @stat($file);
        if ($real !== $file || !$info || !is_file($file) || ($info['mode'] & 0077) !== 0 || $info['size'] < 2 || $info['size'] > 16384) self::invalid();
        foreach ([dirname(__DIR__) . '/public', '/www/wwwroot'] as $root) {
            if ($real === $root || str_starts_with($real, $root . '/')) self::invalid();
        }
        $stream = @fopen($file, 'rb');
        if ($stream === false) self::invalid();
        try {
            $opened = fstat($stream);
            if (!$opened || ($opened['mode'] & 0170000) !== 0100000 || ($opened['mode'] & 0077) !== 0
                || $opened['ino'] !== $info['ino'] || $opened['dev'] !== $info['dev'] || $opened['size'] !== $info['size']) self::invalid();
            $raw = stream_get_contents($stream, 16385);
            clearstatcache(true, $file); $after = @lstat($file);
            if (!is_string($raw) || strlen($raw) > 16384 || !$after || is_link($file) || realpath($file) !== $file
                || $after['ino'] !== $opened['ino'] || $after['dev'] !== $opened['dev'] || ($after['mode'] & 0077) !== 0) self::invalid();
        } finally { fclose($stream); }
        try { $config = json_decode($raw, true, 8, JSON_THROW_ON_ERROR); }
        catch (\Throwable) { self::invalid(); }
        if (!is_array($config) || array_is_list($config)) self::invalid();
        return self::validate($config);
    }

    public static function validate(array $config): array
    {
        if (array_diff(array_keys($config), ['provider','site_key','secret','timeout','minimum_score'])) self::invalid();
        $provider = $config['provider'] ?? null; $site = $config['site_key'] ?? null; $secret = $config['secret'] ?? null;
        $timeout = $config['timeout'] ?? 8; $score = $config['minimum_score'] ?? 0.5;
        if (!is_string($provider) || !in_array($provider, ['turnstile','hcaptcha','recaptcha'], true)
            || !is_string($site) || !preg_match('/^[A-Za-z0-9_.-]{6,512}$/D', $site)
            || !is_string($secret) || strlen($secret) < 10 || strlen($secret) > 2048 || preg_match('/[^\x21-\x7e]/', $secret)
            || !is_int($timeout) || $timeout < 1 || $timeout > 15
            || (!is_float($score) && !is_int($score)) || !is_finite((float)$score) || $score < 0 || $score > 1) self::invalid();
        return ['provider'=>$provider,'site_key'=>$site,'secret'=>$secret,'timeout'=>$timeout,'minimum_score'=>(float)$score];
    }

    private static function invalid(): never { throw new \RuntimeException('CAPTCHA configuration is unavailable or invalid.'); }
}
