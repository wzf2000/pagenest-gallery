<?php

declare(strict_types=1);

namespace Gallery;

/** The private site's read-only exception for explicitly link-visible albums. */
final class PrivateSiteShare
{
    public function __construct(private readonly App $app)
    {
    }

    public function permits(string $method, string $path, ?array $legacyAlias): bool
    {
        if (!($this->app->features['albums'] ?? false)) {
            return false;
        }
        $pageRead = in_array($method, ['GET', 'HEAD'], true);
        if ($pageRead && $legacyAlias !== null && in_array($legacyAlias['kind'], ['album', 'image'], true)) {
            $kind = $legacyAlias['kind'];
            $id = $legacyAlias['target_id'];
        } elseif ($pageRead && preg_match('#^/(album|image)/([a-f0-9]{20})$#D', $path, $viewer)) {
            [, $kind, $id] = $viewer;
        } elseif ($method === 'GET' && preg_match('#^/api/(albums|images)/([a-f0-9]{20})$#D', $path, $detail)) {
            $kind = $detail[1] === 'albums' ? 'album' : 'image';
            $id = $detail[2];
        } elseif ($method === 'GET' && $path === '/api/images') {
            $id = $_GET['album'] ?? null;
            if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)
                || array_diff_key($_GET, array_flip(['album', 'page', 'sort', 'q']))) {
                return false;
            }
            $kind = 'album';
        } else {
            return false;
        }

        // Keep the permission check and the later read on the same SQLite snapshot.
        // The request connection closes the read transaction after dispatch.
        $this->app->db->beginTransaction();
        if ($kind === 'image') {
            $query = $this->app->db->prepare('SELECT * FROM images WHERE id = ?');
            $query->execute([$id]);
            $image = $query->fetch();
            $query->closeCursor();
            if (!$image || !is_string($image['album_id']) || !$this->app->imageVisible($image)) {
                $this->app->db->rollBack();
                return false;
            }
            $id = $image['album_id'];
        }
        $album = $this->app->albumRecord($id);
        $access = new AlbumAccess($this->app);
        if ($album && $album['visibility'] === 'unlisted'
            && $access->visible($album) && $access->effectiveVisibility($album) === 'unlisted') {
            return true;
        }
        $this->app->db->rollBack();
        return false;
    }
}
