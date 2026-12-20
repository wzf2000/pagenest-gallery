<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Revocable multi-link sharing capability for images and albums. */
final class ShareLinks
{
    private const MAX_LINKS_PER_USER = 500;
    public const PROOF_COOKIE = 'pn_proof_client';
    private const MAX_PROOF_PICKS = 500;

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
        $allowed = ['target_type', 'target_id', 'label', 'expires_at', 'expires_in', 'password', 'allow_download', 'allow_proofing', 'proofing_max_picks', 'watermark_mode', 'watermark_text', 'max_views', 'max_downloads'];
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
        $allowProofing = array_key_exists('allow_proofing', $input)
            ? MediaDetails::boolean($input['allow_proofing'], '允许客户选片')
            : false;
        if ($allowProofing) {
            $this->app->requireFeature('client_proofing');
        }
        $proofingMaxPicks = array_key_exists('proofing_max_picks', $input)
            ? $this->validateProofingMaxPicks($input['proofing_max_picks'])
            : 0;
        $watermarkMode = array_key_exists('watermark_mode', $input)
            ? ShareWatermark::validateMode($this->app, $input['watermark_mode'])
            : 'none';
        $watermarkText = array_key_exists('watermark_text', $input)
            ? ShareWatermark::validateText($input['watermark_text'])
            : '';
        $maxViews = array_key_exists('max_views', $input)
            ? $this->validateShareCap($input['max_views'], '最大浏览次数')
            : 0;
        $maxDownloads = array_key_exists('max_downloads', $input)
            ? $this->validateShareCap($input['max_downloads'], '最大下载次数')
            : 0;
        $expiresAt = self::parseExpiry($input);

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
                'INSERT INTO share_links (id, token, user_id, target_type, target_id, label, password_hash, allow_download, allow_proofing, proofing_max_picks, watermark_mode, watermark_text, max_views, max_downloads, download_count, expires_at, revoked_at, view_count, last_viewed_at, created_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, 0, NULL, ?)'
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
                (int) $allowProofing,
                $proofingMaxPicks,
                $watermarkMode,
                $watermarkText,
                $maxViews,
                $maxDownloads,
                $expiresAt,
                $now,
            ]);
            AuditLog::record($this->app, 'share.create', $targetType, $targetId, [
                'share_id' => $id,
                'label' => $label,
                'allow_download' => $allowDownload,
                'allow_proofing' => $allowProofing,
                'proofing_max_picks' => $proofingMaxPicks,
                'watermark_mode' => $watermarkMode,
                'has_watermark_text' => $watermarkText !== '',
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
        $allowed = ['label', 'expires_at', 'expires_in', 'allow_download', 'allow_proofing', 'proofing_max_picks', 'watermark_mode', 'watermark_text', 'max_views', 'max_downloads', 'password', 'clear_password', 'revoked'];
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
        if (array_key_exists('allow_proofing', $input)) {
            $allowProofing = MediaDetails::boolean($input['allow_proofing'], '允许客户选片');
            if ($allowProofing) {
                $this->app->requireFeature('client_proofing');
            }
            $sets[] = 'allow_proofing = ?';
            $params[] = (int) $allowProofing;
        }
        if (array_key_exists('proofing_max_picks', $input)) {
            $sets[] = 'proofing_max_picks = ?';
            $params[] = $this->validateProofingMaxPicks($input['proofing_max_picks']);
        }
        if (array_key_exists('watermark_mode', $input)) {
            $sets[] = 'watermark_mode = ?';
            $params[] = ShareWatermark::validateMode($this->app, $input['watermark_mode']);
        }
        if (array_key_exists('watermark_text', $input)) {
            $sets[] = 'watermark_text = ?';
            $params[] = ShareWatermark::validateText($input['watermark_text']);
        }
        if (array_key_exists('max_views', $input)) {
            $sets[] = 'max_views = ?';
            $params[] = $this->validateShareCap($input['max_views'], '最大浏览次数');
        }
        if (array_key_exists('max_downloads', $input)) {
            $sets[] = 'max_downloads = ?';
            $params[] = $this->validateShareCap($input['max_downloads'], '最大下载次数');
        }
        if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) {
            $sets[] = 'expires_at = ?';
            $params[] = self::parseExpiry($input);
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
            $maxViews = (int) ($share['max_views'] ?? 0);
            $upd = $this->app->db->prepare(
                'UPDATE share_links SET view_count = view_count + 1, last_viewed_at = ? '
                . 'WHERE id = ? AND revoked_at IS NULL AND (max_views = 0 OR view_count < max_views)'
            );
            $upd->execute([$now, $share['id']]);
            if ($upd->rowCount() !== 1) {
                throw new HttpError(410, '此分享链接已达到浏览次数上限');
            }
            $this->recordDailyStat((string) $share['id'], 'views');
            $cntStmt = $this->app->db->prepare('SELECT view_count FROM share_links WHERE id = ?');
            $cntStmt->execute([$share['id']]);
            $newViews = (int) $cntStmt->fetchColumn();
            $cntStmt->closeCursor();
            $share['view_count'] = $newViews;
            $share['last_viewed_at'] = $now;
            if ($maxViews > 0 && $newViews === $maxViews) {
                Webhooks::dispatch($this->app, 'share.limit_reached', [
                    'share_id' => $share['id'],
                    'target_type' => $share['target_type'],
                    'target_id' => $share['target_id'],
                    'label' => $share['label'],
                    'limit_type' => 'views',
                    'max_views' => $maxViews,
                    'view_count' => $newViews,
                    'user_id' => $share['user_id'],
                    'reached_at' => $now,
                ]);
            }
        }

        $proofingEnabled = ($this->app->features['client_proofing'] ?? false) && (bool) (int) ($share['allow_proofing'] ?? 0);
        $proofingMaxPicks = (int) ($share['proofing_max_picks'] ?? 0);
        $clientKey = $proofingEnabled ? $this->readProofClientKey() : null;
        $clientPicks = [];
        $clientLabel = '';
        $pickedCount = 0;
        if ($proofingEnabled && $clientKey !== null) {
            $pickStmt = $this->app->db->prepare(
                'SELECT p.image_id, p.picked, p.rating, p.comment, p.client_label '
                . 'FROM share_proofing_picks p JOIN images i ON i.id = p.image_id '
                . 'WHERE p.share_id = ? AND p.client_key = ? AND i.deleted_at IS NULL'
            );
            $pickStmt->execute([$share['id'], $clientKey]);
            foreach ($pickStmt->fetchAll(PDO::FETCH_ASSOC) as $pRow) {
                $isPicked = (bool) (int) $pRow['picked'];
                if ($isPicked) {
                    $pickedCount++;
                }
                if ($clientLabel === '' && $pRow['client_label'] !== '') {
                    $clientLabel = (string) $pRow['client_label'];
                }
                $clientPicks[$pRow['image_id']] = [
                    'picked' => $isPicked,
                    'rating' => (int) $pRow['rating'],
                    'comment' => (string) $pRow['comment'],
                ];
            }
        }
        $proofingMeta = [
            'enabled' => $proofingEnabled,
            'max_picks' => $proofingMaxPicks,
            'picked_count' => $pickedCount,
            'client_label' => $clientLabel,
        ];

        $effectiveWmMode = ($this->app->features['watermarks'] ?? false)
            ? (string) ($share['watermark_mode'] ?? 'none')
            : 'none';
        $shareSummary = [
            'id' => $share['id'],
            'token' => $share['token'],
            'target_type' => $share['target_type'],
            'label' => $share['label'],
            'has_password' => $hasPassword,
            'allow_download' => $allowDownload,
            'allow_proofing' => $proofingEnabled,
            'proofing_max_picks' => $proofingMaxPicks,
            'watermark_mode' => in_array($effectiveWmMode, ShareWatermark::MODES, true) ? $effectiveWmMode : 'none',
            'max_views' => (int) ($share['max_views'] ?? 0),
            'max_downloads' => (int) ($share['max_downloads'] ?? 0),
            'download_count' => (int) ($share['download_count'] ?? 0),
            'expires_at' => $share['expires_at'],
            'view_count' => (int) $share['view_count'],
            'last_viewed_at' => $share['last_viewed_at'],
            'created_at' => $share['created_at'],
        ];

        if ($share['target_type'] === 'image') {
            $item = $this->visitorImageView($resolved['image'], $share['token'], $allowDownload);
            if ($proofingEnabled) {
                $item['proofing'] = $clientPicks[$item['id']] ?? ['picked' => false, 'rating' => 0, 'comment' => ''];
            }
            return [
                'locked' => false,
                'share' => $shareSummary,
                'proofing' => $proofingMeta,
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
            function (array $row) use ($share, $allowDownload, $proofingEnabled, $clientPicks): array {
                $view = $this->visitorImageView($row, $share['token'], $allowDownload);
                if ($proofingEnabled) {
                    $view['proofing'] = $clientPicks[$row['id']] ?? ['picked' => false, 'rating' => 0, 'comment' => ''];
                }
                return $view;
            },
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
            'proofing' => $proofingMeta,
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
        $maxDownloads = (int) ($share['max_downloads'] ?? 0);
        if ($variant === 'original' && ($download || !$isVideo) && $maxDownloads > 0 && (int) ($share['download_count'] ?? 0) >= $maxDownloads) {
            throw new HttpError(410, '此分享链接已达到下载次数上限');
        }

        return [
            'share' => $share,
            'image' => $image,
            'allow_download' => $allowDownload,
        ];
    }

    public function consumeDownload(array $share): void
    {
        $maxDownloads = (int) ($share['max_downloads'] ?? 0);
        $upd = $this->app->db->prepare(
            'UPDATE share_links SET download_count = download_count + 1 '
            . 'WHERE id = ? AND revoked_at IS NULL AND (max_downloads = 0 OR download_count < max_downloads)'
        );
        $upd->execute([$share['id']]);
        if ($upd->rowCount() !== 1) {
            throw new HttpError(410, '此分享链接已达到下载次数上限');
        }
        if ($maxDownloads > 0) {
            $cntStmt = $this->app->db->prepare('SELECT download_count FROM share_links WHERE id = ?');
            $cntStmt->execute([$share['id']]);
            $newCount = (int) $cntStmt->fetchColumn();
            $cntStmt->closeCursor();
            if ($newCount === $maxDownloads) {
                Webhooks::dispatch($this->app, 'share.limit_reached', [
                    'share_id' => $share['id'],
                    'target_type' => $share['target_type'],
                    'target_id' => $share['target_id'],
                    'label' => $share['label'],
                    'limit_type' => 'downloads',
                    'max_downloads' => $maxDownloads,
                    'download_count' => $newCount,
                    'user_id' => $share['user_id'],
                    'reached_at' => $this->app->now(),
                ]);
            }
        }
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
            'license' => in_array((string) ($row['license'] ?? ''), MediaDetails::LICENSES, true) ? (string) ($row['license'] ?? '') : '',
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
        $shareIds = array_column($rows, 'id');
        $proofingStats = $this->batchProofingStats($shareIds);
        $dailyStats30 = $this->batchDailyStats($shareIds, 30);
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
            $pStat = $proofingStats[$row['id']] ?? ['picked_rows' => 0, 'picked_images' => 0, 'clients' => 0];
            $out[] = [
                'id' => $row['id'],
                'token' => $row['token'],
                'url' => $shareUrl,
                'share_url' => $shareUrl,
                'target_type' => $row['target_type'],
                'target_id' => $row['target_id'],
                'label' => $row['label'],
                'allow_download' => (bool) (int) $row['allow_download'],
                'allow_proofing' => (bool) (int) ($row['allow_proofing'] ?? 0),
                'proofing_max_picks' => (int) ($row['proofing_max_picks'] ?? 0),
                'watermark_mode' => in_array((string) ($row['watermark_mode'] ?? 'none'), ShareWatermark::MODES, true) ? (string) ($row['watermark_mode'] ?? 'none') : 'none',
                'watermark_text' => (string) ($row['watermark_text'] ?? ''),
                'proofing_picks_count' => $pStat['picked_rows'],
                'proofing_picked_images' => $pStat['picked_images'],
                'proofing_clients_count' => $pStat['clients'],
                'insights_30d' => $dailyStats30[$row['id']] ?? [],
                'has_password' => !empty($row['password_hash']),
                'expires_at' => $row['expires_at'],
                'expired' => $expired,
                'revoked_at' => $row['revoked_at'],
                'revoked' => $revoked,
                'active' => !$revoked && !$expired && !$target['deleted'],
                'view_count' => (int) $row['view_count'],
                'max_views' => (int) ($row['max_views'] ?? 0),
                'max_downloads' => (int) ($row['max_downloads'] ?? 0),
                'download_count' => (int) ($row['download_count'] ?? 0),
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

    private function validateShareCap(mixed $value, string $fieldLabel): int
    {
        if (!is_int($value) || $value < 0 || $value > 100000) {
            throw new HttpError(422, $fieldLabel . '需为 0–100000 的整数（0 表示不限制）');
        }
        return $value;
    }

    private function hashPassword(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')
            || mb_strlen($value, 'UTF-8') < 4 || mb_strlen($value, 'UTF-8') > 256 || strlen($value) > 1024) {
            throw new HttpError(422, '分享访问密码需要 4–256 个字符');
        }
        return password_hash($value, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
    }

    public static function parseExpiry(array $input): ?string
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

    public function submitProofing(string $token, array $input): array
    {
        $this->app->requireFeature('client_proofing');
        $allowed = ['image_id', 'picked', 'rating', 'comment', 'client_label'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '选片请求参数无效');
        }
        $resolved = $this->resolveActive($token);
        $share = $resolved['share'];
        if (!$this->isUnlocked($share)) {
            throw new HttpError(403, '请先输入密码解锁此分享链接');
        }
        if (!(bool) (int) ($share['allow_proofing'] ?? 0)) {
            throw new HttpError(403, '该分享链接未开启客户选片功能');
        }

        $identity = $share['id'] . "\0" . $this->app->clientAddress();
        AuthSession::rateLimit($this->app, 'share-proofing', $identity, 120, 60);

        $imageId = $input['image_id'] ?? null;
        if (!is_string($imageId) || !preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            throw new HttpError(422, '图片标识无效');
        }
        // Validate that image belongs to this share, is active, approved, and not expired.
        $this->resolveMediaTarget($token, $imageId, 'thumb', false);

        $hasPicked = array_key_exists('picked', $input);
        $pickedVal = $hasPicked ? MediaDetails::boolean($input['picked'], '选片状态') : null;

        $hasRating = array_key_exists('rating', $input);
        $ratingVal = null;
        if ($hasRating) {
            if (!is_int($input['rating']) || $input['rating'] < 0 || $input['rating'] > 5) {
                throw new HttpError(422, '评分需为 0–5 的整数');
            }
            $ratingVal = $input['rating'];
        }

        $hasComment = array_key_exists('comment', $input);
        $commentVal = null;
        if ($hasComment) {
            if ($input['comment'] === null) {
                $commentVal = '';
            } elseif (!is_string($input['comment']) || !mb_check_encoding($input['comment'], 'UTF-8')
                || preg_match('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', $input['comment'])) {
                throw new HttpError(422, '修图备注格式无效');
            } else {
                $commentVal = trim($input['comment']);
                if (mb_strlen($commentVal, 'UTF-8') > 300) {
                    throw new HttpError(422, '修图备注最多 300 个字符');
                }
            }
        }

        $hasLabel = array_key_exists('client_label', $input);
        $labelVal = null;
        if ($hasLabel) {
            if ($input['client_label'] === null) {
                $labelVal = '';
            } elseif (!is_string($input['client_label']) || !mb_check_encoding($input['client_label'], 'UTF-8')
                || preg_match('/[\x00-\x1F\x7F]/', $input['client_label'])) {
                throw new HttpError(422, '客户称呼格式无效');
            } else {
                $labelVal = trim($input['client_label']);
                if (mb_strlen($labelVal, 'UTF-8') > 60) {
                    throw new HttpError(422, '客户称呼最多 60 个字符');
                }
            }
        }

        $existingKey = $this->readProofClientKey();
        $isNewCookie = $existingKey === null;
        $clientKey = $existingKey ?? bin2hex(random_bytes(12));
        $maxPicks = (int) ($share['proofing_max_picks'] ?? 0);
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $curStmt = $this->app->db->prepare(
                'SELECT * FROM share_proofing_picks WHERE share_id = ? AND image_id = ? AND client_key = ?'
            );
            $curStmt->execute([$share['id'], $imageId, $clientKey]);
            $existing = $curStmt->fetch(PDO::FETCH_ASSOC) ?: null;
            $curStmt->closeCursor();

            $fallbackLabel = '';
            if ($labelVal === null) {
                if ($existing !== null) {
                    $fallbackLabel = (string) $existing['client_label'];
                } else {
                    $lblStmt = $this->app->db->prepare(
                        "SELECT client_label FROM share_proofing_picks WHERE share_id = ? AND client_key = ? AND client_label <> '' ORDER BY updated_at DESC LIMIT 1"
                    );
                    $lblStmt->execute([$share['id'], $clientKey]);
                    $found = $lblStmt->fetchColumn();
                    $fallbackLabel = is_string($found) ? $found : '';
                }
            }

            $wasPicked = $existing !== null && (bool) (int) $existing['picked'];
            $nextPicked = $hasPicked ? (bool) $pickedVal : $wasPicked;
            $nextRating = $hasRating ? (int) $ratingVal : ($existing !== null ? (int) $existing['rating'] : 0);
            $nextComment = $hasComment ? (string) $commentVal : ($existing !== null ? (string) $existing['comment'] : '');
            $nextLabel = $hasLabel ? (string) $labelVal : $fallbackLabel;

            if ($maxPicks > 0 && $nextPicked && !$wasPicked) {
                $cntStmt = $this->app->db->prepare(
                    'SELECT COUNT(*) FROM share_proofing_picks p JOIN images i ON i.id = p.image_id '
                    . 'WHERE p.share_id = ? AND p.client_key = ? AND p.picked = 1 AND i.deleted_at IS NULL'
                );
                $cntStmt->execute([$share['id'], $clientKey]);
                if ((int) $cntStmt->fetchColumn() >= $maxPicks) {
                    throw new HttpError(422, '已达到本次选片上限（最多可选 ' . $maxPicks . ' 张），请先取消其他已选图片');
                }
            }

            if (!$nextPicked && $nextRating === 0 && $nextComment === '') {
                if ($existing !== null) {
                    $this->app->db->prepare('DELETE FROM share_proofing_picks WHERE id = ?')->execute([$existing['id']]);
                }
            } elseif ($existing === null) {
                $this->app->db->prepare(
                    'INSERT INTO share_proofing_picks (id, share_id, image_id, client_key, client_label, picked, rating, comment, created_at, updated_at) '
                    . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([
                    $this->app->id(),
                    $share['id'],
                    $imageId,
                    $clientKey,
                    $nextLabel,
                    (int) $nextPicked,
                    $nextRating,
                    $nextComment,
                    $now,
                    $now,
                ]);
            } else {
                $this->app->db->prepare(
                    'UPDATE share_proofing_picks SET client_label = ?, picked = ?, rating = ?, comment = ?, updated_at = ? WHERE id = ?'
                )->execute([$nextLabel, (int) $nextPicked, $nextRating, $nextComment, $now, $existing['id']]);
            }

            if ($hasLabel && $nextLabel !== '') {
                $this->app->db->prepare(
                    'UPDATE share_proofing_picks SET client_label = ? WHERE share_id = ? AND client_key = ?'
                )->execute([$nextLabel, $share['id'], $clientKey]);
            }

            $cntAfterStmt = $this->app->db->prepare(
                'SELECT COUNT(*) FROM share_proofing_picks p JOIN images i ON i.id = p.image_id '
                . 'WHERE p.share_id = ? AND p.client_key = ? AND p.picked = 1 AND i.deleted_at IS NULL'
            );
            $cntAfterStmt->execute([$share['id'], $clientKey]);
            $pickedCount = (int) $cntAfterStmt->fetchColumn();

            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        if ($isNewCookie) {
            $this->writeProofClientCookie($clientKey);
        }

        Webhooks::dispatch($this->app, 'share.proofing_updated', [
            'share_id' => $share['id'],
            'target_type' => $share['target_type'],
            'target_id' => $share['target_id'],
            'image_id' => $imageId,
            'picked' => $nextPicked,
            'rating' => $nextRating,
            'has_comment' => $nextComment !== '',
            'client_label' => $nextLabel,
            'client_ref' => substr(hash('sha256', $clientKey), 0, 8),
            'picked_count' => $pickedCount,
            'max_picks' => $maxPicks,
            'updated_at' => $now,
        ]);

        return [
            'ok' => true,
            'image_id' => $imageId,
            'pick' => [
                'picked' => $nextPicked,
                'rating' => $nextRating,
                'comment' => $nextComment,
                'client_label' => $nextLabel,
            ],
            'picked_count' => $pickedCount,
            'max_picks' => $maxPicks,
        ];
    }

    public function proofingSummary(array $user, string $id, array $params): array
    {
        $this->app->requireFeature('client_proofing');
        $share = $this->findOwnedOrAdmin($user, $id);
        $pickedOnly = ($params['picked'] ?? '') === '1';
        $minRating = 0;
        if (isset($params['min_rating']) && $params['min_rating'] !== '') {
            if (!is_string($params['min_rating']) || !preg_match('/^[1-5]$/D', $params['min_rating'])) {
                throw new HttpError(422, '最低星级需为 1–5 的整数');
            }
            $minRating = (int) $params['min_rating'];
        }
        $clientFilter = '';
        if (isset($params['client_key']) && $params['client_key'] !== '') {
            if (!is_string($params['client_key']) || !preg_match('/^[a-f0-9]{24}$/D', $params['client_key'])) {
                throw new HttpError(422, '客户筛选标识无效');
            }
            $clientFilter = $params['client_key'];
        }

        $stmt = $this->app->db->prepare(
            'SELECT p.*, i.title, i.filename, i.width, i.height, i.size, i.mime, i.extension, i.album_id '
            . 'FROM share_proofing_picks p '
            . 'JOIN images i ON i.id = p.image_id '
            . 'WHERE p.share_id = ? AND i.deleted_at IS NULL AND i.user_id = ? '
            . 'ORDER BY p.updated_at DESC, p.id DESC'
        );
        $stmt->execute([$share['id'], $share['user_id']]);
        $allRows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $clients = [];
        $uniquePickedImages = [];
        $totalPicks = 0;
        $byImage = [];
        $base = $this->app->baseUrl();

        foreach ($allRows as $r) {
            $ck = (string) $r['client_key'];
            $isPicked = (bool) (int) $r['picked'];
            $rating = (int) $r['rating'];
            $comment = (string) $r['comment'];
            if (!isset($clients[$ck])) {
                $clients[$ck] = [
                    'client_key' => $ck,
                    'client_label' => '',
                    'picked_count' => 0,
                    'rated_count' => 0,
                    'commented_count' => 0,
                    'last_updated_at' => (string) $r['updated_at'],
                ];
            }
            if ($clients[$ck]['client_label'] === '' && $r['client_label'] !== '') {
                $clients[$ck]['client_label'] = (string) $r['client_label'];
            }
            if ($isPicked) {
                $clients[$ck]['picked_count']++;
                $totalPicks++;
                $uniquePickedImages[$r['image_id']] = true;
            }
            if ($rating > 0) {
                $clients[$ck]['rated_count']++;
            }
            if ($comment !== '') {
                $clients[$ck]['commented_count']++;
            }
            if ((string) $r['updated_at'] > $clients[$ck]['last_updated_at']) {
                $clients[$ck]['last_updated_at'] = (string) $r['updated_at'];
            }

            if ($clientFilter !== '' && $ck !== $clientFilter) {
                continue;
            }
            if ($pickedOnly && !$isPicked) {
                continue;
            }
            if ($minRating > 0 && $rating < $minRating) {
                continue;
            }

            $iid = (string) $r['image_id'];
            if (!isset($byImage[$iid])) {
                $byImage[$iid] = [
                    'image_id' => $iid,
                    'title' => (string) $r['title'],
                    'filename' => (string) $r['filename'],
                    'width' => (int) $r['width'],
                    'height' => (int) $r['height'],
                    'size' => (int) $r['size'],
                    'mime' => (string) $r['mime'],
                    'extension' => (string) $r['extension'],
                    'thumb_url' => $base . '/media/' . rawurlencode($iid) . '/thumb',
                    'medium_url' => $base . '/media/' . rawurlencode($iid) . '/medium',
                    'picks_count' => 0,
                    'rating_sum' => 0,
                    'rating_count' => 0,
                    'max_rating' => 0,
                    'latest_comment' => '',
                    'latest_updated_at' => (string) $r['updated_at'],
                    'entries' => [],
                ];
            }
            if ($isPicked) {
                $byImage[$iid]['picks_count']++;
            }
            if ($rating > 0) {
                $byImage[$iid]['rating_sum'] += $rating;
                $byImage[$iid]['rating_count']++;
                if ($rating > $byImage[$iid]['max_rating']) {
                    $byImage[$iid]['max_rating'] = $rating;
                }
            }
            if ($byImage[$iid]['latest_comment'] === '' && $comment !== '') {
                $byImage[$iid]['latest_comment'] = $comment;
            }
            $byImage[$iid]['entries'][] = [
                'client_key' => $ck,
                'client_label' => (string) $r['client_label'],
                'picked' => $isPicked,
                'rating' => $rating,
                'comment' => $comment,
                'updated_at' => (string) $r['updated_at'],
            ];
        }

        $items = [];
        $filenames = [];
        foreach ($byImage as $entry) {
            $entry['avg_rating'] = $entry['rating_count'] > 0
                ? round($entry['rating_sum'] / $entry['rating_count'], 2)
                : 0.0;
            unset($entry['rating_sum'], $entry['rating_count']);
            $items[] = $entry;
            $filenames[] = $entry['filename'] !== '' ? $entry['filename'] : $entry['title'];
        }
        usort($items, static function (array $a, array $b): int {
            if ($a['picks_count'] !== $b['picks_count']) {
                return $b['picks_count'] <=> $a['picks_count'];
            }
            if ($a['avg_rating'] !== $b['avg_rating']) {
                return $b['avg_rating'] <=> $a['avg_rating'];
            }
            return strcmp($b['latest_updated_at'], $a['latest_updated_at']);
        });

        return [
            'share' => [
                'id' => $share['id'],
                'token' => $share['token'],
                'target_type' => $share['target_type'],
                'target_id' => $share['target_id'],
                'label' => $share['label'],
                'allow_proofing' => (bool) (int) ($share['allow_proofing'] ?? 0),
                'proofing_max_picks' => (int) ($share['proofing_max_picks'] ?? 0),
            ],
            'summary' => [
                'total_picks' => $totalPicks,
                'unique_picked_images' => count($uniquePickedImages),
                'unique_clients' => count($clients),
            ],
            'clients' => array_values($clients),
            'items' => $items,
            'filenames' => $filenames,
        ];
    }

    public function saveProofingAlbum(array $user, string $id, array $input): array
    {
        $this->app->requireFeature('client_proofing');
        $allowed = ['title', 'mode', 'picked_only', 'min_rating', 'client_key'];
        if (array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '保存选片参数无效');
        }
        $share = $this->findOwnedOrAdmin($user, $id);
        $pickedRows = $this->selectProofingImageRows($share, $input);
        if ($pickedRows === []) {
            throw new HttpError(422, '当前筛选条件下没有可归档的已选图片');
        }

        $canSmartAlbum = ($this->app->features['smart_albums'] ?? false)
            && ($this->app->features['tags'] ?? false)
            && ($this->app->features['search'] ?? false);
        $mode = $input['mode'] ?? ($canSmartAlbum ? 'smart_album' : 'move');
        if (!is_string($mode) || !in_array($mode, ['smart_album', 'move'], true)) {
            throw new HttpError(422, '归档模式必须为 smart_album 或 move');
        }
        if ($mode === 'smart_album' && !$canSmartAlbum) {
            throw new HttpError(403, '智能相册或标签功能未开启，请选择 move 模式');
        }
        if ($mode === 'move') {
            $this->app->requireFeature('albums');
        }

        $rawTitle = $input['title'] ?? '';
        if (!is_string($rawTitle) || !mb_check_encoding($rawTitle, 'UTF-8') || preg_match('/\p{Cc}/u', $rawTitle)) {
            throw new HttpError(422, '选片相册名称格式无效');
        }
        $title = trim($rawTitle);
        if ($title === '') {
            $baseLabel = (string) ($share['label'] ?: '选片');
            $title = mb_substr($baseLabel, 0, 120, 'UTF-8') . ' · 精选 ' . gmdate('Y-m-d');
        } elseif (mb_strlen($title, 'UTF-8') > 200) {
            throw new HttpError(422, '选片相册名称最多 200 个字符');
        }

        $imageIds = array_column($pickedRows, 'id');
        $ownerId = (string) $share['user_id'];
        $now = $this->app->now();

        if ($mode === 'smart_album') {
            $tagName = 'proof-' . substr($share['id'], 0, 8) . '-' . substr(bin2hex(random_bytes(2)), 0, 4);
            $tagKey = mb_strtolower($tagName, 'UTF-8');
            $smartId = $this->app->id();
            $queryText = 'tag:' . $tagName;

            $this->app->db->beginTransaction();
            try {
                $tagId = $this->app->id();
                $this->app->db->prepare('INSERT OR IGNORE INTO tags (id, name, name_key, description, created_at) VALUES (?, ?, ?, ?, ?)')
                    ->execute([$tagId, $tagName, $tagKey, 'Client proofing selection', $now]);
                $tStmt = $this->app->db->prepare('SELECT id FROM tags WHERE name_key = ?');
                $tStmt->execute([$tagKey]);
                $resolvedTagId = (string) $tStmt->fetchColumn();

                $linkStmt = $this->app->db->prepare('INSERT OR IGNORE INTO image_tags (image_id, tag_id) VALUES (?, ?)');
                foreach ($imageIds as $imgId) {
                    $linkStmt->execute([$imgId, $resolvedTagId]);
                }

                $this->app->db->prepare(
                    'INSERT INTO smart_albums (id, user_id, title, description, query_text, sort, visibility, created_at, updated_at) '
                    . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([
                    $smartId,
                    $ownerId,
                    $title,
                    '由分享链接选片结果自动归档（不改变原相册归属）',
                    $queryText,
                    'newest',
                    'private',
                    $now,
                    $now,
                ]);
                SearchIndex::syncMany($this->app->db, $imageIds);
                AuditLog::record($this->app, 'share.proofing_save_album', 'smart_album', $smartId, [
                    'share_id' => $share['id'],
                    'mode' => 'smart_album',
                    'tag_name' => $tagName,
                    'count' => count($imageIds),
                ], $user);
                $this->app->db->commit();
            } catch (\Throwable $error) {
                if ($this->app->db->inTransaction()) {
                    $this->app->db->rollBack();
                }
                throw $error;
            }

            return [
                'ok' => true,
                'mode' => 'smart_album',
                'smart_album' => [
                    'id' => $smartId,
                    'title' => $title,
                    'url' => '/smart-album/' . rawurlencode($smartId),
                    'query_text' => $queryText,
                    'tag_name' => $tagName,
                    'image_count' => count($imageIds),
                ],
                'image_ids' => $imageIds,
            ];
        }

        // mode === 'move': create child sub-album (if target is album) and move picked images safely.
        $parentId = null;
        $targetVis = 'private';
        if ($share['target_type'] === 'album') {
            $pStmt = $this->app->db->prepare('SELECT * FROM albums WHERE id = ? AND user_id = ?');
            $pStmt->execute([$share['target_id'], $ownerId]);
            $parentAlbum = $pStmt->fetch(PDO::FETCH_ASSOC);
            if ($parentAlbum) {
                $parentId = (string) $parentAlbum['id'];
                $targetVis = (string) $parentAlbum['visibility'];
            }
        }
        $albumId = $this->app->id();
        $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
        $this->app->db->beginTransaction();
        try {
            $this->app->db->prepare(
                'INSERT INTO albums (id, user_id, title, description, visibility, default_sort, created_at, updated_at, parent_id, password_hash) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)'
            )->execute([$albumId, $ownerId, $title, '由分享链接选片结果创建的子相册', $targetVis, 'recent', $now, $now, $parentId]);

            $move = $this->app->db->prepare('UPDATE images SET album_id = ?, visibility = ?, updated_at = ? WHERE id = ? AND user_id = ?');
            foreach ($pickedRows as $img) {
                $vis = (string) ($img['visibility'] ?? 'private');
                if ($img['album_id'] !== null && $img['album_id'] !== '') {
                    $aStmt = $this->app->db->prepare('SELECT * FROM albums WHERE id = ?');
                    $aStmt->execute([$img['album_id']]);
                    $oldAlb = $aStmt->fetch(PDO::FETCH_ASSOC);
                    if ($oldAlb) {
                        $inherited = (new AlbumAccess($this->app))->inheritedRestriction($oldAlb);
                        if (($rank[$inherited] ?? 2) > ($rank[$vis] ?? 0)) {
                            $vis = $inherited;
                        }
                    }
                }
                $move->execute([$albumId, $vis, $now, $img['id'], $ownerId]);
            }
            AuditLog::record($this->app, 'share.proofing_save_album', 'album', $albumId, [
                'share_id' => $share['id'],
                'mode' => 'move',
                'parent_id' => $parentId,
                'count' => count($imageIds),
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return [
            'ok' => true,
            'mode' => 'move',
            'album' => [
                'id' => $albumId,
                'title' => $title,
                'url' => '/album/' . rawurlencode($albumId),
                'parent_id' => $parentId,
                'image_count' => count($imageIds),
            ],
            'image_ids' => $imageIds,
        ];
    }

    public function resolveProofingZipTarget(array $user, string $id, array $input): array
    {
        $this->app->requireFeature('client_proofing');
        $share = $this->findOwnedOrAdmin($user, $id);
        $rows = $this->selectProofingImageRows($share, $input);
        if ($rows === []) {
            throw new HttpError(422, '当前筛选条件下没有可导出的已选图片');
        }
        $maxFiles = max(1, (int) ($this->app->config['zip_export_max_files'] ?? 100));
        $maxBytes = max(1, (int) ($this->app->config['zip_export_max_bytes'] ?? (512 * 1024 * 1024)));
        if (count($rows) > $maxFiles) {
            throw new HttpError(422, '单次最多打包导出 ' . $maxFiles . ' 个文件');
        }
        $totalBytes = 0;
        foreach ($rows as $r) {
            $totalBytes += max(0, (int) ($r['size'] ?? 0));
            if ($totalBytes > $maxBytes) {
                throw new HttpError(413, '导出文件总大小超过限制');
            }
        }
        $baseName = ((string) ($share['label'] ?: 'proofing-' . substr($share['id'], 0, 8))) . '-picks.zip';
        return [
            'share' => $share,
            'rows' => $rows,
            'download_name' => $baseName,
        ];
    }

    public function recordDailyStat(string $shareId, string $metric): void
    {
        try {
            $day = gmdate('Y-m-d');
            $sql = $metric === 'views'
                ? 'INSERT INTO share_daily_stats (share_id, day_utc, views, downloads) VALUES (?, ?, 1, 0) '
                    . 'ON CONFLICT(share_id, day_utc) DO UPDATE SET views = views + 1'
                : 'INSERT INTO share_daily_stats (share_id, day_utc, views, downloads) VALUES (?, ?, 0, 1) '
                    . 'ON CONFLICT(share_id, day_utc) DO UPDATE SET downloads = downloads + 1';
            $this->app->db->prepare($sql)->execute([$shareId, $day]);
        } catch (\Throwable $error) {
            error_log('Gallery: share daily stat update failed: ' . $error->getMessage());
        }
    }

    public function insights(array $user, string $id, int $days = 30): array
    {
        $share = $this->findOwnedOrAdmin($user, $id);
        $days = max(7, min(90, $days));
        $series = $this->batchDailyStats([(string) $share['id']], $days)[$share['id']] ?? [];
        $totalViews = 0;
        $totalDownloads = 0;
        foreach ($series as $point) {
            $totalViews += $point['views'];
            $totalDownloads += $point['downloads'];
        }
        return [
            'share_id' => $share['id'],
            'days' => $days,
            'series' => $series,
            'total_views_period' => $totalViews,
            'total_downloads_period' => $totalDownloads,
        ];
    }

    private function findOwnedOrAdmin(array $user, string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该分享链接');
        }
        if (Roles::current($this->app) === 'admin') {
            $stmt = $this->app->db->prepare('SELECT * FROM share_links WHERE id = ?');
            $stmt->execute([$id]);
        } else {
            $stmt = $this->app->db->prepare('SELECT * FROM share_links WHERE id = ? AND user_id = ?');
            $stmt->execute([$id, $user['id']]);
        }
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            throw new HttpError(404, '未找到该分享链接');
        }
        return $row;
    }

    private function selectProofingImageRows(array $share, array $input): array
    {
        $pickedOnly = array_key_exists('picked_only', $input)
            ? MediaDetails::boolean($input['picked_only'], '仅已选')
            : true;
        $minRating = 0;
        if (array_key_exists('min_rating', $input) && $input['min_rating'] !== null && $input['min_rating'] !== 0) {
            if (!is_int($input['min_rating']) || $input['min_rating'] < 0 || $input['min_rating'] > 5) {
                throw new HttpError(422, '最低星级需为 0–5 的整数');
            }
            $minRating = $input['min_rating'];
        }
        $where = ['p.share_id = ?', 'i.deleted_at IS NULL', 'i.user_id = ?'];
        $params = [$share['id'], $share['user_id']];
        if ($pickedOnly) {
            $where[] = 'p.picked = 1';
        }
        if ($minRating > 0) {
            $where[] = 'p.rating >= ?';
            $params[] = $minRating;
        }
        if (isset($input['client_key']) && $input['client_key'] !== '' && $input['client_key'] !== null) {
            if (!is_string($input['client_key']) || !preg_match('/^[a-f0-9]{24}$/D', $input['client_key'])) {
                throw new HttpError(422, '客户筛选标识无效');
            }
            $where[] = 'p.client_key = ?';
            $params[] = $input['client_key'];
        }
        if ($share['target_type'] === 'image') {
            $where[] = 'i.id = ?';
            $params[] = $share['target_id'];
        } else {
            $where[] = 'i.album_id = ?';
            $params[] = $share['target_id'];
        }
        $stmt = $this->app->db->prepare(
            'SELECT DISTINCT i.* FROM share_proofing_picks p JOIN images i ON i.id = p.image_id WHERE '
            . implode(' AND ', $where) . ' ORDER BY i.created_at DESC, i.id DESC LIMIT 500'
        );
        $stmt->execute($params);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        return $rows;
    }

    private function validateProofingMaxPicks(mixed $value): int
    {
        if (!is_int($value) || $value < 0 || $value > self::MAX_PROOF_PICKS) {
            throw new HttpError(422, '选片上限需为 0–500 的整数（0 表示不限）');
        }
        return $value;
    }

    private function readProofClientKey(): ?string
    {
        $raw = $_COOKIE[self::PROOF_COOKIE] ?? null;
        if (!is_string($raw) || !preg_match('/^([a-f0-9]{24})\.([a-f0-9]{64})$/D', $raw, $m)) {
            return null;
        }
        $secretKey = (string) ($this->app->config['secret_key'] ?? '');
        if (strlen($secretKey) !== 32) {
            return null;
        }
        $expected = hash_hmac('sha256', 'proof-client-v1:' . $m[1], $secretKey);
        return hash_equals($expected, $m[2]) ? $m[1] : null;
    }

    private function writeProofClientCookie(string $clientKey): void
    {
        $secretKey = (string) ($this->app->config['secret_key'] ?? '');
        if (strlen($secretKey) !== 32) {
            throw new \RuntimeException('Proofing client signing requires the preserved application key.');
        }
        $sig = hash_hmac('sha256', 'proof-client-v1:' . $clientKey, $secretKey);
        $value = $clientKey . '.' . $sig;
        setcookie(self::PROOF_COOKIE, $value, [
            'expires' => time() + 90 * 86400,
            'path' => '/',
            'secure' => str_starts_with($this->app->baseUrl(), 'https://'),
            'httponly' => true,
            'samesite' => 'Lax',
        ]);
    }

    /** @return array<string, array{picked_rows:int,picked_images:int,clients:int}> */
    private function batchProofingStats(array $shareIds): array
    {
        if ($shareIds === []) {
            return [];
        }
        $out = [];
        try {
            $marks = implode(',', array_fill(0, count($shareIds), '?'));
            $stmt = $this->app->db->prepare(
                "SELECT p.share_id, "
                . "SUM(CASE WHEN p.picked = 1 THEN 1 ELSE 0 END) AS picked_rows, "
                . "COUNT(DISTINCT CASE WHEN p.picked = 1 THEN p.image_id END) AS picked_images, "
                . "COUNT(DISTINCT p.client_key) AS clients "
                . "FROM share_proofing_picks p JOIN images i ON i.id = p.image_id "
                . "WHERE p.share_id IN ($marks) AND i.deleted_at IS NULL GROUP BY p.share_id"
            );
            $stmt->execute(array_values($shareIds));
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
                $out[$r['share_id']] = [
                    'picked_rows' => (int) $r['picked_rows'],
                    'picked_images' => (int) $r['picked_images'],
                    'clients' => (int) $r['clients'],
                ];
            }
        } catch (\Throwable) {
            return [];
        }
        return $out;
    }

    /** @return array<string, array<int, array{day:string,views:int,downloads:int}>> */
    private function batchDailyStats(array $shareIds, int $days): array
    {
        if ($shareIds === []) {
            return [];
        }
        $days = max(7, min(90, $days));
        $dayKeys = [];
        $today = new \DateTimeImmutable('today', new \DateTimeZone('UTC'));
        for ($i = $days - 1; $i >= 0; $i--) {
            $dayKeys[] = $today->modify("-{$i} days")->format('Y-m-d');
        }
        $startDay = $dayKeys[0];
        $byShare = [];
        try {
            $marks = implode(',', array_fill(0, count($shareIds), '?'));
            $stmt = $this->app->db->prepare(
                "SELECT share_id, day_utc, views, downloads FROM share_daily_stats WHERE share_id IN ($marks) AND day_utc >= ?"
            );
            $stmt->execute([...array_values($shareIds), $startDay]);
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $r) {
                $byShare[$r['share_id']][$r['day_utc']] = [
                    'views' => (int) $r['views'],
                    'downloads' => (int) $r['downloads'],
                ];
            }
        } catch (\Throwable) {
            $byShare = [];
        }
        $out = [];
        foreach ($shareIds as $sid) {
            $series = [];
            foreach ($dayKeys as $day) {
                $pt = $byShare[$sid][$day] ?? ['views' => 0, 'downloads' => 0];
                $series[] = [
                    'day' => $day,
                    'views' => $pt['views'],
                    'downloads' => $pt['downloads'],
                ];
            }
            $out[$sid] = $series;
        }
        return $out;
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
