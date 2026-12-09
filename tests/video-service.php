<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\HttpError;
use Gallery\VideoService;

$directory = sys_get_temp_dir() . '/gallery-video-service-' . bin2hex(random_bytes(8));
mkdir($directory, 0700);
$checks = [];
$fixture = static function (array $command): void {
    $pipes = [];
    $process = proc_open($command, [0 => ['file','/dev/null','r'], 1 => ['pipe','w'], 2 => ['pipe','w']], $pipes);
    if (!is_resource($process)) throw new RuntimeException('Fixture encoder unavailable');
    $out = stream_get_contents($pipes[1]); $error = stream_get_contents($pipes[2]);
    fclose($pipes[1]); fclose($pipes[2]);
    if (proc_close($process) !== 0) throw new RuntimeException('Synthetic fixture encoding failed: ' . $error);
};
$reject = static function (callable $action, int $status = 415): void {
    try { $action(); } catch (HttpError $error) { if ($error->status === $status) return; throw $error; }
    throw new RuntimeException('Invalid media or process limit was accepted');
};
try {
    if (!VideoService::available()) throw new RuntimeException('FFmpeg/ffprobe unavailable');
    $app = (new ReflectionClass(App::class))->newInstanceWithoutConstructor();
    $app->config = ['max_upload_bytes' => 10485760, 'max_pixels' => 40000000];
    $service = new VideoService($app);
    foreach (['mp4' => ['video/mp4','libx264'], 'mov' => ['video/quicktime','libx264'], 'webm' => ['video/webm','libvpx-vp9']] as $extension => [$mime,$codec]) {
        $path = $directory . '/blue.' . $extension;
        $fixture(['/usr/bin/ffmpeg','-v','error','-nostdin','-f','lavfi','-i','color=c=blue:s=96x64:d=1','-threads','1','-c:v',$codec,'-pix_fmt','yuv420p','-y',$path]);
        $frame = $service->decodeFrame($path,$mime);
        if ($frame['width'] !== 96 || $frame['height'] !== 64 || imagesx($frame['image']) !== 96 || imagesy($frame['image']) !== 64 || abs($frame['duration']-1)>0.1) throw new RuntimeException('Decoded frame dimensions/duration mismatch');
        $color = imagecolorsforindex($frame['image'],imagecolorat($frame['image'],40,30));
        if ($color['blue'] < 180 || $color['red'] > 30 || $color['green'] > 30) throw new RuntimeException('First frame is blank or incorrect');
        imagedestroy($frame['image']);
        $checks[] = 'Synthetic ' . strtoupper($extension) . ' first frame and dimensions';
    }
    $rotated = $directory . '/rotated.mp4';
    $fixture(['/usr/bin/ffmpeg','-v','error','-nostdin','-display_rotation:v:0','90','-i',$directory.'/blue.mp4','-c','copy','-y',$rotated]);
    $frame = $service->decodeFrame($rotated,'video/mp4');
    if ($frame['width'] !== 64 || $frame['height'] !== 96 || imagesx($frame['image']) !== 64 || imagesy($frame['image']) !== 96) throw new RuntimeException('Video display rotation mismatch');
    imagedestroy($frame['image']);
    $checks[] = 'Display matrix rotation matches metadata and decoded frame';
    $external = file_get_contents($directory.'/blue.mp4');
    $position = strpos($external, 'dref'); $url = strpos($external, 'url ', $position);
    if ($position === false || $url === false) throw new RuntimeException('Synthetic dref fixture unavailable');
    $external = substr_replace($external, pack('N',0), $url+4, 4);
    file_put_contents($directory.'/external.mp4',$external);
    $reject(static fn() => $service->decodeFrame($directory.'/external.mp4','video/mp4'));
    $checks[] = 'External MOV data reference rejected before decoder execution';
    file_put_contents($directory.'/playlist.mp4',"#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:9/private.ts\n");
    $reject(static fn() => $service->decodeFrame($directory.'/playlist.mp4','video/mp4'));
    $checks[] = 'Disguised network playlist rejected';
    $audio = $directory . '/audio.mp4';
    $fixture(['/usr/bin/ffmpeg','-v','error','-nostdin','-f','lavfi','-i','sine=frequency=500:duration=1','-threads','1','-c:a','aac','-vn','-y',$audio]);
    $reject(static fn() => $service->decodeFrame($audio,'video/mp4'));
    $checks[] = 'Audio-only container rejected';
    $app->config['max_pixels']=100;
    $reject(static fn() => $service->decodeFrame($directory.'/blue.mp4','video/mp4'),413);
    $app->config['max_pixels']=40000000;
    $checks[] = 'Video pixel limits enforced before frame decode';
    $method = new ReflectionMethod(VideoService::class,'run');
    $started=microtime(true);
    $reject(static fn() => $method->invoke($service,['/usr/bin/php','-r','usleep(2000000); echo "late";'],0.05,1024));
    if(microtime(true)-$started>1.5)throw new RuntimeException('Subprocess timeout/reap exceeded bound');
    $reject(static fn() => $method->invoke($service,['/usr/bin/php','-r','echo str_repeat("x", 2048);'],1.0,16));
    $checks[] = 'Process deadline and stdout bounds kill/reap subprocesses';
    echo 'PASS: ' . count($checks) . " bounded video service checks\n";
    $out=dirname(__DIR__,2).'/evidence/validation/phase5';if(!is_dir($out))mkdir($out,0700,true);
    file_put_contents($out.'/video-service-report.json',json_encode(['ok'=>true,'checks'=>$checks,'synthetic_data_only'=>true,'real_cloud_tested'=>false,'cleanup'=>'Synthetic files and owned subprocesses removed'],JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES)."\n");
} finally {
    foreach(glob($directory.'/*')?:[] as $file)unlink($file);
    rmdir($directory);
}
