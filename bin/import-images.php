#!/usr/bin/env php
<?php
declare(strict_types=1);

// Imports ordinary offline image files from a local directory into an account.
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require dirname(__DIR__) . '/src/bootstrap.php';
set_error_handler(static function (int $severity): bool {
    if (!(error_reporting() & $severity)) return false;
    throw new RuntimeException('Import operation failed');
});

use Gallery\App;
use Gallery\HttpError;
use Gallery\UploadService;

function importUsage(): string
{
    return <<<'TEXT'
Usage: php bin/import-images.php --user USER --directory /absolute/offline/folder [options]
  --album ID              Assign only to an album owned by USER.
  --visibility VALUE      private (default), unlisted or public.
  --limit N               Inspect at most N files, 1..1000 (default 1000).
  --recursive             Include subdirectories; never follow symbolic links.
  --dry-run               Inspect files without importing (the default).
  --execute               Explicitly copy validated files through the upload pipeline.
  --help                  Show this help.
Source files are read-only. Existing checksums for this user are skipped on retry.
TEXT;
}

function importArguments(array $arguments): array
{
    $values = []; $flags = ['execute', 'dry-run', 'recursive', 'help'];
    $fields = ['user', 'directory', 'album', 'visibility', 'limit'];
    for ($index = 1; $index < count($arguments); ++$index) {
        $argument = $arguments[$index];
        if (!str_starts_with($argument, '--')) throw new InvalidArgumentException('只接受具名命令行参数');
        $pair = explode('=', substr($argument, 2), 2); $name = $pair[0];
        if (array_key_exists($name, $values)) throw new InvalidArgumentException('参数不能重复');
        if (in_array($name, $flags, true)) {
            if (count($pair) !== 1) throw new InvalidArgumentException('开关参数不能附带值');
            $values[$name] = true;
        } elseif (in_array($name, $fields, true)) {
            $value = $pair[1] ?? ($arguments[++$index] ?? null);
            if (!is_string($value) || $value === '' || str_starts_with($value, '--')) throw new InvalidArgumentException('参数缺少有效值');
            $values[$name] = $value;
        } else throw new InvalidArgumentException('存在未知参数');
    }
    if (isset($values['help'])) return $values;
    if (!preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $values['user'] ?? '')) throw new InvalidArgumentException('请提供有效用户名');
    $directory = $values['directory'] ?? '';
    if (!str_starts_with($directory, '/') || preg_match('/[\x00-\x1f\x7f]/', $directory)) throw new InvalidArgumentException('离线目录必须为绝对路径');
    if (isset($values['album']) && !preg_match('/^[a-f0-9]{20}$/D', $values['album'])) throw new InvalidArgumentException('相册标识无效');
    $values['visibility'] ??= 'private';
    if (!in_array($values['visibility'], ['private', 'unlisted', 'public'], true)) throw new InvalidArgumentException('图片可见性无效');
    $values['limit'] ??= '1000';
    if (!preg_match('/^[1-9][0-9]{0,3}$/D', $values['limit']) || (int) $values['limit'] > 1000) throw new InvalidArgumentException('数量上限需要为 1–1000');
    if (isset($values['execute'], $values['dry-run'])) throw new InvalidArgumentException('请只选择 dry-run 或 execute');
    $values['limit'] = (int) $values['limit'];
    return $values;
}

/** Reject symlinks in the supplied source directory, including ancestor components. */
function importDirectory(string $path): string
{
    $cursor = '';
    foreach (explode('/', $path) as $component) {
        if ($component === '') continue;
        if ($component === '.' || $component === '..') throw new InvalidArgumentException('离线目录不接受相对路径片段');
        $cursor .= '/' . $component;
        if (is_link($cursor)) throw new InvalidArgumentException('离线目录不能经过符号链接');
    }
    $directory = realpath($path);
    if ($directory === false || !is_dir($directory) || !is_readable($directory)) throw new InvalidArgumentException('离线目录不存在或不可读取');
    return $directory;
}

function importFiles(string $directory, bool $recursive): Generator
{
    $pending = [$directory];
    while ($pending !== []) {
        $current = array_pop($pending);
        $iterator = new DirectoryIterator($current);
        foreach ($iterator as $entry) {
            if ($entry->isDot()) continue;
            $path = $entry->getPathname();
            if ($entry->isLink()) { yield ['path' => $path, 'unsafe' => true]; continue; }
            if ($entry->isDir()) { if ($recursive) $pending[] = $path; continue; }
            if (!$entry->isFile()) { yield ['path' => $path, 'unsafe' => true]; continue; }
            yield ['path' => $path, 'unsafe' => false];
        }
    }
}

/** Read a bounded immutable snapshot from a regular file, without following a replaced symlink. */
function importRead(string $path, int $maximum): string
{
    importDirectory(dirname($path));
    $before = lstat($path);
    if ($before === false || ($before['mode'] & 0170000) !== 0100000 || $before['size'] < 1 || $before['size'] > $maximum) throw new InvalidArgumentException('文件为空、超限或类型无效');
    $handle = fopen($path, 'rb');
    if ($handle === false) throw new InvalidArgumentException('文件不可读取');
    try {
        $actual = fstat($handle);
        if ($actual === false || ($actual['mode'] & 0170000) !== 0100000 || $actual['dev'] !== $before['dev'] || $actual['ino'] !== $before['ino']) throw new InvalidArgumentException('文件在检查期间发生变化');
        $bytes = stream_get_contents($handle, $maximum + 1);
        if ($bytes === false || $bytes === '' || strlen($bytes) > $maximum || strlen($bytes) !== (int) $actual['size']) throw new InvalidArgumentException('文件读取不完整或超过大小限制');
        return $bytes;
    } finally { fclose($handle); }
}

$exit = 0; $lock = null; $app = null;
try {
    $options = importArguments($argv);
    if (isset($options['help'])) { echo importUsage() . "\n"; exit; }
    $directory = importDirectory($options['directory']);
    $app = new App();
    $app->requireFeature('accounts'); $app->requireFeature('uploads');
    $query = $app->db->prepare('SELECT * FROM users WHERE username=?'); $query->execute([$options['user']]); $user = $query->fetch();
    if (!$user || ($user['status'] ?? 'active') !== 'active') throw new InvalidArgumentException('目标用户不存在或已停用');
    $app->user = $user; $app->apiAuthenticated = true;
    $uploads = new UploadService($app);
    $album = $uploads->albumId($options['album'] ?? null);
    $execute = isset($options['execute']);
    if ($execute) {
        $lockPath = $app->config['var_dir'] . '/import-images.lock';
        if (is_link($lockPath)) throw new RuntimeException('Unsafe import lock');
        $lock = fopen($lockPath, 'c');
        if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) throw new InvalidArgumentException('已有图片导入正在运行，请稍后重试');
        chmod($lockPath, 0600);
    }
    $report = [
        'mode' => $execute ? 'execute' : 'dry-run', 'user' => $user['username'], 'album_id' => $album,
        'visibility' => $options['visibility'], 'recursive' => isset($options['recursive']), 'limit' => $options['limit'],
        'summary' => ['scanned' => 0, 'ready' => 0, 'imported' => 0, 'duplicates' => 0, 'skipped' => 0, 'failed' => 0, 'limit_reached' => false], 'items' => [],
    ];
    $duplicate = $app->db->prepare('SELECT id FROM images WHERE user_id=? AND sha256=? ORDER BY created_at,id LIMIT 1');
    $seen = [];
    foreach (importFiles($directory, isset($options['recursive'])) as $entry) {
        if ($report['summary']['scanned'] >= $options['limit']) { $report['summary']['limit_reached'] = true; break; }
        ++$report['summary']['scanned'];
        $path = $entry['path']; $filename = basename($path);
        if (!mb_check_encoding($filename, 'UTF-8')) $filename = '[invalid filename]';
        $filename = preg_replace('/\p{Cc}/u', '', $filename) ?? '[invalid filename]';
        $item = ['filename' => $filename]; $temporary = null;
        if ($entry['unsafe'] || !in_array(strtolower(pathinfo($path, PATHINFO_EXTENSION)), ['jpg','jpeg','png','gif','webp'], true)) {
            $item += ['status' => 'skipped', 'reason' => $entry['unsafe'] ? 'unsafe_file' : 'unsupported_extension'];
            ++$report['summary']['skipped']; $report['items'][] = $item; continue;
        }
        try {
            $bytes = importRead($path, $app->config['max_upload_bytes']);
            $mime = (new finfo(FILEINFO_MIME_TYPE))->buffer($bytes); $info = @getimagesizefromstring($bytes);
            if (!in_array($mime, ['image/jpeg','image/png','image/gif','image/webp'], true) || $info === false || ($info['mime'] ?? null) !== $mime
                || $info[0] < 1 || $info[1] < 1 || $info[0] > intdiv($app->config['max_pixels'], $info[1])) throw new InvalidArgumentException('图片内容、尺寸或像素数量无效');
            $checksum = hash('sha256', $bytes);
            $duplicate->execute([$user['id'], $checksum]); $existing = $duplicate->fetchColumn();
            if ($existing !== false || isset($seen[$checksum])) {
                $item += ['status' => 'duplicate', 'id' => $existing !== false ? $existing : ($seen[$checksum] ?: null)];
                ++$report['summary']['duplicates'];
            } elseif (!$execute) {
                $item += ['status' => 'ready', 'mime' => $mime, 'width' => $info[0], 'height' => $info[1], 'size' => strlen($bytes), 'sha256' => $checksum];
                ++$report['summary']['ready']; $seen[$checksum] = '';
            } else {
                $incoming = $app->config['var_dir'] . '/incoming';
                if (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming)) throw new RuntimeException('Unable to create incoming directory');
                if (is_link($incoming)) throw new RuntimeException('Unsafe incoming directory');
                $temporary = tempnam($incoming, 'import-');
                if ($temporary === false || file_put_contents($temporary, $bytes) !== strlen($bytes)) throw new RuntimeException('Unable to stage import');
                chmod($temporary, 0600); unset($bytes);
                $result = $uploads->uploadManagedFile($temporary, ['album_id' => $album, 'visibility' => $options['visibility']], $filename);
                $image = $result['items'][0]; $seen[$checksum] = $image['id'];
                $item += ['status' => 'imported', 'id' => $image['id']]; ++$report['summary']['imported'];
            }
        } catch (Throwable $error) {
            $item += ['status' => 'failed', 'reason' => $error instanceof InvalidArgumentException ? 'invalid_image' : 'upload_failed'];
            if ($error instanceof HttpError) $item['status_code'] = $error->status;
            ++$report['summary']['failed']; $exit = 1;
        } finally {
            if (is_string($temporary) && is_file($temporary)) unlink($temporary);
        }
        unset($bytes); $report['items'][] = $item;
    }
    echo json_encode($report, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
} catch (Throwable $error) {
    $message = $error instanceof InvalidArgumentException ? $error->getMessage()
        : ($error instanceof HttpError ? '操作不可用，请核对用户、相册和功能开关' : '导入程序无法完成，请检查服务器配置');
    echo json_encode(['error' => $message], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n";
    $exit = 2;
} finally {
    if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); }
    if ($app !== null && session_status() === PHP_SESSION_ACTIVE) session_destroy();
}
exit($exit);
