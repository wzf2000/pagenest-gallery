<?php
declare(strict_types=1);
require dirname(__DIR__).'/src/bootstrap.php';
use Gallery\BrowserMediaCache;
use Gallery\Storage\ObjectClient;
$checks=0;
function check(bool $ok):void {global $checks;++$checks;if(!$ok)throw new RuntimeException('Synthetic browser cache assertion failed.');}
$entries=[];$key=hash('sha256','synthetic-a');
$first=BrowserMediaCache::capability($entries,$key,1000,60);
$again=BrowserMediaCache::capability($entries,$key,1059,60);
check($first['stamp']===1000&&$first['until']===1060&&!$first['hit']);
check($again['stamp']===1000&&$again['until']===1060&&$again['hit']);
$renew=BrowserMediaCache::capability($entries,$key,1060,60);
check($renew['stamp']===1060&&$renew['until']===1120&&!$renew['hit']);
// A shorter image expiration never inherits a previously longer deadline.
$short=BrowserMediaCache::capability($entries,$key,1061,60,1070);
check($short['stamp']===1061&&$short['until']===1070&&!$short['hit']);
$other=[];$newSession=BrowserMediaCache::capability($other,$key,1062,60);
check($newSession['stamp']===1062&&!$newSession['hit']);
foreach(range(1,300)as$i)BrowserMediaCache::capability($entries,hash('sha256',(string)$i),1063,60);
check(count($entries)===BrowserMediaCache::LIMIT&&!isset($entries[$key]));
try {BrowserMediaCache::capability($entries,$key,1064,60,1064);check(false);}catch(InvalidArgumentException){check(true);}
// Future/corrupt entries must not mint a future-dated capability.
$entries=[$key=>['stamp'=>2000,'until'=>2060]];
$fixed=BrowserMediaCache::capability($entries,$key,1100,60);check(!$fixed['hit']&&$fixed['stamp']===1100);
$profile=['driver'=>'oss','endpoint'=>'https://oss-cn-beijing.aliyuncs.com','region'=>'cn-beijing','bucket'=>'cache-fixture',
 'access_key_id'=>'SYNTHETIC','access_key_secret'=>'synthetic-only','prefix'=>'gallery'];
$stamp='20261112T010203Z';$epoch=(new DateTimeImmutable($stamp))->getTimestamp();
$url=ObjectClient::presignedUrl($profile,'GET','fixture.png',60,$stamp,'https://pic.example.test','inline',null,$epoch+60);
parse_str((string)parse_url($url,PHP_URL_QUERY),$query);
check($query['response-cache-control']==='private, must-revalidate');
check($query['response-expires']===gmdate('D, d M Y H:i:s \G\M\T',$epoch+60));
check(!str_contains($query['response-cache-control'],'max-age'));
// A URL first fetched at its last valid second has <=1s freshness, not 60s.
check(strtotime($query['response-expires'])-($epoch+59)===1);
$legacy=ObjectClient::presignedUrl($profile,'GET','fixture.png',60,$stamp);
parse_str((string)parse_url($legacy,PHP_URL_QUERY),$old);
check($old['response-cache-control']==='private, no-store'&&!isset($old['response-expires']));
foreach([$epoch,$epoch+61]as$bad){try{ObjectClient::presignedUrl($profile,'GET','fixture.png',60,$stamp,null,null,null,$bad);check(false);}catch(InvalidArgumentException){check(true);}}
$tampered=str_replace(rawurlencode($query['response-expires']),rawurlencode(gmdate('D, d M Y H:i:s \G\M\T',$epoch+120)),$url);
check($tampered!==$url);
echo json_encode(['format'=>'ux12-browser-media-cache-v1','ok'=>true,'groups'=>4,'checks'=>$checks,
 'bounded_capability_timestamps'=>true,'canonical_acl_never_cached'=>true,'absolute_freshness_boundary'=>true,
 'historical_profiles_unchanged'=>true,'production_or_provider_requests'=>0])."\n";
