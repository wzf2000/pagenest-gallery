<?php
declare(strict_types=1);

namespace Gallery;

/** Bounded query parsing; search never interpolates user-supplied SQL or identifiers. */
final class SearchQuery
{
    public readonly string $type;
    public readonly string $query;
    public readonly string $sort;
    public readonly bool $mine;
    public readonly int $page;
    public readonly int $perPage;
    private array $terms = [];

    public function __construct(array $input)
    {
        $this->type = $this->choice($input['type'] ?? 'images', ['images', 'albums', 'users'], '搜索类型无效');
        $this->sort = $this->choice($input['sort'] ?? 'newest', ['newest', 'oldest', 'title', 'size'], '搜索排序无效');
        if ($this->sort === 'size' && $this->type !== 'images') throw new HttpError(422, '按大小排序仅适用于图片');
        $this->mine = $this->choice($input['scope'] ?? '', ['', 'mine'], '搜索范围无效') === 'mine';
        $this->page = $this->integer($input['page'] ?? '1', 1, 100000, '分页页码无效');
        $this->perPage = $this->integer($input['per_page'] ?? '24', 1, 100, '每页数量需为 1–100');
        $query = $input['q'] ?? '';
        if (!is_string($query) || !mb_check_encoding($query, 'UTF-8') || mb_strlen($query, 'UTF-8') > 1000 || preg_match('/\p{Cc}/u', $query)) {
            throw new HttpError(422, '搜索内容需为不超过 1000 字的单行文字');
        }
        $this->query = trim($query);
        foreach ($this->tokens($this->query) as $token) {
            $field = 'text'; $value = $token;
            if (str_contains($token, ':')) {
                [$field, $value] = explode(':', $token, 2);
                $field = strtolower($field);
                if (!in_array($field, ['title', 'description', 'user', 'tag', 'category', 'after', 'before', 'min_size', 'max_size', 'min_width', 'max_width', 'min_height', 'max_height', 'visibility', 'camera', 'lens', 'mime', 'panorama', 'album', 'color', 'favorite', 'rating', 'flag'], true)) {
                    throw new HttpError(422, '不支持搜索操作符：' . mb_substr($field, 0, 40));
                }
            }
            if ($value === '') throw new HttpError(422, '搜索操作符后需要填写内容');
            if ((in_array($field, ['category', 'camera', 'lens', 'mime', 'panorama', 'album', 'color', 'favorite', 'rating', 'flag'], true)
                || preg_match('/^(?:min|max)_(?:size|width|height)$/D', $field)) && $this->type !== 'images') {
                throw new HttpError(422, '分类、尺寸、大小、颜色及媒体条件仅适用于图片');
            }
            if ($field === 'visibility') $value = $this->choice($value, ['public', 'unlisted', 'private'], '可见范围条件无效');
            if ($field === 'after' || $field === 'before') $value = $this->date($value, $field === 'before');
            elseif (preg_match('/^(?:min|max)_(?:size|width|height)$/D', $field)) $value = $this->measurement($value, str_ends_with($field, '_size'));
            elseif ($field === 'mime') $value = $this->mime($value);
            elseif ($field === 'panorama' || $field === 'favorite') $value = $this->boolean($value);
            elseif ($field === 'color') $value = VisualIndex::parseColorQuery($value);
            elseif ($field === 'rating') $value = $this->ratingQuery($value);
            elseif ($field === 'flag') $value = $this->flagQuery($value);
            $this->terms[] = [$field, $value];
        }
    }

    public function uses(string $field): bool
    {
        return in_array($field, array_column($this->terms, 0), true);
    }

    /** @return array<int, array{0:string,1:mixed}> */
    public function terms(): array
    {
        return $this->terms;
    }

    /** $context contains only tags/category/owner details allowed for this viewer. */
    public function matches(array $row, array $context): bool
    {
        $title = $this->type === 'users' ? ($row['display_name'] ?: $row['username']) : $row['title'];
        $description = $this->type === 'users' ? ($row['bio'] ?? '') : ($row['description'] ?? '');
        $text = implode("\n", [$title, $description, $this->type === 'users' ? $row['username'] : ($row['filename'] ?? '')]);
        foreach ($this->terms as [$field, $value]) {
            $ok = match ($field) {
                'text' => $this->contains($text, $value),
                'title' => $this->contains($title, $value),
                'description' => $this->contains($description, $value),
                'user' => $this->equal($context['username'] ?? '', $value),
                'tag' => $this->any($context['tags'] ?? [], $value),
                'category' => $this->any($context['category'] ?? [], $value),
                'visibility' => ($context['visibility'] ?? $row['visibility'] ?? 'public') === $value,
                'after' => (string) $row['created_at'] >= $value,
                'before' => (string) $row['created_at'] < $value,
                'min_size' => (int) ($row['size'] ?? 0) >= $value,
                'max_size' => (int) ($row['size'] ?? 0) <= $value,
                'min_width' => (int) ($row['width'] ?? 0) >= $value,
                'max_width' => (int) ($row['width'] ?? 0) <= $value,
                'min_height' => (int) ($row['height'] ?? 0) >= $value,
                'max_height' => (int) ($row['height'] ?? 0) <= $value,
                'camera' => $this->matchesCamera($row, $value),
                'lens' => $this->matchesLens($row, $value),
                'mime' => $this->matchesMime((string) ($row['mime'] ?? ''), $value),
                'panorama' => (bool) ($row['is_panorama'] ?? false) === $value,
                'color' => VisualIndex::colorMatchesSpec(
                    is_string($row['dominant_color'] ?? null) ? $row['dominant_color'] : null,
                    is_string($row['palette_json'] ?? null) ? $row['palette_json'] : null,
                    (string) $value
                ),
                'favorite' => !empty($context['allow_favorite']) && (bool) ($row['is_favorite'] ?? false) === $value,
                'rating' => !empty($context['allow_culling']) && $this->matchesRating((int) ($row['rating'] ?? 0), $value),
                'flag' => !empty($context['allow_culling']) && (string) ($row['cull_flag'] ?? 'none') === $value,
                'album' => ($row['album_id'] ?? null) === $value || $this->contains((string) ($context['album_title'] ?? ''), $value),
                default => false,
            };
            if (!$ok) return false;
        }
        return true;
    }

    public function sort(array &$rows): void
    {
        usort($rows, function (array $a, array $b): int {
            $result = match ($this->sort) {
                'title' => strcmp($this->fold($this->label($a)), $this->fold($this->label($b))),
                'size' => (int) $b['size'] <=> (int) $a['size'],
                'oldest' => strcmp($a['created_at'], $b['created_at']),
                default => strcmp($b['created_at'], $a['created_at']),
            };
            return $result !== 0 ? $result : strcmp($a['id'], $b['id']);
        });
    }

    private function tokens(string $query): array
    {
        $tokens = []; $token = ''; $quote = false; $escape = false;
        foreach (preg_split('//u', $query, -1, PREG_SPLIT_NO_EMPTY) ?: [] as $char) {
            if ($escape) {
                if ($char !== '"' && $char !== '\\') throw new HttpError(422, '搜索仅支持转义引号和反斜线');
                $token .= $char; $escape = false; continue;
            }
            if ($char === '\\') { $escape = true; continue; }
            if ($char === '"') { $quote = !$quote; continue; }
            if (!$quote && preg_match('/\s/u', $char)) {
                if ($token !== '') { $tokens[] = $token; $token = ''; }
            } else $token .= $char;
        }
        if ($escape || $quote) throw new HttpError(422, '搜索引号或转义尚未闭合');
        if ($token !== '') $tokens[] = $token;
        if (count($tokens) > 32) throw new HttpError(422, '最多组合 32 个搜索条件');
        return $tokens;
    }

    private function fold(string $value): string
    {
        if (class_exists(\Normalizer::class)) $value = \Normalizer::normalize($value, \Normalizer::FORM_KC) ?: $value;
        return mb_strtolower($value, 'UTF-8');
    }
    private function label(array $row): string { return (string) ($row['title'] ?? (($row['display_name'] ?? '') !== '' ? $row['display_name'] : ($row['username'] ?? ''))); }
    private function contains(string $haystack, string $needle): bool { return str_contains($this->fold($haystack), $this->fold($needle)); }
    private function equal(string $a, string $b): bool { return $a !== '' && $this->fold($a) === $this->fold($b); }
    private function any(array $values, string $value): bool { foreach ($values as $item) if ($this->equal((string) $item, $value)) return true; return false; }
    private function choice(mixed $value, array $allowed, string $message): string { if (!is_string($value) || !in_array($value, $allowed, true)) throw new HttpError(422, $message); return $value; }
    private function integer(mixed $value, int $min, int $max, string $message): int { if ((!is_string($value) && !is_int($value)) || !preg_match('/^(?:0|[1-9][0-9]*)$/D', (string) $value) || (float) $value < $min || (float) $value > $max) throw new HttpError(422, $message); return (int) $value; }
    private function measurement(string $value, bool $size): int
    {
        if (!preg_match($size ? '/^(0|[1-9][0-9]*)([KMG]i?B?|B)?$/iD' : '/^(0|[1-9][0-9]*)$/D', $value, $m)) throw new HttpError(422, '大小或尺寸条件需要非负整数，可用 KB/MB/GB');
        $suffix = strtoupper($m[2] ?? '');
        $factor = $suffix === '' || $suffix === 'B' ? 1 : 1024 ** (strpos('KMG', $suffix[0]) + 1);
        $number = (float) $m[1] * $factor;
        if ($number > PHP_INT_MAX) throw new HttpError(422, '大小或尺寸条件过大');
        return (int) $number;
    }
    private function date(string $value, bool $before): string
    {
        $date = \DateTimeImmutable::createFromFormat('!Y-m-d', $value, new \DateTimeZone('UTC'));
        if (!$date || $date->format('Y-m-d') !== $value) throw new HttpError(422, '日期条件需为有效的 YYYY-MM-DD');
        return ($before ? $date->modify('+1 day') : $date)->format('Y-m-d\TH:i:s\Z');
    }

    private function mime(string $value): string
    {
        $normalized = strtolower(trim($value));
        if (in_array($normalized, ['image', 'video', 'image/*', 'video/*'], true)) {
            return str_ends_with($normalized, '/*') ? substr($normalized, 0, -2) : $normalized;
        }
        if (!preg_match('/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/D', $normalized)) {
            throw new HttpError(422, 'MIME 条件无效，可使用 image、video 或具体类型如 image/webp');
        }
        return $normalized;
    }

    private function boolean(string $value): bool
    {
        $normalized = strtolower(trim($value));
        if ($normalized === '1' || $normalized === 'true') return true;
        if ($normalized === '0' || $normalized === 'false') return false;
        throw new HttpError(422, '布尔条件需为 1、0、true 或 false');
    }

    private function matchesCamera(array $row, string $needle): bool
    {
        if (($row['exif_mode'] ?? 'preserve') !== 'preserve' || !is_string($row['exif_json'] ?? null)) return false;
        try { $exif = json_decode($row['exif_json'], true, 8, JSON_THROW_ON_ERROR); }
        catch (\JsonException) { return false; }
        if (!is_array($exif)) return false;
        $make = is_string($exif['make'] ?? null) ? $exif['make'] : '';
        $model = is_string($exif['model'] ?? null) ? $exif['model'] : '';
        return $this->contains($make, $needle) || $this->contains($model, $needle)
            || $this->contains(trim($make . ' ' . $model), $needle);
    }

    private function matchesLens(array $row, string $needle): bool
    {
        if (($row['exif_mode'] ?? 'preserve') !== 'preserve' || !is_string($row['exif_json'] ?? null)) return false;
        try { $exif = json_decode($row['exif_json'], true, 8, JSON_THROW_ON_ERROR); }
        catch (\JsonException) { return false; }
        if (!is_array($exif)) return false;
        $lens = is_string($exif['lens_model'] ?? null) ? $exif['lens_model'] : '';
        return $lens !== '' && $this->contains($lens, $needle);
    }

    private function matchesMime(string $mime, string $expected): bool
    {
        $mime = strtolower($mime);
        if ($expected === 'image' || $expected === 'video') return str_starts_with($mime, $expected . '/');
        return $mime === $expected;
    }

    /** @return array{op:string,value:int} */
    private function ratingQuery(string $value): array
    {
        if (!preg_match('/^(>=|<=|>|<|=)?([0-5])$/D', trim($value), $match)) {
            throw new HttpError(422, '评分条件需为 0–5 的整数，如 rating:4、rating:>=4 或 rating:<=2');
        }
        return [
            'op' => $match[1] !== '' ? $match[1] : '=',
            'value' => (int) $match[2],
        ];
    }

    private function flagQuery(string $value): string
    {
        $normalized = strtolower(trim($value));
        if ($normalized === 'unflagged') {
            return 'none';
        }
        if (!in_array($normalized, MediaDetails::CULL_FLAGS, true)) {
            throw new HttpError(422, '选片标记条件需为 pick、reject、none 或 unflagged');
        }
        return $normalized;
    }

    /** @param array{op:string,value:int} $spec */
    private function matchesRating(int $actual, array $spec): bool
    {
        return match ($spec['op']) {
            '>=' => $actual >= $spec['value'],
            '<=' => $actual <= $spec['value'],
            '>' => $actual > $spec['value'],
            '<' => $actual < $spec['value'],
            default => $actual === $spec['value'],
        };
    }
}
