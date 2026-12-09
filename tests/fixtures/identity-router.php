<?php
declare(strict_types=1);
// Test-only provider transport. This file is outside public/ and never included by production.
$assetPath = (string) parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
if (preg_match('#^/assets/[A-Za-z0-9_.-]+$#D', $assetPath) && is_file(dirname(__DIR__, 2) . '/public' . $assetPath)) return false;
require dirname(__DIR__, 2) . '/src/bootstrap.php';
$app = new Gallery\App();
$app->headers();
$transport = static function (string $url, ?array $form, ?string $token): array {
    if ($url === 'https://github.com/login/oauth/access_token') {
        if (!is_string($form['code_verifier'] ?? null) || strlen($form['code_verifier']) < 43 || !str_ends_with($form['redirect_uri'], '/auth/github/callback')) throw new RuntimeException('PKCE missing');
        return ['access_token' => 'fixture_' . $form['code']];
    }
    $code = substr((string) $token, 8);
    if ($url === 'https://api.github.com/user') return ['id' => $code === 'collision' ? 42 : ($code === 'other' ? 43 : 41), 'login' => $code === 'other' ? 'other-gh' : 'github-fixture', 'name' => 'GitHub 测试身份'];
    if ($url === 'https://api.github.com/user/emails') return [['email' => $code === 'collision' ? 'local_identity@example.test' : ($code === 'other' ? 'other@example.test' : 'github@example.test'), 'verified' => $code !== 'unverified', 'primary' => true]];
    throw new RuntimeException('Unexpected provider URL');
};
$client = new Gallery\GitHubClient($app->config['github'], $transport);
try {
    $path = rtrim((string) parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH), '/') ?: '/';
    if (str_starts_with($path, '/api/')) $app->resolveApiKey();
    if (!(new Gallery\Modules\OAuthModule($app, $client))->handle($_SERVER['REQUEST_METHOD'], $path)) $app->run();
} catch (Gallery\HttpError $error) {
    $app->json(['error' => ['message' => $error->getMessage()], 'status_code' => $error->status], $error->status);
} catch (Throwable $error) {
    error_log('Identity fixture failure: ' . $error->getMessage());
    $app->json(['error' => ['message' => 'Internal error']], 500);
}
