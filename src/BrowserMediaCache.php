<?php
declare(strict_types=1);
namespace Gallery;

/** Bounded signing timestamps; never object bytes or a permission decision. */
final class BrowserMediaCache
{
    public const LIMIT = 128;

    /** Called only after this request's current image and ancestor ACL passed. */
    public static function capability(array &$entries, string $key, int $now, int $ttl, ?int $expiresAt = null): array
    {
        if (!preg_match('/^[a-f0-9]{64}$/D', $key) || $ttl < 1 || $ttl > 300 || $now < 0) {
            throw new \InvalidArgumentException('Invalid browser media cache boundary.');
        }
        $deadline = min($now + $ttl, $expiresAt ?? PHP_INT_MAX);
        if ($deadline <= $now) throw new \InvalidArgumentException('Media capability has expired.');
        if (count($entries) > self::LIMIT) $entries = array_slice($entries, -self::LIMIT, null, true);
        foreach ($entries as $id => $entry) {
            if (!is_array($entry) || !is_int($entry['stamp'] ?? null) || !is_int($entry['until'] ?? null)
                || $entry['stamp'] > $now || $entry['until'] <= $now || $entry['until'] - $entry['stamp'] > 300) {
                unset($entries[$id]);
            }
        }
        $entry = $entries[$key] ?? null;
        if (is_array($entry) && $entry['until'] <= $deadline && $entry['until'] - $entry['stamp'] <= $ttl) {
            unset($entries[$key]);
            $entries[$key] = ['stamp' => $entry['stamp'], 'until' => $entry['until']];
            return $entries[$key] + ['hit' => true];
        }
        $entry = ['stamp' => $now, 'until' => $deadline];
        unset($entries[$key]);
        while (count($entries) >= self::LIMIT) array_shift($entries);
        $entries[$key] = $entry;
        return $entry + ['hit' => false];
    }
}
