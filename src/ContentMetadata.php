<?php
declare(strict_types=1);

namespace Gallery;

/** Optional content taxonomy shared by upload, edit, discovery and detail APIs. */
final class ContentMetadata
{
    private static ?\WeakMap $readModels = null;

    public function __construct(private readonly App $app)
    {
    }

    /** Validate request metadata before an upload creates files or database rows. */
    public function validateInput(array $input): array
    {
        $fields = [];
        if (array_key_exists('tags', $input)) {
            $this->app->requireFeature('tags');
            if (!is_array($input['tags']) || !array_is_list($input['tags']) || count($input['tags']) > 20) {
                throw new HttpError(422, '标签需要为数组，每张图片最多 20 个标签');
            }
            $tags = [];
            foreach ($input['tags'] as $name) {
                $tag = self::name($name, 50, '标签');
                $tags[$tag['name_key']] ??= $tag;
            }
            $fields['tags'] = array_values($tags);
        }
        if (array_key_exists('category_id', $input)) {
            $this->app->requireFeature('categories');
            $id = $input['category_id'];
            if ($id === '' || $id === null) {
                $fields['category_id'] = null;
            } else {
                if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)) {
                    throw new HttpError(422, '分类标识无效');
                }
                $query = $this->app->db->prepare('SELECT id FROM categories WHERE id = ?');
                $query->execute([$id]);
                if ($query->fetchColumn() === false) {
                    throw new HttpError(404, '未找到该分类');
                }
                $fields['category_id'] = $id;
            }
        }
        return $fields;
    }

    /**
     * $createdUpload is trusted caller context for a newly inserted guest upload.
     * Never obtain this flag from request input. Existing guest content is immutable.
     */
    public function apply(string $imageId, array $input, bool $createdUpload = false, bool $syncSearch = true): void
    {
        $fields = $this->validateInput($input);
        if ($fields === []) {
            return;
        }
        if (self::$readModels !== null) unset(self::$readModels[$this->app]);
        $query = $this->app->db->prepare('SELECT user_id, deleted_at FROM images WHERE id = ?');
        $query->execute([$imageId]);
        $image = $query->fetch();
        if (!$image || ($image['deleted_at'] ?? null) !== null) {
            throw new HttpError(404, '未找到该图片');
        }
        if (!$createdUpload) {
            $user = $this->app->requireUser();
            if ($image['user_id'] !== $user['id']) {
                $this->app->requireAdmin();
            }
        }
        $transaction = !$this->app->db->inTransaction();
        if ($transaction) {
            $this->app->db->beginTransaction();
        }
        try {
            if (array_key_exists('category_id', $fields)) {
                $query = $this->app->db->prepare('UPDATE images SET category_id = ?, updated_at = ? WHERE id = ?');
                $query->execute([$fields['category_id'], $this->app->now(), $imageId]);
            }
            if (array_key_exists('tags', $fields)) {
                $query = $this->app->db->prepare('DELETE FROM image_tags WHERE image_id = ?');
                $query->execute([$imageId]);
                $create = $this->app->db->prepare('INSERT INTO tags (id, name, name_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name_key) DO NOTHING');
                $find = $this->app->db->prepare('SELECT id FROM tags WHERE name_key = ?');
                $attach = $this->app->db->prepare('INSERT INTO image_tags (image_id, tag_id) VALUES (?, ?)');
                foreach ($fields['tags'] as $tag) {
                    $create->execute([$this->app->id(), $tag['name'], $tag['name_key'], $this->app->now()]);
                    $find->execute([$tag['name_key']]);
                    $attach->execute([$imageId, $find->fetchColumn()]);
                }
                $query = $this->app->db->prepare('UPDATE images SET updated_at = ? WHERE id = ?');
                $query->execute([$this->app->now(), $imageId]);
                if ($syncSearch) {
                    SearchIndex::syncImage($this->app->db, $imageId);
                }
            }
            if ($transaction) {
                $this->app->db->commit();
            }
        } catch (\Throwable $error) {
            if ($transaction && $this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
    }

    /** Safe, feature-aware additions to the normal image response. */
    public function view(array $image): array
    {
        if (self::$readModels !== null && isset(self::$readModels[$this->app][$image['id']])) {
            return self::$readModels[$this->app][$image['id']];
        }
        $view = [];
        if ($this->app->features['tags'] ?? false) {
            $query = $this->app->db->prepare('SELECT t.id, t.name FROM tags t JOIN image_tags it ON it.tag_id = t.id WHERE it.image_id = ? ORDER BY t.name_key, t.id');
            $query->execute([$image['id']]);
            $view['tags'] = $query->fetchAll();
        }
        if ($this->app->features['categories'] ?? false) {
            $view['category'] = null;
            if (($image['category_id'] ?? null) !== null) {
                $query = $this->app->db->prepare('SELECT id, name FROM categories WHERE id = ?');
                $query->execute([$image['category_id']]);
                $view['category'] = $query->fetch() ?: null;
            }
        }
        return $view;
    }

    /** Batch only the current authorized page; never a global taxonomy cache. */
    public static function prime(App $app, array $images): void
    {
        if ($images === []) return;
        $ids = array_values(array_unique(array_column($images, 'id')));
        $models = array_fill_keys($ids, []);
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        if ($app->features['tags'] ?? false) {
            foreach ($ids as $id) $models[$id]['tags'] = [];
            $q = $app->db->prepare('SELECT it.image_id,t.id,t.name FROM image_tags it JOIN tags t ON t.id=it.tag_id WHERE it.image_id IN (' . $placeholders . ') ORDER BY t.name_key,t.id');
            $q->execute($ids);
            foreach ($q->fetchAll() as $tag) $models[$tag['image_id']]['tags'][] = ['id'=>$tag['id'],'name'=>$tag['name']];
            $q->closeCursor();
        }
        if ($app->features['categories'] ?? false) {
            foreach ($ids as $id) $models[$id]['category'] = null;
            $categoryIds = array_values(array_unique(array_filter(array_column($images, 'category_id'), 'is_string')));
            if ($categoryIds !== []) {
                $q = $app->db->prepare('SELECT id,name FROM categories WHERE id IN (' . implode(',', array_fill(0, count($categoryIds), '?')) . ')');
                $q->execute($categoryIds);
                $categories = [];
                foreach ($q->fetchAll() as $category) $categories[$category['id']] = $category;
                $q->closeCursor();
                foreach ($images as $image) $models[$image['id']]['category'] = $categories[$image['category_id'] ?? ''] ?? null;
            }
        }
        self::$readModels ??= new \WeakMap();
        self::$readModels[$app] = $models;
    }

    /** Name keys provide Unicode-insensitive uniqueness independent of SQLite NOCASE. */
    public static function name(mixed $value, int $maximum = 50, string $label = '名称'): array
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || preg_match('/[\p{Cc},，]/u', $value)) {
            throw new HttpError(422, $label . '格式无效，请分别填写且不要包含逗号');
        }
        $value = trim($value);
        if (class_exists(\Normalizer::class)) {
            $value = \Normalizer::normalize($value, \Normalizer::FORM_KC);
        }
        $value = trim(preg_replace('/\p{Z}+/u', ' ', $value) ?? '');
        if ($value === '' || mb_strlen($value, 'UTF-8') > $maximum) {
            throw new HttpError(422, $label . '需要 1–' . $maximum . ' 个字符');
        }
        return ['name' => $value, 'name_key' => mb_strtolower($value, 'UTF-8')];
    }

    public static function description(mixed $value): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || mb_strlen($value, 'UTF-8') > 1000
            || preg_match('/(?![\t\r\n])\p{Cc}/u', $value)) {
            throw new HttpError(422, '描述需为不超过 1000 个字符的文字');
        }
        return trim($value);
    }
}
