<?php
declare(strict_types=1);

namespace Gallery;

/** Read a protected server-side profile without copying credentials into source. */
final class StorageCredentials
{
    public static function load(): array
    {
        $path = getenv('APP_STORAGE_AUTH_FILE');
        if ($path === false || $path === '') return [];
        if (!str_starts_with($path, '/') || is_link($path) || !is_file($path) || !is_readable($path)
            || (fileperms($path) & 0077) !== 0 || filesize($path) > 65536) {
            throw new \RuntimeException('Object storage credentials must be in a protected readable JSON file.');
        }
        $data = json_decode((string) file_get_contents($path), true, 16, JSON_THROW_ON_ERROR);
        if (!is_array($data) || array_is_list($data)) throw new \RuntimeException('Invalid object storage credential file.');
        $allowed = ['driver', 'endpoint', 'region', 'bucket', 'access_key_id', 'access_key_secret', 'session_token', 'prefix', 'path_style'];
        if (array_diff(array_keys($data), $allowed) !== []) throw new \RuntimeException('Unknown object storage profile setting.');
        foreach ($data as $key => $value) {
            if ($key === 'path_style' ? !is_bool($value) : (!is_string($value) || preg_match('/[\x00-\x1F\x7F]/', $value))) {
                throw new \RuntimeException('Invalid object storage profile value.');
            }
        }
        return $data;
    }
}
