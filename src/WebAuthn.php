<?php
declare(strict_types=1);

namespace Gallery;

/**
 * Pure PHP 8.2 zero-dependency WebAuthn / Passkey verifier.
 * Includes a strictly bounded RFC 8949 minimal CBOR decoder and COSE -> ASN.1 DER/PEM encoder
 * for ES256 (P-256, alg -7) and RS256 (RSA SHA-256, alg -257).
 */
final class WebAuthn
{
    public const ALG_ES256 = -7;
    public const ALG_RS256 = -257;
    public const SUPPORTED_ALGS = [self::ALG_ES256, self::ALG_RS256];

    private const MAX_CBOR_BYTES = 65536;
    private const MAX_CBOR_DEPTH = 8;
    private const MAX_CBOR_ELEMENTS = 64;

    public static function base64UrlEncode(string $binary): string
    {
        return rtrim(strtr(base64_encode($binary), '+/', '-_'), '=');
    }

    public static function base64UrlDecode(string $encoded): string
    {
        if ($encoded === '' || strlen($encoded) > 131072 || !preg_match('/^[A-Za-z0-9_-]+={0,2}$/D', $encoded)) {
            throw new HttpError(422, 'Base64URL 数据格式无效');
        }
        $normalized = strtr(rtrim($encoded, '='), '-_', '+/');
        $pad = (4 - (strlen($normalized) % 4)) % 4;
        $decoded = base64_decode($normalized . str_repeat('=', $pad), true);
        if (!is_string($decoded)) {
            throw new HttpError(422, 'Base64URL 数据解码失败');
        }
        return $decoded;
    }

    public static function expectedOrigin(App $app): string
    {
        $parts = parse_url($app->baseUrl());
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new \RuntimeException('Invalid application base URL.');
        }
        $scheme = strtolower((string) $parts['scheme']);
        $host = strtolower((string) $parts['host']);
        $port = isset($parts['port']) ? (int) $parts['port'] : null;
        $defaultPort = $scheme === 'https' ? 443 : 80;
        return $scheme . '://' . $host . (($port !== null && $port !== $defaultPort) ? ':' . $port : '');
    }

    public static function rpIdFromOrigin(string $origin): string
    {
        $host = parse_url($origin, PHP_URL_HOST);
        if (!is_string($host) || $host === '') {
            throw new \RuntimeException('Unable to derive WebAuthn RP ID from origin.');
        }
        return strtolower(trim($host, '[]'));
    }

    /**
     * Strictly bounded RFC 8949 minimal CBOR decoder.
     * Supports major types 0 (uint), 1 (nint), 2 (bstr), 3 (tstr), 4 (array), 5 (map), 7 (bool/null).
     *
     * @return array{0: mixed, 1: int} [decodedValue, nextOffset]
     */
    public static function decodeCbor(string $bytes, bool $requireExact = true): array
    {
        $len = strlen($bytes);
        if ($len === 0 || $len > self::MAX_CBOR_BYTES) {
            throw new HttpError(422, 'CBOR 数据长度超出限制');
        }
        $offset = 0;
        $elements = 0;
        $value = self::readCborItem($bytes, $len, $offset, 0, $elements);
        if ($requireExact && $offset !== $len) {
            throw new HttpError(422, 'CBOR 数据包含多余尾部字节');
        }
        return [$value, $offset];
    }

    /**
     * Converts a decoded COSE_Key map into SubjectPublicKeyInfo PEM.
     *
     * @return array{pem: string, alg: int}
     */
    public static function coseToPem(array $cose): array
    {
        $kty = $cose[1] ?? null;
        $alg = $cose[3] ?? null;
        if (!is_int($kty) || !is_int($alg)) {
            throw new HttpError(422, 'COSE 公钥缺少 kty 或 alg 字段');
        }

        if ($alg === self::ALG_ES256 && $kty === 2) {
            $crv = $cose[-1] ?? null;
            $x = $cose[-2] ?? null;
            $y = $cose[-3] ?? null;
            if ($crv !== 1 || !is_string($x) || !is_string($y) || strlen($x) !== 32 || strlen($y) !== 32) {
                throw new HttpError(422, 'ES256 COSE 公钥参数无效');
            }
            $algId = self::derSequence(
                self::derRawOid("\x2a\x86\x48\xce\x3d\x02\x01") // id-ecPublicKey
                . self::derRawOid("\x2a\x86\x48\xce\x3d\x03\x01\x07") // prime256v1 (P-256)
            );
            $ecPoint = "\x04" . $x . $y;
            $spki = self::derSequence($algId . self::derBitString($ecPoint));
            $pem = self::derToPem($spki, 'PUBLIC KEY');
            self::assertValidPublicKey($pem, OPENSSL_KEYTYPE_EC, 'prime256v1');
            return ['pem' => $pem, 'alg' => self::ALG_ES256];
        }

        if ($alg === self::ALG_RS256 && $kty === 3) {
            $n = $cose[-1] ?? null;
            $e = $cose[-2] ?? null;
            if (!is_string($n) || !is_string($e) || strlen($n) < 128 || strlen($n) > 1024 || strlen($e) < 1 || strlen($e) > 16) {
                throw new HttpError(422, 'RS256 COSE 公钥参数无效');
            }
            $rsaPub = self::derSequence(self::derInteger($n) . self::derInteger($e));
            $algId = self::derSequence(
                self::derRawOid("\x2a\x86\x48\x86\xf7\x0d\x01\x01\x01") // rsaEncryption
                . "\x05\x00" // NULL
            );
            $spki = self::derSequence($algId . self::derBitString($rsaPub));
            $pem = self::derToPem($spki, 'PUBLIC KEY');
            self::assertValidPublicKey($pem, OPENSSL_KEYTYPE_RSA, null);
            return ['pem' => $pem, 'alg' => self::ALG_RS256];
        }

        throw new HttpError(422, '仅支持 ES256 (-7) 与 RS256 (-257) 通行密钥算法');
    }

    /**
     * Verifies a WebAuthn registration attestation response.
     *
     * @return array{credential_id_b64: string, public_key_pem: string, alg: int, sign_count: int}
     */
    public static function verifyRegistration(
        string $clientDataJsonB64u,
        string $attestationObjectB64u,
        string $expectedChallengeB64u,
        string $expectedOrigin,
        string $expectedRpId
    ): array {
        self::validateClientData($clientDataJsonB64u, 'webauthn.create', $expectedChallengeB64u, $expectedOrigin);

        $attRaw = self::base64UrlDecode($attestationObjectB64u);
        [$attObj] = self::decodeCbor($attRaw, true);
        if (!is_array($attObj) || !is_string($attObj['authData'] ?? null)) {
            throw new HttpError(422, 'attestationObject 缺少有效 authData');
        }
        $authData = $attObj['authData'];
        $authLen = strlen($authData);
        if ($authLen < 55) {
            throw new HttpError(422, 'authenticatorData 长度不足');
        }

        $rpIdHash = substr($authData, 0, 32);
        if (!hash_equals(hash('sha256', $expectedRpId, true), $rpIdHash)) {
            throw new HttpError(422, '通行密钥 RP ID 校验失败');
        }
        $flags = ord($authData[32]);
        if (($flags & 0x01) !== 0x01) {
            throw new HttpError(422, '通行密钥未完成用户存在确认 (UP)');
        }
        if (($flags & 0x40) !== 0x40) {
            throw new HttpError(422, 'attestation authData 缺少凭证数据标志 (AT)');
        }
        $signCount = (int) unpack('N', substr($authData, 33, 4))[1];

        // 16 bytes AAGUID at offset 37..52, 2 bytes credentialIdLength at 53..54
        $credIdLen = (int) unpack('n', substr($authData, 53, 2))[1];
        if ($credIdLen < 1 || $credIdLen > 1024 || $authLen < 55 + $credIdLen + 1) {
            throw new HttpError(422, '通行密钥 credentialId 长度无效');
        }
        $credId = substr($authData, 55, $credIdLen);
        $coseSlice = substr($authData, 55 + $credIdLen);
        [$coseKey] = self::decodeCbor($coseSlice, false);
        if (!is_array($coseKey)) {
            throw new HttpError(422, '通行密钥 COSE 公钥格式无效');
        }

        $converted = self::coseToPem($coseKey);
        return [
            'credential_id_b64' => self::base64UrlEncode($credId),
            'public_key_pem' => $converted['pem'],
            'alg' => $converted['alg'],
            'sign_count' => $signCount,
        ];
    }

    /**
     * Verifies a WebAuthn authentication assertion response.
     *
     * @return array{sign_count: int}
     */
    public static function verifyAssertion(
        string $clientDataJsonB64u,
        string $authenticatorDataB64u,
        string $signatureB64u,
        string $expectedChallengeB64u,
        string $expectedOrigin,
        string $expectedRpId,
        string $publicKeyPem,
        int $storedSignCount
    ): array {
        $clientDataRaw = self::validateClientData($clientDataJsonB64u, 'webauthn.get', $expectedChallengeB64u, $expectedOrigin);

        $authData = self::base64UrlDecode($authenticatorDataB64u);
        if (strlen($authData) < 37) {
            throw new HttpError(422, 'authenticatorData 长度不足');
        }
        $rpIdHash = substr($authData, 0, 32);
        if (!hash_equals(hash('sha256', $expectedRpId, true), $rpIdHash)) {
            throw new HttpError(403, '通行密钥 RP ID 校验失败');
        }
        $flags = ord($authData[32]);
        if (($flags & 0x01) !== 0x01) {
            throw new HttpError(403, '通行密钥未完成用户存在确认 (UP)');
        }
        $newSignCount = (int) unpack('N', substr($authData, 33, 4))[1];
        if ($storedSignCount > 0 && $newSignCount > 0 && $newSignCount <= $storedSignCount) {
            throw new HttpError(403, '检测到异常的通行密钥签名计数，登录已被拒绝');
        }

        $signature = self::base64UrlDecode($signatureB64u);
        if ($signature === '' || strlen($signature) > 1024) {
            throw new HttpError(422, '通行密钥签名格式无效');
        }
        $key = openssl_pkey_get_public($publicKeyPem);
        if ($key === false) {
            throw new HttpError(500, '已保存的通行密钥公钥无效');
        }
        $signedData = $authData . hash('sha256', $clientDataRaw, true);
        $verified = openssl_verify($signedData, $signature, $key, OPENSSL_ALGO_SHA256);
        if ($verified !== 1) {
            throw new HttpError(401, '通行密钥签名校验失败');
        }

        return [
            'sign_count' => max($storedSignCount, $newSignCount),
        ];
    }

    private static function validateClientData(
        string $clientDataJsonB64u,
        string $expectedType,
        string $expectedChallengeB64u,
        string $expectedOrigin
    ): string {
        $raw = self::base64UrlDecode($clientDataJsonB64u);
        if (strlen($raw) > 16384) {
            throw new HttpError(422, 'clientDataJSON 过大');
        }
        try {
            $data = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new HttpError(422, 'clientDataJSON 不是有效 JSON');
        }
        if (!is_array($data) || array_is_list($data)) {
            throw new HttpError(422, 'clientDataJSON 结构无效');
        }
        if (($data['type'] ?? null) !== $expectedType) {
            throw new HttpError(422, '通行密钥操作类型不匹配');
        }
        $challenge = $data['challenge'] ?? null;
        if (!is_string($challenge) || !hash_equals($expectedChallengeB64u, $challenge)) {
            throw new HttpError(403, '通行密钥挑战码无效或已过期');
        }
        $origin = $data['origin'] ?? null;
        if (!is_string($origin) || !hash_equals($expectedOrigin, $origin)) {
            throw new HttpError(403, '通行密钥来源域名 (origin) 不匹配');
        }
        if (($data['crossOrigin'] ?? false) === true) {
            throw new HttpError(403, '不允许跨源通行密钥操作');
        }
        return $raw;
    }

    private static function readCborItem(string $bytes, int $totalLen, int &$offset, int $depth, int &$elements): mixed
    {
        if ($depth > self::MAX_CBOR_DEPTH) {
            throw new HttpError(422, 'CBOR 嵌套深度超出限制');
        }
        if (++$elements > self::MAX_CBOR_ELEMENTS) {
            throw new HttpError(422, 'CBOR 元素数量超出限制');
        }
        if ($offset >= $totalLen) {
            throw new HttpError(422, 'CBOR 数据意外截断');
        }
        $initial = ord($bytes[$offset++]);
        $major = $initial >> 5;
        $ai = $initial & 0x1F;

        if ($major === 7) {
            return match ($ai) {
                20 => false,
                21 => true,
                22, 23 => null,
                default => throw new HttpError(422, '不支持的 CBOR 简单类型'),
            };
        }

        if ($major === 6) {
            throw new HttpError(422, '不支持的 CBOR 标签类型');
        }

        $arg = self::readCborArgument($bytes, $totalLen, $offset, $ai);

        if ($major === 0) {
            return $arg;
        }
        if ($major === 1) {
            if ($arg === PHP_INT_MAX) {
                throw new HttpError(422, 'CBOR 负整数超出范围');
            }
            return -1 - $arg;
        }
        if ($major === 2) {
            if ($arg > $totalLen - $offset) {
                throw new HttpError(422, 'CBOR 字节串长度越界');
            }
            $value = substr($bytes, $offset, $arg);
            $offset += $arg;
            return $value;
        }
        if ($major === 3) {
            if ($arg > $totalLen - $offset) {
                throw new HttpError(422, 'CBOR 文本串长度越界');
            }
            $value = substr($bytes, $offset, $arg);
            $offset += $arg;
            if (!mb_check_encoding($value, 'UTF-8')) {
                throw new HttpError(422, 'CBOR 文本串不是有效 UTF-8');
            }
            return $value;
        }
        if ($major === 4) {
            if ($arg > self::MAX_CBOR_ELEMENTS) {
                throw new HttpError(422, 'CBOR 数组长度超出限制');
            }
            $arr = [];
            for ($i = 0; $i < $arg; $i++) {
                $arr[] = self::readCborItem($bytes, $totalLen, $offset, $depth + 1, $elements);
            }
            return $arr;
        }
        if ($major === 5) {
            if ($arg > self::MAX_CBOR_ELEMENTS) {
                throw new HttpError(422, 'CBOR 映射长度超出限制');
            }
            $map = [];
            $seen = [];
            for ($i = 0; $i < $arg; $i++) {
                $key = self::readCborItem($bytes, $totalLen, $offset, $depth + 1, $elements);
                if (!is_int($key) && !is_string($key)) {
                    throw new HttpError(422, 'CBOR 映射键仅支持整数或字符串');
                }
                $keyToken = (is_int($key) ? 'i:' : 's:') . $key;
                if (isset($seen[$keyToken])) {
                    throw new HttpError(422, 'CBOR 映射包含重复键');
                }
                $seen[$keyToken] = true;
                $map[$key] = self::readCborItem($bytes, $totalLen, $offset, $depth + 1, $elements);
            }
            return $map;
        }

        throw new HttpError(422, '不支持的 CBOR 主类型');
    }

    private static function readCborArgument(string $bytes, int $totalLen, int &$offset, int $ai): int
    {
        if ($ai < 24) {
            return $ai;
        }
        if ($ai === 24) {
            if ($offset + 1 > $totalLen) {
                throw new HttpError(422, 'CBOR 参数字节不足');
            }
            return ord($bytes[$offset++]);
        }
        if ($ai === 25) {
            if ($offset + 2 > $totalLen) {
                throw new HttpError(422, 'CBOR 参数字节不足');
            }
            $val = (int) unpack('n', substr($bytes, $offset, 2))[1];
            $offset += 2;
            return $val;
        }
        if ($ai === 26) {
            if ($offset + 4 > $totalLen) {
                throw new HttpError(422, 'CBOR 参数字节不足');
            }
            $val = (int) unpack('N', substr($bytes, $offset, 4))[1];
            $offset += 4;
            return $val;
        }
        if ($ai === 27) {
            if ($offset + 8 > $totalLen) {
                throw new HttpError(422, 'CBOR 参数字节不足');
            }
            $val = unpack('J', substr($bytes, $offset, 8))[1];
            $offset += 8;
            if (!is_int($val) || $val < 0) {
                throw new HttpError(422, 'CBOR 64 位整数超出支持范围');
            }
            return $val;
        }
        throw new HttpError(422, '不支持不定长或保留的 CBOR 编码');
    }

    private static function assertValidPublicKey(string $pem, int $expectedType, ?string $expectedCurve): void
    {
        $key = openssl_pkey_get_public($pem);
        if ($key === false) {
            throw new HttpError(422, '生成的公钥 PEM 无法被 OpenSSL 解析');
        }
        $details = openssl_pkey_get_details($key);
        if (!is_array($details) || ($details['type'] ?? null) !== $expectedType) {
            throw new HttpError(422, '通行密钥公钥类型不匹配');
        }
        if ($expectedType === OPENSSL_KEYTYPE_EC && $expectedCurve !== null) {
            if (($details['ec']['curve_name'] ?? null) !== $expectedCurve) {
                throw new HttpError(422, 'ES256 公钥必须使用 prime256v1 (P-256) 曲线');
            }
        }
        if ($expectedType === OPENSSL_KEYTYPE_RSA && (int) ($details['bits'] ?? 0) < 1024) {
            throw new HttpError(422, 'RSA 公钥长度过短');
        }
    }

    private static function derLen(int $length): string
    {
        if ($length < 0x80) {
            return chr($length);
        }
        $encoded = '';
        $n = $length;
        while ($n > 0) {
            $encoded = chr($n & 0xFF) . $encoded;
            $n >>= 8;
        }
        return chr(0x80 | strlen($encoded)) . $encoded;
    }

    private static function derSequence(string $content): string
    {
        return "\x30" . self::derLen(strlen($content)) . $content;
    }

    private static function derRawOid(string $oidBytes): string
    {
        return "\x06" . self::derLen(strlen($oidBytes)) . $oidBytes;
    }

    private static function derBitString(string $content): string
    {
        $body = "\x00" . $content;
        return "\x03" . self::derLen(strlen($body)) . $body;
    }

    private static function derInteger(string $unsignedBytes): string
    {
        $trimmed = ltrim($unsignedBytes, "\x00");
        if ($trimmed === '') {
            $trimmed = "\x00";
        }
        if ((ord($trimmed[0]) & 0x80) !== 0) {
            $trimmed = "\x00" . $trimmed;
        }
        return "\x02" . self::derLen(strlen($trimmed)) . $trimmed;
    }

    private static function derToPem(string $der, string $label): string
    {
        return "-----BEGIN {$label}-----\n"
            . chunk_split(base64_encode($der), 64, "\n")
            . "-----END {$label}-----\n";
    }
}
