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
                if (!in_array($field, ['title', 'description', 'user', 'tag', 'category', 'after', 'before', 'min_size', 'max_size', 'min_width', 'max_width', 'min_height', 'max_height', 'visibility'], true)) {
                    throw new HttpError(422, '不支持搜索操作符：' . mb_substr($field, 0, 40));
                }
            }
            if ($value === '') throw new HttpError(422, '搜索操作符后需要填写内容');
            if (($field === 'category' || preg_match('/^(?:min|max)_(?:size|width|height)$/D', $field)) && $this->type !== 'images') {
                throw new HttpError(422, '分类、尺寸和大小条件仅适用于图片');
            }
            if ($field === 'visibility') $value = $this->choice($value, ['public', 'unlisted', 'private'], '可见范围条件无效');
            if ($field === 'after' || $field === 'before') $value = $this->date($value, $field === 'before');
            elseif (preg_match('/^(?:min|max)_(?:size|width|height)$/D', $field)) $value = $this->measurement($value, str_ends_with($field, '_size'));
            $this->terms[] = [$field, $value];
        }
    }

    public function uses(string $field): bool
    {
        return in_array($field, array_column($this->terms, 0), true);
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
}
