<?php
declare(strict_types=1);

namespace Gallery;

/** Bounded, privacy-conscious image metadata; input paths must be trusted files. */
final class ImageMetadata
{
    private const MAX_METADATA = 1048576;
    private const MAX_SEGMENTS = 4096;
    private const TAGS = [
        0x010F => 'make', 0x0110 => 'model', 0x0131 => 'software',
        0x0132 => 'captured_at', 0x9003 => 'captured_at',
        0x829A => 'exposure_time', 0x829D => 'f_number', 0x8827 => 'iso',
        0x9204 => 'exposure_bias', 0x9209 => 'flash', 0x920A => 'focal_length',
        0xA403 => 'white_balance', 0xA405 => 'focal_length_35mm', 0xA434 => 'lens_model',
    ];

    /** No GPS, serial numbers, MakerNote, embedded previews or raw binary are exposed. */
    public static function read(string $path, string $mime): array
    {
        $supported = in_array($mime, ['image/jpeg', 'image/png', 'image/webp'], true);
        $result = ['available' => $supported, 'exif' => [], 'orientation' => 1, 'panorama' => false];
        if (!$supported) return $result;
        $exifSeen = false;
        try {
            if ($mime !== 'image/jpeg') {
                $observe = static function (string $name, string $data) use (&$result, &$exifSeen): void {
                    if (!$exifSeen && in_array($name, ['eXIf', 'EXIF'], true)) {
                        [$fields, $orientation] = self::tiff(str_starts_with($data, "Exif\0\0") ? substr($data, 6) : $data);
                        $result['exif'] = $fields; $result['orientation'] = $orientation; $exifSeen = true;
                    }
                    if (in_array($name, ['XMP ', 'iTXt', 'tEXt'], true) && self::panoramaXmp($data)) $result['panorama'] = true;
                };
                if ($mime === 'image/png') self::walkPng($path, null, $observe, false);
                else self::walkWebp($path, null, $observe, false);
                return $result;
            }
            self::walk($path, null, static function (int $marker, string $data) use (&$result, &$exifSeen): bool {
                if ($marker !== 0xE1) return true;
                if (!$exifSeen && str_starts_with($data, "Exif\0\0")) {
                    [$fields, $orientation] = self::tiff(substr($data, 6));
                    if ($fields !== [] || $orientation !== 1) $exifSeen = true;
                    $result['exif'] = $fields;
                    $result['orientation'] = $orientation;
                }
                if (str_starts_with($data, "http://ns.adobe.com/xap/1.0/\0")
                    && self::panoramaXmp($data)) {
                    $result['panorama'] = true;
                }
                return true;
            });
        } catch (\UnexpectedValueException) {
            // A decoder can tolerate malformed optional metadata. Do not make
            // any of it public, and refuse to promise a stripping operation.
            return ['available' => false, 'exif' => [], 'orientation' => 1, 'panorama' => false];
        }
        return $result;
    }

    /**
     * Opt-in GPS extraction strictly from JPEG APP1 EXIF GPS IFD (0x8825).
     * Never called by read(), so exif_json remains permanently GPS-free.
     *
     * @return array{lat:float,lng:float}|null
     */
    public static function readLocation(string $path, string $mime): ?array
    {
        if ($mime !== 'image/jpeg') {
            return null;
        }
        $location = null;
        try {
            self::walk($path, null, static function (int $marker, string $data) use (&$location): bool {
                if ($location !== null || $marker !== 0xE1 || !str_starts_with($data, "Exif\0\0")) {
                    return true;
                }
                $parsed = self::tiffGps(substr($data, 6));
                if ($parsed !== null) {
                    $location = $parsed;
                }
                return true;
            });
        } catch (\UnexpectedValueException) {
            return null;
        }
        return $location;
    }

    /** Validate EXIF DateTimeOriginal/ModifyDate strings and normalize to ISO-8601 UTC. */
    public static function normalizeCapturedAt(mixed $raw): ?string
    {
        if (!is_string($raw)) {
            return null;
        }
        $value = trim($raw);
        if ($value === '' || strlen($value) > 64) {
            return null;
        }
        if (!preg_match('/^(\d{4})[:\-](\d{2})[:\-](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})?$/D', $value, $m)) {
            return null;
        }
        $year = (int) $m[1];
        $month = (int) $m[2];
        $day = (int) $m[3];
        $hour = (int) $m[4];
        $minute = (int) $m[5];
        $second = (int) $m[6];
        if ($year < 1900 || $year > 2100 || !checkdate($month, $day, $year)
            || $hour > 23 || $minute > 59 || $second > 59) {
            return null;
        }
        $tzStr = $m[7] ?? '';
        if ($tzStr === '') {
            $tz = new \DateTimeZone('UTC');
        } else {
            if (preg_match('/^([+-]\d{2})(\d{2})$/', $tzStr, $tzM)) {
                $tzStr = $tzM[1] . ':' . $tzM[2];
            }
            try {
                $tz = new \DateTimeZone($tzStr);
            } catch (\Throwable) {
                return null;
            }
        }
        $isoLocal = sprintf('%04d-%02d-%02dT%02d:%02d:%02d', $year, $month, $day, $hour, $minute, $second);
        $dt = \DateTimeImmutable::createFromFormat('!Y-m-d\TH:i:s', $isoLocal, $tz);
        if (!$dt || $dt->format('Y-m-d\TH:i:s') !== $isoLocal) {
            return null;
        }
        return $dt->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
    }

    /** Unsupported formats fail explicitly instead of retaining metadata silently. */
    public static function strip(string $source, string $destination, string $mime): void
    {
        if ($mime === 'image/jpeg') { self::stripJpegExif($source, $destination); return; }
        if (!in_array($mime, ['image/png', 'image/webp'], true)) throw new \UnexpectedValueException('Metadata removal is unsupported for this format.');
        $metadata = self::read($source, $mime);
        if (!$metadata['available'] || $metadata['orientation'] !== 1) {
            throw new \UnexpectedValueException('Metadata cannot be removed while preserving this image orientation.');
        }
        $parent = realpath(dirname($destination)); $real = realpath($source);
        if ($parent === false || $real === false || is_link($source) || is_link($destination)
            || $real === realpath($destination) || (file_exists($destination) && (!is_file($destination) || filesize($destination) !== 0))) {
            throw new \UnexpectedValueException('Unsafe image metadata paths.');
        }
        $temporary = $parent . '/.metadata-' . bin2hex(random_bytes(12));
        $output = fopen($temporary, 'xb');
        if ($output === false) throw new \RuntimeException('Unable to stage metadata removal.');
        chmod($temporary, 0600);
        try {
            $observe = static function (string $name, string $data): void {};
            if ($mime === 'image/png') self::walkPng($real, $output, $observe, true);
            else self::walkWebp($real, $output, $observe, true);
            if (!fflush($output)) throw new \RuntimeException('Unable to flush metadata removal.');
            fclose($output); $output = null;
            if (!rename($temporary, $destination)) throw new \RuntimeException('Unable to finalize metadata removal.');
        } finally {
            if (is_resource($output)) fclose($output);
            if (is_file($temporary)) unlink($temporary);
        }
    }

    private static function panoramaXmp(string $data): bool
    {
        return (bool) preg_match('~GPano:ProjectionType(?:\s*=\s*[\x22\x27]equirectangular[\x22\x27]|\s*>\s*equirectangular\s*<)~i', $data);
    }

    /**
     * Remove capture metadata without re-encoding image data. A minimal safe
     * Orientation tag is retained to preserve display. APP1 (EXIF/XMP), APP13
     * (IPTC), comments, and bytes after EOI are removed; ICC/Adobe markers stay.
     * Destination may be a newly allocated empty temporary file, never source.
     */
    public static function stripJpegExif(string $source, string $destination): void
    {
        $real = realpath($source);
        $parent = realpath(dirname($destination));
        if ($real === false || $parent === false || !is_file($real) || is_link($source)
            || is_link($destination) || $real === realpath($destination)
            || (file_exists($destination) && (!is_file($destination) || filesize($destination) !== 0))) {
            throw new \UnexpectedValueException('Unsafe JPEG metadata paths.');
        }
        $metadata = self::read($real, 'image/jpeg');
        if (!$metadata['available']) throw new \UnexpectedValueException('Invalid JPEG metadata structure.');
        $temporary = $parent . '/.metadata-' . bin2hex(random_bytes(12));
        $output = fopen($temporary, 'xb');
        if ($output === false) throw new \RuntimeException('Unable to stage metadata removal.');
        chmod($temporary, 0600);
        try {
            $orientation = $metadata['orientation'];
            self::walk($real, $output, static fn (int $marker, string $data): bool => !in_array($marker, [0xE1, 0xED, 0xFE], true),
                $orientation > 1 ? self::orientationSegment($orientation) : '');
            if (!fflush($output)) throw new \RuntimeException('Unable to flush metadata removal.');
            fclose($output); $output = null;
            if (!rename($temporary, $destination)) throw new \RuntimeException('Unable to finalize metadata removal.');
        } finally {
            if (is_resource($output)) fclose($output);
            if (is_file($temporary)) unlink($temporary);
        }
    }

    /** Parse only bounded ASCII/numeric tags and one Exif sub-IFD; never follow GPS. */
    private static function tiff(string $data): array
    {
        $size = strlen($data);
        if ($size < 8 || !in_array(substr($data, 0, 2), ['II', 'MM'], true)) return [[], 1];
        $little = substr($data, 0, 2) === 'II';
        $integer = static function (int $offset, int $bytes) use ($data, $size, $little): ?int {
            if ($offset < 0 || $offset > $size - $bytes) return null;
            return unpack(($bytes === 2 ? ($little ? 'v' : 'n') : ($little ? 'V' : 'N')), substr($data, $offset, $bytes))[1];
        };
        if ($integer(2, 2) !== 42) return [[], 1];
        $fields = []; $orientation = 1; $visited = [];
        $ifd = static function (int $offset, bool $sub = false) use (&$ifd, &$fields, &$orientation, &$visited, $integer, $data, $size, $little): void {
            if (isset($visited[$offset]) || $offset < 8 || $offset > $size - 2) return;
            $visited[$offset] = true;
            $count = $integer($offset, 2);
            if ($count === null || $count > 256 || $count * 12 > $size - $offset - 2) return;
            $exifOffset = null;
            for ($i = 0; $i < $count; ++$i) {
                $entry = $offset + 2 + $i * 12;
                $tag = $integer($entry, 2); $type = $integer($entry + 2, 2); $items = $integer($entry + 4, 4);
                $unit = [1 => 1, 2 => 1, 3 => 2, 4 => 4, 5 => 8, 7 => 1, 9 => 4, 10 => 8][$type] ?? 0;
                if ($unit === 0 || $items === null || $items < 1 || $items > 1024 || $items * $unit > 4096) continue;
                $length = $items * $unit;
                $valueOffset = $length <= 4 ? $entry + 8 : $integer($entry + 8, 4);
                if ($valueOffset === null || $valueOffset < 0 || $valueOffset > $size - $length) continue;
                if ($tag === 0x8769 && !$sub && $type === 4 && $items === 1) {
                    $exifOffset = $integer($valueOffset, 4); continue;
                }
                if ($tag === 0x0112 && $type === 3 && $items === 1) {
                    $number = $integer($valueOffset, 2);
                    if ($number >= 1 && $number <= 8) $orientation = $number;
                    continue;
                }
                $key = self::TAGS[$tag] ?? null;
                if ($key === null) continue;
                $value = null;
                if ($type === 2) {
                    $text = explode("\0", substr($data, $valueOffset, $length), 2)[0];
                    $text = mb_scrub($text, 'UTF-8');
                    $value = trim((string) preg_replace('/[\p{Cc}\p{Cf}]+/u', ' ', $text));
                    $value = mb_substr($value, 0, 256, 'UTF-8');
                } elseif ($items === 1 && in_array($type, [1, 3, 4, 9], true)) {
                    $number = $type === 1 ? ord($data[$valueOffset]) : $integer($valueOffset, $type === 3 ? 2 : 4);
                    if ($number !== null && $type === 9 && $number >= 0x80000000) $number -= 0x100000000;
                    $value = $number === null ? null : (string) $number;
                } elseif ($items === 1 && in_array($type, [5, 10], true)) {
                    $num = $integer($valueOffset, 4); $den = $integer($valueOffset + 4, 4);
                    if ($type === 10) {
                        if ($num !== null && $num >= 0x80000000) $num -= 0x100000000;
                        if ($den !== null && $den >= 0x80000000) $den -= 0x100000000;
                    }
                    if ($num !== null && $den !== null && $den !== 0) {
                        $value = $key === 'exposure_time' && abs($num) < abs($den)
                            ? $num . '/' . $den : rtrim(rtrim(number_format($num / $den, 4, '.', ''), '0'), '.');
                    }
                }
                if ($value === null || $value === '') continue;
                if ($key === 'exposure_time') $value .= ' s';
                elseif ($key === 'f_number') $value = 'f/' . $value;
                elseif (in_array($key, ['focal_length', 'focal_length_35mm'], true)) $value .= ' mm';
                $fields[$key] = $value;
            }
            if ($exifOffset !== null && !$sub) $ifd($exifOffset, true);
        };
        $first = $integer(4, 4);
        if ($first !== null) $ifd($first);
        return [$fields, $orientation];
    }

    /**
     * Safely parse TIFF GPS IFD (0x8825) supporting Little-Endian ('II') and Big-Endian ('MM').
     * Enforces strict bounds checks, non-zero denominators, and [-90, 90] / [-180, 180] ranges.
     *
     * @return array{lat:float,lng:float}|null
     */
    private static function tiffGps(string $data): ?array
    {
        $size = strlen($data);
        if ($size < 8 || !in_array(substr($data, 0, 2), ['II', 'MM'], true)) {
            return null;
        }
        $little = substr($data, 0, 2) === 'II';
        $integer = static function (int $offset, int $bytes) use ($data, $size, $little): ?int {
            if ($offset < 0 || $offset > $size - $bytes) {
                return null;
            }
            $unpacked = unpack($bytes === 2 ? ($little ? 'v' : 'n') : ($little ? 'V' : 'N'), substr($data, $offset, $bytes));
            return $unpacked === false ? null : (int) $unpacked[1];
        };
        if ($integer(2, 2) !== 42) {
            return null;
        }
        $firstIfd = $integer(4, 4);
        if ($firstIfd === null || $firstIfd < 8 || $firstIfd > $size - 2) {
            return null;
        }
        $ifd0Count = $integer($firstIfd, 2);
        if ($ifd0Count === null || $ifd0Count > 256 || $ifd0Count * 12 > $size - $firstIfd - 2) {
            return null;
        }
        $gpsOffset = null;
        for ($i = 0; $i < $ifd0Count; ++$i) {
            $entry = $firstIfd + 2 + $i * 12;
            $tag = $integer($entry, 2);
            $type = $integer($entry + 2, 2);
            $items = $integer($entry + 4, 4);
            if ($tag === 0x8825 && $type === 4 && $items === 1) {
                $gpsOffset = $integer($entry + 8, 4);
                break;
            }
        }
        if ($gpsOffset === null || $gpsOffset === $firstIfd || $gpsOffset < 8 || $gpsOffset > $size - 2) {
            return null;
        }
        $gpsCount = $integer($gpsOffset, 2);
        if ($gpsCount === null || $gpsCount > 256 || $gpsCount * 12 > $size - $gpsOffset - 2) {
            return null;
        }
        $readRationalTriple = static function (int $offset) use ($integer, $size): ?float {
            if ($offset < 0 || $offset > $size - 24) {
                return null;
            }
            $parts = [];
            for ($k = 0; $k < 3; ++$k) {
                $num = $integer($offset + $k * 8, 4);
                $den = $integer($offset + $k * 8 + 4, 4);
                if ($num === null || $den === null || $num < 0 || $den <= 0) {
                    return null;
                }
                $val = $num / $den;
                if (!is_finite($val) || $val < 0.0) {
                    return null;
                }
                $parts[] = $val;
            }
            $degrees = $parts[0] + ($parts[1] / 60.0) + ($parts[2] / 3600.0);
            return is_finite($degrees) ? $degrees : null;
        };

        $latRef = null;
        $lngRef = null;
        $latAbs = null;
        $lngAbs = null;
        for ($i = 0; $i < $gpsCount; ++$i) {
            $entry = $gpsOffset + 2 + $i * 12;
            $tag = $integer($entry, 2);
            $type = $integer($entry + 2, 2);
            $items = $integer($entry + 4, 4);
            if ($tag === null || $type === null || $items === null || $items < 1) {
                continue;
            }
            if (($tag === 0x0001 || $tag === 0x0003) && $type === 2 && $items <= 16) {
                $valueOffset = $items <= 4 ? $entry + 8 : $integer($entry + 8, 4);
                if ($valueOffset === null || $valueOffset < 0 || $valueOffset > $size - $items) {
                    continue;
                }
                $raw = strtoupper(trim(explode("\0", substr($data, $valueOffset, $items), 2)[0]));
                if ($tag === 0x0001 && in_array($raw, ['N', 'S'], true)) {
                    $latRef = $raw;
                } elseif ($tag === 0x0003 && in_array($raw, ['E', 'W'], true)) {
                    $lngRef = $raw;
                }
            } elseif (($tag === 0x0002 || $tag === 0x0004) && $type === 5 && $items === 3) {
                $valueOffset = $integer($entry + 8, 4);
                if ($valueOffset === null) {
                    continue;
                }
                $val = $readRationalTriple($valueOffset);
                if ($val === null) {
                    return null;
                }
                if ($tag === 0x0002) {
                    $latAbs = $val;
                } else {
                    $lngAbs = $val;
                }
            }
        }
        if ($latRef === null || $lngRef === null || $latAbs === null || $lngAbs === null) {
            return null;
        }
        if ($latAbs > 90.0 || $lngAbs > 180.0) {
            return null;
        }
        $lat = $latRef === 'S' ? -$latAbs : $latAbs;
        $lng = $lngRef === 'W' ? -$lngAbs : $lngAbs;
        if (!is_finite($lat) || !is_finite($lng) || $lat < -90.0 || $lat > 90.0 || $lng < -180.0 || $lng > 180.0) {
            return null;
        }
        return [
            'lat' => round($lat, 6),
            'lng' => round($lng, 6),
        ];
    }

    private static function orientationSegment(int $orientation): string
    {
        $payload = "Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0"
            . pack('v', $orientation) . "\0\0\0\0\0\0";
        return "\xff\xe1" . pack('n', strlen($payload) + 2) . $payload;
    }

    /** Stream all scans, including metadata inserted between progressive scans. */
    private static function walk(string $path, mixed $output, \Closure $keep, string $afterSoi = ''): void
    {
        if (!is_file($path) || is_link($path)) throw new \UnexpectedValueException('Invalid JPEG file.');
        $input = fopen($path, 'rb');
        if ($input === false) throw new \UnexpectedValueException('Unable to read JPEG file.');
        $write = static function (string $bytes) use ($output): void {
            if (is_resource($output) && fwrite($output, $bytes) !== strlen($bytes)) throw new \RuntimeException('Unable to write JPEG metadata result.');
        };
        try {
            if (self::bytes($input, 2) !== "\xff\xd8") throw new \UnexpectedValueException('Invalid JPEG start.');
            $write("\xff\xd8" . $afterSoi);
            $metadataBytes = 0; $scan = false;
            for ($segments = 0; $segments < self::MAX_SEGMENTS; ++$segments) {
                $marker = self::bytes($input, 1);
                if ($marker !== "\xff") throw new \UnexpectedValueException('Invalid JPEG marker.');
                do {
                    $next = self::bytes($input, 1); $marker .= $next;
                    if (strlen($marker) > 256) throw new \UnexpectedValueException('Excess JPEG marker padding.');
                } while ($next === "\xff");
                $code = ord($next);
                if ($code === 0xD9) {
                    if (!$scan) throw new \UnexpectedValueException('JPEG has no image scan.');
                    $write($marker); return;
                }
                if (in_array($code, [0, 0xD8], true) || ($code >= 0xD0 && $code <= 0xD7)) throw new \UnexpectedValueException('Unexpected JPEG marker.');
                if ($code === 1) { $write($marker); continue; }
                $lengthBytes = self::bytes($input, 2); $length = unpack('n', $lengthBytes)[1];
                if ($length < 2) throw new \UnexpectedValueException('Invalid JPEG segment length.');
                $payload = self::bytes($input, $length - 2);
                if ($code >= 0xE0 || $code === 0xFE) {
                    $metadataBytes += $length;
                    if ($metadataBytes > self::MAX_METADATA) throw new \UnexpectedValueException('JPEG metadata exceeds limit.');
                }
                if ($keep($code, $payload)) $write($marker . $lengthBytes . $payload);
                if ($code === 0xDA || ($code === 0xDC && $scan)) {
                    $scan = true; self::entropy($input, $write);
                }
            }
            throw new \UnexpectedValueException('JPEG segment count exceeds limit.');
        } finally { fclose($input); }
    }

    private static function bytes(mixed $stream, int $length): string
    {
        $value = '';
        while (strlen($value) < $length) {
            $part = fread($stream, $length - strlen($value));
            if ($part === false || $part === '') throw new \UnexpectedValueException('Truncated JPEG segment.');
            $value .= $part;
        }
        return $value;
    }

    /** Copy compressed bytes exactly, stopping before the next non-restart marker. */
    private static function entropy(mixed $input, \Closure $write): void
    {
        $pending = '';
        while (true) {
            $part = fread($input, 65536);
            if ($part === false || $part === '') throw new \UnexpectedValueException('JPEG scan has no end marker.');
            $buffer = $pending . $part; $pending = ''; $length = strlen($buffer); $offset = 0;
            while (($position = strpos($buffer, "\xff", $offset)) !== false) {
                $end = $position + 1;
                while ($end < $length && $buffer[$end] === "\xff") ++$end;
                if ($end === $length) {
                    $write(substr($buffer, 0, $position)); $pending = substr($buffer, $position);
                    if (strlen($pending) > 256) throw new \UnexpectedValueException('Excess JPEG scan padding.');
                    continue 2;
                }
                $code = ord($buffer[$end]);
                if ($code === 0 || $code === 1 || ($code >= 0xD0 && $code <= 0xD7)) { $offset = $end + 1; continue; }
                $write(substr($buffer, 0, $position));
                if (fseek($input, $position - $length, SEEK_CUR) !== 0) throw new \UnexpectedValueException('Unable to seek JPEG scan.');
                return;
            }
            $write($buffer);
        }
    }

    /** CRC-checked PNG chunks; compressed image/color bytes are never decoded. */
    private static function walkPng(string $path, mixed $output, \Closure $observe, bool $strip): void
    {
        if (!is_file($path) || is_link($path)) throw new \UnexpectedValueException('Invalid PNG file.');
        $input = fopen($path, 'rb');
        if ($input === false) throw new \UnexpectedValueException('Unable to read PNG file.');
        $write = static function (string $bytes) use ($output): void {
            if (is_resource($output) && fwrite($output, $bytes) !== strlen($bytes)) throw new \RuntimeException('Unable to write PNG metadata result.');
        };
        try {
            $magic = self::bytes($input, 8);
            if ($magic !== "\x89PNG\r\n\x1a\n") throw new \UnexpectedValueException('Invalid PNG signature.');
            $write($magic); $metadataBytes = 0; $image = false;
            for ($chunks = 0; $chunks < self::MAX_SEGMENTS; ++$chunks) {
                $header = self::bytes($input, 8); $length = unpack('N', substr($header, 0, 4))[1]; $name = substr($header, 4, 4);
                if (!preg_match('/^[A-Za-z]{4}$/D', $name) || ($chunks === 0 && ($name !== 'IHDR' || $length !== 13))
                    || ($chunks > 0 && $name === 'IHDR')) throw new \UnexpectedValueException('Invalid PNG chunk.');
                $private = in_array($name, ['eXIf', 'iTXt', 'tEXt', 'zTXt'], true);
                if ($private && ($metadataBytes += $length) > self::MAX_METADATA) throw new \UnexpectedValueException('PNG metadata exceeds limit.');
                $keep = !$strip || !$private; $payload = ''; $crc = hash_init('crc32b'); hash_update($crc, $name);
                if ($keep) $write($header);
                for ($left = $length; $left > 0; $left -= strlen($part)) {
                    $part = self::bytes($input, min(65536, $left)); hash_update($crc, $part);
                    if ($private) $payload .= $part;
                    if ($keep) $write($part);
                }
                $expected = self::bytes($input, 4);
                if (!hash_equals($expected, hash_final($crc, true))) throw new \UnexpectedValueException('PNG checksum does not match.');
                if ($keep) $write($expected);
                if ($private) $observe($name, $payload);
                if ($name === 'IDAT') $image = true;
                if ($name === 'IEND') {
                    if ($length !== 0 || !$image) throw new \UnexpectedValueException('PNG has no image data.');
                    return;
                }
            }
            throw new \UnexpectedValueException('PNG chunk count exceeds limit.');
        } finally { fclose($input); }
    }

    /** Rebuild RIFF sizes and VP8X metadata flags while preserving image chunks. */
    private static function walkWebp(string $path, mixed $output, \Closure $observe, bool $strip): void
    {
        if (!is_file($path) || is_link($path)) throw new \UnexpectedValueException('Invalid WebP file.');
        $input = fopen($path, 'rb');
        if ($input === false) throw new \UnexpectedValueException('Unable to read WebP file.');
        $write = static function (string $bytes) use ($output): void {
            if (is_resource($output) && fwrite($output, $bytes) !== strlen($bytes)) throw new \RuntimeException('Unable to write WebP metadata result.');
        };
        try {
            $header = self::bytes($input, 12); $size = unpack('V', substr($header, 4, 4))[1];
            if (substr($header, 0, 4) !== 'RIFF' || substr($header, 8, 4) !== 'WEBP' || $size < 4 || $size > filesize($path) - 8) {
                throw new \UnexpectedValueException('Invalid WebP header.');
            }
            $write($header); $remaining = $size - 4; $metadataBytes = 0; $image = false;
            for ($chunks = 0; $remaining > 0 && $chunks < self::MAX_SEGMENTS; ++$chunks) {
                if ($remaining < 8) throw new \UnexpectedValueException('Invalid WebP chunk boundary.');
                $header = self::bytes($input, 8); $name = substr($header, 0, 4); $length = unpack('V', substr($header, 4, 4))[1];
                $padded = $length + ($length % 2);
                if ($padded > $remaining - 8) throw new \UnexpectedValueException('WebP chunk exceeds declared size.');
                if ($name === 'VP8X' && $length !== 10) throw new \UnexpectedValueException('Invalid WebP extended header.');
                $remaining -= 8 + $padded; $private = in_array($name, ['EXIF', 'XMP '], true);
                if ($private && ($metadataBytes += $length) > self::MAX_METADATA) throw new \UnexpectedValueException('WebP metadata exceeds limit.');
                $keep = !$strip || !$private; $payload = '';
                if ($keep) $write($header);
                for ($left = $length; $left > 0; $left -= strlen($part)) {
                    $part = self::bytes($input, min(65536, $left));
                    if ($private) $payload .= $part;
                    if ($strip && $name === 'VP8X' && $left === $length) {
                        $part[0] = chr(ord($part[0]) & ~0x0C);
                    }
                    if ($keep) $write($part);
                }
                if ($length % 2) { $padding = self::bytes($input, 1); if ($keep) $write($padding); }
                if ($private) $observe($name, $payload);
                if (in_array($name, ['VP8 ', 'VP8L', 'ANMF'], true)) $image = true;
            }
            if ($remaining !== 0 || !$image) throw new \UnexpectedValueException('Invalid WebP image chunks.');
            if (is_resource($output)) {
                $end = ftell($output);
                if ($end === false || fseek($output, 4) !== 0) throw new \RuntimeException('Unable to update WebP size.');
                $write(pack('V', $end - 8));
                if (fseek($output, $end) !== 0) throw new \RuntimeException('Unable to finalize WebP size.');
            }
        } finally { fclose($input); }
    }
}
