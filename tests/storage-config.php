<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
use Gallery\Config;
use Gallery\StorageCredentials;

$directory = sys_get_temp_dir() . '/gallery-storage-config-' . bin2hex(random_bytes(8));
mkdir($directory, 0700);
$file = $directory . '/storage.json';
$profile = ['endpoint'=>'https://oss-cn-test.aliyuncs.com','region'=>'cn-test','bucket'=>'fixture-bucket',
    'access_key_id'=>'fixture-key','access_key_secret'=>'fixture-secret','prefix'=>'test-assets'];
$names = ['APP_STORAGE_AUTH_FILE','APP_STORAGE_DRIVER','APP_STORAGE_PROFILE','APP_STORAGE_PROFILES','APP_STORAGE_BUCKET','APP_VAR_DIR'];
$saved = [];
foreach ($names as $name) { $saved[$name] = getenv($name); putenv($name); }
$checks = [];
function check(bool $ok, string $label): void { global $checks; if (!$ok) throw new LogicException($label); $checks[] = $label; }
try {
    file_put_contents($file, json_encode($profile)); chmod($file,0600);
    putenv('APP_STORAGE_AUTH_FILE='.$file); putenv('APP_VAR_DIR='.$directory.'/var');
    $config = Config::load();
    check($config['storage']['active']==='oss' && $config['storage']['profiles']['oss']['bucket']==='fixture-bucket', 'protected file selects OSS without copying secrets into source');
    putenv('APP_STORAGE_BUCKET=override-bucket');
    check(Config::load()['storage']['profiles']['oss']['bucket']==='override-bucket', 'explicit environment overrides the protected profile');
    chmod($file,0644); clearstatcache();
    try { StorageCredentials::load(); throw new LogicException('Public file accepted'); } catch (RuntimeException) { $checks[]='world-readable credential file refused'; }
    chmod($file,0600); symlink($file,$directory.'/link.json'); putenv('APP_STORAGE_AUTH_FILE='.$directory.'/link.json'); clearstatcache();
    try { StorageCredentials::load(); throw new LogicException('Symlink accepted'); } catch (RuntimeException) { $checks[]='symlink credential file refused'; }
    putenv('APP_STORAGE_AUTH_FILE='.$file); file_put_contents($file,json_encode($profile+['public_acl'=>true]));
    try { StorageCredentials::load(); throw new LogicException('Unknown setting accepted'); } catch (RuntimeException) { $checks[]='unknown credential configuration refused'; }
    $out = dirname(__DIR__,2).'/evidence/validation/phase5/storage/storage-config-report.json';
    if (!is_dir(dirname($out))) mkdir(dirname($out), 0700, true);
    file_put_contents($out,json_encode(['ok'=>true,'checks'=>$checks,'synthetic_data_only'=>true], JSON_PRETTY_PRINT)."\n");
    echo 'PASS: '.count($checks)." protected storage configuration checks\n";
} finally {
    foreach ($saved as $name=>$value) putenv($value===false?$name:$name.'='.$value);
    @unlink($directory.'/link.json'); @unlink($file);
    foreach (glob($directory.'/var/*') ?: [] as $path) unlink($path);
    @rmdir($directory.'/var'); rmdir($directory);
}
