<?php
declare(strict_types=1);
namespace Gallery;

/** Load server-only mail credentials without allowing web-root or shared files. */
final class MailConfig
{
    public static function loadFile(string $file = ''): array
    {
        if ($file === '') return [];
        if (!str_starts_with($file, '/') || str_contains($file, "\0") || is_link($file)) throw new \RuntimeException('Mail configuration must be a private regular file.');
        $real = realpath($file); $info = @stat($file);
        if ($real === false || $real !== $file || !$info || !is_file($file) || ($info['mode'] & 0077) !== 0 || $info['size'] > 65536) {
            throw new \RuntimeException('Mail configuration must be a private regular file.');
        }
        foreach ([dirname(__DIR__) . '/public', '/www/wwwroot'] as $root) {
            if ($real === $root || str_starts_with($real, $root . '/')) throw new \RuntimeException('Mail credentials must stay outside public website roots.');
        }
        $raw = file_get_contents($file);
        if (!is_string($raw)) throw new \RuntimeException('Unable to read private mail configuration.');
        try { $config = json_decode($raw, true, 16, JSON_THROW_ON_ERROR); }
        catch (\Throwable) { throw new \RuntimeException('Invalid private mail configuration.'); }
        if (!is_array($config) || array_is_list($config)) throw new \RuntimeException('Invalid private mail configuration.');
        return MailTransport::validate($config);
    }
}
