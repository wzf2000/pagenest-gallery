<?php
declare(strict_types=1);

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\Storage\ObjectClient;

$checks = 0;
function verify(bool $condition, string $message): void {
    global $checks;
    if (!$condition) { throw new RuntimeException($message); }
    $checks++;
}
function rejected(callable $operation): bool {
    try { $operation(); return false; } catch (InvalidArgumentException | RuntimeException $error) { return true; }
}
// Alibaba's published OSS V4 PUT example (the access-key ID is not in
// StringToSign). https://www.alibabacloud.com/help/en/oss/developer-reference/recommend-to-use-signature-version-4
$oss = ['driver' => 'oss', 'endpoint' => 'https://oss-cn-hangzhou.aliyuncs.com', 'region' => 'cn-hangzhou', 'bucket' => 'examplebucket', 'access_key_id' => 'EXAMPLEACCESSKEY', 'access_key_secret' => 'yourAccessKeySecret'];
$result = ObjectClient::signedRequest($oss, 'PUT', 'exampleobject', hash('sha256', 'abc'), 'text/plain', '20250411T064124Z', ['content-disposition' => 'attachment', 'content-length' => '3', 'content-md5' => 'ICy5YqxZB1uWSwcVLSNLcA==']);
verify(hash('sha256', $result['canonical_request']) === 'c46d96390bdbc2d739ac9363293ae9d710b14e48081fcb22cd8ad54b63136eca', 'OSS official canonical-request vector');
// The reference publishes a placeholder secret alongside a different final
// signature; this value is independently derived using that literal secret.
verify($result['signature'] === 'd3694c2dfc5371ee6acd35e88c4871ac95a7ba01d3a2f476768fe61218590097', 'OSS literal-secret HMAC derivation');
verify($result['url'] === 'https://examplebucket.oss-cn-hangzhou.aliyuncs.com/exampleobject', 'OSS virtual-hosted URL');
// AWS's published S3 GET Object example including Range.
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
$s3 = ['driver' => 's3', 'endpoint' => 'https://s3.amazonaws.com', 'region' => 'us-east-1', 'bucket' => 'examplebucket', 'access_key_id' => 'AKIAIOSFODNN7EXAMPLE', 'access_key_secret' => 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'];
$result = ObjectClient::signedRequest($s3, 'GET', 'test.txt', hash('sha256', ''), '', '20130524T000000Z', ['range' => 'bytes=0-9']);
verify($result['signature'] === 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41', 'S3 official signature vector');
$prefixed = $oss + ['prefix' => 'gallery/files', 'session_token' => 'synthetic-session-token'];
$result = ObjectClient::signedRequest($prefixed, 'GET', '2026/11/10/旅行 image.png', hash('sha256', ''), '', '20261110T010203Z');
verify(str_ends_with($result['url'], '/gallery/files/2026/11/10/%E6%97%85%E8%A1%8C%20image.png'), 'Prefix applies once; path segments use RFC3986 encoding');
verify(str_contains($result['canonical_request'], 'x-oss-security-token:synthetic-session-token'), 'Temporary OSS token is signed');
$loopback = $s3;
$loopback['endpoint'] = 'http://127.0.0.1:18777'; $loopback['path_style'] = true; $loopback['allow_http_loopback'] = true;
$result = ObjectClient::signedRequest($loopback, 'HEAD', 'image.png', hash('sha256', ''), '', '20261110T010203Z');
verify($result['url'] === 'http://127.0.0.1:18777/examplebucket/image.png', 'Explicit synthetic loopback path-style transport');
foreach (['http://evil.test', 'https://example.test/path', 'https://user:pass@example.test', 'https://example.test?key=value'] as $endpoint) {
    $invalid = $s3; $invalid['endpoint'] = $endpoint;
    verify(rejected(fn () => new ObjectClient($invalid)), 'Unsafe/non-origin endpoint rejected');
}
foreach (['../image.png', '/image.png', 'folder//image.png', 'folder/../image.png', "image\n.png", "folder\\image.png"] as $key) {
    verify(rejected(fn () => ObjectClient::signedRequest($oss, 'GET', $key, hash('sha256', ''))), 'Unsafe object key rejected');
}
verify(rejected(fn () => ObjectClient::signedRequest($s3, 'GET', 'image.png', hash('sha256', ''), '', null, ['authorization' => 'malicious'])), 'Reserved headers cannot replace authorization');
foreach (['oss' => $oss, 's3' => $s3] as $driver => $profile) {
    $acl = $driver === 'oss' ? 'x-oss-object-acl' : 'x-amz-acl';
    $signed = ObjectClient::signedRequest($profile, 'PUT', 'private.png', hash('sha256', 'synthetic'), 'image/png', '20261110T010203Z', [$acl => 'private']);
    verify(($signed['headers'][$acl] ?? '') === 'private' && str_contains($signed['canonical_request'], $acl . ':private'), 'Private object ACL is included in signature');
    verify(rejected(fn () => ObjectClient::signedRequest($profile, 'PUT', 'private.png', hash('sha256', ''), '', null, [$acl => 'public-read'])), 'Public object ACL is forbidden');
    verify(rejected(fn () => ObjectClient::signedRequest($profile, 'GET', 'private.png', hash('sha256', ''), '', null, [$acl => 'private'])), 'Private ACL is only accepted on PUT');
}

// S3 / Cloudflare R2 / MinIO SigV4 query-string presigned URL verification.
function s3Query(string $url): array {
    parse_str((string) parse_url($url, PHP_URL_QUERY), $q);
    return $q;
}
function s3QueryValid(string $url, string $method, string $region, string $secret, string $datetime): bool {
    $parts = parse_url($url);
    $q = s3Query($url);
    $provided = $q['X-Amz-Signature'] ?? '';
    unset($q['X-Amz-Signature']);
    ksort($q, SORT_STRING);
    $date = substr($datetime, 0, 8);
    $scope = $date . '/' . $region . '/s3/aws4_request';
    $host = $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
    $canonical = $method . "\n" . $parts['path'] . "\n" . http_build_query($q, '', '&', PHP_QUERY_RFC3986)
        . "\nhost:" . $host . "\n\nhost\nUNSIGNED-PAYLOAD";
    $toSign = "AWS4-HMAC-SHA256\n" . $datetime . "\n" . $scope . "\n" . hash('sha256', $canonical);
    $k = hash_hmac('sha256', $date, 'AWS4' . $secret, true);
    foreach ([$region, 's3', 'aws4_request'] as $part) {
        $k = hash_hmac('sha256', $part, $k, true);
    }
    return is_string($provided) && hash_equals(hash_hmac('sha256', $toSign, $k), $provided);
}
$s3Presign = $s3 + ['prefix' => 'gallery'];
$stamp = '20261111T010203Z';
$key = '2026/a b+中.png';
$s3Url = ObjectClient::presignedUrl($s3Presign, 'GET', $key, 60, $stamp, null, 'inline');
$s3Q = s3Query($s3Url);
verify(($s3Q['X-Amz-Algorithm'] ?? '') === 'AWS4-HMAC-SHA256', 'S3 presigned algorithm header');
verify(($s3Q['X-Amz-SignedHeaders'] ?? '') === 'host', 'S3 presigned signed headers');
verify(($s3Q['X-Amz-Expires'] ?? '') === '60', 'S3 presigned TTL');
verify(($s3Q['X-Amz-Credential'] ?? '') === 'AKIAIOSFODNN7EXAMPLE/20261111/us-east-1/s3/aws4_request', 'S3 presigned credential scope');
verify(($s3Q['X-Amz-Signature'] ?? '') === '9d0af671096823e44a9c55e03b6b6ab953868374c97e308b7041aede6b35d84c', 'S3 inline presigned vector matches Python stdlib HMAC');
verify(s3QueryValid($s3Url, 'GET', 'us-east-1', $s3['access_key_secret'], $stamp), 'S3 presigned receiver validation');
verify(!s3QueryValid($s3Url, 'HEAD', 'us-east-1', $s3['access_key_secret'], $stamp), 'S3 presigned URL binds HTTP method');
verify(!s3QueryValid(str_replace('examplebucket.s3.amazonaws.com', 'evil.example.test', $s3Url), 'GET', 'us-east-1', $s3['access_key_secret'], $stamp), 'S3 presigned URL binds host');
verify(ObjectClient::browserOrigin($s3Presign) === 'https://examplebucket.s3.amazonaws.com', 'S3 virtual-hosted browser origin');
verify(ObjectClient::browserOrigin($s3Presign, 'HTTPS://CDN.Example.Test:443/') === 'https://cdn.example.test', 'S3 custom CNAME browser origin');

$r2 = [
    'driver' => 's3',
    'endpoint' => 'https://r2.example.test',
    'region' => 'auto',
    'bucket' => 'examplebucket',
    'prefix' => 'gallery',
    'path_style' => true,
    'access_key_id' => 'AKIAIOSFODNN7EXAMPLE',
    'access_key_secret' => 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'session_token' => 'synthetic-r2-token',
];
$endTs = (new DateTimeImmutable($stamp, new DateTimeZone('UTC')))->getTimestamp() + 120;
$r2Url = ObjectClient::presignedUrl($r2, 'GET', $key, 120, $stamp, null, 'attachment', 'shot_1.webp', $endTs);
$r2Q = s3Query($r2Url);
verify(parse_url($r2Url, PHP_URL_PATH) === '/examplebucket/gallery/2026/a%20b%2B%E4%B8%AD.png', 'R2 path-style URL path');
verify(($r2Q['X-Amz-Security-Token'] ?? '') === 'synthetic-r2-token', 'S3 session token query parameter');
verify(($r2Q['response-content-disposition'] ?? '') === 'attachment; filename="shot_1.webp"', 'S3 attachment disposition');
verify(($r2Q['response-cache-control'] ?? '') === 'private, must-revalidate', 'S3 bounded cache control');
verify(($r2Q['X-Amz-Signature'] ?? '') === 'b1bb8463b331e8e66923253a38d8534db1aee03aad0a72c74444b1fc2da478d7', 'R2 path-style attachment vector matches Python stdlib HMAC');
verify(s3QueryValid($r2Url, 'GET', 'auto', $r2['access_key_secret'], $stamp), 'R2 receiver reconstruction');

$r2Cname = $r2;
$r2Cname['session_token'] = '';
$cnameUrl = ObjectClient::presignedUrl($r2Cname, 'HEAD', $key, 60, $stamp, 'https://cdn.example.test', 'inline');
verify(parse_url($cnameUrl, PHP_URL_PATH) === '/gallery/2026/a%20b%2B%E4%B8%AD.png', 'S3 custom CNAME strips bucket from canonical URI');
verify((s3Query($cnameUrl)['X-Amz-Signature'] ?? '') === '2a2897dced7decf19b1022d53314a8f252c1a618cd956a3137adcc6598ddd218', 'S3 custom CNAME HEAD vector matches Python stdlib HMAC');

verify(rejected(fn () => ObjectClient::presignedUrl($s3Presign, 'GET', $key, 0, $stamp)), 'S3 TTL 0 rejected');
verify(rejected(fn () => ObjectClient::presignedUrl($s3Presign, 'GET', $key, 301, $stamp)), 'S3 TTL > 300 rejected');
verify(rejected(fn () => ObjectClient::presignedUrl($s3Presign, 'GET', $key, 60, $stamp, null, 'inline', null, null, 320)), 'OSS preview_width rejected on S3');
verify(rejected(fn () => ObjectClient::presignedUrl($s3Presign, 'PUT', $key, 60, $stamp)), 'Non-read presigned method rejected on S3');
echo "PASS: {$checks} object-storage signing and configuration checks\n";
