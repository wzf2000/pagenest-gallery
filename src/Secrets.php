<?php
declare(strict_types=1);

namespace Gallery;

/** Authenticated encryption helper (AES-256-GCM) backed by the preserved application key. */
final class Secrets
{
    public static function encrypt(string $plaintext, string $key, string $aad = 'gallery-secret-v1'): string
    {
        self::assertKey($key);
        $iv = random_bytes(12);
        $tag = '';
        $ciphertext = openssl_encrypt($plaintext, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag, $aad, 16);
        if (!is_string($ciphertext)) {
            throw new \RuntimeException('Unable to encrypt protected secret.');
        }
        return 'v1:' . base64_encode($iv . $tag . $ciphertext);
    }

    public static function decrypt(string $cipher, string $key, string $aad = 'gallery-secret-v1'): string
    {
        self::assertKey($key);
        $raw = str_starts_with($cipher, 'v1:') ? base64_decode(substr($cipher, 3), true) : false;
        if (!is_string($raw) || strlen($raw) < 28 || strlen($raw) > 131072) {
            throw new \RuntimeException('Invalid encrypted secret payload.');
        }
        $plaintext = openssl_decrypt(
            substr($raw, 28),
            'aes-256-gcm',
            $key,
            OPENSSL_RAW_DATA,
            substr($raw, 0, 12),
            substr($raw, 12, 16),
            $aad
        );
        if (!is_string($plaintext)) {
            throw new \RuntimeException('Unable to decrypt protected secret.');
        }
        return $plaintext;
    }

    public static function encryptWithApp(App $app, string $plaintext, string $aad = 'gallery-secret-v1'): string
    {
        return self::encrypt($plaintext, (string) ($app->config['secret_key'] ?? ''), $aad);
    }

    public static function decryptWithApp(App $app, string $cipher, string $aad = 'gallery-secret-v1'): string
    {
        return self::decrypt($cipher, (string) ($app->config['secret_key'] ?? ''), $aad);
    }

    private static function assertKey(string $key): void
    {
        if (strlen($key) !== 32) {
            throw new \RuntimeException('Application encryption requires a 32-byte key.');
        }
    }
}
