<?php
declare(strict_types=1);
namespace Gallery;

use PDO;

/** Optional read-performance indexes; existing schema 7 data is never rewritten. */
final class ListingIndexes
{
    public const DEFINITIONS = [
        'images_listing_public12' => 'images(visibility,moderation_status,created_at DESC,id DESC,album_id,user_id,expires_at,sensitive)',
        'images_listing_owner12' => 'images(user_id,created_at DESC,id DESC,visibility,moderation_status,album_id,expires_at,sensitive)',
        'images_listing_album12' => 'images(album_id,created_at DESC,id DESC,visibility,moderation_status,user_id,expires_at,sensitive)',
    ];

    public static function ensure(PDO $db): void
    {
        foreach (self::DEFINITIONS as $name => $definition) $db->exec("CREATE INDEX IF NOT EXISTS $name ON $definition");
    }
}
