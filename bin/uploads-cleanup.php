#!/usr/bin/env php
<?php
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require dirname(__DIR__) . '/src/bootstrap.php';
try {
    $execute = false; $limit = 100; $mode = null;
    for ($index = 1; $index < count($argv); ++$index) {
        if (in_array($argv[$index], ['--execute','--dry-run'], true)) {
            if ($mode !== null) throw new InvalidArgumentException();
            $mode = $argv[$index]; $execute = $mode === '--execute';
        }
        elseif ($argv[$index] === '--limit') { $value = $argv[++$index] ?? ''; if (!preg_match('/^[1-9][0-9]{0,3}$/D', $value) || (int) $value > 1000) throw new InvalidArgumentException(); $limit = (int) $value; }
        elseif ($argv[$index] === '--help') { echo "Usage: php bin/uploads-cleanup.php [--dry-run(default)|--execute] [--limit 1..1000]\nRemoves expired upload jobs and controlled temporary chunks; never deletes completed images.\n"; exit; }
        else throw new InvalidArgumentException();
    }
    $app = new Gallery\App();
    $report = (new Gallery\ChunkUploads($app))->cleanup($execute, $limit);
    if (session_status() === PHP_SESSION_ACTIVE) session_destroy();
    echo json_encode($report, JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n"; exit($report['failed'] ? 1 : 0);
} catch (Throwable) {
    echo json_encode(['error' => 'Unable to clean upload jobs; check arguments and private application storage.']) . "\n"; exit(2);
}
