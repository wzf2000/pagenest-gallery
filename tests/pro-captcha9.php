<?php
declare(strict_types=1);

/** Synthetic, injected CAPTCHA protocol and replay verification. Never contacts providers. */
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\AbuseProtection;
use Gallery\App;
use Gallery\CaptchaConfig;
use Gallery\CaptchaVerifier;
use Gallery\HttpError;

umask(0077);
$checks=0;$groups=[];$networkCalls=0;
$folder=sys_get_temp_dir().'/gallery-captcha-fixture-'.bin2hex(random_bytes(8));
mkdir($folder,0700);
$temporary=[];
$out='/tmp/evidence/validation/phase9/captcha-fixture-report.json';
$report=['ok'=>false,'format'=>'captcha-protocol-fixture-v1','contains_private_data'=>false,
    'uses_synthetic_credentials_only'=>true,'external_requests'=>0,'production_changed'=>false];

function ensure(bool $ok,string $label):void {
    global $checks;if(!$ok)throw new RuntimeException($label);++$checks;
}
function httpError(Closure $fn,int $expected,string $label):void {
    try{$fn();}catch(HttpError $e){ensure($e->status===$expected,$label.' status');ensure(!str_contains($e->getMessage(),'fixture-private-secret'),$label.' anonymous');return;}
    throw new RuntimeException($label.' was accepted');
}
function invalidConfig(Closure $fn,string $label):void {
    try{$fn();}catch(Throwable $error){ensure(!str_contains($error->getMessage(),'fixture-private-secret'),$label.' anonymous');return;}
    throw new RuntimeException($label.' was accepted');
}
function config(string $provider='turnstile'):array {
    return ['provider'=>$provider,'site_key'=>'fixture-public-site-key','secret'=>'fixture-private-secret','timeout'=>3,'minimum_score'=>0.5];
}
function response(string $action='register'):array {
    return ['success'=>true,'hostname'=>'fixture.example','challenge_ts'=>gmdate('Y-m-d\TH:i:s\Z'),'action'=>$action,'score'=>0.9];
}
function verifier(string $provider,array $value,?Closure $observe=null):CaptchaVerifier {
    return new CaptchaVerifier(config($provider),static function(string $url,string $body,array $policy)use($value,$observe):array{
        global $networkCalls;++$networkCalls;if($observe)$observe($url,$body,$policy);
        return ['status'=>200,'body'=>json_encode($value,JSON_THROW_ON_ERROR),'ok'=>true];
    });
}
function fixtureApp(?PDO $db=null,array $captcha=[]):App {
    $app=(new ReflectionClass(App::class))->newInstanceWithoutConstructor();
    $app->db=$db??new PDO('sqlite::memory:',null,null,[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION,PDO::ATTR_DEFAULT_FETCH_MODE=>PDO::FETCH_ASSOC]);
    $app->db->exec('CREATE TABLE IF NOT EXISTS site_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE IF NOT EXISTS rate_limits(bucket TEXT PRIMARY KEY,attempts INTEGER NOT NULL,window_start INTEGER NOT NULL)');
    $app->config=['base_url'=>'https://fixture.example','captcha'=>$captcha,'features'=>[],'policy'=>[]];
    $app->features=['accounts'=>true,'uploads'=>true,'guest_uploads'=>true,'management'=>true];
    $app->user=null;$app->apiAuthenticated=false;
    $_SESSION=['csrf'=>'fixture-browser-proof'];$_SERVER['HTTP_X_CSRF_TOKEN']='fixture-browser-proof';$_SERVER['REMOTE_ADDR']='127.0.0.1';
    return $app;
}
function input(App $app,array $value):void {
    $property=new ReflectionProperty(App::class,'parsedInput');$property->setValue($app,$value);
}

try {
    ensure(CaptchaConfig::loadFile('')===[],'absent credentials remain disabled');
    $file=$folder.'/credentials.json';$temporary[]=$file;
    file_put_contents($file,json_encode(config(),JSON_THROW_ON_ERROR));chmod($file,0600);
    ensure(CaptchaConfig::loadFile($file)===config(),'private complete configuration loads');
    chmod($file,0644);invalidConfig(fn()=>CaptchaConfig::loadFile($file),'shared credentials');chmod($file,0600);
    $link=$folder.'/linked.json';$temporary[]=$link;symlink($file,$link);
    invalidConfig(fn()=>CaptchaConfig::loadFile($link),'symlink credentials');
    $web=dirname(__DIR__).'/public/.captcha-fixture-'.bin2hex(random_bytes(6)).'.json';$temporary[]=$web;
    file_put_contents($web,json_encode(config(),JSON_THROW_ON_ERROR));chmod($web,0600);
    invalidConfig(fn()=>CaptchaConfig::loadFile($web),'web-root credentials');
    foreach([
        config()+['endpoint'=>'https://attacker.invalid/verify'],
        array_replace(config(),['provider'=>'unknown']),
        array_replace(config(),['secret'=>"fixture-private-secret\r\nheader"]),
        array_replace(config(),['site_key'=>'<script>']),
        array_replace(config(),['timeout'=>16]),
        array_replace(config(),['minimum_score'=>INF]),
    ]as$bad)invalidConfig(fn()=>CaptchaConfig::validate($bad),'invalid provider settings');
    $groups[]='Private credential permissions, regular paths and fixed-provider configuration are enforced; public files and endpoint overrides are rejected';

    $urls=['turnstile'=>'https://challenges.cloudflare.com/turnstile/v0/siteverify','hcaptcha'=>'https://api.hcaptcha.com/siteverify','recaptcha'=>'https://www.google.com/recaptcha/api/siteverify'];
    foreach($urls as$provider=>$expected){
        $value=response();if($provider==='hcaptcha')unset($value['action']);
        $check=static function(string $url,string $body,array $policy)use($provider,$expected):void{
            ensure($url===$expected,'exact provider endpoint');parse_str($body,$fields);
            ensure($fields['secret']==='fixture-private-secret'&&$fields['response']==='fixture-solved-token','form-encoded credentials/token');
            ensure($fields['remoteip']==='192.0.2.15','validated direct client address');
            ensure(($policy['proxy_disabled']??false)&&($policy['verify_tls']??false)&&($policy['follow_redirects']??true)===false,'fixed HTTPS direct transport policy');
            ensure($policy['response_limit']===32768&&$policy['timeout']===3&&$policy['connect_timeout']<=3,'bounded provider response and time');
            if($provider==='hcaptcha')ensure(($fields['sitekey']??null)==='fixture-public-site-key','hcaptcha binds configured sitekey');
        };
        verifier($provider,$value,$check)->verify('fixture-solved-token','FIXTURE.EXAMPLE.','register','192.0.2.15');
    }
    $groups[]='Turnstile, hCaptcha and reCAPTCHA v3 use only their fixed HTTPS endpoints with direct bounded TLS requests and provider-specific form fields';

    $base=response();
    $vectors=[['success'=>false],['success'=>'true'],['hostname'=>'other.example'],['action'=>'upload'],['challenge_ts'=>gmdate('Y-m-d\TH:i:s\Z',time()-301)],['challenge_ts'=>gmdate('Y-m-d\TH:i:s\Z',time()+90)],['challenge_ts'=>'not-a-date']];
    foreach($vectors as$change)httpError(fn()=>verifier('turnstile',array_replace($base,$change))->verify('fixture-valid-token','fixture.example','register'),422,'invalid provider proof');
    foreach([['score'=>0.49],['score'=>'0.9'],['score'=>-0.1],['score'=>1.1],['action'=>'login'],['challenge_ts'=>gmdate('Y-m-d\TH:i:s\Z',time()-121)]]as$change){
        httpError(fn()=>verifier('recaptcha',array_replace($base,$change))->verify('fixture-valid-token','fixture.example','register'),422,'invalid v3 proof');
    }
    httpError(fn()=>verifier('hcaptcha',array_replace($base,['action'=>'upload']))->verify('fixture-valid-token','fixture.example','register'),422,'unexpected optional hcaptcha action');
    $before=$networkCalls;
    foreach(['tiny',"token with whitespace",str_repeat('x',4097)]as$bad)httpError(fn()=>verifier('turnstile',$base)->verify($bad,'fixture.example','register'),422,'malformed submitted token');
    ensure($networkCalls===$before,'malformed tokens do not reach provider');
    $groups[]='Provider success, expected hostname, action, challenge age and reCAPTCHA score are checked; malformed or stale proofs fail closed';

    foreach([
        ['status'=>502,'body'=>'fixture-private-secret'],
        ['status'=>200,'body'=>'not-json'],
        ['status'=>200,'body'=>str_repeat('x',32769)],
        ['status'=>200,'body'=>'[]'],
        ['status'=>200,'body'=>json_encode($base),'ok'=>false],
    ]as$bad){
        $v=new CaptchaVerifier(config(),static fn()=>$bad);
        httpError(fn()=>$v->verify('fixture-valid-token','fixture.example','register'),$bad['body']==='[]'?422:503,'failed provider transport');
    }
    $v=new CaptchaVerifier(config(),static function(){throw new RuntimeException('timeout fixture-private-secret');});
    httpError(fn()=>$v->verify('fixture-valid-token','fixture.example','register'),503,'provider exception');
    $groups[]='Transport errors, timeouts, malformed JSON and oversized responses return anonymous failures instead of accepting a challenge';

    $app=fixtureApp();$policy=new AbuseProtection($app);
    ensure($policy->publicState()['captcha_enabled']===false&&$policy->cspSources()===[],'disabled defaults have no external CSP or provider');
    input($app,['username'=>'ordinary_fixture','password'=>'fixture-private-secret']);
    $before=$networkCalls;$policy->checkRequest('POST','/api/auth/register');ensure($networkCalls===$before,'default policy performs zero captcha network');
    httpError(fn()=>$policy->update(['captcha_enabled'=>true]),422,'enable without credentials');
    $policy->update(['forbidden_words_enabled'=>true,'forbidden_words'=>['SPÄM','广告','.*']]);
    $policy->checkText(['title'=>'an ordinary image','password'=>'späm','captcha_token'=>'广告','exif'=>['make'=>'广告']]);
    foreach([['title'=>'SpÄm offer'],['description'=>'内容含广告'],['tags'=>['normal','广告']],['username'=>'SPÄM_user'],['title'=>'literal .* text']]as$bad){
        httpError(fn()=>$policy->checkText($bad),422,'literal Unicode forbidden term');
    }
    $app->apiAuthenticated=true;
    httpError(fn()=>$policy->checkUpload(['title'=>'广告']),422,'bearer never skips forbidden words');
    $policy->checkUpload(['title'=>'allowed filename']);
    $public=json_encode($policy->publicState(),JSON_THROW_ON_ERROR);
    ensure(!str_contains($public,'fixture-private-secret')&&!str_contains($public,'SPÄM')&&!str_contains($public,'forbidden_words"'),'public policy omits secret and private word list');
    $groups[]='Opt-in policies are transparent by default; literal Unicode word filtering checks manual text while excluding passwords, proof tokens and EXIF, including valid bearer uploads';

    $app=fixtureApp(null,config());$db=$app->db;
    $usedTransport=0;
    $verified=new CaptchaVerifier(config(),static function()use(&$usedTransport):array{++$usedTransport;return ['status'=>200,'body'=>json_encode(response(),JSON_THROW_ON_ERROR)];});
    $policy=new AbuseProtection($app,$verified);
    $policy->update(['captcha_enabled'=>true,'captcha_actions'=>['register','login','upload']]);
    input($app,['username'=>'ordinary_fixture','captcha_token'=>'one-use-fixture-token']);
    $_SERVER['HTTP_X_CSRF_TOKEN']='wrong';httpError(fn()=>$policy->checkRequest('POST','/api/auth/register'),403,'bad csrf');
    ensure($usedTransport===0,'bad CSRF is rejected before provider');
    $_SERVER['HTTP_X_CSRF_TOKEN']='fixture-browser-proof';
    $policy->checkRequest('POST','/api/auth/register');$policy->checkRequest('POST','/api/auth/register');
    ensure($usedTransport===1,'same request duplicate guard reuses verified action only');
    $second=fixtureApp($db,config());$secondPolicy=new AbuseProtection($second,$verified);
    input($second,['username'=>'ordinary_fixture','captcha_token'=>'one-use-fixture-token']);
    httpError(fn()=>$secondPolicy->checkRequest('POST','/api/auth/register'),422,'new request replay');
    ensure($usedTransport===1,'replay rejected locally before provider');
    $dump=json_encode($db->query('SELECT * FROM rate_limits')->fetchAll(),JSON_THROW_ON_ERROR);
    ensure(!str_contains($dump,'one-use-fixture-token')&&!str_contains($dump,'fixture-private-secret'),'persistent replay store contains only digest claims');
    $second->apiAuthenticated=true;input($second,['title'=>'ordinary']);
    $secondPolicy->checkRequest('POST','/api/images');ensure($usedTransport===1,'explicit valid bearer captcha exemption performs no network');
    ensure($secondPolicy->cspSources()['script-src']===['https://challenges.cloudflare.com'],'only configured active provider gains CSP sources');
    $groups[]='Browser CSRF precedes verification, local hashed one-time claims reject cross-request replay, and per-request verified actions plus explicit bearer exemptions preserve normal workflows';

    $report+=['groups'=>$groups,'group_count'=>count($groups),'assertions'=>$checks,'trusted_injected_transport_calls'=>$networkCalls+$usedTransport,
        'live_widget_or_provider_credentials_verified'=>false];
    $report['ok']=true;
}catch(Throwable $error){$report['error_code']=$error->getMessage();}
finally{
    foreach(array_reverse($temporary)as$file)if(is_file($file)||is_link($file))unlink($file);
    if(is_dir($folder))rmdir($folder);
    if(!is_dir(dirname($out)))mkdir(dirname($out),0700,true);
    file_put_contents($out,json_encode($report,JSON_PRETTY_PRINT|JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)."\n");
}
echo json_encode($report,JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)."\n";
exit($report['ok']?0:1);
