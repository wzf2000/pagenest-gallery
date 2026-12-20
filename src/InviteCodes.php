<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Registration mode governance and SHA-256 hashed invite code lifecycle (schema 12, zero DDL). */
final class InviteCodes
{
    public const MODES = ['open', 'invite_only', 'closed'];
    public const MIN_QUOTA_BYTES = 1048576; // 1 MiB
    public const MAX_USES = 1000;
    private const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    private const SETTING_KEY = 'auth.registration_mode';

    public static function registrationMode(App $app): string
    {
        $stmt = $app->db->prepare('SELECT value FROM site_settings WHERE name = ? LIMIT 1');
        $stmt->execute([self::SETTING_KEY]);
        $raw = $stmt->fetchColumn();
        $stmt->closeCursor();
        if (!is_string($raw) || $raw === '') {
            return 'open';
        }
        $decoded = json_decode($raw, true);
        if (is_string($decoded) && in_array($decoded, self::MODES, true)) {
            return $decoded;
        }
        return in_array($raw, self::MODES, true) ? $raw : 'open';
    }

    public static function validateMode(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::MODES, true)) {
            throw new HttpError(422, '注册策略必须为 open、invite_only 或 closed');
        }
        return $value;
    }

    public static function normalizeCode(string $raw): string
    {
        $clean = strtoupper(preg_replace('/\s+/', '', trim($raw)) ?? '');
        return $clean;
    }

    public static function generateCode(): string
    {
        $alphabet = self::ALPHABET;
        $max = strlen($alphabet) - 1;
        $groups = [];
        for ($g = 0; $g < 5; $g++) {
            $chunk = '';
            for ($i = 0; $i < 4; $i++) {
                $chunk .= $alphabet[random_int(0, $max)];
            }
            $groups[] = $chunk;
        }
        // PN-XXXX-XXXX-XXXX-XXXX-XXXX (27 chars, 100 bits of entropy)
        return 'PN-' . implode('-', $groups);
    }

    public static function hashCode(string $normalizedCode): string
    {
        return hash('sha256', $normalizedCode);
    }

    public static function listAll(App $app): array
    {
        $now = $app->now();
        $stmt = $app->db->query(
            'SELECT id, code_prefix, label, created_by, max_uses, uses_count, default_quota_bytes, expires_at, revoked_at, created_at, updated_at '
            . 'FROM invite_codes ORDER BY created_at DESC, id DESC LIMIT 500'
        );
        $rows = $stmt ? $stmt->fetchAll(PDO::FETCH_ASSOC) : [];
        $items = [];
        foreach ($rows as $row) {
            $items[] = self::view($row, $now);
        }
        return $items;
    }

    public static function create(App $app, array $admin, array $input): array
    {
        $allowed = ['label', 'max_uses', 'expires_in', 'expires_at', 'default_quota_bytes'];
        if (array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '邀请码创建参数无效');
        }

        $label = self::validateLabel($input['label'] ?? '');
        $maxUses = self::validateMaxUses($input['max_uses'] ?? 1);
        $expiresAt = ShareLinks::parseExpiry($input);
        $defaultQuota = self::validateQuotaBytes($input['default_quota_bytes'] ?? null);

        $id = $app->id();
        $code = self::generateCode();
        $codeHash = self::hashCode($code);
        $codePrefix = substr($code, 0, 8);
        $now = $app->now();

        $app->db->beginTransaction();
        try {
            $stmt = $app->db->prepare(
                'INSERT INTO invite_codes (id, code_hash, code_prefix, label, created_by, max_uses, uses_count, default_quota_bytes, expires_at, revoked_at, created_at, updated_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?)'
            );
            $stmt->execute([
                $id,
                $codeHash,
                $codePrefix,
                $label,
                $admin['id'] ?? null,
                $maxUses,
                $defaultQuota,
                $expiresAt,
                $now,
                $now,
            ]);
            AuditLog::record($app, 'invite.create', 'invite_code', $id, [
                'code_prefix' => $codePrefix,
                'label' => $label,
                'max_uses' => $maxUses,
                'default_quota_bytes' => $defaultQuota,
                'expires_at' => $expiresAt,
            ], $admin);
            $app->db->commit();
        } catch (\Throwable $error) {
            if ($app->db->inTransaction()) {
                $app->db->rollBack();
            }
            throw $error;
        }

        $row = self::findRow($app, $id);
        return [
            'code' => $code,
            'invite' => self::view($row, $now),
        ];
    }

    public static function revoke(App $app, array $admin, string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该邀请码');
        }
        $now = $app->now();
        $app->db->beginTransaction();
        try {
            $row = self::findRow($app, $id);
            if ($row['revoked_at'] === null) {
                $upd = $app->db->prepare('UPDATE invite_codes SET revoked_at = ?, updated_at = ? WHERE id = ? AND revoked_at IS NULL');
                $upd->execute([$now, $now, $id]);
                AuditLog::record($app, 'invite.revoke', 'invite_code', $id, [
                    'code_prefix' => (string) $row['code_prefix'],
                    'label' => (string) $row['label'],
                ], $admin);
            }
            $app->db->commit();
        } catch (\Throwable $error) {
            if ($app->db->inTransaction()) {
                $app->db->rollBack();
            }
            throw $error;
        }
        return self::view(self::findRow($app, $id), $now);
    }

    /**
     * Atomically validates and consumes one use of an invite code inside an active BEGIN IMMEDIATE transaction.
     * Caller MUST roll back the transaction if subsequent user insertion fails.
     */
    public static function redeemWithinTransaction(App $app, mixed $rawCode, string $newUserId, string $newUsername): array
    {
        if (!is_string($rawCode)) {
            throw new HttpError(422, '当前为仅限邀请注册模式，请填写有效的邀请码');
        }
        $normalized = self::normalizeCode($rawCode);
        if ($normalized === '' || strlen($normalized) > 128 || preg_match('/[\x00-\x1F\x7F]/', $normalized)) {
            throw new HttpError(422, '邀请码无效、已过期、已用尽或已被吊销');
        }
        $codeHash = self::hashCode($normalized);
        $now = $app->now();

        $stmt = $app->db->prepare(
            'SELECT id, code_prefix, label, max_uses, uses_count, default_quota_bytes, expires_at, revoked_at '
            . 'FROM invite_codes WHERE code_hash = ? LIMIT 1'
        );
        $stmt->execute([$codeHash]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$row) {
            throw new HttpError(422, '邀请码无效、已过期、已用尽或已被吊销');
        }
        if ($row['revoked_at'] !== null) {
            throw new HttpError(422, '邀请码已被吊销');
        }
        if ($row['expires_at'] !== null && !ShareLinks::isFutureTime((string) $row['expires_at'])) {
            throw new HttpError(422, '邀请码已过期');
        }

        $upd = $app->db->prepare(
            'UPDATE invite_codes SET uses_count = uses_count + 1, updated_at = ? '
            . 'WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND uses_count < max_uses'
        );
        $upd->execute([$now, $row['id'], $now]);
        if ($upd->rowCount() !== 1) {
            throw new HttpError(422, '邀请码已用尽或不可用');
        }

        $quotaBytes = $row['default_quota_bytes'] === null ? null : max(self::MIN_QUOTA_BYTES, (int) $row['default_quota_bytes']);

        return [
            'id' => (string) $row['id'],
            'code_prefix' => (string) $row['code_prefix'],
            'label' => (string) $row['label'],
            'max_uses' => (int) $row['max_uses'],
            'uses_count' => (int) $row['uses_count'] + 1,
            'default_quota_bytes' => $quotaBytes,
        ];
    }

    /** Guard for OAuth auto-registration branches (already-linked users skip this). */
    public static function assertOAuthRegistrationAllowed(App $app): void
    {
        $mode = self::registrationMode($app);
        if ($mode === 'closed') {
            throw new HttpError(403, 'registration_closed');
        }
        if ($mode === 'invite_only') {
            throw new HttpError(403, 'invite_required');
        }
    }

    private static function findRow(App $app, string $id): array
    {
        $stmt = $app->db->prepare(
            'SELECT id, code_prefix, label, created_by, max_uses, uses_count, default_quota_bytes, expires_at, revoked_at, created_at, updated_at '
            . 'FROM invite_codes WHERE id = ? LIMIT 1'
        );
        $stmt->execute([$id]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            throw new HttpError(404, '未找到该邀请码');
        }
        return $row;
    }

    private static function view(array $row, string $now): array
    {
        $maxUses = (int) $row['max_uses'];
        $usesCount = (int) $row['uses_count'];
        $revoked = $row['revoked_at'] !== null;
        $expired = $row['expires_at'] !== null && !ShareLinks::isFutureTime((string) $row['expires_at']);
        $exhausted = $usesCount >= $maxUses;
        $status = $revoked ? 'revoked' : ($expired ? 'expired' : ($exhausted ? 'exhausted' : 'active'));
        return [
            'id' => (string) $row['id'],
            'code_prefix' => (string) $row['code_prefix'],
            'label' => (string) $row['label'],
            'max_uses' => $maxUses,
            'uses_count' => $usesCount,
            'default_quota_bytes' => $row['default_quota_bytes'] === null ? null : (int) $row['default_quota_bytes'],
            'expires_at' => $row['expires_at'],
            'revoked_at' => $row['revoked_at'],
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
            'status' => $status,
        ];
    }

    private static function validateLabel(mixed $value): string
    {
        if ($value === null || $value === '') {
            return '';
        }
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || preg_match('/[\x00-\x1F\x7F]/', $value)) {
            throw new HttpError(422, '邀请码备注格式无效');
        }
        $clean = trim($value);
        if (mb_strlen($clean, 'UTF-8') > 80) {
            throw new HttpError(422, '邀请码备注最多 80 个字符');
        }
        return $clean;
    }

    private static function validateMaxUses(mixed $value): int
    {
        if (!is_int($value) || $value < 1 || $value > self::MAX_USES) {
            throw new HttpError(422, '可用次数需为 1–1000 的整数');
        }
        return $value;
    }

    private static function validateQuotaBytes(mixed $value): ?int
    {
        if ($value === null || $value === '') {
            return null;
        }
        if (!is_int($value) || $value < self::MIN_QUOTA_BYTES || $value > StorageQuota::MAX_QUOTA_BYTES) {
            throw new HttpError(422, '默认配额需为不小于 1 MiB（1048576 字节）的整数，或留空使用站点默认配额');
        }
        return $value;
    }
}
