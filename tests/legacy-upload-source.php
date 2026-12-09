<?php
declare(strict_types=1);

// Trusted in-process transport only. No environment/request switch can inject it.
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\HttpError;
use Gallery\LegacyUpload;
use Gallery\RemoteImageFetcher;

$root = sys_get_temp_dir() . '/gallery-legacy-source-' . bin2hex(random_bytes(8));
mkdir($root, 0700);
putenv('APP_VAR_DIR=' . $root . '/var');
putenv('APP_BASE_URL=http://127.0.0.1:18782');
putenv('APP_SITE_PRIVATE=0'); putenv('APP_STORAGE_DRIVER=local'); putenv('APP_FEATURES={}');
$checks = 0;
function check(bool $ok): void { global $checks; if (!$ok) throw new RuntimeException('Synthetic source assertion failed.'); ++$checks; }
function removeTree(string $path): void {
    if (!is_dir($path)) return;
    foreach (new FilesystemIterator($path) as $file) {
        if ($file->isDir() && !$file->isLink()) removeTree($file->getPathname()); else unlink($file->getPathname());
    }
    rmdir($path);
}
try {
    $app = new App();
    $id = str_repeat('a', 20);
    $q = $app->db->prepare('INSERT INTO users(id,username,email,password_hash,created_at) VALUES(?,?,?,?,?)');
    $q->execute([$id,'source_fixture','source@example.test','unused',$app->now()]);
    $app->user = ['id' => $id,'username' => 'source_fixture','role' => 'user','status' => 'active'];
    $gd = imagecreatetruecolor(12, 9); imagefill($gd, 0, 0, imagecolorallocate($gd, 30, 120, 170));
    ob_start(); imagepng($gd); $png = ob_get_clean(); imagedestroy($gd);
    $calls = 0;
    $resolver = static fn(string $host): array => ['93.184.216.34'];
    $transport = static function (array $target, Closure $write) use ($png, &$calls): array {
        ++$calls; $write($png);
        return ['status' => 200,'headers' => ['content-type' => 'image/png'],'primary_ip' => $target['address']];
    };
    $fetch = new RemoteImageFetcher($root . '/var/incoming', 10485760, $resolver, $transport);
    $callback = false;
    $result = (new LegacyUpload($app))->store(['source' => 'https://fixture.example.test/source.png','title' => 'Remote fixture'],
        static function (array $rows) use (&$callback, $app): void { $callback = count($rows) === 1 && $app->db->inTransaction(); }, $fetch);
    check($callback && $calls === 1 && count($result['items']) === 1);
    $row = $result['items'][0];
    check($row['user_id'] === $id && $row['title'] === 'Remote fixture' && $row['sha256'] === hash('sha256', $png));
    check(file_get_contents($root . '/var/media/' . $row['original_path']) === $png);
    check((glob($root . '/var/incoming/*') ?: []) === []);
    try {
        (new LegacyUpload($app))->store(['source' => 'https://fixture.example.test/source.png'],
            static function (): void { throw new RuntimeException('Synthetic atomic rollback.'); }, $fetch);
        throw new RuntimeException('Missing callback rollback.');
    } catch (RuntimeException $error) { check($error->getMessage() === 'Synthetic atomic rollback.'); }
    check((int) $app->db->query('SELECT COUNT(*) FROM images')->fetchColumn() === 1);
    check(count(glob($root . '/var/media/*/*/*/*') ?: []) === 3);
    check((glob($root . '/var/incoming/*') ?: []) === []);
    $bad = new RemoteImageFetcher($root . '/var/incoming', 10485760, $resolver,
        static function (array $target, Closure $write): array { $write('not an image'); return ['status' => 200,'headers' => [],'primary_ip' => $target['address']]; });
    try { (new LegacyUpload($app))->store(['source' => 'https://fixture.example.test/bad.png'], null, $bad); throw new RuntimeException('Invalid MIME accepted.'); }
    catch (HttpError $error) { check($error->status === 415); }
    check((glob($root . '/var/incoming/*') ?: []) === []);
    check((int) $app->db->query('SELECT COUNT(*) FROM images')->fetchColumn() === 1);
    echo json_encode(['ok' => true,'checks' => $checks,'network_requests' => 0,'trusted_transport_calls' => $calls]);
} finally {
    if (session_status() === PHP_SESSION_ACTIVE) session_write_close();
    removeTree($root);
}
