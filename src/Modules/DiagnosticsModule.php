<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\MediaCapabilities;
use Gallery\Roles;
use Gallery\SearchIndex;
use Gallery\StatsRepair;
use Gallery\VideoService;
use PDO;

/** Admin browser-only system health, runtime probes, storage footprint, and queue diagnostics. */
final class DiagnosticsModule
{
    private const REQUIRED_EXTENSIONS = ['pdo_sqlite', 'gd', 'curl', 'openssl', 'fileinfo', 'intl', 'exif'];
    private const OPTIONAL_EXTENSIONS = ['zip', 'imagick'];
    private const RETRYABLE_QUEUES = ['webhook_deliveries', 'ai_jobs', 'storage_cleanup'];

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (!in_array($path, [
            '/api/manage/diagnostics',
            '/api/manage/diagnostics/check',
            '/api/manage/diagnostics/retry-queue',
            '/api/manage/diagnostics/backup',
        ], true)) {
            return false;
        }
        Roles::requireAdmin($this->app);
        AuthSession::browser($this->app);

        if ($path === '/api/manage/diagnostics') {
            if ($method !== 'GET') {
                throw new HttpError(405, '系统诊断仅支持 GET 请求');
            }
            $this->app->json($this->snapshot());
        }

        if ($path === '/api/manage/diagnostics/check') {
            if ($method !== 'POST') {
                throw new HttpError(405, '完整性自检需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json($this->runIntegrityCheck());
        }

        if ($path === '/api/manage/diagnostics/retry-queue') {
            if ($method !== 'POST') {
                throw new HttpError(405, '队列重试需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->app->json($this->retryQueue($this->app->input()));
        }

        if ($method !== 'POST') {
            throw new HttpError(405, '下载热备需要 POST 请求');
        }
        $this->app->authorizeMutation();
        AuthSession::rateLimit($this->app, 'diagnostics-backup', (string) ($this->app->user['id'] ?? 'admin'), 5, 3600);
        $this->streamHotBackup();
    }

    /** @return array<string, mixed> */
    private function snapshot(): array
    {
        $db = $this->app->db;
        $required = [];
        foreach (self::REQUIRED_EXTENSIONS as $ext) {
            $required[$ext] = extension_loaded($ext);
        }
        $optional = [];
        foreach (self::OPTIONAL_EXTENSIONS as $ext) {
            $optional[$ext] = extension_loaded($ext);
        }

        $mediaCaps = MediaCapabilities::detect($this->app);

        return [
            'runtime' => [
                'php_version' => PHP_VERSION,
                'sapi' => PHP_SAPI,
                'memory_limit' => (string) ini_get('memory_limit'),
                'upload_max_filesize' => (string) ini_get('upload_max_filesize'),
                'post_max_size' => (string) ini_get('post_max_size'),
                'max_upload_bytes' => (int) ($this->app->config['max_upload_bytes'] ?? 0),
                'extensions' => [
                    'required' => $required,
                    'optional' => $optional,
                ],
            ],
            'capabilities' => [
                'webp' => (bool) ($mediaCaps['webp'] ?? false),
                'avif' => (bool) ($mediaCaps['avif'] ?? false),
                'heic_server_transcode' => (bool) ($mediaCaps['heic_server_transcode'] ?? false),
                'video_available' => VideoService::available(),
                'sqlite_version' => (string) $db->query('SELECT sqlite_version()')->fetchColumn(),
                'schema_version' => (int) $db->query('PRAGMA user_version')->fetchColumn(),
                'fts5_ready' => SearchIndex::available($db),
            ],
            'storage' => $this->storageStats(),
            'queues' => $this->queueStats($db),
            'checked_at' => $this->app->now(),
        ];
    }

    /** @return array<string, int|float|null> */
    private function storageStats(): array
    {
        // Only emit numeric sizes and percentages; never expose physical paths.
        $varDir = (string) ($this->app->config['var_dir'] ?? '');
        $dbPath = $varDir !== '' ? $varDir . '/gallery.sqlite' : '';
        $dbBytes = $this->safeFileSize($dbPath);
        $walBytes = $this->safeFileSize($dbPath !== '' ? $dbPath . '-wal' : '');
        $shmBytes = $this->safeFileSize($dbPath !== '' ? $dbPath . '-shm' : '');

        $freeBytes = null;
        $totalBytes = null;
        $usedBytes = null;
        $usedPercent = null;
        if ($varDir !== '' && is_dir($varDir)) {
            $free = @disk_free_space($varDir);
            $total = @disk_total_space($varDir);
            if ($free !== false && is_finite($free) && $free >= 0) {
                $freeBytes = (int) round($free);
            }
            if ($total !== false && is_finite($total) && $total > 0) {
                $totalBytes = (int) round($total);
            }
            if ($freeBytes !== null && $totalBytes !== null && $totalBytes >= $freeBytes) {
                $usedBytes = $totalBytes - $freeBytes;
                $usedPercent = round(($usedBytes / $totalBytes) * 100, 1);
            }
        }

        return [
            'db_bytes' => $dbBytes,
            'wal_bytes' => $walBytes,
            'shm_bytes' => $shmBytes,
            'sqlite_total_bytes' => $dbBytes + $walBytes + $shmBytes,
            'disk_free_bytes' => $freeBytes,
            'disk_total_bytes' => $totalBytes,
            'disk_used_bytes' => $usedBytes,
            'disk_used_percent' => $usedPercent,
        ];
    }

    private function safeFileSize(string $path): int
    {
        if ($path === '' || is_link($path) || !is_file($path)) {
            return 0;
        }
        clearstatcache(true, $path);
        $size = @filesize($path);
        return $size === false || $size < 0 ? 0 : (int) $size;
    }

    /** @return array<string, array<string, mixed>> */
    private function queueStats(PDO $db): array
    {
        $now = $this->app->now();
        return [
            'storage_cleanup' => $this->queryQueue(
                $db,
                'storage_cleanup',
                "SELECT COUNT(*) AS pending, 0 AS processing, COALESCE(SUM(CASE WHEN attempts > 0 AND last_error <> '' THEN 1 ELSE 0 END), 0) AS failed, MIN(created_at) AS oldest_created_at FROM storage_cleanup"
            ),
            'webhook_deliveries' => $this->queryQueue(
                $db,
                'webhook_deliveries',
                "SELECT COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending, 0 AS processing, COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed, MIN(CASE WHEN state = 'pending' THEN created_at END) AS oldest_created_at FROM webhook_deliveries"
            ),
            'ai_jobs' => $this->queryQueue(
                $db,
                'ai_jobs',
                "SELECT COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0) AS pending, COALESCE(SUM(CASE WHEN state = 'processing' THEN 1 ELSE 0 END), 0) AS processing, COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed, MIN(CASE WHEN state = 'pending' THEN created_at END) AS oldest_created_at FROM ai_jobs"
            ),
            'account_mail_outbox' => $this->queryQueue(
                $db,
                'account_mail_outbox',
                'SELECT COUNT(*) AS pending, 0 AS processing, COALESCE(SUM(CASE WHEN attempts >= 5 THEN 1 ELSE 0 END), 0) AS failed, MIN(created_at) AS oldest_created_at FROM account_mail_outbox'
            ),
            'upload_jobs' => $this->queryUploadJobs($db, $now),
        ];
    }

    /** @return array<string, mixed> */
    private function queryQueue(PDO $db, string $name, string $sql): array
    {
        if (!$this->tableExists($db, $name)) {
            return [
                'name' => $name,
                'available' => false,
                'pending' => 0,
                'processing' => 0,
                'failed' => 0,
                'oldest_created_at' => null,
            ];
        }
        $row = $db->query($sql)->fetch(PDO::FETCH_ASSOC) ?: [];
        $oldest = $row['oldest_created_at'] ?? null;
        return [
            'name' => $name,
            'available' => true,
            'pending' => (int) ($row['pending'] ?? 0),
            'processing' => (int) ($row['processing'] ?? 0),
            'failed' => (int) ($row['failed'] ?? 0),
            'oldest_created_at' => is_string($oldest) && $oldest !== '' ? $oldest : null,
        ];
    }

    /** @return array<string, mixed> */
    private function queryUploadJobs(PDO $db, string $now): array
    {
        if (!$this->tableExists($db, 'upload_jobs')) {
            return [
                'name' => 'upload_jobs',
                'available' => false,
                'pending' => 0,
                'processing' => 0,
                'failed' => 0,
                'expired_pending' => 0,
                'oldest_created_at' => null,
            ];
        }
        $stmt = $db->prepare(
            "SELECT "
            . "COALESCE(SUM(CASE WHEN state = 'pending' AND expires_at > ? THEN 1 ELSE 0 END), 0) AS pending, "
            . "COALESCE(SUM(CASE WHEN state = 'pending' AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired_pending, "
            . "MIN(CASE WHEN state = 'pending' AND expires_at > ? THEN created_at END) AS oldest_created_at "
            . 'FROM upload_jobs'
        );
        $stmt->execute([$now, $now, $now]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
        $oldest = $row['oldest_created_at'] ?? null;
        return [
            'name' => 'upload_jobs',
            'available' => true,
            'pending' => (int) ($row['pending'] ?? 0),
            'processing' => 0,
            'failed' => 0,
            'expired_pending' => (int) ($row['expired_pending'] ?? 0),
            'oldest_created_at' => is_string($oldest) && $oldest !== '' ? $oldest : null,
        ];
    }

    private function tableExists(PDO $db, string $name): bool
    {
        $stmt = $db->prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1");
        $stmt->execute([$name]);
        $exists = (bool) $stmt->fetchColumn();
        $stmt->closeCursor();
        return $exists;
    }

    /** @return array<string, mixed> */
    private function runIntegrityCheck(): array
    {
        $started = hrtime(true);
        $rows = $this->app->db->query('PRAGMA quick_check')->fetchAll(PDO::FETCH_COLUMN);
        $messages = array_values(array_map(static fn ($value): string => (string) $value, $rows));
        $integrityOk = count($messages) === 1 && strtolower(trim($messages[0])) === 'ok';
        $quickCheck = $integrityOk ? 'ok' : implode('; ', array_slice($messages, 0, 10));
        $stats = (new StatsRepair($this->app))->inspect();
        $durationMs = round((hrtime(true) - $started) / 1_000_000, 2);

        AuditLog::record($this->app, 'diagnostics.check', 'system', '', [
            'quick_check' => $integrityOk ? 'ok' : 'error',
            'needs_rebuild' => (bool) ($stats['needs_rebuild'] ?? false),
            'mismatched_fields' => $stats['mismatched_fields'] ?? [],
            'duration_ms' => $durationMs,
        ]);

        return [
            'ok' => true,
            'quick_check' => $quickCheck,
            'integrity_ok' => $integrityOk,
            'issues' => $integrityOk ? [] : array_slice($messages, 0, 10),
            'stats' => $stats,
            'duration_ms' => $durationMs,
            'checked_at' => $this->app->now(),
        ];
    }

    /** @return array{ok: true, queue: string, requeued_count: int} */
    private function retryQueue(array $input): array
    {
        $queue = $input['queue'] ?? '';
        if (!is_string($queue) || !in_array($queue, self::RETRYABLE_QUEUES, true)) {
            throw new HttpError(422, '队列名称无效，仅支持 webhook_deliveries、ai_jobs 或 storage_cleanup');
        }

        $db = $this->app->db;
        if (!$this->tableExists($db, $queue)) {
            AuditLog::record($this->app, 'diagnostics.retry_queue', 'queue', $queue, ['requeued_count' => 0]);
            return ['ok' => true, 'queue' => $queue, 'requeued_count' => 0];
        }

        $now = $this->app->now();
        $db->beginTransaction();
        try {
            if ($queue === 'webhook_deliveries') {
                $stmt = $db->prepare(
                    "UPDATE webhook_deliveries SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = '', sent_at = NULL WHERE state = 'failed'"
                );
                $stmt->execute([$now]);
            } elseif ($queue === 'ai_jobs') {
                $stmt = $db->prepare(
                    "UPDATE ai_jobs SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = '', finished_at = NULL WHERE state = 'failed'"
                );
                $stmt->execute([$now]);
            } else {
                // Match queueStats(): storage_cleanup rows are failed when attempts > 0 AND last_error <> ''.
                $stmt = $db->prepare(
                    "UPDATE storage_cleanup SET attempts = 0, last_error = '' WHERE attempts > 0 AND last_error <> ''"
                );
                $stmt->execute();
            }
            $requeued = $stmt->rowCount();
            AuditLog::record($this->app, 'diagnostics.retry_queue', 'queue', $queue, [
                'requeued_count' => $requeued,
            ]);
            $db->commit();
        } catch (\Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            }
            throw $error;
        }

        return [
            'ok' => true,
            'queue' => $queue,
            'requeued_count' => $requeued,
        ];
    }

    private function streamHotBackup(): never
    {
        $varDir = rtrim((string) ($this->app->config['var_dir'] ?? ''), '/');
        if ($varDir === '' || !is_dir($varDir) || is_link($varDir)) {
            throw new \RuntimeException('Runtime directory is unavailable for backup.');
        }
        $tmpDir = $varDir . '/tmp';
        if (is_link($tmpDir)) {
            throw new \RuntimeException('Refusing symlinked temporary backup directory.');
        }
        if (!is_dir($tmpDir) && !mkdir($tmpDir, 0700, true) && !is_dir($tmpDir)) {
            throw new \RuntimeException('Unable to prepare temporary backup directory.');
        }
        @chmod($tmpDir, 0700);

        $tmpPath = $tmpDir . '/pagenest-hotbackup-' . bin2hex(random_bytes(8)) . '.sqlite';
        $quoted = "'" . str_replace("'", "''", $tmpPath) . "'";
        $downloadName = 'pagenest-backup-' . gmdate('Ymd-His') . '.sqlite';

        try {
            $this->app->db->exec('VACUUM INTO ' . $quoted);
            if (!is_file($tmpPath) || is_link($tmpPath)) {
                throw new \RuntimeException('Backup snapshot was not created.');
            }
            @chmod($tmpPath, 0600);

            $check = new PDO('sqlite:file:' . $tmpPath . '?mode=ro', null, null, [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            ]);
            $quickRows = $check->query('PRAGMA quick_check')->fetchAll(PDO::FETCH_COLUMN);
            $quickOk = count($quickRows) === 1 && strtolower(trim((string) $quickRows[0])) === 'ok';
            $schemaVersion = (int) $check->query('PRAGMA user_version')->fetchColumn();
            $check = null;
            if (!$quickOk) {
                throw new \RuntimeException('Backup snapshot failed integrity quick_check.');
            }

            clearstatcache(true, $tmpPath);
            $size = filesize($tmpPath);
            if ($size === false || $size < 1) {
                throw new \RuntimeException('Backup snapshot size could not be determined.');
            }

            AuditLog::record($this->app, 'diagnostics.backup', 'system', 'database', [
                'size_bytes' => $size,
                'schema_version' => $schemaVersion,
            ]);

            header('Content-Type: application/vnd.sqlite3');
            header('Content-Disposition: attachment; filename="' . $downloadName . '"');
            header('Content-Length: ' . $size);
            header('X-Content-Type-Options: nosniff');
            header('Cache-Control: no-store');

            $handle = fopen($tmpPath, 'rb');
            if ($handle === false) {
                throw new \RuntimeException('Unable to open temporary backup snapshot.');
            }
            try {
                while (!feof($handle)) {
                    $chunk = fread($handle, 65536);
                    if ($chunk === false) {
                        break;
                    }
                    echo $chunk;
                }
            } finally {
                fclose($handle);
            }
        } finally {
            foreach ([$tmpPath, $tmpPath . '-wal', $tmpPath . '-shm'] as $artifact) {
                if (is_file($artifact) || is_link($artifact)) {
                    @unlink($artifact);
                }
            }
        }
        exit;
    }
}
