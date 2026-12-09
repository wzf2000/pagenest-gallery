<?php
declare(strict_types=1);

require dirname(__DIR__).'/src/bootstrap.php';

use Gallery\Storage\ObjectClient;
use Gallery\Storage\StorageManager;

// Pure synthetic profile: never reads configured credentials, data or network.
$profile=['driver'=>'oss','endpoint'=>'https://oss-cn-beijing.aliyuncs.com','region'=>'cn-beijing',
    'bucket'=>'example-bucket','prefix'=>'gallery','access_key_id'=>'SYNTHETICACCESSID',
    'access_key_secret'=>'synthetic-signing-secret','session_token'=>'','path_style'=>false];
$key='2026/a b+中.png'; $stamp='20261111T010203Z'; $origin='https://pic.example.test';
$checks=0; $groups=[];
function check(bool $condition): void {
    global $checks;
    $checks++;
    if (!$condition) throw new RuntimeException('Synthetic CNAME signing check failed.');
}
function rejected(callable $operation): void {
    try {$operation();} catch (InvalidArgumentException) {check(true);return;}
    throw new RuntimeException('Invalid synthetic signing option accepted.');
}
function query(string $url): array {
    parse_str((string)parse_url($url,PHP_URL_QUERY),$query);
    return $query;
}
function signature(string $url): string {return query($url)['x-oss-signature'];}
function referenceValid(string $url,string $method): bool {
    // Independent receiver reconstruction: query is read from its final URL,
    // method and host come from the actual request, not presigner arguments.
    $parts=parse_url($url);$query=query($url);$given=$query['x-oss-signature'];unset($query['x-oss-signature']);
    ksort($query,SORT_STRING);
    $canonical=$method."\n/example-bucket".$parts['path']."\n".http_build_query($query,'','&',PHP_QUERY_RFC3986)
        ."\nhost:".$parts['host']."\n\nhost\nUNSIGNED-PAYLOAD";
    $scope='20261111/cn-beijing/oss/aliyun_v4_request';
    $toSign="OSS4-HMAC-SHA256\n20261111T010203Z\n".$scope."\n".hash('sha256',$canonical);
    $secret=hash_hmac('sha256','20261111','aliyun_v4synthetic-signing-secret',true);
    foreach(['cn-beijing','oss','aliyun_v4_request']as$part)$secret=hash_hmac('sha256',$part,$secret,true);
    return hash_equals($given,hash_hmac('sha256',$toSign,$secret));
}

$before=$profile;$fingerprint=StorageManager::fingerprint($profile);
$get=ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,'inline');
$head=ObjectClient::presignedUrl($profile,'HEAD',$key,60,$stamp,$origin,'inline');
$download=ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,'attachment');
$legacy=ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp);
// Four independently calculated Python stdlib reference vectors.
check(signature($get)==='29959bbce220d7707b791a9df6450efb7c8d94f968f4fbe9704d36444af49097');
check(signature($head)==='25dbba96958ec6a8e9a6385c335ac6506831c55450c18762bda402f7fc382bd0');
check(signature($download)==='131bfb052cd29961272fb87090d07f2ac21d9651d2798f601f2be4f2040986be');
check(signature($legacy)==='fdc081380820a36ecb1cf8a12cdf156ae42f94a33e5b934641bce704dfe08a8f');
check(parse_url($get,PHP_URL_PATH)==='/gallery/2026/a%20b%2B%E4%B8%AD.png');
check(parse_url($get,PHP_URL_HOST)==='pic.example.test');
check(ObjectClient::browserOrigin($profile)==='https://example-bucket.oss-cn-beijing.aliyuncs.com');
check(!isset(query($legacy)['response-content-disposition']));
check($profile===$before&&StorageManager::fingerprint($profile)===$fingerprint);
$groups[]='Custom DNS host and bucket resource agree with four independent OSS V4 vectors; legacy signing and storage identity stay unchanged';

check(referenceValid($get,'GET')&&referenceValid($head,'HEAD')&&referenceValid($download,'GET'));
check(!referenceValid($get,'HEAD')&&!referenceValid($head,'GET'));
check(!referenceValid(str_replace('response-content-disposition=inline','response-content-disposition=attachment',$get),'GET'));
check(!referenceValid(str_replace('https://pic.example.test','https://other.example.test',$get),'GET'));
check(query($get)['response-cache-control']==='private, no-store');
check(query($get)['x-oss-additional-headers']==='host');
$groups[]='Receiver reconstruction rejects changed request method, domain and inline versus attachment policy';

$named=ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,'attachment','camera_photo-1.png');
check(query($named)['response-content-disposition']==='attachment; filename="camera_photo-1.png"');
check(referenceValid($named,'GET'));
check(!referenceValid(str_replace('camera_photo-1.png','different.png',$named),'GET'));
foreach(['','.', '..','a/b.png','a\\b.png','bad"name.png',"bad\r\nname.png",'中文.png',str_repeat('a',256)]as$name)
    rejected(fn()=>ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,'attachment',$name));
foreach([null,'inline']as$disposition)
    rejected(fn()=>ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,$disposition,'image.png'));
check(query(ObjectClient::presignedUrl($profile,'HEAD',$key,60,$stamp,$origin,'attachment',str_repeat('a',255)))['response-content-disposition']
    ==='attachment; filename="'.str_repeat('a',255).'"');
$groups[]='Attachment filenames are safe bounded basenames and cryptographically bound; controls and path/header injection are refused';

check(ObjectClient::deliveryOrigin('HTTPS://PIC.Example.Test:443/')===$origin);
check(ObjectClient::browserOrigin($profile,'HTTPS://PIC.Example.Test:443/')===$origin);
check(ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,'HTTPS://PIC.Example.Test:443/','inline')===$get);
foreach(['','http://pic.example.test','https://localhost','https://a.localhost','https://127.0.0.1','https://127.1',
    'https://0x7f.0.0.1','https://127.0.0.0x1','https://[::1]','https://2130706433','https://pic.example.test:8443',
    'https://name@pic.example.test','https://name:secret@pic.example.test','https://pic.example.test/path',
    'https://pic.example.test//','https://pic.example.test?','https://pic.example.test#',
    'https://pic.example.test.','https://pic..example.test','https://bad_host.example.test','https://-bad.example.test',
    'https://bad-.example.test','https://'.str_repeat('a',64).'.example.test',"https://pic.example.test\r\nX-Test: yes",
    ' https://pic.example.test','https://pic.example.test ','https://pic.example.test\\evil']as$invalid)
    rejected(fn()=>ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$invalid,'inline'));
foreach(['','INLINE','inline; filename="name.png"',"attachment\r\nX-Test: yes"]as$disposition)
    rejected(fn()=>ObjectClient::presignedUrl($profile,'GET',$key,60,$stamp,$origin,$disposition));
$groups[]='Only normalized HTTPS DNS origins and explicit supported disposition values enter signed URLs';

$report=['format'=>'oss-cname-signer11','ok'=>true,'group_count'=>count($groups),'checks'=>$checks,'groups'=>$groups,
    'synthetic_only'=>true,'external_requests'=>0,'database_writes'=>false,'production_changed'=>false,
    'credentials_or_signed_urls_logged'=>false];
$directory='/tmp/evidence/validation/inline11';if(!is_dir($directory))mkdir($directory,0700,true);
file_put_contents($directory.'/oss-cname-signer-report.json',json_encode($report,JSON_PRETTY_PRINT|JSON_THROW_ON_ERROR)."\n");
echo 'PASS: '.count($groups).' CNAME signing groups, '.$checks." checks\n";
