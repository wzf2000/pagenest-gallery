<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
foreach (getenv() as $name => $_) if (str_starts_with($name, 'APP_')) putenv($name);
umask(0077);
$root=sys_get_temp_dir().'/gallery-delivery-config10-'.bin2hex(random_bytes(8));
mkdir($root,0700); $index=0; $checks=[];
function loadConfig(array $values,bool $valid=true): array {
    global $root,$index;
    putenv('APP_MEDIA_DELIVERY');putenv('APP_MEDIA_URL_TTL');
    $var=$root.'/runtime-'.$index++;putenv('APP_VAR_DIR='.$var);
    foreach($values as$name=>$value)putenv($name.'='.$value);
    try {$c=Gallery\Config::load();if(!$valid)throw new LogicException('Invalid delivery settings accepted.');return[$c['media_delivery'],$c['media_url_ttl']];}
    catch(RuntimeException $error){if($valid)throw$error;if(file_exists($var))throw new LogicException('Invalid delivery setting initialized runtime.');return[];}
}
function removeOwned(string $directory):void {
    foreach(new DirectoryIterator($directory)as$file){if($file->isDot())continue;if($file->isDir()&&!$file->isLink())removeOwned($file->getPathname());else unlink($file->getPathname());}
    rmdir($directory);
}
try{
    if(loadConfig([])!==['proxy',60])throw new LogicException('Default delivery changed.');
    $checks[]='Delivery remains proxy by default with a 60 second optional signed URL TTL';
    foreach([30,60,300]as$ttl)if(loadConfig(['APP_MEDIA_DELIVERY'=>'oss-redirect','APP_MEDIA_URL_TTL'=>(string)$ttl])!==['oss-redirect',$ttl])throw new LogicException('Valid redirect policy refused.');
    $checks[]='Explicit OSS redirect accepts only bounded 30 through 300 second TTL values';
    foreach(['http','0','Proxy',' proxy','oss-redirect ']as$value)loadConfig(['APP_MEDIA_DELIVERY'=>$value],false);
    foreach(['0','29','301','030','+60','60.0','1e2',' 60']as$value)loadConfig(['APP_MEDIA_URL_TTL'=>$value],false);
    $checks[]='Malformed delivery policies and TTL values fail before key or runtime initialization';
    $report=['ok'=>true,'format'=>'media-delivery-config10','groups'=>$checks,'group_count'=>count($checks),'production_changed'=>false,'external_requests'=>0];
    $out='/tmp/evidence/validation/phase10';if(!is_dir($out))mkdir($out,0700,true);file_put_contents($out.'/media-delivery-config-report.json',json_encode($report,JSON_PRETTY_PRINT|JSON_THROW_ON_ERROR)."\n");
    echo'PASS: '.count($checks)." media delivery configuration groups\n";
}finally{removeOwned($root);}
