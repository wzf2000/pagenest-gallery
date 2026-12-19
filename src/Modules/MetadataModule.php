<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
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

    private function duplicate(PDOException $error): never
    {
        if (($error->errorInfo[1] ?? null) === 19) {
            throw new HttpError(409, '已存在同名标签或分类');
        }
        throw $error;
    }
}
