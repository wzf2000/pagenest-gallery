<?php
declare(strict_types=1);

namespace Gallery;

/** Loads optional operator-owned OAuth credentials without including paths in public errors. */
final class GitHubCredentials
{
    public static function load(): array
    {
        $id = getenv('APP_GITHUB_CLIENT_ID'); $secret = getenv('APP_GITHUB_CLIENT_SECRET');
        $credentials = ['client_id' => '', 'client_secret' => ''];
        $path = getenv('APP_GITHUB_AUTH_FILE');
        if (is_string($path) && $path !== '' && !($id !== false && $id !== '' && $secret !== false && $secret !== '')) {
            $credentials = self::file($path);
        }
        if ($id !== false && $id !== '') $credentials['client_id'] = $id;
        if ($secret !== false && $secret !== '') $credentials['client_secret'] = $secret;
        self::validate($credentials, false);
        return $credentials;
    }

    private static function file(string $path): array
    {
        try {
            if (!str_starts_with($path, '/') || preg_match('/[\x00-\x1f\x7f]/', $path)) throw new \RuntimeException();
            $cursor = '';
            foreach (explode('/', $path) as $component) {
                if ($component === '') continue;
                if ($component === '.' || $component === '..') throw new \RuntimeException();
                $cursor .= '/' . $component;
                if (is_link($cursor)) throw new \RuntimeException();
            }
            $stat = @lstat($path);
            if ($stat === false || ($stat['mode'] & 0170000) !== 0100000 || ($stat['mode'] & 0077) !== 0
                || ($stat['mode'] & 0400) === 0 || $stat['size'] < 2 || $stat['size'] > 16384) throw new \RuntimeException();
            if (function_exists('posix_geteuid') && posix_geteuid() !== 0 && $stat['uid'] !== posix_geteuid()) throw new \RuntimeException();
            $handle = @fopen($path, 'rb');
            if ($handle === false) throw new \RuntimeException();
            try {
                $opened = fstat($handle);
                if ($opened === false || $opened['dev'] !== $stat['dev'] || $opened['ino'] !== $stat['ino']
                    || ($opened['mode'] & 0077) !== 0 || ($opened['mode'] & 0170000) !== 0100000) throw new \RuntimeException();
                $raw = stream_get_contents($handle, 16385);
                if (!is_string($raw) || strlen($raw) > 16384) throw new \RuntimeException();
            } finally { fclose($handle); }
            $decoded = json_decode($raw, true, 8, JSON_THROW_ON_ERROR);
            if (!is_array($decoded) || array_is_list($decoded)) throw new \RuntimeException();
            $credentials = ['client_id' => $decoded['client_id'] ?? null, 'client_secret' => $decoded['client_secret'] ?? null];
            self::validate($credentials, true);
            return $credentials;
        } catch (\Throwable) {
            throw new \RuntimeException('GitHub credential file is unavailable, unsafe or invalid.');
        }
    }

    private static function validate(array $credentials, bool $required): void
    {
        foreach (['client_id', 'client_secret'] as $name) {
            $value = $credentials[$name] ?? null;
            if (!is_string($value) || ($required && $value === '')
                || ($value !== '' && ($name === 'client_id'
                    ? !preg_match('/^[A-Za-z0-9_.-]{5,200}$/D', $value)
                    : !preg_match('/^[\x21-\x7e]{8,512}$/D', $value)))) {
                throw new \RuntimeException('GitHub credentials must be valid server-side strings.');
            }
        }
    }
}
