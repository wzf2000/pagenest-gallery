<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\ContentMetadata;
use Gallery\EntityTags;
use Gallery\HttpError;
use Gallery\SearchIndex;
use PDOException;

final class MetadataModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if (in_array($path, ['/api/tags/suggest', '/api/tags/popular'], true)) {
            $this->app->requireFeature('tags');
            if ($method !== 'GET') throw new HttpError(405, '标签发现仅支持 GET 请求');
            $this->listing('tags', null, $path === '/api/tags/popular', true);
        }
        if ($path === '/api/tags/merge') {
            $this->app->requireFeature('tags');
            if ($method !== 'POST') throw new HttpError(405, '标签合并仅支持 POST 请求');
            $this->app->requireAdmin();
            $this->app->authorizeMutation();
            $this->mergeTags();
        }
        if ($path === '/api/tags/prune-unused') {
            $this->app->requireFeature('tags');
            if ($method !== 'POST') throw new HttpError(405, '清理孤立标签仅支持 POST 请求');
            $this->app->requireAdmin();
            $this->app->authorizeMutation();
            $this->pruneUnusedTags();
        }
        if (!preg_match('#^/api/(tags|categories)(?:/([a-f0-9]{20}))?$#D', $path, $matches)) {
            return false;
        }
        $type = $matches[1];
        $id = $matches[2] ?? null;
        $this->app->requireFeature($type);
        if ($method === 'GET') {
            $this->listing($type, $id);
        }
        $this->app->requireAdmin();
        $this->app->authorizeMutation();
        if ($method === 'POST' && $id === null) {
            $this->create($type);
        }
        if ($id !== null && $method === 'PATCH') {
            $this->update($type, $id);
        }
        if ($id !== null && $method === 'DELETE') {
            $affectedIds = $type === 'tags' ? SearchIndex::imageIdsForTag($this->app->db, $id) : [];
            $this->app->db->beginTransaction();
            try {
                $query = $this->app->db->prepare('DELETE FROM ' . $type . ' WHERE id = ?');
                $query->execute([$id]);
                if ($query->rowCount() !== 1) {
                    throw new HttpError(404, '未找到该标签或分类');
                }
                if ($affectedIds !== []) {
                    SearchIndex::syncMany($this->app->db, $affectedIds);
                }
                $this->app->db->commit();
            } catch (\Throwable $error) {
                if ($this->app->db->inTransaction()) {
                    $this->app->db->rollBack();
                }
                throw $error;
            }
            $this->app->json(['ok' => true]);
        }
        throw new HttpError(405, '该标签或分类接口不支持此请求方法');
    }

    private function listing(string $type, ?string $id, bool $popular = false, bool $suggest = false): never
    {
        $scope = $_GET['scope'] ?? '';
        $q = $_GET['q'] ?? '';
        if (!is_string($scope) || !in_array($scope, ['', 'mine'], true) || !is_string($q)
            || !mb_check_encoding($q, 'UTF-8') || mb_strlen($q, 'UTF-8') > 100 || preg_match('/\p{Cc}/u', $q)) {
            throw new HttpError(422, '标签或分类查询格式无效');
        }
        $mine = $scope === 'mine';
        if ($mine) {
            $this->app->requireUser();
        }
        // Admin management may include unattached tags, but never changes counts.
        $includeEmpty = ($_GET['include_empty'] ?? '') === '1';
        if ($includeEmpty && $type === 'tags') {
            $this->app->requireAdmin();
        }
        $visible = [];
        $categoryCounts = [];
        $query = $this->app->db->query('SELECT * FROM images WHERE deleted_at IS NULL');
        while ($image = $query->fetch()) {
            if ($mine && $image['user_id'] !== $this->app->user['id']) {
                continue;
            }
            if (!$this->app->imageVisible($image, !$mine)) {
                continue;
            }
            $visible[$image['id']] = true;
            if (($image['category_id'] ?? null) !== null) {
                $key = $image['category_id'];
                $categoryCounts[$key] = ($categoryCounts[$key] ?? 0) + 1;
            }
        }
        $counts = $categoryCounts;
        if ($type === 'tags') {
            $counts = [];
            $query = $this->app->db->query('SELECT image_id, tag_id FROM image_tags');
            while ($relation = $query->fetch()) {
                if (isset($visible[$relation['image_id']])) {
                    $counts[$relation['tag_id']] = ($counts[$relation['tag_id']] ?? 0) + 1;
                }
            }
        }
        $entityCounts = $type === 'tags' ? (new EntityTags($this->app))->discoveryCounts($mine) : [];
        $params = [];
        $where = [];
        if ($id !== null) {
            $where[] = 'id = ?';
            $params[] = $id;
        }
        if ($q !== '') {
            $key = trim($q);
            if (class_exists(\Normalizer::class)) {
                $key = \Normalizer::normalize($key, \Normalizer::FORM_KC);
            }
            $key = mb_strtolower($key, 'UTF-8');
            $where[] = "name_key LIKE ? ESCAPE '\\'";
            $params[] = strtr($key, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']) . '%';
        }
        $query = $this->app->db->prepare('SELECT id, name, description, created_at FROM ' . $type . ($where ? ' WHERE ' . implode(' AND ', $where) : '') . ' ORDER BY name_key, id');
        $query->execute($params);
        $items = [];
        while ($item = $query->fetch()) {
            $item['image_count'] = $counts[$item['id']] ?? 0;
            if ($type === 'tags') {
                $item['album_count'] = $entityCounts[$item['id']]['album_count'] ?? 0;
                $item['user_count'] = $entityCounts[$item['id']]['user_count'] ?? 0;
                $item['count'] = $item['image_count'] + $item['album_count'] + $item['user_count'];
                if ($item['count'] === 0 && !$includeEmpty) continue;
            }
            $item['url'] = '/' . ($type === 'tags' ? 'tag' : 'category') . '/' . $item['id'];
            $items[] = $item;
        }
        if ($id !== null) {
            if ($items === []) {
                throw new HttpError(404, '未找到该标签或分类');
            }
            $this->app->json([$type === 'tags' ? 'tag' : 'category' => $items[0]]);
        }
        if ($popular) usort($items, static fn(array $a,array $b): int => ($b['count'] <=> $a['count']) ?: strcmp(mb_strtolower($a['name'],'UTF-8'), mb_strtolower($b['name'],'UTF-8')) ?: strcmp($a['id'],$b['id']));
        $limit = 200;
        if ($suggest) {
            $value = $_GET['limit'] ?? '20';
            if (!is_string($value) || !preg_match('/^[1-9][0-9]?$/D', $value) || (int) $value > 50) throw new HttpError(422, '标签候选数量需为 1–50');
            $limit = (int) $value;
        }
        $this->app->json(['items' => array_slice($items, 0, $limit)]);
    }

    private function fields(array $input, bool $creating): array
    {
        if (array_diff(array_keys($input), ['name', 'description']) !== [] || (!$creating && $input === [])) {
            throw new HttpError(422, '只可修改名称和描述');
        }
        $fields = [];
        if ($creating || array_key_exists('name', $input)) {
            $fields += ContentMetadata::name($input['name'] ?? null, 50);
        }
        if ($creating || array_key_exists('description', $input)) {
            $fields['description'] = ContentMetadata::description($input['description'] ?? '');
        }
        return $fields;
    }

    private function create(string $type): never
    {
        $fields = $this->fields($this->app->input(), true);
        $id = $this->app->id();
        $now = $this->app->now();
        try {
            $query = $this->app->db->prepare('INSERT INTO ' . $type . ' (id, name, name_key, description, created_at) VALUES (?, ?, ?, ?, ?)');
            $query->execute([$id, $fields['name'], $fields['name_key'], $fields['description'], $now]);
        } catch (PDOException $error) {
            $this->duplicate($error);
        }
        $this->app->json([$type === 'tags' ? 'tag' : 'category' => [
            'id' => $id, 'name' => $fields['name'], 'description' => $fields['description'], 'created_at' => $now, 'image_count' => 0,
            'url' => '/' . ($type === 'tags' ? 'tag' : 'category') . '/' . $id,
        ]], 201);
    }

    private function update(string $type, string $id): never
    {
        $fields = $this->fields($this->app->input(), false);
        $query = $this->app->db->prepare('SELECT id FROM ' . $type . ' WHERE id = ?');
        $query->execute([$id]);
        if ($query->fetchColumn() === false) {
            throw new HttpError(404, '未找到该标签或分类');
        }
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('UPDATE ' . $type . ' SET ' . implode(', ', array_map(static fn (string $key): string => $key . ' = ?', array_keys($fields))) . ' WHERE id = ?');
            $query->execute([...array_values($fields), $id]);
            if ($type === 'tags' && array_key_exists('name', $fields)) {
                SearchIndex::syncByTagId($this->app->db, $id);
            }
            $this->app->db->commit();
        } catch (PDOException $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            $this->duplicate($error);
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['ok' => true]);
    }

    private function mergeTags(): never
    {
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['source_ids', 'target_id']) !== []) {
            throw new HttpError(422, '标签合并参数无效');
        }
        $targetId = $input['target_id'] ?? null;
        $sourceIds = $input['source_ids'] ?? null;
        if (!is_string($targetId) || !preg_match('/^[a-f0-9]{20}$/D', $targetId)) {
            throw new HttpError(422, '目标标签标识无效');
        }
        if (!is_array($sourceIds) || !array_is_list($sourceIds) || count($sourceIds) < 1 || count($sourceIds) > 50) {
            throw new HttpError(422, '请选择 1–50 个待合并的源标签');
        }
        foreach ($sourceIds as $sourceId) {
            if (!is_string($sourceId) || !preg_match('/^[a-f0-9]{20}$/D', $sourceId)) {
                throw new HttpError(422, '源标签标识无效');
            }
        }
        if (count(array_unique($sourceIds, SORT_STRING)) !== count($sourceIds)) {
            throw new HttpError(422, '源标签列表中包含重复项');
        }
        if (in_array($targetId, $sourceIds, true)) {
            throw new HttpError(422, '源标签不能包含目标标签');
        }

        $db = $this->app->db;
        $allIds = [$targetId, ...$sourceIds];
        $allMarks = implode(',', array_fill(0, count($allIds), '?'));
        $sourceMarks = implode(',', array_fill(0, count($sourceIds), '?'));

        $db->exec('BEGIN IMMEDIATE');
        try {
            $lookup = $db->prepare("SELECT id, name, description, created_at FROM tags WHERE id IN ($allMarks)");
            $lookup->execute($allIds);
            $found = [];
            foreach ($lookup->fetchAll(\PDO::FETCH_ASSOC) as $row) {
                $found[(string) $row['id']] = $row;
            }
            $lookup->closeCursor();
            if (count($found) !== count($allIds)) {
                throw new HttpError(404, '目标标签或源标签不存在，请刷新后重试');
            }
            $targetRow = $found[$targetId];
            $sourceNames = [];
            foreach ($sourceIds as $sourceId) {
                $sourceNames[] = (string) $found[$sourceId]['name'];
            }

            $affectedStmt = $db->prepare(
                "SELECT DISTINCT it.image_id FROM image_tags it JOIN images i ON i.id = it.image_id "
                . "WHERE it.tag_id IN ($sourceMarks) AND i.deleted_at IS NULL"
            );
            $affectedStmt->execute($sourceIds);
            $affectedIds = array_values(array_filter($affectedStmt->fetchAll(\PDO::FETCH_COLUMN), 'is_string'));
            $affectedStmt->closeCursor();

            foreach ([['image_tags', 'image_id'], ['album_tags', 'album_id'], ['user_tags', 'user_id']] as [$tbl, $col]) {
                $migrate = $db->prepare("INSERT OR IGNORE INTO $tbl ($col, tag_id) SELECT $col, ? FROM $tbl WHERE tag_id IN ($sourceMarks)");
                $migrate->execute([$targetId, ...$sourceIds]);
                $cleanup = $db->prepare("DELETE FROM $tbl WHERE tag_id IN ($sourceMarks)");
                $cleanup->execute($sourceIds);
            }

            $deleteTags = $db->prepare("DELETE FROM tags WHERE id IN ($sourceMarks)");
            $deleteTags->execute($sourceIds);

            if ($affectedIds !== []) {
                SearchIndex::syncMany($db, $affectedIds);
            }

            AuditLog::record($this->app, 'tag.merge', 'tag', $targetId, [
                'target_id' => $targetId,
                'target_name' => (string) $targetRow['name'],
                'source_ids' => $sourceIds,
                'source_names' => $sourceNames,
                'merged_count' => count($sourceIds),
                'affected_images' => count($affectedIds),
            ]);

            $db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            } else {
                try { $db->exec('ROLLBACK'); } catch (\Throwable) {}
            }
            throw $error;
        }

        $this->app->json([
            'ok' => true,
            'merged_count' => count($sourceIds),
            'affected_images' => count($affectedIds),
            'target' => [
                'id' => $targetRow['id'],
                'name' => $targetRow['name'],
                'description' => $targetRow['description'],
                'created_at' => $targetRow['created_at'],
                'url' => '/tag/' . $targetRow['id'],
            ],
        ]);
    }

    private function pruneUnusedTags(): never
    {
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['dry_run']) !== []) {
            throw new HttpError(422, '清理参数无效');
        }
        $dryRun = array_key_exists('dry_run', $input) ? $input['dry_run'] : true;
        if (!is_bool($dryRun)) {
            throw new HttpError(422, 'dry_run 需为布尔值');
        }

        $db = $this->app->db;
        $orphanSql = 'SELECT id, name FROM tags '
            . 'WHERE NOT EXISTS (SELECT 1 FROM image_tags WHERE tag_id = tags.id) '
            . 'AND NOT EXISTS (SELECT 1 FROM album_tags WHERE tag_id = tags.id) '
            . 'AND NOT EXISTS (SELECT 1 FROM user_tags WHERE tag_id = tags.id) '
            . 'ORDER BY name_key, id';

        if ($dryRun) {
            $rows = $db->query($orphanSql)->fetchAll(\PDO::FETCH_ASSOC);
            $names = array_values(array_map(static fn (array $r): string => (string) $r['name'], $rows));
            $this->app->json([
                'ok' => true,
                'dry_run' => true,
                'count' => count($names),
                'names' => $names,
            ]);
        }

        $db->exec('BEGIN IMMEDIATE');
        try {
            $rows = $db->query($orphanSql)->fetchAll(\PDO::FETCH_ASSOC);
            $ids = array_values(array_map(static fn (array $r): string => (string) $r['id'], $rows));
            $names = array_values(array_map(static fn (array $r): string => (string) $r['name'], $rows));
            if ($ids !== []) {
                foreach (array_chunk($ids, 200) as $chunk) {
                    $marks = implode(',', array_fill(0, count($chunk), '?'));
                    $delete = $db->prepare(
                        "DELETE FROM tags WHERE id IN ($marks) "
                        . 'AND NOT EXISTS (SELECT 1 FROM image_tags WHERE tag_id = tags.id) '
                        . 'AND NOT EXISTS (SELECT 1 FROM album_tags WHERE tag_id = tags.id) '
                        . 'AND NOT EXISTS (SELECT 1 FROM user_tags WHERE tag_id = tags.id)'
                    );
                    $delete->execute($chunk);
                }
            }
            AuditLog::record($this->app, 'tag.prune_unused', 'tag', '', [
                'count' => count($names),
                'names' => array_slice($names, 0, 50),
            ]);
            $db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            } else {
                try { $db->exec('ROLLBACK'); } catch (\Throwable) {}
            }
            throw $error;
        }

        $this->app->json([
            'ok' => true,
            'dry_run' => false,
            'count' => count($names),
            'names' => $names,
        ]);
    }

    private function duplicate(PDOException $error): never
    {
        if (($error->errorInfo[1] ?? null) === 19) {
            throw new HttpError(409, '已存在同名标签或分类');
        }
        throw $error;
    }
}
