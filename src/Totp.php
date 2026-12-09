<?php
declare(strict_types=1);

namespace Gallery;

/** Independent RFC 4226/6238 implementation: SHA-1, 30-second steps. */
final class Totp
{
    private const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

    public static function generateSecret(): string
    {
        return self::base32Encode(random_bytes(20));
    }

    public static function base32Encode(string $bytes): string
    {
        $buffer = 0;
        $bits = 0;
        $result = '';
        foreach (str_split($bytes) as $byte) {
            $buffer = ($buffer << 8) | ord($byte);
            $bits += 8;
            while ($bits >= 5) {
                $bits -= 5;
                $result .= self::ALPHABET[($buffer >> $bits) & 31];
            }
            $buffer &= (1 << $bits) - 1;
        }
        if ($bits > 0) {
            $result .= self::ALPHABET[($buffer << (5 - $bits)) & 31];
        }
        return $result;
    }

    private static function decode(string $secret): string
    {
        if (!preg_match('/^[A-Z2-7]{16,128}$/D', $secret)) {
            throw new \InvalidArgumentException('Invalid authenticator secret.');
        }
        $buffer = 0;
        $bits = 0;
        $result = '';
        foreach (str_split($secret) as $character) {
            $buffer = ($buffer << 5) | strpos(self::ALPHABET, $character);
            $bits += 5;
            if ($bits >= 8) {
                $bits -= 8;
                $result .= chr(($buffer >> $bits) & 255);
                $buffer &= (1 << $bits) - 1;
            }
        }
        return $result;
    }

    public static function code(string $secret, int $counter, int $digits = 6): string
    {
        if ($counter < 0 || !in_array($digits, [6, 8], true)) {
            throw new \InvalidArgumentException('Invalid authenticator parameters.');
        }
        $message = pack('N2', intdiv($counter, 4294967296), $counter % 4294967296);
        $hash = hash_hmac('sha1', $message, self::decode($secret), true);
        $offset = ord($hash[19]) & 15;
        $value = unpack('N', substr($hash, $offset, 4))[1] & 0x7fffffff;
        return str_pad((string) ($value % (10 ** $digits)), $digits, '0', STR_PAD_LEFT);
    }

    public static function matchingCounter(string $secret, string $code, int $now, int $lastCounter = -1): ?int
    {
        if ($now < 0 || !preg_match('/^[0-9]{6}$/D', $code)) {
            return null;
        }
        $current = intdiv($now, 30);
        foreach ([$current, $current - 1, $current + 1] as $counter) {
            if ($counter >= 0 && $counter > $lastCounter && hash_equals(self::code($secret, $counter), $code)) {
                return $counter;
            }
        }
        return null;
    }

    public static function encrypt(string $secret, string $key): string
    {
        self::assertKey($key);
        $iv = random_bytes(12);
        $tag = '';
        $ciphertext = openssl_encrypt($secret, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, 'gallery-totp-v1', 16);
        if ($ciphertext === false) {
            throw new \RuntimeException('Unable to encrypt authenticator secret.');
        }
        return 'v1:' . base64_encode($iv . $tag . $ciphertext);
    }

    public static function decrypt(string $cipher, string $key): string
    {
        self::assertKey($key);
        $raw = str_starts_with($cipher, 'v1:') ? base64_decode(substr($cipher, 3), true) : false;
        if ($raw === false || strlen($raw) < 29 || strlen($raw) > 256) {
            throw new \RuntimeException('Invalid encrypted authenticator secret.');
        }
        $secret = openssl_decrypt(substr($raw, 28), 'aes-256-gcm', $key, OPENSSL_RAW_DATA, substr($raw, 0, 12), substr($raw, 12, 16), 'gallery-totp-v1');
        if ($secret === false) {
            throw new \RuntimeException('Unable to decrypt authenticator secret.');
        }
        self::decode($secret);
        return $secret;
    }

    private static function assertKey(string $key): void
    {
        if (strlen($key) !== 32) {
            throw new \RuntimeException('Authenticator encryption requires a 32-byte application key.');
        }
    }
}
