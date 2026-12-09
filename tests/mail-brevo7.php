<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\MailTransport;

function demand(bool $value, string $code): void
{
    if (!$value) throw new RuntimeException($code);
}

function rejected(callable $operation): void
{
    try {
        $operation();
    } catch (RuntimeException $error) {
        demand($error->getMessage() === 'Mail delivery unavailable.', 'ANONYMOUS_ERROR_REQUIRED');
        demand($error->getPrevious() === null, 'NO_PROVIDER_EXCEPTION_CHAIN');
        return;
    }
    throw new RuntimeException('REJECTION_REQUIRED');
}

function settings(): array
{
    return ['provider' => 'brevo', 'api_key' => 'synthetic-private-brevo-key', 'from_address' => 'sender@example.test',
        'from_name' => '测试图库', 'timeout' => 3];
}

$checks = [];
try {
    $valid = MailTransport::validate(settings());
    demand($valid['provider'] === 'brevo' && $valid['timeout'] === 3, 'BREVO_CONFIGURATION');
    $smtp = MailTransport::validate(['host' => 'smtp.example.test', 'from_address' => 'sender@example.test']);
    demand($smtp['provider'] === 'smtp' && $smtp['encryption'] === 'starttls', 'SMTP_BACKWARD_COMPATIBILITY');
    foreach ([
        ['provider' => 'invalid'], ['provider' => ['brevo']], ['api_key' => 'short'],
        ['api_key' => "synthetic-key\r\nInjected: yes"], ['api_key' => str_repeat('x', 4097)],
        ['endpoint' => 'https://attacker.example.test'], ['host' => 'attacker.example.test'], ['transport' => 'fixture'],
        ['from_address' => "sender@example.test\r\nBcc: another@example.test"], ['from_name' => "Gallery\n"],
        ['timeout' => 31], ['timeout' => '3'], ['timeout' => 0],
    ] as $invalid) rejected(fn() => new MailTransport(array_replace(settings(), $invalid)));
    $checks[] = 'Brevo configuration validates provider and header-safe credentials while preserving legacy SMTP defaults';

    $requests = [];
    foreach ([200, 201] as $success) {
        $transport = new MailTransport(settings(), function ($url, $headers, $payload, $policy) use (&$requests, $success): array {
            demand($url === 'https://api.brevo.com/v3/smtp/email', 'FIXED_OFFICIAL_ENDPOINT');
            demand($headers === ['accept: application/json', 'content-type: application/json', 'api-key: synthetic-private-brevo-key',
                'User-Agent: Gallery-Replacement'], 'AUTHENTICATION_HEADERS');
            demand($policy === ['timeout' => 3, 'connect_timeout' => 3, 'response_limit' => 65536,
                'follow_redirects' => false, 'verify_tls' => true, 'proxy_disabled' => true], 'FIXED_NETWORK_POLICY');
            $body = json_decode($payload, true, 16, JSON_THROW_ON_ERROR);
            demand($body === ['sender' => ['email' => 'sender@example.test', 'name' => '测试图库'],
                'to' => [['email' => 'recipient@example.test']], 'subject' => '请确认邮箱',
                'textContent' => "Confirm this synthetic link:\r\nhttps://example.test/account/verify?token=synthetic-only"], 'EXACT_TEXT_PAYLOAD');
            demand(!str_contains($payload, 'synthetic-private-brevo-key'), 'KEY_NOT_IN_MESSAGE_BODY');
            $requests[] = ['status' => $success];
            return ['status' => $success, 'body' => '{"messageId":"<synthetic-accepted@example.test>"}'];
        });
        $transport->send('recipient@example.test', '请确认邮箱', "Confirm this synthetic link:\nhttps://example.test/account/verify?token=synthetic-only");
    }
    demand(count($requests) === 2, 'BOTH_ACCEPTED_HTTP_STATUS_CODES');
    $checks[] = 'Fixed official endpoint, authentication headers, one-recipient text payload and direct verified TLS policy accept 200/201';

    foreach ([0, 204, 301, 302, 307, 400, 401, 403, 429, 500, 503, '201'] as $status) {
        $transport = new MailTransport(settings(), fn() => ['status' => $status,
            'body' => '{"messageId":"<synthetic@example.test>","provider_private_diagnostic":"never-public"}']);
        rejected(fn() => $transport->send('recipient@example.test', 'subject', 'synthetic-body'));
    }
    $checks[] = 'Redirects, denied authentication, rate limits, server errors and unexpected status types produce anonymous failure';

    foreach ([
        '', 'not-json-private-provider-diagnostic', 'null', '[]', '{}', '{"messageId":null}', '{"messageId":[]}',
        '{"messageId":""}', '{"messageId":"bad\\nmessage"}', '{"messageId":"bad message"}',
        '{"messageId":"<synthetic@example.test>","error":"private-provider-diagnostic"}',
        '{"messageId":"<synthetic@example.test>","code":"private-provider-diagnostic"}',
        '{"messageId":"' . str_repeat('x', 1025) . '"}', str_repeat('x', 65537), "\xff",
    ] as $body) {
        $transport = new MailTransport(settings(), fn() => ['status' => 201, 'body' => $body]);
        rejected(fn() => $transport->send('recipient@example.test', 'subject', 'synthetic-body'));
    }
    $checks[] = 'Malformed or oversized responses, missing or invalid message IDs and provider error payloads fail without response leakage';

    foreach ([
        fn() => throw new LogicException('private-api-key-and-provider-message-must-not-leak'),
        fn() => ['status' => 201, 'body' => '{"messageId":"<synthetic@example.test>"}', 'ok' => false],
        fn() => false,
    ] as $failure) {
        $transport = new MailTransport(settings(), $failure);
        rejected(fn() => $transport->send('recipient@example.test', 'subject', 'synthetic-body'));
    }
    $late = new MailTransport(array_replace(settings(), ['timeout' => 1]), function (): array {
        usleep(1100000);
        return ['status' => 201, 'body' => '{"messageId":"<synthetic@example.test>"}'];
    });
    rejected(fn() => $late->send('recipient@example.test', 'subject', 'synthetic-body'));
    $checks[] = 'Transport exceptions, failed transfers and responses after the total deadline are rejected anonymously';

    $calls = 0;
    $transport = new MailTransport(settings(), function () use (&$calls): array {
        $calls++;
        return ['status' => 201, 'body' => '{"messageId":"<synthetic@example.test>"}'];
    });
    rejected(fn() => $transport->send("recipient@example.test\r\nBcc: other@example.test", 'subject', 'body'));
    rejected(fn() => $transport->send('recipient@example.test', "subject\r\nHeader: injected", 'body'));
    rejected(fn() => $transport->send('recipient@example.test', 'subject', str_repeat('x', 262145)));
    rejected(fn() => $transport->send('recipient@example.test', 'subject', "\xff"));
    demand($calls === 0, 'INVALID_MESSAGE_REJECTED_BEFORE_TRANSPORT');
    $checks[] = 'Address/header injection and invalid or excessive message bodies are rejected before any API request';
    echo json_encode(['ok' => true, 'groups' => count($checks), 'checks' => $checks,
        'official_reference' => 'https://developers.brevo.com/docs/send-a-transactional-email',
        'fixed_endpoint' => 'https://api.brevo.com/v3/smtp/email',
        'external_api_requests' => 0, 'synthetic_messages_only' => true,
        'real_delivery_tested' => false], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE) . PHP_EOL;
} catch (Throwable $error) {
    fwrite(STDERR, json_encode(['ok' => false, 'error_code' => get_class($error), 'completed_groups' => count($checks)]) . PHP_EOL);
    exit(1);
}
