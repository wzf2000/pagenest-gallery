<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\ImageMetadata;

$checks = 0;
function expect(bool $condition, string $message): void { global $checks; ++$checks; if (!$condition) throw new RuntimeException($message); }
function segment(int $marker, string $payload): string { return "\xff" . chr($marker) . pack('n', strlen($payload) + 2) . $payload; }
function pngChunk(string $name, string $payload): string { return pack('N', strlen($payload)) . $name . $payload . hash('crc32b', $name . $payload, true); }
function webpChunk(string $name, string $payload): string { return $name . pack('V', strlen($payload)) . $payload . (strlen($payload) % 2 ? "\0" : ''); }
function riff(string $body): string { return 'RIFF' . pack('V', strlen($body) + 4) . 'WEBP' . $body; }
function fixtureExif(bool $little = true, int $orientation = 6): string {
    $s = static fn (int $n): string => pack($little ? 'v' : 'n', $n);
    $l = static fn (int $n): string => pack($little ? 'V' : 'N', $n);
    $entry = static fn (int $tag, int $type, int $count, string $value): string => $s($tag) . $s($type) . $l($count) . str_pad($value, 4, "\0");
    $make = "CameraCo\0"; $model = "Model-X\0"; $artist = "PRIVATE-ARTIST\0";
    $date = "2026:11:10 12:34:56\0"; $gps = "GPS-PRIVATE-SECRET\0";
    $pool = 134; $makeAt = $pool; $modelAt = $makeAt + strlen($make); $artistAt = $modelAt + strlen($model);
    $dateAt = $artistAt + strlen($artist); $exposureAt = $dateAt + strlen($date); $gpsAt = $exposureAt + 8;
    return "Exif\0\0" . ($little ? 'II' : 'MM') . $s(42) . $l(8)
        . $s(6) . $entry(0x010F, 2, strlen($make), $l($makeAt)) . $entry(0x0110, 2, strlen($model), $l($modelAt))
        . $entry(0x0112, 3, 1, $s($orientation)) . $entry(0x013B, 2, strlen($artist), $l($artistAt))
        . $entry(0x8769, 4, 1, $l(86)) . $entry(0x8825, 4, 1, $l(116)) . $l(0)
        . $s(2) . $entry(0x9003, 2, strlen($date), $l($dateAt)) . $entry(0x829A, 5, 1, $l($exposureAt)) . $l(0)
        . $s(1) . $entry(2, 2, strlen($gps), $l($gpsAt)) . $l(0)
        . $make . $model . $artist . $date . $l(1) . $l(125) . $gps;
}

$root = sys_get_temp_dir() . '/gallery-metadata7-' . bin2hex(random_bytes(8));
mkdir($root, 0700); $groups = [];
try {
    $image = imagecreatetruecolor(32, 16); imagefill($image, 0, 0, imagecolorallocate($image, 27, 132, 201));
    ob_start(); imagejpeg($image, null, 90); $baseline = ob_get_clean();
    imageinterlace($image, true); ob_start(); imagejpeg($image, null, 90); $progressive = ob_get_clean(); imagedestroy($image);
    // Remove the GD-generated creator comment from each pristine fixture so
    // the exact expected output contains no metadata other than our additions.
    foreach (['baseline', 'progressive'] as $fixture) {
        $position = strpos($$fixture, "\xff\xfe");
        if ($position !== false && $position < strpos($$fixture, "\xff\xda")) {
            $length = unpack('n', substr($$fixture, $position + 2, 2))[1];
            $$fixture = substr_replace($$fixture, '', $position, $length + 2);
        }
    }
    $icc = segment(0xE2, "ICC_PROFILE\0\1\1synthetic-profile");
    $adobe = segment(0xEE, 'Adobe' . str_repeat("\0", 7));
    foreach ([true, false] as $little) {
        $input = $root . '/input.jpg'; $output = $root . '/output.jpg';
        $metadata = segment(0xE1, fixtureExif($little)) . segment(0xE1, "http://ns.adobe.com/xap/1.0/\0<GPano:ProjectionType>equirectangular</GPano:ProjectionType>PRIVATE-XMP")
            . segment(0xED, 'PRIVATE-IPTC') . segment(0xFE, 'PRIVATE-COMMENT');
        $original = substr($baseline, 0, 2) . $metadata . $icc . $adobe . substr($baseline, 2) . 'PRIVATE-AFTER-EOI';
        file_put_contents($input, $original); file_put_contents($output, '');
        $read = ImageMetadata::read($input, 'image/jpeg');
        expect($read['available'] && $read['orientation'] === 6 && $read['panorama'], 'TIFF orientation and panorama read');
        expect($read['exif']['make'] === 'CameraCo' && $read['exif']['model'] === 'Model-X', 'Safe camera fields read');
        expect($read['exif']['exposure_time'] === '1/125 s' && $read['exif']['captured_at'] === '2026:11:10 12:34:56', 'Exif sub-IFD numeric/date read');
        expect(!str_contains(json_encode($read), 'PRIVATE'), 'No GPS, artist or XMP content exposed');
        ImageMetadata::stripJpegExif($input, $output); $stripped = file_get_contents($output);
        $after = ImageMetadata::read($output, 'image/jpeg');
        expect($after['available'] && $after['orientation'] === 6 && $after['exif'] === [] && !$after['panorama'], 'Only safe display orientation remains');
        expect(!str_contains($stripped, 'PRIVATE') && !str_contains($stripped, 'CameraCo'), 'All capture metadata and trailing payload removed');
        expect(str_contains($stripped, $icc) && str_contains($stripped, $adobe), 'ICC and Adobe color markers preserved');
        $safeExifLength = unpack('n', substr($stripped, 4, 2))[1];
        expect(substr($stripped, 2 + 2 + $safeExifLength) === $icc . $adobe . substr($baseline, 2), 'All original non-metadata segments and compressed pixels unchanged');
        $decoded = imagecreatefromjpeg($output); expect($decoded !== false && imagesx($decoded) === 32 && imagesy($decoded) === 16, 'Stripped JPEG still decodes'); imagedestroy($decoded);
        expect(file_get_contents($input) === $original, 'Source bytes untouched');
    }
    $groups[] = 'little/big endian EXIF allowlist and lossless privacy stripping preserve orientation, ICC and compressed pixels';

    $secondScan = strpos($progressive, "\xff\xda", strpos($progressive, "\xff\xda") + 2);
    expect($secondScan !== false, 'Progressive fixture has multiple scans');
    $input = $root . '/progressive.jpg'; $output = $root . '/progressive-out.jpg';
    file_put_contents($input, substr($progressive, 0, $secondScan) . segment(0xE1, fixtureExif(true, 1)) . substr($progressive, $secondScan));
    file_put_contents($output, ''); ImageMetadata::stripJpegExif($input, $output);
    expect(file_get_contents($output) === $progressive, 'Metadata between progressive scans is removed without altering scan bytes');
    $groups[] = 'progressive JPEG scan boundaries cannot hide EXIF from removal';

    $image = imagecreatetruecolor(32, 16); imagefill($image, 0, 0, imagecolorallocate($image, 27, 132, 201));
    ob_start(); imagepng($image); $png = ob_get_clean();
    ob_start(); imagewebp($image, null, 90); $webp = ob_get_clean(); imagedestroy($image);
    $physical = pngChunk('pHYs', pack('NN', 3000, 3000) . "\1");
    if (!str_contains($png, 'pHYs')) $png = substr($png, 0, 33) . $physical . substr($png, 33);
    $pngPrivate = pngChunk('eXIf', substr(fixtureExif(true, 1), 6)) . pngChunk('tEXt', "Private\0PRIVATE-TEXT")
        . pngChunk('iTXt', "XML:com.adobe.xmp\0\0\0\0\0<GPano:ProjectionType>equirectangular</GPano:ProjectionType>PRIVATE-XMP")
        . pngChunk('zTXt', "Private\0\0" . gzcompress('PRIVATE-COMPRESSED-TEXT'));
    $input = $root . '/input.png'; $output = $root . '/output.png';
    file_put_contents($input, substr($png, 0, -12) . $pngPrivate . substr($png, -12)); file_put_contents($output, '');
    $read = ImageMetadata::read($input, 'image/png');
    expect($read['available'] && $read['orientation'] === 1 && $read['exif']['make'] === 'CameraCo' && $read['panorama'], 'PNG eXIf safe fields and uncompressed panorama XMP read');
    ImageMetadata::strip($input, $output, 'image/png');
    expect(file_get_contents($output) === $png, 'PNG strips EXIF and every text/XMP chunk without altering image or color/resolution chunks');
    expect(ImageMetadata::read($output, 'image/png')['exif'] === [], 'PNG metadata no longer exposed');
    $decoded = imagecreatefrompng($output); expect($decoded !== false && imagesx($decoded) === 32, 'Stripped PNG decodes'); imagedestroy($decoded);
    $orientationPng = $root . '/orientation.png';
    file_put_contents($orientationPng, substr($png, 0, -12) . pngChunk('eXIf', substr(fixtureExif(true, 6), 6)) . substr($png, -12));
    file_put_contents($output, ''); $rejected = false;
    try { ImageMetadata::strip($orientationPng, $output, 'image/png'); } catch (UnexpectedValueException) { $rejected = true; }
    expect($rejected && file_get_contents($output) === '', 'PNG rotated metadata refuses silent orientation loss');
    $groups[] = 'PNG CRC-checked stripping removes EXIF and textual privacy data while preserving encoded image and refusing orientation loss';

    expect(substr($webp, 12, 4) !== 'VP8X', 'WebP baseline is a simple encoded image');
    $dimensions = substr(pack('V', 31), 0, 3) . substr(pack('V', 15), 0, 3);
    $vp8x = webpChunk('VP8X', "\x0c\0\0\0" . $dimensions);
    $safeVp8x = webpChunk('VP8X', "\0\0\0\0" . $dimensions);
    $webpPrivate = webpChunk('EXIF', fixtureExif(true, 1)) . webpChunk('XMP ', '<GPano:ProjectionType>equirectangular</GPano:ProjectionType>PRIVATE-WEBP');
    $input = $root . '/input.webp'; $output = $root . '/output.webp';
    file_put_contents($input, riff($vp8x . substr($webp, 12) . $webpPrivate)); file_put_contents($output, '');
    $read = ImageMetadata::read($input, 'image/webp');
    expect($read['available'] && $read['orientation'] === 1 && $read['exif']['model'] === 'Model-X' && $read['panorama'], 'WebP EXIF safe fields and XMP read');
    ImageMetadata::strip($input, $output, 'image/webp');
    expect(file_get_contents($output) === riff($safeVp8x . substr($webp, 12)), 'WebP strips EXIF/XMP, updates flags/RIFF size and preserves encoded image bytes');
    $after = ImageMetadata::read($output, 'image/webp'); expect($after['available'] && $after['exif'] === [] && !$after['panorama'], 'WebP metadata no longer exposed');
    $decoded = imagecreatefromwebp($output); expect($decoded !== false && imagesx($decoded) === 32, 'Stripped WebP decodes'); imagedestroy($decoded);
    file_put_contents($input, riff($vp8x . substr($webp, 12) . webpChunk('EXIF', fixtureExif(true, 6)))); file_put_contents($output, ''); $rejected = false;
    try { ImageMetadata::strip($input, $output, 'image/webp'); } catch (UnexpectedValueException) { $rejected = true; }
    expect($rejected && file_get_contents($output) === '', 'WebP rotated metadata refuses silent orientation loss');
    $damaged = file_get_contents($input); $damaged = substr_replace($damaged, pack('V', strlen($damaged) + 1024), 4, 4);
    file_put_contents($input, $damaged);
    expect(ImageMetadata::read($input, 'image/webp')['available'] === false, 'WebP oversized RIFF declaration is rejected');
    $groups[] = 'WebP strips EXIF/XMP and fixes extended flags and RIFF length without re-encoding or silently changing orientation';

    $input = $root . '/malformed.jpg'; $output = $root . '/malformed-out.jpg';
    file_put_contents($input, "\xff\xd8\xff\xe1\xff\xffshort"); file_put_contents($output, '');
    expect(ImageMetadata::read($input, 'image/jpeg')['available'] === false, 'Truncated segment returns no public metadata');
    $rejected = false; try { ImageMetadata::stripJpegExif($input, $output); } catch (UnexpectedValueException) { $rejected = true; }
    expect($rejected && file_get_contents($output) === '', 'Malformed stripping fails before committing destination');
    expect(glob($root . '/.metadata-*') === [], 'No private temporary files remain on failure');
    $input = $root . '/oversized.jpg';
    file_put_contents($input, "\xff\xd8" . str_repeat(segment(0xE1, str_repeat('x', 65530)), 17) . substr($baseline, 2));
    expect(ImageMetadata::read($input, 'image/jpeg')['available'] === false, 'Total metadata is bounded');
    expect(ImageMetadata::read($root . '/does-not-exist', 'video/mp4')['available'] === false, 'Unsupported metadata format is explicit and reads no arbitrary path');
    $rejected = false; try { ImageMetadata::strip($input, $output, 'image/gif'); } catch (UnexpectedValueException) { $rejected = true; }
    expect($rejected, 'Unsupported strip format fails instead of silently retaining privacy data');
    $groups[] = 'malformed/oversized metadata fails closed and leaves no partial destination';
    echo json_encode(['ok' => true, 'groups' => $groups, 'group_count' => count($groups), 'checks' => $checks], JSON_PRETTY_PRINT) . PHP_EOL;
} finally {
    foreach (glob($root . '/*') ?: [] as $file) if (is_file($file)) unlink($file);
    foreach (glob($root . '/.*') ?: [] as $file) if (is_file($file)) unlink($file);
    rmdir($root);
}
