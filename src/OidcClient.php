<?php
declare(strict_types=1);

namespace Gallery;

/** Generic OpenID Connect (Authorization Code + PKCE S256) client. Tokens are never persisted or exposed. */
class OidcClient
{
    public function __construct(private readonly array $config, private readonly mixed $transport = null)
    {
    }

    public function authorizeUrl(string $redirectUri, string $state, string $codeChallenge): string
    {
        $base = (string) ($this->config['authorize_url'] ?? '');
        if (!OidcCredentials::isValidEndpointUrl($base, (bool) ($this->config['allow_http_loopback'] ?? false))) {
            throw new HttpError(503, 'OIDC 授权地址配置无效');
        }
        $sep = str_contains($base, '?') ? '&' : '?';
        $query = http_build_query([
            'response_type' => 'code',
            'client_id' => (string) $this->config['client_id'],
            'redirect_uri' => $redirectUri,
            'scope' => (string) ($this->config['scopes'] ?? 'openid profile email'),
            'state' => $state,
            'code_challenge' => $codeChallenge,
            'code_challenge_method' => 'S256',
        ], '', '&', PHP_QUERY_RFC3986);
        return $base . $sep . $query;
    }

    public function identity(string $code, string $verifier, string $redirectUri): array
    {
        $allowLoopback = (bool) ($this->config['allow_http_loopback'] ?? false);
        $tokenUrl = (string) ($this->config['token_url'] ?? '');
        $userinfoUrl = (string) ($this->config['userinfo_url'] ?? '');
        if (!OidcCredentials::isValidEndpointUrl($tokenUrl, $allowLoopback)
            || !OidcCredentials::isValidEndpointUrl($userinfoUrl, $allowLoopback)) {
            throw new HttpError(503, 'OIDC 服务端地址配置无效');
        }

        $token = $this->request($tokenUrl, [
            'grant_type' => 'authorization_code',
            'client_id' => (string) $this->config['client_id'],
            'client_secret' => (string) $this->config['client_secret'],
            'code' => $code,
            'redirect_uri' => $redirectUri,
            'code_verifier' => $verifier,
        ], null);

        $access = $token['access_token'] ?? null;
        if (!is_string($access) || $access === '' || strlen($access) > 8192 || preg_match('/[\x00-\x20\x7f]/', $access)) {
            throw new HttpError(502, 'OIDC 授权令牌交换失败，请重试');
        }

        $profile = $this->request($userinfoUrl, null, $access);
        $sub = $profile['sub'] ?? null;
        if (!is_string($sub) || $sub === '' || strlen($sub) > 255 || preg_match('/[\x00-\x1F\x7F]/', $sub)) {
            throw new HttpError(502, 'OIDC 未返回有效的用户标识 (sub)');
        }
        $email = $profile['email'] ?? null;
        if (!is_string($email) || strlen($email) > 254 || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
            throw new HttpError(422, 'OIDC 账号需要返回有效的电子邮箱');
        }
        if (array_key_exists('email_verified', $profile) && $profile['email_verified'] === false) {
            throw new HttpError(422, 'OIDC 账号邮箱尚未完成验证');
        }

        $preferred = is_string($profile['preferred_username'] ?? null) ? trim($profile['preferred_username']) : '';
        if ($preferred === '') {
            $localPart = explode('@', $email, 2)[0] ?? '';
            $preferred = $localPart !== '' ? $localPart : ('oidc_' . substr(hash('sha256', $sub), 0, 8));
        }
        $login = preg_replace('/[^A-Za-z0-9_.-]/', '_', $preferred) ?: 'oidc_user';
        $login = substr($login, 0, 64);

        $displayName = is_string($profile['name'] ?? null) ? trim($profile['name']) : '';
        if (!mb_check_encoding($displayName, 'UTF-8') || preg_match('/\p{Cc}/u', $displayName)) {
            $displayName = '';
        }

        return [
            'id' => $sub,
            'login' => $login,
            'email' => strtolower($email),
            'display_name' => mb_substr($displayName, 0, 80, 'UTF-8'),
        ];
    }

    protected function request(string $url, ?array $form = null, ?string $token = null): array
    {
        if ($this->transport !== null) {
            return ($this->transport)($url, $form, $token);
        }
        if (!function_exists('curl_init')) {
            throw new HttpError(503, '服务器缺少 OIDC 登录所需的 cURL 扩展');
        }
        $allowLoopback = (bool) ($this->config['allow_http_loopback'] ?? false);
        $scheme = strtolower((string) parse_url($url, PHP_URL_SCHEME));
        $isHttps = $scheme === 'https';

        $handle = curl_init($url);
        $payload = '';
        $tooLarge = false;
        $headers = ['Accept: application/json', 'User-Agent: PageNest-Gallery-OIDC/3.2'];
        if ($token !== null) {
            $headers[] = 'Authorization: Bearer ' . $token;
        }
        $options = [
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => 15,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS => ($allowLoopback && !$isHttps) ? (CURLPROTO_HTTP | CURLPROTO_HTTPS) : CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => ($allowLoopback && !$isHttps) ? (CURLPROTO_HTTP | CURLPROTO_HTTPS) : CURLPROTO_HTTPS,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_PROXY => '',
            CURLOPT_NOPROXY => '*',
            CURLOPT_WRITEFUNCTION => static function ($curl, string $chunk) use (&$payload, &$tooLarge): int {
                if (strlen($payload) + strlen($chunk) > 1024 * 1024) {
                    $tooLarge = true;
                    return 0;
                }
                $payload .= $chunk;
                return strlen($chunk);
            },
        ];
        if ($form !== null) {
            $options[CURLOPT_POST] = true;
            $options[CURLOPT_POSTFIELDS] = http_build_query($form);
            $headers[] = 'Content-Type: application/x-www-form-urlencoded';
            $options[CURLOPT_HTTPHEADER] = $headers;
        }
        curl_setopt_array($handle, $options);
        $ok = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE);
        curl_close($handle);
        if ($ok === false || $tooLarge || $status < 200 || $status >= 300) {
            throw new HttpError(502, 'OIDC 服务暂时不可用，请稍后重试');
        }
        try {
            $result = json_decode($payload, true, 32, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new HttpError(502, 'OIDC 返回数据无效');
        }
        if (!is_array($result) || isset($result['error'])) {
            throw new HttpError(502, 'OIDC 授权未成功，请重试');
        }
        return $result;
    }
}
