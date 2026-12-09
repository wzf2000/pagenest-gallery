<?php
declare(strict_types=1);
namespace Gallery;

use PDO;

/** Opt-in anti-abuse policy. Passwords, email proofs and file metadata are never word-scanned. */
final class AbuseProtection
{
    private static ?\WeakMap $policies=null;
    private static ?\WeakMap $proofs=null;
    private const DEFAULTS=['captcha_enabled'=>false,'captcha_actions'=>['register','login','upload'],
        'captcha_bearer_exempt'=>true,'forbidden_words_enabled'=>false,'forbidden_words'=>[]];
    public function __construct(private readonly App $app, private readonly ?CaptchaVerifier $verifier = null) {}

    public function settings(): array
    {
        self::$policies??=new \WeakMap();
        if(isset(self::$policies[$this->app]))return self::$policies[$this->app];
        $query=$this->app->db->query("SELECT value FROM site_settings WHERE name='abuse.policy'");$raw=$query->fetchColumn();$query->closeCursor();
        if($raw===false)$value=self::DEFAULTS;
        else {
            try{$value=json_decode((string)$raw,true,8,JSON_THROW_ON_ERROR);if(!is_array($value)||array_is_list($value))throw new \RuntimeException();$value=$this->validate($value,false);}
            catch(\Throwable){throw new HttpError(503,'防滥用设置不可用，请管理员检查配置');}
        }
        self::$policies[$this->app]=$value;return $value;
    }

    public function adminState(): array
    {
        try { return $this->settings()+$this->configurationState()+['unavailable'=>false]; }
        catch (HttpError) { return self::DEFAULTS+$this->configurationState()+['unavailable'=>true]; }
    }
    private function configurationState(): array
    {
        $config=$this->app->config['captcha']??[];
        return ['captcha_configured'=>$config!==[],'provider'=>$config['provider']??null,'site_key'=>$config['site_key']??null];
    }
    public function publicState(): array
    {
        try { $policy=$this->settings(); }
        catch (HttpError) { return ['captcha_enabled'=>true,'captcha_actions'=>['register','login','upload'],'captcha_bearer_exempt'=>false,'forbidden_words_enabled'=>true,'captcha_configured'=>false,'provider'=>null,'site_key'=>null,'unavailable'=>true]; }
        return array_intersect_key($policy,array_flip(['captcha_enabled','captcha_actions','captcha_bearer_exempt','forbidden_words_enabled']))+$this->configurationState();
    }

    public function update(array $input): array
    {
        if($input===[]||array_diff(array_keys($input),array_keys(self::DEFAULTS)))throw new HttpError(422,'防滥用设置字段无效');
        try { $base=$this->settings(); }
        catch (HttpError) {
            if (count($input)!==count(self::DEFAULTS)) throw new HttpError(503,'防滥用设置损坏，请提交完整配置以修复');
            $base=self::DEFAULTS;
        }
        $policy=$this->validate(array_replace($base,$input),true);
        $query=$this->app->db->prepare("INSERT INTO site_settings(name,value)VALUES('abuse.policy',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value");
        $query->execute([json_encode($policy,JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)]);
        self::$policies??=new \WeakMap();self::$policies[$this->app]=$policy;
        return $this->adminState();
    }

    private function validate(array $input,bool $requireConfigured): array
    {
        if(array_diff(array_keys($input),array_keys(self::DEFAULTS)))throw new HttpError(422,'防滥用设置字段无效');
        $value=array_replace(self::DEFAULTS,$input);
        foreach(['captcha_enabled','captcha_bearer_exempt','forbidden_words_enabled']as$key)if(!is_bool($value[$key]))throw new HttpError(422,'防滥用开关需要为布尔值');
        if(!is_array($value['captcha_actions'])||!array_is_list($value['captcha_actions'])||count($value['captcha_actions'])>3||count(array_unique($value['captcha_actions'],SORT_REGULAR))!==count($value['captcha_actions']))throw new HttpError(422,'验证码动作无效');
        foreach($value['captcha_actions']as$action)if(!is_string($action)||!in_array($action,['register','login','upload'],true))throw new HttpError(422,'验证码动作无效');
        if($value['captcha_enabled']&&$value['captcha_actions']===[])throw new HttpError(422,'请至少选择一个验证码动作');
        if($requireConfigured&&$value['captcha_enabled']&&empty($this->app->config['captcha']))throw new HttpError(422,'请先在服务器配置验证码服务');
        if(!is_array($value['forbidden_words'])||!array_is_list($value['forbidden_words'])||count($value['forbidden_words'])>100)throw new HttpError(422,'禁用词最多100项');
        $words=[];
        foreach($value['forbidden_words']as$word){
            if(!is_string($word)||!mb_check_encoding($word,'UTF-8'))throw new HttpError(422,'禁用词格式无效');
            $word=trim($word);if($word===''||mb_strlen($word)>64||preg_match('/[\x00-\x1f\x7f]/u',$word))throw new HttpError(422,'每个禁用词需1至64个字符');
            $words[mb_strtolower($word,'UTF-8')]=$word;
        }
        $value['forbidden_words']=array_values($words);return $value;
    }

    public function checkRequest(string $method,string $path): void
    {
        if(!in_array($method,['POST','PATCH'],true))return;
        if($method==='POST'&&in_array($path,['/api/auth/register','/api/auth/login'],true)){
            $this->app->requireFeature('accounts');$this->app->authorizeMutation(true);
            $input=$this->app->input();
            if($path==='/api/auth/register')$this->checkText($input,['username','display_name']);
            $this->challenge($path==='/api/auth/login'?'login':'register',$input);return;
        }
        if($method==='POST'&&in_array($path,['/api/images','/api/images/from-url','/api/uploads'],true)){
            $this->app->requireFeature('uploads');
            if ($path==='/api/uploads') { $this->app->requireFeature('chunked_uploads'); $this->app->requireUser(); }
            elseif ($path==='/api/images/from-url') $this->app->requireFeature('remote_uploads');
            if ($this->app->user===null) $this->app->requireFeature('guest_uploads');
            $this->app->authorizeMutation(true);$input=$this->app->input();
            $this->checkText($path==='/api/uploads'&&is_array($input['fields']??null)?$input['fields']:$input);
            $this->challenge('upload',$input);return;
        }
        if(($method==='PATCH'&&preg_match('#^/api/(?:images/[a-f0-9]{20}|albums/[a-f0-9]{20}(?:/tags)?|account/(?:profile|tags))$#D',$path))
            ||($method==='POST'&&$path==='/api/albums')||($method==='POST'&&$path==='/api/account/username')){
            $this->app->authorizeMutation();$this->checkText($this->app->input());
        }
    }

    /** Called only after legacy key/browser authentication, never on list/delete actions. */
    public function checkUpload(array $input): void
    {
        if ($this->app->user===null) $this->app->requireFeature('guest_uploads');
        $this->checkText(LegacyUpload::options($input));$this->challenge('upload',$input);
    }

    public function checkText(array $input,?array $fields=null): void
    {
        $policy=$this->settings();if(!$policy['forbidden_words_enabled']||$policy['forbidden_words']===[])return;
        $texts=[];
        foreach($fields??['title','description','tags','username','display_name','bio','name']as$key){
            $value=$input[$key]??null;
            if(is_string($value))$texts[]=$value;
            elseif(is_array($value)&&$key==='tags')foreach(array_slice($value,0,100)as$item)if(is_string($item))$texts[]=$item;
        }
        foreach($texts as$text){
            if(!mb_check_encoding($text,'UTF-8')||strlen($text)>32768)throw new HttpError(422,'内容格式无效或过长');
            $folded=mb_strtolower($text,'UTF-8');
            foreach($policy['forbidden_words']as$word)if(mb_strpos($folded,mb_strtolower($word,'UTF-8'),0,'UTF-8')!==false)throw new HttpError(422,'内容包含本站禁用词，请修改后重试');
        }
    }

    private function challenge(string $action,array $input): void
    {
        $policy=$this->settings();
        if(!$policy['captcha_enabled']||!in_array($action,$policy['captcha_actions'],true)||($this->app->apiAuthenticated&&$policy['captcha_bearer_exempt']))return;
        self::$proofs??=new \WeakMap();$done=self::$proofs[$this->app]??[];if(isset($done[$action]))return;
        $config=$this->app->config['captcha']??[];if($config===[])throw new HttpError(503,'验证码服务尚未配置，请联系管理员');
        $token=$input['captcha_token']??$input['cf-turnstile-response']??$input['h-captcha-response']??$input['g-recaptcha-response']??null;
        if(!is_string($token)||strlen($token)<8||strlen($token)>4096||preg_match('/[\x00-\x20\x7f]/',$token))throw new HttpError(422,'请先完成人机验证');
        $address=method_exists($this->app,'clientAddress')?$this->app->clientAddress():MediaPolicy::address();
        AuthSession::rateLimit($this->app,'captcha-verify',$address,30,60);
        // Reclaims only old CAPTCHA claims, never ordinary rate-limit rows.
        $cleanup=$this->app->db->prepare("DELETE FROM rate_limits WHERE bucket IN(SELECT bucket FROM rate_limits WHERE bucket LIKE 'captcha-used:%' AND window_start<? LIMIT 100)");$cleanup->execute([time()-600]);
        $bucket='captcha-used:'.hash('sha256',$config['provider']."\0".$config['site_key']."\0".$token);
        $claim=$this->app->db->prepare('INSERT OR IGNORE INTO rate_limits(bucket,attempts,window_start)VALUES(?,1,?)');$claim->execute([$bucket,time()]);
        if($claim->rowCount()!==1)throw new HttpError(422,'人机验证已使用，请重新验证');
        $host=parse_url($this->app->baseUrl(),PHP_URL_HOST);
        ($this->verifier ?? new CaptchaVerifier($config))->verify($token,is_string($host)?$host:'',$action,$address);
        $done[$action]=true;self::$proofs[$this->app]=$done;
    }

    /** CSP exceptions exist only for the configured active fixed provider. */
    public function cspSources(): array
    {
        $state=$this->publicState();if(!$state['captcha_enabled']||!$state['captcha_configured'])return [];
        return match($state['provider']){
            'turnstile'=>['script-src'=>['https://challenges.cloudflare.com'],'frame-src'=>['https://challenges.cloudflare.com'],'connect-src'=>['https://challenges.cloudflare.com']],
            'hcaptcha'=>['script-src'=>['https://js.hcaptcha.com','https://hcaptcha.com','https://*.hcaptcha.com'],'frame-src'=>['https://hcaptcha.com','https://*.hcaptcha.com'],'connect-src'=>['https://hcaptcha.com','https://*.hcaptcha.com'],'style-src'=>['https://hcaptcha.com','https://*.hcaptcha.com']],
            'recaptcha'=>['script-src'=>['https://www.google.com','https://www.gstatic.com'],'frame-src'=>['https://www.google.com','https://recaptcha.google.com'],'connect-src'=>['https://www.google.com','https://www.gstatic.com']],
            default=>[],
        };
    }
}
