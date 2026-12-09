<?php
declare(strict_types=1);

namespace Gallery;

/** One album/ancestor ACL shared by pages, listings and every media variant. */
final class AlbumAccess
{
    public const MAX_DEPTH = 8;

    public function __construct(private readonly App $app)
    {
    }

    /** Root-to-leaf chain; broken, cyclic and over-deep imports fail closed. */
    public function chain(array $album): array
    {
        $chain = [];
        $seen = [];
        while (true) {
            $id = $album['id'] ?? null;
            if (!is_string($id) || isset($seen[$id]) || count($chain) >= self::MAX_DEPTH) {
                return [];
            }
            $seen[$id] = true;
            $chain[] = $album;
            $parent = $album['parent_id'] ?? null;
            if ($parent === null || $parent === '') {
                return array_reverse($chain);
            }
            $album = $this->app->albumRecord($parent);
            if (!$album) {
                return [];
            }
        }
    }

    public function inspect(array $album, bool $discovery = false): array
    {
        $chain = $this->chain($album);
        $result = ['allowed' => false, 'locked' => false, 'unlock_album_id' => null,
            'restriction' => 'private', 'chain' => $chain];
        if ($chain === []) {
            return $result;
        }
        $result['restriction'] = $this->restriction($chain, false);
        foreach ($chain as $node) {
            if (!$this->app->contentVisible($node, $discovery)) return $result;
            $owned = $this->app->user !== null && $node['user_id'] === $this->app->user['id'];
            if ($discovery) {
                if ($node['visibility'] !== 'public' || !empty($node['password_hash'])) {
                    return $result;
                }
            } elseif ($node['visibility'] === 'private' && !$owned) {
                return $result;
            }
        }
        // Private nodes take precedence over password prompts so hidden parent
        // metadata never becomes visible through a child or an unlock oracle.
        if (!$discovery) {
            foreach ($chain as $node) {
                $owned = $this->app->user !== null && $node['user_id'] === $this->app->user['id'];
                if (!$owned && !empty($node['password_hash']) && !$this->unlocked($node)) {
                    $result['locked'] = true;
                    $result['unlock_album_id'] = $node['id'];
                    return $result;
                }
            }
        }
        $result['allowed'] = true;
        return $result;
    }

    public function visible(array $album, bool $discovery = false): bool
    {
        return $this->inspect($album, $discovery)['allowed'];
    }

    public function discoverable(array $album): bool
    {
        return $this->visible($album, true);
    }

    /** Access/caching classification; passwords must never become public cache. */
    public function effectiveVisibility(array $album): string
    {
        $chain = $this->chain($album);
        return $chain === [] ? 'private' : $this->restriction($chain, true);
    }

    /** Materialize this restriction when an object leaves its former parent. */
    public function inheritedRestriction(array $album): string
    {
        return $this->effectiveVisibility($album);
    }

    public function unlock(array $album): void
    {
        $_SESSION['album_unlocks'][$album['id']] = $this->proof($album);
        // This is a browser convenience, never a bearer credential or URL token.
        if (count($_SESSION['album_unlocks']) > 100) {
            array_shift($_SESSION['album_unlocks']);
        }
    }

    private function unlocked(array $album): bool
    {
        $proof = $_SESSION['album_unlocks'][$album['id']] ?? null;
        return is_string($proof) && hash_equals($this->proof($album), $proof);
    }

    private function proof(array $album): string
    {
        return hash('sha256', $album['id'] . ':' . (int) ($album['access_version'] ?? 0) . ':' . ($album['password_hash'] ?? ''));
    }

    private function restriction(array $chain, bool $passwords): string
    {
        $rank = ['public' => 0, 'unlisted' => 1, 'private' => 2];
        $level = 0;
        foreach ($chain as $node) {
            $level = max($level, $rank[$node['visibility']] ?? 2);
            if ($passwords && !empty($node['password_hash'])) {
                $level = 2;
            }
        }
        return array_search($level, $rank, true);
    }
}
