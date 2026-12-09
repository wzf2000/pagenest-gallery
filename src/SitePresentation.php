<?php
declare(strict_types=1);

namespace Gallery;

/** Safe banners and an explicit, signed first-party analytics choice. */
final class SitePresentation
{
    private const SETTING = 'site.display';
    private const COOKIE = 'gallery_cookie_choice';
    private const TTL = 30 * 86400;
    private ?array $loaded = null;

    public function __construct(private readonly App $app) {}

    public static function defaults(): array
    {
        return ['top_banner'=>'','bottom_banner'=>'','cookie_notice_enabled'=>false,
            'cookie_title'=>'Cookie 使用选择','cookie_text'=>'本站使用必要 Cookie 保存登录和访问确认。可选的访问统计仅在你明确同意后启用。',
            'analytics_enabled'=>false,'analytics_provider'=>'none','analytics_endpoint'=>'',
            'analytics_site_id'=>'','analytics_domain'=>'','version'=>str_repeat('0',32)];
    }

    public function settings(): array
    {
        if ($this->loaded !== null) return $this->loaded;
        $q=$this->app->db->prepare('SELECT value FROM site_settings WHERE name=?');
        $q->execute([self::SETTING]); $raw=$q->fetchColumn(); $q->closeCursor();
        if ($raw===false) return $this->loaded=self::defaults();
        try {
            if (!is_string($raw)||strlen($raw)>65536) throw new \RuntimeException();
            $data=json_decode($raw,true,8,JSON_THROW_ON_ERROR);
            if (!is_array($data)||array_is_list($data)||array_keys($data)!==array_keys(self::defaults())
                ||!is_string($data['version'])||!preg_match('/^[a-f0-9]{32}$/D',$data['version'])) throw new \RuntimeException();
            self::validate(array_diff_key($data,['version'=>true]));
            return $this->loaded=$data;
        } catch (\Throwable) {
            // A damaged record must never start external tracking or render stored markup.
            return $this->loaded=self::defaults()+['unavailable'=>true];
        }
    }

    public function update(array $input): array
    {
        $allowed=array_diff_key(self::defaults(),['version'=>true]);
        if ($input===[]||array_diff(array_keys($input),array_keys($allowed))) throw new HttpError(422,'站点展示设置字段无效');
        $current=$this->settings();
        if (($current['unavailable']??false)&&count($input)!==count($allowed)) throw new HttpError(422,'展示设置已损坏，请完整填写后保存');
        $next=array_replace($allowed,array_intersect_key($current,$allowed),$input);
        self::validate($next);
        // Consent follows its disclosure and analytics scope. Unrelated banners
        // and idempotent saves must not repeatedly discard a user's choice.
        $consentFields = array_diff_key($allowed, ['top_banner'=>true, 'bottom_banner'=>true]);
        $policyChanged = array_intersect_key($next, $consentFields) !== array_intersect_key($current, $consentFields);
        $next['version'] = ($current['unavailable'] ?? false) || $policyChanged
            ? bin2hex(random_bytes(16)) : $current['version'];
        $q=$this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
        $q->execute([self::SETTING,json_encode($next,JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)]);
        $this->loaded=$next;
        return $this->settings();
    }

    private static function validate(array $data): void
    {
        $expected=array_diff_key(self::defaults(),['version'=>true]);
        if (array_keys($data)!==array_keys($expected)) throw new HttpError(422,'站点展示设置字段无效');
        foreach (['cookie_notice_enabled','analytics_enabled'] as $name) if (!is_bool($data[$name])) throw new HttpError(422,'请正确选择展示开关');
        foreach (['top_banner','bottom_banner'] as $name) {
            $body=PageContent::validate($data[$name]);
            if (mb_strlen($body,'UTF-8')>4000||strlen($body)>16000) throw new HttpError(422,'横幅内容最多4000个字符');
        }
        foreach (['cookie_title'=>120,'cookie_text'=>2000] as $name=>$max) {
            if (!is_string($data[$name])||!mb_check_encoding($data[$name],'UTF-8')||trim($data[$name])===''||mb_strlen($data[$name],'UTF-8')>$max
                ||preg_match('/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/',$data[$name])||($name==='cookie_title'&&preg_match('/[\r\n]/',$data[$name]))) throw new HttpError(422,'Cookie 说明格式或长度无效');
        }
        if (!is_string($data['analytics_provider'])||!in_array($data['analytics_provider'],['none','plausible','umami'],true)) throw new HttpError(422,'统计提供方无效');
        foreach (['analytics_endpoint','analytics_site_id','analytics_domain'] as $name) if (!is_string($data[$name])) throw new HttpError(422,'统计设置需要为文本');
        if (strlen($data['analytics_site_id'])>128||strlen($data['analytics_domain'])>253) throw new HttpError(422,'统计标识过长');
        if ($data['analytics_provider']==='none') {
            if ($data['analytics_enabled']||$data['analytics_endpoint']!==''||$data['analytics_site_id']!==''||$data['analytics_domain']!=='') throw new HttpError(422,'请先选择统计提供方，或清空统计配置');
            return;
        }
        // A disabled draft may be incomplete, but never accept malformed destinations.
        if ($data['analytics_endpoint']!=='') self::endpoint($data['analytics_endpoint'],$data['analytics_provider']);
        if ($data['analytics_domain']!==''&&!self::publicHostname($data['analytics_domain'])) throw new HttpError(422,'统计站点域名无效');
        if ($data['analytics_site_id']!==''&&!preg_match('/^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/D',$data['analytics_site_id'])) throw new HttpError(422,'Umami 站点 ID 需为 UUID');
        if ($data['analytics_enabled']&&($data['analytics_endpoint']===''
            ||($data['analytics_provider']==='plausible'&&$data['analytics_domain']==='')
            ||($data['analytics_provider']==='umami'&&$data['analytics_site_id']===''))) throw new HttpError(422,'启用统计前请完整配置接收地址与站点标识');
    }

    /** Exact provider paths; no browser-to-private-network destination or executable URL. */
    private static function endpoint(string $value,string $provider): string
    {
        $official=$provider==='plausible'?'https://plausible.io/api/event':'https://gateway.umami.is/api/send';
        if ($value!==$official) throw new HttpError(422,'当前统计适配仅允许所选提供方的官方 HTTPS 接收地址');
        if (strlen($value)>2048||preg_match('/[\x00-\x20\x7f\\\\%]/',$value)) throw new HttpError(422,'统计接收地址无效');
        $parts=parse_url($value);
        if (!$parts||($parts['scheme']??'')!=='https'||!isset($parts['host'])||!self::publicHostname($parts['host'])
            ||isset($parts['user'])||isset($parts['pass'])||isset($parts['query'])||isset($parts['fragment'])
            ||isset($parts['port'])&&$parts['port']!==443
            ||($parts['path']??'')!==($provider==='plausible'?'/api/event':'/api/send')) throw new HttpError(422,'统计接收地址需要为对应提供方的 HTTPS 事件入口');
        return 'https://'.strtolower($parts['host']).(isset($parts['port'])?':443':'');
    }

    private static function publicHostname(string $host): bool
    {
        if (strlen($host)<4||strlen($host)>253||strtolower($host)!==$host||str_ends_with($host,'.')||!str_contains($host,'.')
            ||!preg_match('/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/D',$host)||filter_var($host,FILTER_VALIDATE_IP)!==false
            ||preg_match('/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid)$/D',$host)) return false;
        foreach (explode('.',$host) as $label) if (!preg_match('/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/D',$label)) return false;
        // Reject browser-compatible numeric IP spellings, e.g. 127.1 / 2130706433 / 0x7f.0.0.1.
        return !preg_match('/^(?:0x[a-f0-9]+|[0-9]+)(?:\.(?:0x[a-f0-9]+|[0-9]+))*$/D',$host);
    }

    public function publicState(): array
    {
        $settings=$this->settings(); $choice=$this->choice();
        $enabled=$settings['analytics_enabled']&&$settings['analytics_provider']!=='none';
        return ['banners'=>['top_html'=>$settings['top_banner']===''?'':PageContent::render($settings['top_banner'],'markdown'),
                'bottom_html'=>$settings['bottom_banner']===''?'':PageContent::render($settings['bottom_banner'],'markdown')],
            'cookie_notice'=>['enabled'=>$settings['cookie_notice_enabled']||$enabled,'title'=>$settings['cookie_title'],'text'=>$settings['cookie_text'],
                'version'=>$settings['version'],'choice'=>$choice,'analytics_accepted'=>$choice==='analytics'&&$enabled,'expires_in_days'=>30],
            'analytics'=>['enabled'=>$enabled,'provider'=>$enabled?$settings['analytics_provider']:'none',
                'endpoint'=>$enabled?$settings['analytics_endpoint']:'','site_id'=>$enabled?$settings['analytics_site_id']:'',
                'domain'=>$enabled?$settings['analytics_domain']:''],
            'unavailable'=>(bool)($settings['unavailable']??false)];
    }

    /** Only connect-src changes; arbitrary code and third-party scripts stay forbidden. */
    public function connectSources(): array
    {
        $s=$this->settings();
        return $s['analytics_enabled']&&$s['analytics_provider']!=='none'?[self::endpoint($s['analytics_endpoint'],$s['analytics_provider'])]:[];
    }

    public function choose(array $input): array
    {
        if (array_diff(array_keys($input),['analytics','version'])||!is_bool($input['analytics']??null)||!is_string($input['version']??null)) throw new HttpError(422,'请明确选择是否允许可选统计');
        $s=$this->settings();
        if (($s['unavailable']??false)) throw new HttpError(503,'Cookie 设置暂不可用，请联系管理员');
        if (!hash_equals($s['version'],$input['version'])) throw new HttpError(409,'Cookie 说明已更新，请重新选择');
        if ($input['analytics']&&(!$s['analytics_enabled']||$s['analytics_provider']==='none')) throw new HttpError(422,'本站当前未启用可选统计');
        $now=time();
        $proof=['version'=>$s['version'],'analytics'=>$input['analytics'],'issued_at'=>$now,'expires_at'=>$now+self::TTL,'origin'=>$this->app->baseUrl()];
        $encoded=rtrim(strtr(base64_encode(json_encode($proof,JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)),'+/','-_'),'=');
        $value=$encoded.'.'.hash_hmac('sha256',"gallery-cookie-choice-v1\0".$encoded,$this->key());
        $this->cookie($value,$now+self::TTL); $_COOKIE[self::COOKIE]=$value;
        return $this->publicState();
    }

    public function revoke(): array
    {
        $this->cookie('',time()-3600); unset($_COOKIE[self::COOKIE]);
        return $this->publicState();
    }

    private function choice(): ?string
    {
        $value=$_COOKIE[self::COOKIE]??null;
        if (!is_string($value)||strlen($value)>2048||!preg_match('/^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/D',$value,$match)) return null;
        if (!hash_equals(hash_hmac('sha256',"gallery-cookie-choice-v1\0".$match[1],$this->key()),$match[2])) return null;
        $raw=base64_decode(strtr($match[1],'-_','+/'),true);
        if (!is_string($raw)) return null;
        try {$proof=json_decode($raw,true,8,JSON_THROW_ON_ERROR);}catch(\Throwable){return null;}
        $now=time();
        if (!is_array($proof)||array_keys($proof)!==['version','analytics','issued_at','expires_at','origin']
            ||!is_string($proof['version'])||!hash_equals($this->settings()['version'],$proof['version'])||!is_bool($proof['analytics'])
            ||!is_int($proof['issued_at'])||!is_int($proof['expires_at'])||$proof['issued_at']<=0||$proof['issued_at']>$now+60
            ||$proof['expires_at']<=$now||$proof['expires_at']-$proof['issued_at']!==self::TTL
            ||!is_string($proof['origin'])||!hash_equals($this->app->baseUrl(),$proof['origin'])) return null;
        return $proof['analytics']?'analytics':'necessary';
    }

    private function key(): string
    {
        $key=$this->app->config['secret_key']??null;
        if (!is_string($key)||strlen($key)!==32) throw new \RuntimeException('Cookie choices require the preserved application key.');
        return $key;
    }

    private function cookie(string $value,int $expires): void
    {
        setcookie(self::COOKIE,$value,['expires'=>$expires,'path'=>'/','secure'=>str_starts_with($this->app->baseUrl(),'https://'),
            'httponly'=>true,'samesite'=>'Lax']);
    }
}
