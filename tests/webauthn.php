<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\HttpError;
use Gallery\WebAuthn;

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException('FAIL: ' . $message);
    }
}

function expectHttpError(callable $fn, string $label, ?int $expectedStatus = null): void
{
    try {
        $fn();
    } catch (HttpError $error) {
        if ($expectedStatus !== null && $error->status !== $expectedStatus) {
            throw new RuntimeException("FAIL: {$label} returned HTTP {$error->status}, expected {$expectedStatus}");
        }
        return;
    }
    throw new RuntimeException("FAIL: {$label} did not throw HttpError");
}

function cborHead(int $major, int $arg): string
{
    $prefix = $major << 5;
    if ($arg < 24) {
        return chr($prefix | $arg);
    }
    if ($arg <= 0xFF) {
        return chr($prefix | 24) . chr($arg);
    }
    if ($arg <= 0xFFFF) {
        return chr($prefix | 25) . pack('n', $arg);
    }
    return chr($prefix | 26) . pack('N', $arg);
}

function cborInt(int $value): string
{
    if ($value >= 0) {
        return cborHead(0, $value);
    }
    return cborHead(1, -1 - $value);
}

function cborBytes(string $bytes): string
{
    return cborHead(2, strlen($bytes)) . $bytes;
}

function cborText(string $text): string
{
    return cborHead(3, strlen($text)) . $text;
}

function cborMap(array $entries): string
{
    $out = cborHead(5, count($entries));
    foreach ($entries as [$k, $v]) {
        $kEnc = is_int($k) ? cborInt($k) : cborText($k);
        $out .= $kEnc . $v;
    }
    return $out;
}

function cborArray(array $items): string
{
    return cborHead(4, count($items)) . implode('', $items);
}

function pad32(string $bytes): string
{
    return str_pad(substr($bytes, -32), 32, "\x00", STR_PAD_LEFT);
}

function buildAttestationObject(string $rpId, int $flags, int $signCount, string $credId, string $coseKeyCbor): string
{
    $rpIdHash = hash('sha256', $rpId, true);
    $authData = $rpIdHash
        . chr($flags)
        . pack('N', $signCount)
        . str_repeat("\x00", 16) // AAGUID
        . pack('n', strlen($credId))
        . $credId
        . $coseKeyCbor;
    return cborMap([
        ['fmt', cborText('none')],
        ['attStmt', cborMap([])],
        ['authData', cborBytes($authData)],
    ]);
}

function buildAuthData(string $rpId, int $flags, int $signCount): string
{
    return hash('sha256', $rpId, true) . chr($flags) . pack('N', $signCount);
}

function buildClientData(string $type, string $challenge, string $origin, bool $crossOrigin = false): string
{
    $data = [
        'type' => $type,
        'challenge' => $challenge,
        'origin' => $origin,
    ];
    if ($crossOrigin) {
        $data['crossOrigin'] = true;
    }
    return json_encode($data, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
}

// 1. Minimal CBOR decoder tests (types + strict bounds)
$sample = cborMap([
    ['a', cborInt(42)],
    ['b', cborInt(-7)],
    ['c', cborBytes("\x01\x02\x03")],
    ['d', cborText('pagenest')],
    ['e', cborArray([chr(0xF5), chr(0xF4), chr(0xF6)])],
]);
[$decoded] = WebAuthn::decodeCbor($sample, true);
check($decoded['a'] === 42 && $decoded['b'] === -7, 'CBOR int/nint decode');
check($decoded['c'] === "\x01\x02\x03" && $decoded['d'] === 'pagenest', 'CBOR bstr/tstr decode');
check($decoded['e'] === [true, false, null], 'CBOR array/bool/null decode');

// Trailing bytes rejected
expectHttpError(static fn () => WebAuthn::decodeCbor(cborInt(1) . cborInt(2), true), 'CBOR trailing bytes', 422);

// Depth > 8 rejected
$deep = cborInt(1);
for ($i = 0; $i < 10; $i++) {
    $deep = cborArray([$deep]);
}
expectHttpError(static fn () => WebAuthn::decodeCbor($deep, true), 'CBOR max depth', 422);

// Elements > 64 rejected
$many = cborArray(array_fill(0, 65, cborInt(0)));
expectHttpError(static fn () => WebAuthn::decodeCbor($many, true), 'CBOR max elements', 422);

// Duplicate map keys rejected
$dupMap = cborMap([['x', cborInt(1)], ['x', cborInt(2)]]);
expectHttpError(static fn () => WebAuthn::decodeCbor($dupMap, true), 'CBOR duplicate map key', 422);

// Indefinite length rejected
expectHttpError(static fn () => WebAuthn::decodeCbor("\xbf\xff", true), 'CBOR indefinite map', 422);

// 2. Real ES256 (P-256) key pair: registration + assertion + tamper/origin/rpId/clone rejection
$origin = 'http://127.0.0.1:18762';
$rpId = WebAuthn::rpIdFromOrigin($origin);
check($rpId === '127.0.0.1', 'RP ID extracted from origin');

$ecKey = openssl_pkey_new([
    'private_key_type' => OPENSSL_KEYTYPE_EC,
    'curve_name' => 'prime256v1',
]);
check($ecKey !== false, 'Generate P-256 key pair');
$ecDetails = openssl_pkey_get_details($ecKey);
check(is_array($ecDetails) && isset($ecDetails['ec']['x'], $ecDetails['ec']['y']), 'Extract EC x/y');

$ecCose = cborMap([
    [1, cborInt(2)],          // kty = EC2
    [3, cborInt(-7)],         // alg = ES256
    [-1, cborInt(1)],         // crv = P-256
    [-2, cborBytes(pad32($ecDetails['ec']['x']))],
    [-3, cborBytes(pad32($ecDetails['ec']['y']))],
]);
$ecCredId = random_bytes(32);
$regChallenge = WebAuthn::base64UrlEncode(random_bytes(32));
$regClientData = buildClientData('webauthn.create', $regChallenge, $origin);
$ecAttObj = buildAttestationObject($rpId, 0x45, 1, $ecCredId, $ecCose);

$ecRegistered = WebAuthn::verifyRegistration(
    WebAuthn::base64UrlEncode($regClientData),
    WebAuthn::base64UrlEncode($ecAttObj),
    $regChallenge,
    $origin,
    $rpId
);
check($ecRegistered['alg'] === WebAuthn::ALG_ES256, 'ES256 alg');
check($ecRegistered['credential_id_b64'] === WebAuthn::base64UrlEncode($ecCredId), 'ES256 cred ID');
check($ecRegistered['sign_count'] === 1, 'ES256 signCount');
check(openssl_pkey_get_public($ecRegistered['public_key_pem']) !== false, 'ES256 PEM valid');

// ES256 Assertion (signCount advances 1 -> 5)
$loginChallenge = WebAuthn::base64UrlEncode(random_bytes(32));
$loginClientData = buildClientData('webauthn.get', $loginChallenge, $origin);
$authData5 = buildAuthData($rpId, 0x05, 5);
$signedPayload = $authData5 . hash('sha256', $loginClientData, true);
$ecSig = '';
check(openssl_sign($signedPayload, $ecSig, $ecKey, OPENSSL_ALGO_SHA256), 'Sign ES256 assertion');

$assertRes = WebAuthn::verifyAssertion(
    WebAuthn::base64UrlEncode($loginClientData),
    WebAuthn::base64UrlEncode($authData5),
    WebAuthn::base64UrlEncode($ecSig),
    $loginChallenge,
    $origin,
    $rpId,
    $ecRegistered['public_key_pem'],
    1
);
check($assertRes['sign_count'] === 5, 'ES256 assertion advances signCount');

// Tampered signature rejected
$badSig = $ecSig;
$badSig[strlen($badSig) - 1] = chr(ord($badSig[strlen($badSig) - 1]) ^ 0xFF);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($loginClientData),
        WebAuthn::base64UrlEncode($authData5),
        WebAuthn::base64UrlEncode($badSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        1
    ),
    'Tampered ES256 signature',
    401
);

// Wrong origin rejected
$wrongOriginClientData = buildClientData('webauthn.get', $loginChallenge, 'https://evil.example');
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($wrongOriginClientData),
        WebAuthn::base64UrlEncode($authData5),
        WebAuthn::base64UrlEncode($ecSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        1
    ),
    'Origin mismatch',
    403
);

// Cross-origin rejected
$crossOriginData = buildClientData('webauthn.get', $loginChallenge, $origin, true);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($crossOriginData),
        WebAuthn::base64UrlEncode($authData5),
        WebAuthn::base64UrlEncode($ecSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        1
    ),
    'crossOrigin true',
    403
);

// Wrong rpIdHash rejected
$wrongRpAuthData = buildAuthData('other.example', 0x05, 5);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($loginClientData),
        WebAuthn::base64UrlEncode($wrongRpAuthData),
        WebAuthn::base64UrlEncode($ecSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        1
    ),
    'rpIdHash mismatch',
    403
);

// Missing UP flag rejected
$noUpAuthData = buildAuthData($rpId, 0x00, 5);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($loginClientData),
        WebAuthn::base64UrlEncode($noUpAuthData),
        WebAuthn::base64UrlEncode($ecSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        1
    ),
    'Missing UP flag',
    403
);

// Cloned authenticator signCount rollback rejected (stored=5, incoming=5 and incoming=3)
$rollbackAuthData = buildAuthData($rpId, 0x05, 3);
$rollbackSig = '';
openssl_sign($rollbackAuthData . hash('sha256', $loginClientData, true), $rollbackSig, $ecKey, OPENSSL_ALGO_SHA256);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($loginClientData),
        WebAuthn::base64UrlEncode($rollbackAuthData),
        WebAuthn::base64UrlEncode($rollbackSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        5
    ),
    'Cloned key signCount rollback',
    403
);

// Equal non-zero signCount also rejected
$equalSig = '';
openssl_sign($authData5 . hash('sha256', $loginClientData, true), $equalSig, $ecKey, OPENSSL_ALGO_SHA256);
expectHttpError(
    static fn () => WebAuthn::verifyAssertion(
        WebAuthn::base64UrlEncode($loginClientData),
        WebAuthn::base64UrlEncode($authData5),
        WebAuthn::base64UrlEncode($equalSig),
        $loginChallenge,
        $origin,
        $rpId,
        $ecRegistered['public_key_pem'],
        5
    ),
    'Cloned key equal signCount',
    403
);

// 3. Real RS256 (RSA-2048) key pair: registration + assertion
$rsaKey = openssl_pkey_new([
    'private_key_type' => OPENSSL_KEYTYPE_RSA,
    'private_key_bits' => 2048,
]);
check($rsaKey !== false, 'Generate RSA-2048 key pair');
$rsaDetails = openssl_pkey_get_details($rsaKey);
$rsaCose = cborMap([
    [1, cborInt(3)],           // kty = RSA
    [3, cborInt(-257)],       // alg = RS256
    [-1, cborBytes($rsaDetails['rsa']['n'])],
    [-2, cborBytes($rsaDetails['rsa']['e'])],
]);
$rsaCredId = random_bytes(24);
$rsaRegChallenge = WebAuthn::base64UrlEncode(random_bytes(32));
$rsaRegClientData = buildClientData('webauthn.create', $rsaRegChallenge, $origin);
$rsaAttObj = buildAttestationObject($rpId, 0x41, 0, $rsaCredId, $rsaCose);

$rsaRegistered = WebAuthn::verifyRegistration(
    WebAuthn::base64UrlEncode($rsaRegClientData),
    WebAuthn::base64UrlEncode($rsaAttObj),
    $rsaRegChallenge,
    $origin,
    $rpId
);
check($rsaRegistered['alg'] === WebAuthn::ALG_RS256, 'RS256 alg');
check(openssl_pkey_get_public($rsaRegistered['public_key_pem']) !== false, 'RS256 PEM valid');

$rsaLoginChallenge = WebAuthn::base64UrlEncode(random_bytes(32));
$rsaLoginClientData = buildClientData('webauthn.get', $rsaLoginChallenge, $origin);
$rsaAuthData = buildAuthData($rpId, 0x01, 0);
$rsaSig = '';
check(openssl_sign($rsaAuthData . hash('sha256', $rsaLoginClientData, true), $rsaSig, $rsaKey, OPENSSL_ALGO_SHA256), 'Sign RS256 assertion');

$rsaAssertRes = WebAuthn::verifyAssertion(
    WebAuthn::base64UrlEncode($rsaLoginClientData),
    WebAuthn::base64UrlEncode($rsaAuthData),
    WebAuthn::base64UrlEncode($rsaSig),
    $rsaLoginChallenge,
    $origin,
    $rpId,
    $rsaRegistered['public_key_pem'],
    0
);
check($rsaAssertRes['sign_count'] === 0, 'RS256 zero signCount allowed when stored=0');

// Registration wrong type rejected
expectHttpError(
    static fn () => WebAuthn::verifyRegistration(
        WebAuthn::base64UrlEncode(buildClientData('webauthn.get', $rsaRegChallenge, $origin)),
        WebAuthn::base64UrlEncode($rsaAttObj),
        $rsaRegChallenge,
        $origin,
        $rpId
    ),
    'Registration wrong clientData type',
    422
);

// Registration missing AT flag rejected
$noAtAttObj = buildAttestationObject($rpId, 0x01, 0, $rsaCredId, $rsaCose);
expectHttpError(
    static fn () => WebAuthn::verifyRegistration(
        WebAuthn::base64UrlEncode($rsaRegClientData),
        WebAuthn::base64UrlEncode($noAtAttObj),
        $rsaRegChallenge,
        $origin,
        $rpId
    ),
    'Registration missing AT flag',
    422
);

echo "PASS: WebAuthn CBOR bounds, ES256/RS256 COSE->PEM, registration, assertion, tamper/origin/rpId/clone rejection.\n";
