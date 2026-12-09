<?php
declare(strict_types=1);
namespace Gallery;

use Closure;

/** Fixed-provider, bounded, direct HTTPS validation. Trusted PHP tests alone may inject transport. */
final class CaptchaVerifier
{
    private const URLS = [
        'turnstile'=>'https://challenges.cloudflare.com/turnstile/v0/siteverify',
        'hcaptcha'=>'https://api.hcaptcha.com/siteverify',
        'recaptcha'=>'https://www.google.com/recaptcha/api/siteverify',
    ];
    private readonly array $config;
    public function __construct(array $config, private readonly ?Closure $transport = null)
    {
        $this->config = CaptchaConfig::validate($config);
    }

    public function verify(string $token, string $hostname, string $action, string $address = ''): void
    {
        if (strlen($token) < 8 || strlen($token) > 4096 || preg_match('/[\x00-\x20\x7f]/', $token)
            || !in_array($action, ['register','login','upload'], true)) throw new HttpError(422, '请先完成人机验证');
        $hostname = strtolower(rtrim($hostname, '.'));
        if ($hostname === '' || strlen($hostname) > 253 || preg_match('/[^a-z0-9.:-]/', $hostname)) self::unavailable();
        $fields = ['secret'=>$this->config['secret'],'response'=>$token];
        if (filter_var($address, FILTER_VALIDATE_IP) !== false) $fields['remoteip']=$address;
        if ($this->config['provider']==='hcaptcha') $fields['sitekey']=$this->config['site_key'];
        $body = http_build_query($fields, '', '&', PHP_QUERY_RFC3986);
        $policy = ['timeout'=>$this->config['timeout'],'connect_timeout'=>min(5,$this->config['timeout']),
            'response_limit'=>32768,'follow_redirects'=>false,'verify_tls'=>true,'proxy_disabled'=>true];
        try {
            $response = $this->transport !== null
                ? ($this->transport)(self::URLS[$this->config['provider']], $body, $policy)
                : $this->request(self::URLS[$this->config['provider']], $body, $policy);
            if (!is_array($response) || ($response['status']??null)!==200 || ($response['ok']??true)!==true
                || !is_string($response['body']??null) || strlen($response['body'])>32768) self::unavailable();
            $value = json_decode($response['body'],true,8,JSON_THROW_ON_ERROR);
        } catch (\Throwable) { self::unavailable(); }
        if (!is_array($value) || array_is_list($value) || ($value['success']??null)!==true
            || !is_string($value['hostname']??null) || strtolower(rtrim($value['hostname'],'.'))!==$hostname
            || !is_string($value['challenge_ts']??null)
            || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/D',$value['challenge_ts'])) self::rejected();
        try { $when = (new \DateTimeImmutable($value['challenge_ts']))->getTimestamp(); }
        catch (\Throwable) { self::rejected(); }
        $ttl = $this->config['provider']==='recaptcha' ? 120 : 300;
        if ($when>time()+30 || $when<time()-$ttl) self::rejected();
        // hCaptcha does not promise an action field; its server-side sitekey and
        // hostname bind the widget, and local one-time claims prevent reuse.
        if ($this->config['provider']!=='hcaptcha' && ($value['action']??null)!==$action) self::rejected();
        if ($this->config['provider']==='hcaptcha' && isset($value['action']) && $value['action']!==$action) self::rejected();
        if ($this->config['provider']==='recaptcha') {
            $score = $value['score']??null;
            if ((!is_float($score)&&!is_int($score)) || !is_finite((float)$score) || $score<0 || $score>1 || $score<$this->config['minimum_score']) self::rejected();
        }
    }

    private function request(string $url,string $body,array $policy): array
    {
        if (!function_exists('curl_init')) self::unavailable();
        $handle=curl_init($url); if ($handle===false) self::unavailable();
        $response='';$headers=0;$tooLarge=false;
        try {
            curl_setopt_array($handle,[CURLOPT_POST=>true,CURLOPT_POSTFIELDS=>$body,
                CURLOPT_HTTPHEADER=>['Content-Type: application/x-www-form-urlencoded','Accept: application/json','User-Agent: Gallery-Replacement'],
                CURLOPT_CONNECTTIMEOUT=>$policy['connect_timeout'],CURLOPT_TIMEOUT=>$policy['timeout'],CURLOPT_NOSIGNAL=>true,
                CURLOPT_FOLLOWLOCATION=>false,CURLOPT_MAXREDIRS=>0,CURLOPT_PROTOCOLS=>CURLPROTO_HTTPS,CURLOPT_REDIR_PROTOCOLS=>CURLPROTO_HTTPS,
                CURLOPT_SSL_VERIFYPEER=>true,CURLOPT_SSL_VERIFYHOST=>2,CURLOPT_PROXY=>'',CURLOPT_NOPROXY=>'*',
                CURLOPT_HEADERFUNCTION=>static function($h,string $chunk)use(&$headers,&$tooLarge):int{
                    $headers+=strlen($chunk);if($headers>16384){$tooLarge=true;return 0;}return strlen($chunk);},
                CURLOPT_WRITEFUNCTION=>static function($h,string $chunk)use(&$response,&$tooLarge):int{
                    if(strlen($response)+strlen($chunk)>32768){$tooLarge=true;return 0;}$response.=$chunk;return strlen($chunk);},
            ]);
            $ok=curl_exec($handle);
            return ['status'=>(int)curl_getinfo($handle,CURLINFO_RESPONSE_CODE),'body'=>$response,'ok'=>$ok!==false&&!$tooLarge];
        } finally {curl_close($handle);}
    }
    private static function unavailable(): never { throw new HttpError(503,'人机验证服务暂不可用，请稍后重试'); }
    private static function rejected(): never { throw new HttpError(422,'人机验证未通过或已过期，请重新验证'); }
}
