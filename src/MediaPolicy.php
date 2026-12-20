<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;

/** Optional upload controls. Stored settings cannot change credentials or filesystem paths. */
final class MediaPolicy
{
    /** Per-request owner flags; one lookup per account when a wall is filtered. */
    private array $ownerFlags = [];

    public function __construct(private readonly App $app)
    {
    }

    private const SITE_LIMITS = ['name' => 120, 'home_title' => 200, 'home_description' => 2000, 'home_cta' => 80, 'home_mode' => 16, 'footer_text' => 500];

    /** Restrictions retained from migration apply before staff/owner previews. */
    public function contentVisible(array $row, bool $discovery = false): bool
    {
        if (!self::expiryVisible($row['expires_at'] ?? null)) return false;
        $id = $row['user_id'] ?? null;
        if ($id === null || $id === '') {
            return true;
        }
        if (!is_string($id)) {
            return false;
        }
        if (!array_key_exists($id, $this->ownerFlags)) {
            $query = $this->app->db->prepare('SELECT content_blocked FROM users WHERE id = ?');
            $query->execute([$id]);
            $this->ownerFlags[$id] = $query->fetch();
        }
        $owner = $this->ownerFlags[$id];
        return $owner !== false && (!(bool) $owner['content_blocked'] || (!$discovery && $this->app->isManager()));
    }

    /** Shared by the row ACL and SQL listings; SQLite's date parser is too lenient. */
    public static function expiryVisible(mixed $expires): bool
    {
        if ($expires === null) return true;
        if (!is_string($expires) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/D', $expires)) return false;
        try { $date = new \DateTimeImmutable($expires); } catch (\Throwable) { return false; }
        return $date->format('Y-m-d\TH:i:s') === substr($expires, 0, 19) && $date->getTimestamp() > time();
    }

    /** Hiding a profile does not change the visibility of its individual files. */
    public function profileVisible(array $user): bool
    {
        $owned = $this->app->user !== null && ($user['id'] ?? null) === $this->app->user['id'];
        return $owned || $this->app->isManager()
            || (!(bool) ($user['profile_private'] ?? false) && !(bool) ($user['content_blocked'] ?? false));
    }

    /** Server ceilings remain separate from administrator-selected effective limits. */
    public function uploadHardLimits(): array
    {
        $saved = $this->app->config['upload_hard_limits'] ?? [];
        $available = UploadService::supportedMimes();
        if (($this->app->features['video_uploads'] ?? false) && VideoService::available()) {
            array_push($available, 'video/mp4', 'video/quicktime', 'video/webm');
        }
        if (isset($saved['allowed_mimes']) && is_array($saved['allowed_mimes'])) {
            $available = array_values(array_intersect($available, $saved['allowed_mimes']));
        }
        return [
            'max_upload_bytes' => (int) ($saved['max_upload_bytes'] ?? $this->app->config['max_upload_bytes'] ?? 10 * 1024 * 1024),
            'max_pixels' => (int) ($saved['max_pixels'] ?? $this->app->config['max_pixels'] ?? 40_000_000),
            'max_batch' => (int) ($saved['max_batch'] ?? $this->app->config['max_batch'] ?? 10),
            'allowed_mimes' => $available,
        ];
    }

    /** Called once after opening the DB, before any upload parser or feature response. */
    public function applyUploadSettings(): void
    {
        $this->app->config['upload_hard_limits'] ??= $this->uploadHardLimits();
        $settings = $this->settings(false);
        foreach (['max_upload_bytes', 'max_pixels', 'max_batch'] as $name) {
            $this->app->config[$name] = $settings[$name];
        }
        $this->app->config['allowed_upload_mimes'] = $settings['allowed_mimes'];
    }

    public function settings(bool $withSite = true): array
    {
        $base = $this->app->config['policy'] ?? [];
        $hard = $this->uploadHardLimits();
        $settings = [
            'moderate_uploads' => (bool) ($base['moderate_uploads'] ?? false),
            'uploads_per_minute' => (int) ($base['uploads_per_minute'] ?? 0),
            'watermark_enabled' => (bool) ($base['watermark_enabled'] ?? false),
            'watermark_opacity' => max(0, min(100, (int) ($base['watermark_opacity'] ?? 70))),
            'watermark_position' => $base['watermark_position'] ?? 'bottom-right',
            'deduplicate_uploads' => (bool) ($base['deduplicate_uploads'] ?? false),
            'trash_retention_days' => max(1, min(3650, (int) ($base['trash_retention_days'] ?? 30))),
            'default_quota_bytes' => is_int($base['default_quota_bytes'] ?? null) && $base['default_quota_bytes'] >= 0 ? $base['default_quota_bytes'] : null,
            'registration_mode' => InviteCodes::registrationMode($this->app),
            'max_upload_bytes' => $hard['max_upload_bytes'],
            'max_pixels' => $hard['max_pixels'],
            'max_batch' => $hard['max_batch'],
            'allowed_mimes' => $hard['allowed_mimes'],
        ];
        foreach ($this->app->db->query('SELECT name, value FROM site_settings')->fetchAll() as $row) {
            if ($row['name'] === 'default_quota_bytes') {
                $value = json_decode($row['value'], true);
                if ($value === null || (is_int($value) && $value >= 0)) {
                    $settings['default_quota_bytes'] = $value === null ? null : min(StorageQuota::MAX_QUOTA_BYTES, $value);
                }
                continue;
            }
            if (array_key_exists($row['name'], $settings)) {
                $value = json_decode($row['value'], true);
                if (gettype($value) === gettype($settings[$row['name']])) {
                    $settings[$row['name']] = $value;
                }
            }
        }
        // A stale or manually edited stored setting cannot raise server limits.
        foreach (['max_upload_bytes', 'max_pixels', 'max_batch'] as $name) {
            $settings[$name] = max(1, min($hard[$name], $settings[$name]));
        }
        $settings['trash_retention_days'] = max(1, min(3650, (int) $settings['trash_retention_days']));
        $settings['allowed_mimes'] = array_values(array_intersect($hard['allowed_mimes'], array_filter($settings['allowed_mimes'], 'is_string')));
        $settings['watermark_opacity'] = max(0, min(100, $settings['watermark_opacity']));
        if (!in_array($settings['watermark_position'], ['top-left','top-right','bottom-left','bottom-right','center'], true)) $settings['watermark_position'] = 'bottom-right';
        $settings['upload_hard_limits'] = $hard;
        $settings['watermark_available'] = $this->watermarkPath() !== null;
        if ($withSite) {
            $settings['site'] = array_intersect_key($this->app->publicSite(), self::SITE_LIMITS);
            $settings['site']['footer_text'] ??= '';
        }
        return $settings;
    }

    public function updateSettings(array $input): array
    {
        Roles::requireAdmin($this->app);
        $uploadFields = ['deduplicate_uploads', 'max_upload_bytes', 'max_pixels', 'max_batch', 'allowed_mimes'];
        $governanceFields = ['trash_retention_days', 'default_quota_bytes', 'registration_mode'];
        if ($input === [] || array_diff(array_keys($input), array_merge(['moderate_uploads', 'uploads_per_minute', 'watermark_enabled', 'watermark_opacity', 'watermark_position', 'site'], $uploadFields, $governanceFields)) !== []) {
            throw new HttpError(422, '只可修改上传策略、治理配置或指定的站点展示字段');
        }
        $siteFields = array_key_exists('site', $input) ? $this->siteFields($input['site']) : [];
        $hard = $this->uploadHardLimits();
        foreach ($input as $name => $value) {
            if ($name === 'site') continue;
            if ($name === 'trash_retention_days') {
                $this->app->requireFeature('trash');
                if (!is_int($value) || $value < 1 || $value > 3650) {
                    throw new HttpError(422, '回收站保留天数需为 1–3650 的整数');
                }
            } elseif ($name === 'default_quota_bytes') {
                $this->app->requireFeature('accounts');
                if ($value !== null && (!is_int($value) || $value < 0 || $value > StorageQuota::MAX_QUOTA_BYTES)) {
                    throw new HttpError(422, '默认存储配额需为不小于 0 的字节整数，或设为 null 表示不限制');
                }
            } elseif ($name === 'registration_mode') {
                $this->app->requireFeature('accounts');
                InviteCodes::validateMode($value);
            } elseif (in_array($name, $uploadFields, true)) {
                $this->app->requireFeature('uploads');
                if ($name === 'deduplicate_uploads') {
                    if (!is_bool($value)) throw new HttpError(422, '重复检测开关必须为布尔值');
                } elseif ($name === 'allowed_mimes') {
                    if (!is_array($value) || !array_is_list($value) || $value === []
                        || count(array_filter($value, 'is_string')) !== count($value)
                        || count(array_unique($value, SORT_REGULAR)) !== count($value)
                        || array_diff($value, $hard['allowed_mimes']) !== []) {
                        throw new HttpError(422, '请至少选择一种服务器支持的上传格式');
                    }
                } elseif (!is_int($value) || $value < 1 || $value > $hard[$name]) {
                    throw new HttpError(422, '上传限制必须为正整数，且不得超过服务器上限');
                }
            } elseif ($name === 'watermark_opacity' || $name === 'watermark_position') {
                $this->app->requireFeature('watermarks');
                if ($name === 'watermark_opacity' ? (!is_int($value) || $value < 0 || $value > 100)
                    : (!is_string($value) || !in_array($value, ['top-left','top-right','bottom-left','bottom-right','center'], true))) {
                    throw new HttpError(422, '水印透明度或位置无效');
                }
            } elseif ($name === 'uploads_per_minute') {
                $this->app->requireFeature('upload_limits');
                if (!is_int($value) || $value < 0 || $value > 100_000) {
                    throw new HttpError(422, '每分钟上传上限需为 0–100000 的整数，0 为不限制');
                }
            } else {
                $this->app->requireFeature($name === 'moderate_uploads' ? 'moderation' : 'watermarks');
                if (!is_bool($value)) throw new HttpError(422, '开关值必须为布尔值');
            }
            if ($name === 'watermark_enabled' && $value && $this->watermarkPath() === null) {
                throw new HttpError(422, '请先上传有效的水印图片，或在服务器配置 PNG 水印');
            }
        }
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
            foreach ($input as $name => $value) {
                if ($name === 'site') continue;
                $settingKey = $name === 'registration_mode' ? 'auth.registration_mode' : $name;
                $query->execute([$settingKey, json_encode($value, JSON_THROW_ON_ERROR)]);
            }
            foreach ($siteFields as $name => $value) $query->execute(['site.' . $name, json_encode($value, JSON_THROW_ON_ERROR)]);
            AuditLog::record($this->app, 'settings.update', 'site_settings', 'policy', [
                'fields' => array_keys($input),
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) $this->app->db->rollBack();
            throw $error;
        }
        return $this->settings();
    }

    private function siteFields(mixed $input): array
    {
        if (!is_array($input) || $input === [] || array_is_list($input) || array_diff(array_keys($input), array_keys(self::SITE_LIMITS)) !== []) {
            throw new HttpError(422, '站点展示只支持名称、首页文案、布局和页脚文字');
        }
        $fields = [];
        foreach ($input as $name => $value) {
            $controls = in_array($name, ['home_description', 'footer_text'], true) ? '/(?![\t\r\n])\p{Cc}/u' : '/\p{Cc}/u';
            if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || mb_strlen($value, 'UTF-8') > self::SITE_LIMITS[$name] || preg_match($controls, $value)) {
                throw new HttpError(422, '站点展示文字格式或长度无效');
            }
            $value = trim($value);
            if ($name === 'home_mode' && !in_array($value, ['landing', 'split', 'gallery', 'upload'], true)) {
                throw new HttpError(422, '首页布局类型无效');
            }
            if (in_array($name, ['name', 'home_title', 'home_cta'], true) && $value === '') {
                throw new HttpError(422, '站点名称、首页标题和按钮文字不能为空');
            }
            $fields[$name] = $value;
        }
        return $fields;
    }

    public function checkRequest(): void
    {
        (new NetworkPolicy($this->app))->checkRequest();
    }

    public function beforeUpload(int $count): void
    {
        if ($count < 1 || $count > $this->app->config['max_batch']) {
            throw new HttpError(422, '上传数量无效');
        }
        if (!($this->app->features['upload_limits'] ?? false)) {
            return;
        }
        $maximum = $this->settings(false)['uploads_per_minute'];
        if ($maximum === 0 || Roles::current($this->app) === 'admin') {
            (new NetworkPolicy($this->app))->consume('upload', $count);
            return;
        }
        // Reserve both the IP-wide quota and the account-wide quota in one
        // transaction. Switching accounts or source addresses cannot grant a
        // second allowance, and a rejected batch consumes neither reservation.
        $minute = intdiv(time(), 60);
        $identities = ['ip:' . (new ClientAddress($this->app))->get()];
        if ($this->app->user !== null) {
            $identities[] = 'user:' . $this->app->user['id'];
        }
        $ownedTransaction = !$this->app->db->inTransaction();
        if ($ownedTransaction) {
            $this->app->db->exec('BEGIN IMMEDIATE');
        }
        try {
            (new NetworkPolicy($this->app))->consume('upload', $count);
            $query = $this->app->db->prepare(<<<'SQL'
INSERT INTO rate_limits(bucket,attempts,window_start) SELECT ?,?,? WHERE CAST(? AS INTEGER) <= CAST(? AS INTEGER)
ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+excluded.attempts WHERE attempts+excluded.attempts <= CAST(? AS INTEGER)
SQL);
            foreach ($identities as $identity) {
                $bucket = 'upload-minute:' . hash('sha256', $identity . "\0" . $minute);
                $query->execute([$bucket, $count, $minute * 60, $count, $maximum, $maximum]);
                if ($query->rowCount() !== 1) {
                    header('Retry-After: ' . (60 - time() % 60));
                    throw new HttpError(429, '本分钟上传数量已达上限，请稍后重试');
                }
            }
            if ($ownedTransaction) {
                $this->app->db->exec('COMMIT');
            }
        } catch (\Throwable $error) {
            if ($ownedTransaction) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }
        // Keep only short-lived upload buckets; authentication buckets retain
        // their own independent policies.
        $query = $this->app->db->prepare("DELETE FROM rate_limits WHERE bucket LIKE 'upload-minute:%' AND window_start < ?");
        $query->execute([($minute - 2) * 60]);
    }

    public function fieldsForUpload(): array
    {
        $pending = ($this->app->features['moderation'] ?? false)
            && $this->settings(false)['moderate_uploads'] && Roles::current($this->app) !== 'admin';
        return ['moderation_status' => $pending ? 'pending' : 'approved'];
    }

    /** Applies to display derivatives; the byte-for-byte original remains unchanged. */
    public function applyWatermark(GdImage $image): void
    {
        if (!($this->app->features['watermarks'] ?? false) || !$this->settings(false)['watermark_enabled']) {
            return;
        }
        $path = $this->watermarkPath();
        if ($path === null) {
            throw new HttpError(503, '水印文件暂不可用，请联系管理员');
        }
        $mark = (new BrandAssets($this->app))->watermarkImage() ?? @imagecreatefrompng($path);
        if (!$mark instanceof GdImage) {
            throw new HttpError(503, '水印文件无法解码');
        }
        try {
            $width = imagesx($image);
            $height = imagesy($image);
            $scale = min(1, $width * 0.25 / imagesx($mark), $height * 0.25 / imagesy($mark));
            $mw = max(1, (int) floor(imagesx($mark) * $scale));
            $mh = max(1, (int) floor(imagesy($mark) * $scale));
            $scaled = imagecreatetruecolor($mw, $mh);
            if (!$scaled instanceof GdImage) {
                throw new \RuntimeException('Unable to allocate watermark.');
            }
            try {
                imagealphablending($scaled, false);
                imagesavealpha($scaled, true);
                imagefill($scaled, 0, 0, imagecolorallocatealpha($scaled, 0, 0, 0, 127));
                imagecopyresampled($scaled, $mark, 0, 0, 0, 0, $mw, $mh, imagesx($mark), imagesy($mark));
                $opacity = max(0, min(100, (int) $this->settings(false)['watermark_opacity'])) / 100;
                for ($y = 0; $y < $mh; $y++) {
                    for ($x = 0; $x < $mw; $x++) {
                        $pixel = imagecolorat($scaled, $x, $y);
                        $alpha = (int) round(127 - (127 - (($pixel >> 24) & 127)) * $opacity);
                        imagesetpixel($scaled, $x, $y, imagecolorallocatealpha($scaled, ($pixel >> 16) & 255, ($pixel >> 8) & 255, $pixel & 255, $alpha));
                    }
                }
                $margin = min(16, (int) floor(min($width, $height) * 0.03));
                $position = $this->settings(false)['watermark_position'];
                $x = str_ends_with($position, 'left') ? $margin : $width - $mw - $margin;
                $y = str_starts_with($position, 'top') ? $margin : $height - $mh - $margin;
                if ($position === 'center') {
                    $x = intdiv($width - $mw, 2);
                    $y = intdiv($height - $mh, 2);
                }
                imagealphablending($image, true);
                if (!imagecopy($image, $scaled, max(0, $x), max(0, $y), 0, 0, $mw, $mh)) {
                    throw new \RuntimeException('Unable to apply watermark.');
                }
            } finally {
                imagedestroy($scaled);
            }
        } finally {
            imagedestroy($mark);
        }
    }

    private function watermarkPath(): ?string
    {
        // A managed, re-encoded upload has priority; web requests never choose
        // arbitrary server paths or remote watermarks.
        $managed = (new BrandAssets($this->app))->watermarkPath();
        if ($managed !== null) return $managed;
        $path = $this->app->config['policy']['watermark_path'] ?? '';
        if (!is_string($path) || $path === '' || !is_file($path) || !is_readable($path) || filesize($path) > 5 * 1024 * 1024) {
            return null;
        }
        $info = @getimagesize($path);
        return $info !== false && ($info['mime'] ?? '') === 'image/png' && $info[0] > 0 && $info[1] > 0 && $info[0] <= intdiv(2_000_000, $info[1]) ? $path : null;
    }

    public static function address(): string
    {
        $ip = $_SERVER['REMOTE_ADDR'] ?? '';
        return filter_var($ip, FILTER_VALIDATE_IP) !== false ? (inet_ntop(inet_pton($ip)) ?: $ip) : 'unknown';
    }
}
