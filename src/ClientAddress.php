<?php
declare(strict_types=1);

namespace Gallery;

/** Resolves one client address from a bounded chain of explicitly trusted proxies. */
final class ClientAddress
{
    public function __construct(private readonly App $app) {}

    public static function canonical(mixed $value): ?string
    {
        if (!is_string($value) || $value === '' || strlen($value) > 64
            || filter_var($value, FILTER_VALIDATE_IP) === false || str_contains($value, '%')) return null;
        $packed = inet_pton($value);
        if ($packed === false) return null;
        if (strlen($packed) === 16 && substr($packed, 0, 12) === str_repeat("\0", 10) . "\xff\xff") {
            $packed = substr($packed, 12);
        }
        return inet_ntop($packed) ?: null;
    }

    /** Canonical network address, retaining a precise bit prefix. */
    public static function cidr(mixed $value): ?string
    {
        if (!is_string($value) || strlen($value) > 80) return null;
        $parts = explode('/', trim($value));
        if (count($parts) > 2 || self::canonical($parts[0]) === null) return null;
        $raw = inet_pton($parts[0]);
        $mapped = strlen($raw) === 16 && substr($raw, 0, 12) === str_repeat("\0", 10) . "\xff\xff";
        $bits = strlen($raw) * 8;
        if (isset($parts[1]) && !preg_match('/^(?:0|[1-9][0-9]{0,2})$/D', $parts[1])) return null;
        $prefix = isset($parts[1]) ? (int) $parts[1] : $bits;
        if ($prefix > $bits || ($mapped && $prefix < 96)) return null;
        if ($mapped) { $raw = substr($raw, 12); $prefix -= 96; }
        $network = '';
        for ($i = 0; $i < strlen($raw); ++$i) {
            $remaining = max(0, min(8, $prefix - $i * 8));
            $mask = $remaining === 0 ? 0 : (0xff << (8 - $remaining)) & 0xff;
            $network .= chr(ord($raw[$i]) & $mask);
        }
        return inet_ntop($network) . '/' . $prefix;
    }

    public static function contains(string $cidr, string $ip): bool
    {
        $canonical = self::canonical($ip);
        if ($canonical === null) return false;
        $parts = explode('/', $cidr);
        if (count($parts) !== 2) return false;
        $network = inet_pton($parts[0]); $address = inet_pton($canonical);
        if ($network === false || $address === false || strlen($network) !== strlen($address)) return false;
        $prefix = (int) $parts[1];
        if ($prefix < 0 || $prefix > strlen($network) * 8) return false;
        $bytes = intdiv($prefix, 8); $rest = $prefix % 8;
        if (substr($network, 0, $bytes) !== substr($address, 0, $bytes)) return false;
        return $rest === 0 || ((ord($network[$bytes]) ^ ord($address[$bytes])) & (0xff << (8 - $rest))) === 0;
    }

    public static function resolve(array $server, array $trusted): string
    {
        $peer = self::canonical($server['REMOTE_ADDR'] ?? null);
        if ($peer === null) return 'unknown';
        $isTrusted = static function (string $address) use ($trusted): bool {
            foreach ($trusted as $network) if (self::contains($network, $address)) return true;
            return false;
        };
        // Forwarded/Real-IP are deliberately not mixed with the selected XFF protocol.
        if (!$isTrusted($peer) || !isset($server['HTTP_X_FORWARDED_FOR'])) return $peer;
        $header = $server['HTTP_X_FORWARDED_FOR'];
        if (!is_string($header) || $header === '' || strlen($header) > 2048 || substr_count($header, ',') >= 20
            || preg_match('/[\x00-\x1f\x7f]/', $header)) throw new HttpError(400, '来源地址链无效');
        $chain = [];
        foreach (explode(',', $header) as $part) {
            $address = self::canonical(trim($part));
            if ($address === null) throw new HttpError(400, '来源地址链无效');
            $chain[] = $address;
        }
        $chain[] = $peer;
        $index = count($chain) - 1;
        while ($index > 0 && $isTrusted($chain[$index])) --$index;
        return $chain[$index];
    }

    public function get(): string
    {
        return self::resolve($_SERVER, (new NetworkPolicy($this->app))->settings()['trusted_proxies']);
    }
}
