<?php
declare(strict_types=1);

namespace Gallery;

/** Fixed-host GitHub identity exchange; tokens are never persisted or returned. */
class GitHubClient
{
    public function __construct(private readonly array $config, private readonly mixed $transport = null)
    {
    }

    public function identity(string $code, string $verifier, string $redirect): array
    {
        $token = $this->request('https://github.com/login/oauth/access_token', [
            'client_id' => $this->config['client_id'], 'client_secret' => $this->config['client_secret'],
            'code' => $code, 'redirect_uri' => $redirect, 'code_verifier' => $verifier,
        ]);
        $access = $token['access_token'] ?? null;
        if (!is_string($access) || $access === '' || strlen($access) > 4096 || preg_match('/[\x00-\x20\x7f]/', $access)) {
            throw new HttpError(502, 'GitHub 授权交换失败，请重试');
        }
        $user = $this->request('https://api.github.com/user', null, $access);
        $providerId = $user['id'] ?? null;
        if ((!is_int($providerId) && !is_string($providerId)) || !preg_match('/^[1-9][0-9]{0,19}$/D', (string) $providerId)
            || !is_string($user['login'] ?? null) || !preg_match('/^[A-Za-z0-9-]{1,39}$/D', $user['login'])) {
            throw new HttpError(502, 'GitHub 未返回有效身份，请重试');
        }
        $emails = $this->request('https://api.github.com/user/emails', null, $access);
        $verified = [];
        foreach ($emails as $item) {
            if (is_array($item) && ($item['verified'] ?? false) === true && is_string($item['email'] ?? null)
                && strlen($item['email']) <= 254 && filter_var($item['email'], FILTER_VALIDATE_EMAIL)) {
                $verified[] = ['email' => strtolower($item['email']), 'primary' => ($item['primary'] ?? false) === true];
            }
        }
        usort($verified, static fn (array $a, array $b): int => (int) $b['primary'] <=> (int) $a['primary']);
        if ($verified === []) throw new HttpError(422, 'GitHub 账号需要至少一个已验证邮箱');
        $name = is_string($user['name'] ?? null) ? trim($user['name']) : '';
        if (!mb_check_encoding($name, 'UTF-8') || preg_match('/\p{Cc}/u', $name)) $name = '';
        return ['id' => (string) $providerId, 'login' => $user['login'], 'email' => $verified[0]['email'], 'display_name' => mb_substr($name, 0, 80)];
    }

    protected function request(string $url, ?array $form = null, ?string $token = null): array
    {
        // A transport may only be injected by trusted PHP test code, never HTTP input or environment.
        if ($this->transport !== null) return ($this->transport)($url, $form, $token);
        if (!function_exists('curl_init')) throw new HttpError(503, '服务器缺少 GitHub 登录所需的 cURL 扩展');
        $handle = curl_init($url); $payload = ''; $tooLarge = false;
        $headers = ['Accept: application/json', 'User-Agent: Gallery-Replacement', 'X-GitHub-Api-Version: 2022-11-28'];
        if ($token !== null) $headers[] = 'Authorization: Bearer ' . $token;
        curl_setopt_array($handle, [CURLOPT_HTTPHEADER => $headers, CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => 15,
            CURLOPT_FOLLOWLOCATION => false, CURLOPT_PROTOCOLS => CURLPROTO_HTTPS, CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTPS,
            CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_WRITEFUNCTION => static function ($curl, string $chunk) use (&$payload, &$tooLarge): int {
                if (strlen($payload) + strlen($chunk) > 1024 * 1024) { $tooLarge = true; return 0; }
                $payload .= $chunk; return strlen($chunk);
            },
        ]);
        if ($form !== null) curl_setopt_array($handle, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => http_build_query($form)]);
        $ok = curl_exec($handle); $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE); curl_close($handle);
        if ($ok === false || $tooLarge || $status < 200 || $status >= 300) throw new HttpError(502, 'GitHub 服务暂时不可用，请稍后重试');
        try { $result = json_decode($payload, true, 32, JSON_THROW_ON_ERROR); } catch (\JsonException) { throw new HttpError(502, 'GitHub 返回数据无效'); }
        if (!is_array($result) || isset($result['error'])) throw new HttpError(502, 'GitHub 授权未成功，请重试');
        return $result;
    }
}
