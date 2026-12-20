<?php
declare(strict_types=1);

namespace Gallery;

/** A versioned visitor acknowledgement. This never grants account or media access. */
final class AccessConsent
{
    private const SETTING = 'access.consent';
    private const COOKIE = 'gallery_consent';
    private const TTL = 30 * 86400;
    private ?array $loaded = null;

    public function __construct(private readonly App $app) {}

    public function settings(): array
    {
        if ($this->loaded !== null) return $this->loaded;
        $default = self::defaults();
        $q = $this->app->db->prepare('SELECT value FROM site_settings WHERE name=?');
        $q->execute([self::SETTING]); $raw = $q->fetchColumn(); $q->closeCursor();
        if ($raw === false) return $this->loaded = $default;
        try {
            if (!is_string($raw) || strlen($raw) > 65536) throw new \RuntimeException('Invalid consent settings.');
            $data = json_decode($raw, true, 8, JSON_THROW_ON_ERROR);
            if (!is_array($data) || array_is_list($data) || array_diff(array_keys($data), array_keys($default))
                || count($data) !== count($default) || !is_bool($data['enabled'])
                || !is_int($data['min_age']) || $data['min_age'] < 13 || $data['min_age'] > 99
                || !self::textValid($data['title'], 120, false) || !self::textValid($data['text'], 10000, true)
                || !is_string($data['version']) || !preg_match('/^[a-f0-9]{32}$/D', $data['version'])) {
                throw new \RuntimeException('Invalid consent settings.');
            }
            return $this->loaded = $data;
        } catch (\Throwable) {
            // A damaged enabled-policy record must not silently expose content.
            throw new HttpError(503, '访问确认设置暂不可用，请联系站点管理员');
        }
    }

    public function publicState(): array
    {
        try { return $this->settings() + ['accepted'=>$this->accepted(), 'expires_in_days'=>30]; }
        catch (HttpError $error) {
            if ($error->status !== 503) throw $error;
            // Keep recovery/admin HTML bootstrappable without admitting content.
            return ['enabled'=>true,'min_age'=>18,'title'=>'访问确认暂不可用',
                'text'=>'请联系站点管理员修复访问确认设置。','version'=>'unavailable',
                'accepted'=>false,'expires_in_days'=>30,'unavailable'=>true];
        }
    }

    public function update(array $input): array
    {
        if ($input === [] || array_diff(array_keys($input), ['enabled','min_age','title','text'])) throw new HttpError(422, '访问确认设置字段无效');
        try { $next = $this->settings(); }
        catch (HttpError $error) {
            if ($error->status !== 503) throw $error;
            if (count($input) !== 4) throw new HttpError(422, '设置已损坏，请完整填写是否启用、最低年龄、标题与说明后保存');
            $next = self::defaults();
        }
        foreach ($input as $name=>$value) {
            if ($name === 'enabled' && !is_bool($value)) throw new HttpError(422, '请选择是否启用访问确认');
            if ($name === 'min_age' && (!is_int($value) || $value < 13 || $value > 99)) throw new HttpError(422, '最低年龄需为13至99之间的整数');
            if ($name === 'title' && !self::textValid($value, 120, false)) throw new HttpError(422, '确认标题需为1至120个字符');
            if ($name === 'text' && !self::textValid($value, 10000, true)) throw new HttpError(422, '确认说明需为1至10000个字符');
            $next[$name] = $value;
        }
        $next['version'] = bin2hex(random_bytes(16));
        $q = $this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
        $q->execute([self::SETTING,json_encode($next, JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)]);
        $this->loaded = $next;
        return $this->publicState();
    }

    public function accepted(): bool
    {
        $settings = $this->settings();
        if (!$settings['enabled']) return true;
        $cookie = $_COOKIE[self::COOKIE] ?? null;
        if (!is_string($cookie) || strlen($cookie) > 2048 || !preg_match('/^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/D', $cookie, $parts)) return false;
        $expected = hash_hmac('sha256', "gallery-consent-v1\0".$parts[1], $this->key());
        if (!hash_equals($expected, $parts[2])) return false;
        $json = base64_decode(strtr($parts[1], '-_', '+/'), true);
        if (!is_string($json)) return false;
        try { $proof = json_decode($json, true, 8, JSON_THROW_ON_ERROR); }
        catch (\Throwable) { return false; }
        $now = time();
        return is_array($proof) && array_keys($proof) === ['version','issued_at','expires_at','origin']
            && is_string($proof['version']) && hash_equals($settings['version'], $proof['version'])
            && is_int($proof['issued_at']) && is_int($proof['expires_at'])
            && $proof['issued_at'] <= $now + 60 && $proof['issued_at'] > 0
            && $proof['expires_at'] > $now && $proof['expires_at'] - $proof['issued_at'] === self::TTL
            && is_string($proof['origin']) && hash_equals($this->app->baseUrl(), $proof['origin']);
    }

    public function accept(array $input): array
    {
        if (array_diff(array_keys($input), ['accept','version']) || ($input['accept'] ?? null) !== true
            || !is_string($input['version'] ?? null)) throw new HttpError(422, '请明确确认年龄与访问说明');
        $settings = $this->settings();
        if (!$settings['enabled']) return $this->publicState();
        if (!hash_equals($settings['version'], $input['version'])) throw new HttpError(409, '访问说明已更新，请重新阅读并确认');
        $now = time();
        $proof = ['version'=>$settings['version'],'issued_at'=>$now,'expires_at'=>$now+self::TTL,'origin'=>$this->app->baseUrl()];
        $encoded = rtrim(strtr(base64_encode(json_encode($proof, JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR)), '+/', '-_'), '=');
        $value = $encoded.'.'.hash_hmac('sha256', "gallery-consent-v1\0".$encoded, $this->key());
        $this->cookie($value, $now+self::TTL); $_COOKIE[self::COOKIE] = $value;
        return $this->publicState();
    }

    public function revoke(): array
    {
        $this->cookie('', time()-3600); unset($_COOKIE[self::COOKIE]);
        return $this->publicState();
    }

    /** Call after legacy media resolution and before content dispatch/private-site gating. */
    public function gate(string $method, string $path): bool
    {
        // Recovery/admin endpoints remain usable even if a damaged policy needs repair.
        if ($this->exempt($path)) return false;
        if (!$this->settings()['enabled'] || $this->accepted()) return false;
        if (in_array($method, ['GET','HEAD'], true) && !str_starts_with($path, '/api/')
            && !str_starts_with($path, '/media/') && !str_starts_with($path, '/profile-media/')
            && !preg_match('#^/s/[^/]+/media/#D', $path)
            && $path !== '/oembed' && $path !== '/json') {
            $next = $_SERVER['REQUEST_URI'] ?? '/';
            $next = AuthSession::safeNext($next, '/');
            header('Location: /consent?next='.rawurlencode($next), true, 302);
            return true;
        }
        throw new HttpError(451, '请先确认访问年龄与站点说明');
    }

    private function exempt(string $path): bool
    {
        if (in_array($path, ['/consent','/api/consent','/api/health','/api/site','/api/features','/api/session','/api/keys','/login','/signup',
            '/manifest.webmanifest','/sw.js',
            '/manage','/manage/consent','/manage/settings','/manage/invites','/manage/assets','/manage/storage','/manage/maintenance',
            '/api/language','/api/cookie-consent','/api/manage/network','/api/manage/abuse','/api/manage/presentation-routes','/api/manage/presentation','/api/manage/consent','/api/manage/settings','/api/manage/invites','/api/manage/storage','/api/manage/maintenance',
            '/api/manage/brand-assets','/api/manage/brand-assets/watermark','/api/manage/watermark'], true)) return true;
        foreach (['/assets/','/brand-assets/','/auth/','/api/auth/','/account/','/api/account/','/api/keys/','/settings/'] as $prefix) {
            if (str_starts_with($path, $prefix)) return true;
        }
        return false;
    }

    private static function textValid(mixed $value, int $maximum, bool $multiline): bool
    {
        return is_string($value) && mb_check_encoding($value, 'UTF-8') && trim($value) !== ''
            && mb_strlen($value, 'UTF-8') <= $maximum
            && !preg_match($multiline ? '/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/' : '/[\x00-\x1f\x7f]/', $value);
    }

    private static function defaults(): array
    {
        return ['enabled'=>false, 'min_age'=>18, 'title'=>'访问确认',
            'text'=>'请确认您已达到本站要求的年龄，并同意访问本站内容。', 'version'=>'disabled-v1'];
    }

    private function key(): string
    {
        $key = $this->app->config['secret_key'] ?? null;
        if (!is_string($key) || strlen($key) !== 32) throw new \RuntimeException('Consent proof requires the preserved application key.');
        return $key;
    }

    private function cookie(string $value, int $expires): void
    {
        if (!setcookie(self::COOKIE, $value, ['expires'=>$expires,'path'=>'/',
            'secure'=>str_starts_with($this->app->baseUrl(), 'https://'),'httponly'=>true,'samesite'=>'Lax'])) {
            throw new \RuntimeException('Unable to save access acknowledgement.');
        }
    }
}
