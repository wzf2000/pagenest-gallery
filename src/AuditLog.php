<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Structured, tamper-resistant audit trail for destructive, security, and admin mutations. */
final class AuditLog
{
    private static ?\WeakMap $tablePresence = null;

    public const KNOWN_ACTIONS = [
        'image.trash',
        'image.delete',
        'image.bulk_trash',
        'image.bulk_delete',
        'image.restore',
        'image.purge',
        'image.expiry_purge',
        'image.video_poster',
        'image.strip_exif',
        'image.favorite',
        'album.reorder',
        'smart_album.create',
        'smart_album.update',
        'smart_album.delete',
        'trash.empty',
        'moderation.approve',
        'moderation.reject',
        'settings.update',
        'user.update',
        'user.role_change',
        'user.disable',
        'user.enable',
        'user.quota_update',
        'api_key.create',
        'api_key.revoke',
        'api_key.revoke_all',
        'session.revoke',
        'session.revoke_others',
        'auth.password_change',
        'auth.passkey_added',
        'auth.passkey_removed',
        'auth.passkey_login',
        'invite.create',
        'invite.revoke',
        'invite.redeem',
        'ip_ban.create',
        'ip_ban.delete',
        'page.create',
        'page.update',
        'page.delete',
        'storage.dedupe',
        'share.create',
        'share.update',
        'share.revoke',
        'share.restore',
        'share.delete',
        'share.proofing_save_album',
        'drop.create',
        'drop.update',
        'drop.revoke',
        'drop.restore',
        'drop.upload',
        'webhook.create',
        'webhook.update',
        'webhook.delete',
        'webhook.test',
        'webhook.retry',
        'ai.settings_update',
        'ai.backfill',
        'ai.analyze',
        'diagnostics.check',
        'diagnostics.retry_queue',
        'diagnostics.backup',
        'tag.merge',
        'tag.prune_unused',
    ];

    public static function available(PDO $db): bool
    {
        self::$tablePresence ??= new \WeakMap();
        if (isset(self::$tablePresence[$db])) {
            return self::$tablePresence[$db];
        }
        $exists = (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'")->fetchColumn();
        return self::$tablePresence[$db] = $exists;
    }

    public static function record(
        App $app,
        string $action,
        string $targetType = '',
        string $targetId = '',
        array $detail = [],
        ?array $actor = null
    ): void {
        if (!self::available($app->db)) {
            return;
        }
        $resolvedActor = $actor ?? $app->user;
        $actorId = is_string($resolvedActor['id'] ?? null) && $resolvedActor['id'] !== '' ? $resolvedActor['id'] : null;
        if ($actorId !== null) {
            $check = $app->db->prepare('SELECT username FROM users WHERE id = ?');
            $check->execute([$actorId]);
            $username = $check->fetchColumn();
            if ($username === false) {
                $actorId = null;
                $actorLabel = (string) ($resolvedActor['username'] ?? $resolvedActor['label'] ?? 'system');
            } else {
                $actorLabel = (string) $username;
            }
        } else {
            $actorLabel = (string) ($resolvedActor['username'] ?? $resolvedActor['label'] ?? (PHP_SAPI === 'cli' ? 'system/cli' : 'guest'));
        }
        $ip = PHP_SAPI === 'cli' ? 'cli' : $app->clientAddress();
        $safeDetail = self::sanitizeDetail($detail);
        $json = json_encode($safeDetail === [] ? new \stdClass() : $safeDetail, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        $stmt = $app->db->prepare(
            'INSERT INTO audit_logs (id, actor_id, actor_label, action, target_type, target_id, ip, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([
            $app->id(),
            $actorId,
            mb_substr($actorLabel, 0, 80, 'UTF-8'),
            mb_substr($action, 0, 80, 'UTF-8'),
            mb_substr($targetType, 0, 40, 'UTF-8'),
            mb_substr($targetId, 0, 80, 'UTF-8'),
            mb_substr($ip, 0, 64, 'UTF-8'),
            $json,
            $app->now(),
        ]);
    }

    public static function query(App $app, array $params): array
    {
        if (!self::available($app->db)) {
            return ['items' => [], 'actions' => self::KNOWN_ACTIONS, 'page' => 1, 'per_page' => 30, 'pages' => 1, 'total' => 0];
        }
        $pageStr = $params['page'] ?? '1';
        if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
            throw new HttpError(422, '页码无效');
        }
        $page = (int) $pageStr;

        $perPageStr = $params['per_page'] ?? '30';
        if (!is_string($perPageStr) || !preg_match('/^[1-9][0-9]{0,2}$/D', $perPageStr)) {
            throw new HttpError(422, '每页条数无效');
        }
        $perPage = max(10, min(100, (int) $perPageStr));

        [$whereSql, $args] = self::parseFilter($params);
        $countStmt = $app->db->prepare('SELECT COUNT(*) FROM audit_logs' . $whereSql);
        $countStmt->execute($args);
        $total = (int) $countStmt->fetchColumn();
        $pages = max(1, (int) ceil($total / $perPage));
        $offset = ($page - 1) * $perPage;

        $listStmt = $app->db->prepare(
            'SELECT id, actor_id, actor_label, action, target_type, target_id, ip, detail_json, created_at FROM audit_logs'
            . $whereSql . ' ORDER BY created_at DESC, id DESC LIMIT ' . $perPage . ' OFFSET ' . $offset
        );
        $listStmt->execute($args);
        $rows = $listStmt->fetchAll(PDO::FETCH_ASSOC);
        foreach ($rows as &$row) {
            $decoded = json_decode((string) ($row['detail_json'] ?? '{}'), true);
            $row['detail'] = is_array($decoded) ? $decoded : [];
            unset($row['detail_json']);
        }
        unset($row);

        $observed = $app->db->query('SELECT DISTINCT action FROM audit_logs ORDER BY action ASC LIMIT 100')->fetchAll(PDO::FETCH_COLUMN);
        $actions = array_values(array_unique(array_merge(self::KNOWN_ACTIONS, array_filter($observed, 'is_string'))));
        sort($actions, SORT_STRING);

        return [
            'items' => $rows,
            'actions' => $actions,
            'page' => $page,
            'per_page' => $perPage,
            'pages' => $pages,
            'total' => $total,
        ];
    }

    public const EXPORT_MAX_ROWS = 10000;

    /** Neutralize spreadsheet formula prefixes before RFC 4180 CSV encoding. */
    public static function csvCell(mixed $value): string
    {
        $text = $value === null ? '' : (string) $value;
        if ($text !== '' && preg_match('/^[=+\-@\t\r]/', $text) === 1) {
            return "'" . $text;
        }
        return $text;
    }

    /** Stream filtered audit log rows as RFC 4180 CSV or JSON (capped at 10,000 rows). */
    public static function export(App $app, array $params): never
    {
        $rawFormat = $params['format'] ?? '';
        if (!is_string($rawFormat)) {
            throw new HttpError(422, '导出格式仅支持 csv 或 json');
        }
        $format = strtolower(trim($rawFormat));
        if (!in_array($format, ['csv', 'json'], true)) {
            throw new HttpError(422, '导出格式仅支持 csv 或 json');
        }

        [$whereSql, $args] = self::parseFilter($params);
        $filename = 'pagenest-audit-' . gmdate('Ymd') . '.' . $format;

        header('X-Content-Type-Options: nosniff');
        header('Cache-Control: no-store');
        header('Content-Disposition: attachment; filename="' . $filename . '"');

        $stmt = null;
        if (self::available($app->db)) {
            $stmt = $app->db->prepare(
                'SELECT id, actor_id, actor_label, action, target_type, target_id, ip, detail_json, created_at FROM audit_logs'
                . $whereSql . ' ORDER BY created_at DESC, id DESC LIMIT ' . self::EXPORT_MAX_ROWS
            );
            $stmt->execute($args);
        }

        if ($format === 'csv') {
            header('Content-Type: text/csv; charset=utf-8');
            $out = fopen('php://output', 'wb');
            if ($out === false) {
                throw new \RuntimeException('Unable to open output stream for audit export.');
            }
            fputcsv($out, ['id', 'created_at', 'actor_id', 'actor_label', 'action', 'target_type', 'target_id', 'ip', 'detail_json'], ',', '"', '');
            if ($stmt !== null) {
                while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
                    fputcsv($out, [
                        self::csvCell($row['id'] ?? ''),
                        self::csvCell($row['created_at'] ?? ''),
                        self::csvCell($row['actor_id'] ?? ''),
                        self::csvCell($row['actor_label'] ?? ''),
                        self::csvCell($row['action'] ?? ''),
                        self::csvCell($row['target_type'] ?? ''),
                        self::csvCell($row['target_id'] ?? ''),
                        self::csvCell($row['ip'] ?? ''),
                        self::csvCell($row['detail_json'] ?? '{}'),
                    ], ',', '"', '');
                }
                $stmt->closeCursor();
            }
            fclose($out);
            exit;
        }

        header('Content-Type: application/json; charset=utf-8');
        echo '{"exported_at":' . json_encode($app->now(), JSON_UNESCAPED_SLASHES)
            . ',"limit":' . self::EXPORT_MAX_ROWS
            . ',"items":[';
        $first = true;
        if ($stmt !== null) {
            while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
                $decoded = json_decode((string) ($row['detail_json'] ?? '{}'), true);
                $row['detail'] = is_array($decoded) ? $decoded : new \stdClass();
                unset($row['detail_json']);
                if (!$first) {
                    echo ',';
                }
                $first = false;
                echo json_encode($row, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
            }
            $stmt->closeCursor();
        }
        echo ']}';
        exit;
    }

    /** @return array{0: string, 1: array<int, string>} */
    private static function parseFilter(array $params): array
    {
        $action = $params['action'] ?? '';
        $actor = $params['actor'] ?? '';
        $q = $params['q'] ?? '';
        if (!is_string($action) || !is_string($actor) || !is_string($q)
            || !mb_check_encoding($action, 'UTF-8') || !mb_check_encoding($actor, 'UTF-8') || !mb_check_encoding($q, 'UTF-8')) {
            throw new HttpError(422, '审计查询参数格式无效');
        }
        $action = trim($action);
        $actor = trim($actor);
        $q = trim($q);
        if (strlen($action) > 80 || ($action !== '' && !preg_match('/^[a-z0-9._*-]{1,80}$/D', $action))) {
            throw new HttpError(422, '操作类型筛选格式无效');
        }
        if (mb_strlen($actor, 'UTF-8') > 80 || mb_strlen($q, 'UTF-8') > 200) {
            throw new HttpError(422, '筛选条件长度超出限制');
        }

        $where = [];
        $args = [];
        if ($action !== '') {
            if (str_ends_with($action, '.*')) {
                $prefix = substr($action, 0, -1);
                $escaped = strtr($prefix, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
                $where[] = "action LIKE ? ESCAPE '\\'";
                $args[] = $escaped . '%';
            } else {
                $where[] = 'action = ?';
                $args[] = $action;
            }
        }
        if ($actor !== '') {
            if (preg_match('/^[a-f0-9]{20}$/D', $actor)) {
                $where[] = '(actor_id = ? OR actor_label = ?)';
                $args[] = $actor;
                $args[] = $actor;
            } else {
                $escaped = strtr($actor, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
                $where[] = "actor_label LIKE ? ESCAPE '\\'";
                $args[] = '%' . $escaped . '%';
            }
        }
        if ($q !== '') {
            $escaped = strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']);
            $like = '%' . $escaped . '%';
            $where[] = "(actor_label LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR target_type LIKE ? ESCAPE '\\' OR target_id LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\' OR detail_json LIKE ? ESCAPE '\\')";
            array_push($args, $like, $like, $like, $like, $like, $like);
        }
        return [$where === [] ? '' : (' WHERE ' . implode(' AND ', $where)), $args];
    }

    private static function sanitizeDetail(array $detail): array
    {
        $clean = [];
        foreach ($detail as $key => $value) {
            $name = (string) $key;
            if (preg_match('/(?:password|secret|token|cipher|access_key|api_key|^key$)/i', $name)) {
                continue;
            }
            if (is_array($value)) {
                $clean[$name] = count($value) > 50 ? array_slice(self::sanitizeDetail($value), 0, 50, true) : self::sanitizeDetail($value);
            } elseif (is_string($value)) {
                $clean[$name] = mb_substr($value, 0, 500, 'UTF-8');
            } elseif (is_int($value) || is_float($value) || is_bool($value) || $value === null) {
                $clean[$name] = $value;
            }
        }
        return $clean;
    }
}
