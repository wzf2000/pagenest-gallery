<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\Totp;

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

// RFC 6238 appendix B SHA-1 vectors; no application or external account needed.
$secret = Totp::base32Encode('12345678901234567890');
foreach ([59 => '94287082', 1111111109 => '07081804', 1111111111 => '14050471',
    1234567890 => '89005924', 2000000000 => '69279037', 20000000000 => '65353130'] as $time => $expected) {
    check(Totp::code($secret, intdiv($time, 30), 8) === $expected, 'RFC 6238 SHA-1 vector at ' . $time);
}
foreach (['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'] as $counter => $expected) {
    check(Totp::code($secret, $counter) === $expected, 'RFC 4226 counter ' . $counter);
}
$now = 1234567890;
$counter = intdiv($now, 30);
$code = Totp::code($secret, $counter);
check(Totp::matchingCounter($secret, $code, $now) === $counter, 'Current counter accepted');
check(Totp::matchingCounter($secret, $code, $now, $counter) === null, 'Previously used counter rejected');
check(Totp::matchingCounter($secret, Totp::code($secret, $counter - 1), $now) === $counter - 1, 'One-step clock skew accepted');
check(Totp::matchingCounter($secret, Totp::code($secret, $counter - 2), $now) === null, 'Stale counter rejected');
check(Totp::matchingCounter($secret, '12345a', $now) === null, 'Malformed code rejected');
$key = random_bytes(32);
$encrypted = Totp::encrypt($secret, $key);
check(!str_contains($encrypted, $secret), 'Ciphertext does not contain plaintext');
check(Totp::decrypt($encrypted, $key) === $secret, 'Encryption round trip');
foreach (['wrong-key', 'tampered'] as $case) {
    $threw = false;
    try {
        if ($case === 'wrong-key') {
            Totp::decrypt($encrypted, random_bytes(32));
        } else {
            $raw = base64_decode(substr($encrypted, 3));
            $raw[28] = chr(ord($raw[28]) ^ 1);
            Totp::decrypt('v1:' . base64_encode($raw), $key);
        }
    } catch (RuntimeException) {
        $threw = true;
    }
    check($threw, 'Authenticated encryption rejects ' . $case);
}
check(strlen(Totp::generateSecret()) === 32, 'Generated secret has 160-bit entropy');
echo "PASS: TOTP RFC vectors, clock window/replay rules and authenticated encryption.\n";
