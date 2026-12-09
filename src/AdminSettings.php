<?php
declare(strict_types=1);

namespace Gallery;

use Gallery\Storage\ObjectClient;
use Gallery\Storage\StorageManager;

/** Configuration-only storage diagnostics; never creates requests or exposes credentials. */
final class AdminSettings
{
    public function __construct(private readonly App $app)
    {
    }

    public function storageStatus(): array
    {
        Roles::requireAdmin($this->app);
        $storage = $this->app->config['storage'] ?? [];
        $configured = is_array($storage['profiles'] ?? null) ? $storage['profiles'] : [];
        $active = is_string($storage['active'] ?? null) ? $storage['active'] : 'local';
        $pins = [];
        foreach ($this->app->db->query('SELECT storage_profile,storage_fingerprint,COUNT(*) AS total FROM images GROUP BY storage_profile,storage_fingerprint')->fetchAll() as $row) {
            $pins[$row['storage_profile']][] = ['fingerprint' => $row['storage_fingerprint'], 'total' => (int) $row['total']];
        }
        $ids = array_unique(array_merge(['local', $active], array_keys($configured), array_keys($pins)));
        sort($ids, SORT_STRING);
        $profiles = [];
        foreach ($ids as $id) {
            $valid = $id === 'local';
            $driver = $id === 'local' ? 'local' : 'unavailable';
            $fingerprint = '';
            if ($id !== 'local') {
                try {
                    $profile = $configured[$id] ?? null;
                    if (!is_array($profile)) throw new \RuntimeException('Unavailable storage profile.');
                    new ObjectClient($profile); // Local validation only; constructor performs no I/O.
                    $fingerprint = StorageManager::fingerprint($profile);
                    $driver = $profile['driver'];
                    $valid = true;
                } catch (\Throwable) {
                    $valid = false;
                }
            }
            $total = 0;
            $mismatches = 0;
            foreach ($pins[$id] ?? [] as $pin) {
                $total += $pin['total'];
                if (!$valid || !is_string($pin['fingerprint']) || !hash_equals($fingerprint, $pin['fingerprint'])) $mismatches += $pin['total'];
            }
            $profiles[] = ['profile' => $id, 'driver' => $driver, 'configured' => $valid,
                'active' => $id === $active, 'pinned_images' => $total,
                'profile_match' => $mismatches === 0, 'mismatched_images' => $mismatches];
        }
        $local = $this->app->config['storage_dir'];
        return ['active_profile' => $active, 'profiles' => $profiles,
            'pending_cleanup' => (int) $this->app->db->query('SELECT COUNT(*) FROM storage_cleanup')->fetchColumn(),
            'local_filesystem_ready' => is_dir($local) && is_writable($local),
            'network_checked' => false, 'credentials_exposed' => false];
    }
}
