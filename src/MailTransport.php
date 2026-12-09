<?php
declare(strict_types=1);

namespace Gallery;

/** Direct SMTP or fixed-host Brevo delivery, verified TLS and anonymous errors. */
final class MailTransport
{
    private const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
    private const RESPONSE_LIMIT = 65536;
    private array $config;
    private float $deadline = 0.0;

    public function __construct(array $config, private readonly mixed $httpTransport = null)
    {
        $this->config = self::validate($config);
        if ($this->httpTransport !== null && (!is_callable($this->httpTransport) || $this->config['provider'] !== 'brevo')) self::unavailable();
    }

    public static function validate(array $config): array
    {
        $provider = $config['provider'] ?? 'smtp';
        if (!is_string($provider) || !in_array($provider, ['smtp', 'brevo'], true)) self::unavailable();
        if ($provider === 'brevo') {
            $allowed = ['provider', 'api_key', 'from_address', 'from_name', 'timeout'];
            if (array_diff(array_keys($config), $allowed)) self::unavailable();
            $key = $config['api_key'] ?? null;
            $from = $config['from_address'] ?? '';
            $name = $config['from_name'] ?? '';
            $timeout = $config['timeout'] ?? 10;
            if (!is_string($key) || strlen($key) < 16 || strlen($key) > 4096 || preg_match('/[^\x21-\x7e]/', $key)
                || !self::email($from) || !is_string($name) || strlen($name) > 320
                || !mb_check_encoding($name, 'UTF-8') || preg_match('/[\x00-\x1f\x7f]/', $name)
                || !is_int($timeout) || $timeout < 1 || $timeout > 30) self::unavailable();
            return ['provider' => 'brevo', 'api_key' => $key, 'from_address' => $from, 'from_name' => $name, 'timeout' => $timeout];
        }
        $allowed = ['provider', 'host', 'port', 'encryption', 'username', 'password', 'from_address', 'from_name', 'timeout', 'allow_insecure_local'];
        if (array_diff(array_keys($config), $allowed)) self::unavailable();
        $host = $config['host'] ?? null;
        if (!is_string($host) || $host === '' || strlen($host) > 253
            || !(filter_var($host, FILTER_VALIDATE_IP) !== false
                || preg_match('/^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/D', $host))) self::unavailable();
        $encryption = $config['encryption'] ?? 'starttls';
        $port = $config['port'] ?? ($encryption === 'tls' ? 465 : 587);
        $timeout = $config['timeout'] ?? 10;
        $username = $config['username'] ?? '';
        $password = $config['password'] ?? '';
        $from = $config['from_address'] ?? '';
        $name = $config['from_name'] ?? '';
        $local = $config['allow_insecure_local'] ?? false;
        if (!is_string($encryption) || !in_array($encryption, ['starttls', 'tls', 'none'], true)
            || !is_int($port) || $port < 1 || $port > 65535
            || !is_int($timeout) || $timeout < 1 || $timeout > 30
            || !is_string($username) || !is_string($password) || strlen($username) > 320 || strlen($password) > 4096
            || preg_match('/[\x00\r\n]/', $username . $password)
            || (($username === '') !== ($password === ''))
            || !is_bool($local) || !self::email($from)
            || !is_string($name) || strlen($name) > 320 || !mb_check_encoding($name, 'UTF-8')
            || preg_match('/[\x00-\x1f\x7f]/', $name)) self::unavailable();
        if ($encryption === 'none' && (!$local || !in_array($host, ['127.0.0.1', '::1'], true) || $username !== '' || $password !== '')) self::unavailable();
        return ['provider' => 'smtp', 'host' => $host, 'port' => $port, 'encryption' => $encryption,
            'username' => $username, 'password' => $password, 'from_address' => $from,
            'from_name' => $name, 'timeout' => $timeout, 'allow_insecure_local' => $local];
    }

    public function send(string $to, string $subject, string $body): void
    {
        if (!self::email($to) || $subject === '' || strlen($subject) > 512
            || preg_match('/[\x00-\x1f\x7f]/', $subject)
            || !mb_check_encoding($subject, 'UTF-8') || !mb_check_encoding($body, 'UTF-8')
            || str_contains($body, "\0") || strlen($body) > 262144) self::unavailable();
        $socket = null;
        $this->deadline = microtime(true) + $this->config['timeout'];
        try {
            if ($this->config['provider'] === 'brevo') {
                $this->sendBrevo($to, $subject, $body);
                return;
            }
            $context = stream_context_create(['ssl' => [
                'verify_peer' => true, 'verify_peer_name' => true, 'allow_self_signed' => false,
                'peer_name' => $this->config['host'], 'SNI_enabled' => true,
                'disable_compression' => true, 'crypto_method' => self::tlsMethods(),
            ]]);
            $host = str_contains($this->config['host'], ':') ? '[' . $this->config['host'] . ']' : $this->config['host'];
            $scheme = $this->config['encryption'] === 'tls' ? 'tls' : 'tcp';
            // stream_socket_client uses a direct socket, never HTTP(S)_PROXY.
            $socket = @stream_socket_client($scheme . '://' . $host . ':' . $this->config['port'],
                $errno, $error, $this->remaining(), STREAM_CLIENT_CONNECT, $context);
            if (!is_resource($socket)) self::unavailable();
            stream_set_blocking($socket, true);
            $this->expect($socket, [220]);
            $domain = substr(strrchr($this->config['from_address'], '@'), 1);
            $capabilities = $this->command($socket, 'EHLO ' . $domain, [250]);
            if ($this->config['encryption'] === 'starttls') {
                if (!self::capability($capabilities, 'STARTTLS')) self::unavailable();
                $this->command($socket, 'STARTTLS', [220]);
                $this->socketTimeout($socket);
                if (@stream_socket_enable_crypto($socket, true, self::tlsMethods()) !== true) self::unavailable();
                $this->remaining();
                $capabilities = $this->command($socket, 'EHLO ' . $domain, [250]);
            }
            if ($this->config['username'] !== '') {
                $auth = self::authMethods($capabilities);
                if (in_array('PLAIN', $auth, true)) {
                    $proof = base64_encode("\0" . $this->config['username'] . "\0" . $this->config['password']);
                    $this->command($socket, 'AUTH PLAIN ' . $proof, [235]);
                } elseif (in_array('LOGIN', $auth, true)) {
                    $this->command($socket, 'AUTH LOGIN', [334]);
                    $this->command($socket, base64_encode($this->config['username']), [334]);
                    $this->command($socket, base64_encode($this->config['password']), [235]);
                } else self::unavailable();
            }
            $this->command($socket, 'MAIL FROM:<' . $this->config['from_address'] . '>', [250]);
            $this->command($socket, 'RCPT TO:<' . $to . '>', [250, 251]);
            $this->command($socket, 'DATA', [354]);
            $from = $this->config['from_name'] === '' ? '' : self::encodedHeader($this->config['from_name']) . ' ';
            $message = 'Date: ' . gmdate('D, d M Y H:i:s') . " +0000\r\n"
                . 'Message-ID: <' . bin2hex(random_bytes(16)) . '@' . $domain . ">\r\n"
                . 'From: ' . $from . '<' . $this->config['from_address'] . ">\r\n"
                . 'To: <' . $to . ">\r\n"
                . 'Subject: ' . self::encodedHeader($subject) . "\r\n"
                . "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
                . chunk_split(base64_encode(preg_replace('/\r\n|\r|\n/', "\r\n", $body)), 76, "\r\n");
            $message = preg_replace('/(?m)^\./', '..', $message);
            $this->write($socket, $message . ".\r\n");
            $this->expect($socket, [250]);
            // DATA 250 is the handoff boundary. A later QUIT failure must not
            // turn an accepted message into an apparent failed/reset retry.
            if (microtime(true) < $this->deadline) {
                try {
                    $this->socketTimeout($socket);
                    @fwrite($socket, "QUIT\r\n");
                } catch (\Throwable) {
                    // The server already accepted DATA; closing is sufficient.
                }
            }
        } catch (\Throwable) {
            self::unavailable();
        } finally {
            if (is_resource($socket)) @fclose($socket);
        }
    }

    private function sendBrevo(string $to, string $subject, string $body): void
    {
        $sender = ['email' => $this->config['from_address']];
        if ($this->config['from_name'] !== '') $sender['name'] = $this->config['from_name'];
        $data = ['sender' => $sender, 'to' => [['email' => $to]], 'subject' => $subject,
            'textContent' => preg_replace('/\r\n|\r|\n/', "\r\n", $body)];
        $payload = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        if (strlen($payload) > 1048576) self::unavailable();
        $headers = ['accept: application/json', 'content-type: application/json', 'api-key: ' . $this->config['api_key'],
            'User-Agent: Gallery-Replacement'];
        $policy = ['timeout' => $this->config['timeout'], 'connect_timeout' => min(5, $this->config['timeout']),
            'response_limit' => self::RESPONSE_LIMIT, 'follow_redirects' => false, 'verify_tls' => true,
            'proxy_disabled' => true];
        // Only trusted PHP tests can provide a transport. Configuration files,
        // HTTP input and environment can never override this endpoint or policy.
        if ($this->httpTransport !== null) {
            $response = ($this->httpTransport)(self::BREVO_ENDPOINT, $headers, $payload, $policy);
        } else {
            if (!function_exists('curl_init')) self::unavailable();
            $curl = curl_init(self::BREVO_ENDPOINT);
            if ($curl === false) self::unavailable();
            $responseBody = '';
            $headerBytes = 0;
            $tooLarge = false;
            try {
                curl_setopt_array($curl, [CURLOPT_POST => true, CURLOPT_POSTFIELDS => $payload, CURLOPT_HTTPHEADER => $headers,
                    CURLOPT_CONNECTTIMEOUT_MS => $policy['connect_timeout'] * 1000,
                    CURLOPT_TIMEOUT_MS => max(1, (int) ($this->remaining() * 1000)), CURLOPT_NOSIGNAL => true,
                    CURLOPT_FOLLOWLOCATION => false, CURLOPT_MAXREDIRS => 0,
                    CURLOPT_PROTOCOLS => CURLPROTO_HTTPS, CURLOPT_REDIR_PROTOCOLS => CURLPROTO_HTTPS,
                    CURLOPT_SSL_VERIFYPEER => true, CURLOPT_SSL_VERIFYHOST => 2,
                    CURLOPT_PROXY => '', CURLOPT_NOPROXY => '*',
                    CURLOPT_HEADERFUNCTION => static function ($handle, string $chunk) use (&$headerBytes, &$tooLarge): int {
                        $headerBytes += strlen($chunk);
                        if ($headerBytes > 16384) { $tooLarge = true; return 0; }
                        return strlen($chunk);
                    },
                    CURLOPT_WRITEFUNCTION => static function ($handle, string $chunk) use (&$responseBody, &$tooLarge): int {
                        if (strlen($responseBody) + strlen($chunk) > self::RESPONSE_LIMIT) { $tooLarge = true; return 0; }
                        $responseBody .= $chunk;
                        return strlen($chunk);
                    },
                ]);
                $ok = curl_exec($curl);
                $response = ['status' => (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE), 'body' => $responseBody,
                    'ok' => $ok !== false && !$tooLarge];
            } finally {
                curl_close($curl);
            }
        }
        $this->remaining();
        if (!is_array($response) || !in_array($response['status'] ?? null, [200, 201], true)
            || ($response['ok'] ?? true) !== true || !is_string($response['body'] ?? null)
            || strlen($response['body']) > self::RESPONSE_LIMIT) self::unavailable();
        $decoded = json_decode($response['body'], true, 16, JSON_THROW_ON_ERROR);
        if (!is_array($decoded) || array_is_list($decoded) || !is_string($decoded['messageId'] ?? null)
            || $decoded['messageId'] === '' || strlen($decoded['messageId']) > 1024
            || !mb_check_encoding($decoded['messageId'], 'UTF-8') || preg_match('/[\x00-\x20\x7f]/', $decoded['messageId'])
            || isset($decoded['code']) || isset($decoded['error'])) self::unavailable();
    }

    private static function tlsMethods(): int
    {
        return STREAM_CRYPTO_METHOD_TLSv1_2_CLIENT
            | (defined('STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT') ? STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT : 0);
    }

    private static function email(mixed $value): bool
    {
        return is_string($value) && strlen($value) <= 254 && preg_match('/^[\x21-\x7e]+$/D', $value)
            && filter_var($value, FILTER_VALIDATE_EMAIL) !== false;
    }

    private static function encodedHeader(string $value): string
    {
        $words = [];
        while ($value !== '') {
            $part = mb_strcut($value, 0, 42, 'UTF-8');
            $value = substr($value, strlen($part));
            $words[] = '=?UTF-8?B?' . base64_encode($part) . '?=';
        }
        return implode("\r\n ", $words);
    }

    private static function capability(array $lines, string $name): bool
    {
        foreach ($lines as $line) if (preg_match('/^' . preg_quote($name, '/') . '(?:\s|$)/iD', $line)) return true;
        return false;
    }

    private static function authMethods(array $lines): array
    {
        foreach ($lines as $line) {
            if (preg_match('/^AUTH(?:=|\s+)(.+)$/iD', $line, $matches)) return preg_split('/\s+/', strtoupper(trim($matches[1]))) ?: [];
        }
        return [];
    }

    private function command($socket, string $command, array $accepted): array
    {
        $this->write($socket, $command . "\r\n");
        return $this->expect($socket, $accepted);
    }

    private function expect($socket, array $accepted): array
    {
        $lines = [];
        $code = null;
        $bytes = 0;
        do {
            $this->socketTimeout($socket);
            $line = @fgets($socket, 2050);
            if (!is_string($line) || !preg_match('/^([0-9]{3})([ -])([^\r\n]*)\r\n$/D', $line, $matches)) self::unavailable();
            $this->remaining();
            $bytes += strlen($line);
            if (count($lines) >= 64 || $bytes > 16384 || ($code !== null && $code !== (int) $matches[1])) self::unavailable();
            $code = (int) $matches[1];
            $lines[] = $matches[3];
        } while ($matches[2] === '-');
        if (!in_array($code, $accepted, true)) self::unavailable();
        return $lines;
    }

    private function write($socket, string $data): void
    {
        $offset = 0;
        $length = strlen($data);
        while ($offset < $length) {
            $this->socketTimeout($socket);
            $written = @fwrite($socket, substr($data, $offset));
            if (!is_int($written) || $written < 1) self::unavailable();
            $offset += $written;
            $this->remaining();
        }
    }

    private function socketTimeout($socket): void
    {
        $left = $this->remaining();
        stream_set_timeout($socket, (int) $left, max(1, (int) (($left - floor($left)) * 1000000)));
    }

    private function remaining(): float
    {
        $left = $this->deadline - microtime(true);
        if ($left <= 0) self::unavailable();
        return $left;
    }

    private static function unavailable(): never
    {
        throw new \RuntimeException('Mail delivery unavailable.');
    }
}
