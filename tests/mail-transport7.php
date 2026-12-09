<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\MailTransport;

if (($argv[1] ?? '') === '--trusted-send') {
    try {
        $transport = new MailTransport(json_decode(stream_get_contents(STDIN), true, 16, JSON_THROW_ON_ERROR));
        $transport->send('recipient@example.test', 'Synthetic verified TLS', 'Synthetic body only.');
        echo 'OK';
        exit;
    } catch (Throwable) {
        echo 'FAILED';
        exit(1);
    }
}

function demand(bool $value, string $code): void
{
    if (!$value) throw new RuntimeException($code);
}

function rejected(callable $action): void
{
    try {
        $action();
    } catch (RuntimeException $error) {
        demand($error->getMessage() === 'Mail delivery unavailable.', 'ANONYMOUS_ERROR');
        return;
    }
    throw new RuntimeException('EXPECTED_REJECTION');
}

function config(int $port): array
{
    return ['host' => '127.0.0.1', 'port' => $port, 'encryption' => 'none',
        'allow_insecure_local' => true, 'from_address' => 'sender@example.test', 'from_name' => '测试图库', 'timeout' => 3];
}

/** A single loopback SMTP connection. Capture crosses only a private socket pair. */
function fixture(callable $server, callable $client): array
{
    $listener = @stream_socket_server('tcp://127.0.0.1:0', $errorCode, $errorMessage);
    demand(is_resource($listener), 'LOOPBACK_PERMISSION_REQUIRED');
    $port = (int) substr(strrchr(stream_socket_get_name($listener, false), ':'), 1);
    $ipc = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, STREAM_IPPROTO_IP);
    demand(is_array($ipc), 'IPC_REQUIRED');
    $pid = pcntl_fork();
    demand($pid >= 0, 'FORK_REQUIRED');
    if ($pid === 0) {
        fclose($ipc[0]);
        $peer = @stream_socket_accept($listener, 5);
        $result = ['ok' => false];
        try {
            demand(is_resource($peer), 'CLIENT_REQUIRED');
            stream_set_timeout($peer, 5);
            $result = ['ok' => true, 'capture' => $server($peer)];
        } catch (Throwable) {
            $result = ['ok' => false];
        } finally {
            if (is_resource($peer)) fclose($peer);
            fclose($listener);
        }
        fwrite($ipc[1], json_encode($result, JSON_THROW_ON_ERROR));
        fclose($ipc[1]);
        exit($result['ok'] ? 0 : 1);
    }
    fclose($ipc[1]);
    fclose($listener);
    try {
        $client($port);
        stream_set_timeout($ipc[0], 8);
        $data = stream_get_contents($ipc[0]);
        pcntl_waitpid($pid, $status);
        $result = json_decode($data, true, 32, JSON_THROW_ON_ERROR);
        demand(pcntl_wifexited($status) && pcntl_wexitstatus($status) === 0 && ($result['ok'] ?? false), 'FIXTURE_SERVER_FAILED');
        return $result['capture'];
    } finally {
        fclose($ipc[0]);
        if (pcntl_waitpid($pid, $status, WNOHANG) === 0) {
            posix_kill($pid, SIGTERM);
            pcntl_waitpid($pid, $status);
        }
    }
}

function line($peer): string
{
    $line = fgets($peer, 8192);
    demand(is_string($line) && str_ends_with($line, "\r\n"), 'SMTP_COMMAND_REQUIRED');
    return substr($line, 0, -2);
}

$checks = [];
try {
    foreach ([
        ['host' => 'smtp.example.test', 'encryption' => 'none', 'allow_insecure_local' => true],
        ['host' => 'localhost'], ['allow_insecure_local' => false],
        ['username' => 'fixture', 'password' => 'fixture-secret'],
        ['port' => '587'], ['timeout' => 0], ['encryption' => 'invalid'],
        ['host' => "smtp.example.test\r\n"], ['from_address' => "a@example.test\r\nBcc: b@example.test"],
        ['from_name' => "Gallery\nBcc: x@example.test"], ['unknown' => true],
    ] as $invalid) rejected(fn() => new MailTransport(array_replace(config(2525), $invalid)));
    $checks[] = 'Strict configuration rejects public plaintext, credentialed plaintext, unknown fields and header injection';

    $capture = fixture(function ($peer): array {
        fwrite($peer, "220 fixture ready\r\n");
        $commands = [line($peer)];
        fwrite($peer, "250-fixture\r\n250 SIZE 524288\r\n");
        $commands[] = line($peer); fwrite($peer, "250 sender accepted\r\n");
        $commands[] = line($peer); fwrite($peer, "250 recipient accepted\r\n");
        $commands[] = line($peer); fwrite($peer, "354 Send message\r\n");
        $message = '';
        while (($current = fgets($peer, 8192)) !== false && $current !== ".\r\n") $message .= $current;
        demand($current === ".\r\n", 'DATA_TERMINATOR');
        fwrite($peer, "250 accepted\r\n");
        $commands[] = line($peer);
        return ['commands' => $commands, 'message' => $message];
    }, function (int $port): void {
        putenv('HTTP_PROXY=http://127.0.0.1:1'); putenv('HTTPS_PROXY=http://127.0.0.1:1'); putenv('ALL_PROXY=socks5://127.0.0.1:1');
        try {
            (new MailTransport(config($port)))->send('recipient@example.test', '确认您的邮箱', "Line one\n.\nhttps://example.test/account/verify?token=synthetic-only\n");
        } finally { putenv('HTTP_PROXY'); putenv('HTTPS_PROXY'); putenv('ALL_PROXY'); }
    });
    demand($capture['commands'] === ['EHLO example.test', 'MAIL FROM:<sender@example.test>', 'RCPT TO:<recipient@example.test>', 'DATA', 'QUIT'], 'EXPECTED_SMTP_FLOW');
    [$headers, $body] = explode("\r\n\r\n", $capture['message'], 2);
    demand(str_contains($headers, 'Subject: =?UTF-8?B?') && str_contains($headers, 'From: =?UTF-8?B?'), 'ENCODED_HEADERS');
    demand(str_contains($headers, 'Content-Transfer-Encoding: base64') && str_contains($headers, 'To: <recipient@example.test>'), 'SAFE_MIME');
    demand(base64_decode($body, true) === "Line one\r\n.\r\nhttps://example.test/account/verify?token=synthetic-only\r\n", 'BODY_BYTES_PRESERVED');
    $checks[] = 'Direct SMTP ignores proxy environment and preserves UTF8 headers and normalized body with bounded MIME framing';

    $transport = new MailTransport(config(2525));
    rejected(fn() => $transport->send("a@example.test\r\nBcc: b@example.test", 'valid', 'body'));
    rejected(fn() => $transport->send('a@example.test', "Confirm\r\nBcc: b@example.test", 'body'));
    rejected(fn() => $transport->send('a@example.test', 'valid', str_repeat('x', 262145)));
    rejected(fn() => $transport->send('a@example.test', 'valid', "body\0suffix"));
    $checks[] = 'Recipient/subject header injection and excessive or malformed message bodies fail before connection';

    $capture = fixture(function ($peer): array {
        fwrite($peer, "220 fixture\r\n"); $commands = [line($peer)];
        fwrite($peer, "250 fixture\r\n"); $commands[] = line($peer);
        fwrite($peer, "250 accepted\r\n"); $commands[] = line($peer);
        fwrite($peer, "550 private-provider-diagnostic-must-not-leak\r\n");
        return ['commands' => $commands];
    }, fn(int $port) => rejected(fn() => (new MailTransport(config($port)))->send('a@example.test', 'subject', 'body')));
    demand(count($capture['commands']) === 3 && !in_array('DATA', $capture['commands'], true), 'NO_DATA_AFTER_REJECTED_RECIPIENT');
    $checks[] = 'Rejected SMTP recipient produces anonymous failure without provider response or message delivery';

    $capture = fixture(function ($peer): array {
        fwrite($peer, "220 fixture\r\n"); $commands = [line($peer)];
        fwrite($peer, "250-fixture\r\n250 AUTH LOGIN PLAIN\r\n");
        $next = fgets($peer, 8192);
        return ['commands' => $commands, 'after_ehlo' => $next];
    }, fn(int $port) => rejected(fn() => (new MailTransport(array_replace(config($port), [
        'encryption' => 'starttls', 'username' => 'synthetic-user', 'password' => 'synthetic-private-password',
    ])))->send('a@example.test', 'subject', 'body')));
    demand($capture['after_ehlo'] === false, 'NO_AUTH_ON_MISSING_STARTTLS');
    $checks[] = 'Missing STARTTLS capability fails closed before any credentials or envelope are sent';

    $tlsDirectory = sys_get_temp_dir() . '/gallery-mail-tls-' . bin2hex(random_bytes(8));
    demand(mkdir($tlsDirectory, 0700), 'TLS_FIXTURE_DIRECTORY');
    $certFile = $tlsDirectory . '/server.pem';
    try {
        $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        demand($key !== false, 'TLS_FIXTURE_KEY');
        $csr = openssl_csr_new(['commonName' => 'synthetic-untrusted.example.test'], $key, ['digest_alg' => 'sha256']);
        $cert = openssl_csr_sign($csr, null, $key, 1, ['digest_alg' => 'sha256']);
        demand($cert !== false && openssl_x509_export($cert, $certificate) && openssl_pkey_export($key, $private), 'TLS_FIXTURE_CERTIFICATE');
        file_put_contents($certFile, $certificate . $private); chmod($certFile, 0600);
        $capture = fixture(function ($peer) use ($certFile): array {
            fwrite($peer, "220 fixture\r\n"); line($peer);
            fwrite($peer, "250-fixture\r\n250 STARTTLS\r\n");
            demand(line($peer) === 'STARTTLS', 'STARTTLS_REQUIRED');
            fwrite($peer, "220 Begin TLS\r\n");
            stream_context_set_option($peer, 'ssl', 'local_cert', $certFile);
            stream_context_set_option($peer, 'ssl', 'verify_peer', false);
            stream_context_set_option($peer, 'ssl', 'allow_self_signed', true);
            $negotiated = @stream_socket_enable_crypto($peer, true, STREAM_CRYPTO_METHOD_TLS_SERVER);
            return ['negotiated' => $negotiated];
        }, fn(int $port) => rejected(fn() => (new MailTransport(array_replace(config($port), [
            'encryption' => 'starttls', 'username' => 'synthetic-user', 'password' => 'synthetic-private-password',
        ])))->send('a@example.test', 'subject', 'body')));
        demand($capture['negotiated'] !== true, 'UNTRUSTED_TLS_REJECTED');
    } finally {
        if (is_file($certFile)) unlink($certFile);
        rmdir($tlsDirectory);
    }
    $checks[] = 'STARTTLS rejects an untrusted self-signed certificate before authentication';

    $tlsDirectory = sys_get_temp_dir() . '/gallery-mail-tls-trusted-' . bin2hex(random_bytes(8));
    demand(mkdir($tlsDirectory, 0700), 'TRUSTED_TLS_FIXTURE_DIRECTORY');
    try {
        $opensslFile = $tlsDirectory . '/openssl.cnf';
        file_put_contents($opensslFile, "[req]\ndistinguished_name=dn\n[dn]\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n[v3_server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\n");
        $options = ['config' => $opensslFile, 'digest_alg' => 'sha256'];
        $rootKey = openssl_pkey_new(['private_key_bits' => 2048]);
        $rootCsr = openssl_csr_new(['commonName' => 'Synthetic mail fixture root'], $rootKey, $options);
        $rootCert = openssl_csr_sign($rootCsr, null, $rootKey, 1, $options + ['x509_extensions' => 'v3_ca']);
        $serverKey = openssl_pkey_new(['private_key_bits' => 2048]);
        $serverCsr = openssl_csr_new(['commonName' => '127.0.0.1'], $serverKey, $options);
        $serverCert = openssl_csr_sign($serverCsr, $rootCert, $rootKey, 1, $options + ['x509_extensions' => 'v3_server']);
        demand($rootCert !== false && $serverCert !== false && openssl_x509_export($rootCert, $rootPem)
            && openssl_x509_export($serverCert, $serverPem) && openssl_pkey_export($serverKey, $serverPrivate), 'TRUSTED_TLS_CERTIFICATES');
        $caFile = $tlsDirectory . '/ca.pem'; $serverFile = $tlsDirectory . '/server.pem';
        file_put_contents($caFile, $rootPem); file_put_contents($serverFile, $serverPem . $rootPem . $serverPrivate);
        chmod($caFile, 0600); chmod($serverFile, 0600);
        foreach (['starttls' => 'PLAIN', 'tls' => 'LOGIN'] as $encryption => $authentication) {
            $capture = fixture(function ($peer) use ($serverFile, $encryption, $authentication): array {
                stream_context_set_option($peer, 'ssl', 'local_cert', $serverFile);
                stream_context_set_option($peer, 'ssl', 'verify_peer', false);
                if ($encryption === 'tls') demand(@stream_socket_enable_crypto($peer, true, STREAM_CRYPTO_METHOD_TLS_SERVER) === true, 'IMPLICIT_TLS_HANDSHAKE');
                fwrite($peer, "220 fixture\r\n"); demand(str_starts_with(line($peer), 'EHLO '), 'EHLO_REQUIRED');
                if ($encryption === 'starttls') {
                    fwrite($peer, "250-fixture\r\n250 STARTTLS\r\n"); demand(line($peer) === 'STARTTLS', 'STARTTLS_REQUIRED');
                    fwrite($peer, "220 Begin TLS\r\n");
                    demand(@stream_socket_enable_crypto($peer, true, STREAM_CRYPTO_METHOD_TLS_SERVER) === true, 'STARTTLS_HANDSHAKE');
                    demand(str_starts_with(line($peer), 'EHLO '), 'EHLO_AFTER_TLS_REQUIRED');
                }
                fwrite($peer, "250-fixture\r\n250 AUTH " . $authentication . "\r\n");
                if ($authentication === 'PLAIN') {
                    demand(line($peer) === 'AUTH PLAIN ' . base64_encode("\0synthetic-user\0synthetic-password"), 'AUTH_PLAIN_PROOF');
                } else {
                    demand(line($peer) === 'AUTH LOGIN', 'AUTH_LOGIN_REQUIRED'); fwrite($peer, "334 VXNlcm5hbWU6\r\n");
                    demand(line($peer) === base64_encode('synthetic-user'), 'AUTH_LOGIN_USERNAME'); fwrite($peer, "334 UGFzc3dvcmQ6\r\n");
                    demand(line($peer) === base64_encode('synthetic-password'), 'AUTH_LOGIN_PASSWORD');
                }
                fwrite($peer, "235 authenticated\r\n"); demand(line($peer) === 'MAIL FROM:<sender@example.test>', 'TLS_SENDER');
                fwrite($peer, "250 accepted\r\n"); demand(line($peer) === 'RCPT TO:<recipient@example.test>', 'TLS_RECIPIENT');
                fwrite($peer, "250 accepted\r\n"); demand(line($peer) === 'DATA', 'TLS_DATA'); fwrite($peer, "354 continue\r\n");
                $bytes = 0;
                while (($current = fgets($peer, 8192)) !== false && $current !== ".\r\n") $bytes += strlen($current);
                demand($current === ".\r\n" && $bytes > 100, 'TLS_MESSAGE'); fwrite($peer, "250 accepted\r\n");
                demand(line($peer) === 'QUIT', 'TLS_QUIT');
                return ['tls_verified' => true, 'authentication' => $authentication];
            }, function (int $port) use ($caFile, $encryption): void {
                $pipes = [];
                $process = proc_open([PHP_BINARY, '-d', 'openssl.cafile=' . $caFile, __FILE__, '--trusted-send'],
                    [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
                demand(is_resource($process), 'TLS_CLIENT_PROCESS');
                fwrite($pipes[0], json_encode(array_replace(config($port), ['encryption' => $encryption,
                    'username' => 'synthetic-user', 'password' => 'synthetic-password']), JSON_THROW_ON_ERROR)); fclose($pipes[0]);
                $result = stream_get_contents($pipes[1]); $errors = stream_get_contents($pipes[2]); fclose($pipes[1]); fclose($pipes[2]);
                demand(proc_close($process) === 0 && $result === 'OK' && $errors === '', 'VERIFIED_TLS_CLIENT');
            });
            demand($capture['tls_verified'] === true && $capture['authentication'] === $authentication, 'TLS_AUTH_CAPTURE');
        }
    } finally {
        foreach (glob($tlsDirectory . '/*') ?: [] as $temporary) unlink($temporary);
        rmdir($tlsDirectory);
    }
    $checks[] = 'Trusted synthetic CA and IP SAN preserve TLS verification for STARTTLS/AUTH PLAIN and implicit TLS/AUTH LOGIN';

    fixture(function ($peer): array {
        fwrite($peer, "220-first line\r\n250 inconsistent code\r\n");
        return [];
    }, fn(int $port) => rejected(fn() => (new MailTransport(config($port)))->send('a@example.test', 'subject', 'body')));
    fixture(function ($peer): array {
        fwrite($peer, "220 fixture\r\n"); line($peer);
        @fwrite($peer, str_repeat("250-capability\r\n", 65) . "250 done\r\n");
        return [];
    }, fn(int $port) => rejected(fn() => (new MailTransport(config($port)))->send('a@example.test', 'subject', 'body')));
    $checks[] = 'Malformed multiline replies and excessive capability lists are rejected';

    fixture(function ($peer): array {
        fwrite($peer, "220 fixture\r\n"); line($peer); usleep(1700000);
        return [];
    }, function (int $port): void {
        $start = microtime(true);
        rejected(fn() => (new MailTransport(array_replace(config($port), ['timeout' => 1])))->send('a@example.test', 'subject', 'body'));
        demand(microtime(true) - $start < 1.5, 'BOUNDED_REPLY_DEADLINE');
    });
    $checks[] = 'SMTP reply stalls respect the shared operation deadline';
    echo json_encode(['ok' => true, 'groups' => count($checks), 'checks' => $checks, 'external_smtp_requests' => 0,
        'synthetic_messages_only' => true, 'synthetic_verified_tls_delivery_tested' => true,
        'real_tls_delivery_tested' => false], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE) . PHP_EOL;
} catch (Throwable $error) {
    fwrite(STDERR, json_encode(['ok' => false, 'error_code' => get_class($error), 'completed_groups' => count($checks)]) . PHP_EOL);
    exit(1);
}
