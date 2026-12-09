<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
use Gallery\GitHubCredentials;
$names=['APP_GITHUB_AUTH_FILE','APP_GITHUB_CLIENT_ID','APP_GITHUB_CLIENT_SECRET'];$saved=[];$checks=0;
foreach($names as$name){$saved[$name]=getenv($name);putenv($name);}
$directory=sys_get_temp_dir().'/gallery-credential-loader-'.bin2hex(random_bytes(8));mkdir($directory,0700);
$file=$directory.'/auth.json';$credentials=['client_id'=>'fixture_client_123','client_secret'=>'fixture_private_secret_123'];
function expectFailure(string $path):void{try{Gallery\GitHubCredentials::load();throw new LogicException('Unsafe file accepted');}catch(RuntimeException $e){if(str_contains($e->getMessage(),$path))throw new LogicException('Credential path leaked');}}
try{
 file_put_contents($file,json_encode($credentials));chmod($file,0600);putenv('APP_GITHUB_AUTH_FILE='.$file);
 if(GitHubCredentials::load()!==$credentials)throw new LogicException('Protected config not loaded');++$checks;
 chmod($file,0644);clearstatcache();expectFailure($file);++$checks;
 chmod($file,0600);clearstatcache();symlink($file,$directory.'/link.json');putenv('APP_GITHUB_AUTH_FILE='.$directory.'/link.json');expectFailure($directory);++$checks;
 putenv('APP_GITHUB_AUTH_FILE='.$file);putenv('APP_GITHUB_CLIENT_ID=override_client_456');$loaded=GitHubCredentials::load();if($loaded['client_id']!=='override_client_456'||$loaded['client_secret']!==$credentials['client_secret'])throw new LogicException('Partial override failed');++$checks;
 putenv('APP_GITHUB_CLIENT_SECRET=override_secret_456');chmod($file,0644);clearstatcache();$loaded=GitHubCredentials::load();if($loaded['client_id']!=='override_client_456'||$loaded['client_secret']!=='override_secret_456')throw new LogicException('Environment precedence failed');++$checks;
 putenv('APP_GITHUB_CLIENT_ID');putenv('APP_GITHUB_CLIENT_SECRET');chmod($file,0600);file_put_contents($file,'{"client_id":[] }');clearstatcache();expectFailure($file);++$checks;
 echo json_encode(['ok'=>true,'checks'=>$checks,'scope'=>'Synthetic private-file loader, mode/symlink/schema rejection, environment precedence; no credential values printed'])."\n";
}finally{
 unlink($directory.'/link.json');unlink($file);rmdir($directory);
 foreach($saved as$name=>$value)putenv($value===false?$name:$name.'='.$value);
}
