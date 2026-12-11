<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Storage\StorageManager;

/** Zero-dependency pure PHP streaming ZIP archive writer (STORE + UTF-8 filenames + CRC-32). */
final class ZipStreamer
{
    /**
     * Preflight local readability, sanitize entry names, and stream a valid ZIP archive.
     *
     * @param array<int, array<string, mixed>> $rows
     */
    public static function stream(StorageManager $storage, array $rows, string $downloadName, int $maxBytes): never
    {
        if ($rows === []) {
            throw new HttpError(422, '没有可导出的图片');
        }

        $entries = [];
        $usedLower = [];
        $declaredBytes = 0;
        foreach ($rows as $row) {
            $entryName = self::sanitizeEntryName($row, $usedLower);
            if (($row['storage_profile'] ?? 'local') === 'local') {
                $localPath = $storage->localPath((string) $row['original_path']);
                if (!is_file($localPath) || !is_readable($localPath)) {
                    throw new HttpError(404, '部分原图文件暂不可用，无法导出');
                }
                $actual = filesize($localPath);
                if ($actual === false || $actual < 0) {
                    throw new HttpError(404, '部分原图文件暂不可用，无法导出');
                }
                $declaredBytes += $actual;
            } else {
                $declaredBytes += max(0, (int) ($row['size'] ?? 0));
            }
            if ($declaredBytes > $maxBytes) {
                throw new HttpError(413, '导出文件总大小超过限制');
            }
            $entries[] = [$row, $entryName];
        }

        $previousAbort = ignore_user_abort(true);
        http_response_code(200);
        header('Content-Type: application/zip');
        header('Cache-Control: private, no-store');
        header('Vary: Cookie, Authorization');
        header('X-Content-Type-Options: nosniff');
        header('Content-Disposition: ' . self::contentDisposition($downloadName));
        if (session_status() === PHP_SESSION_ACTIVE) {
            session_write_close();
        }
        while (ob_get_level() > 0) {
            ob_end_clean();
        }

        $offset = 0;
        $totalStreamed = 0;
        $centralDirectory = [];
        $entryCount = 0;

        try {
            foreach ($entries as [$row, $entryName]) {
                if (connection_aborted()) {
                    break;
                }
                $asset = $storage->materialize($row, 'original');
                $handle = null;
                try {
                    $handle = @fopen($asset['path'], 'rb');
                    $stat = $handle !== false ? fstat($handle) : false;
                    if ($stat === false || !is_int($stat['size']) || $stat['size'] < 0) {
                        throw new \RuntimeException('Unable to read materialized media for ZIP export.');
                    }
                    $size = $stat['size'];
                    if ($totalStreamed + $size > $maxBytes || $size > 0xFFFFFFFF) {
                        throw new \RuntimeException('ZIP export size exceeded safety limit.');
                    }
                    $crcHex = hash_file('crc32b', $asset['path']);
                    if (!is_string($crcHex)) {
                        throw new \RuntimeException('Unable to compute CRC-32 for ZIP entry.');
                    }
                    $crc32 = (int) hexdec($crcHex);
                    [$dosTime, $dosDate] = self::dosTimestamp((string) (($row['captured_at'] ?? null) ?: ($row['created_at'] ?? '')));
                    $nameLen = strlen($entryName);

                    $localHeader = pack(
                        'VvvvvvVVVvv',
                        0x04034B50,
                        20,
                        0x0800,
                        0,
                        $dosTime,
                        $dosDate,
                        $crc32,
                        $size,
                        $size,
                        $nameLen,
                        0
                    ) . $entryName;
                    echo $localHeader;

                    $remaining = $size;
                    while ($remaining > 0 && !connection_aborted()) {
                        $chunk = fread($handle, min(65536, $remaining));
                        if ($chunk === false || $chunk === '') {
                            break;
                        }
                        echo $chunk;
                        $remaining -= strlen($chunk);
                    }
                    if ($remaining > 0 && !connection_aborted()) {
                        throw new \RuntimeException('Short read while streaming ZIP entry.');
                    }

                    $centralDirectory[] = pack(
                        'VvvvvvvVVVvvvvvVV',
                        0x02014B50,
                        (3 << 8) | 20,
                        20,
                        0x0800,
                        0,
                        $dosTime,
                        $dosDate,
                        $crc32,
                        $size,
                        $size,
                        $nameLen,
                        0,
                        0,
                        0,
                        0,
                        0100644 << 16,
                        $offset
                    ) . $entryName;

                    $offset += 30 + $nameLen + $size;
                    $totalStreamed += $size;
                    ++$entryCount;
                } finally {
                    if (is_resource($handle)) {
                        fclose($handle);
                    }
                    if ($asset['temporary'] && is_file($asset['path'])) {
                        @unlink($asset['path']);
                    }
                }
            }

            if (!connection_aborted()) {
                $cdData = implode('', $centralDirectory);
                $cdSize = strlen($cdData);
                echo $cdData;
                echo pack(
                    'VvvvvVVv',
                    0x06054B50,
                    0,
                    0,
                    $entryCount,
                    $entryCount,
                    $cdSize,
                    $offset,
                    0
                );
                flush();
            }
        } finally {
            ignore_user_abort((bool) $previousAbort);
        }
        exit;
    }

    /** @param array<string, bool> $usedLower */
    public static function sanitizeEntryName(array $row, array &$usedLower): string
    {
        $ext = strtolower((string) preg_replace('/[^a-z0-9]+/i', '', (string) ($row['extension'] ?? '')));
        $raw = is_string($row['filename'] ?? null) ? $row['filename'] : '';
        $parts = explode('/', str_replace('\\', '/', $raw));
        $base = (string) end($parts);
        $base = mb_scrub($base, 'UTF-8');
        $base = (string) preg_replace('/[\x00-\x1F\x7F]/u', '', $base);
        $base = (string) preg_replace('/[\/\\\\:*?"<>|]/u', '_', $base);
        $base = trim($base, ". \t\n\r\0\x0B");

        $stem = $base;
        if ($ext !== '') {
            $suffix = '.' . $ext;
            if (strlen($base) > strlen($suffix) && strtolower(substr($base, -strlen($suffix))) === $suffix) {
                $stem = substr($base, 0, -strlen($suffix));
            } elseif (str_contains($base, '.')) {
                $stem = (string) pathinfo($base, PATHINFO_FILENAME);
            }
        }
        $stem = trim($stem, ". \t\n\r\0\x0B");
        if ($stem === '') {
            $stem = (string) ($row['id'] ?? 'media');
        }
        $stem = mb_substr($stem, 0, 120, 'UTF-8');
        $stem = trim($stem, ". \t\n\r\0\x0B");
        if ($stem === '') {
            $stem = (string) ($row['id'] ?? 'media');
        }

        $candidate = $stem . ($ext !== '' ? '.' . $ext : '');
        $index = 2;
        while (isset($usedLower[strtolower($candidate)])) {
            $candidate = $stem . '-' . $index . ($ext !== '' ? '.' . $ext : '');
            ++$index;
        }
        $usedLower[strtolower($candidate)] = true;
        return $candidate;
    }

    public static function contentDisposition(string $name): string
    {
        $clean = preg_replace('/[\x00-\x1F\x7F"\\\\\/:*?<>|]+/u', '-', $name) ?? 'pagenest-export';
        $clean = trim($clean, " .-");
        if ($clean === '') {
            $clean = 'pagenest-export';
        }
        $clean = mb_substr($clean, 0, 80, 'UTF-8');
        if (!str_ends_with(strtolower($clean), '.zip')) {
            $clean .= '.zip';
        }
        $ascii = preg_replace('/[^A-Za-z0-9._-]+/', '-', $clean) ?? 'pagenest-export.zip';
        $ascii = trim($ascii, '.-');
        if ($ascii === '' || strtolower($ascii) === 'zip' || !str_ends_with(strtolower($ascii), '.zip')) {
            $ascii = 'pagenest-export.zip';
        }
        return 'attachment; filename="' . $ascii . '"; filename*=UTF-8\'\'' . rawurlencode($clean);
    }

    /** @return array{0:int,1:int} */
    private static function dosTimestamp(string $iso): array
    {
        $ts = $iso !== '' ? strtotime($iso) : false;
        if ($ts === false) {
            $ts = time();
        }
        $year = max(1980, min(2107, (int) gmdate('Y', $ts)));
        $month = (int) gmdate('n', $ts);
        $day = (int) gmdate('j', $ts);
        $hour = (int) gmdate('G', $ts);
        $minute = (int) gmdate('i', $ts);
        $second = (int) gmdate('s', $ts);
        return [
            ($hour << 11) | ($minute << 5) | intdiv($second, 2),
            (($year - 1980) << 9) | ($month << 5) | $day,
        ];
    }
}
