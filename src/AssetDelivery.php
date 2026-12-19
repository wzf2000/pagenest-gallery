<?php
declare(strict_types=1);

namespace Gallery;

/** Public, immutable release assets. This endpoint never opens an app session. */
final class AssetDelivery
{
    private const FORMAT = 'gallery-static-release-v1';
    private const MIME = [
        'css' => 'text/css; charset=utf-8', 'js' => 'text/javascript; charset=utf-8',
        'json' => 'application/json; charset=utf-8', 'svg' => 'image/svg+xml',
        'png' => 'image/png', 'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg',
        'webp' => 'image/webp', 'gif' => 'image/gif',
        'woff' => 'font/woff', 'woff2' => 'font/woff2',
    ];

    /** Deployment-only: source bytes determine the name; previous releases stay intact. */
    public static function buildManifest(?string $root = null): array
    {
        $root ??= dirname(__DIR__);
        $assets = $root . '/public/assets';
        if (!is_dir($assets) || is_link($assets) || !is_dir($root . '/config')) {
            throw new \RuntimeException('Asset build root is unavailable.');
        }
        $sources = [];
        self::collect($assets, '', $sources);
        ksort($sources, SORT_STRING);
        if ($sources === []) throw new \RuntimeException('No public assets to build.');
        $descriptor = [];
        foreach ($sources as $name => $data) $descriptor[$name] = hash('sha256', $data);
        $version = hash('sha256', json_encode($descriptor, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
        $prefix = '/assets/releases/' . $version . '/';
        $files = [];
        foreach ($sources as $name => &$data) {
            if (str_ends_with($name, '.css')) {
                // Only URL operands referring to files included in this release.
                $data = preg_replace_callback('~url\(\s*([\'"]?)(/assets/([A-Za-z0-9_./-]+))\1\s*\)~',
                    static fn(array $m): string => isset($descriptor[$m[3]])
                        ? 'url(' . $m[1] . $prefix . $m[3] . $m[1] . ')' : $m[0], $data);
            }
            $files[$name] = ['sha256' => hash('sha256', $data), 'source_sha256' => $descriptor[$name], 'bytes' => strlen($data)];
        }
        unset($data);
        $releases = $assets . '/releases';
        self::directory($releases);
        $destination = $releases . '/' . $version;
        if (file_exists($destination) || is_link($destination)) {
            if (is_link($destination) || !is_dir($destination)) throw new \RuntimeException('Asset release path is unsafe.');
            foreach ($files as $name => $meta) {
                $path = self::checkedFile($assets, 'releases/' . $version . '/' . $name);
                if ($path === null || filesize($path) !== $meta['bytes'] || hash_file('sha256', $path) !== $meta['sha256']) {
                    throw new \RuntimeException('An immutable asset release differs.');
                }
            }
        } else {
            $temporary = $releases . '/.build-' . bin2hex(random_bytes(12));
            self::directory($temporary);
            try {
                foreach ($sources as $name => $data) {
                    $path = $temporary . '/' . $name;
                    self::directory(dirname($path));
                    if (file_put_contents($path, $data, LOCK_EX) !== strlen($data)) throw new \RuntimeException('Asset release write failed.');
                    chmod($path, 0644);
                }
                if (!rename($temporary, $destination)) throw new \RuntimeException('Asset release activation failed.');
            } finally {
                if (is_dir($temporary)) self::removeBuild($temporary);
            }
        }
        $manifest = ['format' => self::FORMAT, 'version' => $version, 'prefix' => $prefix, 'files' => $files];
        $path = $root . '/config/assets-manifest.json';
        if (is_link($path)) throw new \RuntimeException('Asset manifest path is unsafe.');
        $temporary = $root . '/config/.assets-manifest-' . bin2hex(random_bytes(12));
        try {
            $json = json_encode($manifest, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
            if (file_put_contents($temporary, $json, LOCK_EX) !== strlen($json)) throw new \RuntimeException('Asset manifest write failed.');
            chmod($temporary, 0644);
            if (!rename($temporary, $path)) throw new \RuntimeException('Asset manifest activation failed.');
        } finally {
            if (is_file($temporary)) unlink($temporary);
        }
        return $manifest;
    }

    /** HTML entries and their relative ES-module graph share one deployment prefix. */
    public static function html(string $shell, ?string $root = null): string
    {
        $root ??= dirname(__DIR__);
        $path = $root . '/config/assets-manifest.json';
        if (!is_file($path) || is_link($path) || filesize($path) > 1048576) return $shell;
        try { $manifest = json_decode((string) file_get_contents($path), true, 16, JSON_THROW_ON_ERROR); }
        catch (\Throwable) { return $shell; }
        $version = $manifest['version'] ?? null;
        if (($manifest['format'] ?? null) !== self::FORMAT || !is_string($version)
            || !preg_match('/^[a-f0-9]{64}$/D', $version) || !is_array($manifest['files'] ?? null)
            || ($manifest['prefix'] ?? null) !== '/assets/releases/' . $version . '/') return $shell;
        $assets = $root . '/public/assets';
        return preg_replace_callback('~\b(href|src)=("|\')/assets/([A-Za-z0-9_./-]+)\2~',
            static function(array $m) use ($manifest, $assets, $version): string {
                $name = $m[3];
                if (!isset($manifest['files'][$name]) || !self::relative($name)
                    || self::checkedFile($assets, 'releases/' . $version . '/' . $name) === null) return $m[0];
                return $m[1] . '=' . $m[2] . $manifest['prefix'] . $name . $m[2];
            }, $shell);
    }

    private const ROOT_PWA = [
        '/manifest.webmanifest' => ['file' => 'manifest.webmanifest', 'mime' => 'application/manifest+json; charset=utf-8', 'cache' => 'public, no-cache, must-revalidate'],
        '/sw.js' => ['file' => 'sw.js', 'mime' => 'application/javascript; charset=utf-8', 'cache' => 'no-cache'],
    ];

    /** Public PWA manifest and Service Worker at webroot; never opens an app session. */
    public static function serveRootAsset(string $path, string $method, ?string $root = null): never
    {
        $root ??= dirname(__DIR__);
        header('X-Content-Type-Options: nosniff');
        $spec = self::ROOT_PWA[$path] ?? null;
        if ($spec === null) self::missing();
        if (!in_array($method, ['GET', 'HEAD'], true)) {
            header('Allow: GET, HEAD'); header('Cache-Control: no-store'); http_response_code(405); exit;
        }
        $publicDir = realpath($root . '/public');
        $candidate = $root . '/public/' . $spec['file'];
        if ($publicDir === false || is_link($root . '/public') || is_link($candidate)) self::missing();
        $file = realpath($candidate);
        if ($file === false || !str_starts_with($file, $publicDir . '/') || !is_file($file)) self::missing();
        $etag = '"' . hash_file('sha256', $file) . '"';
        $mtime = filemtime($file);
        header('Content-Type: ' . $spec['mime']);
        header('Cache-Control: ' . $spec['cache']);
        if ($path === '/sw.js') header('Service-Worker-Allowed: /');
        header('ETag: ' . $etag);
        header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $mtime) . ' GMT');
        $condition = $_SERVER['HTTP_IF_NONE_MATCH'] ?? null;
        if (is_string($condition) && self::matches($condition, $etag)) { http_response_code(304); exit; }
        if ($condition === null && is_string($_SERVER['HTTP_IF_MODIFIED_SINCE'] ?? null)) {
            $since = strtotime($_SERVER['HTTP_IF_MODIFIED_SINCE']);
            if ($since !== false && $since >= $mtime) { http_response_code(304); exit; }
        }
        header('Content-Length: ' . filesize($file));
        if ($method !== 'HEAD') readfile($file);
        exit;
    }

    /** PHP development-server equivalent of the production Nginx static locations. */
    public static function serve(string $path, string $method, ?string $root = null): never
    {
        $root ??= dirname(__DIR__);
        header('X-Content-Type-Options: nosniff');
        if (!in_array($method, ['GET', 'HEAD'], true)) {
            header('Allow: GET, HEAD'); header('Cache-Control: no-store'); http_response_code(405); exit;
        }
        $decoded = rawurldecode($path);
        if (!str_starts_with($decoded, '/assets/') || preg_match('/[\x00-\x20\x7f\\\\]/', $decoded)) self::missing();
        $relative = substr($decoded, strlen('/assets/'));
        if (!self::relative($relative)) self::missing();
        $extension = strtolower(pathinfo($relative, PATHINFO_EXTENSION));
        if (!isset(self::MIME[$extension])) self::missing();
        $file = self::checkedFile($root . '/public/assets', $relative);
        if ($file === null) self::missing();
        $immutable = (bool) preg_match('~^releases/[a-f0-9]{64}/~D', $relative);
        if (str_starts_with($relative, 'releases/') && !$immutable) self::missing();
        $etag = '"' . hash_file('sha256', $file) . '"';
        $mtime = filemtime($file);
        header('Content-Type: ' . self::MIME[$extension]);
        header('Cache-Control: ' . ($immutable ? 'public, max-age=31536000, immutable' : 'public, no-cache, must-revalidate'));
        header('ETag: ' . $etag);
        header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $mtime) . ' GMT');
        $condition = $_SERVER['HTTP_IF_NONE_MATCH'] ?? null;
        if (is_string($condition) && self::matches($condition, $etag)) { http_response_code(304); exit; }
        // A supplied ETag takes precedence over If-Modified-Since, even on a miss.
        if ($condition === null && is_string($_SERVER['HTTP_IF_MODIFIED_SINCE'] ?? null)) {
            $since = strtotime($_SERVER['HTTP_IF_MODIFIED_SINCE']);
            if ($since !== false && $since >= $mtime) { http_response_code(304); exit; }
        }
        header('Content-Length: ' . filesize($file));
        if ($method !== 'HEAD') readfile($file);
        exit;
    }

    private static function matches(string $condition, string $etag): bool
    {
        if (strlen($condition) > 8192) return false;
        foreach (explode(',', $condition) as $value) {
            $value = trim($value);
            if ($value === '*' || $value === $etag || $value === 'W/' . $etag) return true;
        }
        return false;
    }

    private static function relative(string $path): bool
    {
        return $path !== '' && strlen($path) <= 512 && (bool) preg_match('~^[A-Za-z0-9_./-]+$~D', $path)
            && !str_starts_with($path, '/') && !array_intersect(explode('/', $path), ['', '.', '..']);
    }

    private static function checkedFile(string $assets, string $relative): ?string
    {
        if (!self::relative($relative) || is_link($assets)) return null;
        $base = realpath($assets);
        if ($base === false) return null;
        $cursor = $base;
        foreach (explode('/', $relative) as $part) {
            $cursor .= '/' . $part;
            if (is_link($cursor)) return null;
        }
        $file = realpath($cursor);
        return $file !== false && str_starts_with($file, $base . '/') && is_file($file) ? $file : null;
    }

    private static function collect(string $directory, string $prefix, array &$sources): void
    {
        foreach (new \DirectoryIterator($directory) as $entry) {
            if ($entry->isDot() || ($prefix === '' && $entry->getFilename() === 'releases')) continue;
            if ($entry->isLink()) throw new \RuntimeException('Symlinked public asset refused.');
            $name = $prefix . $entry->getFilename();
            if ($entry->isDir()) { self::collect($entry->getPathname(), $name . '/', $sources); continue; }
            if (!self::relative($name) || !isset(self::MIME[strtolower(pathinfo($name, PATHINFO_EXTENSION))])) continue;
            if (!$entry->isFile() || $entry->getSize() > 16777216) throw new \RuntimeException('Invalid public asset.');
            $data = file_get_contents($entry->getPathname());
            if ($data === false || strlen($data) !== $entry->getSize()) throw new \RuntimeException('Asset changed during release build.');
            $sources[$name] = $data;
        }
    }

    private static function directory(string $path): void
    {
        if (is_link($path)) throw new \RuntimeException('Unsafe asset directory.');
        if (!is_dir($path) && !mkdir($path, 0755, true)) throw new \RuntimeException('Asset directory creation failed.');
        chmod($path, 0755);
    }

    private static function removeBuild(string $directory): void
    {
        foreach (new \DirectoryIterator($directory) as $entry) {
            if ($entry->isDot()) continue;
            if ($entry->isDir() && !$entry->isLink()) self::removeBuild($entry->getPathname());
            else unlink($entry->getPathname());
        }
        rmdir($directory);
    }

    private static function missing(): never
    {
        http_response_code(404); header('Cache-Control: no-store'); exit;
    }
}
