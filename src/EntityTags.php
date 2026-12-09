<?php
declare(strict_types=1);

namespace Gallery;

/** Tags attached to albums and public profiles use the same normalized vocabulary. */
final class EntityTags
{
    public function __construct(private readonly App $app) {}

    public function view(string $kind, string $id): array
    {
        [$table, $column] = $this->table($kind);
        $q = $this->app->db->prepare("SELECT t.id,t.name FROM tags t JOIN {$table} e ON e.tag_id=t.id WHERE e.{$column}=? ORDER BY t.name_key,t.id");
        $q->execute([$id]);
        return $q->fetchAll();
    }

    /** The caller checks ownership, feature flags and CSRF before using this method. */
    public function update(string $kind, string $id, array $input): array
    {
        if (array_keys($input) !== ['tags'] || !is_array($input['tags']) || !array_is_list($input['tags']) || count($input['tags']) > 20) {
            throw new HttpError(422, '请提供标签数组，每项内容最多 20 个标签');
        }
        $tags = [];
        foreach ($input['tags'] as $name) {
            $tag = ContentMetadata::name($name, 50, '标签');
            $tags[$tag['name_key']] ??= $tag;
        }
        [$table, $column] = $this->table($kind);
        $owned = !$this->app->db->inTransaction();
        if ($owned) $this->app->db->beginTransaction();
        try {
            $q = $this->app->db->prepare("DELETE FROM {$table} WHERE {$column}=?");
            $q->execute([$id]);
            $create = $this->app->db->prepare('INSERT INTO tags(id,name,name_key,created_at) VALUES(?,?,?,?) ON CONFLICT(name_key) DO NOTHING');
            $find = $this->app->db->prepare('SELECT id FROM tags WHERE name_key=?');
            $attach = $this->app->db->prepare("INSERT INTO {$table}({$column},tag_id) VALUES(?,?)");
            foreach ($tags as $tag) {
                $create->execute([$this->app->id(), $tag['name'], $tag['name_key'], $this->app->now()]);
                $find->execute([$tag['name_key']]);
                $attach->execute([$id, $find->fetchColumn()]);
            }
            if ($owned) $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($owned && $this->app->db->inTransaction()) $this->app->db->rollBack();
            throw $error;
        }
        return $this->view($kind, $id);
    }

    /** Counts are computed after entity ACLs, never from private associations. */
    public function discoveryCounts(bool $mine): array
    {
        $visibleAlbums = []; $visibleUsers = []; $counts = [];
        if ($this->app->features['albums']) {
            foreach ($this->app->db->query('SELECT * FROM albums') as $album) {
                if ($mine && $album['user_id'] !== ($this->app->user['id'] ?? null)) continue;
                if ($this->app->albumVisible($album, !$mine)) $visibleAlbums[$album['id']] = true;
            }
        }
        if ($this->app->features['accounts']) {
            $policy = new MediaPolicy($this->app);
            foreach ($this->app->db->query('SELECT id,profile_private,content_blocked,status FROM users') as $user) {
                if ($mine && $user['id'] !== ($this->app->user['id'] ?? null)) continue;
                if (!$mine && ((bool) $user['profile_private'] || (bool) $user['content_blocked'] || $user['status'] !== 'active')) continue;
                if ($policy->profileVisible($user)) $visibleUsers[$user['id']] = true;
            }
        }
        foreach ([['album_tags','album_id',$visibleAlbums,'album_count'], ['user_tags','user_id',$visibleUsers,'user_count']] as [$table,$column,$visible,$key]) {
            foreach ($this->app->db->query("SELECT {$column} entity_id,tag_id FROM {$table}") as $row) {
                if (isset($visible[$row['entity_id']])) $counts[$row['tag_id']][$key] = ($counts[$row['tag_id']][$key] ?? 0) + 1;
            }
        }
        return $counts;
    }

    private function table(string $kind): array
    {
        return match ($kind) {
            'album' => ['album_tags', 'album_id'],
            'user' => ['user_tags', 'user_id'],
            default => throw new \InvalidArgumentException('Unknown entity taxonomy.'),
        };
    }
}
