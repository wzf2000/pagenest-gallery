<?php
declare(strict_types=1);

/** Internal closure fixtures only. This script never requests an external URL. */
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\HttpError;
use Gallery\RemoteImageFetcher;
use Gallery\UploadService;

$root = sys_get_temp_dir() . '/gallery-remote-test-' . bin2hex(random_bytes(8));
mkdir($root, 0700);
putenv('APP_VAR_DIR=' . $root . '/var');
putenv('APP_BASE_URL=http://127.0.0.1:18762');
putenv('APP_SITE_PRIVATE=0');
putenv('APP_STORAGE_DRIVER=local');
putenv('APP_STORAGE_PROFILE=local');
putenv('APP_STORAGE_PROFILES={}');
putenv('APP_FEATURES={}');
$checks = 0;
$groups = [];
function check(bool $condition, string $message): void {
    global $checks;
    if (!$condition) throw new RuntimeException($message);
    ++$checks;
}
function rejected(callable $operation, int $status, string $message): void {
    try { $operation(); } catch (HttpError $error) {
        check($error->status === $status, $message . ': unexpected status');
        check(!str_contains($error->getMessage(), 'example.test') && !str_contains($error->getMessage(), '169.254'), $message . ': sanitized error');
        return;
    }
    throw new RuntimeException($message . ': request was allowed');
}
function clean(string $path): void {
    if (!is_dir($path)) return;
    foreach (new FilesystemIterator($path) as $entry) {
        if ($entry->isDir() && !$entry->isLink()) clean($entry->getPathname()); else unlink($entry->getPathname());
    }
    rmdir($path);
}
try {
    $app = new App();
    $incoming = $root . '/var/incoming';
    $image = imagecreatetruecolor(8, 6);
    imagefill($image, 0, 0, imagecolorallocate($image, 70, 140, 160));
    ob_start(); imagepng($image); $png = ob_get_clean(); imagedestroy($image);
    foreach (['127.0.0.1', '10.1.2.3', '100.100.100.200', '169.254.169.254', '192.168.1.1', '192.0.2.1', '224.0.0.1', '0.0.0.0',
        '::1', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::1'] as $address) {
        check(!RemoteImageFetcher::publicAddress($address), 'special-use address blocked');
    }
    check(RemoteImageFetcher::publicAddress('93.184.216.34') && RemoteImageFetcher::publicAddress('2606:4700:4700::1111'), 'ordinary public IPv4 and IPv6 accepted');
    foreach (['file:///etc/passwd', 'gopher://public.example.test/', 'http://127.1/a.png', 'http://2130706433/a.png', 'http://0x7f000001/a.png',
        'http://0177.0.0.1/a.png', 'https://public.example.test:8443/a.png', 'https://u:p@public.example.test/a.png',
        'https://public.example.test/a.png#fragment', 'https://public.example.test/%0d%0aHost:localhost', 'http://[::ffff:127.0.0.1]/a.png'] as $url) {
        rejected(static fn () => RemoteImageFetcher::target($url), 422, 'unsafe URL rejected');
    }
    $groups[] = 'URL and address validation rejects internal, encoded/obfuscated and special-use destinations';

    $calls = [];
    $dns = static function (string $host, float $remaining): array {
        check($remaining > 0 && $remaining <= 15, 'DNS included in one deadline');
        check(str_ends_with($host, '.example.test'), 'fixture resolver only sees fixture domain');
        return ['93.184.216.34', '2606:4700:4700::1111'];
    };
    $transport = static function (array $target, Closure $write, float $remaining, int $maximum) use ($png, &$calls): array {
        check($remaining > 0 && $remaining <= 15 && $maximum <= 10_485_760, 'transfer has finite time and byte budgets');
        $calls[] = $target;
        $write(substr($png, 0, 16)); $write(substr($png, 16));
        return ['status' => 200, 'headers' => ['content-type' => 'text/plain'], 'primary_ip' => $target['address']];
    };
    $fetcher = new RemoteImageFetcher($incoming, 10_485_760, $dns, $transport);
    $asset = $fetcher->fetch('https://public.example.test/picture.png');
    check(file_get_contents($asset['path']) === $png && $asset['filename'] === 'picture.png', 'streamed bytes saved in managed incoming path');
    $result = (new UploadService($app))->uploadManagedFile($asset['path'], ['visibility' => 'unlisted', 'tags' => ['Remote upload']], $asset['filename']);
    $row = $result['items'][0];
    check($row['mime'] === 'image/png' && $row['storage_profile'] === 'local' && $row['visibility'] === 'unlisted', 'download passes through the real decoder/storage pipeline');
    check(!file_exists($asset['path']) && $app->imageView($row)['tags'][0]['name'] === 'Remote upload', 'managed staging reclaimed and metadata preserved');
    $groups[] = 'a bounded public-address fixture reaches the normal image validation, storage, privacy and metadata pipeline';

    $redirectCalls = 0;
    $redirectTransport = static function (array $target, Closure $write) use ($png, &$redirectCalls): array {
        ++$redirectCalls;
        if ($redirectCalls === 1) {
            $write('discarded redirect body');
            return ['status' => 302, 'headers' => ['location' => '//next.example.test/final.png'], 'primary_ip' => $target['address']];
        }
        check($target['url'] === 'https://next.example.test/final.png', 'relative-authority redirect resolved and validated');
        $write($png);
        return ['status' => 200, 'headers' => [], 'primary_ip' => $target['address']];
    };
    $asset = (new RemoteImageFetcher($incoming, 10_485_760, $dns, $redirectTransport))->fetch('https://public.example.test/a.png');
    check(file_get_contents($asset['path']) === $png && $redirectCalls === 2, 'redirect body never contaminates final image');
    unlink($asset['path']);
    $privateRedirect = static function (array $target, Closure $write): array {
        $write('redirect body');
        return ['status' => 302, 'headers' => ['location' => 'http://169.254.169.254/latest/meta-data'], 'primary_ip' => $target['address']];
    };
    rejected(static fn () => (new RemoteImageFetcher($incoming, 10_485_760, $dns, $privateRedirect))->fetch('https://public.example.test/a.png'), 422, 'redirect to metadata endpoint blocked');
    $transportCalls = 0;
    $neverTransport = static function () use (&$transportCalls): array { ++$transportCalls; throw new RuntimeException('unsafe transport executed'); };
    rejected(static fn () => (new RemoteImageFetcher($incoming, 10_485_760,
        static fn () => ['93.184.216.34', '127.0.0.1'], $neverTransport))->fetch('https://mixed.example.test/a.png'), 422, 'mixed DNS results rejected before any connection');
    check($transportCalls === 0 && glob($incoming . '/remote-*') === [], 'blocked DNS/redirect temporary data cleaned');
    $groups[] = 'every redirect and every DNS answer is checked; mixed public/private DNS cannot reach transport';

    $wrongPeer = static function (array $target, Closure $write) use ($png): array {
        $write($png); return ['status' => 200, 'headers' => [], 'primary_ip' => '127.0.0.1'];
    };
    rejected(static fn () => (new RemoteImageFetcher($incoming, 10_485_760, $dns, $wrongPeer))->fetch('https://public.example.test/a.png'), 502, 'connected peer must match pinned IP');
    $oversize = static function (array $target, Closure $write): array { $write(str_repeat('x', 33)); return []; };
    rejected(static fn () => (new RemoteImageFetcher($incoming, 32, $dns, $oversize))->fetch('https://public.example.test/a.png'), 413, 'stream stops at byte limit');
    $loopCalls = 0;
    $loop = static function (array $target) use (&$loopCalls): array {
        ++$loopCalls; return ['status' => 302, 'headers' => ['location' => '/again'], 'primary_ip' => $target['address']];
    };
    rejected(static fn () => (new RemoteImageFetcher($incoming, 10_485_760, $dns, $loop))->fetch('https://public.example.test/a.png'), 422, 'redirect loop stops');
    check($loopCalls === 4 && glob($incoming . '/remote-*') === [], 'three redirect limit and failed fetch cleanup');
    $html = static function (array $target, Closure $write): array {
        $write('<html>not a picture</html>'); return ['status' => 200, 'headers' => ['content-type' => 'image/png'], 'primary_ip' => $target['address']];
    };
    $asset = (new RemoteImageFetcher($incoming, 10_485_760, $dns, $html))->fetch('https://public.example.test/a.png');
    try { rejected(static fn () => (new UploadService($app))->uploadManagedFile($asset['path'], [], $asset['filename']), 415, 'remote MIME claims cannot bypass decoder'); }
    finally { if (is_file($asset['path'])) unlink($asset['path']); }
    check((int) $app->db->query('SELECT COUNT(*) FROM images')->fetchColumn() === 1 && glob($incoming . '/remote-*') === [], 'failed image validation creates no row or incoming orphan');
    $groups[] = 'peer mismatch, oversize streams, redirect loops and fake images fail with temporary-file cleanup';
    echo json_encode(['ok' => true, 'checks' => $checks, 'groups' => $groups, 'network' => 'none; internal resolver/transport closures only'], JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT), "\n";
} finally {
    session_write_close();
    clean($root);
}
