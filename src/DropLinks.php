<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Write-only collaborative upload portals (/drop/:token) bound to a single owner album. */
final class DropLinks
{
    private const MAX_DROPS_PER_USER = 200;
    private const DEFAULT_MAX_FILES = 100;
    private const MAX_FILES_LIMIT = 1000;
    private const DEFAULT_MAX_BYTES = 536870912; // 512 MiB
    private const MIN_BYTES_LIMIT = 1048576;     // 1 MiB
    private const MAX_BYTES_LIMIT = 5368709120;  // 5 GiB
    private const TOKEN_AAD = 'gallery-drop-token-v1';

    public function __construct(private readonly App $app)
    {
    }

    public function listForOwner(string $userId, ?string $albumId = null): array
    {
        if ($albumId !== null && $albumId !== '' && !preg_match('/^[a-f0-9]{20}$/D', $albumId)) {
            throw new HttpError(422, '相册标识无效');
        }
        $where = ['d.user_id = ?'];
        $params = [$userId];
        if ($albumId !== null && $albumId !== '') {
            $where[] = 'd.album_id = ?';
            $params[] = $albumId;
        }
        $stmt = $this->app->db->prepare(
            'SELECT d.*, a.title AS album_title, a.visibility AS album_visibility '
            . 'FROM drop_links d LEFT JOIN albums a ON a.id = d.album_id '
            . 'WHERE ' . implode(' AND ', $where) . ' ORDER BY d.created_at DESC, d.id DESC LIMIT 200'
        );
        $stmt->execute($params);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        return array_map(fn (array $row): array => $this->ownerView($row), $rows);
    }

    public function create(array $user, array $input): array
    {
        $allowed = ['album_id', 'title', 'description', 'password', 'expires_at', 'expires_in', 'max_files', 'max_bytes_total', 'require_moderation'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '收集链接参数无效');
        }
        $albumId = $input['album_id'] ?? null;
        if (!is_string($albumId) || !preg_match('/^[a-f0-9]{20}$/D', $albumId)) {
            throw new HttpError(422, '目标相册标识无效');
        }
        $albStmt = $this->app->db->prepare('SELECT id, user_id, title, visibility FROM albums WHERE id = ?');
        $albStmt->execute([$albumId]);
        $album = $albStmt->fetch(PDO::FETCH_ASSOC);
        $albStmt->closeCursor();
        if (!$album || $album['user_id'] !== $user['id']) {
            throw new HttpError(404, '未找到可绑定的相册');
        }

        $title = $this->validateTitle($input['title'] ?? null);
        $description = $this->validateDescription($input['description'] ?? '');
        $passwordHash = null;
        if (array_key_exists('password', $input) && $input['password'] !== null && $input['password'] !== '') {
            $passwordHash = $this->hashPassword($input['password']);
        }
        $expiresAt = ShareLinks::parseExpiry($input);
        $maxFiles = array_key_exists('max_files', $input)
            ? $this->validateMaxFiles($input['max_files'])
            : self::DEFAULT_MAX_FILES;
        $maxBytesTotal = array_key_exists('max_bytes_total', $input)
            ? $this->validateMaxBytes($input['max_bytes_total'])
            : self::DEFAULT_MAX_BYTES;
        $requireModeration = array_key_exists('require_moderation', $input)
            ? MediaDetails::boolean($input['require_moderation'], '需要审核')
            : true;

        $id = $this->app->id();
        $token = $this->generateToken();
        $tokenHash = hash('sha256', $token);
        $tokenCipher = Secrets::encryptWithApp($this->app, $token, self::TOKEN_AAD);
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $cntStmt = $this->app->db->prepare('SELECT COUNT(*) FROM drop_links WHERE user_id = ?');
            $cntStmt->execute([$user['id']]);
            if ((int) $cntStmt->fetchColumn() >= self::MAX_DROPS_PER_USER) {
                throw new HttpError(409, '每个账号最多创建 200 条收集链接，请先清理旧链接');
            }
            $this->app->db->prepare(
                'INSERT INTO drop_links (id, token_hash, token_ciphertext, album_id, user_id, title, description, password_hash, expires_at, max_files, max_bytes_total, uploaded_files, uploaded_bytes, require_moderation, revoked_at, created_at, updated_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, ?, ?)'
            )->execute([
                $id,
                $tokenHash,
                $tokenCipher,
                $albumId,
                $user['id'],
                $title,
                $description,
                $passwordHash,
                $expiresAt,
                $maxFiles,
                $maxBytesTotal,
                (int) $requireModeration,
                $now,
                $now,
            ]);
            AuditLog::record($this->app, 'drop.create', 'album', $albumId, [
                'drop_id' => $id,
                'title' => $title,
                'has_password' => $passwordHash !== null,
                'expires_at' => $expiresAt,
                'max_files' => $maxFiles,
                'max_bytes_total' => $maxBytesTotal,
                'require_moderation' => $requireModeration,
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        return $this->ownerView($this->findOwnedWithAlbum($user['id'], $id));
    }

    public function update(array $user, string $id, array $input): array
    {
        $allowed = ['title', 'description', 'password', 'clear_password', 'expires_at', 'expires_in', 'max_files', 'max_bytes_total', 'require_moderation', 'revoked'];
        if ($input === [] || array_diff(array_keys($input), $allowed) !== []) {
            throw new HttpError(422, '收集链接更新字段无效');
        }
        $row = $this->findOwnedWithAlbum($user['id'], $id);
        $sets = [];
        $params = [];

        if (array_key_exists('title', $input)) {
            $sets[] = 'title = ?';
            $params[] = $this->validateTitle($input['title']);
        }
        if (array_key_exists('description', $input)) {
            $sets[] = 'description = ?';
            $params[] = $this->validateDescription($input['description']);
        }
        if (array_key_exists('max_files', $input)) {
            $sets[] = 'max_files = ?';
            $params[] = $this->validateMaxFiles($input['max_files']);
        }
        if (array_key_exists('max_bytes_total', $input)) {
            $sets[] = 'max_bytes_total = ?';
            $params[] = $this->validateMaxBytes($input['max_bytes_total']);
        }
        if (array_key_exists('require_moderation', $input)) {
            $sets[] = 'require_moderation = ?';
            $params[] = (int) MediaDetails::boolean($input['require_moderation'], '需要审核');
        }
        if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) {
            $sets[] = 'expires_at = ?';
            $params[] = ShareLinks::parseExpiry($input);
        }

        $clearPassword = ($input['clear_password'] ?? false) === true;
        if ($clearPassword || (array_key_exists('password', $input) && $input['password'] === null)) {
            $sets[] = 'password_hash = NULL';
        } elseif (array_key_exists('password', $input) && $input['password'] !== '') {
            $sets[] = 'password_hash = ?';
            $params[] = $this->hashPassword($input['password']);
        }

        $auditAction = 'drop.update';
        $now = $this->app->now();
        if (array_key_exists('revoked', $input)) {
            $revoked = MediaDetails::boolean($input['revoked'], '吊销状态');
            if ($revoked) {
                $sets[] = 'revoked_at = ?';
                $params[] = $row['revoked_at'] ?? $now;
                if ($row['revoked_at'] === null) {
                    $auditAction = 'drop.revoke';
                }
            } else {
                $sets[] = 'revoked_at = NULL';
                if ($row['revoked_at'] !== null) {
                    $auditAction = 'drop.restore';
                }
            }
        }

        if ($sets === []) {
            throw new HttpError(422, '请提供要更新的收集链接字段');
        }
        $sets[] = 'updated_at = ?';
        $params[] = $now;
        $params[] = $id;
        $params[] = $user['id'];

        $this->app->db->beginTransaction();
        try {
            $this->app->db->prepare('UPDATE drop_links SET ' . implode(', ', $sets) . ' WHERE id = ? AND user_id = ?')
                ->execute($params);
            AuditLog::record($this->app, $auditAction, 'album', (string) $row['album_id'], [
                'drop_id' => $id,
                'fields' => array_keys($input),
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        return $this->ownerView($this->findOwnedWithAlbum($user['id'], $id));
    }

    public function revokeOrDelete(array $user, string $id, bool $permanent = false): array
    {
        $row = $this->findOwnedWithAlbum($user['id'], $id);
        $now = $this->app->now();
        $this->app->db->beginTransaction();
        try {
            if ($permanent) {
                $this->app->db->prepare('DELETE FROM drop_links WHERE id = ? AND user_id = ?')->execute([$id, $user['id']]);
            } else {
                $this->app->db->prepare('UPDATE drop_links SET revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE id = ? AND user_id = ?')
                    ->execute([$now, $now, $id, $user['id']]);
            }
            AuditLog::record($this->app, 'drop.revoke', 'album', (string) $row['album_id'], [
                'drop_id' => $id,
                'title' => (string) $row['title'],
                'permanent' => $permanent,
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        return ['ok' => true, 'revoked' => true, 'deleted' => $permanent];
    }

    /** Strictly write-only metadata: NEVER exposes album_id, image counts, covers, or existing media. */
    public function visitorInfo(string $token): array
    {
        $resolved = $this->resolveActive($token);
        $drop = $resolved['drop'];
        $owner = $resolved['owner'];
        $requiresPassword = !empty($drop['password_hash']);
        $unlocked = $this->isUnlocked($drop);
        $remainingFiles = max(0, (int) $drop['max_files'] - (int) $drop['uploaded_files']);
        $remainingBytes = max(0, (int) $drop['max_bytes_total'] - (int) $drop['uploaded_bytes']);
        $ownerDisplay = trim((string) ($owner['display_name'] ?? '')) !== ''
            ? (string) $owner['display_name']
            : (string) ($owner['username'] ?? '');
        $allowedMimes = array_values(array_intersect(
            UploadService::supportedMimes(),
            $this->app->config['allowed_upload_mimes'] ?? UploadService::supportedMimes()
        ));
        if (($this->app->features['video_uploads'] ?? false) && VideoService::available()) {
            foreach (['video/mp4', 'video/quicktime', 'video/webm'] as $videoMime) {
                if (in_array($videoMime, $this->app->config['allowed_upload_mimes'] ?? [], true)) {
                    $allowedMimes[] = $videoMime;
                }
            }
        }

        return [
            'title' => (string) $drop['title'],
            'description' => (string) $drop['description'],
            'requires_password' => $requiresPassword,
            'unlocked' => $unlocked,
            'remaining_files' => $remainingFiles,
            'remaining_bytes' => $remainingBytes,
            'max_files' => (int) $drop['max_files'],
            'max_bytes_total' => (int) $drop['max_bytes_total'],
            'max_file_bytes' => (int) ($this->app->config['max_upload_bytes'] ?? 10 * 1024 * 1024),
            'accept_types' => $allowedMimes,
            'require_moderation' => (bool) (int) $drop['require_moderation'],
            'expires_at' => $drop['expires_at'],
            'owner_display_name' => $ownerDisplay,
        ];
    }

    public function unlock(string $token, mixed $password): array
    {
        $resolved = $this->resolveActive($token);
        $drop = $resolved['drop'];
        if (!is_string($password) || strlen($password) > 1024) {
            throw new HttpError(422, '请正确填写收集链接访问密码');
        }
        $identity = $drop['id'] . "\0" . $this->app->clientAddress();
        AuthSession::rateLimit($this->app, 'drop-unlock', $identity, 10, 900);

        if (!empty($drop['password_hash']) && !password_verify($password, (string) $drop['password_hash'])) {
            throw new HttpError(403, '收集链接访问密码错误');
        }
        $_SESSION['drop_unlocks'] ??= [];
        $_SESSION['drop_unlocks'][$drop['id']] = $this->unlockProof($drop);
        if (count($_SESSION['drop_unlocks']) > 100) {
            array_shift($_SESSION['drop_unlocks']);
        }
        $bucket = 'drop-unlock:' . hash('sha256', $identity);
        $this->app->db->prepare('DELETE FROM rate_limits WHERE bucket = ?')->execute([$bucket]);

        return ['ok' => true, 'unlocked' => true];
    }

    public function upload(string $token, array $files, array $input): array
    {
        $this->app->requireFeature('uploads');
        $this->app->requireFeature('albums');
        $resolved = $this->resolveActive($token);
        $drop = $resolved['drop'];
        $album = $resolved['album'];
        $owner = $resolved['owner'];

        if (!$this->isUnlocked($drop)) {
            throw new HttpError(403, '请先输入密码解锁此收集链接');
        }

        $identity = $drop['id'] . "\0" . $this->app->clientAddress();
        AuthSession::rateLimit($this->app, 'drop-upload', $identity, 30, 60);

        if ($files === [] || count($files) > (int) $this->app->config['max_batch']) {
            throw new HttpError(422, '本次上传的文件数量超出限制');
        }

        $incomingCount = count($files);
        $remainingFiles = max(0, (int) $drop['max_files'] - (int) $drop['uploaded_files']);
        if ($incomingCount > $remainingFiles) {
            throw new HttpError(429, '该收集链接已达到最大接收文件数量上限');
        }

        $incomingBytes = 0;
        foreach ($files as $file) {
            if (is_int($file['size'] ?? null) && $file['size'] > 0) {
                $incomingBytes += $file['size'];
            }
        }
        $remainingBytes = max(0, (int) $drop['max_bytes_total'] - (int) $drop['uploaded_bytes']);
        if ($incomingBytes > $remainingBytes) {
            throw new HttpError(413, '上传文件总大小超过该收集链接剩余容量');
        }

        StorageQuota::assertAvailable($this->app, (string) $owner['id'], $incomingBytes);

        $submitterName = '';
        if (isset($input['submitter_name']) && $input['submitter_name'] !== '') {
            if (!is_string($input['submitter_name']) || !mb_check_encoding($input['submitter_name'], 'UTF-8')
                || preg_match('/[\x00-\x1F\x7F]/', $input['submitter_name'])) {
                throw new HttpError(422, '提交者称呼格式无效');
            }
            $submitterName = trim($input['submitter_name']);
            if (mb_strlen($submitterName, 'UTF-8') > 60) {
                throw new HttpError(422, '提交者称呼最多 60 个字符');
            }
        }
        $note = '';
        if (isset($input['note']) && $input['note'] !== '') {
            if (!is_string($input['note']) || !mb_check_encoding($input['note'], 'UTF-8')
                || preg_match('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', $input['note'])) {
                throw new HttpError(422, '留言备注格式无效');
            }
            $note = trim($input['note']);
            if (mb_strlen($note, 'UTF-8') > 300) {
                throw new HttpError(422, '留言备注最多 300 个字符');
            }
        }
        $descriptionParts = [];
        if ($submitterName !== '') {
            $descriptionParts[] = '投稿人：' . $submitterName;
        }
        if ($note !== '') {
            $descriptionParts[] = $note;
        }
        $cleanInput = [
            'description' => implode("\n", $descriptionParts),
        ];
        if (isset($input['title']) && is_string($input['title']) && trim($input['title']) !== '') {
            $cleanInput['title'] = $input['title'];
        }

        $dropContext = [
            'drop_id' => (string) $drop['id'],
            'owner_id' => (string) $owner['id'],
            'owner_username' => (string) $owner['username'],
            'album_id' => (string) $album['id'],
            'visibility' => (string) $album['visibility'],
            'require_moderation' => (bool) (int) $drop['require_moderation'],
        ];

        $dropId = (string) $drop['id'];
        $now = $this->app->now();
        $result = (new UploadService($this->app))->uploadForDrop(
            $files,
            $cleanInput,
            $dropContext,
            function (array $storedItems) use ($dropId, $album, $submitterName, $now): void {
                $count = count($storedItems);
                $bytes = 0;
                foreach ($storedItems as $item) {
                    $bytes += max(0, (int) ($item['size'] ?? 0));
                }
                $upd = $this->app->db->prepare(
                    'UPDATE drop_links '
                    . 'SET uploaded_files = uploaded_files + ?, uploaded_bytes = uploaded_bytes + ?, updated_at = ? '
                    . 'WHERE id = ? AND revoked_at IS NULL '
                    . 'AND uploaded_files + ? <= max_files '
                    . 'AND uploaded_bytes + ? <= max_bytes_total'
                );
                $upd->execute([$count, $bytes, $now, $dropId, $count, $bytes]);
                if ($upd->rowCount() !== 1) {
                    $chk = $this->app->db->prepare('SELECT revoked_at, uploaded_files, max_files, uploaded_bytes, max_bytes_total FROM drop_links WHERE id = ?');
                    $chk->execute([$dropId]);
                    $cur = $chk->fetch(PDO::FETCH_ASSOC);
                    if (!$cur || $cur['revoked_at'] !== null) {
                        throw new HttpError(410, '该收集链接已被吊销');
                    }
                    if ((int) $cur['uploaded_files'] + $count > (int) $cur['max_files']) {
                        throw new HttpError(429, '该收集链接已达到最大接收文件数量上限');
                    }
                    throw new HttpError(413, '上传文件总大小超过该收集链接剩余容量');
                }
                AuditLog::record($this->app, 'drop.upload', 'album', (string) $album['id'], [
                    'drop_id' => $dropId,
                    'count' => $count,
                    'bytes' => $bytes,
                    'submitter_label' => $submitterName,
                    'moderation_status' => $storedItems[0]['moderation_status'] ?? 'pending',
                ], ['label' => $submitterName !== '' ? ('drop:' . $submitterName) : 'drop-guest']);
            }
        );

        $freshStmt = $this->app->db->prepare('SELECT max_files, uploaded_files, max_bytes_total, uploaded_bytes FROM drop_links WHERE id = ?');
        $freshStmt->execute([$dropId]);
        $fresh = $freshStmt->fetch(PDO::FETCH_ASSOC) ?: $drop;
        $uploads = array_map(static fn (array $item): array => [
            'title' => (string) $item['title'],
            'size' => (int) $item['size'],
            'status' => (string) ($item['moderation_status'] ?? 'pending'),
        ], $result['items']);

        return [
            'ok' => true,
            'upload' => $uploads[0],
            'uploads' => $uploads,
            'remaining_files' => max(0, (int) $fresh['max_files'] - (int) $fresh['uploaded_files']),
            'remaining_bytes' => max(0, (int) $fresh['max_bytes_total'] - (int) $fresh['uploaded_bytes']),
        ];
    }

    private function resolveActive(string $token): array
    {
        if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/D', $token)) {
            throw new HttpError(404, '未找到该收集链接');
        }
        $stmt = $this->app->db->prepare('SELECT * FROM drop_links WHERE token_hash = ?');
        $stmt->execute([hash('sha256', $token)]);
        $drop = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$drop) {
            throw new HttpError(404, '未找到该收集链接');
        }
        if ($drop['revoked_at'] !== null) {
            throw new HttpError(410, '该收集链接已被吊销');
        }
        if ($drop['expires_at'] !== null && !ShareLinks::isFutureTime((string) $drop['expires_at'])) {
            throw new HttpError(410, '该收集链接已过期');
        }
        $ownerStmt = $this->app->db->prepare('SELECT id, username, display_name, status, content_blocked FROM users WHERE id = ?');
        $ownerStmt->execute([$drop['user_id']]);
        $owner = $ownerStmt->fetch(PDO::FETCH_ASSOC);
        $ownerStmt->closeCursor();
        if (!$owner || $owner['status'] !== 'active' || (bool) $owner['content_blocked']) {
            throw new HttpError(404, '该收集链接暂不可访问');
        }
        $albStmt = $this->app->db->prepare('SELECT id, user_id, title, visibility FROM albums WHERE id = ?');
        $albStmt->execute([$drop['album_id']]);
        $album = $albStmt->fetch(PDO::FETCH_ASSOC);
        $albStmt->closeCursor();
        if (!$album || $album['user_id'] !== $drop['user_id']) {
            throw new HttpError(404, '目标相册不存在或已被删除');
        }
        return ['drop' => $drop, 'owner' => $owner, 'album' => $album];
    }

    private function findOwnedWithAlbum(string $userId, string $id): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $id)) {
            throw new HttpError(404, '未找到该收集链接');
        }
        $stmt = $this->app->db->prepare(
            'SELECT d.*, a.title AS album_title, a.visibility AS album_visibility '
            . 'FROM drop_links d LEFT JOIN albums a ON a.id = d.album_id '
            . 'WHERE d.id = ? AND d.user_id = ?'
        );
        $stmt->execute([$id, $userId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();
        if (!$row) {
            throw new HttpError(404, '未找到该收集链接');
        }
        return $row;
    }

    private function ownerView(array $row): array
    {
        $token = '';
        try {
            $token = Secrets::decryptWithApp($this->app, (string) $row['token_ciphertext'], self::TOKEN_AAD);
        } catch (\Throwable) {
            $token = '';
        }
        $expired = $row['expires_at'] !== null && !ShareLinks::isFutureTime((string) $row['expires_at']);
        $revoked = $row['revoked_at'] !== null;
        $albumDeleted = $row['album_title'] === null;
        $url = $token !== '' ? ($this->app->baseUrl() . '/drop/' . rawurlencode($token)) : '';
        return [
            'id' => (string) $row['id'],
            'token' => $token,
            'url' => $url,
            'album_id' => (string) $row['album_id'],
            'album_title' => $albumDeleted ? '已删除相册' : (string) $row['album_title'],
            'album_deleted' => $albumDeleted,
            'title' => (string) $row['title'],
            'description' => (string) $row['description'],
            'has_password' => !empty($row['password_hash']),
            'expires_at' => $row['expires_at'],
            'expired' => $expired,
            'revoked_at' => $row['revoked_at'],
            'revoked' => $revoked,
            'active' => !$revoked && !$expired && !$albumDeleted,
            'max_files' => (int) $row['max_files'],
            'max_bytes_total' => (int) $row['max_bytes_total'],
            'uploaded_files' => (int) $row['uploaded_files'],
            'uploaded_bytes' => (int) $row['uploaded_bytes'],
            'remaining_files' => max(0, (int) $row['max_files'] - (int) $row['uploaded_files']),
            'remaining_bytes' => max(0, (int) $row['max_bytes_total'] - (int) $row['uploaded_bytes']),
            'require_moderation' => (bool) (int) $row['require_moderation'],
            'created_at' => (string) $row['created_at'],
            'updated_at' => (string) $row['updated_at'],
        ];
    }

    private function isUnlocked(array $drop): bool
    {
        if (empty($drop['password_hash'])) {
            return true;
        }
        $proof = $_SESSION['drop_unlocks'][$drop['id']] ?? null;
        return is_string($proof) && hash_equals($this->unlockProof($drop), $proof);
    }

    private function unlockProof(array $drop): string
    {
        return hash('sha256', $drop['id'] . ':' . ($drop['password_hash'] ?? ''));
    }

    private function generateToken(): string
    {
        return rtrim(strtr(base64_encode(random_bytes(18)), '+/', '-_'), '=');
    }

    private function validateTitle(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || preg_match('/[\x00-\x1F\x7F]/', $value)) {
            throw new HttpError(422, '请填写有效的收集箱标题');
        }
        $title = trim($value);
        if ($title === '' || mb_strlen($title, 'UTF-8') > 120) {
            throw new HttpError(422, '收集箱标题需为 1–120 个字符');
        }
        return $title;
    }

    private function validateDescription(mixed $value): string
    {
        if ($value === null) {
            return '';
        }
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')
            || preg_match('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/', $value)) {
            throw new HttpError(422, '收集箱说明格式无效');
        }
        $desc = trim($value);
        if (mb_strlen($desc, 'UTF-8') > 1000) {
            throw new HttpError(422, '收集箱说明最多 1000 个字符');
        }
        return $desc;
    }

    private function validateMaxFiles(mixed $value): int
    {
        if (!is_int($value) || $value < 1 || $value > self::MAX_FILES_LIMIT) {
            throw new HttpError(422, '文件数量上限需为 1–1000 的整数');
        }
        return $value;
    }

    private function validateMaxBytes(mixed $value): int
    {
        if (!is_int($value) || $value < self::MIN_BYTES_LIMIT || $value > self::MAX_BYTES_LIMIT) {
            throw new HttpError(422, '容量上限需为 1 MiB – 5 GiB 之间的整数');
        }
        return $value;
    }

    private function hashPassword(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')
            || mb_strlen($value, 'UTF-8') < 4 || mb_strlen($value, 'UTF-8') > 256 || strlen($value) > 1024) {
            throw new HttpError(422, '收集链接访问密码需要 4–256 个字符');
        }
        return password_hash($value, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
    }
}
