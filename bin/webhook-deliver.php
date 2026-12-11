#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\Config;
use Gallery\Database;
use Gallery\Webhooks;

umask(0077);

function printWebhookUsage(): void
{
    echo <<<'TEXT'
Usage: php bin/webhook-deliver.php [--var=/abs/var_dir] [--limit=20] [--dry-run | --execute]

Options:
  --var PATH       Override APP_VAR_DIR with an existing absolute runtime directory.
  --limit N        Maximum pending deliveries to attempt in this run (1..200, default 20).
  --dry-run        Inspect due pending deliveries without modifying the database or sending HTTP requests.
  --execute        Deliver due webhooks with SSRF checks and exponential backoff (default).
  --help           Show this help text.
TEXT . "\n";
}

try {
    $mode = null;
    $varOverride = null;
    $limitRaw = '20';
    $args = array_slice($argv, 1);
    for ($i = 0; $i < count($args); $i++) {
        $arg = $args[$i];
        if ($arg === '--help' || $arg === '-h') {
            printWebhookUsage();
            exit(0);
        }
        if ($arg === '--dry-run' || $arg === '--execute') {
            if ($mode !== null && $mode !== $arg) {
                throw new InvalidArgumentException('Conflicting mode flags.');
            }
            $mode = $arg;
        } elseif ($arg === '--var') {
            $varOverride = $args[++$i] ?? '';
        } elseif (str_starts_with($arg, '--var=')) {
            $varOverride = substr($arg, 6);
        } elseif ($arg === '--limit') {
            $limitRaw = $args[++$i] ?? '';
        } elseif (str_starts_with($arg, '--limit=')) {
            $limitRaw = substr($arg, 8);
        } else {
            throw new InvalidArgumentException('Unknown option: ' . $arg);
        }
    }

    if (!is_string($limitRaw) || !preg_match('/^[1-9][0-9]{0,2}$/D', $limitRaw) || (int) $limitRaw > 200) {
        throw new InvalidArgumentException('Limit must be an integer between 1 and 200.');
    }
    $limit = (int) $limitRaw;
    $dryRun = $mode === '--dry-run';

    if ($varOverride !== null) {
        if (!is_string($varOverride) || !str_starts_with($varOverride, '/') || is_link($varOverride) || str_contains($varOverride, "\0")) {
            throw new InvalidArgumentException('Invalid var directory.');
        }
        $cleanVar = rtrim($varOverride, '/') ?: '/';
        $realOverride = realpath($cleanVar);
        if ($realOverride === false || $realOverride !== $cleanVar || !is_dir($realOverride)) {
            throw new RuntimeException('Var directory does not exist.');
        }
        putenv('APP_VAR_DIR=' . $realOverride);
    }

    $varDir = getenv('APP_VAR_DIR') ?: dirname(__DIR__) . '/var';
    $varDir = rtrim($varDir, '/') ?: '/';
    $realVar = realpath($varDir);
    if ($realVar === false || $realVar !== $varDir || !is_dir($realVar) || is_link($varDir)) {
        throw new RuntimeException('Var directory is unavailable.');
    }
    $dbPath = $realVar . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

    if ($dryRun) {
        $db = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $db->exec('PRAGMA busy_timeout = 5000');
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if ($version < Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
        }
        $now = gmdate('Y-m-d\TH:i:s\Z');
        $pending = (int) $db->query("SELECT COUNT(*) FROM webhook_deliveries WHERE state = 'pending'")->fetchColumn();
        $dueStmt = $db->prepare(
            'SELECT COUNT(*) FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id '
            . "WHERE d.state = 'pending' AND d.next_attempt_at <= ? AND d.attempts < ? AND w.enabled = 1"
        );
        $dueStmt->execute([$now, Webhooks::MAX_ATTEMPTS]);
        $due = min($limit, (int) $dueStmt->fetchColumn());
        $features = Config::load()['features'];
        $report = [
            'ok' => true,
            'enabled' => (bool) ($features['webhooks'] ?? false),
            'mode' => 'dry-run',
            'due' => $due,
            'sent' => 0,
            'retried' => 0,
            'failed' => 0,
            'pending' => $pending,
            'writes_performed' => false,
        ];
        echo json_encode($report, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
    }

    $app = new App();
    $report = (new Webhooks($app))->deliverPending($limit, false);
    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }
    echo json_encode($report, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit(0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Webhook delivery failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
