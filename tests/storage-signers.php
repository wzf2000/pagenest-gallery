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
echo "PASS: {$checks} object-storage signing and configuration checks\n";
