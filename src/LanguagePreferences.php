<?php
declare(strict_types=1);
namespace Gallery;

/** Presentation language only: the cookie never grants account/content permissions. */
final class LanguagePreferences
{
    public function __construct(private readonly App $app) {}

    public function preference(): string
    {
        $settings = (new SiteRoutes($this->app))->state()['languages'];
        if (!$settings['enabled']) return 'zh-CN';
        $cookie = $_COOKIE['gallery_language'] ?? null;
        if (is_string($cookie) && in_array($cookie, ['zh-CN', 'en'], true)) return $cookie;
        return $settings['automatic'] ? 'auto' : $settings['default'];
    }

    public function current(): string
    {
        $settings=(new SiteRoutes($this->app))->state()['languages'];
        if (!$settings['enabled']) return 'zh-CN';
        $cookie=$_COOKIE['gallery_language']??null;
        if (is_string($cookie)&&in_array($cookie,['zh-CN','en'],true)) return $cookie;
        if (!$settings['automatic']) return $settings['default'];
        $header=$_SERVER['HTTP_ACCEPT_LANGUAGE']??'';
        if (!is_string($header)||strlen($header)>1024) return $settings['default'];
        $choices=[];
        foreach (array_slice(explode(',',$header),0,20) as $index=>$part) {
            if (!preg_match('/^\s*([a-z]{2,3}(?:-[a-z0-9]{2,8})*|\*)(?:\s*;\s*q=(0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?\s*$/iD',$part,$match)) continue;
            $q=isset($match[2])?(float)$match[2]:1.0;if ($q<=0) continue;
            $language=strtolower(explode('-',$match[1])[0]);
            if ($language==='en'||$language==='zh') $choices[]=['value'=>$language==='en'?'en':'zh-CN','q'=>$q,'order'=>$index];
        }
        usort($choices,static fn(array$a,array$b):int=>($b['q']<=>$a['q'])?:($a['order']<=>$b['order']));
        return $choices[0]['value']??$settings['default'];
    }

    public function choose(array $input): array
    {
        if (array_keys($input)!==['language'] || !in_array($input['language'],['zh-CN','en','auto'],true)) throw new HttpError(422,'请选择受支持的界面语言');
        $settings=(new SiteRoutes($this->app))->state()['languages'];
        if (!$settings['enabled']) throw new HttpError(409,'站点尚未启用语言选择');
        if ($input['language']==='auto'&&!$settings['automatic']) throw new HttpError(422,'站点尚未启用浏览器自动语言');
        $remove=$input['language']==='auto';
        setcookie('gallery_language',$remove?'':$input['language'],['expires'=>$remove?time()-3600:time()+31536000,'path'=>'/',
            'secure'=>str_starts_with($this->app->baseUrl(),'https://'),'httponly'=>true,'samesite'=>'Lax']);
        if ($remove) unset($_COOKIE['gallery_language']);else $_COOKIE['gallery_language']=$input['language'];
        header('Content-Language: '.$this->current());
        return (new SiteRoutes($this->app))->publicState();
    }

    public function headers(): void
    {
        header('Content-Language: '.$this->current());
        header('Vary: Accept-Language, Cookie',false);
    }
}
