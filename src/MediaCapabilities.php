<?php
declare(strict_types=1);

namespace Gallery;

/** Dynamic GD capability probing and optional bounded server-side HEIC/HEIF transcoding. */
final class MediaCapabilities
{
    private const HEIF_CONVERT_PATHS = ['/usr/bin/heif-convert', '/usr/local/bin/heif-convert'];
    private const MAGICK_PATHS = ['/usr/bin/magick', '/usr/local/bin/magick'];
    private const HEIC_MIMES = [
        'image/heic',
        'image/heif',
        'image/heic-sequence',
        'image/heif-sequence',
        'image/x-heic',
        'image/x-heif',
    ];
    private const HEIC_BRANDS = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'];

    /** @var array<string, bool> */
    private static array $magickHeicProbeCache = [];

    public function __construct(private readonly App $app)
    {
    }

    /** Probe actual runtime GD codecs and optional bounded HEIC transcoder availability. */
    public static function detect(?App $app = null): array
    {
        $gd = function_exists('gd_info') ? gd_info() : [];
        $webp = function_exists('imagewebp') && (bool) ($gd['WebP Support'] ?? false);
        $avif = function_exists('imageavif') && (bool) ($gd['AVIF Support'] ?? false);

        if ($app !== null) {
            $allowed = $app->config['allowed_upload_mimes'] ?? null;
            if (is_array($allowed)) {
                $webp = $webp && in_array('image/webp', $allowed, true);
                $avif = $avif && in_array('image/avif', $allowed, true);
            }
        }

        $heicEnabled = $app !== null && (bool) ($app->features['heic_server_transcode'] ?? false);
        $heicServerTranscode = $heicEnabled && self::heicTranscoder() !== null;

        return [
            'webp' => $webp,
            'avif' => $avif,
            'heic_server_transcode' => $heicServerTranscode,
        ];
    }

    /** Resolve an explicitly allowlisted fixed-path HEIC transcoder binary, if available. */
    public static function heicTranscoder(): ?array
    {
        if (!function_exists('proc_open')) {
            return null;
        }
        foreach (self::HEIF_CONVERT_PATHS as $path) {
            if (is_file($path) && is_executable($path)) {
                return ['tool' => 'heif-convert', 'path' => $path];
            }
        }
        foreach (self::MAGICK_PATHS as $path) {
            if (is_file($path) && is_executable($path) && self::magickSupportsHeic($path)) {
                return ['tool' => 'magick', 'path' => $path];
            }
        }
        return null;
    }

    /** Detect HEIC/HEIF uploads via finfo MIME or ISO BMFF ftyp container brands (excluding AVIF). */
    public static function isHeicBytes(string $path, string $finfoMime = '', string $filename = ''): bool
    {
        $mime = strtolower(trim($finfoMime));
        if (in_array($mime, self::HEIC_MIMES, true)) {
            return true;
        }
        $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));
        $handle = @fopen($path, 'rb');
        if ($handle !== false) {
            $head = fread($handle, 64);
            fclose($handle);
            if (is_string($head) && strlen($head) >= 12 && substr($head, 4, 4) === 'ftyp') {
                $boxSize = unpack('N', substr($head, 0, 4))[1];
                $limit = min(strlen($head), max(12, min(64, $boxSize)));
                $brands = [substr($head, 8, 4)];
                for ($offset = 16; $offset + 4 <= $limit; $offset += 4) {
                    $brands[] = substr($head, $offset, 4);
                }
                if (array_intersect($brands, ['avif', 'avis']) !== []) {
                    return false;
                }
                if (array_intersect($brands, self::HEIC_BRANDS) !== []) {
                    return true;
                }
                if (array_intersect($brands, ['mif1', 'msf1']) !== [] && in_array($ext, ['heic', 'heif'], true)) {
                    return true;
                }
            }
        }
        return $mime === 'application/octet-stream' && in_array($ext, ['heic', 'heif'], true);
    }

    /**
     * Transcode a local HEIC/HEIF file into JPEG or WebP in a private working file.
     *
     * @return array{path:string,mime:string,extension:string}
     */
    public function transcodeHeicToSafeImage(
        string $source,
        string $incomingDir,
        int $maxPixels,
        int $maxBytes,
        string $targetMime = 'image/jpeg'
    ): array {
        $transcoder = self::heicTranscoder();
        if ($transcoder === null) {
            throw new HttpError(415, '当前服务器缺少 HEIC/HEIF 转码工具，请先转换为 WebP 或 JPEG 后再上传。(HEIC/HEIF transcoder is unavailable; please convert to WebP or JPEG first.)');
        }
        if (!in_array($targetMime, ['image/jpeg', 'image/webp'], true)) {
            throw new HttpError(415, '目标图片格式不受支持');
        }
        if (!str_starts_with($source, '/') || is_link($source) || !is_file($source) || !is_readable($source)) {
            throw new HttpError(415, 'HEIC/HEIF 源文件无效');
        }
        $sourceSize = filesize($source);
        if ($sourceSize === false || $sourceSize < 1 || $sourceSize > $maxBytes) {
            throw new HttpError(413, '媒体为空或超过上传大小限制');
        }
        if (is_link($incomingDir) || (!is_dir($incomingDir) && !mkdir($incomingDir, 0700, true) && !is_dir($incomingDir))) {
            throw new \RuntimeException('Unable to create HEIC working directory.');
        }

        $workDir = $incomingDir . '/heic-work-' . bin2hex(random_bytes(10));
        if (!mkdir($workDir, 0700)) {
            throw new \RuntimeException('Unable to create isolated HEIC job directory.');
        }

        $targetExtension = $targetMime === 'image/webp' ? 'webp' : 'jpg';
        $safeInput = $workDir . '/input.heic';
        $rawOutput = $workDir . '/output.' . $targetExtension;

        try {
            if (!copy($source, $safeInput)) {
                throw new \RuntimeException('Unable to stage HEIC source file.');
            }
            chmod($safeInput, 0600);

            if ($transcoder['tool'] === 'magick') {
                $dimOutput = self::runProcess([
                    $transcoder['path'],
                    '-limit', 'memory', '128MiB',
                    '-limit', 'map', '256MiB',
                    '-limit', 'disk', '256MiB',
                    '-limit', 'time', '5',
                    'identify',
                    '-ping',
                    '-format', '%w %h',
                    'heic:' . $safeInput . '[0]',
                ], 8.0, 4096);
                if ($dimOutput === null || !preg_match('/^\s*([1-9][0-9]{0,6})\s+([1-9][0-9]{0,6})\s*$/D', $dimOutput, $dimMatch)) {
                    throw new HttpError(415, 'HEIC/HEIF 图片信息无法解析或文件损坏');
                }
                $inWidth = (int) $dimMatch[1];
                $inHeight = (int) $dimMatch[2];
                if ($inWidth < 1 || $inHeight < 1 || $inWidth > intdiv($maxPixels, $inHeight)) {
                    throw new HttpError(413, '图片像素数量超过限制');
                }

                $coder = $targetMime === 'image/webp' ? 'webp:' : 'jpeg:';
                $convertResult = self::runProcess([
                    $transcoder['path'],
                    '-limit', 'memory', '256MiB',
                    '-limit', 'map', '512MiB',
                    '-limit', 'disk', '512MiB',
                    '-limit', 'time', '15',
                    'heic:' . $safeInput . '[0]',
                    '-auto-orient',
                    '-colorspace', 'sRGB',
                    '-quality', '90',
                    $coder . $rawOutput,
                ], 20.0, 65536);
                if ($convertResult === null || !is_file($rawOutput)) {
                    throw new HttpError(415, 'HEIC/HEIF 图片转码失败，请转为 JPEG 或 WebP 后重试');
                }
            } else {
                // heif-convert outputs JPEG/PNG depending on target extension.
                $heifOutput = $workDir . '/output.jpg';
                $convertResult = self::runProcess([
                    $transcoder['path'],
                    '-q', '90',
                    $safeInput,
                    $heifOutput,
                ], 20.0, 65536);
                if ($convertResult === null) {
                    throw new HttpError(415, 'HEIC/HEIF 图片转码失败，请转为 JPEG 或 WebP 后重试');
                }
                if (!is_file($heifOutput) && is_file($workDir . '/output-1.jpg')) {
                    rename($workDir . '/output-1.jpg', $heifOutput);
                }
                if (!is_file($heifOutput)) {
                    throw new HttpError(415, 'HEIC/HEIF 图片转码失败，请转为 JPEG 或 WebP 后重试');
                }
                if ($targetMime === 'image/webp') {
                    $imgData = @file_get_contents($heifOutput);
                    $gdImg = is_string($imgData) ? @imagecreatefromstring($imgData) : false;
                    unset($imgData);
                    if (!$gdImg instanceof \GdImage) {
                        throw new HttpError(415, 'HEIC/HEIF 转码中间图像无法解码');
                    }
                    try {
                        if (!imagewebp($gdImg, $rawOutput, 90)) {
                            throw new HttpError(415, 'HEIC/HEIF 转为 WebP 失败');
                        }
                    } finally {
                        imagedestroy($gdImg);
                    }
                }
            }

            if (is_link($rawOutput) || !is_file($rawOutput)) {
                throw new HttpError(415, 'HEIC/HEIF 转码结果无效');
            }
            $outSize = filesize($rawOutput);
            if ($outSize === false || $outSize < 1 || $outSize > $maxBytes) {
                throw new HttpError(413, '转码后的图片为空或超过上传大小限制');
            }

            $detectedOutMime = (new \finfo(FILEINFO_MIME_TYPE))->file($rawOutput);
            $info = @getimagesize($rawOutput);
            if ($detectedOutMime !== $targetMime || $info === false || ($info['mime'] ?? '') !== $targetMime) {
                throw new HttpError(415, 'HEIC/HEIF 转码输出格式校验失败');
            }
            if ($info[0] < 1 || $info[1] < 1 || $info[0] > intdiv($maxPixels, $info[1])) {
                throw new HttpError(413, '图片像素数量超过限制');
            }

            $finalTemp = tempnam($incomingDir, 'heic-');
            if ($finalTemp === false || !rename($rawOutput, $finalTemp)) {
                throw new \RuntimeException('Unable to finalize transcoded HEIC file.');
            }
            chmod($finalTemp, 0600);
            return [
                'path' => $finalTemp,
                'mime' => $targetMime,
                'extension' => $targetExtension,
            ];
        } finally {
            self::removeDirectory($workDir);
        }
    }

    private static function magickSupportsHeic(string $magickPath): bool
    {
        if (array_key_exists($magickPath, self::$magickHeicProbeCache)) {
            return self::$magickHeicProbeCache[$magickPath];
        }
        $output = self::runProcess([$magickPath, '-list', 'format'], 3.0, 262144);
        $supported = is_string($output)
            && preg_match('/^\s*(?:HEIC|HEIF)\*?\s+(?:[A-Z0-9_-]+\s+)?r[w\-+]{2}\b/mi', $output) === 1;
        return self::$magickHeicProbeCache[$magickPath] = $supported;
    }

    /** Array execution, closed stdin, bounded output, hard timeout, and guaranteed process cleanup. */
    private static function runProcess(array $command, float $timeout, int $outputMaximum): ?string
    {
        if (is_executable('/usr/bin/prlimit')) {
            $command = ['/usr/bin/prlimit', '--as=1073741824', '--cpu=20', '--nofile=64', '--fsize=67108864', '--', ...$command];
        }
        $pipes = [];
        $process = @proc_open(
            $command,
            [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
            $pipes,
            null,
            [
                'PATH' => '/usr/bin:/bin',
                'LANG' => 'C',
                'OPENBLAS_NUM_THREADS' => '1',
                'OMP_NUM_THREADS' => '1',
                'MAGICK_THREAD_LIMIT' => '1',
            ],
            ['bypass_shell' => true]
        );
        if (!is_resource($process)) {
            return null;
        }
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $stdout = '';
        $stderrBytes = 0;
        $deadline = hrtime(true) + (int) ($timeout * 1_000_000_000);
        $exit = null;
        try {
            while (true) {
                foreach ([1, 2] as $channel) {
                    $chunk = stream_get_contents($pipes[$channel], 65536);
                    if ($chunk === false) {
                        return null;
                    }
                    if ($channel === 1) {
                        if (strlen($chunk) > $outputMaximum - strlen($stdout)) {
                            return null;
                        }
                        $stdout .= $chunk;
                    } else {
                        $stderrBytes += strlen($chunk);
                        if ($stderrBytes > 32768) {
                            return null;
                        }
                    }
                }
                $status = proc_get_status($process);
                if (!$status['running']) {
                    $exit = $status['exitcode'];
                    $tail = stream_get_contents($pipes[1], $outputMaximum - strlen($stdout) + 1);
                    if ($tail === false || strlen($tail) > $outputMaximum - strlen($stdout)) {
                        return null;
                    }
                    $stdout .= $tail;
                    break;
                }
                if (hrtime(true) >= $deadline) {
                    return null;
                }
                usleep(10000);
            }
            return $exit === 0 ? $stdout : null;
        } finally {
            $status = proc_get_status($process);
            if ($status['running']) {
                proc_terminate($process, 9);
            }
            fclose($pipes[1]);
            fclose($pipes[2]);
            proc_close($process);
        }
    }

    private static function removeDirectory(string $directory): void
    {
        if (!is_dir($directory) || is_link($directory)) {
            return;
        }
        foreach (new \DirectoryIterator($directory) as $entry) {
            if ($entry->isDot()) {
                continue;
            }
            if ($entry->isDir() && !$entry->isLink()) {
                self::removeDirectory($entry->getPathname());
            } else {
                @unlink($entry->getPathname());
            }
        }
        @rmdir($directory);
    }
}
