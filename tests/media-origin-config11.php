<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
foreach (getenv() as $name => $_) if (str_starts_with($name, 'APP_')) putenv($name);
umask(0077);
$root = sys_get_temp_dir() . '/gallery-origin-config11-' . bin2hex(random_bytes(8));
mkdir($root, 0700);
function removeOriginFixture(string $path): void {
    foreach (new DirectoryIterator($path) as $file) {
        if ($file->isDot()) continue;
        if ($file->isDir() && !$file->isLink()) removeOriginFixture($file->getPathname());
        else unlink($file->getPathname());
    }
    rmdir($path);
}
try {
    $cases = json_decode((string) file_get_contents('php://stdin'), true, 16, JSON_THROW_ON_ERROR);
    if (!is_array($cases) || !array_is_list($cases)) throw new RuntimeException();
    $result = [];
    foreach ($cases as $index => $case) {
        foreach (getenv() as $name => $_) if (str_starts_with($name, 'APP_')) putenv($name);
        $var = $root . '/runtime-' . $index;
        putenv('APP_VAR_DIR=' . $var);
        if ($case['raw'] !== null) putenv('APP_MEDIA_ORIGINS=' . $case['raw']);
        foreach ($case['extra'] ?? [] as $name => $value) putenv($name . '=' . $value);
        try {
            $config = Gallery\Config::load();
            $result[] = ['valid'=>true, 'origins'=>(object)$config['media_origins'],
                'ttl'=>$config['media_url_ttl'], 'max_upload_bytes'=>$config['max_upload_bytes'],
                'max_pixels'=>$config['max_pixels'], 'guest_uploads'=>$config['features']['guest_uploads']];
        } catch (Throwable $error) {
            $result[] = ['valid'=>false, 'runtime_initialized'=>file_exists($var),
                'error_safe'=>!is_string($case['raw']) || !str_contains($error->getMessage(), $case['raw'])];
        }
    }
    echo json_encode($result, JSON_THROW_ON_ERROR);
} finally {
    removeOriginFixture($root);
}
