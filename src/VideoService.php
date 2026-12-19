<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;

/** Local, bounded video inspection and first-frame extraction; never transcodes originals. */
final class VideoService
{
    private const FFMPEG = '/usr/bin/ffmpeg';
    private const FFPROBE = '/usr/bin/ffprobe';
    private const MIME_DEMUXER = ['video/mp4' => 'mov', 'video/quicktime' => 'mov', 'video/webm' => 'matroska'];

    public function __construct(private readonly App $app)
    {
    }

    public static function available(): bool
    {
        return function_exists('proc_open') && is_executable(self::FFMPEG) && is_executable(self::FFPROBE);
    }

    /** @return array{image:GdImage,width:int,height:int,duration:float} Caller owns returned GD image. */
    public function extractFrameAt(string $source, string $mime, float $posterAt): array
    {
        return $this->decodeFrame($source, $mime, $posterAt);
    }

    /** @return array{image:GdImage,width:int,height:int,duration:float} Caller owns returned GD image. */
    public function decodeFrame(string $source, string $mime, ?float $posterAt = null): array
    {
        if (!self::available()) {
            throw new HttpError(503, '当前服务器尚未配置视频处理工具');
        }
        if (!isset(self::MIME_DEMUXER[$mime]) || !str_starts_with($source, '/') || is_link($source)
            || !is_file($source) || !is_readable($source)) {
            throw new HttpError(415, '视频文件或格式无效');
        }
        $size = filesize($source);
        if ($size === false || $size < 1 || $size > $this->app->config['max_upload_bytes']) {
            throw new HttpError(413, '视频为空或超过上传大小限制');
        }
        if (self::MIME_DEMUXER[$mime] === 'mov') {
            $this->validateMovieAtoms($source, $size);
        }
        $input = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', self::MIME_DEMUXER[$mime],
            '-f', self::MIME_DEMUXER[$mime], '-analyzeduration', '2000000', '-probesize', '5000000'];
        if (self::MIME_DEMUXER[$mime] === 'mov') {
            $input = [...$input, '-enable_drefs', '0', '-use_absolute_path', '0'];
        }
        // ffprobe has no -nostdin switch; its stdin is /dev/null in run().
        $json = $this->run([
            self::FFPROBE, '-v', 'error', '-threads', '1', '-max_alloc', '134217728', ...$input,
            '-select_streams', 'v:0', '-show_entries',
            'stream=codec_type,codec_name,width,height,duration,sample_aspect_ratio:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation:format=format_name,duration',
            '-of', 'json', $source,
        ], 5.0, 65536);
        try {
            $probe = json_decode($json, true, 16, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new HttpError(415, '视频信息无法解析');
        }
        $stream = $probe['streams'][0] ?? null;
        if (!is_array($stream) || ($stream['codec_type'] ?? null) !== 'video'
            || !is_string($stream['codec_name'] ?? null) || ($stream['disposition']['attached_pic'] ?? 0) !== 0) {
            throw new HttpError(415, '文件不包含可用的视频流');
        }
        $format = $probe['format']['format_name'] ?? '';
        $allowedFormats = self::MIME_DEMUXER[$mime] === 'mov' ? ['mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2'] : ['matroska', 'webm'];
        if (!is_string($format) || !array_intersect(explode(',', $format), $allowedFormats)) {
            throw new HttpError(415, '视频容器与文件类型不匹配');
        }
        $width = $stream['width'] ?? 0;
        $height = $stream['height'] ?? 0;
        if (!is_int($width) || !is_int($height) || $width < 1 || $height < 1
            || $width > intdiv($this->app->config['max_pixels'], $height)) {
            throw new HttpError(413, '视频画面像素数量超过限制');
        }
        $duration = $stream['duration'] ?? $probe['format']['duration'] ?? null;
        if (!is_numeric($duration) || !is_finite((float) $duration) || (float) $duration <= 0 || (float) $duration > 86400) {
            throw new HttpError(415, '视频时长无效或超过 24 小时');
        }
        $sar = $stream['sample_aspect_ratio'] ?? '1:1';
        if ($sar !== 'N/A' && $sar !== '0:1') {
            if (!is_string($sar) || !preg_match('/^([1-9][0-9]{0,5}):([1-9][0-9]{0,5})$/D', $sar, $ratio)) {
                throw new HttpError(415, '视频像素比例无效');
            }
            $width = (int) round($width * ((int) $ratio[1] / (int) $ratio[2]));
        }
        if ($width < 1 || $width > intdiv($this->app->config['max_pixels'], $height)) {
            throw new HttpError(413, '视频显示画面像素数量超过限制');
        }
        $rotation = $stream['tags']['rotate'] ?? 0;
        foreach ($stream['side_data_list'] ?? [] as $sideData) {
            if (isset($sideData['rotation'])) $rotation = $sideData['rotation'];
        }
        if (!is_numeric($rotation) || !is_finite((float) $rotation)) {
            throw new HttpError(415, '视频方向信息无效');
        }
        $quarterTurns = (int) round((float) $rotation / 90);
        if (abs((float) $rotation - $quarterTurns * 90) > 0.01) {
            throw new HttpError(415, '暂不支持非直角旋转的视频');
        }
        if (abs($quarterTurns) % 2 === 1) [$width, $height] = [$height, $width];
        $durationFloat = (float) $duration;
        $seekArgs = [];
        $seekAt = 0.0;
        if ($posterAt !== null) {
            if (!is_finite($posterAt) || $posterAt < 0.0 || $posterAt > max(0.0, $durationFloat)) {
                throw new HttpError(422, '封面时间点超出视频总时长');
            }
            if ($posterAt > 0.0) {
                $seekAt = max(0.0, min($posterAt, max(0.0, $durationFloat - 0.05)));
                if ($seekAt > 0.0) {
                    $seekArgs = ['-ss', sprintf('%.3F', $seekAt)];
                }
            }
        }
        // Scale before sending PNG through stdout, keeping both dimensions and
        // decoded output bounded. reset_sar preserves display aspect ratio.
        $extract = function (array $extraSeek) use ($input, $source): string {
            return $this->run([
                self::FFMPEG, '-v', 'error', '-nostdin', '-threads', '1', '-filter_threads', '1',
                '-max_alloc', '134217728', ...$input, ...$extraSeek, '-i', $source, '-map', '0:v:0',
                '-frames:v', '1', '-an', '-sn', '-dn', '-map_metadata', '-1',
                '-vf', "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:reset_sar=1",
                '-threads:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
            ], 15.0, 8 * 1024 * 1024);
        };
        try {
            $png = $extract($seekArgs);
        } catch (HttpError $error) {
            // Seeking right at EOF can yield 0 frames on low-fps videos; retry slightly earlier.
            if ($error->status === 415 && $posterAt !== null && $seekAt > 0.0 && $seekAt > max(0.0, $durationFloat - 0.5)) {
                $fallback = max(0.0, $durationFloat - 0.25);
                $png = $extract($fallback > 0.0 ? ['-ss', sprintf('%.3F', $fallback)] : []);
            } else {
                throw $error;
            }
        }
        $info = @getimagesizefromstring($png);
        if ($info === false || ($info['mime'] ?? '') !== 'image/png' || $info[0] < 1 || $info[1] < 1
            || $info[0] > 1280 || $info[1] > 1280) {
            throw new HttpError(415, '无法生成有效的视频预览');
        }
        $image = @imagecreatefromstring($png);
        unset($png);
        if (!$image instanceof GdImage) {
            throw new HttpError(415, '视频预览无法解码');
        }
        return ['image' => $image, 'width' => $width, 'height' => $height, 'duration' => (float) $duration];
    }

    /**
     * Reject MOV/MP4 external data references before invoking a demuxer. The
     * FFmpeg enable_drefs/use_absolute_path options also remain disabled.
     * https://ffmpeg.org/ffmpeg-formats.html#mov_002fmp4_002f3gp
     */
    private function validateMovieAtoms(string $source, int $size): void
    {
        $bytes = file_get_contents($source);
        if (!is_string($bytes) || strlen($bytes) !== $size) throw new HttpError(415, '视频文件无法读取');
        $count = 0;
        $walk = function (int $start, int $end, int $depth) use (&$walk, &$count, $bytes): void {
            if ($depth > 8) throw new HttpError(415, '视频容器结构过于复杂');
            for ($position = $start; $position < $end;) {
                if (++$count > 10000 || $end - $position < 8) throw new HttpError(415, '视频容器结构无效');
                $length = unpack('N', substr($bytes, $position, 4))[1];
                $type = substr($bytes, $position + 4, 4);
                $header = 8;
                if ($length === 1) {
                    if ($end - $position < 16) throw new HttpError(415, '视频容器结构无效');
                    $large = unpack('Nhigh/Nlow', substr($bytes, $position + 8, 8));
                    if ($large['high'] !== 0) throw new HttpError(415, '视频容器大小无效');
                    $length = $large['low']; $header = 16;
                } elseif ($length === 0) {
                    $length = $end - $position;
                }
                if ($length < $header || $length > $end - $position) throw new HttpError(415, '视频容器结构无效');
                $body = $position + $header; $limit = $position + $length;
                if (in_array($type, ['cmov', 'rmra', 'rmda', 'rdrf'], true)) {
                    throw new HttpError(415, '不支持压缩元数据或引用外部文件的视频');
                }
                if ($type === 'dref') {
                    if ($limit - $body < 8) throw new HttpError(415, '视频数据引用无效');
                    $entries = unpack('N', substr($bytes, $body + 4, 4))[1];
                    if ($entries < 1 || $entries > 32) throw new HttpError(415, '视频数据引用无效');
                    $entry = $body + 8;
                    for ($index = 0; $index < $entries; $index++) {
                        if ($limit - $entry < 12) throw new HttpError(415, '视频数据引用无效');
                        $entryLength = unpack('N', substr($bytes, $entry, 4))[1];
                        $entryType = substr($bytes, $entry + 4, 4);
                        $flags = unpack('N', substr($bytes, $entry + 8, 4))[1];
                        if ($entryLength !== 12 || $entryType !== 'url ' || $flags !== 1) {
                            throw new HttpError(415, '视频引用了外部资源，无法上传');
                        }
                        $entry += $entryLength;
                    }
                    if ($entry !== $limit) throw new HttpError(415, '视频数据引用无效');
                } elseif (in_array($type, ['moov', 'trak', 'mdia', 'minf', 'dinf', 'moof', 'traf'], true)) {
                    $walk($body, $limit, $depth + 1);
                }
                $position = $limit;
            }
        };
        $walk(0, strlen($bytes), 0);
    }

    /** Array execution, closed stdin, bounded output, hard deadline and mandatory reap. */
    private function run(array $command, float $timeout, int $outputMaximum): string
    {
        if (is_executable('/usr/bin/prlimit')) {
            $command = ['/usr/bin/prlimit', '--as=1073741824', '--cpu=20', '--nofile=64', '--fsize=16777216', '--', ...$command];
        }
        $pipes = [];
        $process = proc_open($command, [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null,
            ['PATH' => '/usr/bin:/bin', 'LANG' => 'C', 'OPENBLAS_NUM_THREADS' => '1', 'OMP_NUM_THREADS' => '1'], ['bypass_shell' => true]);
        if (!is_resource($process)) throw new HttpError(503, '视频处理工具无法启动');
        stream_set_blocking($pipes[1], false); stream_set_blocking($pipes[2], false);
        $stdout = ''; $stderrBytes = 0; $end = hrtime(true) + (int) ($timeout * 1_000_000_000); $exit = null;
        try {
            while (true) {
                foreach ([1, 2] as $channel) {
                    $chunk = stream_get_contents($pipes[$channel], 65536);
                    if ($chunk === false) throw new HttpError(415, '视频处理失败');
                    if ($channel === 1) {
                        if (strlen($chunk) > $outputMaximum - strlen($stdout)) throw new HttpError(415, '视频处理输出超过限制');
                        $stdout .= $chunk;
                    } else {
                        $stderrBytes += strlen($chunk);
                        if ($stderrBytes > 16384) throw new HttpError(415, '视频处理诊断超过限制');
                    }
                }
                $status = proc_get_status($process);
                if (!$status['running']) {
                    $exit = $status['exitcode'];
                    // Drain data already written before the child exited.
                    $tail = stream_get_contents($pipes[1], $outputMaximum - strlen($stdout) + 1);
                    if ($tail === false || strlen($tail) > $outputMaximum - strlen($stdout)) throw new HttpError(415, '视频处理输出超过限制');
                    $stdout .= $tail;
                    break;
                }
                if (hrtime(true) >= $end) throw new HttpError(415, '视频处理超时，请使用较短的视频');
                usleep(10000);
            }
            if ($exit !== 0 || $stdout === '') throw new HttpError(415, '视频无法解析或首帧无法解码');
            return $stdout;
        } finally {
            $status = proc_get_status($process);
            if ($status['running']) {
                proc_terminate($process, 9);
            }
            fclose($pipes[1]); fclose($pipes[2]);
            proc_close($process);
        }
    }
}
