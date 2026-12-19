<?php
declare(strict_types=1);

namespace Gallery;

/** Safe banners and an explicit, signed first-party analytics choice. */
final class SitePresentation
{
    private const SETTING = 'site.display';
    private const COOKIE = 'gallery_cookie_choice';
    private const TTL = 30 * 86400;
    public const ACCENT_PRESETS = [
        'forest' => [
            'label' => '森林松针',
            'hex' => '#2f6f4e',
            'hover' => '#23553b',
            'tint' => '#e8f0ec',
            'dark' => '#7cb897',
            'dark_hover' => '#9ccab0',
            'dark_tint' => '#21332a',
            'dark_ink' => '#0f1a14',
        ],
        'terracotta' => [
            'label' => '暖陶土红',
            'hex' => '#b85a3a',
            'hover' => '#94462c',
            'tint' => '#f7ece8',
            'dark' => '#e19175',
            'dark_hover' => '#ecb09b',
            'dark_tint' => '#36221c',
            'dark_ink' => '#1a100c',
        ],
        'slate' => [
            'label' => '深岩板灰',
            'hex' => '#3b556e',
            'hover' => '#2c4155',
            'tint' => '#e9eef2',
            'dark' => '#8eaac5',
            'dark_hover' => '#aec3d7',
            'dark_tint' => '#202b35',
            'dark_ink' => '#0e161d',
        ],
        'olive' => [
            'label' => '苔藓橄榄',
            'hex' => '#5a6b3f',
            'hover' => '#455330',
            'tint' => '#edf0e8',
            'dark' => '#a5b584',
            'dark_hover' => '#bcc9a2',
            'dark_tint' => '#293020',
            'dark_ink' => '#14190e',
        ],
        'plum' => [
            'label' => '墨李紫',
            'hex' => '#6b4c7a',
            'hover' => '#52395f',
            'tint' => '#f0ebf3',
            'dark' => '#b797c6',
            'dark_hover' => '#cbb3d7',
            'dark_tint' => '#2f2435',
            'dark_ink' => '#17101b',
        ],
    ];
    private ?array $loaded = null;

    public function __construct(private readonly App $app) {}

    public static function defaults(): array
    {
        return ['top_banner'=>'','bottom_banner'=>'','cookie_notice_enabled'=>false,
            'cookie_title'=>'Cookie 使用选择','cookie_text'=>'本站使用必要 Cookie 保存登录和访问确认。可选的访问统计仅在你明确同意后启用。',
            'analytics_enabled'=>false,'analytics_provider'=>'none','analytics_endpoint'=>'',
            'analytics_site_id'=>'','analytics_domain'=>'','theme_accent'=>'forest','version'=>str_repeat('0',32)];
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
            if (!is_array($data)||array_is_list($data)) throw new \RuntimeException();
            // Gracefully accept legacy records written before theme_accent existed.
            if (!array_key_exists('theme_accent',$data) && array_key_exists('version',$data)) {
                $withAccent = [];
                foreach (self::defaults() as $k => $v) {
                    if ($k === 'theme_accent') $withAccent[$k] = 'forest';
                    elseif (array_key_exists($k, $data)) $withAccent[$k] = $data[$k];
                }
                if (array_keys($withAccent) === array_keys(self::defaults())) {
                    $data = $withAccent;
                }
            }
            if (array_keys($data)!==array_keys(self::defaults())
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
        if (array_key_exists('theme_accent', $input) && is_string($input['theme_accent'])) {
            $input['theme_accent'] = strtolower(trim($input['theme_accent']));
        }
        $current=$this->settings();
        if (($current['unavailable']??false)&&count($input)!==count($allowed)) throw new HttpError(422,'展示设置已损坏，请完整填写后保存');
        $next=array_replace($allowed,array_intersect_key($current,$allowed),$input);
        self::validate($next);
        // Consent follows its disclosure and analytics scope. Unrelated banners,
        // brand accent theme, and idempotent saves must not repeatedly discard a user's choice.
        $consentFields = array_diff_key($allowed, ['top_banner'=>true, 'bottom_banner'=>true, 'theme_accent'=>true]);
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
        self::validateAccent($data['theme_accent']);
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

    public static function validateAccent(mixed $value): string
    {
        if (!is_string($value)) {
            throw new HttpError(422, '品牌主色需为预设名称或 #RRGGBB 十六进制色值');
        }
        $normalized = strtolower(trim($value));
        if (isset(self::ACCENT_PRESETS[$normalized])) {
            return $normalized;
        }
        if (!preg_match('/^#[0-9a-f]{6}$/D', $normalized)) {
            throw new HttpError(422, '品牌主色需为预设名称或 #RRGGBB 十六进制色值');
        }
        $ratio = self::contrastRatio($normalized, '#ffffff');
        if ($ratio < 4.5) {
            throw new HttpError(
                422,
                '自定义主色与白色文字的对比度需达到 WCAG AA（至少 4.5:1），当前仅为 '
                . number_format($ratio, 2) . ':1，请选择更深的颜色'
            );
        }
        return $normalized;
    }

    public static function resolveAccent(mixed $value): array
    {
        $normalized = is_string($value) ? strtolower(trim($value)) : 'forest';
        if (isset(self::ACCENT_PRESETS[$normalized])) {
            $preset = self::ACCENT_PRESETS[$normalized];
            return [
                'value' => $normalized,
                'preset' => $normalized,
                'is_custom' => false,
                'label' => $preset['label'],
                'hex' => $preset['hex'],
                'hover' => $preset['hover'],
                'tint' => $preset['tint'],
                'ink' => '#ffffff',
                'dark' => $preset['dark'],
                'dark_hover' => $preset['dark_hover'],
                'dark_tint' => $preset['dark_tint'],
                'dark_ink' => $preset['dark_ink'],
                'contrast_ratio' => round(self::contrastRatio($preset['hex'], '#ffffff'), 2),
                'presets' => self::presetList(),
            ];
        }
        if (preg_match('/^#[0-9a-f]{6}$/D', $normalized) && self::contrastRatio($normalized, '#ffffff') >= 4.5) {
            $hover = self::mixHex($normalized, '#000000', 0.22);
            $tint = self::mixHex('#ffffff', $normalized, 0.11);
            $dark = $normalized;
            for ($step = 0; $step < 18; $step++) {
                $candidate = self::mixHex($normalized, '#ffffff', 0.30 + ($step * 0.03));
                $dark = $candidate;
                if (self::contrastRatio($candidate, '#141816') >= 5.2) {
                    break;
                }
            }
            $darkHover = self::mixHex($dark, '#ffffff', 0.22);
            $darkTint = self::mixHex('#1b211e', $dark, 0.22);
            $darkInk = self::contrastRatio($dark, '#111613') >= self::contrastRatio($dark, '#ffffff')
                ? '#111613'
                : '#ffffff';
            return [
                'value' => $normalized,
                'preset' => 'custom',
                'is_custom' => true,
                'label' => '自定义主色',
                'hex' => $normalized,
                'hover' => $hover,
                'tint' => $tint,
                'ink' => '#ffffff',
                'dark' => $dark,
                'dark_hover' => $darkHover,
                'dark_tint' => $darkTint,
                'dark_ink' => $darkInk,
                'contrast_ratio' => round(self::contrastRatio($normalized, '#ffffff'), 2),
                'presets' => self::presetList(),
            ];
        }
        return self::resolveAccent('forest');
    }

    public static function presetList(): array
    {
        $list = [];
        foreach (self::ACCENT_PRESETS as $id => $preset) {
            $list[] = [
                'id' => $id,
                'label' => $preset['label'],
                'hex' => $preset['hex'],
                'hover' => $preset['hover'],
                'tint' => $preset['tint'],
                'dark' => $preset['dark'],
                'dark_hover' => $preset['dark_hover'],
                'dark_tint' => $preset['dark_tint'],
                'dark_ink' => $preset['dark_ink'],
                'contrast_ratio' => round(self::contrastRatio($preset['hex'], '#ffffff'), 2),
            ];
        }
        return $list;
    }

    public static function themeCss(array $accent): string
    {
        $hex = $accent['hex'];
        $hover = $accent['hover'];
        $tint = $accent['tint'];
        $ink = $accent['ink'];
        $dark = $accent['dark'];
        $darkHover = $accent['dark_hover'];
        $darkTint = $accent['dark_tint'];
        $darkInk = $accent['dark_ink'];
        foreach ([$hex, $hover, $tint, $ink, $dark, $darkHover, $darkTint, $darkInk] as $token) {
            if (!is_string($token) || !preg_match('/^#[0-9a-f]{6}$/D', $token)) {
                return '';
            }
        }
        return ":root{--pg-accent:{$hex};--pg-accent-hover:{$hover};--pg-accent-tint:{$tint};--pg-accent-dark:{$dark};--pg-accent-ink:{$ink};--accent:{$hex};--accent-hover:{$hover};}\n"
            . ":root[data-theme=\"dark\"]{--pg-accent:{$dark};--pg-accent-hover:{$darkHover};--pg-accent-tint:{$darkTint};--pg-accent-dark:{$dark};--pg-accent-ink:{$darkInk};--accent:{$dark};--accent-hover:{$darkHover};}\n"
            . "@media (prefers-color-scheme: dark){:root:not([data-theme=\"light\"]){--pg-accent:{$dark};--pg-accent-hover:{$darkHover};--pg-accent-tint:{$darkTint};--pg-accent-dark:{$dark};--pg-accent-ink:{$darkInk};--accent:{$dark};--accent-hover:{$darkHover};}}\n";
    }

    public function themeAccent(): array
    {
        $settings = $this->settings();
        if (($settings['unavailable'] ?? false) === true) {
            return self::resolveAccent('forest');
        }
        return self::resolveAccent($settings['theme_accent'] ?? 'forest');
    }

    private static function srgbChannelToLinear(int $channel): float
    {
        $s = $channel / 255.0;
        return $s <= 0.03928 ? $s / 12.92 : pow(($s + 0.055) / 1.055, 2.4);
    }

    public static function relativeLuminance(string $hex): float
    {
        $r = (int) hexdec(substr($hex, 1, 2));
        $g = (int) hexdec(substr($hex, 3, 2));
        $b = (int) hexdec(substr($hex, 5, 2));
        return 0.2126 * self::srgbChannelToLinear($r)
            + 0.7152 * self::srgbChannelToLinear($g)
            + 0.0722 * self::srgbChannelToLinear($b);
    }

    public static function contrastRatio(string $hexA, string $hexB): float
    {
        $l1 = self::relativeLuminance($hexA);
        $l2 = self::relativeLuminance($hexB);
        return (max($l1, $l2) + 0.05) / (min($l1, $l2) + 0.05);
    }

    private static function mixHex(string $hexA, string $hexB, float $ratioB): string
    {
        $t = max(0.0, min(1.0, $ratioB));
        $rA = (int) hexdec(substr($hexA, 1, 2));
        $gA = (int) hexdec(substr($hexA, 3, 2));
        $bA = (int) hexdec(substr($hexA, 5, 2));
        $rB = (int) hexdec(substr($hexB, 1, 2));
        $gB = (int) hexdec(substr($hexB, 3, 2));
        $bB = (int) hexdec(substr($hexB, 5, 2));
        $r = max(0, min(255, (int) round($rA + ($rB - $rA) * $t)));
        $g = max(0, min(255, (int) round($gA + ($gB - $gA) * $t)));
        $b = max(0, min(255, (int) round($bA + ($bB - $bA) * $t)));
        return sprintf('#%02x%02x%02x', $r, $g, $b);
    }

    public function publicState(): array
    {
        $settings=$this->settings(); $choice=$this->choice();
        $enabled=$settings['analytics_enabled']&&$settings['analytics_provider']!=='none';
        $accent=$this->themeAccent();
        return ['banners'=>['top_html'=>$settings['top_banner']===''?'':PageContent::render($settings['top_banner'],'markdown'),
                'bottom_html'=>$settings['bottom_banner']===''?'':PageContent::render($settings['bottom_banner'],'markdown')],
            'cookie_notice'=>['enabled'=>$settings['cookie_notice_enabled']||$enabled,'title'=>$settings['cookie_title'],'text'=>$settings['cookie_text'],
                'version'=>$settings['version'],'choice'=>$choice,'analytics_accepted'=>$choice==='analytics'&&$enabled,'expires_in_days'=>30],
            'analytics'=>['enabled'=>$enabled,'provider'=>$enabled?$settings['analytics_provider']:'none',
                'endpoint'=>$enabled?$settings['analytics_endpoint']:'','site_id'=>$enabled?$settings['analytics_site_id']:'',
                'domain'=>$enabled?$settings['analytics_domain']:''],
            'theme_accent'=>$accent['value'],
            'theme_accent_meta'=>$accent,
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
