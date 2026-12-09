<?php
declare(strict_types=1);
require dirname(__DIR__).'/src/bootstrap.php';
use Gallery\Storage\ObjectClient;
use Gallery\Storage\StorageManager;
$checks=0;$groups=[];
function expect(bool $ok):void {global $checks;++$checks;if(!$ok)throw new RuntimeException('Synthetic preview-width assertion failed.');}
function rejected(callable $fn):void {try{$fn();}catch(InvalidArgumentException|TypeError){expect(true);return;}throw new RuntimeException('Invalid synthetic preview width accepted.');}
function parameters(string$url):array{parse_str((string)parse_url($url,PHP_URL_QUERY),$q);return$q;}
function receiverValid(string$url,string$method):bool{
 $parts=parse_url($url);$q=parameters($url);$provided=$q['x-oss-signature'];unset($q['x-oss-signature']);ksort($q,SORT_STRING);
 $canonical=$method."\n/preview-fixture".$parts['path']."\n".http_build_query($q,'','&',PHP_QUERY_RFC3986)."\nhost:".$parts['host']."\n\nhost\nUNSIGNED-PAYLOAD";
 $scope='20261112/cn-beijing/oss/aliyun_v4_request';$toSign="OSS4-HMAC-SHA256\n20261112T010203Z\n".$scope."\n".hash('sha256',$canonical);
 $secret=hash_hmac('sha256','20261112','aliyun_v4synthetic-preview-secret',true);
 foreach(['cn-beijing','oss','aliyun_v4_request']as$step)$secret=hash_hmac('sha256',$step,$secret,true);
 return hash_equals($provided,hash_hmac('sha256',$toSign,$secret));
}
$profile=['driver'=>'oss','endpoint'=>'https://oss-cn-beijing.aliyuncs.com','region'=>'cn-beijing','bucket'=>'preview-fixture','prefix'=>'gallery',
 'access_key_id'=>'SYNTHETIC','access_key_secret'=>'synthetic-preview-secret'];
$pin=StorageManager::fingerprint($profile);$copy=$profile;$stamp='20261112T010203Z';$end=(new DateTimeImmutable($stamp))->getTimestamp()+60;
$signature=[];
foreach([320,480,768,1024]as$width){
 $get=ObjectClient::presignedUrl($profile,'GET','test-medium.png',60,$stamp,'https://pic.example.test','inline',null,$end,$width);
 $head=ObjectClient::presignedUrl($profile,'HEAD','test-medium.png',60,$stamp,'https://pic.example.test','inline',null,$end,$width);
 $q=parameters($get);expect($q['x-oss-process']==='image/resize,w_'.$width.',limit_1/format,webp/quality,Q_85');
 expect(receiverValid($get,'GET')&&receiverValid($head,'HEAD'));expect(!receiverValid($get,'HEAD')&&!receiverValid($head,'GET'));
 expect($q['response-cache-control']==='private, must-revalidate'&&strtotime($q['response-expires'])===$end);
 expect($get===ObjectClient::presignedUrl($profile,'GET','test-medium.png',60,$stamp,'https://pic.example.test','inline',null,$end,$width));
 $other=$width===320?480:320;$tampered=str_replace('w_'.$width.'%2Climit_1','w_'.$other.'%2Climit_1',$get);
 expect($tampered!==$get&&!receiverValid($tampered,'GET'));
 foreach(['format%2Cwebp'=>'format%2Cpng','quality%2CQ_85'=>'quality%2CQ_100']as$before=>$after){
  $tampered=str_replace($before,$after,$get);expect($tampered!==$get&&!receiverValid($tampered,'GET'));
 }
 $signature[]=$q['x-oss-signature'];
}
expect(count(array_unique($signature))===4);$groups[]='Four fixed no-upscale WebP previews are stable and bind width, format, quality, request method and absolute expiration';
foreach([0,1,160,319,321,2048,16384,-1,'320','image/resize,w_320/rotate,90',[],true]as$bad)
 rejected(fn()=>ObjectClient::presignedUrl($profile,'GET','test-medium.png',60,$stamp,null,null,null,null,$bad));
expect($profile===$copy&&StorageManager::fingerprint($profile)===$pin);
$plain=ObjectClient::presignedUrl($profile,'GET','test-medium.png',60,$stamp);expect(!isset(parameters($plain)['x-oss-process']));
$groups[]='Arbitrary sizes/processors and loose types are refused while original signing and storage identity remain unchanged';
// This branch returns to the existing panorama proxy before any object IO.
$app=(new ReflectionClass(Gallery\App::class))->newInstanceWithoutConstructor();
$app->features=[];$app->config=['media_delivery'=>'oss-redirect'];$app->user=null;
$_GET=['preview_width'=>'320'];
$row=['user_id'=>null,'album_id'=>null,'visibility'=>'public','moderation_status'=>'approved','expires_at'=>null,'is_panorama'=>1,
 'medium_path'=>'2026/11/12/aaaaaaaaaaaaaaaaaaaa.md.png','original_path'=>'2026/11/12/aaaaaaaaaaaaaaaaaaaa.png','thumb_path'=>'2026/11/12/aaaaaaaaaaaaaaaaaaaa.th.png','mime'=>'image/png'];
expect((new Gallery\MediaDelivery($app))->media($row,'medium','GET')===false);
$groups[]='Panorama preview stays on its original checked proxy branch without signing or contacting storage';
$report=['format'=>'ux12-preview-signing-v1','ok'=>true,'groups'=>count($groups),'checks'=>$checks,'scope'=>$groups,
 'synthetic_only'=>true,'real_provider_requests'=>0,'production_changed'=>false,'signed_urls_or_credentials_logged'=>false];
$out='/tmp/evidence/validation/ux12';if(!is_dir($out))mkdir($out,0700,true);file_put_contents($out.'/preview-width-signing.json',json_encode($report,JSON_PRETTY_PRINT|JSON_THROW_ON_ERROR)."\n");
echo json_encode($report,JSON_THROW_ON_ERROR)."\n";
