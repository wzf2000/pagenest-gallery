<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;

/** Re-encoded new branding and validated migrated raster assets. */
final class ProfileMedia
{
    public function __construct(private readonly App $app)
    {
    }

    public function urls(array $user): array
    {
        $result = ['avatar_url' => null, 'cover_url' => null];
        if (!($this->app->features['profile_media'] ?? false) || empty($user['id'])) {
            return $result;
        }
        if (!array_key_exists('avatar_path', $user) || !array_key_exists('cover_path', $user)
            || !array_key_exists('profile_private', $user) || !array_key_exists('content_blocked', $user)) {
            $query = $this->app->db->prepare('SELECT avatar_path, cover_path, profile_private, content_blocked FROM users WHERE id = ?');
            $query->execute([$user['id']]);
            $user += $query->fetch() ?: [];
        }
        if (!(new MediaPolicy($this->app))->profileVisible($user)) {
            return $result;
        }
        foreach (['avatar', 'cover'] as $kind) {
            $name = $user[$kind . '_path'] ?? null;
            if (is_string($name) && $this->validName($name, (string) $user['id'], $kind)) {
                $result[$kind . '_url'] = $this->app->baseUrl() . '/profile-media/' . $user['id'] . '/' . $kind;
            }
        }
        return $result;
    }

    public function stream(string $id, string $kind, bool $head): never
    {
        $kind = $this->kind($kind);
        $this->app->requireFeature('accounts');
        $this->app->requireFeature('profile_media');
        if ($this->app->config['site']['private'] && $this->app->user === null) {
            throw new HttpError(404, '未找到该资料图片');
        }
        $query = $this->app->db->prepare('SELECT id, ' . $kind . '_path, profile_private, content_blocked FROM users WHERE id = ?');
        $query->execute([$id]);
        $user = $query->fetch();
        $name = $user[$kind . '_path'] ?? null;
        if (!$user || !(new MediaPolicy($this->app))->profileVisible($user)
            || !is_string($name) || !$this->validName($name, $id, $kind)) {
            throw new HttpError(404, '未找到该资料图片');
        }
        $path = $this->directory() . '/' . $name;
        $before = @lstat($path);
        if (!$before || ($before['mode'] & 0170000) !== 0100000 || is_link($this->directory())) {
            throw new HttpError(404, '未找到该资料图片');
        }
        $file = @fopen($path, 'rb');
        if ($file === false) {
            throw new HttpError(404, '未找到该资料图片');
        }
        try {
            $stat = fstat($file);
            if (!$stat || $stat['size'] < 1 || ($stat['mode'] & 0170000) !== 0100000
                || $stat['dev'] !== $before['dev'] || $stat['ino'] !== $before['ino']) {
                throw new HttpError(404, '未找到该资料图片');
            }
            $extension = pathinfo($name, PATHINFO_EXTENSION);
            $expected = ['jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'png' => 'image/png',
                'gif' => 'image/gif', 'webp' => 'image/webp', 'bmp' => 'image/bmp'][$extension] ?? null;
            $info = @getimagesize($path);
            $mime = (new \finfo(FILEINFO_MIME_TYPE))->file($path);
            $mime = $mime === 'image/x-ms-bmp' ? 'image/bmp' : $mime;
            if ($expected === null || !$info || ($info['mime'] ?? null) !== $expected || $mime !== $expected) {
                throw new HttpError(404, '未找到该资料图片');
            }
            header('Content-Type: ' . $expected);
            header('Content-Length: ' . $stat['size']);
            header('Cache-Control: private, no-store');
            header('Content-Disposition: inline; filename="' . $kind . '.' . $extension . '"');
            if (!$head) {
                fpassthru($file);
            }
        } finally {
            fclose($file);
        }
        exit;
    }

    public function upload(string $kind, array $file): void
    {
        $kind = $this->kind($kind);
        if (in_array($file['error'] ?? null, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
            throw new HttpError(413, '资料图片不能超过 5 MiB');
        }
        if (!is_int($file['error'] ?? null) || $file['error'] !== UPLOAD_ERR_OK || !is_string($file['tmp_name'] ?? null)
            || !is_uploaded_file($file['tmp_name'])) {
            throw new HttpError(422, '请选择上传完成的资料图片');
        }
        $path = $file['tmp_name'];
        $size = filesize($path);
        if ($size === false || $size < 1 || $size > 5 * 1024 * 1024) {
            throw new HttpError(413, '资料图片不能超过 5 MiB');
        }
        $mime = (new \finfo(FILEINFO_MIME_TYPE))->file($path);
        $info = @getimagesize($path);
        if (!in_array($mime, ['image/jpeg', 'image/png', 'image/webp'], true) || !$info || ($info['mime'] ?? null) !== $mime) {
            throw new HttpError(415, '资料图片仅支持有效的 JPEG、PNG 或 WebP');
        }
        if ($info[0] < 1 || $info[1] < 1 || $info[0] > intdiv(16_000_000, $info[1])) {
            throw new HttpError(413, '资料图片不能超过 1600 万像素');
        }
        $bytes = file_get_contents($path);
        $image = $bytes === false ? false : @imagecreatefromstring($bytes);
        unset($bytes);
        if (!$image instanceof GdImage) {
            throw new HttpError(415, '无法解码资料图片');
        }
        $directory = $this->directory();
        if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
            imagedestroy($image);
            throw new \RuntimeException('Unable to create profile media directory.');
        }
        $id = $this->app->requireUser()['id'];
        $name = $id . '-' . $kind . '-' . bin2hex(random_bytes(16)) . '.png';
        $final = $directory . '/' . $name;
        $temporary = tempnam($directory, '.incoming-');
        if ($temporary === false) {
            imagedestroy($image);
            throw new \RuntimeException('Unable to create profile media file.');
        }
        $target = null;
        $committed = false;
        try {
            $image = $this->orient($image, $path, $mime);
            $width = imagesx($image);
            $height = imagesy($image);
            if ($kind === 'avatar') {
                $targetWidth = $targetHeight = 256;
                $sourceWidth = $sourceHeight = min($width, $height);
                $sourceX = intdiv($width - $sourceWidth, 2);
                $sourceY = intdiv($height - $sourceHeight, 2);
            } else {
                $scale = min(1, 1600 / $width, 900 / $height);
                $targetWidth = max(1, (int) round($width * $scale));
                $targetHeight = max(1, (int) round($height * $scale));
                $sourceWidth = $width;
                $sourceHeight = $height;
                $sourceX = $sourceY = 0;
            }
            $target = imagecreatetruecolor($targetWidth, $targetHeight);
            if (!$target instanceof GdImage) {
                throw new \RuntimeException('Unable to create profile image.');
            }
            imagealphablending($target, false);
            imagesavealpha($target, true);
            imagefill($target, 0, 0, imagecolorallocatealpha($target, 0, 0, 0, 127));
            if (!imagecopyresampled($target, $image, 0, 0, $sourceX, $sourceY, $targetWidth, $targetHeight, $sourceWidth, $sourceHeight)
                || !imagepng($target, $temporary, 6) || !rename($temporary, $final)) {
                throw new \RuntimeException('Unable to save profile image.');
            }
            $this->app->db->beginTransaction();
            try {
                $query = $this->app->db->prepare('SELECT ' . $kind . '_path FROM users WHERE id = ?');
                $query->execute([$id]);
                $old = $query->fetchColumn();
                $query = $this->app->db->prepare('UPDATE users SET ' . $kind . '_path = ? WHERE id = ?');
                $query->execute([$name, $id]);
                if ($query->rowCount() !== 1) {
                    throw new HttpError(401, '请重新登录');
                }
                $this->app->db->commit();
                $committed = true;
            } catch (\Throwable $error) {
                if ($this->app->db->inTransaction()) {
                    $this->app->db->rollBack();
                }
                throw $error;
            }
            $this->removeOld($old, $id, $kind);
        } finally {
            imagedestroy($image);
            if ($target instanceof GdImage) {
                imagedestroy($target);
            }
            if (is_file($temporary)) {
                unlink($temporary);
            }
            if (!$committed && is_file($final)) {
                unlink($final);
            }
        }
    }

    public function remove(string $kind): void
    {
        $kind = $this->kind($kind);
        $id = $this->app->requireUser()['id'];
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('SELECT ' . $kind . '_path FROM users WHERE id = ?');
            $query->execute([$id]);
            $old = $query->fetchColumn();
            $query = $this->app->db->prepare('UPDATE users SET ' . $kind . '_path = NULL WHERE id = ?');
            $query->execute([$id]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->removeOld($old, $id, $kind);
    }

    private function kind(mixed $kind): string
    {
        if (!is_string($kind) || !in_array($kind, ['avatar', 'cover'], true)) {
            throw new HttpError(422, '资料图片类型需为头像或背景');
        }
        return $kind;
    }

    private function directory(): string
    {
        return $this->app->config['var_dir'] . '/profile-media';
    }

    private function validName(string $name, string $id, string $kind): bool
    {
        return (bool) preg_match('/^' . preg_quote($id . '-' . $kind . '-', '/') . '[a-f0-9]{32}\.(?:jpg|jpeg|png|gif|webp|bmp)$/D', $name);
    }

    private function removeOld(mixed $name, string $id, string $kind): void
    {
        if (is_string($name) && $this->validName($name, $id, $kind)) {
            $path = $this->directory() . '/' . $name;
            if (is_file($path) && !unlink($path)) {
                error_log('Gallery: old profile media cleanup failed.');
            }
        }
    }

    private function orient(GdImage $image, string $path, string $mime): GdImage
    {
        $orientation = 1;
        if ($mime === 'image/jpeg' && function_exists('exif_read_data')) {
            $metadata = @exif_read_data($path, 'IFD0', true, false);
            $orientation = (int) ($metadata['IFD0']['Orientation'] ?? 1);
        }
        $flip = match ($orientation) { 2, 5, 7 => IMG_FLIP_HORIZONTAL, 4 => IMG_FLIP_VERTICAL, default => null };
        if ($flip !== null && !imageflip($image, $flip)) {
            throw new \RuntimeException('Unable to orient profile image.');
        }
        $angle = match ($orientation) { 3 => 180, 5, 8 => 90, 6, 7 => -90, default => 0 };
        if ($angle !== 0) {
            $rotated = imagerotate($image, $angle, 0);
            if (!$rotated instanceof GdImage) {
                throw new \RuntimeException('Unable to orient profile image.');
            }
            imagedestroy($image);
            return $rotated;
        }
        return $image;
    }
}
