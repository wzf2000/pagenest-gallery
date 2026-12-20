<?php
declare(strict_types=1);

namespace Gallery;

/** User-facing media choices; no filesystem paths or storage identities are exposed. */
final class MediaDetails
{
    private static ?\WeakMap $preferences = null;
    public const CULL_FLAGS = ['none', 'pick', 'reject'];
    public const LICENSES = ['', 'all-rights-reserved', 'cc-by-4.0', 'cc-by-sa-4.0', 'cc-by-nc-4.0', 'cc0-1.0'];
    public const LICENSE_LABELS = [
        'all-rights-reserved' => 'All Rights Reserved',
        'cc-by-4.0' => 'CC BY 4.0',
        'cc-by-sa-4.0' => 'CC BY-SA 4.0',
        'cc-by-nc-4.0' => 'CC BY-NC 4.0',
        'cc0-1.0' => 'CC0 1.0',
    ];
    private const EXIF_FIELDS = ['make','model','software','captured_at','exposure_time','f_number','iso','focal_length',
        'lens_model','exposure_bias','flash','white_balance','focal_length_35mm'];

    public function __construct(private readonly App $app) {}

    public function preferences(): array
    {
        self::$preferences ??= new \WeakMap();
        if (isset(self::$preferences[$this->app])) return self::$preferences[$this->app];
        $value = ['sensitive_mode' => 'blur', 'exif_preference' => 'preserve', 'profile_private' => false, 'store_location' => false];
        if ($this->app->user !== null) {
            $q = $this->app->db->prepare('SELECT sensitive_mode,exif_preference,profile_private,store_location FROM users WHERE id=?');
            $q->execute([$this->app->user['id']]);
            $value = $q->fetch() ?: $value;
        }
        $value['profile_private'] = (bool) ($value['profile_private'] ?? false);
        $value['store_location'] = (bool) ($value['store_location'] ?? false);
        self::$preferences[$this->app] = $value;
        return $value;
    }

    public function updatePreferences(array $input): array
    {
        $user = $this->app->requireUser();
        if ($input === [] || array_diff(array_keys($input), ['sensitive_mode','exif_preference','profile_private','store_location'])) {
            throw new HttpError(422, '只可修改个人主页隐私、敏感内容显示、拍摄信息与位置保存偏好');
        }
        $allowed = ['sensitive_mode' => ['blur','show','hide'], 'exif_preference' => ['preserve','remove']];
        foreach ($input as $name => $value) {
            if ($name === 'profile_private' || $name === 'store_location') {
                if (!is_bool($value)) throw new HttpError(422, $name === 'store_location' ? '保存拍摄位置需要为布尔选项' : '隐藏个人主页需要为布尔选项');
                $input[$name] = (int) $value;
                continue;
            }
            if (!is_string($value) || !in_array($value, $allowed[$name], true)) throw new HttpError(422, '媒体偏好选项无效');
        }
        $columns = array_map(static fn(string $key): string => $key . '=?', array_keys($input));
        $q = $this->app->db->prepare('UPDATE users SET ' . implode(',', $columns) . ' WHERE id=?');
        $q->execute([...array_values($input), $user['id']]);
        self::$preferences ??= new \WeakMap();
        unset(self::$preferences[$this->app]);
        return $this->preferences();
    }

    public static function boolean(mixed $value, string $label): bool
    {
        if (is_bool($value)) return $value;
        if ($value === 1 || $value === '1' || $value === 'true') return true;
        if ($value === 0 || $value === '0' || $value === 'false') return false;
        throw new HttpError(422, $label . '需要为布尔选项');
    }

    public static function validateRating(mixed $value): int
    {
        if (!is_int($value) || $value < 0 || $value > 5) {
            throw new HttpError(422, '评分必须为 0–5 的整数');
        }
        return $value;
    }

    public static function validateCullFlag(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::CULL_FLAGS, true)) {
            throw new HttpError(422, '选片标记必须为 none、pick 或 reject');
        }
        return $value;
    }

    public static function validateLicense(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::LICENSES, true)) {
            throw new HttpError(422, '版权许可选项无效');
        }
        return $value;
    }

    public static function licenseLabel(string $license): string
    {
        return self::LICENSE_LABELS[$license] ?? '';
    }

    private static function absoluteExpiry(mixed $value): ?string
    {
        if ($value === null || $value === '') return null;
        if (!is_string($value) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/D', $value)) {
            throw new HttpError(422, '到期时间需要为UTC时间，例如2026-12-01T12:00:00Z');
        }
        $value = substr($value, 0, 19) . 'Z';
        $date = \DateTimeImmutable::createFromFormat('!Y-m-d\TH:i:s\Z', $value, new \DateTimeZone('UTC'));
        if (!$date || $date->format('Y-m-d\TH:i:s\Z') !== $value || $date->getTimestamp() <= time()
            || $date->getTimestamp() > time() + 10 * 366 * 86400) {
            throw new HttpError(422, '到期时间需要在未来十年以内');
        }
        return $value;
    }

    /** Validation is shared by regular, URL, legacy and resumable uploads. */
    public function validateUpload(array $input): array
    {
        if (array_key_exists('expires_at', $input) && array_key_exists('expires_in', $input)) {
            throw new HttpError(422, '到期时间和有效时长只能选择一种');
        }
        $expires = null;
        if (array_key_exists('expires_at', $input)) $expires = self::absoluteExpiry($input['expires_at']);
        if (array_key_exists('expires_in', $input)) {
            $durations = ['none' => 0, '1h' => 3600, '1d' => 86400, '7d' => 604800, '30d' => 2592000, '1y' => 31536000];
            $value = $input['expires_in'];
            if (!is_string($value) || !array_key_exists($value, $durations)) throw new HttpError(422, '请选择有效的图片保留时长');
            $expires = $durations[$value] ? gmdate('Y-m-d\TH:i:s\Z', time() + $durations[$value]) : null;
        }
        $exif = $input['exif_mode'] ?? $this->preferences()['exif_preference'];
        if (!is_string($exif) || !in_array($exif, ['preserve','remove'], true)) throw new HttpError(422, '拍摄信息选项无效');
        $default = false;
        $q = $this->app->db->query("SELECT value FROM site_settings WHERE name='deduplicate_uploads'");
        $setting = $q->fetchColumn();
        if ($setting !== false) $default = json_decode($setting, true) === true;
        elseif (is_bool($this->app->config['policy']['deduplicate_uploads'] ?? null)) $default = $this->app->config['policy']['deduplicate_uploads'];
        return [
            'expires_at' => $expires,
            'sensitive' => array_key_exists('sensitive', $input) ? self::boolean($input['sensitive'], '敏感内容') : false,
            'exif_mode' => $exif,
            'is_panorama' => array_key_exists('is_panorama', $input) ? self::boolean($input['is_panorama'], '全景图片') : null,
            'deduplicate' => array_key_exists('deduplicate', $input) ? self::boolean($input['deduplicate'], '重复检测') : $default,
        ];
    }

    /** Editing cannot alter an existing file's metadata bytes; removal is an upload choice. */
    public function editFields(array $input, array $row): array
    {
        $fields = [];
        if (array_key_exists('sensitive', $input)) $fields['sensitive'] = (int) self::boolean($input['sensitive'], '敏感内容');
        if (array_key_exists('is_panorama', $input)) $fields['is_panorama'] = (int) self::boolean($input['is_panorama'], '全景图片');
        if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) {
            $fields['expires_at'] = $this->validateUpload($input)['expires_at'];
        }
        return $fields;
    }

    /** Explicitly read one existing original; never fetch originals while listing a wall. */
    public function refreshCaptureInfo(string $id): array
    {
        $actor = $this->app->requireUser();
        $q = $this->app->db->prepare('SELECT * FROM images WHERE id=?');
        $q->execute([$id]); $row = $q->fetch(); $q->closeCursor();
        if (!$row || !$this->app->imageVisible($row)
            || ($row['user_id'] !== $actor['id'] && !$this->app->isManager())) throw new HttpError(404, '未找到可读取拍摄信息的图片');
        if (($row['exif_mode'] ?? 'preserve') === 'remove') throw new HttpError(409, '该图片已选择移除拍摄信息');
        if (!in_array($row['mime'], ['image/jpeg','image/png','image/webp'], true)) throw new HttpError(422, '该格式尚不支持读取拍摄信息');
        AuthSession::rateLimit($this->app, 'capture-info-refresh', $actor['id'], 20, 60);
        $file = (new \Gallery\Storage\StorageManager($this->app))->materialize($row, 'original');
        try {
            $capture = ImageMetadata::read($file['path'], $row['mime']);
            if (!$capture['available']) throw new HttpError(422, '图片拍摄信息结构无效');
            $value = json_encode((object) $capture['exif'], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
            $capturedAt = ImageMetadata::normalizeCapturedAt($capture['exif']['captured_at'] ?? null);
            $q = $this->app->db->prepare("UPDATE images SET exif_json=?, captured_at=COALESCE(?, captured_at) WHERE id=? AND sha256=? AND exif_mode='preserve'");
            $q->execute([$value, $capturedAt, $id, $row['sha256']]);
            if ($q->rowCount() !== 1) throw new HttpError(409, '图片已变化，请刷新页面后重试');
            $row['exif_json'] = $value;
            if ($capturedAt !== null) {
                $row['captured_at'] = $capturedAt;
            }
            return $row;
        } finally {
            if ($file['temporary'] && is_file($file['path'])) @unlink($file['path']);
        }
    }

    /** Hiding sensitive discoveries does not grant or revoke access to a known URL. */
    public function discoveryAllowed(array $row, bool $discovery): bool
    {
        if (!$discovery || !(bool) ($row['sensitive'] ?? false) || ($row['user_id'] ?? null) === ($this->app->user['id'] ?? '__guest__')) return true;
        return $this->preferences()['sensitive_mode'] !== 'hide';
    }

    public function view(array $row): array
    {
        $exif = [];
        if (($row['exif_mode'] ?? 'preserve') === 'preserve' && is_string($row['exif_json'] ?? null)) {
            try { $decoded = json_decode($row['exif_json'], true, 8, JSON_THROW_ON_ERROR); }
            catch (\JsonException) { $decoded = []; }
            if (is_array($decoded) && !array_is_list($decoded)) {
                foreach (array_slice($decoded, 0, 24, true) as $name => $value) {
                    if (is_string($name) && in_array($name, self::EXIF_FIELDS, true)
                        && (is_string($value) || is_int($value) || is_float($value)) && mb_check_encoding((string) $value, 'UTF-8')) {
                        $exif[$name] = mb_substr((string) $value, 0, 240);
                    }
                }
            }
        }
        $sensitive = (bool) ($row['sensitive'] ?? false);
        return ['sensitive' => $sensitive, 'sensitive_blurred' => $sensitive && $this->preferences()['sensitive_mode'] !== 'show',
            'expires_at' => $row['expires_at'] ?? null, 'is_panorama' => (bool) ($row['is_panorama'] ?? false),
            'exif_mode' => $row['exif_mode'] ?? 'preserve', 'exif' => (object) $exif,
            'duplicate_reused' => (bool) ($row['duplicate_reused'] ?? false)];
    }
}
