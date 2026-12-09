<?php
declare(strict_types=1);
namespace Gallery;

/** A bounded Markdown subset. Raw HTML is always text, never active content. */
final class PageContent
{
    public static function format(mixed $format): string
    {
        if (!is_string($format) || !in_array($format, ['plain', 'markdown'], true)) {
            throw new HttpError(422, '页面格式需为纯文本或 Markdown');
        }
        return $format;
    }

    public static function validate(mixed $body): string
    {
        if (!is_string($body) || !mb_check_encoding($body, 'UTF-8') || strlen($body) > 120000
            || mb_strlen($body, 'UTF-8') > 30000 || preg_match('/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/', $body)) {
            throw new HttpError(422, '页面正文格式或长度无效');
        }
        return $body;
    }

    public static function view(array $page): array
    {
        $page['format'] = self::format($page['format'] ?? 'plain');
        $page['rendered_html'] = self::render((string) ($page['body'] ?? ''), $page['format']);
        return $page;
    }

    public static function render(string $body, string $format = 'plain'): string
    {
        self::format($format);
        self::validate($body);
        $body = str_replace(["\r\n", "\r"], "\n", $body);
        if ($format === 'plain') {
            $parts = preg_split('/\n\s*\n/u', $body) ?: [''];
            return implode("\n", array_map(static fn(string $part): string => '<p>' . nl2br(self::escape($part), false) . '</p>', $parts));
        }
        $lines = explode("\n", $body);
        $html = []; $paragraph = []; $list = null; $items = [];
        $flushParagraph = static function () use (&$html, &$paragraph): void {
            if ($paragraph !== []) { $html[] = '<p>' . self::inline(implode("\n", $paragraph)) . '</p>'; $paragraph = []; }
        };
        $flushList = static function () use (&$html, &$list, &$items): void {
            if ($list !== null) { $html[] = '<' . $list . '>' . implode('', $items) . '</' . $list . '>'; $list = null; $items = []; }
        };
        for ($i = 0, $count = count($lines); $i < $count; ++$i) {
            $line = $lines[$i];
            if (preg_match('/^\s*```[^`]*$/D', $line)) {
                $flushParagraph(); $flushList(); $code = [];
                for (++$i; $i < $count && !preg_match('/^\s*```\s*$/D', $lines[$i]); ++$i) $code[] = $lines[$i];
                $html[] = '<pre><code>' . self::escape(implode("\n", $code)) . '</code></pre>'; continue;
            }
            if (trim($line) === '') { $flushParagraph(); $flushList(); continue; }
            if (preg_match('/^(#{1,4})\s+(.+)$/uD', $line, $match)) {
                $flushParagraph(); $flushList(); $level = max(2, strlen($match[1]));
                $html[] = '<h' . $level . '>' . self::inline($match[2]) . '</h' . $level . '>'; continue;
            }
            if (preg_match('/^\s*(?:([-+*])|\d{1,6}[.)])\s+(.+)$/uD', $line, $match)) {
                $flushParagraph(); $kind = ($match[1] ?? '') !== '' ? 'ul' : 'ol';
                if ($list !== null && $kind !== $list) $flushList();
                $list = $kind; $items[] = '<li>' . self::inline($match[2]) . '</li>'; continue;
            }
            if (preg_match('/^>\s?(.*)$/uD', $line, $match)) {
                $flushParagraph(); $flushList(); $quotes = [$match[1]];
                while ($i + 1 < $count && preg_match('/^>\s?(.*)$/uD', $lines[$i + 1], $next)) { ++$i; $quotes[] = $next[1]; }
                $html[] = '<blockquote><p>' . self::inline(implode("\n", $quotes)) . '</p></blockquote>'; continue;
            }
            $flushList(); $paragraph[] = $line;
        }
        $flushParagraph(); $flushList();
        return implode("\n", $html);
    }

    private static function escape(string $value): string
    {
        return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE | ENT_HTML5, 'UTF-8');
    }

    /** Reject active schemes, hidden controls, credential URLs and scheme-relative links. */
    public static function safeUrl(string $value): ?string
    {
        if ($value === '' || strlen($value) > 2048 || trim($value) !== $value || !mb_check_encoding($value, 'UTF-8') || preg_match('/%(?![a-fA-F0-9]{2})/', $value)) return null;
        $decoded = rawurldecode($value);
        if (!mb_check_encoding($decoded, 'UTF-8')) return null;
        if (preg_match('/[\x00-\x20\x7f\\\\]/', $value) || preg_match('/[\x00-\x1f\x7f\\\\]/', $decoded) || str_starts_with($decoded, '//')) return null;
        if (str_starts_with($value, '#')) return preg_match('/^#[A-Za-z0-9_:%.-]+$/D', $value) ? $value : null;
        $url = parse_url($value);
        if ($url === false || isset($url['user']) || isset($url['pass'])) return null;
        if (str_starts_with($value, '/')) {
            return !isset($url['scheme']) && !isset($url['host']) ? $value : null;
        }
        if (str_starts_with(strtolower($value), 'mailto:')) {
            $address = substr($value, 7);
            return strlen($address) <= 254 && filter_var($address, FILTER_VALIDATE_EMAIL) !== false ? 'mailto:' . $address : null;
        }
        if (!in_array(strtolower($url['scheme'] ?? ''), ['http', 'https'], true) || empty($url['host'])) return null;
        return $value;
    }

    private static function inline(string $text, int $depth = 0, bool $links = true): string
    {
        if ($depth > 3) return self::escape($text);
        $html = ''; $plain = ''; $length = strlen($text);
        $flush = static function () use (&$plain, &$html): void { if ($plain !== '') { $html .= self::escape($plain); $plain = ''; } };
        for ($i = 0; $i < $length;) {
            $char = $text[$i];
            if ($char === '\\' && $i + 1 < $length && str_contains('\\`*_[\]()', $text[$i + 1])) { $plain .= $text[$i + 1]; $i += 2; continue; }
            if ($char === '`' && ($end = strpos($text, '`', $i + 1)) !== false && $end > $i + 1) {
                $flush(); $html .= '<code>' . self::escape(substr($text, $i + 1, $end - $i - 1)) . '</code>'; $i = $end + 1; continue;
            }
            if (($char === '*' || $char === '_') && $i + 1 < $length) {
                $marker = $text[$i + 1] === $char ? $char . $char : $char;
                $start = $i + strlen($marker); $end = strpos($text, $marker, $start);
                if ($end !== false && $end > $start) {
                    $flush(); $tag = strlen($marker) === 2 ? 'strong' : 'em';
                    $html .= '<' . $tag . '>' . self::inline(substr($text, $start, $end - $start), $depth + 1, $links) . '</' . $tag . '>'; $i = $end + strlen($marker); continue;
                }
            }
            if ($links && $char === '[') {
                // Bounded label/URL searches avoid quadratic scans on malformed bracket floods.
                $candidate = substr($text, $i, 2600);
                if (preg_match('/^\[([^\]\r\n]{1,512})\]\(([^)\r\n]{1,2048})\)/', $candidate, $match)) {
                    $url = self::safeUrl($match[2]);
                    if ($url !== null) {
                        $flush(); $html .= '<a href="' . self::escape($url) . '" rel="nofollow noopener noreferrer">' . self::inline($match[1], $depth + 1, false) . '</a>';
                        $i += strlen($match[0]); continue;
                    }
                }
            }
            if ($char === "\n") { $flush(); $html .= '<br>'; ++$i; continue; }
            $plain .= $char; ++$i;
        }
        $flush(); return $html;
    }
}
