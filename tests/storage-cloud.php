<?php
declare(strict_types=1);
// Generic signed verification helper. Credentials arrive only through stdin.
require dirname(__DIR__) . '/src/bootstrap.php';
try {
    $input = json_decode(stream_get_contents(STDIN, 64 * 1024), true, 16, JSON_THROW_ON_ERROR);
    $profile = $input['profile'];
    if (!preg_match('#^codex-gallery-test/[a-f0-9]{24}$#D', $profile['prefix'] ?? '')) {
        throw new RuntimeException('Cloud smoke tests require their own random test prefix.');
    }
    $client = new Gallery\Storage\ObjectClient($profile);
    $results = [];
    foreach ($input['keys'] as $key) {
        if (!Gallery\Storage\StorageManager::validPath($key)) throw new RuntimeException('Invalid synthetic key.');
        try { $results[] = ['exists' => true, 'size' => $client->head($key)]; }
        catch (Gallery\HttpError $error) {
            if ($error->status !== 404) throw $error;
            $results[] = ['exists' => false];
        }
    }
    echo json_encode(['ok' => true, 'objects' => $results], JSON_THROW_ON_ERROR) . "\n";
} catch (Throwable) {
    // Provider bodies or signed request headers must never appear in test logs.
    fwrite(STDERR, "Signed object verification failed.\n");
    exit(1);
}
