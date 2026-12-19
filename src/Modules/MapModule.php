<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use PDO;

/** Owner-only private footprints map clustering and EXIF/camera gear analytics. */
final class MapModule
{
    private const MAX_CLUSTER_ITEMS = 36;
    private const DEFAULT_GRID = 6.0;
    private const MIN_GRID = 0.25;
    private const MAX_GRID = 30.0;

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path === '/api/map/points') {
            $this->app->requireFeature('photo_map');
            $this->app->requireFeature('accounts');
            if ($method !== 'GET') {
                throw new HttpError(405, '足迹地图接口仅支持 GET 请求');
            }
            $this->mapPoints();
        }
        if ($path === '/api/account/photo-stats') {
            $this->app->requireFeature('accounts');
            if ($method !== 'GET') {
                throw new HttpError(405, '摄影统计接口仅支持 GET 请求');
            }
            $this->photoStats();
        }
        return false;
    }

    private function mapPoints(): never
    {
        $user = $this->app->requireUser();

        $yearRaw = $_GET['year'] ?? '';
        $cameraRaw = $_GET['camera'] ?? '';
        $gridRaw = $_GET['grid'] ?? '';

        if (!is_string($yearRaw) || !is_string($cameraRaw) || !is_string($gridRaw)) {
            throw new HttpError(422, '地图查询参数格式无效');
        }
        $year = trim($yearRaw);
        if ($year !== '' && (!preg_match('/^\d{4}$/D', $year) || (int) $year < 1900 || (int) $year > 2100)) {
            throw new HttpError(422, '年份筛选格式需为 YYYY');
        }
        $camera = trim($cameraRaw);
        if (!mb_check_encoding($camera, 'UTF-8') || mb_strlen($camera, 'UTF-8') > 100) {
            throw new HttpError(422, '相机筛选参数无效');
        }
        $cameraNeedle = mb_strtolower($camera, 'UTF-8');

        $grid = self::DEFAULT_GRID;
        $gridTrim = trim($gridRaw);
        if ($gridTrim !== '') {
            if (!is_numeric($gridTrim)) {
                throw new HttpError(422, '聚类网格度数必须为数字');
            }
            $parsedGrid = (float) $gridTrim;
            if (!is_finite($parsedGrid) || $parsedGrid <= 0.0) {
                throw new HttpError(422, '聚类网格度数必须为正数');
            }
            $grid = max(self::MIN_GRID, min(self::MAX_GRID, $parsedGrid));
        }

        $stmt = $this->app->db->prepare(
            'SELECT id, title, filename, width, height, mime, extension, gps_lat, gps_lng, '
            . 'captured_at, created_at, exif_mode, exif_json '
            . 'FROM images '
            . 'WHERE user_id = ? AND deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL '
            . 'ORDER BY COALESCE(NULLIF(captured_at, \'\'), created_at) DESC, id DESC'
        );
        $stmt->execute([$user['id']]);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $base = $this->app->baseUrl();
        $yearCounts = [];
        $cameraCounts = [];
        $validRows = [];

        foreach ($rows as $row) {
            $lat = (float) $row['gps_lat'];
            $lng = (float) $row['gps_lng'];
            if (!is_finite($lat) || !is_finite($lng) || $lat < -90.0 || $lat > 90.0 || $lng < -180.0 || $lng > 180.0) {
                continue;
            }
            $captured = is_string($row['captured_at'] ?? null) && $row['captured_at'] !== ''
                ? $row['captured_at']
                : (string) ($row['created_at'] ?? '');
            $rowYear = preg_match('/^(\d{4})/', $captured, $ym) ? $ym[1] : '';
            if ($rowYear !== '') {
                $yearCounts[$rowYear] = ($yearCounts[$rowYear] ?? 0) + 1;
            }
            $exif = $this->decodeExif($row);
            $cameraLabel = self::formatCameraName($exif);
            if ($cameraLabel !== '') {
                $cameraCounts[$cameraLabel] = ($cameraCounts[$cameraLabel] ?? 0) + 1;
            }
            $validRows[] = [
                'row' => $row,
                'lat' => $lat,
                'lng' => $lng,
                'captured_at' => $captured,
                'year' => $rowYear,
                'camera' => $cameraLabel,
            ];
        }

        $availableYears = array_keys($yearCounts);
        rsort($availableYears, SORT_STRING);
        arsort($cameraCounts, SORT_NUMERIC);
        $availableCameras = [];
        foreach (array_slice($cameraCounts, 0, 30, true) as $camName => $camCount) {
            $availableCameras[] = ['name' => $camName, 'count' => $camCount];
        }

        $buckets = [];
        $matched = 0;
        foreach ($validRows as $entry) {
            if ($year !== '' && $entry['year'] !== $year) {
                continue;
            }
            if ($cameraNeedle !== '' && !str_contains(mb_strtolower($entry['camera'], 'UTF-8'), $cameraNeedle)) {
                continue;
            }
            ++$matched;
            $lat = $entry['lat'];
            $lng = $entry['lng'];
            $cellLat = (int) floor(($lat + 90.0) / $grid);
            $cellLng = (int) floor(($lng + 180.0) / $grid);
            $key = $cellLat . '_' . $cellLng;
            if (!isset($buckets[$key])) {
                $buckets[$key] = [
                    'id' => 'c_' . $key,
                    'sum_lat' => 0.0,
                    'sum_lng' => 0.0,
                    'min_lat' => $lat,
                    'max_lat' => $lat,
                    'min_lng' => $lng,
                    'max_lng' => $lng,
                    'count' => 0,
                    'items' => [],
                ];
            }
            $buckets[$key]['sum_lat'] += $lat;
            $buckets[$key]['sum_lng'] += $lng;
            $buckets[$key]['min_lat'] = min($buckets[$key]['min_lat'], $lat);
            $buckets[$key]['max_lat'] = max($buckets[$key]['max_lat'], $lat);
            $buckets[$key]['min_lng'] = min($buckets[$key]['min_lng'], $lng);
            $buckets[$key]['max_lng'] = max($buckets[$key]['max_lng'], $lng);
            ++$buckets[$key]['count'];
            if (count($buckets[$key]['items']) < self::MAX_CLUSTER_ITEMS) {
                $r = $entry['row'];
                $buckets[$key]['items'][] = [
                    'id' => (string) $r['id'],
                    'title' => (string) ($r['title'] !== '' ? $r['title'] : $r['filename']),
                    'thumb_url' => $base . '/media/' . rawurlencode((string) $r['id']) . '/thumb',
                    'captured_at' => $entry['captured_at'] !== '' ? $entry['captured_at'] : null,
                    'camera' => $entry['camera'] !== '' ? $entry['camera'] : null,
                ];
            }
        }

        $clusters = [];
        foreach ($buckets as $bucket) {
            $count = $bucket['count'];
            $clusters[] = [
                'id' => $bucket['id'],
                'lat' => round($bucket['sum_lat'] / $count, 4),
                'lng' => round($bucket['sum_lng'] / $count, 4),
                'count' => $count,
                'bounds' => [
                    'min_lat' => round($bucket['min_lat'], 4),
                    'max_lat' => round($bucket['max_lat'], 4),
                    'min_lng' => round($bucket['min_lng'], 4),
                    'max_lng' => round($bucket['max_lng'], 4),
                ],
                'sample' => $bucket['items'][0],
                'items' => $bucket['items'],
            ];
        }
        usort($clusters, static function (array $a, array $b): int {
            if ($a['count'] !== $b['count']) {
                return $b['count'] <=> $a['count'];
            }
            return strcmp($a['id'], $b['id']);
        });

        $this->app->json([
            'total_geotagged' => count($validRows),
            'matched_count' => $matched,
            'grid' => $grid,
            'filters' => [
                'year' => $year,
                'camera' => $camera,
            ],
            'available_years' => $availableYears,
            'available_cameras' => $availableCameras,
            'clusters' => $clusters,
        ]);
    }

    private function photoStats(): never
    {
        $user = $this->app->requireUser();

        $stmt = $this->app->db->prepare(
            'SELECT mime, size, is_favorite, exif_mode, exif_json, gps_lat, gps_lng, captured_at, created_at '
            . 'FROM images WHERE user_id = ? AND deleted_at IS NULL'
        );
        $stmt->execute([$user['id']]);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        $imagesCount = 0;
        $videosCount = 0;
        $favoritesCount = 0;
        $withExifCount = 0;
        $withLocationCount = 0;
        $totalBytes = 0;

        $cameraCounts = [];
        $cameraTotal = 0;

        $focalBuckets = [
            '<24mm' => 0,
            '24-35mm' => 0,
            '36-55mm' => 0,
            '56-85mm' => 0,
            '86-200mm' => 0,
            '>200mm' => 0,
        ];
        $focalTotal = 0;

        $apertureBuckets = [
            '≤f/1.8' => 0,
            'f/2–f/2.8' => 0,
            'f/3.2–f/5.6' => 0,
            '≥f/6.3' => 0,
        ];
        $apertureTotal = 0;

        $isoBuckets = [
            '≤200' => 0,
            '201–800' => 0,
            '801–3200' => 0,
            '>3200' => 0,
        ];
        $isoTotal = 0;

        $formatCounts = [];

        $monthlyCounts = [];
        $monthAnchor = new \DateTimeImmutable('first day of this month', new \DateTimeZone('UTC'));
        for ($i = 11; $i >= 0; --$i) {
            $ym = $monthAnchor->modify("-{$i} months")->format('Y-m');
            $monthlyCounts[$ym] = 0;
        }

        foreach ($rows as $row) {
            $mime = (string) ($row['mime'] ?? '');
            $size = max(0, (int) ($row['size'] ?? 0));
            $totalBytes += $size;
            if (str_starts_with($mime, 'video/')) {
                ++$videosCount;
            } else {
                ++$imagesCount;
            }
            if ((int) ($row['is_favorite'] ?? 0) === 1) {
                ++$favoritesCount;
            }
            if ($row['gps_lat'] !== null && $row['gps_lng'] !== null) {
                ++$withLocationCount;
            }

            if ($mime !== '') {
                if (!isset($formatCounts[$mime])) {
                    $formatCounts[$mime] = ['mime' => $mime, 'label' => self::formatMimeLabel($mime), 'count' => 0, 'bytes' => 0];
                }
                ++$formatCounts[$mime]['count'];
                $formatCounts[$mime]['bytes'] += $size;
            }

            $dateSource = is_string($row['captured_at'] ?? null) && strlen($row['captured_at']) >= 7
                ? $row['captured_at']
                : (string) ($row['created_at'] ?? '');
            if (strlen($dateSource) >= 7) {
                $ym = substr($dateSource, 0, 7);
                if (array_key_exists($ym, $monthlyCounts)) {
                    ++$monthlyCounts[$ym];
                }
            }

            $exif = $this->decodeExif($row);
            if ($exif === []) {
                continue;
            }
            ++$withExifCount;

            $cameraName = self::formatCameraName($exif);
            if ($cameraName !== '') {
                $cameraCounts[$cameraName] = ($cameraCounts[$cameraName] ?? 0) + 1;
                ++$cameraTotal;
            }

            $focal = self::parseNumber($exif['focal_length'] ?? null) ?? self::parseNumber($exif['focal_length_35mm'] ?? null);
            if ($focal !== null && $focal > 0.0) {
                ++$focalTotal;
                if ($focal < 24.0) {
                    ++$focalBuckets['<24mm'];
                } elseif ($focal <= 35.0) {
                    ++$focalBuckets['24-35mm'];
                } elseif ($focal <= 55.0) {
                    ++$focalBuckets['36-55mm'];
                } elseif ($focal <= 85.0) {
                    ++$focalBuckets['56-85mm'];
                } elseif ($focal <= 200.0) {
                    ++$focalBuckets['86-200mm'];
                } else {
                    ++$focalBuckets['>200mm'];
                }
            }

            $aperture = self::parseNumber($exif['f_number'] ?? null);
            if ($aperture !== null && $aperture > 0.0) {
                ++$apertureTotal;
                if ($aperture <= 1.85) {
                    ++$apertureBuckets['≤f/1.8'];
                } elseif ($aperture <= 2.9) {
                    ++$apertureBuckets['f/2–f/2.8'];
                } elseif ($aperture <= 5.8) {
                    ++$apertureBuckets['f/3.2–f/5.6'];
                } else {
                    ++$apertureBuckets['≥f/6.3'];
                }
            }

            $iso = self::parseNumber($exif['iso'] ?? null);
            if ($iso !== null && $iso > 0.0) {
                ++$isoTotal;
                if ($iso <= 200.0) {
                    ++$isoBuckets['≤200'];
                } elseif ($iso <= 800.0) {
                    ++$isoBuckets['201–800'];
                } elseif ($iso <= 3200.0) {
                    ++$isoBuckets['801–3200'];
                } else {
                    ++$isoBuckets['>3200'];
                }
            }
        }

        arsort($cameraCounts, SORT_NUMERIC);
        $cameras = [];
        foreach (array_slice($cameraCounts, 0, 10, true) as $name => $count) {
            $cameras[] = [
                'name' => $name,
                'count' => $count,
                'percent' => $cameraTotal > 0 ? round($count / $cameraTotal * 100.0, 1) : 0.0,
            ];
        }

        $formatBuckets = static function (array $buckets, int $total): array {
            $out = [];
            foreach ($buckets as $label => $count) {
                $out[] = [
                    'label' => $label,
                    'count' => $count,
                    'percent' => $total > 0 ? round($count / $total * 100.0, 1) : 0.0,
                ];
            }
            return $out;
        };

        $monthly = [];
        foreach ($monthlyCounts as $ym => $count) {
            $monthly[] = ['month' => $ym, 'count' => $count];
        }

        $mediaTotal = $imagesCount + $videosCount;
        $formats = array_values($formatCounts);
        usort($formats, static function (array $a, array $b): int {
            if ($a['count'] !== $b['count']) {
                return $b['count'] <=> $a['count'];
            }
            return strcmp($a['mime'], $b['mime']);
        });
        foreach ($formats as &$fmt) {
            $fmt['percent'] = $mediaTotal > 0 ? round($fmt['count'] / $mediaTotal * 100.0, 1) : 0.0;
        }
        unset($fmt);

        $this->app->json([
            'totals' => [
                'images' => $imagesCount,
                'videos' => $videosCount,
                'media' => $mediaTotal,
                'favorites' => $favoritesCount,
                'with_exif' => $withExifCount,
                'with_location' => $withLocationCount,
                'total_bytes' => $totalBytes,
            ],
            'cameras' => $cameras,
            'focal_lengths' => $formatBuckets($focalBuckets, $focalTotal),
            'apertures' => $formatBuckets($apertureBuckets, $apertureTotal),
            'isos' => $formatBuckets($isoBuckets, $isoTotal),
            'monthly' => $monthly,
            'formats' => $formats,
        ]);
    }

    /** @return array<string, mixed> */
    private function decodeExif(array $row): array
    {
        if (($row['exif_mode'] ?? 'preserve') !== 'preserve') {
            return [];
        }
        $raw = $row['exif_json'] ?? '';
        if (!is_string($raw) || $raw === '' || $raw === '{}') {
            return [];
        }
        try {
            $decoded = json_decode($raw, true, 8, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return [];
        }
        return is_array($decoded) && !array_is_list($decoded) ? $decoded : [];
    }

    private static function formatCameraName(array $exif): string
    {
        $make = is_string($exif['make'] ?? null) ? trim($exif['make']) : '';
        $model = is_string($exif['model'] ?? null) ? trim($exif['model']) : '';
        if ($make === '' && $model === '') {
            return '';
        }
        if ($model === '') {
            return $make;
        }
        if ($make === '' || str_starts_with(mb_strtolower($model, 'UTF-8'), mb_strtolower($make, 'UTF-8'))) {
            return $model;
        }
        return $make . ' ' . $model;
    }

    private static function parseNumber(mixed $raw): ?float
    {
        if (is_int($raw) || is_float($raw)) {
            $val = (float) $raw;
            return is_finite($val) ? $val : null;
        }
        if (!is_string($raw)) {
            return null;
        }
        if (preg_match('/(\d+(?:\.\d+)?)/', $raw, $m)) {
            $val = (float) $m[1];
            return is_finite($val) ? $val : null;
        }
        return null;
    }

    private static function formatMimeLabel(string $mime): string
    {
        return match ($mime) {
            'image/jpeg' => 'JPEG',
            'image/png' => 'PNG',
            'image/webp' => 'WebP',
            'image/gif' => 'GIF',
            'image/bmp' => 'BMP',
            'image/avif' => 'AVIF',
            'video/mp4' => 'MP4',
            'video/quicktime' => 'MOV',
            'video/webm' => 'WebM',
            default => strtoupper(explode('/', $mime)[1] ?? $mime),
        };
    }
}
