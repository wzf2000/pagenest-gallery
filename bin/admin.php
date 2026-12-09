#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\Config;
use Gallery\Database;

const USAGE = <<<'TEXT'
Usage:
  php bin/admin.php promote <username>
  php bin/admin.php role <username> admin|manager|user
  php bin/admin.php status [<username>]
  php bin/admin.php status <username> active|disabled

Only existing accounts are changed. Commands use APP_VAR_DIR and only modify
the local SQLite database. The last active administrator cannot be demoted or disabled.
Role/status changes invalidate the account's existing browser sessions.
TEXT;

function fail(string $message, int $code = 2): never
{
    fwrite(STDERR, $message . "\n");
    exit($code);
}

$arguments = array_slice($argv, 1);
if (count($arguments) === 1 && in_array($arguments[0], ['help', '--help', '-h'], true)) {
    fwrite(STDOUT, USAGE . "\n");
    exit(0);
}
$command = $arguments[0] ?? '';
$username = $arguments[1] ?? null;
if (!in_array($command, ['promote', 'role', 'status'], true)
    || ($command === 'promote' && count($arguments) !== 2)
    || ($command === 'role' && count($arguments) !== 3)
    || ($command === 'status' && count($arguments) > 3)
    || ($username !== null && !preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $username))
    || ($command === 'role' && !in_array($arguments[2], ['admin', 'manager', 'user'], true))
    || ($command === 'status' && isset($arguments[2]) && !in_array($arguments[2], ['active', 'disabled'], true))) {
    fail(USAGE);
}

umask(0077);
$db = null;
$transaction = false;
try {
    $config = Config::load();
    $directory = $config['var_dir'];
    if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
        throw new RuntimeException('Unable to create prototype data directory.');
    }
    $db = Database::open($directory);
    $listing = $command === 'status' && count($arguments) < 3;
    if ($listing) {
        $query = $db->prepare('SELECT username, role, status FROM users' . ($username === null ? '' : ' WHERE username = ?') . ' ORDER BY username COLLATE NOCASE');
        $query->execute($username === null ? [] : [$username]);
        $users = $query->fetchAll();
        if ($username !== null && $users === []) {
            fail('Account not found.', 3);
        }
        fwrite(STDOUT, json_encode(['users' => $users], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n");
        exit(0);
    }
    // The write lock covers both the invariant check and the mutation, including
    // simultaneous administrators acting through another CLI or the web UI.
    $db->exec('BEGIN IMMEDIATE');
    $transaction = true;
    $query = $db->prepare('SELECT id, username, role, status FROM users WHERE username = ?');
    $query->execute([$username]);
    $user = $query->fetch();
    if (!$user) {
        throw new DomainException('Account not found.', 3);
    }
    $role = $command === 'promote' ? 'admin' : ($command === 'role' ? $arguments[2] : $user['role']);
    $status = $command === 'status' ? $arguments[2] : $user['status'];
    if ($user['role'] === 'admin' && $user['status'] === 'active' && ($role !== 'admin' || $status !== 'active')) {
        $administrators = (int) $db->query("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active'")->fetchColumn();
        if ($administrators <= 1) {
            throw new DomainException('The last active administrator cannot be demoted or disabled.', 4);
        }
    }
    $changed = $role !== $user['role'] || $status !== $user['status'];
    if ($changed) {
        $query = $db->prepare('UPDATE users SET role = ?, status = ?, session_version = session_version + 1 WHERE id = ?');
        $query->execute([$role, $status, $user['id']]);
    }
    $db->exec('COMMIT');
    $transaction = false;
    fwrite(STDOUT, json_encode(['user' => ['username' => $user['username'], 'role' => $role, 'status' => $status], 'changed' => $changed], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n");
} catch (DomainException $error) {
    if ($transaction && $db !== null) {
        $db->exec('ROLLBACK');
    }
    fail($error->getMessage(), $error->getCode() ?: 3);
} catch (Throwable $error) {
    if ($transaction && $db !== null) {
        $db->exec('ROLLBACK');
    }
    // Configuration exceptions can contain endpoint context; keep credentials,
    // filesystem paths and database errors out of the command's public output.
    fail('Administrator command failed. Check the prototype configuration and local data permissions.', 1);
}
