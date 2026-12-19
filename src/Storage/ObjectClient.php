<?php
declare(strict_types=1);

namespace Gallery\Storage;

use Gallery\HttpError;

/** Private object access; short-lived read URLs are issued only after application ACL checks. */
final class ObjectClient
{
    /** Fixed list-only transformation; part of each browser capability identity. */
    public const PREVIEW_PIPELINE = 'webp-q85-v1';

    private array $profile;
    private ?array $failure = null;
    private ?\CurlHandle $connection = null;
    private ?\CurlShareHandle $cache = null;

    public function __construct(array $profile)
    {
        $this->profile = self::validatedProfile($profile);
        $this->cache = self::newCache();
    }

    public function __destruct()
    {
        $this->releaseConnection();
        if ($this->cache !== null) {
            curl_share_close($this->cache);
            $this->cache = null;
        }
    }

    public function __clone()
    {
        // A clone must not share mutable transfer options with another client.
        $this->connection = null;
        $this->cache = null;
        $this->cache = self::newCache();
    }

    private static function newCache(): \CurlShareHandle
    {
        $cache = curl_share_init();
        if ($cache === false) {
            throw new \RuntimeException('Unable to initialize object storage cache.');
        }
        // This client is sequential and private to one PHP worker. Only DNS
        // and TLS sessions cross its fresh upload handles; never connections,
        // cookies or request authentication. Initializing a cache performs no IO.
        if (!curl_share_setopt($cache, CURLSHOPT_SHARE, CURL_LOCK_DATA_DNS)
            || !curl_share_setopt($cache, CURLSHOPT_SHARE, CURL_LOCK_DATA_SSL_SESSION)) {
            curl_share_close($cache);
            throw new \RuntimeException('Unable to configure object storage cache.');
        }
        return $cache;
    }

    private function releaseConnection(): void
    {
        if ($this->connection !== null) {
            // Detach before closing the share, including on PHP versions where
            // curl_close itself waits for the CurlHandle object to be released.
            curl_setopt($this->connection, CURLOPT_SHARE, null);
            curl_close($this->connection);
            $this->connection = null;
        }
    }

    /** Bounded operational facts only; never provider bodies, keys or headers. */
    public function failureDiagnostic(): ?array
    {
        return $this->failure;
    }

    public function put(string $key, string $file, string $mime, bool $ifAbsent = false): void
    {
        if (!is_file($file) || !is_readable($file)) {
            throw new \RuntimeException('Managed upload staging file is unavailable.');
        }
        $size = filesize($file);
        if ($size === false || $size > $this->profile['max_bytes']) {
            throw new HttpError(413, '存储文件超过大小限制');
        }
        $handle = fopen($file, 'rb');
        if ($handle === false) {
            throw new \RuntimeException('Unable to open managed upload staging file.');
        }
        try {
            $hash = hash_file('sha256', $file);
            $md5 = md5_file($file, true);
            if ($hash === false || $md5 === false) {
                throw new \RuntimeException('Unable to hash managed upload staging file.');
            }
            $acl = $this->profile['driver'] === 'oss' ? 'x-oss-object-acl' : 'x-amz-acl';
            $extra = ['content-md5' => base64_encode($md5), $acl => 'private'];
            if ($ifAbsent) {
                $extra[$this->profile['driver'] === 'oss' ? 'x-oss-forbid-overwrite' : 'if-none-match']
                    = $this->profile['driver'] === 'oss' ? 'true' : '*';
            }
            $this->request('PUT', $key, $hash, $mime, $handle, $size, null, $extra);
            // Never inherit a public bucket's object ACL. A permissive bucket
            // policy can still override object privacy, so verify before the
            // caller is allowed to commit its database record.
            $this->assertObjectPrivate($key);
        } finally {
            fclose($handle);
        }
    }

    /** Verify only the exact newly uploaded key, without cookies or credentials. */
    public function assertObjectPrivate(string $key): void
    {
        $this->request('HEAD', $key, hash('sha256', ''), anonymous: true);
    }

    /** Writes only into a caller-owned staging file, removing incomplete data on error. */
    public function download(string $key, string $target): int
    {
        $handle = fopen($target, 'wb');
        if ($handle === false) {
            throw new \RuntimeException('Unable to open managed download staging file.');
        }
        try {
            $result = $this->request('GET', $key, hash('sha256', ''), '', null, 0, $handle);
            return $result['bytes'];
        } catch (\Throwable $error) {
            fclose($handle);
            $handle = null;
            if (is_file($target)) {
                unlink($target);
            }
            throw $error;
        } finally {
            if (is_resource($handle)) {
                fclose($handle);
            }
        }
    }

    public function head(string $key): int
    {
        $result = $this->request('HEAD', $key, hash('sha256', ''));
        $length = $result['headers']['content-length'] ?? '';
        if (!preg_match('/^[0-9]{1,15}$/D', $length) || (int) $length > $this->profile['max_bytes']) {
            throw new HttpError(502, '对象存储返回的文件大小无效');
        }
        return (int) $length;
    }

    public function delete(string $key): void
    {
        // Deleting an already absent object is an idempotent success.
        $this->request('DELETE', $key, hash('sha256', ''), '', null, 0, null, [], true);
    }

    /**
     * Read-only OSS V4 / AWS S3 SigV4 query-string capability. Never log the
     * returned URL or include it in analytics. Secrets are used strictly in the
     * local HMAC derivation.
     */
    public static function presignedUrl(array $profile, string $method, string $key, int $ttl = 60, ?string $datetime = null, ?string $deliveryOrigin = null, ?string $disposition = null, ?string $downloadFilename = null, ?int $cacheUntil = null, ?int $previewWidth = null): string
    {
        $profile = self::validatedProfile($profile);
        $driver = $profile['driver'];
        if (!in_array($driver, ['oss', 's3'], true) || !in_array($method, ['GET', 'HEAD'], true) || $ttl < 1 || $ttl > 300) {
            throw new \InvalidArgumentException('Only bounded object storage read capabilities are supported.');
        }
        if ($disposition !== null && !in_array($disposition, ['inline', 'attachment'], true)) {
            throw new \InvalidArgumentException('Invalid browser media disposition.');
        }
        if ($previewWidth !== null && ($driver !== 'oss' || !in_array($previewWidth, [320, 480, 768, 1024], true))) {
            throw new \InvalidArgumentException('Invalid browser preview width.');
        }
        if ($downloadFilename !== null && ($disposition !== 'attachment'
            || !preg_match('/^[A-Za-z0-9._-]{1,255}$/D', $downloadFilename)
            || in_array($downloadFilename, ['.', '..'], true))) {
            throw new \InvalidArgumentException('Invalid browser download filename.');
        }
        $datetime ??= gmdate('Ymd\THis\Z');
        $dateValue = \DateTimeImmutable::createFromFormat('!Ymd\THis\Z', $datetime, new \DateTimeZone('UTC'));
        if (!$dateValue || $dateValue->format('Ymd\THis\Z') !== $datetime) throw new \InvalidArgumentException('Invalid read capability timestamp.');
        if ($cacheUntil !== null && ($cacheUntil <= $dateValue->getTimestamp() || $cacheUntil > $dateValue->getTimestamp() + $ttl)) {
            throw new \InvalidArgumentException('Browser cache must end before its read capability.');
        }
        self::validateKey($key);
        $origin = self::browserOrigin($profile, $deliveryOrigin);
        if ($origin === null) throw new \InvalidArgumentException('Browser delivery requires a secure object storage origin.');
        $encoded = self::encodePath(($profile['prefix'] !== '' ? $profile['prefix'].'/' : '').$key);
        // A bound CNAME already selects its bucket. The storage endpoint and
        // identity stay unchanged; OSS still signs /bucket/key as its resource,
        // while S3 SigV4 signs the exact request URI path.
        $path = $deliveryOrigin === null && $profile['path_style'] ? '/'.rawurlencode($profile['bucket']).'/'.$encoded : '/'.$encoded;
        $host = substr($origin, strlen('https://'));
        $date = substr($datetime, 0, 8);
        if ($driver === 's3') {
            $scope = $date.'/'.$profile['region'].'/s3/aws4_request';
            $query = [
                'X-Amz-Algorithm' => 'AWS4-HMAC-SHA256',
                'X-Amz-Credential' => $profile['access_key_id'].'/'.$scope,
                'X-Amz-Date' => $datetime,
                'X-Amz-Expires' => (string)$ttl,
                'X-Amz-SignedHeaders' => 'host',
                'response-cache-control' => $cacheUntil === null ? 'private, no-store' : 'private, must-revalidate',
            ];
            if ($cacheUntil !== null) {
                $query['response-expires'] = gmdate('D, d M Y H:i:s \G\M\T', $cacheUntil);
            }
            if ($disposition !== null) {
                $query['response-content-disposition'] = $disposition;
                if ($downloadFilename !== null) {
                    $query['response-content-disposition'] .= '; filename="'.$downloadFilename.'"';
                }
            }
            if ($profile['session_token'] !== '') {
                $query['X-Amz-Security-Token'] = $profile['session_token'];
            }
            ksort($query, SORT_STRING);
            $canonicalQuery = http_build_query($query, '', '&', PHP_QUERY_RFC3986);
            $canonical = $method."\n".$path."\n".$canonicalQuery."\n".'host:'.$host."\n\nhost\nUNSIGNED-PAYLOAD";
            $toSign = "AWS4-HMAC-SHA256\n".$datetime."\n".$scope."\n".hash('sha256', $canonical);
            $signing = hash_hmac('sha256', $date, 'AWS4'.$profile['access_key_secret'], true);
            foreach ([$profile['region'], 's3', 'aws4_request'] as $part) {
                $signing = hash_hmac('sha256', $part, $signing, true);
            }
            $query['X-Amz-Signature'] = hash_hmac('sha256', $toSign, $signing);
            ksort($query, SORT_STRING);
            return $origin.$path.'?'.http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        }
        $canonicalPath = '/'.rawurlencode($profile['bucket']).'/'.$encoded;
        $scope = $date.'/'.$profile['region'].'/oss/aliyun_v4_request';
        $query = [
            'response-cache-control' => $cacheUntil === null ? 'private, no-store' : 'private, must-revalidate',
            'x-oss-additional-headers' => 'host',
            'x-oss-credential' => $profile['access_key_id'].'/'.$scope,
            'x-oss-date' => $datetime,
            'x-oss-expires' => (string)$ttl,
            'x-oss-signature-version' => 'OSS4-HMAC-SHA256',
        ];
        // Absolute Expires, rather than a fixed max-age, also bounds a browser
        // which first downloads this URL immediately before its signature ends.
        if ($cacheUntil !== null) $query['response-expires'] = gmdate('D, d M Y H:i:s \G\M\T', $cacheUntil);
        // Four read-only sizes only: preserve aspect ratio and never upscale.
        // PNG-derived medium files need a fixed WebP conversion before quality
        // reduction; OSS ignores quality for PNG. WebP also retains transparency.
        // No caller can provide an arbitrary processing, format or quality value.
        if ($previewWidth !== null) $query['x-oss-process'] = 'image/resize,w_'.$previewWidth.',limit_1/format,webp/quality,Q_85';
        if ($disposition !== null) {
            $query['response-content-disposition'] = $disposition;
            if ($downloadFilename !== null) $query['response-content-disposition'] .= '; filename="'.$downloadFilename.'"';
        }
        if ($profile['session_token'] !== '') $query['x-oss-security-token'] = $profile['session_token'];
        ksort($query, SORT_STRING);
        $canonicalQuery = http_build_query($query, '', '&', PHP_QUERY_RFC3986);
        $canonical = $method."\n".$canonicalPath."\n".$canonicalQuery."\n".'host:'.$host."\n\nhost\nUNSIGNED-PAYLOAD";
        $toSign = "OSS4-HMAC-SHA256\n".$datetime."\n".$scope."\n".hash('sha256', $canonical);
        $signing = hash_hmac('sha256', $date, 'aliyun_v4'.$profile['access_key_secret'], true);
        foreach ([$profile['region'], 'oss', 'aliyun_v4_request'] as $part) $signing = hash_hmac('sha256', $part, $signing, true);
        $query['x-oss-signature'] = hash_hmac('sha256', $toSign, $signing);
        ksort($query, SORT_STRING);
        return $origin.$path.'?'.http_build_query($query, '', '&', PHP_QUERY_RFC3986);
    }

    /** Exact validated origin only, for CSP. No network, key or credentials. */
    public static function browserOrigin(array $profile, ?string $deliveryOrigin = null): ?string
    {
        $profile = self::validatedProfile($profile);
        $supported = in_array($profile['driver'], ['oss', 's3'], true);
        if ($deliveryOrigin !== null) {
            $origin = self::deliveryOrigin($deliveryOrigin);
            return $supported ? $origin : null;
        }
        $endpoint = parse_url($profile['endpoint']);
        if (!$supported || $endpoint['scheme'] !== 'https') return null;
        $host = strtolower($endpoint['host']);
        if ($profile['path_style']) $host = str_contains($host, ':') ? '['.trim($host,'[]').']' : $host;
        else $host = $profile['bucket'].'.'.$host;
        if (isset($endpoint['port']) && $endpoint['port'] !== 443) $host .= ':'.$endpoint['port'];
        return 'https://'.$host;
    }

    /** Pure configuration validation, shared with CSP and environment loading. */
    public static function deliveryOrigin(string $origin): string
    {
        if ($origin === '' || strlen($origin) > 2048 || preg_match('/[\x00-\x20\x7f\\\\]/', $origin)) {
            throw new \InvalidArgumentException('Browser media origin must be a secure DNS origin.');
        }
        $url = parse_url($origin);
        if ($url === false || strtolower($url['scheme'] ?? '') !== 'https'
            || empty($url['host']) || isset($url['user']) || isset($url['pass'])
            || isset($url['query']) || isset($url['fragment'])
            || !in_array($url['path'] ?? '', ['', '/'], true)
            || (isset($url['port']) && $url['port'] !== 443)) {
            throw new \InvalidArgumentException('Browser media origin must be a secure DNS origin.');
        }
        $host = strtolower($url['host']);
        if (strlen($host) > 253 || !str_contains($host, '.') || str_ends_with($host, '.localhost')
            || filter_var($host, FILTER_VALIDATE_IP)
            // Browsers also accept shortened, octal and hexadecimal IPv4
            // spellings that FILTER_VALIDATE_IP deliberately does not parse.
            || preg_match('/(?:^|\.)(?:[0-9]+|0x[0-9a-f]+)$/D', $host)) {
            throw new \InvalidArgumentException('Browser media origin needs a DNS hostname.');
        }
        foreach (explode('.', $host) as $label) {
            if (!preg_match('/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/D', $label)) {
                throw new \InvalidArgumentException('Browser media origin needs a DNS hostname.');
            }
        }
        return 'https://'.$host;
    }

    /**
     * Kept pure for published provider signature vectors. Do not log its return
     * value: headers contain short-lived request authorization.
     *
     * Sources: Alibaba OSS V4 authorization-header reference and AWS S3 SigV4
     * single-chunk reference. No SDK or original product source is copied.
     */
    public static function signedRequest(
        array $profile,
        string $method,
        string $key,
        string $payloadHash,
        string $mime = '',
        ?string $datetime = null,
        array $additionalHeaders = []
    ): array {
        $profile = self::validatedProfile($profile);
        $method = strtoupper($method);
        if (!in_array($method, ['GET', 'HEAD', 'PUT', 'DELETE'], true)) {
            throw new \InvalidArgumentException('Unsupported managed object method.');
        }
        $datetime ??= gmdate('Ymd\THis\Z');
        if (!preg_match('/^[0-9]{8}T[0-9]{6}Z$/D', $datetime) || !preg_match('/^[a-f0-9]{64}$/D', $payloadHash)) {
            throw new \InvalidArgumentException('Invalid object signature timestamp or payload hash.');
        }
        self::validateKey($key);
        $prefix = $profile['prefix'];
        $object = $prefix === '' ? $key : $prefix . '/' . $key;
        $encoded = self::encodePath($object);
        $endpoint = parse_url($profile['endpoint']);
        $endpointHost = strtolower($endpoint['host']);
        $ipv6 = str_contains($endpointHost, ':');
        if ($profile['path_style']) {
            $host = $ipv6 ? '[' . trim($endpointHost, '[]') . ']' : $endpointHost;
            $path = '/' . rawurlencode($profile['bucket']) . '/' . $encoded;
        } else {
            $host = $profile['bucket'] . '.' . $endpointHost;
            $path = '/' . $encoded;
        }
        if (isset($endpoint['port'])) {
            $host .= ':' . $endpoint['port'];
        }
        $headers = ['host' => $host];
        if ($mime !== '') {
            self::validateHeader('content-type', $mime);
            $headers['content-type'] = trim($mime);
        }
        foreach ($additionalHeaders as $name => $value) {
            if (!is_string($name) || !is_string($value)) {
                throw new \InvalidArgumentException('Invalid object request header.');
            }
            $name = strtolower($name);
            self::validateHeader($name, $value);
            $privateAcl = $method === 'PUT' && $value === 'private'
                && $name === ($profile['driver'] === 'oss' ? 'x-oss-object-acl' : 'x-amz-acl');
            $conditionalPut = $method === 'PUT' && $profile['driver'] === 'oss'
                && $name === 'x-oss-forbid-overwrite' && $value === 'true';
            if (in_array($name, ['host', 'authorization'], true)
                || (!$privateAcl && !$conditionalPut && (str_starts_with($name, 'x-oss-') || str_starts_with($name, 'x-amz-')))) {
                throw new \InvalidArgumentException('Reserved object request header.');
            }
            $headers[$name] = preg_replace('/[ \t]+/', ' ', trim($value));
        }
        $oss = $profile['driver'] === 'oss';
        $tag = $oss ? 'x-oss-' : 'x-amz-';
        $headers[$tag . 'date'] = $datetime;
        $payload = $oss ? 'UNSIGNED-PAYLOAD' : $payloadHash;
        $headers[$tag . 'content-sha256'] = $payload;
        if ($profile['session_token'] !== '') {
            $headers[$tag . 'security-token'] = $profile['session_token'];
        }
        $date = substr($datetime, 0, 8);
        $service = $oss ? 'oss' : 's3';
        $terminator = $oss ? 'aliyun_v4_request' : 'aws4_request';
        $algorithm = $oss ? 'OSS4-HMAC-SHA256' : 'AWS4-HMAC-SHA256';
        $scope = $date . '/' . $profile['region'] . '/' . $service . '/' . $terminator;
        if ($oss) {
            $canonicalHeaders = $headers;
            unset($canonicalHeaders['host']);
            $extra = [];
            foreach ($canonicalHeaders as $name => $value) {
                if ($name !== 'content-type' && $name !== 'content-md5' && !str_starts_with($name, 'x-oss-')) {
                    $extra[] = $name;
                }
            }
            sort($extra, SORT_STRING);
            $signedNames = implode(';', $extra);
            // Unlike S3, OSS's canonical object URI includes the bucket even
            // when the HTTP request uses virtual-hosted addressing.
            $canonicalPath = '/' . rawurlencode($profile['bucket']) . '/' . $encoded;
        } else {
            $canonicalHeaders = $headers;
            $names = array_keys($canonicalHeaders);
            sort($names, SORT_STRING);
            $signedNames = implode(';', $names);
            $canonicalPath = $path;
        }
        ksort($canonicalHeaders, SORT_STRING);
        $canonical = '';
        foreach ($canonicalHeaders as $name => $value) {
            $canonical .= $name . ':' . $value . "\n";
        }
        $canonicalRequest = $method . "\n" . $canonicalPath . "\n\n" . $canonical . "\n" . $signedNames . "\n" . $payload;
        $stringToSign = $algorithm . "\n" . $datetime . "\n" . $scope . "\n" . hash('sha256', $canonicalRequest);
        $signing = hash_hmac('sha256', $date, ($oss ? 'aliyun_v4' : 'AWS4') . $profile['access_key_secret'], true);
        $signing = hash_hmac('sha256', $profile['region'], $signing, true);
        $signing = hash_hmac('sha256', $service, $signing, true);
        $signing = hash_hmac('sha256', $terminator, $signing, true);
        $signature = hash_hmac('sha256', $stringToSign, $signing);
        $authorization = $algorithm . ' Credential=' . $profile['access_key_id'] . '/' . $scope;
        if ($oss) {
            if ($signedNames !== '') {
                $authorization .= ',AdditionalHeaders=' . $signedNames;
            }
        } else {
            $authorization .= ',SignedHeaders=' . $signedNames;
        }
        $headers['authorization'] = $authorization . ',Signature=' . $signature;
        return [
            'url' => $endpoint['scheme'] . '://' . $host . $path,
            'headers' => $headers,
            'canonical_request' => $canonicalRequest,
            'string_to_sign' => $stringToSign,
            'signature' => $signature,
        ];
    }

    private function request(
        string $method,
        string $key,
        string $payloadHash,
        string $mime = '',
        mixed $upload = null,
        int $uploadSize = 0,
        mixed $download = null,
        array $extraHeaders = [],
        bool $allowMissing = false,
        bool $anonymous = false
    ): array {
        $this->failure = null;
        $signed = self::signedRequest($this->profile, $method, $key, $payloadHash, $mime, null, $extraHeaders);
        // PHP's streamed CURLOPT_INFILE cannot provide libcurl with a seek
        // callback here. Starting PUT on a stale keepalive connection can make
        // libcurl internally retry an upload that it cannot rewind (error 65).
        // Give every streamed PUT a new handle; subsequent reads may reuse its
        // connection. Files stay streamed, rather than buffered into memory.
        if ($method === 'PUT' && $this->connection !== null) {
            $this->releaseConnection();
        }
        if ($this->connection === null) {
            $connection = curl_init();
            if ($connection === false) {
                throw new \RuntimeException('Unable to initialize object storage connection.');
            }
            $this->connection = $connection;
        }
        $curl = $this->connection;
        $this->cache ??= self::newCache();
        // Reset transfer state (including method, callbacks and credentials),
        // preserving libcurl's live connections, DNS and TLS session caches.
        // https://curl.se/libcurl/c/curl_easy_reset.html
        curl_reset($curl);
        $responseHeaders = [];
        $headerBytes = 0;
        $received = 0;
        $overLimit = false;
        $headers = [];
        if ($anonymous) {
            $headers[] = 'Cache-Control: no-store';
        } else {
            foreach ($signed['headers'] as $name => $value) {
                $headers[] = $name . ': ' . $value;
            }
        }
        $headers[] = 'Expect:';
        $maximumBytes = $this->profile['max_bytes'];
        curl_setopt_array($curl, [
            CURLOPT_URL => $signed['url'],
            CURLOPT_SHARE => $this->cache,
            CURLOPT_DNS_CACHE_TIMEOUT => 300,
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_CONNECTTIMEOUT => $this->profile['connect_timeout_seconds'],
            CURLOPT_TIMEOUT => $this->profile['request_timeout_seconds'],
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_MAXREDIRS => 0,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTPS | ($this->profile['allow_http_loopback'] ? CURLPROTO_HTTP : 0),
            CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTPS,
            CURLOPT_PROXY => '',
            CURLOPT_NOPROXY => '*',
            CURLOPT_PATH_AS_IS => true,
            CURLOPT_HEADERFUNCTION => static function ($connection, string $line) use (&$responseHeaders, &$headerBytes): int {
                $headerBytes += strlen($line);
                if ($headerBytes > 65536) {
                    return 0;
                }
                if (str_starts_with($line, 'HTTP/')) {
                    $responseHeaders = [];
                } elseif (str_contains($line, ':')) {
                    [$name, $value] = explode(':', $line, 2);
                    $responseHeaders[strtolower(trim($name))] = trim($value);
                }
                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION => static function ($connection, string $data) use ($download, $maximumBytes, &$received, &$overLimit): int {
                $length = strlen($data);
                $limit = is_resource($download) ? $maximumBytes : 65536;
                if ($length > $limit - $received) {
                    $overLimit = true;
                    return 0;
                }
                if (is_resource($download)) {
                    $written = fwrite($download, $data);
                    if ($written !== $length) {
                        return 0;
                    }
                }
                $received += $length;
                return $length;
            },
        ]);
        if ($method === 'HEAD') {
            curl_setopt($curl, CURLOPT_NOBODY, true);
        }
        if (is_resource($upload)) {
            curl_setopt_array($curl, [CURLOPT_UPLOAD => true, CURLOPT_INFILE => $upload, CURLOPT_INFILESIZE => $uploadSize]);
        }
        $discardCache = false;
        try {
            $ok = curl_exec($curl);
            $status = (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
            $diagnostic = ['method' => $method, 'http_status' => $status, 'curl_errno' => curl_errno($curl), 'over_limit' => $overLimit];
            foreach ([
                'total_seconds' => CURLINFO_TOTAL_TIME,
                'name_lookup_seconds' => CURLINFO_NAMELOOKUP_TIME,
                'connect_seconds' => CURLINFO_CONNECT_TIME,
                'tls_seconds' => CURLINFO_APPCONNECT_TIME,
                'start_transfer_seconds' => CURLINFO_STARTTRANSFER_TIME,
            ] as $name => $info) {
                $seconds = (float) curl_getinfo($curl, $info);
                $diagnostic[$name] = is_finite($seconds) ? round(max(0.0, min(3600.0, $seconds)), 6) : null;
            }
            // Recent libcurl versions can cache failed resolution. Do not let
            // a pre-connection timeout pin a negative result across retries.
            $discardCache = in_array($diagnostic['curl_errno'], [5, 6], true)
                || ($diagnostic['curl_errno'] === 28
                    && $diagnostic['name_lookup_seconds'] === 0.0
                    && $diagnostic['connect_seconds'] === 0.0
                    && $diagnostic['tls_seconds'] === 0.0
                    && $diagnostic['start_transfer_seconds'] === 0.0);
            if ($ok === false || $overLimit) {
                $this->failure = $diagnostic;
                throw new HttpError(502, $overLimit ? '对象存储响应超过大小限制' : '对象存储暂不可用，请稍后重试');
            }
            if ($anonymous) {
                if (in_array($status, [403, 404], true)) {
                    return ['bytes' => $received, 'headers' => $responseHeaders];
                }
                $this->failure = $diagnostic;
                throw new HttpError(502, '对象存储的匿名访问限制未确认，上传已取消，请检查存储桶权限');
            }
            if ($status === 404 && $allowMissing) {
                return ['bytes' => $received, 'headers' => $responseHeaders];
            }
            if ($status === 404) {
                $this->failure = $diagnostic;
                throw new HttpError(404, '图片文件暂不可用');
            }
            if ($method === 'PUT' && in_array($status, [409, 412], true)
                && (isset($extraHeaders['x-oss-forbid-overwrite']) || isset($extraHeaders['if-none-match']))) {
                // Conditional migration writes need to distinguish a genuine
                // precondition refusal from a transport/provider failure.
                $this->failure = $diagnostic;
                throw new HttpError($status, '目标对象已存在，条件写入已拒绝');
            }
            if ($status < 200 || $status >= 300) {
                $this->failure = $diagnostic;
                throw new HttpError(502, '对象存储请求失败，请检查存储配置或稍后重试');
            }
            return ['bytes' => $received, 'headers' => $responseHeaders];
        } finally {
            // Release callbacks and caller-owned file resources immediately;
            // the underlying reusable connection stays with this client.
            curl_reset($curl);
            if ($discardCache) {
                $this->releaseConnection();
                if ($this->cache !== null) {
                    curl_share_close($this->cache);
                    $this->cache = null;
                }
            }
        }
    }

    private static function validatedProfile(array $profile): array
    {
        foreach (['driver', 'endpoint', 'region', 'bucket', 'access_key_id', 'access_key_secret'] as $name) {
            if (!is_string($profile[$name] ?? null) || $profile[$name] === '' || preg_match('/[\x00-\x20\x7f]/', $profile[$name])) {
                throw new \RuntimeException('Object storage configuration is incomplete or invalid.');
            }
        }
        if (!in_array($profile['driver'], ['oss', 's3'], true)
            || !preg_match('/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/D', $profile['bucket'])
            || !preg_match('/^[A-Za-z0-9_-]{1,64}$/D', $profile['region'])
            || !preg_match('/^[A-Za-z0-9_-]{1,200}$/D', $profile['access_key_id'])) {
            throw new \RuntimeException('Object storage configuration is invalid.');
        }
        $profile += ['prefix' => '', 'session_token' => '', 'path_style' => false, 'allow_http_loopback' => false, 'max_bytes' => 64 * 1024 * 1024, 'request_timeout_seconds' => 60, 'connect_timeout_seconds' => 10];
        foreach (['path_style', 'allow_http_loopback'] as $name) {
            if (!is_bool($profile[$name])) {
                throw new \RuntimeException('Object storage addressing configuration is invalid.');
            }
        }
        if (!is_int($profile['max_bytes']) || $profile['max_bytes'] < 1 || $profile['max_bytes'] > 1024 * 1024 * 1024
            || !is_int($profile['request_timeout_seconds']) || $profile['request_timeout_seconds'] < 1 || $profile['request_timeout_seconds'] > 600
            || !is_int($profile['connect_timeout_seconds']) || $profile['connect_timeout_seconds'] < 1 || $profile['connect_timeout_seconds'] > 120
            || !is_string($profile['prefix']) || !is_string($profile['session_token'])
            || preg_match('/[\x00-\x20\x7f]/', $profile['session_token'])) {
            throw new \RuntimeException('Object storage size or token configuration is invalid.');
        }
        $url = parse_url($profile['endpoint']);
        if ($url === false || empty($url['host']) || isset($url['user']) || isset($url['pass'])
            || isset($url['query']) || isset($url['fragment']) || !in_array($url['path'] ?? '', ['', '/'], true)) {
            throw new \RuntimeException('Object storage endpoint must be an origin.');
        }
        $host = strtolower(trim($url['host'], '[]'));
        $loopback = in_array($host, ['127.0.0.1', '::1'], true);
        if (($url['scheme'] ?? '') !== 'https' && !(($url['scheme'] ?? '') === 'http' && $profile['allow_http_loopback'] && $loopback && $profile['path_style'])) {
            throw new \RuntimeException('Object storage endpoint requires HTTPS.');
        }
        if ($profile['allow_http_loopback'] && !$loopback) {
            throw new \RuntimeException('HTTP test storage must use a literal loopback endpoint.');
        }
        if (!$profile['path_style'] && (filter_var($host, FILTER_VALIDATE_IP) || str_contains($profile['bucket'], '.'))) {
            throw new \RuntimeException('Virtual-hosted storage needs a DNS endpoint and a bucket without dots.');
        }
        if ($profile['driver'] === 'oss' && $profile['path_style'] && !$loopback) {
            throw new \RuntimeException('OSS requires virtual-hosted bucket addressing.');
        }
        if ($profile['prefix'] !== '') {
            self::validateKey($profile['prefix']);
        }
        return $profile;
    }

    private static function validateHeader(string $name, string $value): void
    {
        if (!preg_match('/^[a-z0-9-]+$/D', $name) || preg_match('/[\x00-\x1f\x7f]/', $value) || strlen($value) > 8192) {
            throw new \InvalidArgumentException('Invalid object request header.');
        }
    }

    private static function validateKey(string $key): void
    {
        if ($key === '' || strlen($key) > 1024 || !mb_check_encoding($key, 'UTF-8')
            || preg_match('/[\x00-\x1f\x7f\\\\]/', $key) || str_starts_with($key, '/') || str_ends_with($key, '/')) {
            throw new \InvalidArgumentException('Invalid managed object key.');
        }
        foreach (explode('/', $key) as $segment) {
            if ($segment === '' || $segment === '.' || $segment === '..') {
                throw new \InvalidArgumentException('Invalid managed object key segment.');
            }
        }
    }

    private static function encodePath(string $path): string
    {
        return implode('/', array_map('rawurlencode', explode('/', $path)));
    }
}
