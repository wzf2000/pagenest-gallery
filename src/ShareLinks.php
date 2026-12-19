<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Revocable multi-link sharing capability for images and albums. */
final class ShareLinks
{
    private const MAX_LINKS_PER_USER = 500;

    public function __construct(private readonly App $app)
    {
    }

    public static function available(PDO $db): bool
    {
        return (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'share_links'")->fetchColumn();
    }

    public static function deleteForTarget(PDO $db, string $targetType, string $targetId): void
    {
        if (!self::available($db)) {
            return;
        }
        $stmt = $db->prepare('DELETE FROM share_links WHERE target_type = ? AND target_id = ?');
        $stmt->execute([$targetType, $targetId]);
    }

    public static function deleteForImages(PDO $db, array $imageIds): void
    {
        if ($imageIds === [] || !self::available($db)) {
            return;
        }
        $marks = implode(',', array_fill(0, count($imageIds), '?'));
        $stmt = $db->prepare("DELETE FROM share_links WHERE target_type = 'image' AND target_id IN ($marks)");
        $stmt->execute(array_values($imageIds));
    }

    public function listForOwner(string $userId, ?string $targetType = null, ?string $targetId = null): array
    {
        if ($targetType !== null && $targetType !== '' && !in_array($targetType, ['image', 'album'], true)) {
            throw new HttpError(422, '分享目标类型必须为 image 或 album');
        }
        if ($targetId !== null && $targetId !== '' && !preg_match('/^[a-f0-9]{20}$/D', $targetId)) {
            throw new HttpError(422, '分享目标标识无效');
        }

        $where = ['user_id = ?'];
        $params = [$userId];
        if ($targetType !== null && $targetType !== '') {
            $where[] = 'target_type = ?';
            $params[] = $targetType;
        }
        if ($targetId !== null && $targetId !== '') {
            $where[] = 'target_id = ?';
            $params[] = $targetId;
        }

        $stmt = $this->app->db->prepare(
            'SELECT * FROM share_links WHERE ' . implode(' AND ', $where) . ' ORDER BY created_at DESC, id DESC LIMIT 500'
        );
        $stmt->execute($params);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        return $this->hydrateOwnerRows($userId, $rows);
    }

    public function create(array $user, array $input): array
    {
        $allowed = ['target_type', 'target_id', 'label', 'expires_at', 'expires_in', 'password', 'allow_download'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '分享链接参数无效');
        }
        $targetType = $input['target_type'] ?? null;
        $targetId = $input['target_id'] ?? null;
        if (!is_string($targetType) || !in_array($targetType, ['image', 'album'], true)) {
            throw new HttpError(422, '分享目标类型必须为 image 或 album');
        }
        if (!is_string($targetId) || !preg_match('/^[a-f0-9]{20}$/D', $targetId)) {
            throw new HttpError(422, '分享目标标识无效');
        }

        $this->assertTargetOwned($user['id'], $targetType, $targetId);

        $label = $this->validateLabel($input['label'] ?? '');
        $allowDownload = array_key_exists('allow_download', $input)
            ? MediaDetails::boolean($input['allow_download'], '允许下载')
            : true;
        $expiresAt = $this->parseExpiry($input);

        $passwordHash = null;
        if (array_key_exists('password', $input) && $input['password'] !== null && $input['password'] !== '') {
            $passwordHash = $this->hashPassword($input['password']);
        }

        $id = $this->app->id();
        $token = $this->generateToken();
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM share_links WHERE user_id = ?');
            $countStmt->execute([$user['id']]);
            if ((int) $countStmt->fetchColumn() >= self::MAX_LINKS_PER_USER) {
                throw new HttpError(409, '每个账号最多创建 500 条分享链接，请先清理旧链接');
            }

            $stmt = $this->app->db->prepare(
                'INSERT INTO share_links (id, token, user_id, target_type, target_id, label, password_hash, allow_download, expires_at, revoked_at, view_count, last_viewed_at, created_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?)'
            );
            $stmt->execute([
                $id,
                $token,
                $user['id'],
                $targetType,
                $targetId,
                $label,
                $passwordHash,
                (int) $allowDownload,
                $expiresAt,
                $now,
            ]);
            AuditLog::record($this->app, 'share.create', $targetType, $targetId, [
                'share_id' => $id,
                'label' => $label,
                'allow_download' => $allowDownload,
                'has_password' => $passwordHash !== null,
                'expires_at' => $expiresAt,
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        Webhooks::dispatch($this->app, 'share.created', [
            'share_id' => $id,
            'target_type' => $targetType,
            'target_id' => $targetId,
            'label' => $label,
            'allow_download' => $allowDownload,
            'has_password' => $passwordHash !== null,
            'expires_at' => $expiresAt,
            'user_id' => $user['id'],
            'username' => $user['username'] ?? '',
            'created_at' => $now,
        ]);

        $row = $this->findOwned($user['id'], $id);
        return $this->hydrateOwnerRows($user['id'], [$row])[0];
    }

    public function update(array $user, string $id, array $input): array
    {
        $allowed = ['label', 'expires_at', 'expires_in', 'allow_download', 'password', 'clear_password', 'revoked'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '分享链接更新字段无效');
        }

        $row = $this->findOwned($user['id'], $id);
        $sets = [];
        $params = [];

        if (array_key_exists('label', $input)) {
            $sets[] = 'label = ?';
            $params[] = $this->validateLabel($input['label']);
        }
        if (array_key_exists('allow_download', $input)) {
            $sets[] = 'allow_download = ?';
            $params[] = (int) MediaDetails::boolean($input['allow_download'], '允许下载');
        }
        if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) {
            $sets[] = 'expires_at = ?';
            $params[] = $this->parseExpiry($input);
        }

        $clearPassword = ($input['clear_password'] ?? false) === true;
        if ($clearPassword || (array_key_exists('password', $input) && $input['password'] === null)) {
            $sets[] = 'password_hash = NULL';
        } elseif (array_key_exists('password', $input) && $input['password'] !== '') {
            $sets[] = 'password_hash = ?';
            $params[] = $this->hashPassword($input['password']);
        }

        $auditAction = 'share.update';
        if (array_key_exists('revoked', $input)) {
            $revoked = MediaDetails::boolean($input['revoked'], '撤销状态');
            if ($revoked) {
                $sets[] = 'revoked_at = ?';
                $params[] = $row['revoked_at'] ?? $this->app->now();
                if ($row['revoked_at'] === null) {
                    $auditAction = 'share.revoke';
                }
            } else {
                $sets[] = 'revoked_at = NULL';
                if ($row['revoked_at'] !== null) {
                    $auditAction = 'share.restore';
                }
            }
        }

        if ($sets === []) {
            throw new HttpError(422, '请提供要更新的分享链接字段');
        }

        $params[] = $id;
        $params[] = $user['id'];

        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare('UPDATE share_links SET ' . implode(', ', $sets) . ' WHERE id = ? AND user_id = ?');
            $stmt->execute($params);
            AuditLog::record($this->app, $auditAction, $row['target_type'], $row['target_id'], [
                'share_id' => $id,
                'fields' => array_keys($input),
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $updated = $this->findOwned($user['id'], $id);
        return $this->hydrateOwnerRows($user['id'], [$updated])[0];
    }

    public function delete(array $user, string $id): void
    {
        $row = $this->findOwned($user['id'], $id);
        $this->app->db->beginTransaction();
        try {
            $stmt = $this->app->db->prepare('DELETE FROM share_links WHERE id = ? AND user_id = ?');
            $stmt->execute([$id, $user['id']]);
            if ($stmt->rowCount() !== 1) {
                throw new HttpError(404, '未找到该分享链接');
            }
            AuditLog::record($this->app, 'share.delete', $row['target_type'], $row['target_id'], [
                'share_id' => $id,
                'label' => $row['label'],
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
    }

    public function unlock(string $token, mixed $password): array
    {
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        if (!is_string($password) || strlen($password) > 1024) {
            throw new HttpError(422, '请正确填写分享访问密码');
        }
        $identity = $share['id'] . "\0" . $this->app->clientAddress();
        AuthSession::rateLimit($this->app, 'share-unlock', $identity, 10, 900);

        if (!empty($share['password_hash']) && !password_verify($password, (string) $share['password_hash'])) {
            throw new HttpError(403, '分享访问密码错误');
        }

        $this->storeUnlockSession($share);
        $bucket = 'share-unlock:' . hash('sha256', $identity);
        $this->app->db->prepare('DELETE FROM rate_limits WHERE bucket = ?')->execute([$bucket]);

        return ['ok' => true, 'locked' => false];
    }

    public function visitorPayload(string $token, int $page = 1): array
    {
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        $allowDownload = (bool) (int) $share['allow_download'];
        $hasPassword = !empty($share['password_hash']);

        if (!$this->isUnlocked($share)) {
            return [
                'locked' => true,
                'share' => [
                    'token' => $share['token'],
                    'target_type' => $share['target_type'],
                    'label' => $share['label'],
                    'has_password' => true,
                    'allow_download' => $allowDownload,
                    'expires_at' => $share['expires_at'],
                ],
                'target' => null,
                'album' => null,
                'items' => [],
                'page' => 1,
                'pages' => 1,
                'total' => 0,
            ];
        }

        if ($page === 1) {
            $now = $this->app->now();
            $upd = $this->app->db->prepare(
                'UPDATE share_links SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ? AND revoked_at IS NULL'
            );
            $upd->execute([$now, $share['id']]);
            $share['view_count'] = (int) $share['view_count'] + 1;
            $share['last_viewed_at'] = $now;
        }

        $shareSummary = [
            'id' => $share['id'],
            'token' => $share['token'],
            'target_type' => $share['target_type'],
            'label' => $share['label'],
            'has_password' => $hasPassword,
            'allow_download' => $allowDownload,
            'expires_at' => $share['expires_at'],
            'view_count' => (int) $share['view_count'],
            'last_viewed_at' => $share['last_viewed_at'],
            'created_at' => $share['created_at'],
        ];

        if ($share['target_type'] === 'image') {
            $item = $this->visitorImageView($resolved['image'], $share['token'], $allowDownload);
            return [
                'locked' => false,
                'share' => $shareSummary,
                'target' => $item,
                'album' => null,
                'items' => [$item],
                'page' => 1,
                'pages' => 1,
                'total' => 1,
            ];
        }

        $album = $resolved['album'];
        $stmt = $this->app->db->prepare(
            "SELECT * FROM images WHERE album_id = ? AND user_id = ? AND deleted_at IS NULL AND moderation_status = 'approved' ORDER BY created_at DESC, id DESC"
        );
        $stmt->execute([$album['id'], $share['user_id']]);
        $visibleRows = [];
        while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
            if (MediaPolicy::expiryVisible($row['expires_at'] ?? null)) {
                $visibleRows[] = $row;
            }
        }
        $stmt->closeCursor();

        $total = count($visibleRows);
        $perPage = 48;
        $pages = max(1, (int) ceil($total / $perPage));
        $page = max(1, min($page, $pages));
        $slice = array_slice($visibleRows, ($page - 1) * $perPage, $perPage);
        $items = array_map(
            fn (array $row): array => $this->visitorImageView($row, $share['token'], $allowDownload),
            $slice
        );

        $coverId = null;
        if (is_string($album['cover_image_id'] ?? null) && $album['cover_image_id'] !== '') {
            foreach ($visibleRows as $r) {
                if ($r['id'] === $album['cover_image_id']) {
                    $coverId = $r['id'];
                    break;
                }
            }
        }
        if ($coverId === null && $visibleRows !== []) {
            $coverId = $visibleRows[0]['id'];
        }
        $coverRow = null;
        if ($coverId !== null) {
            foreach ($visibleRows as $r) {
                if ($r['id'] === $coverId) {
                    $coverRow = $r;
                    break;
                }
            }
        }

        $albumView = [
            'id' => $album['id'],
            'title' => $album['title'],
            'description' => $album['description'],
            'image_count' => $total,
            'cover_url' => $coverId === null
                ? null
                : $this->app->baseUrl() . '/s/' . rawurlencode($share['token']) . '/media/' . rawurlencode($coverId) . '/thumb',
            'cover_width' => (int) ($coverRow['width'] ?? 0),
            'cover_height' => (int) ($coverRow['height'] ?? 0),
            'created_at' => $album['created_at'],
        ];

        return [
            'locked' => false,
            'share' => $shareSummary,
            'target' => $albumView,
            'album' => $albumView,
            'items' => $items,
            'page' => $page,
            'pages' => $pages,
            'total' => $total,
        ];
    }

    /** Active, passwordless payload strictly for /embed/s/:token widgets. */
    public function embedPayload(string $token, int $limit = 24): array
    {
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        if (!empty($share['password_hash'])) {
            throw new HttpError(403, '受密码保护的分享链接不支持嵌入');
        }
        $allowDownload = (bool) (int) $share['allow_download'];
        $limit = max(1, min(48, $limit));

        if ($share['target_type'] === 'image') {
            $item = $this->visitorImageView($resolved['image'], $share['token'], $allowDownload);
            return [
                'target_type' => 'image',
                'title' => (string) ($item['title'] ?: $item['filename'] ?: $share['label'] ?: '分享图片'),
                'allow_download' => $allowDownload,
                'items' => [$item],
                'total' => 1,
            ];
        }

        $album = $resolved['album'];
        $orderSql = ($album['default_sort'] ?? 'recent') === 'manual'
            ? 'COALESCE(album_position, 2147483647) ASC, created_at DESC, id DESC'
            : match ($album['default_sort'] ?? 'recent') {
                'oldest' => 'created_at ASC, id ASC',
                'captured' => 'COALESCE(captured_at, created_at) DESC, id DESC',
                'title' => 'LOWER(title) ASC, created_at DESC',
                default => 'created_at DESC, id DESC',
            };
        $stmt = $this->app->db->prepare(
            "SELECT * FROM images WHERE album_id = ? AND user_id = ? AND deleted_at IS NULL AND moderation_status = 'approved' ORDER BY $orderSql LIMIT " . ($limit * 2)
        );
        $stmt->execute([$album['id'], $share['user_id']]);
        $visibleRows = [];
        $total = 0;
        while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
            if (!MediaPolicy::expiryVisible($row['expires_at'] ?? null)) {
                continue;
            }
            $total++;
            if (count($visibleRows) < $limit) {
                $visibleRows[] = $row;
            }
        }
        $stmt->closeCursor();
        $items = array_map(
            fn (array $row): array => $this->visitorImageView($row, $share['token'], $allowDownload),
            $visibleRows
        );
        return [
            'target_type' => 'album',
            'title' => (string) ($album['title'] ?: $share['label'] ?: '分享相册'),
            'allow_download' => $allowDownload,
            'items' => $items,
            'total' => $total,
        ];
    }

    public function resolveMediaTarget(string $token, string $imageId, string $variant, bool $download): array
    {
        if (!in_array($variant, ['original', 'thumb', 'medium'], true)) {
            throw new HttpError(404, '未找到该媒体规格');
        }
        if (!preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            throw new HttpError(404, '未找到该图片');
        }
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        if (!$this->isUnlocked($share)) {
            throw new HttpError(403, '请先输入密码解锁此分享链接');
        }
        $allowDownload = (bool) (int) $share['allow_download'];
        if ($download && !$allowDownload) {
            throw new HttpError(403, '该分享链接已禁止下载原图');
        }

        $stmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
        $stmt->execute([$imageId]);
        $image = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$image
            || ($image['deleted_at'] ?? null) !== null
            || ($image['moderation_status'] ?? 'approved') !== 'approved'
            || !MediaPolicy::expiryVisible($image['expires_at'] ?? null)
            || $image['user_id'] !== $share['user_id']) {
            throw new HttpError(404, '未找到该分享图片');
        }

        $belongs = $share['target_type'] === 'image'
            ? $image['id'] === $share['target_id']
            : ($image['album_id'] !== null && $image['album_id'] === $share['target_id']);
        if (!$belongs) {
            throw new HttpError(404, '未找到该分享图片');
        }
        $isVideo = str_starts_with((string) ($image['mime'] ?? ''), 'video/');
        if (!$allowDownload && $variant === 'original' && !$isVideo) {
            throw new HttpError(403, '该分享链接已禁止访问原图');
        }

        return [
            'share' => $share,
            'image' => $image,
            'allow_download' => $allowDownload,
        ];
    }

    public function resolveAlbumZipTarget(string $token): array
    {
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        if (!$this->isUnlocked($share)) {
            throw new HttpError(403, '请先输入密码解锁此分享链接');
        }
        if ($share['target_type'] !== 'album' || !is_array($resolved['album'])) {
            throw new HttpError(422, '仅相册分享支持打包下载 ZIP');
        }
        if (!(bool) (int) $share['allow_download']) {
            throw new HttpError(403, '该分享链接已禁止下载原图');
        }

        $maxFiles = max(1, (int) ($this->app->config['zip_export_max_files'] ?? 100));
        $maxBytes = max(1, (int) ($this->app->config['zip_export_max_bytes'] ?? (512 * 1024 * 1024)));
        $album = $resolved['album'];

        $stmt = $this->app->db->prepare(
            "SELECT * FROM images WHERE album_id = ? AND user_id = ? AND deleted_at IS NULL AND moderation_status = 'approved' ORDER BY created_at DESC, id DESC"
        );
        $stmt->execute([$album['id'], $share['user_id']]);
        $exportRows = [];
        $totalBytes = 0;
        while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
            if (!MediaPolicy::expiryVisible($row['expires_at'] ?? null)) {
                continue;
            }
            $exportRows[] = $row;
            if (count($exportRows) > $maxFiles) {
                $stmt->closeCursor();
                throw new HttpError(422, '单次最多打包导出 ' . $maxFiles . ' 个文件');
            }
            $totalBytes += max(0, (int) ($row['size'] ?? 0));
            if ($totalBytes > $maxBytes) {
                $stmt->closeCursor();
                throw new HttpError(413, '导出文件总大小超过限制');
            }
        }
        $stmt->closeCursor();
        if ($exportRows === []) {
            throw new HttpError(422, '该相册中没有可导出的图片');
        }

        return [
            'share' => $share,
            'album' => $album,
            'rows' => $exportRows,
            'download_name' => ((string) ($album['title'] ?: ('album-' . $album['id']))) . '.zip',
        ];
    }

    private function resolveActive(string $token): array
    {
        if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/D', $token)) {
            throw new HttpError(404, '未找到该分享链接');
        }
        $stmt = $this->app->db->prepare('SELECT * FROM share_links WHERE token = ?');
        $stmt->execute([$token]);
        $share = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$share) {
            throw new HttpError(404, '未找到该分享链接');
        }
        if ($share['revoked_at'] !== null) {
            throw new HttpError(410, '该分享链接已被撤销');
        }
        if ($share['expires_at'] !== null && !self::isFutureTime((string) $share['expires_at'])) {
            throw new HttpError(410, '该分享链接已过期');
        }

        $ownerStmt = $this->app->db->prepare('SELECT id, status, content_blocked FROM users WHERE id = ?');
        $ownerStmt->execute([$share['user_id']]);
        $owner = $ownerStmt->fetch(PDO::FETCH_ASSOC);
        $ownerStmt->closeCursor();
        if (!$owner || $owner['status'] !== 'active' || (bool) $owner['content_blocked']) {
            throw new HttpError(404, '该分享内容暂不可访问');
        }

        if ($share['target_type'] === 'image') {
            $imgStmt = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
            $imgStmt->execute([$share['target_id']]);
            $image = $imgStmt->fetch(PDO::FETCH_ASSOC);
            $imgStmt->closeCursor();
            if (!$image
                || $image['user_id'] !== $share['user_id']
                || ($image['deleted_at'] ?? null) !== null
                || ($image['moderation_status'] ?? 'approved') !== 'approved'
                || !MediaPolicy::expiryVisible($image['expires_at'] ?? null)) {
                throw new HttpError(404, '分享的图片不存在或已被删除');
            }
            return ['share' => $share, 'image' => $image, 'album' => null];
        }

        $this->app->requireFeature('albums');
        $albStmt = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
        $albStmt->execute([$share['target_id']]);
        $album = $albStmt->fetch(PDO::FETCH_ASSOC);
        $albStmt->closeCursor();
        if (!$album || $album['user_id'] !== $share['user_id']) {
            throw new HttpError(404, '分享的相册不存在或已被删除');
        }
        return ['share' => $share, 'image' => null, 'album' => $album];
    }

    private function visitorImageView(array $row, string $token, bool $allowDownload): array
    {
        $base = $this->app->baseUrl() . '/s/' . rawurlencode($token) . '/media/' . rawurlencode($row['id']);
        $exifMode = $row['exif_mode'] ?? 'preserve';
        $isVideo = str_starts_with((string) ($row['mime'] ?? ''), 'video/');
        return [
            'id' => $row['id'],
            'title' => $row['title'],
            'description' => $row['description'],
            'filename' => $row['filename'],
            'mime' => $row['mime'],
            'extension' => $row['extension'],
            'width' => (int) $row['width'],
            'height' => (int) $row['height'],
            'size' => (int) $row['size'],
            'sensitive' => (bool) ($row['sensitive'] ?? false),
            'is_panorama' => (bool) ($row['is_panorama'] ?? false),
            'captured_at' => $exifMode === 'preserve' ? ($row['captured_at'] ?? null) : null,
            'created_at' => $row['created_at'],
            'thumb_url' => $base . '/thumb',
            'medium_url' => $base . '/medium',
            'url' => (!$allowDownload && !$isVideo) ? ($base . '/medium') : ($base . '/original'),
            'download_url' => $allowDownload ? ($base . '/original?download=1') : null,
        ];
    }

    private function isUnlocked(array $share): bool
    {
        if (empty($share['password_hash'])) {
            return true;
        }
        $proof = $_SESSION['share_unlocks'][$share['id']] ?? null;
        return is_string($proof) && hash_equals($this->unlockProof($share), $proof);
    }

    private function storeUnlockSession(array $share): void
    {
        $_SESSION['share_unlocks'] ??= [];
        $_SESSION['share_unlocks'][$share['id']] = $this->unlockProof($share);
        if (count($_SESSION['share_unlocks']) > 100) {
            array_shift($_SESSION['share_unlocks']);
        }
    }

    private function unlockProof(array $share): string
    {
        return hash('sha256', $share['id'] . ':' . ($share['password_hash'] ?? ''));
    }

    private function assertTargetOwned(string $userId, string $targetType, string $targetId): void
    {
        if ($targetType === 'image') {
            $stmt = $this->app->db->prepare('SELECT user_id, deleted_at FROM images WHERE id = ?');
            $stmt->execute([$targetId]);
            $row = $stmt->fetch(PDO::FETCH_ASSOC);
            if (!$row || $row['user_id'] !== $userId || $row['deleted_at'] !== null) {
                throw new HttpError(404, '未找到可分享的图片');
            }
            return;
        }
        $this->app->requireFeature('albums');
        $stmt = $this->app->db->prepare('SELECT user_id FROM albums WHERE id = ?');
        $stmt->execute([$targetId]);
        $ownerId = $stmt->fetchColumn();
        if ($ownerId !== $userId) {
            throw new HttpError(404, '未找到可分享的相册');
        }
    }

    private function findOwned(string $userId, string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该分享链接');
        }
        $stmt = $this->app->db->prepare('SELECT * FROM share_links WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            throw new HttpError(404, '未找到该分享链接');
        }
        return $row;
    }

    private function hydrateOwnerRows(string $userId, array $rows): array
    {
        if ($rows === []) {
            return [];
        }
        $imageIds = [];
        $albumIds = [];
        foreach ($rows as $row) {
            if ($row['target_type'] === 'image') {
                $imageIds[$row['target_id']] = true;
            } else {
                $albumIds[$row['target_id']] = true;
            }
        }

        $imagesById = [];
        if ($imageIds !== []) {
            $ids = array_keys($imageIds);
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $stmt = $this->app->db->prepare("SELECT id, title, filename, mime, width, height, size, deleted_at FROM images WHERE id IN ($marks) AND user_id = ?");
            $stmt->execute([...$ids, $userId]);
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $img) {
                $imagesById[$img['id']] = $img;
            }
        }

        $albumsById = [];
        $albumCounts = [];
        $albumCovers = [];
        if ($albumIds !== []) {
            $ids = array_keys($albumIds);
            $marks = implode(',', array_fill(0, count($ids), '?'));
            $stmt = $this->app->db->prepare("SELECT id, title, description, visibility, cover_image_id FROM albums WHERE id IN ($marks) AND user_id = ?");
            $stmt->execute([...$ids, $userId]);
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $alb) {
                $albumsById[$alb['id']] = $alb;
            }
            $cntStmt = $this->app->db->prepare(
                "SELECT album_id, COUNT(*) AS cnt, MAX(id) AS any_id FROM images WHERE album_id IN ($marks) AND user_id = ? AND deleted_at IS NULL GROUP BY album_id"
            );
            $cntStmt->execute([...$ids, $userId]);
            foreach ($cntStmt->fetchAll(PDO::FETCH_ASSOC) as $c) {
                $albumCounts[$c['album_id']] = (int) $c['cnt'];
                $albumCovers[$c['album_id']] = $c['any_id'];
            }
        }

        $base = $this->app->baseUrl();
        $out = [];
        foreach ($rows as $row) {
            $expired = $row['expires_at'] !== null && !self::isFutureTime((string) $row['expires_at']);
            $revoked = $row['revoked_at'] !== null;
            if ($row['target_type'] === 'image') {
                $img = $imagesById[$row['target_id']] ?? null;
                $deleted = $img === null || $img['deleted_at'] !== null;
                $target = [
                    'id' => $row['target_id'],
                    'type' => 'image',
                    'title' => $img['title'] ?? '已删除图片',
                    'filename' => $img['filename'] ?? '',
                    'mime' => $img['mime'] ?? '',
                    'width' => (int) ($img['width'] ?? 0),
                    'height' => (int) ($img['height'] ?? 0),
                    'size' => (int) ($img['size'] ?? 0),
                    'deleted' => $deleted,
                    'thumb_url' => $deleted ? null : ($base . '/media/' . rawurlencode($row['target_id']) . '/thumb'),
                ];
            } else {
                $alb = $albumsById[$row['target_id']] ?? null;
                $deleted = $alb === null;
                $coverId = $alb['cover_image_id'] ?? ($albumCovers[$row['target_id']] ?? null);
                if ($coverId !== null) {
                    $chk = $this->app->db->prepare('SELECT 1 FROM images WHERE id = ? AND album_id = ? AND deleted_at IS NULL');
                    $chk->execute([$coverId, $row['target_id']]);
                    if (!$chk->fetchColumn()) {
                        $coverId = $albumCovers[$row['target_id']] ?? null;
                    }
                }
                $target = [
                    'id' => $row['target_id'],
                    'type' => 'album',
                    'title' => $alb['title'] ?? '已删除相册',
                    'description' => $alb['description'] ?? '',
                    'visibility' => $alb['visibility'] ?? 'private',
                    'image_count' => $albumCounts[$row['target_id']] ?? 0,
                    'deleted' => $deleted,
                    'cover_url' => ($deleted || $coverId === null) ? null : ($base . '/media/' . rawurlencode($coverId) . '/thumb'),
                ];
            }

            $shareUrl = $base . '/s/' . rawurlencode($row['token']);
            $out[] = [
                'id' => $row['id'],
                'token' => $row['token'],
                'url' => $shareUrl,
                'share_url' => $shareUrl,
                'target_type' => $row['target_type'],
                'target_id' => $row['target_id'],
                'label' => $row['label'],
                'allow_download' => (bool) (int) $row['allow_download'],
                'has_password' => !empty($row['password_hash']),
                'expires_at' => $row['expires_at'],
                'expired' => $expired,
                'revoked_at' => $row['revoked_at'],
                'revoked' => $revoked,
                'active' => !$revoked && !$expired && !$target['deleted'],
                'view_count' => (int) $row['view_count'],
                'last_viewed_at' => $row['last_viewed_at'],
                'created_at' => $row['created_at'],
                'target' => $target,
            ];
        }
        return $out;
    }

    private function generateToken(): string
    {
        return rtrim(strtr(base64_encode(random_bytes(18)), '+/', '-_'), '=');
    }

    private function validateLabel(mixed $value): string
    {
        if ($value === null) {
            return '';
        }
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || preg_match('/[\x00-\x1F\x7F]/', $value)) {
            throw new HttpError(422, '分享备注格式无效');
        }
        $label = trim($value);
        if (mb_strlen($label, 'UTF-8') > 120) {
            throw new HttpError(422, '分享备注最多 120 个字符');
        }
        return $label;
    }

    private function hashPassword(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')
            || mb_strlen($value, 'UTF-8') < 4 || mb_strlen($value, 'UTF-8') > 256 || strlen($value) > 1024) {
            throw new HttpError(422, '分享访问密码需要 4–256 个字符');
        }
        return password_hash($value, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
    }

    private function parseExpiry(array $input): ?string
    {
        if (array_key_exists('expires_at', $input) && array_key_exists('expires_in', $input)) {
            throw new HttpError(422, '请只指定 expires_at 或 expires_in 中的一种有效期参数');
        }
        if (array_key_exists('expires_in', $input)) {
            $val = $input['expires_in'];
            if ($val === null || $val === '' || $val === 'none' || $val === 'never') {
                return null;
            }
            $durations = ['1h' => 3600, '1d' => 86400, '7d' => 604800, '30d' => 2592000, '90d' => 7776000, '1y' => 31536000];
            if (!is_string($val) || !isset($durations[$val])) {
                throw new HttpError(422, '请选择有效的分享有效期');
            }
            return gmdate('Y-m-d\TH:i:s\Z', time() + $durations[$val]);
        }
        $raw = $input['expires_at'] ?? null;
        if ($raw === null || $raw === '') {
            return null;
        }
        if (is_int($raw) || (is_string($raw) && preg_match('/^[1-9][0-9]{0,3}$/D', $raw))) {
            $days = (int) $raw;
            if ($days < 1 || $days > 3650) {
                throw new HttpError(422, '分享有效天数需在 1–3650 天以内');
            }
            return gmdate('Y-m-d\TH:i:s\Z', time() + $days * 86400);
        }
        if (!is_string($raw) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/D', $raw)) {
            throw new HttpError(422, '到期时间需为带时区的 ISO 8601 日期');
        }
        try {
            $date = new \DateTimeImmutable($raw);
            $errors = \DateTimeImmutable::getLastErrors();
            if (is_array($errors) && ($errors['warning_count'] > 0 || $errors['error_count'] > 0)) {
                throw new \RuntimeException('Invalid date');
            }
            $ts = $date->getTimestamp();
            if ($ts <= time() || $ts > time() + 10 * 366 * 86400) {
                throw new \RuntimeException('Out of range');
            }
            return $date->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
        } catch (\Throwable) {
            throw new HttpError(422, '请设置未来十年以内的有效到期时间');
        }
    }

    public static function isFutureTime(string $iso): bool
    {
        if (!preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/D', $iso)) {
            return false;
        }
        try {
            $date = new \DateTimeImmutable($iso);
            $errors = \DateTimeImmutable::getLastErrors();
            if (is_array($errors) && ($errors['warning_count'] > 0 || $errors['error_count'] > 0)) {
                return false;
            }
            return $date->getTimestamp() > time();
        } catch (\Throwable) {
            return false;
        }
    }
}
