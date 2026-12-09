<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\LegacyUpload;

/** Narrow adapter for the site's upload clients; unrelated JSON actions stay disabled. */
final class LegacyUploadModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/1/upload' || $path === '/json') {
            (new LegacyUpload($this->app))->handle($method, $path);
        }
        if (preg_match('#^/image/([a-f0-9]{20})/delete/([a-f0-9]{48})$#D', $path, $matches)) {
            (new LegacyUpload($this->app))->deletePage($method, $matches[1], $matches[2]);
        }
        return false;
    }
}
