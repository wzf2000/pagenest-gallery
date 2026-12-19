<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;
use Throwable;
use Gallery\Storage\StorageManager;

/** Validates local images/videos; Base64 remains an image-only upload subset. */
final class UploadService
{
    private StorageManager $storage;
    private ContentMetadata $metadata;
    private MediaPolicy $policy;
    private MediaDetails $details;
    private ?array $dropContext = null;
    private const TYPES = [
        'image/jpeg' => 'jpg',
        'image/png' => 'png',
        'image/gif' => 'gif',
        'image/webp' => 'webp',
        'image/bmp' => 'bmp',
        'image/avif' => 'avif',
    ];
    private const VIDEO_TYPES = [
        'video/mp4' => 'mp4',
        'video/quicktime' => 'mov',
        'video/webm' => 'webm',
    ];

    public static function supportsWebp(): bool
    {
        if (!function_exists('imagewebp')) {
            return false;
        }
        $gd = gd_info();
        return (bool) ($gd['WebP Support'] ?? false);
    }

    /** Public capabilities reflect this server's actual GD decoder support. */
    public static function supportedMimes(): array
    {
        $gd = gd_info();
        $capabilities = ['image/jpeg' => 'JPEG Support', 'image/png' => 'PNG Support', 'image/gif' => 'GIF Read Support',
            'image/webp' => 'WebP Support', 'image/bmp' => 'BMP Support', 'image/avif' => 'AVIF Support'];
        return array_keys(array_filter($capabilities, static fn (string $key): bool => (bool) ($gd[$key] ?? false)));
    }

    private static function canonicalImageMime(string $mime): string
    {
        return $mime === 'image/x-ms-bmp' ? 'image/bmp' : $mime;
    }

    public function __construct(private App $app)
    {
        $this->storage = new StorageManager($app);
        $this->metadata = new ContentMetadata($app);
        $this->policy = new MediaPolicy($app);
        $this->details = new MediaDetails($app);
    }

    public function files(): array
    {
        if (isset($_FILES['files'], $_FILES['source'])) {
            throw new HttpError(422, '请只使用 files[] 或 source 中的一种上传字段');
        }
        $entry = $_FILES['files'] ?? $_FILES['source'] ?? null;
        if (!is_array($entry)) {
            throw new HttpError(422, '请选择本机媒体文件；Base64 图片来源请使用上传 API');
        }
        if (!isset($entry['error'], $entry['tmp_name'], $entry['name'], $entry['size'])) {
            throw new HttpError(422, '上传数据不完整');
        }
        if (!is_array($entry['name'])) {
            return [$entry];
        }
        $count = count($entry['name']);
        if ($count === 0 || $count > $this->app->config['max_batch']) {
            throw new HttpError(422, '本次上传的文件数量超出限制');
        }
        $files = [];
        foreach (array_keys($entry['name']) as $key) {
            $file = [];
            foreach (['name', 'tmp_name', 'error', 'size'] as $field) {
                if (!is_array($entry[$field]) || !array_key_exists($key, $entry[$field]) || is_array($entry[$field][$key])) {
                    throw new HttpError(422, '上传字段格式无效');
                }
                $file[$field] = $entry[$field][$key];
            }
            $files[] = $file;
        }
        return $files;
    }

    /** $onStored is trusted module code, never a request value. */
    public function upload(array $files, array $input, ?\Closure $onStored = null): array
    {
        $this->assertUploadAllowed();
        return $this->process($files, $input, null, $onStored);
    }

    /** Trusted collaborative drop-link upload: enforces owner quota & album binding without guest_uploads. */
    public function uploadForDrop(array $files, array $input, array $dropContext, ?\Closure $onStored = null): array
    {
        $this->app->requireFeature('uploads');
        $this->app->requireFeature('drop_links');
        $this->app->requireFeature('albums');
        $this->dropContext = $dropContext;
        try {
            return $this->process($files, $input, null, $onStored);
        } finally {
            $this->dropContext = null;
        }
    }

    /** Trusted chunk/import handlers only: never pass a request-supplied path. */
    public function uploadManagedFile(string $ownedTemporary, array $input, string $filename, ?\Closure $onStored = null): array
    {
        $this->assertUploadAllowed();
        $incoming = realpath($this->app->config['var_dir'] . '/incoming');
        $source = realpath($ownedTemporary);
        if ($incoming === false || $source === false || is_link($ownedTemporary)
            || !str_starts_with($source, $incoming . '/') || !is_file($source)) {
            throw new \RuntimeException('Invalid trusted incoming media path.');
        }
        return $this->process([[
            'name' => $filename, 'tmp_name' => $source,
            'error' => UPLOAD_ERR_OK, 'size' => filesize($source),
        ]], $input, $source, $onStored);
    }

    public function uploadBase64(string $source, array $input, ?\Closure $onStored = null): array
    {
        $this->assertUploadAllowed();
        $maximum = $this->app->config['max_upload_bytes'];
        $encodedMaximum = intdiv($maximum + 2, 3) * 4;
        if (strlen($source) > $encodedMaximum + 128) {
            throw new HttpError(413, 'Base64 图片超过上传大小限制');
        }
        $declaredMime = null;
        if (str_starts_with(strtolower($source), 'data:')) {
            $comma = strpos($source, ',');
            if ($comma === false || $comma > 100
                || !preg_match('#^data:(image/(?:jpeg|png|gif|webp|bmp|avif));base64$#iD', substr($source, 0, $comma), $matches)) {
                throw new HttpError(422, '图片 Data URI 格式无效');
            }
            $declaredMime = strtolower($matches[1]);
            $encoded = substr($source, $comma + 1);
        } else {
            $encoded = $source;
        }
        if ($encoded === '' || strlen($encoded) > $encodedMaximum) {
            throw new HttpError($encoded === '' ? 422 : 413, 'Base64 图片为空或超过上传大小限制');
        }
        if (strlen($encoded) % 4 !== 0 || !preg_match('#^[A-Za-z0-9+/]+={0,2}$#D', $encoded)) {
            throw new HttpError(422, '请输入有效的 Base64 图片；远程 URL 暂不支持');
        }
        $bytes = base64_decode($encoded, true);
        if ($bytes === false || base64_encode($bytes) !== $encoded) {
            throw new HttpError(422, 'Base64 图片编码无效');
        }
        $size = strlen($bytes);
        if ($size === 0 || $size > $maximum) {
            throw new HttpError(413, '图片为空或超过上传大小限制');
        }
        $mime = (new \finfo(FILEINFO_MIME_TYPE))->buffer($bytes);
        $mime = is_string($mime) ? self::canonicalImageMime($mime) : null;
        if (!is_string($mime) || !in_array($mime, self::supportedMimes(), true) || ($declaredMime !== null && $declaredMime !== $mime)) {
            throw new HttpError(415, 'Base64 内容不是声明的受支持图片');
        }
        $directory = $this->app->config['var_dir'] . '/incoming';
        if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
            throw new \RuntimeException('Unable to create incoming media directory.');
        }
        $temporary = tempnam($directory, 'base64-');
        if ($temporary === false) {
            throw new \RuntimeException('Unable to create incoming media file.');
        }
        try {
            if (file_put_contents($temporary, $bytes) !== $size) {
                throw new \RuntimeException('Unable to write incoming media file.');
            }
            unset($bytes, $encoded);
            return $this->process([[
                'name' => 'image.' . self::TYPES[$mime],
                'tmp_name' => $temporary,
                'error' => UPLOAD_ERR_OK,
                'size' => $size,
            ]], $input, $temporary, $onStored);
        } finally {
            if (is_file($temporary) && !unlink($temporary)) {
                error_log('Gallery: incoming Base64 cleanup failed.');
            }
        }
    }

    private function assertUploadAllowed(): void
    {
        $this->app->requireFeature('uploads');
        if ($this->app->user === null) {
            $this->app->requireFeature('guest_uploads');
        }
    }

    /** $ownedTemporary can only originate from uploadBase64(), never request data. */
    private function process(array $files, array $input, ?string $ownedTemporary = null, ?\Closure $onStored = null): array
    {
        (new AbuseProtection($this->app))->checkText($input);
        if ($files === [] || count($files) > $this->app->config['max_batch']) {
            throw new HttpError(422, '本次上传的文件数量超出限制');
        }
        if ($this->dropContext !== null) {
            $visibility = (string) ($this->dropContext['visibility'] ?? 'private');
            if (!in_array($visibility, ['public', 'unlisted', 'private'], true)) {
                $visibility = 'private';
            }
            $albumId = (string) ($this->dropContext['album_id'] ?? '');
            $description = $this->text($input['description'] ?? '', 5_000, '描述');
            $title = isset($input['title']) ? $this->text($input['title'], 200, '标题') : null;
            $options = [
                'sensitive' => false,
                'expires_at' => null,
                'exif_mode' => 'preserve',
                'is_panorama' => false,
                'deduplicate' => false,
            ];
            $input = [
                'description' => $description,
                'title' => $title ?? '',
            ];
        } else {
            $visibility = $this->visibility($input['visibility'] ?? 'public');
            $albumId = $this->albumId($input['album_id'] ?? null);
            $description = $this->text($input['description'] ?? '', 5_000, '描述');
            $title = isset($input['title']) ? $this->text($input['title'], 200, '标题') : null;
            $this->metadata->validateInput($input);
            $options = $this->details->validateUpload($input);
            if ($this->app->user === null && array_key_exists('deduplicate', $input) && $options['deduplicate']) {
                throw new HttpError(422, '请登录后使用本人图库重复检测');
            }
        }
        $this->policy->beforeUpload(count($files));
        $written = [];
        $items = [];
        $tokens = [];
        $this->app->db->beginTransaction();
        try {
            // Reserve SQLite's writer before looking up a duplicate. Two
            // concurrent requests cannot both see an absent owned image and
            // then create it, and no image row is changed by this statement.
            $this->app->db->exec('UPDATE images SET id=id WHERE 0');
            foreach ($files as $file) {
                $row = $this->storeOne($file, $visibility, $albumId, $description, $title, $written, $tokens, $ownedTemporary, $input, $options);
                $items[] = $row;
            }
            // Only trusted managed-file handlers can supply this callback.
            // Their job completion record commits atomically with the media;
            // a callback failure rolls back rows and remote/local objects.
            if ($onStored !== null) {
                $onStored($items);
            }
            $this->app->db->commit();
            $this->storage->commitPending();
        } catch (Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            $this->storage->rollbackPending();
            foreach ($written as $path) {
                if (is_file($path)) {
                    unlink($path);
                }
            }
            throw $error;
        }
        $this->dispatchUploadWebhooks($items);
        AiVision::enqueueOnUpload($this->app, $items);
        return ['items' => $items, 'delete_tokens' => $tokens];
    }

    private function dispatchUploadWebhooks(array $items): void
    {
        if (!($this->app->features['webhooks'] ?? false) || $items === []) {
            return;
        }
        $addedBytes = 0;
        $routes = new SiteRoutes($this->app);
        $ownerId = $this->dropContext !== null
            ? ((string) ($this->dropContext['owner_id'] ?? '') ?: null)
            : ($this->app->user['id'] ?? null);
        $ownerUsername = $this->dropContext !== null
            ? (string) ($this->dropContext['owner_username'] ?? '')
            : (string) ($this->app->user['username'] ?? '');
        foreach ($items as $item) {
            if (!empty($item['duplicate_reused'])) {
                continue;
            }
            $addedBytes += max(0, (int) ($item['size'] ?? 0));
            Webhooks::dispatch($this->app, 'image.uploaded', [
                'image_id' => $item['id'],
                'title' => $item['title'],
                'filename' => $item['filename'],
                'mime' => $item['mime'],
                'width' => (int) $item['width'],
                'height' => (int) $item['height'],
                'size' => (int) $item['size'],
                'visibility' => $item['visibility'],
                'moderation_status' => $item['moderation_status'] ?? 'approved',
                'album_id' => $item['album_id'],
                'user_id' => $item['user_id'],
                'username' => $ownerUsername,
                'url_viewer' => $this->app->baseUrl() . $routes->viewer('image', (string) $item['id'], (string) $item['title']),
            ]);
        }
        if ($ownerId !== null && $addedBytes > 0) {
            $usage = StorageQuota::userUsage($this->app, $ownerId);
            $limit = $usage['limit_bytes'];
            if ($limit !== null && $limit > 0 && ($usage['usage_percent'] ?? 0.0) >= 80.0) {
                $prevUsed = max(0, (int) $usage['used_bytes'] - $addedBytes);
                $prevPct = ($prevUsed / $limit) * 100.0;
                $crossed = ($prevPct < 80.0 && $usage['usage_percent'] >= 80.0)
                    || ($prevPct < 95.0 && $usage['usage_percent'] >= 95.0);
                if ($crossed) {
                    Webhooks::dispatch($this->app, 'quota.warning', [
                        'user_id' => $ownerId,
                        'username' => $ownerUsername,
                        'used_bytes' => $usage['used_bytes'],
                        'limit_bytes' => $limit,
                        'remaining_bytes' => $usage['remaining_bytes'],
                        'usage_percent' => $usage['usage_percent'],
                    ]);
                }
            }
        }
    }

    public function visibility(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, ['public', 'unlisted', 'private'], true)) {
            throw new HttpError(422, '可见性必须为 public、unlisted 或 private');
        }
        if ($value === 'private' && $this->app->user === null) {
            throw new HttpError(401, '私密图片需要先登录');
        }
        return $value;
    }

    public function albumId(mixed $value): ?string
    {
        $pinned = $this->app->apiAuthenticated ? ($this->app->apiKey['album_id'] ?? null) : null;
        if ($value === null || $value === '') {
            if ($pinned === null) {
                return null;
            }
            $value = $pinned;
        } elseif ($pinned !== null) {
            if (!is_string($value) || !preg_match('/^[a-f0-9]{20}$/D', $value)) {
                throw new HttpError(422, '相册标识无效');
            }
            if ($value !== $pinned) {
                throw new HttpError(403, '该 API 密钥已限定只能上传到指定相册');
            }
        }
        $this->app->requireFeature('albums');
        $user = $this->app->requireUser();
        if (!is_string($value) || !preg_match('/^[a-f0-9]{20}$/D', $value)) {
            throw new HttpError(422, '相册标识无效');
        }
        $query = $this->app->db->prepare('SELECT user_id FROM albums WHERE id = ?');
        $query->execute([$value]);
        if ($query->fetchColumn() !== $user['id']) {
            throw new HttpError(404, '未找到可使用的相册');
        }
        return $value;
    }

    public function text(mixed $value, int $maximum, string $label): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || mb_strlen($value) > $maximum || str_contains($value, "\0")) {
            throw new HttpError(422, $label . '格式或长度无效');
        }
        return trim($value);
    }

    public function path(string $relative): string
    {
        return $this->storage->localPath($relative);
    }

    private function storeOne(array $file, string $visibility, ?string $albumId, string $description, ?string $title, array &$written, array &$tokens, ?string $ownedTemporary, array $input, array $options): array
    {
        if (!is_int($file['error'] ?? null)) {
            throw new HttpError(422, '上传文件状态无效');
        }
        if (in_array($file['error'], [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
            throw new HttpError(413, '媒体文件超过上传大小限制');
        }
        if ($file['error'] !== UPLOAD_ERR_OK || !is_string($file['tmp_name'] ?? null)) {
            throw new HttpError(422, '文件上传未完成');
        }
        $source = $file['tmp_name'];
        if ($ownedTemporary === null ? !is_uploaded_file($source) : ($source !== $ownedTemporary || !is_file($source))) {
            throw new HttpError(422, '文件上传来源无效');
        }
        $size = filesize($source);
        if ($size === false || $size === 0 || $size > $this->app->config['max_upload_bytes']) {
            throw new HttpError(413, '媒体为空或超过上传大小限制');
        }
        $detectedMime = (new \finfo(FILEINFO_MIME_TYPE))->file($source);
        $mime = is_string($detectedMime) ? self::canonicalImageMime($detectedMime) : '';
        $sourceHash = hash_file('sha256', $source);
        if (!is_string($sourceHash)) throw new \RuntimeException('Unable to hash uploaded media.');
        $allowed = $this->app->config['allowed_upload_mimes'] ?? [...self::supportedMimes(), ...array_keys(self::VIDEO_TYPES)];
        $rawName = $file['name'] ?? 'image';
        $transcodedOriginal = null;
        $cleanOriginal = null;
        $image = null;
        $visual = VisualIndex::emptyFields();
        $location = null;
        try {
            $isHeic = MediaCapabilities::isHeicBytes(
                $source,
                is_string($detectedMime) ? $detectedMime : '',
                is_string($rawName) ? $rawName : ''
            );
            if ($isHeic) {
                if (!($this->app->features['heic_server_transcode'] ?? false)) {
                    throw new HttpError(
                        415,
                        '当前服务器未开启 HEIC/HEIF 服务端转码，请在支持原生解码的浏览器（如 Safari）上传或先转为 WebP/JPEG。(HEIC/HEIF server transcode is disabled; upload via Safari or convert to WebP/JPEG first.)'
                    );
                }
                $targetMime = null;
                foreach (['image/jpeg', 'image/webp'] as $candidateMime) {
                    if (in_array($candidateMime, $allowed, true) && in_array($candidateMime, self::supportedMimes(), true)) {
                        $targetMime = $candidateMime;
                        break;
                    }
                }
                if ($targetMime === null) {
                    throw new HttpError(415, '站点未开放 JPEG 或 WebP 上传，无法转码 HEIC/HEIF 图片');
                }
                $transcoded = (new MediaCapabilities($this->app))->transcodeHeicToSafeImage(
                    $source,
                    $this->app->config['var_dir'] . '/incoming',
                    (int) $this->app->config['max_pixels'],
                    (int) $this->app->config['max_upload_bytes'],
                    $targetMime
                );
                $transcodedOriginal = $transcoded['path'];
                $source = $transcodedOriginal;
                $mime = $transcoded['mime'];
                $size = filesize($source);
                if ($size === false || $size === 0 || $size > $this->app->config['max_upload_bytes']) {
                    throw new HttpError(413, '转码后的图片为空或超过上传大小限制');
                }
                if (is_string($rawName) && preg_match('/\.(?:heic|heif)$/i', $rawName)) {
                    $rawName = preg_replace('/\.(?:heic|heif)$/i', '.' . $transcoded['extension'], $rawName) ?? $rawName;
                }
            }
            $isVideo = isset(self::VIDEO_TYPES[$mime]);
            if ($isVideo) $this->app->requireFeature('video_uploads');
            if (!in_array($mime, $allowed, true)) throw new HttpError(415, '该媒体格式已被站点上传设置禁用');
            try {
                $capture = $isVideo ? ['exif' => [], 'orientation' => 1, 'panorama' => false] : ImageMetadata::read($source, $mime);
            } catch (\UnexpectedValueException) {
                throw new HttpError(415, '图片的拍摄信息结构无效，请检查文件后重新上传');
            }
            if (!$isVideo && $this->dropContext === null && $this->app->user !== null && $options['exif_mode'] === 'preserve'
                && ($this->details->preferences()['store_location'] ?? false) === true) {
                $location = ImageMetadata::readLocation($source, $mime);
            }
            if ($isVideo) {
                $video = (new VideoService($this->app))->decodeFrame($source, $mime);
                $image = $video['image'];
                $width = $video['width'];
                $height = $video['height'];
                $extension = self::VIDEO_TYPES[$mime];
            } else {
                $info = @getimagesize($source);
                if (!in_array($mime, self::supportedMimes(), true) || $info === false
                    || self::canonicalImageMime($info['mime'] ?? '') !== $mime) {
                    throw new HttpError(415, '该媒体格式不受当前环境支持，或文件内容无效');
                }
                [$width, $height] = $info;
                if ($width < 1 || $height < 1 || $width > intdiv($this->app->config['max_pixels'], $height)) {
                    throw new HttpError(413, '图片像素数量超过限制');
                }
                $this->checkMemory($width, $height, $size);
                $bytes = file_get_contents($source);
                $image = $bytes === false ? false : @imagecreatefromstring($bytes);
                unset($bytes);
                if (!$image instanceof GdImage) {
                    throw new HttpError(415, '图片无法解码');
                }
                $extension = self::TYPES[$mime];
            }
            $duplicate = $this->dropContext === null
                ? $this->duplicate($sourceHash, $visibility, $albumId, $input, $options, $title, $description)
                : null;
            if ($duplicate !== null) return $duplicate + ['duplicate_reused' => true];
            if (!$isVideo) {
                $image = self::orientImage($image, (int) ($capture['orientation'] ?? 1));
                $width = imagesx($image);
                $height = imagesy($image);
                try {
                    $visual = VisualIndex::extractFromGd($image);
                } catch (Throwable) {
                    $visual = VisualIndex::emptyFields();
                }
            }
            if ($options['exif_mode'] === 'remove') {
                if (!in_array($mime, ['image/jpeg','image/png','image/webp'], true)) {
                    throw new HttpError(422, '该格式尚不支持移除拍摄信息，请选择保留信息或改用JPEG、PNG、WebP');
                }
                $incoming = $this->app->config['var_dir'] . '/incoming';
                if (is_link($incoming) || (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming))) {
                    throw new \RuntimeException('Unable to create private metadata working directory.');
                }
                $cleanOriginal = tempnam($incoming, 'metadata-');
                if ($cleanOriginal === false) throw new \RuntimeException('Unable to create private metadata working file.');
                try { ImageMetadata::strip($source, $cleanOriginal, $mime); }
                catch (\UnexpectedValueException) { throw new HttpError(422, '无法安全移除该图片的拍摄信息，请先处理原文件或选择保留信息'); }
                $source = $cleanOriginal;
                $size = filesize($source);
                if ($size === false || $size < 1 || $size > $this->app->config['max_upload_bytes']) throw new HttpError(413, '处理后的图片超过上传大小限制');
            }
            $effectiveUserId = $this->dropContext !== null
                ? (string) ($this->dropContext['owner_id'] ?? '')
                : ($this->app->user['id'] ?? null);
            StorageQuota::assertAvailable($this->app, $effectiveUserId === '' ? null : $effectiveUserId, (int) $size);
            $this->policy->applyWatermark($image);
            // Video previews may be decoded at a bounded lower resolution.
            // Keep source dimensions in metadata and use actual frame pixels
            // when generating derivatives.
            $frameWidth = imagesx($image);
            $frameHeight = imagesy($image);
            $id = $this->app->id();
            $dateDir = gmdate('Y/m/d');
            $original = $dateDir . '/' . $id . '.' . $extension;
            $derivativeExt = self::supportsWebp() ? 'webp' : 'png';
            $thumb = $dateDir . '/' . $id . '.th.' . $derivativeExt;
            $medium = $dateDir . '/' . $id . '.md.' . $derivativeExt;
            $this->storage->reserve([
                'id' => $id, 'mime' => $mime, 'original_path' => $original,
                'thumb_path' => $thumb, 'medium_path' => $medium,
            ]);
            $directory = $this->app->config['storage_dir'] . '/' . $dateDir;
            if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
                throw new \RuntimeException('Unable to create media directory.');
            }
            $originalPath = $this->path($original);
            $moved = $ownedTemporary === null && $cleanOriginal === null && $transcodedOriginal === null
                ? move_uploaded_file($source, $originalPath)
                : rename($source, $originalPath);
            if (!$moved) {
                throw new \RuntimeException('Unable to move uploaded image.');
            }
            $written[] = $originalPath;
            $this->derivative($image, $frameWidth, $frameHeight, 320, $this->path($thumb), $written, 82);
            $this->derivative($image, $frameWidth, $frameHeight, 1280, $this->path($medium), $written, 85);
        } finally {
            if ($image instanceof GdImage) imagedestroy($image);
            if (is_string($cleanOriginal) && is_file($cleanOriginal)) @unlink($cleanOriginal);
            if (is_string($transcodedOriginal) && is_file($transcodedOriginal)) @unlink($transcodedOriginal);
        }
        $filename = $this->filename($rawName);
        $defaultTitle = pathinfo($filename, PATHINFO_FILENAME);
        $effectiveUserId = $this->dropContext !== null
            ? (string) ($this->dropContext['owner_id'] ?? '')
            : ($this->app->user['id'] ?? null);
        $token = ($this->dropContext === null && $this->app->user === null) ? bin2hex(random_bytes(24)) : null;
        $now = $this->app->now();
        $row = [
            'id' => $id,
            'user_id' => $effectiveUserId === '' ? null : $effectiveUserId,
            'album_id' => $albumId,
            'title' => $title !== null && $title !== '' ? $title : ($defaultTitle !== '' ? $defaultTitle : '未命名图片'),
            'description' => $description,
            'filename' => $filename,
            'mime' => $mime,
            'extension' => $extension,
            'width' => $width,
            'height' => $height,
            'size' => $size,
            'sha256' => hash_file('sha256', $originalPath),
            'source_sha256' => $sourceHash,
            'sensitive' => (int) $options['sensitive'],
            'expires_at' => $options['expires_at'],
            'exif_mode' => $options['exif_mode'],
            'exif_json' => json_encode($options['exif_mode'] === 'remove' ? new \stdClass() : (object) ($capture['exif'] ?? []), JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR),
            'captured_at' => $options['exif_mode'] === 'preserve' ? ImageMetadata::normalizeCapturedAt($capture['exif']['captured_at'] ?? null) : null,
            'gps_lat' => ($options['exif_mode'] === 'preserve' && $location !== null) ? $location['lat'] : null,
            'gps_lng' => ($options['exif_mode'] === 'preserve' && $location !== null) ? $location['lng'] : null,
            'is_panorama' => (int) ($options['is_panorama'] ?? ($capture['panorama'] ?? false)),
            'visibility' => $visibility,
            'original_path' => $original,
            'thumb_path' => $thumb,
            'medium_path' => $medium,
            'delete_hash' => $token === null ? null : hash('sha256', $token),
            'created_at' => $now,
            'updated_at' => $now,
        ];
        $row += $visual;
        $policyFields = $this->policy->fieldsForUpload();
        if ($this->dropContext !== null && !empty($this->dropContext['require_moderation'])) {
            $policyFields['moderation_status'] = 'pending';
        }
        $row += $policyFields;
        $row = $this->storage->store($row);
        $columns = array_keys($row);
        $query = $this->app->db->prepare('INSERT INTO images (' . implode(', ', $columns) . ') VALUES (' . implode(', ', array_fill(0, count($columns), '?')) . ')');
        $query->execute(array_values($row));
        $this->metadata->apply($row['id'], $input, true, false);
        SearchIndex::syncImage($this->app->db, $row['id'], true);
        // Metadata and defaults are persisted by their respective modules; use
        // the stored row for the immediate upload response as well.
        $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
        $query->execute([$row['id']]);
        $row = $query->fetch();
        if ($token !== null) {
            $tokens[$id] = $token;
        }
        return $row;
    }

    /** Only an authenticated owner's accessible images participate in reuse. */
    private function duplicate(string $hash, string $visibility, ?string $albumId, array $input, array $options, ?string $title, string $description): ?array
    {
        if (!$options['deduplicate'] || $this->app->user === null) return null;
        $q = $this->app->db->prepare('SELECT * FROM images WHERE user_id=? AND deleted_at IS NULL AND (source_sha256=? OR sha256=?) ORDER BY created_at,id LIMIT 100');
        $q->execute([$this->app->user['id'], $hash, $hash]);
        $rows = $q->fetchAll();
        $conflicting = false;
        $metadata = $this->metadata->validateInput($input);
        foreach ($rows as $row) {
            if (!$this->app->imageVisible($row)) continue;
            $same = $row['visibility'] === $visibility && $row['album_id'] === $albumId
                && ($row['exif_mode'] ?? 'preserve') === $options['exif_mode'];
            if ($title !== null && $title !== '') $same = $same && $row['title'] === $title;
            if (array_key_exists('description', $input)) $same = $same && $row['description'] === $description;
            foreach (['sensitive','is_panorama'] as $name) {
                if (array_key_exists($name, $input)) $same = $same && (bool) $row[$name] === (bool) $options[$name];
            }
            if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) $same = $same && $row['expires_at'] === $options['expires_at'];
            if (array_key_exists('category_id', $metadata)) $same = $same && $row['category_id'] === $metadata['category_id'];
            if (array_key_exists('tags', $metadata)) {
                $tags = $this->app->db->prepare('SELECT t.name_key FROM tags t JOIN image_tags it ON it.tag_id=t.id WHERE it.image_id=? ORDER BY t.name_key');
                $tags->execute([$row['id']]);
                $wanted = array_column($metadata['tags'], 'name_key'); sort($wanted, SORT_STRING);
                $same = $same && $wanted === $tags->fetchAll(\PDO::FETCH_COLUMN);
            }
            if ($same) return $row;
            $conflicting = true;
        }
        if ($conflicting) throw new HttpError(409, '本人图库已存在相同文件，但上传选项不同；请关闭重复检测另存，或编辑现有图片');
        return null;
    }

    public static function orientImage(GdImage $image, int $orientation): GdImage
    {
        $flip = match ($orientation) { 2, 5, 7 => IMG_FLIP_HORIZONTAL, 4 => IMG_FLIP_VERTICAL, default => null };
        if ($flip !== null && !imageflip($image, $flip)) {
            throw new \RuntimeException('Unable to mirror uploaded image.');
        }
        $angle = match ($orientation) { 3 => 180, 5, 8 => 90, 6, 7 => -90, default => 0 };
        if ($angle !== 0) {
            $rotated = imagerotate($image, $angle, 0);
            if (!$rotated instanceof GdImage) {
                throw new \RuntimeException('Unable to rotate uploaded image.');
            }
            imagedestroy($image);
            return $rotated;
        }
        return $image;
    }

    private function filename(mixed $name): string
    {
        if (!is_string($name) || !mb_check_encoding($name, 'UTF-8')) {
            return 'image';
        }
        $name = basename(str_replace('\\', '/', $name));
        $name = preg_replace('/[\x00-\x1F\x7F]/u', '', $name) ?? 'image';
        return mb_substr($name, 0, 180) ?: 'image';
    }

    public static function writeDerivative(GdImage $source, int $width, int $height, int $maximum, string $path, int $webpQuality = 82, bool $asWebp = false): void
    {
        $scale = min(1.0, $maximum / max($width, $height));
        $targetWidth = max(1, (int) round($width * $scale));
        $targetHeight = max(1, (int) round($height * $scale));
        $target = imagecreatetruecolor($targetWidth, $targetHeight);
        if (!$target instanceof GdImage) {
            throw new \RuntimeException('Unable to allocate image derivative.');
        }
        imagealphablending($target, false);
        imagesavealpha($target, true);
        imagefill($target, 0, 0, imagecolorallocatealpha($target, 0, 0, 0, 127));
        try {
            if (!imagecopyresampled($target, $source, 0, 0, 0, 0, $targetWidth, $targetHeight, $width, $height)) {
                throw new \RuntimeException('Unable to resize uploaded image.');
            }
            $useWebp = $asWebp || str_ends_with(strtolower($path), '.webp');
            $ok = $useWebp ? imagewebp($target, $path, max(1, min(100, $webpQuality))) : imagepng($target, $path, 6);
            if (!$ok) {
                throw new \RuntimeException('Unable to write image derivative.');
            }
        } finally {
            imagedestroy($target);
        }
    }

    private function derivative(GdImage $source, int $width, int $height, int $maximum, string $path, array &$written, int $webpQuality = 82): void
    {
        $written[] = $path;
        self::writeDerivative($source, $width, $height, $maximum, $path, $webpQuality);
    }

    private function checkMemory(int $width, int $height, int $size): void
    {
        $setting = trim(ini_get('memory_limit'));
        if ($setting === '' || $setting === '-1') {
            return;
        }
        $amount = (int) $setting;
        $unit = strtolower(substr($setting, -1));
        $factor = match ($unit) { 'g' => 1024 ** 3, 'm' => 1024 ** 2, 'k' => 1024, default => 1 };
        $limit = $amount * $factor;
        $estimated = $width * $height * 8 + $size * 2 + 1280 * 1280 * 8 + 16 * 1024 * 1024;
        if ($estimated + memory_get_usage(true) > $limit) {
            throw new HttpError(413, '图片解码所需内存超过当前运行环境限制');
        }
    }
}
