<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Idempotent v3.2 Wave L/M schema 12 migration, executed inside a database transaction. */
final class Schema12
{
    public static function files(): array
    {
        $files = glob(__DIR__ . '/../schema/012-v42/*.sql') ?: [];
        sort($files, SORT_STRING);
        return $files;
    }

    public static function ensure(PDO $db): void
    {
        self::apply($db);
    }

    public static function apply(PDO $db): void
    {
        $files = self::files();
        if ($files === []) {
            throw new \RuntimeException('Unable to locate schema 12 migration files.');
        }
        $columnsCache = [];
        foreach ($files as $file) {
            $sql = file_get_contents($file);
            if ($sql === false) {
                throw new \RuntimeException('Unable to load application schema.');
            }
            foreach (self::splitStatements($sql) as $statement) {
                if (preg_match('/^ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)\b/i', $statement, $match)) {
                    $table = $match[1];
                    $column = $match[2];
                    if (!isset($columnsCache[$table])) {
                        $columnsCache[$table] = self::tableColumns($db, $table);
                    }
                    if (isset($columnsCache[$table][$column])) {
                        continue;
                    }
                    $db->exec($statement);
                    $columnsCache[$table][$column] = true;
                    continue;
                }
                $db->exec($statement);
            }
        }
    }

    /** @return array<string, true> */
    private static function tableColumns(PDO $db, string $table): array
    {
        $columns = [];
        $stmt = $db->query('PRAGMA table_info("' . str_replace('"', '""', $table) . '")');
        if ($stmt !== false) {
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                if (isset($row['name'])) {
                    $columns[(string) $row['name']] = true;
                }
            }
        }
        return $columns;
    }

    /** Split SQL scripts on top-level semicolons while preserving string literals. */
    private static function splitStatements(string $sql): array
    {
        $statements = [];
        $buffer = '';
        $length = strlen($sql);
        $inSingleQuote = false;
        $inLineComment = false;
        for ($i = 0; $i < $length; $i++) {
            $ch = $sql[$i];
            $next = $i + 1 < $length ? $sql[$i + 1] : '';
            if ($inLineComment) {
                if ($ch === "\n") {
                    $inLineComment = false;
                    $buffer .= $ch;
                }
                continue;
            }
            if (!$inSingleQuote && $ch === '-' && $next === '-') {
                $inLineComment = true;
                $i++;
                continue;
            }
            if ($ch === "'") {
                $buffer .= $ch;
                if ($inSingleQuote && $next === "'") {
                    $buffer .= $next;
                    $i++;
                } else {
                    $inSingleQuote = !$inSingleQuote;
                }
                continue;
            }
            if (!$inSingleQuote && $ch === ';') {
                $trimmed = trim($buffer);
                if ($trimmed !== '') {
                    $statements[] = $trimmed;
                }
                $buffer = '';
                continue;
            }
            $buffer .= $ch;
        }
        $trimmed = trim($buffer);
        if ($trimmed !== '') {
            $statements[] = $trimmed;
        }
        return $statements;
    }
}
