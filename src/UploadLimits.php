<?php
declare(strict_types=1);

namespace Gallery;

/** Server ceilings, independent of mutable administrator-selected effective limits. */
final class UploadLimits
{
    private const MAX_BYTES = 256 * 1024 * 1024;
    private const JSON_OVERHEAD = 2 * 1024 * 1024;

    public static function load(): array
    {
        $upload = self::integer('APP_MAX_UPLOAD_BYTES', 10 * 1024 * 1024, 1, self::MAX_BYTES);
        $uploadOverride = getenv('APP_MAX_UPLOAD_BYTES');
        $encoded = intdiv($upload + 2, 3) * 4;
        $defaultJson = $uploadOverride !== false && $uploadOverride !== '' ? $encoded + self::JSON_OVERHEAD : 14 * 1024 * 1024;
        $json = self::integer('APP_MAX_JSON_BYTES', $defaultJson, $encoded + 65536,
            intdiv(self::MAX_BYTES + 2, 3) * 4 + self::JSON_OVERHEAD);
        return [
            'max_upload_bytes' => $upload,
            'max_json_bytes' => $json,
            'max_pixels' => self::integer('APP_MAX_PIXELS', 40_000_000, 1, 100_000_000),
            'max_batch' => self::integer('APP_MAX_BATCH', 10, 1, 50),
        ];
    }

    private static function integer(string $name, int $default, int $minimum, int $maximum): int
    {
        $value = getenv($name);
        if ($value === false || $value === '') return $default;
        if (!preg_match('/^[1-9][0-9]{0,9}$/D', $value) || (int) $value < $minimum || (int) $value > $maximum) {
            throw new \RuntimeException($name . ' is outside its supported range.');
        }
        return (int) $value;
    }
}
