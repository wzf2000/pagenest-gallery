<?php
declare(strict_types=1);

namespace Gallery;

use GdImage;

/** Pure PHP GD perceptual dHash (64-bit, 4x16-bit LSH buckets) and 5-color palette extraction. */
final class VisualIndex
{
    public const NAMED_COLORS = [
        'red' => '#dc3030',
        'orange' => '#eb8228',
        'yellow' => '#f0d232',
        'green' => '#3caa4b',
        'teal' => '#28a09b',
        'blue' => '#2d6ee1',
        'purple' => '#8746c8',
        'pink' => '#e669a0',
        'brown' => '#82502d',
        'gray' => '#808080',
        'black' => '#141414',
        'white' => '#f2f2f2',
    ];

    private const NIBBLE_POPCOUNT = [
        0 => 0, 1 => 1, 2 => 1, 3 => 2,
        4 => 1, 5 => 2, 6 => 2, 7 => 3,
        8 => 1, 9 => 2, 10 => 2, 11 => 3,
        12 => 2, 13 => 3, 14 => 3, 15 => 4,
    ];

    private const HEX_MATCH_MAX_DISTANCE = 165.0;
    private const PALETTE_MIN_DISTANCE = 48.0;

    /** @return array<string, mixed> */
    public static function emptyFields(): array
    {
        return [
            'dhash' => null,
            'dhash_b0' => null,
            'dhash_b1' => null,
            'dhash_b2' => null,
            'dhash_b3' => null,
            'dominant_color' => null,
            'color_hue' => null,
            'palette_json' => null,
        ];
    }

    /** Extract 64-bit dHash, 4x16-bit LSH buckets, and up to 5 dominant colors from a GD image. */
    public static function extractFromGd(GdImage $source): array
    {
        $srcW = imagesx($source);
        $srcH = imagesy($source);
        if ($srcW < 1 || $srcH < 1) {
            return self::emptyFields();
        }

        $dhash = self::computeDhash($source, $srcW, $srcH);
        $buckets = self::dhashBuckets($dhash);
        $palette = self::extractPalette($source, $srcW, $srcH);

        $dominant = $palette[0] ?? null;
        $hue = null;
        if ($dominant !== null) {
            $rgb = self::hexToRgb($dominant);
            if ($rgb !== null) {
                $hue = self::rgbToHue($rgb[0], $rgb[1], $rgb[2]);
            }
        }

        return [
            'dhash' => $dhash,
            'dhash_b0' => $buckets[0],
            'dhash_b1' => $buckets[1],
            'dhash_b2' => $buckets[2],
            'dhash_b3' => $buckets[3],
            'dominant_color' => $dominant,
            'color_hue' => $hue,
            'palette_json' => $palette === [] ? null : json_encode($palette, JSON_THROW_ON_ERROR),
        ];
    }

    /** @return array{0:int,1:int,2:int,3:int} */
    public static function dhashBuckets(string $dhash): array
    {
        $hex = strtolower($dhash);
        return [
            (int) hexdec(substr($hex, 0, 4)),
            (int) hexdec(substr($hex, 4, 4)),
            (int) hexdec(substr($hex, 8, 4)),
            (int) hexdec(substr($hex, 12, 4)),
        ];
    }

    public static function hammingDistance(string $hexA, string $hexB): ?int
    {
        $a = strtolower($hexA);
        $b = strtolower($hexB);
        if (strlen($a) !== 16 || strlen($b) !== 16
            || !ctype_xdigit($a) || !ctype_xdigit($b)) {
            return null;
        }
        $distance = 0;
        for ($i = 0; $i < 16; $i++) {
            $xor = hexdec($a[$i]) ^ hexdec($b[$i]);
            $distance += self::NIBBLE_POPCOUNT[$xor];
        }
        return $distance;
    }

    public static function parseColorQuery(string $raw): string
    {
        $normalized = strtolower(trim($raw));
        if ($normalized === 'grey') {
            $normalized = 'gray';
        }
        if (isset(self::NAMED_COLORS[$normalized])) {
            return $normalized;
        }
        if (preg_match('/^#?([a-f0-9]{6})$/D', $normalized, $match)) {
            return '#' . $match[1];
        }
        throw new HttpError(422, '颜色条件无效，请使用常见颜色名（如 red、blue）或 #RRGGBB 十六进制色值');
    }

    /** @return array<int, string> */
    public static function decodePalette(mixed $raw): array
    {
        if (!is_string($raw) || $raw === '' || strlen($raw) > 512) {
            return [];
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded) || !array_is_list($decoded)) {
            return [];
        }
        $out = [];
        foreach ($decoded as $entry) {
            if (is_string($entry) && preg_match('/^#[a-f0-9]{6}$/iD', $entry)) {
                $out[] = strtolower($entry);
                if (count($out) >= 5) {
                    break;
                }
            }
        }
        return $out;
    }

    public static function colorMatchesSpec(?string $dominantColor, ?string $paletteJson, string $spec): bool
    {
        $colors = [];
        if (is_string($dominantColor) && preg_match('/^#[a-f0-9]{6}$/iD', $dominantColor)) {
            $colors[] = strtolower($dominantColor);
        }
        foreach (self::decodePalette($paletteJson) as $hex) {
            if (!in_array($hex, $colors, true)) {
                $colors[] = $hex;
            }
        }
        if ($colors === []) {
            return false;
        }

        if (str_starts_with($spec, '#')) {
            $targetRgb = self::hexToRgb($spec);
            if ($targetRgb === null) {
                return false;
            }
            foreach ($colors as $hex) {
                $rgb = self::hexToRgb($hex);
                if ($rgb !== null && self::redmeanDistance($rgb, $targetRgb) <= self::HEX_MATCH_MAX_DISTANCE) {
                    return true;
                }
            }
            return false;
        }

        if (!isset(self::NAMED_COLORS[$spec])) {
            return false;
        }
        foreach ($colors as $hex) {
            $rgb = self::hexToRgb($hex);
            if ($rgb !== null && self::matchesNamedColor($rgb[0], $rgb[1], $rgb[2], $spec)) {
                return true;
            }
        }
        return false;
    }

    private static function computeDhash(GdImage $source, int $srcW, int $srcH): string
    {
        $canvas = imagecreatetruecolor(9, 8);
        if (!$canvas instanceof GdImage) {
            throw new \RuntimeException('Unable to allocate dHash canvas.');
        }
        try {
            $white = imagecolorallocate($canvas, 255, 255, 255);
            imagealphablending($canvas, true);
            imagefilledrectangle($canvas, 0, 0, 8, 7, $white);
            if (!imagecopyresampled($canvas, $source, 0, 0, 0, 0, 9, 8, $srcW, $srcH)) {
                throw new \RuntimeException('Unable to resample image for dHash.');
            }
            $hex = '';
            for ($y = 0; $y < 8; $y++) {
                $byte = 0;
                $prevLuma = self::pixelLuma($canvas, 0, $y);
                for ($x = 1; $x < 9; $x++) {
                    $currLuma = self::pixelLuma($canvas, $x, $y);
                    $byte = ($byte << 1) | ($prevLuma > $currLuma ? 1 : 0);
                    $prevLuma = $currLuma;
                }
                $hex .= sprintf('%02x', $byte);
            }
            return $hex;
        } finally {
            imagedestroy($canvas);
        }
    }

    private static function pixelLuma(GdImage $canvas, int $x, int $y): int
    {
        $color = imagecolorat($canvas, $x, $y);
        $r = ($color >> 16) & 0xFF;
        $g = ($color >> 8) & 0xFF;
        $b = $color & 0xFF;
        return (299 * $r + 587 * $g + 114 * $b) >> 10;
    }

    /** @return array<int, string> */
    private static function extractPalette(GdImage $source, int $srcW, int $srcH): array
    {
        $size = 32;
        $canvas = imagecreatetruecolor($size, $size);
        if (!$canvas instanceof GdImage) {
            throw new \RuntimeException('Unable to allocate palette canvas.');
        }
        try {
            imagealphablending($canvas, false);
            imagesavealpha($canvas, true);
            $transparent = imagecolorallocatealpha($canvas, 0, 0, 0, 127);
            imagefill($canvas, 0, 0, $transparent);
            if (!imagecopyresampled($canvas, $source, 0, 0, 0, 0, $size, $size, $srcW, $srcH)) {
                throw new \RuntimeException('Unable to resample image for palette extraction.');
            }
            $buckets = [];
            for ($y = 0; $y < $size; $y++) {
                for ($x = 0; $x < $size; $x++) {
                    $rgba = imagecolorat($canvas, $x, $y);
                    $alpha = ($rgba >> 24) & 0x7F;
                    if ($alpha >= 100) {
                        continue;
                    }
                    $r = ($rgba >> 16) & 0xFF;
                    $g = ($rgba >> 8) & 0xFF;
                    $b = $rgba & 0xFF;
                    $key = (($r >> 4) << 8) | (($g >> 4) << 4) | ($b >> 4);
                    if (!isset($buckets[$key])) {
                        $buckets[$key] = ['count' => 0, 'r' => 0, 'g' => 0, 'b' => 0];
                    }
                    $buckets[$key]['count']++;
                    $buckets[$key]['r'] += $r;
                    $buckets[$key]['g'] += $g;
                    $buckets[$key]['b'] += $b;
                }
            }
            if ($buckets === []) {
                return [];
            }
            usort($buckets, static fn (array $a, array $b): int => $b['count'] <=> $a['count']);
            $chosen = [];
            $palette = [];
            foreach ($buckets as $bucket) {
                $rgb = [
                    (int) round($bucket['r'] / $bucket['count']),
                    (int) round($bucket['g'] / $bucket['count']),
                    (int) round($bucket['b'] / $bucket['count']),
                ];
                $tooClose = false;
                foreach ($chosen as $existing) {
                    if (self::redmeanDistance($rgb, $existing) < self::PALETTE_MIN_DISTANCE) {
                        $tooClose = true;
                        break;
                    }
                }
                if ($tooClose) {
                    continue;
                }
                $chosen[] = $rgb;
                $palette[] = sprintf('#%02x%02x%02x', $rgb[0], $rgb[1], $rgb[2]);
                if (count($palette) >= 5) {
                    break;
                }
            }
            return $palette;
        } finally {
            imagedestroy($canvas);
        }
    }

    /** @return array{0:int,1:int,2:int}|null */
    private static function hexToRgb(string $hex): ?array
    {
        $clean = ltrim(strtolower($hex), '#');
        if (strlen($clean) !== 6 || !ctype_xdigit($clean)) {
            return null;
        }
        return [
            (int) hexdec(substr($clean, 0, 2)),
            (int) hexdec(substr($clean, 2, 2)),
            (int) hexdec(substr($clean, 4, 2)),
        ];
    }

    /** @param array{0:int,1:int,2:int} $a @param array{0:int,1:int,2:int} $b */
    private static function redmeanDistance(array $a, array $b): float
    {
        $rMean = ($a[0] + $b[0]) * 0.5;
        $dr = $a[0] - $b[0];
        $dg = $a[1] - $b[1];
        $db = $a[2] - $b[2];
        return sqrt(
            (2.0 + $rMean / 256.0) * $dr * $dr
            + 4.0 * $dg * $dg
            + (2.0 + (255.0 - $rMean) / 256.0) * $db * $db
        );
    }

    /** @return array{0:float,1:float,2:float} Hue [0,360), Saturation [0,1], Lightness [0,1] */
    public static function rgbToHsl(int $r, int $g, int $b): array
    {
        $rf = $r / 255.0;
        $gf = $g / 255.0;
        $bf = $b / 255.0;
        $max = max($rf, $gf, $bf);
        $min = min($rf, $gf, $bf);
        $delta = $max - $min;
        $l = ($max + $min) * 0.5;
        if ($delta < 0.00001) {
            return [0.0, 0.0, $l];
        }
        $s = $delta / (1.0 - abs(2.0 * $l - 1.0));
        if ($max === $rf) {
            $h = fmod(($gf - $bf) / $delta, 6.0);
        } elseif ($max === $gf) {
            $h = (($bf - $rf) / $delta) + 2.0;
        } else {
            $h = (($rf - $gf) / $delta) + 4.0;
        }
        $h *= 60.0;
        if ($h < 0.0) {
            $h += 360.0;
        }
        return [$h, min(1.0, max(0.0, $s)), min(1.0, max(0.0, $l))];
    }

    public static function rgbToHue(int $r, int $g, int $b): int
    {
        [$h, $s, $l] = self::rgbToHsl($r, $g, $b);
        if ($s < 0.12 || (max($r, $g, $b) - min($r, $g, $b)) < 16 || $l < 0.08 || $l > 0.94) {
            return -1;
        }
        return ((int) round($h)) % 360;
    }

    private static function matchesNamedColor(int $r, int $g, int $b, string $name): bool
    {
        [$h, $s, $l] = self::rgbToHsl($r, $g, $b);
        return match ($name) {
            'black' => $l <= 0.16,
            'white' => $l >= 0.88 && $s <= 0.25,
            'gray' => $s <= 0.14 && $l > 0.16 && $l < 0.88,
            'brown' => $h >= 12.0 && $h <= 46.0 && $s >= 0.16 && $l >= 0.10 && $l <= 0.48,
            'red' => ($h >= 345.0 || $h <= 15.0) && $s >= 0.22 && $l > 0.12 && $l < 0.85,
            'orange' => $h > 15.0 && $h <= 42.0 && $s >= 0.25 && (($l > 0.40 && $l < 0.85) || ($s >= 0.60 && $l > 0.25 && $l <= 0.40)),
            'yellow' => $h > 42.0 && $h <= 68.0 && $s >= 0.25 && $l > 0.22 && $l < 0.90,
            'green' => $h > 68.0 && $h <= 162.0 && $s >= 0.16 && $l > 0.10 && $l < 0.88,
            'teal' => $h > 162.0 && $h <= 198.0 && $s >= 0.16 && $l > 0.10 && $l < 0.88,
            'blue' => $h > 198.0 && $h <= 258.0 && $s >= 0.18 && $l > 0.10 && $l < 0.88,
            'purple' => $h > 258.0 && $h <= 312.0 && $s >= 0.16 && $l > 0.10 && $l < 0.88,
            'pink' => ($h > 312.0 && $h < 345.0 && $s >= 0.20 && $l > 0.16 && $l < 0.92)
                || (($h >= 345.0 || $h <= 15.0) && $s >= 0.20 && $l >= 0.66 && $l < 0.94),
            default => false,
        };
    }
}
