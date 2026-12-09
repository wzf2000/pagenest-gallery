<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use Gallery\RetainedMedia;
use Gallery\Storage\StorageManager;

/** An imported frame inherits every access restriction of its owning image. */
final class RetainedMediaModule
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): bool
    {
        if (!preg_match('#^/media/([a-f0-9]{20})/frame$#D', $path, $match)) return false;
        if (!in_array($method, ['GET','HEAD'], true)) throw new HttpError(405, '辅助图片仅支持 GET 或 HEAD');
        $q = $this->app->db->prepare('SELECT * FROM images WHERE id=?'); $q->execute([$match[1]]); $image = $q->fetch(); $q->closeCursor();
        if (!$image || ($this->app->config['site']['private'] && $this->app->user === null) || !$this->app->imageVisible($image)) throw new HttpError(404, '未找到该图片');
        $q = $this->app->db->prepare("SELECT * FROM retained_media_assets WHERE image_id=? AND kind='frame' AND state='ready'");
        $q->execute([$image['id']]); $asset = $q->fetch(); $q->closeCursor();
        if (!$asset) throw new HttpError(404, '未找到该辅助图片');
        RetainedMedia::validate($asset);
        (new \Gallery\MediaDelivery($this->app))->retained($image, $asset, $method);
        $materialized = null; $handle = null; $previousAbort = ignore_user_abort(true);
        try {
            // HEAD also verifies the registered object through the same checked
            // read, rather than trusting a possibly stale ledger length alone.
            $materialized = (new StorageManager($this->app))->materializeRetained($image, $asset);
            $handle = @fopen($materialized['path'], 'rb');
            if ($handle === false) throw new HttpError(404, '辅助图片暂不可用');
            $size = (int) $asset['size']; $status = 200; $start = 0; $length = $size; $contentRange = null;
            if ($method === 'GET' && isset($_SERVER['HTTP_RANGE']) && !isset($_SERVER['HTTP_IF_RANGE'])) {
                $range = self::byteRange((string) $_SERVER['HTTP_RANGE'], $size);
                if ($range === null) { $status = 416; $length = 0; $contentRange = 'bytes */'.$size; }
                else { [$start,$end] = $range; $status = 206; $length = $end-$start+1; $contentRange = 'bytes '.$start.'-'.$end.'/'.$size; }
            }
            if ($method === 'GET' && $status !== 416 && fseek($handle, $start) !== 0) throw new HttpError(503, '辅助图片暂不可读取');
            http_response_code($status);
            header('Content-Type: '.$asset['mime']); header('Content-Length: '.$length);
            header('Cache-Control: private, no-store'); header('Vary: Cookie, Authorization'); header('Accept-Ranges: bytes');
            header('Content-Disposition: inline; filename="'.$image['id'].'.frame.'.pathinfo($asset['object_key'], PATHINFO_EXTENSION).'"');
            if ($contentRange !== null) header('Content-Range: '.$contentRange);
            session_write_close();
            if ($method === 'GET' && $status !== 416) {
                $remaining = $length;
                while ($remaining > 0 && !connection_aborted()) {
                    $chunk = fread($handle, min(65536,$remaining));
                    if ($chunk === false || $chunk === '') break;
                    echo $chunk; $remaining -= strlen($chunk);
                }
            }
        } finally {
            if (is_resource($handle)) fclose($handle);
            if ($materialized !== null && $materialized['temporary']) @unlink($materialized['path']);
            ignore_user_abort((bool) $previousAbort);
        }
        exit;
    }

    private static function byteRange(string $header, int $size): ?array
    {
        if ($size < 1 || strlen($header) > 256 || !preg_match('/^bytes=([0-9]*)-([0-9]*)$/iD',trim($header),$m) || ($m[1]==='' && $m[2]==='')) return null;
        $bounded = static function(string $digits) use ($size): int {
            $digits = ltrim($digits,'0'); $bound = (string)$size;
            return strlen($digits)>strlen($bound) || (strlen($digits)===strlen($bound) && strcmp($digits,$bound)>=0) ? $size : (int)$digits;
        };
        if ($m[1] === '') { $suffix=$bounded($m[2]); return $suffix===0?null:[max(0,$size-$suffix),$size-1]; }
        $start=$bounded($m[1]); $end=$m[2]===''?$size-1:min($bounded($m[2]),$size-1);
        return $start >= $size || $end < $start ? null : [$start,$end];
    }
}
