<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Additive free-feature schema, executed inside Database's migration transaction. */
final class Schema6
{
    public static function apply(PDO $db): void
    {
        $files = glob(__DIR__ . '/../schema/006-free/*.sql') ?: [];
        sort($files, SORT_STRING);
        foreach ($files as $file) {
            $sql = file_get_contents($file);
            if ($sql === false) throw new \RuntimeException('Unable to load application schema.');
            $db->exec($sql);
        }
    }
}
