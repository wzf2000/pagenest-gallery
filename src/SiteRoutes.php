<?php
declare(strict_types=1);

namespace Gallery;

/** Configurable viewer routes. Storage/API paths and authorization are never renamed. */
final class SiteRoutes
{
    private static ?\WeakMap $cache = null;
    private const KINDS = ['image', 'album', 'user'];
    private const RESERVED = ['api','auth','assets','media','profile-media','brand-assets','upload','uploads','upload-plugin',
        'login','signup','logout','account','settings','manage','mine','albums','smart-albums','smart-album','timeline','map','trash','shares','s','drop','modules','explore','search','tag','tags',
        'category','categories','page','pages','plugin','json','api-v1','oembed','consent','favicon.ico','robots.txt','feed.xml',
        'image','album','user','embed','system','admin','health','metrics','favicon'];

    public function __construct(private readonly App $app) {}

    private function defaults(): array
    {
        return ['routes'=>['image'=>'image','album'=>'album','user'=>'user','seo'=>false],
            'languages'=>['enabled'=>false,'default'=>'zh-CN','automatic'=>false],
            'aliases'=>['image'=>['image'],'album'=>['album'],'user'=>['user']], 'configuration_valid'=>true];
    }

    public function state(): array
    {
        self::$cache ??= new \WeakMap();
        if (isset(self::$cache[$this->app])) return self::$cache[$this->app];
        $state = $this->defaults();
        $query = $this->app->db->prepare('SELECT value FROM site_settings WHERE name=?');
        try {
            foreach (['routes','languages','aliases'] as $kind) {
                $query->execute(['pro.presentation.'.$kind]); $value = $query->fetchColumn();
                if ($value !== false) {
                    $decoded = json_decode((string)$value, true, 16, JSON_THROW_ON_ERROR);
                    if (!is_array($decoded) || array_is_list($decoded)) throw new \RuntimeException();
                    $state[$kind] = $decoded;
                }
            }
            $this->validate($state);
        } catch (\Throwable) {
            // Malformed optional customization cannot reinterpret arbitrary paths.
            // The ordinary canonical routes and the repair UI remain available.
            $state = $this->defaults(); $state['configuration_valid'] = false;
        }
        return self::$cache[$this->app] = $state;
    }

    private function validate(array $state): void
    {
        $routes = $state['routes']; $languages = $state['languages']; $aliases = $state['aliases'];
        if (array_diff(array_keys($routes), ['image','album','user','seo']) || count($routes)!==4 || !is_bool($routes['seo']??null)) throw new HttpError(422,'页面路由配置无效');
        if (array_diff(array_keys($languages), ['enabled','default','automatic']) || count($languages)!==3
            || !is_bool($languages['enabled']??null) || !is_bool($languages['automatic']??null)
            || !in_array($languages['default']??null, ['zh-CN','en'], true)) throw new HttpError(422,'语言配置无效');
        if (array_diff(array_keys($aliases), self::KINDS) || count($aliases)!==3) throw new HttpError(422,'历史页面路由配置无效');
        $claimed = [];
        foreach (self::KINDS as $kind) {
            $prefix = $routes[$kind]??null;
            $this->validatePrefix($prefix, $kind);
            $values = $aliases[$kind]??null;
            if (!is_array($values) || !array_is_list($values) || count($values)<1 || count($values)>12
                || !in_array($kind, $values, true) || !in_array($prefix, $values, true)) throw new HttpError(422,'历史页面路由配置无效');
            foreach ($values as $value) {
                $this->validatePrefix($value, $kind);
                if (isset($claimed[$value]) && $claimed[$value]!==$kind) throw new HttpError(422,'页面路由不能相互占用');
                $claimed[$value] = $kind;
            }
            if (count(array_unique($values))!==count($values)) throw new HttpError(422,'历史页面路由不能重复');
        }
    }

    private function validatePrefix(mixed $prefix, string $kind): void
    {
        if (!is_string($prefix) || !preg_match('/^[a-z][a-z0-9-]{0,31}$/D', $prefix)
            || (in_array($prefix,self::RESERVED,true) && $prefix!==$kind)) {
            throw new HttpError(422,'路由前缀需为1–32位小写字母、数字或短横线，且不能占用系统路径');
        }
    }

    public function publicState(): array
    {
        $state = $this->state();
        return ['routes'=>$state['routes'], 'aliases'=>$state['aliases'],
            'languages'=>$state['languages']+['supported'=>['zh-CN','en']],
            'language'=>(new LanguagePreferences($this->app))->current(),
            'language_preference'=>(new LanguagePreferences($this->app))->preference()];
    }

    public function update(array $input): array
    {
        if ($input===[] || array_diff(array_keys($input), ['routes','languages'])) throw new HttpError(422,'请提供路由或语言设置');
        foreach ($input as $value) if (!is_array($value) || array_is_list($value)) throw new HttpError(422,'展示设置格式无效');
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            self::$cache ??= new \WeakMap(); unset(self::$cache[$this->app]);
            $state = $this->state();
            foreach (['routes','languages'] as $kind) if (isset($input[$kind])) $state[$kind] = array_replace($state[$kind],$input[$kind]);
            foreach (self::KINDS as $kind) {
                $value = $state['routes'][$kind]??null;
                $this->validatePrefix($value,$kind);
                if (!in_array($value,$state['aliases'][$kind],true)) $state['aliases'][$kind][]=$value;
            }
            $state['configuration_valid']=true; $this->validate($state);
            $save = $this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
            foreach (['routes','languages','aliases'] as $kind) $save->execute(['pro.presentation.'.$kind,json_encode($state[$kind],JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)]);
            $this->app->db->exec('COMMIT'); unset(self::$cache[$this->app]);
        } catch (\Throwable $error) {
            $this->app->db->exec('ROLLBACK'); unset(self::$cache[$this->app]); throw $error;
        }
        return $this->publicState();
    }

    /** Return canonical paths only for recognized, well-formed viewer URLs. */
    public function normalize(string $path): string
    {
        if (strlen($path)>2048 || preg_match('/[\\\\\x00-\x20\x7f]/',$path) || preg_match('/%(?:25)*(?:2f|5c|00)/i',$path)) return $path;
        if (!preg_match('#^/([a-z][a-z0-9-]{0,31})/([^/]+)(?:/([^/]+))?$#D',$path,$match)) return $path;
        $state=$this->state();
        foreach (self::KINDS as $kind) {
            if (!in_array($match[1],$state['aliases'][$kind],true)) continue;
            if ($kind==='user') {
                if (!preg_match('/^[A-Za-z0-9_-]{3,32}$/D',$match[2]) || (isset($match[3])&&$match[3]!=='albums')) return $path;
                return '/user/'.$match[2].(isset($match[3])?'/albums':'');
            }
            if (!preg_match('/^[a-f0-9]{20}$/D',$match[2])) return $path;
            if (isset($match[3])) {
                $slug=rawurldecode($match[3]);
                if (strlen($slug)>400 || !mb_check_encoding($slug,'UTF-8') || preg_match('/[\\\\\/\x00-\x20\x7f]/',$slug)) return $path;
            }
            return '/'.$kind.'/'.$match[2];
        }
        return $path;
    }

    public function viewer(string $kind, string $id, string $title=''): string
    {
        if (!in_array($kind,self::KINDS,true) || !preg_match($kind==='user'?'/^[A-Za-z0-9_-]{3,32}$/D':'/^[a-f0-9]{20}$/D',$id)) throw new \InvalidArgumentException('Invalid viewer identity.');
        $routes=$this->state()['routes']; $path='/'.$routes[$kind].'/'.rawurlencode($id);
        if ($kind!=='user' && $routes['seo'] && $title!=='') $path.='/'.rawurlencode(self::slug($title,$kind));
        return $path;
    }

    private static function slug(string $title,string $fallback): string
    {
        $title=mb_strtolower(mb_substr($title,0,120,'UTF-8'),'UTF-8');
        $slug=trim((string)preg_replace('/[^\p{L}\p{N}]+/u','-',$title),'-');
        return $slug!==''?mb_substr($slug,0,80,'UTF-8'):$fallback;
    }

    private function visibleRecord(string $kind,string $identity): ?array
    {
        if (($kind==='user'&&!($this->app->features['accounts']??false)) || ($kind==='album'&&!($this->app->features['albums']??false))) return null;
        $table=$kind==='image'?'images':($kind==='album'?'albums':'users');
        $column=$kind==='user'?'username':'id';
        $query=$this->app->db->prepare('SELECT * FROM '.$table.' WHERE '.$column.'=?');$query->execute([$identity]);$row=$query->fetch();
        if (!$row) return null;
        $visible=match($kind) {'image'=>$this->app->imageVisible($row),'album'=>$this->app->albumVisible($row),default=>(new MediaPolicy($this->app))->profileVisible($row)};
        return $visible?$row:null;
    }

    /** Call after the private-site and consent gates. No private title is disclosed in Location. */
    public function redirectIfNeeded(string $method,string $rawPath,string $canonicalPath): bool
    {
        if (!in_array($method,['GET','HEAD'],true) || !preg_match('#^/(image|album|user)/([A-Za-z0-9_-]+)(/albums)?$#D',$canonicalPath,$match)) return false;
        if (($match[1]!=='user' && !preg_match('/^[a-f0-9]{20}$/D',$match[2])) || ($match[1]!=='user' && isset($match[3]))) return false;
        $row=$this->visibleRecord($match[1],$match[2]);if ($row===null) return false;
        $wanted=$this->viewer($match[1],$match[1]==='user'?$row['username']:$row['id'],$row['title']??'').($match[3]??'');
        if ($rawPath===$wanted) return false;
        $query=$_SERVER['QUERY_STRING']??'';
        if (preg_match('/[\r\n]/',$query)) throw new HttpError(400,'查询参数无效');
        header('Location: '.$wanted.($query!==''?'?'.$query:''),true,301);return true;
    }

    public function preferredPath(string $value,?string $title=null): string
    {
        $absolute=str_starts_with($value,$this->app->baseUrl().'/');
        $local=$absolute?substr($value,strlen($this->app->baseUrl())):$value;
        if (!str_starts_with($local,'/') || str_starts_with($local,'//') || preg_match('/[\\\\\x00-\x20\x7f]/',$local)) return $value;
        $parts=parse_url($local);if ($parts===false || isset($parts['host']) || isset($parts['scheme'])) return $value;
        $path=$parts['path']??'';$canonical=$this->normalize($path);
        if (!preg_match('#^/(image|album|user)/([A-Za-z0-9_-]+)(/albums)?$#D',$canonical,$match)) return $value;
        if ($match[1]!=='user' && (!preg_match('/^[a-f0-9]{20}$/D',$match[2]) || isset($match[3]))) return $value;
        if ($title===null && $match[1]!=='user' && $this->state()['routes']['seo']) {
            $row=$this->visibleRecord($match[1],$match[2]);$title=$row['title']??'';
        }
        $wanted=$this->viewer($match[1],$match[2],$title??'').($match[3]??'');
        return ($absolute?$this->app->baseUrl():'').$wanted.(isset($parts['query'])?'?'.$parts['query']:'').(isset($parts['fragment'])?'#'.$parts['fragment']:'');
    }

    /** Rewrite only named application URL fields, never raw user text or storage URLs. */
    public function rewritePayload(array $body): array
    {
        foreach ($body as $key=>$value) {
            if (is_array($value)) $body[$key]=$this->rewritePayload($value);
            elseif (is_string($value) && in_array($key,['url','url_viewer','profile_url'],true)) {
                $title=is_string($body['title']??null)?$body['title']:null;
                $body[$key]=$this->preferredPath($value,$title);
            }
        }
        return $body;
    }
}
