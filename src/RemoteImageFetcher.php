<?php
declare(strict_types=1);

namespace Gallery;

use Closure;

/**
 * Bounded public-web downloads, never an arbitrary internal HTTP client.
 * References: OWASP SSRF Prevention Cheat Sheet; libcurl CURLOPT_RESOLVE and
 * CURLOPT_PROTOCOLS documentation. Transport/resolver injection is PHP-only for
 * isolated tests; the web module never accepts either from request or config.
 */
final class RemoteImageFetcher
{
    private const MAX_REDIRECTS = 3;
    private const TIMEOUT_SECONDS = 15;

    public function __construct(
        private readonly string $incomingDirectory,
        private readonly int $maximumBytes = 10_485_760,
        private readonly ?Closure $resolver = null,
        private readonly ?Closure $transport = null,
    ) {
        if ($maximumBytes < 1 || $maximumBytes > 10_485_760 || !str_starts_with($incomingDirectory, '/')) {
            throw new \InvalidArgumentException('Invalid remote upload limits.');
        }
    }

    /** Caller owns and must remove the returned managed temporary path. */
    public function fetch(string $url): array
    {
        $deadline = microtime(true) + self::TIMEOUT_SECONDS;
        $target = self::target($url);
        if (!is_dir($this->incomingDirectory)
            && !mkdir($this->incomingDirectory, 0700, true) && !is_dir($this->incomingDirectory)) {
            throw new \RuntimeException('Unable to create incoming media directory.');
        }
        $path = tempnam($this->incomingDirectory, 'remote-');
        if ($path === false) {
            throw new \RuntimeException('Unable to create incoming media file.');
        }
        chmod($path, 0600);
        $handle = fopen($path, 'w+b');
        if ($handle === false) {
            @unlink($path);
            throw new \RuntimeException('Unable to open incoming media file.');
        }
        $complete = false;
        $totalBytes = 0;
        try {
            for ($redirects = 0; ; $redirects++) {
                $this->remaining($deadline);
                $addresses = $target['literal'] ? [$target['host']]
                    : ($this->resolver !== null
                        ? ($this->resolver)($target['host'], $this->remaining($deadline))
                        : $this->resolve($target['host'], $deadline));
                if (!is_array($addresses) || $addresses === [] || count($addresses) > 16) {
                    throw new HttpError(422, '远程地址没有可用的公网解析结果');
                }
                // Reject the entire result if *any* answer is not public. A
                // subsequent connection is pinned to one of these exact IPs.
                foreach ($addresses as $address) {
                    if (!is_string($address) || !self::publicAddress($address)) {
                        throw new HttpError(422, '远程上传仅允许公网 HTTP 或 HTTPS 图片地址');
                    }
                }
                $target['address'] = inet_ntop(inet_pton($addresses[0]));
                ftruncate($handle, 0);
                rewind($handle);
                $write = function (string $chunk) use ($handle, &$totalBytes, $deadline): int {
                    $this->remaining($deadline);
                    $length = strlen($chunk);
                    if ($length > $this->maximumBytes - $totalBytes) {
                        throw new HttpError(413, '远程图片超过上传大小限制');
                    }
                    $totalBytes += $length;
                    if (fwrite($handle, $chunk) !== $length) {
                        throw new \RuntimeException('Unable to write incoming media file.');
                    }
                    return $length;
                };
                $response = $this->transport !== null
                    ? ($this->transport)($target, $write, $this->remaining($deadline), $this->maximumBytes - $totalBytes)
                    : $this->request($target, $write, $this->remaining($deadline), $this->maximumBytes - $totalBytes);
                $this->remaining($deadline);
                if (!is_array($response) || !is_int($response['status'] ?? null) || !is_array($response['headers'] ?? null)
                    || !is_string($response['primary_ip'] ?? null)
                    || @inet_pton($response['primary_ip']) !== @inet_pton($target['address'])) {
                    throw new HttpError(502, '远程图片服务返回无效响应');
                }
                if (in_array($response['status'], [301, 302, 303, 307, 308], true)) {
                    if ($redirects >= self::MAX_REDIRECTS || !is_string($response['headers']['location'] ?? null)) {
                        throw new HttpError(422, '远程图片重定向过多或缺少有效目标');
                    }
                    $target = self::target(self::redirect($target['url'], $response['headers']['location']));
                    continue;
                }
                if ($response['status'] !== 200) {
                    throw new HttpError(502, '远程图片暂不可读取，请检查链接或改用本机文件上传');
                }
                if (ftell($handle) === 0) {
                    throw new HttpError(422, '远程图片内容为空');
                }
                fflush($handle);
                $name = rawurldecode(basename((string) parse_url($target['url'], PHP_URL_PATH)));
                if (!mb_check_encoding($name, 'UTF-8')) {
                    $name = 'remote-image';
                }
                $name = preg_replace('/[\x00-\x1F\x7F\/\\\\]/u', '', $name) ?? '';
                $complete = true;
                return ['path' => $path, 'filename' => mb_substr($name !== '' ? $name : 'remote-image', 0, 180)];
            }
        } finally {
            fclose($handle);
            if (!$complete) {
                @unlink($path);
            }
        }
    }

    private function remaining(float $deadline): float
    {
        $remaining = $deadline - microtime(true);
        if ($remaining <= 0) {
            throw new HttpError(504, '远程图片读取超时，请改用本机文件上传');
        }
        return $remaining;
    }

    /** Validate first, then rebuild one canonical authority understood by curl. */
    public static function target(string $url): array
    {
        if ($url === '' || strlen($url) > 4096 || preg_match('/[^\x21-\x7E]|\\\\/', $url)
            || preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i', $url)) {
            throw new HttpError(422, '请填写有效的公网 HTTP 或 HTTPS 图片链接');
        }
        try { $parts = parse_url($url); } catch (\ValueError) { $parts = false; }
        if ($parts === false || !in_array(strtolower($parts['scheme'] ?? ''), ['http', 'https'], true)
            || !isset($parts['host']) || isset($parts['user']) || isset($parts['pass']) || isset($parts['fragment'])) {
            throw new HttpError(422, '图片链接仅支持不含凭据和片段的 HTTP 或 HTTPS 地址');
        }
        $scheme = strtolower($parts['scheme']);
        $port = $scheme === 'https' ? 443 : 80;
        if (isset($parts['port']) && $parts['port'] !== $port) {
            throw new HttpError(422, '远程上传仅支持 HTTP 80 或 HTTPS 443 端口');
        }
        $host = strtolower($parts['host']);
        if (str_starts_with($host, '[') && str_ends_with($host, ']')) {
            $host = substr($host, 1, -1);
        }
        $literal = filter_var($host, FILTER_VALIDATE_IP) !== false;
        if ($literal) {
            if (!self::publicAddress($host)) {
                throw new HttpError(422, '远程上传仅允许公网 HTTP 或 HTTPS 图片地址');
            }
            $host = inet_ntop(inet_pton($host));
        } elseif (strlen($host) > 253 || !str_contains($host, '.')
            || preg_match('/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+))*$/iD', $host)
            || !preg_match('/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/D', $host)) {
            throw new HttpError(422, '请使用有效的公网域名或 IP 图片链接');
        }
        $authority = str_contains($host, ':') ? '[' . $host . ']' : $host;
        $canonical = $scheme . '://' . $authority . ($parts['path'] ?? '/');
        if (isset($parts['query'])) {
            $canonical .= '?' . $parts['query'];
        }
        return ['url' => $canonical, 'scheme' => $scheme, 'host' => $host, 'port' => $port, 'literal' => $literal];
    }

    public static function publicAddress(string $address): bool
    {
        $binary = @inet_pton($address);
        if ($binary === false) {
            return false;
        }
        if (strlen($binary) === 4) {
            foreach (['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
                '172.16.0.0/12', '168.63.129.16/32', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
                '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'] as $range) {
                if (self::inRange($binary, $range)) {
                    return false;
                }
            }
            return true;
        }
        // Only ordinary global unicast is supported. This also excludes IPv4
        // mapped/compatible, NAT64, ULA, multicast and link/site-local addresses.
        if (!self::inRange($binary, '2000::/3')) {
            return false;
        }
        foreach (['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'] as $range) {
            if (self::inRange($binary, $range)) {
                return false;
            }
        }
        return true;
    }

    private static function inRange(string $binary, string $cidr): bool
    {
        [$network, $bits] = explode('/', $cidr);
        $network = inet_pton($network);
        if (strlen($binary) !== strlen($network)) {
            return false;
        }
        $bits = (int) $bits;
        $bytes = intdiv($bits, 8);
        if (substr($binary, 0, $bytes) !== substr($network, 0, $bytes)) {
            return false;
        }
        $partial = $bits % 8;
        return $partial === 0 || (ord($binary[$bytes]) & (255 << (8 - $partial))) === (ord($network[$bytes]) & (255 << (8 - $partial)));
    }

    /** dns_get_record has no deadline API; isolate it in a bounded child. */
    private function resolve(string $host, float $deadline): array
    {
        $php = PHP_BINDIR . '/php';
        if (!function_exists('proc_open') || !is_executable($php)) {
            throw new HttpError(503, '服务器尚未具备安全远程图片解析能力');
        }
        $code = <<<'PHP'
$records = @dns_get_record($argv[1], DNS_A | DNS_AAAA);
$ips = [];
foreach ($records ?: [] as $record) {
    if (isset($record['ip'])) $ips[] = $record['ip'];
    if (isset($record['ipv6'])) $ips[] = $record['ipv6'];
}
echo json_encode(array_values(array_unique($ips)));
PHP;
        $process = @proc_open([$php, '-r', $code, $host], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, ['PATH' => '/usr/bin:/bin', 'LANG' => 'C']);
        if (!is_resource($process)) {
            throw new HttpError(503, '服务器暂不可解析远程图片地址');
        }
        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $output = '';
        try {
            do {
                $this->remaining($deadline);
                $output .= stream_get_contents($pipes[1]);
                stream_get_contents($pipes[2]);
                if (strlen($output) > 16384) {
                    throw new HttpError(422, '远程图片域名解析结果过多');
                }
                $status = proc_get_status($process);
                if (!$status['running']) {
                    $output .= stream_get_contents($pipes[1]);
                    if (strlen($output) > 16384) {
                        throw new HttpError(422, '远程图片域名解析结果过多');
                    }
                    break;
                }
                usleep(10_000);
            } while (true);
            $ips = json_decode($output, true);
            if (!is_array($ips) || !array_is_list($ips)) {
                throw new HttpError(422, '远程图片域名暂不可解析');
            }
            return $ips;
        } finally {
            if (proc_get_status($process)['running']) {
                proc_terminate($process, 9);
            }
            fclose($pipes[1]);
            fclose($pipes[2]);
            proc_close($process);
        }
    }

    private function request(array $target, Closure $write, float $remaining, int $maximum): array
    {
        if (!extension_loaded('curl')) {
            throw new HttpError(503, '服务器尚未启用安全远程图片读取能力');
        }
        $curl = curl_init($target['url']);
        $headers = [];
        $headerBytes = 0;
        $options = [
            CURLOPT_HTTPGET => true, CURLOPT_FOLLOWLOCATION => false, CURLOPT_MAXREDIRS => 0,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_PROXY => '', CURLOPT_NOPROXY => '*', CURLOPT_NETRC => CURL_NETRC_IGNORED,
            CURLOPT_HTTPAUTH => CURLAUTH_NONE, CURLOPT_UNRESTRICTED_AUTH => false,
            CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_TIMEOUT_MS => max(1, (int) floor($remaining * 1000)),
            CURLOPT_CONNECTTIMEOUT_MS => max(1, min(5000, (int) floor($remaining * 1000))),
            CURLOPT_USERAGENT => 'Gallery-Remote-Image/1.0',
            CURLOPT_HTTPHEADER => ['Accept: image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp', 'Accept-Encoding: identity'],
            CURLOPT_HTTP_CONTENT_DECODING => false, CURLOPT_WRITEFUNCTION => static fn ($handle, string $chunk): int => $write($chunk),
            CURLOPT_HEADERFUNCTION => static function ($handle, string $line) use (&$headers, &$headerBytes, $maximum): int {
                $length = strlen($line);
                $headerBytes += $length;
                if ($headerBytes > 16384) {
                    throw new HttpError(502, '远程图片响应头过大');
                }
                if (preg_match('#^HTTP/[0-9.]+ [0-9]{3}(?:\s|$)#', $line)) {
                    $headers = [];
                } elseif (str_contains($line, ':')) {
                    [$name, $value] = explode(':', $line, 2);
                    $name = strtolower(trim($name));
                    $value = trim($value);
                    if ($name === 'content-length' && (!preg_match('/^[0-9]{1,15}$/D', $value) || (int) $value > $maximum)) {
                        throw new HttpError(413, '远程图片超过上传大小限制');
                    }
                    if ($name === 'content-encoding' && strtolower($value) !== 'identity') {
                        throw new HttpError(415, '远程图片使用了不支持的内容编码');
                    }
                    if (in_array($name, ['location', 'content-length'], true) && isset($headers[$name]) && $headers[$name] !== $value) {
                        throw new HttpError(502, '远程图片响应头无效');
                    }
                    $headers[$name] = $value;
                }
                return $length;
            },
            CURLOPT_IPRESOLVE => str_contains($target['address'], ':') ? CURL_IPRESOLVE_V6 : CURL_IPRESOLVE_V4,
        ];
        if (!$target['literal']) {
            $address = str_contains($target['address'], ':') ? '[' . $target['address'] . ']' : $target['address'];
            $options[CURLOPT_RESOLVE] = [$target['host'] . ':' . $target['port'] . ':' . $address];
        }
        if (defined('CURLOPT_DISALLOW_USERNAME_IN_URL')) {
            $options[CURLOPT_DISALLOW_USERNAME_IN_URL] = true;
        }
        if (defined('CURLOPT_PRE_PROXY')) {
            $options[CURLOPT_PRE_PROXY] = '';
        }
        try {
            curl_setopt_array($curl, $options);
            if (curl_exec($curl) === false) {
                throw new HttpError(curl_errno($curl) === CURLE_OPERATION_TIMEDOUT ? 504 : 502, '远程图片读取失败，请改用本机文件上传');
            }
            return ['status' => (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE), 'headers' => $headers,
                'primary_ip' => (string) curl_getinfo($curl, CURLINFO_PRIMARY_IP)];
        } finally {
            curl_close($curl);
        }
    }

    private static function redirect(string $base, string $location): string
    {
        if ($location === '' || strlen($location) > 4096 || preg_match('/[^\x21-\x7E]|\\\\/', $location)) {
            throw new HttpError(422, '远程图片重定向目标无效');
        }
        if (preg_match('/^[a-z][a-z0-9+.-]*:/i', $location)) {
            return $location;
        }
        $parts = parse_url($base);
        if (str_starts_with($location, '//')) {
            return $parts['scheme'] . ':' . $location;
        }
        $origin = $parts['scheme'] . '://' . $parts['host'];
        if (str_starts_with($location, '/')) {
            return $origin . $location;
        }
        if (str_starts_with($location, '?')) {
            return $origin . ($parts['path'] ?? '/') . $location;
        }
        $path = $parts['path'] ?? '/';
        $path = substr($path, 0, (int) strrpos($path, '/') + 1) . $location;
        return $origin . $path;
    }
}
