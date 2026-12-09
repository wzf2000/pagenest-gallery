<?php
declare(strict_types=1);
namespace Gallery;

use GdImage;

/** Only re-encoded, administrator supplied branding may live in this directory. */
final class BrandAssets
{
    private const KINDS = ['watermark', 'logo', 'favicon'];
    private const MAX_BYTES = 2 * 1024 * 1024;
    private const MAX_PIXELS = 4_000_000;

    public function __construct(private readonly App $app) {}

    public function publicUrls(): array
    {
        $result = ['logo_url' => null, 'favicon_url' => null];
        foreach (['logo', 'favicon'] as $kind) {
            $asset = $this->descriptor($kind);
            if ($asset !== null) $result[$kind . '_url'] = $this->url($kind, $asset['sha256']);
        }
        return $result;
    }

    public function state(): array
    {
        $assets = [];
        foreach (self::KINDS as $kind) {
            $asset = $this->descriptor($kind);
            $assets[$kind] = $asset === null ? null : [
                'kind' => $kind, 'url' => $this->url($kind, $asset['sha256']),
                'width' => $asset['width'], 'height' => $asset['height'],
                'bytes' => $asset['bytes'], 'mime' => 'image/png',
            ];
        }
        $settings = (new MediaPolicy($this->app))->settings(false);
        return ['assets' => (object) $assets, 'watermark' => [
            'enabled' => $settings['watermark_enabled'], 'available' => $settings['watermark_available'],
            'opacity' => $settings['watermark_opacity'], 'position' => $settings['watermark_position'],
        ], 'server_limits' => ['source_bytes' => self::MAX_BYTES, 'source_pixels' => self::MAX_PIXELS,
            'watermark_max_dimension' => 1024, 'logo_max_dimension' => 1024, 'favicon_dimension' => 64,
            'supported_mimes' => ['image/png', 'image/jpeg']]];
    }

    public function upload(mixed $kind, array $file): void
    {
        $kind = $this->kind($kind);
        if ($kind === 'watermark') $this->app->requireFeature('watermarks');
        if (in_array($file['error'] ?? null, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) throw new HttpError(413, '品牌素材不能超过 2 MiB');
        if (($file['error'] ?? null) !== UPLOAD_ERR_OK || !is_string($file['tmp_name'] ?? null) || !is_uploaded_file($file['tmp_name'])) throw new HttpError(422, '请选择上传完成的品牌图片');
        $source = $file['tmp_name'];
        $bytes = filesize($source);
        if ($bytes === false || $bytes < 1 || $bytes > self::MAX_BYTES) throw new HttpError(413, '品牌素材不能超过 2 MiB');
        $mime = (new \finfo(FILEINFO_MIME_TYPE))->file($source);
        $info = @getimagesize($source);
        if (!in_array($mime, ['image/png', 'image/jpeg'], true) || !$info || ($info['mime'] ?? null) !== $mime) throw new HttpError(415, '品牌素材仅支持有效的 PNG 或 JPEG');
        [$width, $height] = $info;
        if ($width < 1 || $height < 1 || $width > intdiv(self::MAX_PIXELS, $height)) throw new HttpError(413, '品牌图片不能超过四百万像素');
        $image = @imagecreatefromstring((string) file_get_contents($source));
        if (!$image instanceof GdImage) throw new HttpError(415, '品牌图片无法解码');
        try {
            $metadata = ImageMetadata::read($source, $mime);
            $orientation = (int) ($metadata['orientation'] ?? 1);
            $flip = match ($orientation) { 2, 5, 7 => IMG_FLIP_HORIZONTAL, 4 => IMG_FLIP_VERTICAL, default => null };
            if ($flip !== null && !imageflip($image, $flip)) throw new \RuntimeException('Unable to orient brand image.');
            $angle = match ($orientation) { 3 => 180, 5, 8 => 90, 6, 7 => -90, default => 0 };
            if ($angle !== 0) {
                $rotated = imagerotate($image, $angle, imagecolorallocatealpha($image, 0, 0, 0, 127));
                if (!$rotated instanceof GdImage) throw new \RuntimeException('Unable to orient brand image.');
                imagesavealpha($rotated, true); imagedestroy($image); $image = $rotated;
            }
            $width = imagesx($image); $height = imagesy($image);
        } catch (\Throwable $error) { imagedestroy($image); throw new HttpError(415, '品牌图片的拍摄信息无效或方向处理失败'); }
        $target = null; $final = null; $committed = false; $temporary = null;
        $lock = null;
        try {
            $size = $kind === 'favicon' ? 64 : 1024;
            if ($kind === 'favicon') {
                $crop = min($width, $height); $sx = intdiv($width - $crop, 2); $sy = intdiv($height - $crop, 2);
                $sw = $sh = $crop; $tw = $th = 64;
            } else {
                $scale = min(1, $size / $width, $size / $height); $tw = max(1, (int) round($width * $scale)); $th = max(1, (int) round($height * $scale));
                $sx = $sy = 0; $sw = $width; $sh = $height;
            }
            $target = imagecreatetruecolor($tw, $th);
            if (!$target instanceof GdImage) throw new \RuntimeException('Unable to create brand image.');
            imagealphablending($target, false); imagesavealpha($target, true);
            imagefill($target, 0, 0, imagecolorallocatealpha($target, 0, 0, 0, 127));
            if (!imagecopyresampled($target, $image, 0, 0, $sx, $sy, $tw, $th, $sw, $sh)) throw new \RuntimeException('Unable to resize brand image.');
            $name = $kind . '-' . bin2hex(random_bytes(16)) . '.png';
            $final = $this->directory() . '/' . $name; $temporary = $final . '.pending';
            $handle = @fopen($temporary, 'x');
            if ($handle === false) throw new \RuntimeException('Unable to stage brand image.');
            fclose($handle); chmod($temporary, 0600);
            if (!imagepng($target, $temporary, 6) || filesize($temporary) > 5 * 1024 * 1024 || !rename($temporary, $final)) throw new \RuntimeException('Unable to save brand image.');
            $asset = ['file' => $name, 'sha256' => hash_file('sha256', $final), 'width' => $tw, 'height' => $th, 'bytes' => filesize($final)];
            $this->app->db->beginTransaction();
            try {
                // UploadService holds SQLite's writer before decoding a watermark;
                // keep the same DB -> asset-lock order during replacement.
                $this->app->db->exec('UPDATE site_settings SET name=name WHERE 0');
                $lock = $this->lock(LOCK_EX);
                $old = $this->raw($kind);
                $query = $this->app->db->prepare('INSERT INTO site_settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value');
                $query->execute(['brand.asset.' . $kind, json_encode($asset, JSON_THROW_ON_ERROR)]);
                $this->app->db->commit(); $committed = true;
            } catch (\Throwable $error) { if ($this->app->db->inTransaction()) $this->app->db->rollBack(); throw $error; }
            $this->removeOld($kind, $old['file'] ?? null);
        } finally {
            if ($target instanceof GdImage) imagedestroy($target);
            imagedestroy($image);
            if (is_string($temporary) && is_file($temporary)) unlink($temporary);
            if (!$committed && is_string($final) && is_file($final)) unlink($final);
            if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); }
        }
    }

    public function remove(mixed $kind): void
    {
        $kind = $this->kind($kind);
        if ($kind === 'watermark') $this->app->requireFeature('watermarks');
        $lock = null;
        try {
            $this->app->db->beginTransaction();
            try {
                $this->app->db->exec('UPDATE site_settings SET name=name WHERE 0');
                $lock = $this->lock(LOCK_EX);
                $old = $this->raw($kind);
                $query = $this->app->db->prepare('DELETE FROM site_settings WHERE name=?'); $query->execute(['brand.asset.' . $kind]);
                if ($kind === 'watermark') {
                    $query = $this->app->db->prepare("INSERT INTO site_settings(name,value) VALUES('watermark_enabled','false') ON CONFLICT(name) DO UPDATE SET value='false'"); $query->execute();
                }
                $this->app->db->commit();
            } catch (\Throwable $error) { if ($this->app->db->inTransaction()) $this->app->db->rollBack(); throw $error; }
            $this->removeOld($kind, $old['file'] ?? null);
        } finally { if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); } }
    }

    public function watermarkPath(): ?string
    {
        $asset = $this->descriptor('watermark');
        return $asset === null ? null : $this->directory(false) . '/' . $asset['file'];
    }

    /** Decode while holding the same lock used by replacements and removals. */
    public function watermarkImage(): ?GdImage
    {
        if ($this->raw('watermark') === null) return null;
        $lock = $this->lock(LOCK_SH);
        try {
            $path = $this->watermarkPath();
            if ($path === null) throw new HttpError(503, '水印文件暂不可用，请联系管理员');
            $image = @imagecreatefrompng($path);
            if (!$image instanceof GdImage) throw new HttpError(503, '水印文件无法解码');
            return $image;
        } finally { flock($lock, LOCK_UN); fclose($lock); }
    }

    public function stream(string $kind, bool $head): never
    {
        $kind = $this->kind($kind);
        if ($kind === 'watermark') { $this->app->requireFeature('watermarks'); $this->administrator(); }
        $lock = $this->lock(LOCK_SH); $handle = null;
        try {
            $asset = $this->descriptor($kind);
            if ($asset === null) throw new HttpError(404, '未找到该品牌素材');
            $path = $this->directory(false) . '/' . $asset['file'];
            $handle = @fopen($path, 'rb');
            if ($handle === false) throw new HttpError(404, '品牌素材暂不可用');
            // The opened inode survives replacement; slow clients must not hold
            // the asset lock while a writer is waiting to update settings.
            flock($lock, LOCK_UN); fclose($lock); $lock = null;
            $etag = '"' . $asset['sha256'] . '"';
            header('Content-Type: image/png'); header('X-Content-Type-Options: nosniff');
            header('Content-Disposition: inline; filename="' . $kind . '.png"');
            header('Cache-Control: ' . ($kind === 'watermark' ? 'private, no-store' : 'public, max-age=300, must-revalidate'));
            header('ETag: ' . $etag);
            if ($kind !== 'watermark' && ($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) { http_response_code(304); }
            else { header('Content-Length: ' . $asset['bytes']); if (!$head) fpassthru($handle); }
        } finally { if (is_resource($handle)) fclose($handle); if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); } }
        exit;
    }

    public function administrator(): void
    {
        $this->app->requireFeature('management');
        AuthSession::browser($this->app); Roles::requireAdmin($this->app);
    }

    private function url(string $kind, string $sha): string
    {
        return ($kind === 'watermark' ? '/api/manage/brand-assets/' : '/brand-assets/') . $kind . '?v=' . $sha;
    }

    private function descriptor(string $kind): ?array
    {
        $asset = $this->raw($kind);
        if ($asset === null || !$this->validName($kind, $asset['file'] ?? null) || !is_string($asset['sha256'] ?? null)
            || !preg_match('/^[a-f0-9]{64}$/D', $asset['sha256']) || !is_int($asset['width'] ?? null) || !is_int($asset['height'] ?? null)
            || $asset['width'] < 1 || $asset['height'] < 1 || $asset['width'] > 1024 || $asset['height'] > 1024
            || !is_int($asset['bytes'] ?? null) || $asset['bytes'] < 1 || $asset['bytes'] > 5 * 1024 * 1024) return null;
        $directory = $this->directory(false);
        $path = $directory . '/' . $asset['file']; $stat = @lstat($path);
        if (!$stat || ($stat['mode'] & 0170000) !== 0100000 || $stat['size'] !== $asset['bytes'] || is_link($path)
            || hash_file('sha256', $path) !== $asset['sha256']) return null;
        return $asset;
    }

    private function raw(string $kind): ?array
    {
        $query = $this->app->db->prepare('SELECT value FROM site_settings WHERE name=?'); $query->execute(['brand.asset.' . $kind]);
        $value = $query->fetchColumn();
        if (!is_string($value)) return null;
        try { $data = json_decode($value, true, 8, JSON_THROW_ON_ERROR); } catch (\JsonException) { return null; }
        return is_array($data) && !array_is_list($data) ? $data : null;
    }

    private function kind(mixed $kind): string
    {
        if (!is_string($kind) || !in_array($kind, self::KINDS, true)) throw new HttpError(422, '请选择水印、站点标志或网站图标');
        return $kind;
    }

    private function validName(string $kind, mixed $name): bool
    {
        return is_string($name) && (bool) preg_match('/^' . $kind . '-[a-f0-9]{32}\.png$/D', $name);
    }

    private function directory(bool $create = true): string
    {
        $directory = $this->app->config['var_dir'] . '/brand-assets';
        $public = rtrim($this->app->config['root_dir'], '/') . '/public';
        if ($directory === $public || str_starts_with($directory, $public . '/') || str_starts_with($directory, '/www/wwwroot/')) throw new \RuntimeException('Brand assets require private application storage.');
        if ($create && !is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) throw new \RuntimeException('Unable to create private brand directory.');
        if (is_link($directory) || (is_dir($directory) && (realpath($directory) !== $directory || ((fileperms($directory) ?: 0) & 0077) !== 0))) throw new \RuntimeException('Invalid private brand directory.');
        return $directory;
    }

    private function lock(int $mode)
    {
        $path = $this->directory() . '/brand.lock';
        if (is_link($path)) throw new \RuntimeException('Invalid private brand lock.');
        $handle = @fopen($path, 'c');
        if ($handle === false || !flock($handle, $mode)) throw new \RuntimeException('Unable to lock private brand assets.');
        chmod($path, 0600);
        return $handle;
    }

    private function removeOld(string $kind, mixed $name): void
    {
        if (!$this->validName($kind, $name)) return;
        $path = $this->directory(false) . '/' . $name;
        $stat = @lstat($path);
        if ($stat && ($stat['mode'] & 0170000) === 0100000 && !is_link($path)) @unlink($path);
    }
}
