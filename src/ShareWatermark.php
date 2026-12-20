<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;

/**
 * Non-destructive on-the-fly GD watermark renderer for /s/:token/media/:id/medium.
 * Never mutates stored original or derivative bytes; stores bounded cache in var_dir/cache/wm/.
 */
final class ShareWatermark
{
    public const MODES = ['none', 'corner', 'tiled'];
    public const MAX_TEXT_LENGTH = 48;
    public const CACHE_SUBDIR = 'cache/wm';
    public const MAX_CACHE_FILES = 250;
    public const MAX_CACHE_BYTES = 134217728; // 128 MiB
    public const CACHE_TTL_SECONDS = 1209600; // 14 days
    private const CACHE_VERSION = 'v1';

    private const CJK_FONTS = [
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
        '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
        '/System/Library/Fonts/PingFang.ttc',
        '/System/Library/Fonts/STHeiti Light.ttc',
    ];

    private const ASCII_FONTS = [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
        '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
        '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
        '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
        '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
        '/System/Library/Fonts/Supplemental/Arial.ttf',
    ];

    public static function validateMode(App $app, mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::MODES, true)) {
            throw new HttpError(422, '水印模式必须为 none、corner 或 tiled');
        }
        if ($value !== 'none' && !($app->features['watermarks'] ?? false)) {
            throw new HttpError(403, '水印功能已关闭');
        }
        return $value;
    }

    public static function validateText(mixed $value): string
    {
        if ($value === null) {
            return '';
        }
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8')) {
            throw new HttpError(422, '水印文字格式无效');
        }
        $clean = trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $value));
        if (mb_strlen($clean, 'UTF-8') > self::MAX_TEXT_LENGTH) {
            throw new HttpError(422, '水印文字不能超过 ' . self::MAX_TEXT_LENGTH . ' 个字符');
        }
        return $clean;
    }

    public static function supportsMime(string $mime): bool
    {
        return in_array(strtolower(trim($mime)), ['image/jpeg', 'image/png', 'image/webp'], true);
    }

    public static function effectiveText(App $app, string $customText): string
    {
        $trimmed = trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $customText));
        if ($trimmed !== '') {
            return mb_substr($trimmed, 0, self::MAX_TEXT_LENGTH, 'UTF-8');
        }
        $siteName = self::configuredSiteName($app);
        return $siteName !== '' ? mb_substr($siteName, 0, self::MAX_TEXT_LENGTH, 'UTF-8') : 'PREVIEW';
    }

    /** Returns cache key info without decoding or mutating source media. */
    public static function cacheDescriptor(App $app, array $image, string $mode, string $customText): array
    {
        $text = self::effectiveText($app, $customText);
        $useWebp = function_exists('imagewebp');
        $ext = $useWebp ? 'webp' : 'png';
        $mime = $useWebp ? 'image/webp' : 'image/png';
        $sha = (string) ($image['sha256'] ?? '');
        if ($sha === '') {
            $sha = (string) ($image['id'] ?? '') . ':' . (string) ($image['size'] ?? '');
        }
        $hash = hash('sha256', $sha . '|' . $mode . '|' . $text . '|' . self::CACHE_VERSION);
        $cacheDir = self::cacheDirPath($app->config['var_dir']);
        return [
            'hash' => $hash,
            'ext' => $ext,
            'mime' => $mime,
            'text' => $text,
            'etag' => '"' . $hash . '"',
            'dir' => $cacheDir,
            'path' => $cacheDir . '/' . $hash . '.' . $ext,
        ];
    }

    /** Looks up a ready cache file for fast conditional 304 / cache-hit serving. */
    public static function lookupCache(array $descriptor): ?array
    {
        $path = $descriptor['path'];
        if (!is_file($path) || is_link($path)) {
            return null;
        }
        $size = @filesize($path);
        if (!is_int($size) || $size <= 0) {
            return null;
        }
        $mtime = @filemtime($path);
        if (is_int($mtime) && (time() - $mtime) >= 3600) {
            @touch($path);
        }
        return [
            'path' => $path,
            'size' => $size,
            'mime' => $descriptor['mime'],
            'ext' => $descriptor['ext'],
            'etag' => $descriptor['etag'],
            'cache_hit' => true,
        ];
    }

    /**
     * Renders watermarked derivative into var_dir/cache/wm/ atomically and returns metadata.
     * Caller owns cleanup of $sourcePath when it is a temporary remote download.
     */
    public static function render(array $descriptor, string $mode, string $sourcePath): array
    {
        if (!in_array($mode, ['corner', 'tiled'], true)) {
            throw new \InvalidArgumentException('Invalid watermark mode.');
        }
        $cached = self::lookupCache($descriptor);
        if ($cached !== null) {
            return $cached;
        }
        if (!extension_loaded('gd')) {
            throw new HttpError(503, '服务端缺少 GD 图像扩展，无法渲染动态水印');
        }
        $cacheDir = self::ensureCacheDir($descriptor['dir']);
        $raw = @file_get_contents($sourcePath);
        if (!is_string($raw) || $raw === '') {
            throw new HttpError(404, '图片文件暂不可用');
        }
        $im = @imagecreatefromstring($raw);
        if (!$im instanceof GdImage) {
            throw new HttpError(503, '预览图无法解码');
        }
        $tmpPath = null;
        try {
            if (!imageistruecolor($im)) {
                imagepalettetotruecolor($im);
            }
            imagealphablending($im, true);
            imagesavealpha($im, true);

            $fontPath = null;
            $text = self::resolveRenderableText($descriptor['text'], $fontPath);
            if ($mode === 'corner') {
                self::drawCornerBadge($im, $text, $fontPath);
            } else {
                self::drawTiledWatermark($im, $text, $fontPath);
            }

            $ext = $descriptor['ext'];
            $tmpPath = $cacheDir . '/.tmp-' . bin2hex(random_bytes(8)) . '.' . $ext;
            $ok = $ext === 'webp'
                ? imagewebp($im, $tmpPath, 86)
                : imagepng($im, $tmpPath, 6);
            if (!$ok || !is_file($tmpPath)) {
                throw new \RuntimeException('Unable to write watermarked image cache.');
            }
            @chmod($tmpPath, 0600);
            if (!@rename($tmpPath, $descriptor['path'])) {
                throw new \RuntimeException('Unable to commit watermarked image cache.');
            }
            $tmpPath = null;
            self::evictIfNeeded($cacheDir);
            $size = @filesize($descriptor['path']);
            if (!is_int($size) || $size <= 0) {
                throw new \RuntimeException('Watermarked image cache is empty.');
            }
            return [
                'path' => $descriptor['path'],
                'size' => $size,
                'mime' => $descriptor['mime'],
                'ext' => $ext,
                'etag' => $descriptor['etag'],
                'cache_hit' => false,
            ];
        } finally {
            imagedestroy($im);
            if ($tmpPath !== null && is_file($tmpPath)) {
                @unlink($tmpPath);
            }
        }
    }

    /** Purges expired watermark cache files older than 14 days (used by MediaExpiry). */
    public static function purgeExpiredCache(string $varDir, bool $execute = false): int
    {
        $dir = self::cacheDirPath($varDir);
        if (!is_dir($dir) || is_link($dir)) {
            return 0;
        }
        $cutoff = time() - self::CACHE_TTL_SECONDS;
        $entries = @scandir($dir);
        if (!is_array($entries)) {
            return 0;
        }
        $count = 0;
        foreach ($entries as $name) {
            if ($name === '.' || $name === '..' || str_starts_with($name, '.')) {
                continue;
            }
            if (!preg_match('/^[a-f0-9]{64}\.(?:webp|png)$/D', $name)) {
                continue;
            }
            $file = $dir . '/' . $name;
            if (is_link($file) || !is_file($file)) {
                continue;
            }
            $mtime = @filemtime($file);
            if (is_int($mtime) && $mtime <= $cutoff) {
                if (!$execute || @unlink($file)) {
                    ++$count;
                }
            }
        }
        return $count;
    }

    public static function etagMatches(string $header, string $etag): bool
    {
        $trimmed = trim($header);
        if ($trimmed === '') {
            return false;
        }
        if ($trimmed === '*') {
            return true;
        }
        $canonical = static fn (string $tag): string => str_starts_with($tag, 'W/') ? trim(substr($tag, 2)) : $tag;
        $target = $canonical($etag);
        foreach (explode(',', $trimmed) as $candidate) {
            if ($canonical(trim($candidate)) === $target) {
                return true;
            }
        }
        return false;
    }

    private static function drawCornerBadge(GdImage $im, string $text, ?string $fontPath): void
    {
        $width = imagesx($im);
        $height = imagesy($im);
        $minDim = max(1, min($width, $height));
        $stamp = self::buildTextStamp($text, $fontPath, max(10, min(28, (int) round($minDim * 0.042))), 248, 250, 248, 12, 0, 0, 0, 72);
        try {
            $sw = imagesx($stamp);
            $sh = imagesy($stamp);
            $maxLabelW = max(16, (int) round($width * 0.72));
            $maxLabelH = max(10, (int) round($height * 0.25));
            $scale = min(1.0, $maxLabelW / max(1, $sw), $maxLabelH / max(1, $sh));
            $tw = max(1, (int) round($sw * $scale));
            $th = max(1, (int) round($sh * $scale));

            $padX = max(4, min(18, (int) round($th * 0.55)));
            $padY = max(2, min(10, (int) round($th * 0.32)));
            $margin = max(2, min(24, (int) round($minDim * 0.03)));

            $boxW = min($width - max(0, $margin * 2), $tw + $padX * 2);
            $boxH = min($height - max(0, $margin * 2), $th + $padY * 2);
            if ($boxW < 4 || $boxH < 4) {
                $boxW = $width;
                $boxH = $height;
                $x1 = 0;
                $y1 = 0;
            } else {
                $x1 = max(0, $width - $boxW - $margin);
                $y1 = max(0, $height - $boxH - $margin);
            }
            $x2 = min($width - 1, $x1 + $boxW - 1);
            $y2 = min($height - 1, $y1 + $boxH - 1);

            $bg = imagecolorallocatealpha($im, 18, 22, 20, 56);
            $border = imagecolorallocatealpha($im, 255, 255, 255, 96);
            imagefilledrectangle($im, $x1, $y1, $x2, $y2, $bg);
            imagerectangle($im, $x1, $y1, $x2, $y2, $border);

            $dstW = max(1, min($tw, $x2 - $x1 + 1 - 2));
            $dstH = max(1, min($th, $y2 - $y1 + 1 - 2));
            $dstX = $x1 + intdiv(($x2 - $x1 + 1) - $dstW, 2);
            $dstY = $y1 + intdiv(($y2 - $y1 + 1) - $dstH, 2);
            imagecopyresampled($im, $stamp, $dstX, $dstY, 0, 0, $dstW, $dstH, $sw, $sh);
        } finally {
            imagedestroy($stamp);
        }
    }

    private static function drawTiledWatermark(GdImage $im, string $text, ?string $fontPath): void
    {
        $width = imagesx($im);
        $height = imagesy($im);
        $minDim = max(1, min($width, $height));
        $targetSize = max(12, min(36, (int) round($minDim * 0.048)));
        $stamp = self::buildTextStamp($text, $fontPath, $targetSize, 248, 250, 248, 72, 16, 20, 18, 86);
        try {
            $transparent = imagecolorallocatealpha($stamp, 0, 0, 0, 127);
            $rotated = imagerotate($stamp, 30, $transparent);
            if (!$rotated instanceof GdImage) {
                throw new \RuntimeException('Unable to rotate watermark stamp.');
            }
            try {
                imagealphablending($rotated, false);
                imagesavealpha($rotated, true);
                $rw = imagesx($rotated);
                $rh = imagesy($rotated);

                // Fit stamp reasonably on very small images so text stays clearly visible.
                $maxTileW = max(16, (int) round($width * 0.85));
                $maxTileH = max(16, (int) round($height * 0.85));
                if ($rw > $maxTileW || $rh > $maxTileH) {
                    $scale = min($maxTileW / max(1, $rw), $maxTileH / max(1, $rh));
                    $nw = max(1, (int) round($rw * $scale));
                    $nh = max(1, (int) round($rh * $scale));
                    $scaled = imagecreatetruecolor($nw, $nh);
                    if (!$scaled instanceof GdImage) {
                        throw new \RuntimeException('Unable to resize rotated watermark stamp.');
                    }
                    imagealphablending($scaled, false);
                    imagesavealpha($scaled, true);
                    imagefill($scaled, 0, 0, imagecolorallocatealpha($scaled, 0, 0, 0, 127));
                    imagecopyresampled($scaled, $rotated, 0, 0, 0, 0, $nw, $nh, $rw, $rh);
                    imagedestroy($rotated);
                    $rotated = $scaled;
                    $rw = $nw;
                    $rh = $nh;
                }

                imagealphablending($im, true);
                $stepX = max((int) round($rw * 1.45), max(1, intdiv($width, 3)));
                $stepY = max((int) round($rh * 1.85), max(1, intdiv($height, 3)));
                $cols = (int) ceil(($width + $stepX) / max(1, $stepX));
                $rows = (int) ceil(($height + $stepY) / max(1, $stepY));

                if ($cols <= 1 && $rows <= 1) {
                    $dx = intdiv($width - $rw, 2);
                    $dy = intdiv($height - $rh, 2);
                    imagecopy($im, $rotated, max(0, $dx), max(0, $dy), 0, 0, $rw, $rh);
                    return;
                }

                for ($row = -1; $row <= $rows; $row++) {
                    $offsetX = ($row % 2 === 0) ? 0 : intdiv($stepX, 2);
                    $y = $row * $stepY;
                    for ($col = -1; $col <= $cols; $col++) {
                        $x = $col * $stepX + $offsetX;
                        if ($x + $rw < 0 || $x >= $width || $y + $rh < 0 || $y >= $height) {
                            continue;
                        }
                        imagecopy($im, $rotated, $x, $y, 0, 0, $rw, $rh);
                    }
                }
            } finally {
                imagedestroy($rotated);
            }
        } finally {
            imagedestroy($stamp);
        }
    }

    /** Creates a transparent truecolor text stamp using TTF when available or pure GD bitmap fallback. */
    private static function buildTextStamp(
        string $text,
        ?string $fontPath,
        int $fontSize,
        int $fgR,
        int $fgG,
        int $fgB,
        int $fgAlpha,
        int $shR,
        int $shG,
        int $shB,
        int $shAlpha
    ): GdImage {
        if ($fontPath !== null && function_exists('imagettfbbox') && function_exists('imagettftext')) {
            $bbox = @imagettfbbox($fontSize, 0, $fontPath, $text);
            if (is_array($bbox)) {
                $minX = min($bbox[0], $bbox[2], $bbox[4], $bbox[6]);
                $maxX = max($bbox[0], $bbox[2], $bbox[4], $bbox[6]);
                $minY = min($bbox[1], $bbox[3], $bbox[5], $bbox[7]);
                $maxY = max($bbox[1], $bbox[3], $bbox[5], $bbox[7]);
                $pad = 4;
                $w = max(8, ($maxX - $minX) + $pad * 2 + 2);
                $h = max(8, ($maxY - $minY) + $pad * 2 + 2);
                $stamp = imagecreatetruecolor($w, $h);
                if ($stamp instanceof GdImage) {
                    imagealphablending($stamp, false);
                    imagesavealpha($stamp, true);
                    imagefill($stamp, 0, 0, imagecolorallocatealpha($stamp, 0, 0, 0, 127));
                    imagealphablending($stamp, true);
                    $tx = $pad - $minX;
                    $ty = $pad - $minY;
                    $shadowCol = imagecolorallocatealpha($stamp, $shR, $shG, $shB, $shAlpha);
                    $textCol = imagecolorallocatealpha($stamp, $fgR, $fgG, $fgB, $fgAlpha);
                    $okShadow = @imagettftext($stamp, $fontSize, 0, $tx + 1, $ty + 1, $shadowCol, $fontPath, $text);
                    $okText = @imagettftext($stamp, $fontSize, 0, $tx, $ty, $textCol, $fontPath, $text);
                    if ($okShadow !== false && $okText !== false) {
                        return $stamp;
                    }
                    imagedestroy($stamp);
                }
            }
        }

        // 100% pure GD bitmap font fallback (zero FreeType / TTF dependency).
        $asciiText = (string) preg_replace('/[^\x20-\x7E]/', '', $text);
        if (trim($asciiText) === '') {
            $asciiText = 'PREVIEW';
        }
        $gdFont = 5;
        $charW = imagefontwidth($gdFont);
        $charH = imagefontheight($gdFont);
        $baseW = max(12, strlen($asciiText) * $charW + 6);
        $baseH = max(12, $charH + 6);
        $base = imagecreatetruecolor($baseW, $baseH);
        if (!$base instanceof GdImage) {
            throw new \RuntimeException('Unable to allocate GD watermark canvas.');
        }
        imagealphablending($base, false);
        imagesavealpha($base, true);
        imagefill($base, 0, 0, imagecolorallocatealpha($base, 0, 0, 0, 127));
        imagealphablending($base, true);
        $shadowCol = imagecolorallocatealpha($base, $shR, $shG, $shB, $shAlpha);
        $textCol = imagecolorallocatealpha($base, $fgR, $fgG, $fgB, $fgAlpha);
        imagestring($base, $gdFont, 4, 4, $asciiText, $shadowCol);
        imagestring($base, $gdFont, 3, 3, $asciiText, $textCol);

        $scale = max(1.0, min(2.8, $fontSize / max(1, $charH)));
        if ($scale <= 1.05) {
            return $base;
        }
        $sw = max(1, (int) round($baseW * $scale));
        $sh = max(1, (int) round($baseH * $scale));
        $scaled = imagecreatetruecolor($sw, $sh);
        if (!$scaled instanceof GdImage) {
            return $base;
        }
        imagealphablending($scaled, false);
        imagesavealpha($scaled, true);
        imagefill($scaled, 0, 0, imagecolorallocatealpha($scaled, 0, 0, 0, 127));
        imagecopyresampled($scaled, $base, 0, 0, 0, 0, $sw, $sh, $baseW, $baseH);
        imagedestroy($base);
        return $scaled;
    }

    /** Resolves an available system TTF font and guarantees non-blank renderable text. */
    private static function resolveRenderableText(string $text, ?string &$fontPath): string
    {
        $needsNonAscii = preg_match('/[^\x20-\x7E]/', $text) === 1;
        $fontPath = self::findTtfFont($needsNonAscii);
        if ($needsNonAscii && $fontPath === null) {
            $ascii = trim((string) preg_replace('/[^\x20-\x7E]+/', ' ', $text));
            $fontPath = self::findTtfFont(false);
            return $ascii !== '' ? $ascii : 'PREVIEW';
        }
        return $text !== '' ? $text : 'PREVIEW';
    }

    private static function findTtfFont(bool $needsNonAscii): ?string
    {
        if (!function_exists('imagettftext') || !function_exists('imagettfbbox')) {
            return null;
        }
        $candidates = $needsNonAscii ? self::CJK_FONTS : array_merge(self::ASCII_FONTS, self::CJK_FONTS);
        foreach ($candidates as $path) {
            if (is_file($path) && is_readable($path)) {
                return $path;
            }
        }
        return null;
    }

    private static function configuredSiteName(App $app): string
    {
        try {
            $value = $app->db->query("SELECT value FROM site_settings WHERE name = 'site.name'")->fetchColumn();
            if (is_string($value)) {
                $decoded = json_decode($value, true);
                if (is_string($decoded) && trim($decoded) !== '') {
                    return trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $decoded));
                }
            }
        } catch (\Throwable) {
            // Fall through to static config.
        }
        $fallback = (string) ($app->config['site']['name'] ?? 'PageNest Gallery');
        return trim((string) preg_replace('/[\x00-\x1F\x7F]+/', ' ', $fallback));
    }

    private static function cacheDirPath(string $varDir): string
    {
        return rtrim($varDir, '/') . '/' . self::CACHE_SUBDIR;
    }

    private static function ensureCacheDir(string $dir): string
    {
        $parent = dirname($dir);
        if (is_link($parent) || is_link($dir)) {
            throw new \RuntimeException('Watermark cache path must not be a symlink.');
        }
        if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
            throw new \RuntimeException('Unable to create watermark cache directory.');
        }
        return $dir;
    }

    private static function evictIfNeeded(string $dir): void
    {
        $entries = @scandir($dir);
        if (!is_array($entries)) {
            return;
        }
        $files = [];
        $totalBytes = 0;
        foreach ($entries as $name) {
            if ($name === '.' || $name === '..' || str_starts_with($name, '.')) {
                continue;
            }
            if (!preg_match('/^[a-f0-9]{64}\.(?:webp|png)$/D', $name)) {
                continue;
            }
            $path = $dir . '/' . $name;
            if (is_link($path) || !is_file($path)) {
                continue;
            }
            $size = @filesize($path);
            $mtime = @filemtime($path);
            if (!is_int($size) || !is_int($mtime)) {
                continue;
            }
            $files[] = ['path' => $path, 'size' => $size, 'mtime' => $mtime];
            $totalBytes += $size;
        }
        $count = count($files);
        if ($count <= self::MAX_CACHE_FILES && $totalBytes <= self::MAX_CACHE_BYTES) {
            return;
        }
        usort($files, static fn (array $a, array $b): int => $a['mtime'] <=> $b['mtime']);
        foreach ($files as $file) {
            if ($count <= self::MAX_CACHE_FILES && $totalBytes <= self::MAX_CACHE_BYTES) {
                break;
            }
            if (@unlink($file['path'])) {
                $count--;
                $totalBytes -= $file['size'];
            }
        }
    }
}
