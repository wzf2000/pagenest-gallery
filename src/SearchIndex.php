<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

/** Synchronized SQLite FTS5 trigram search index for active images. */
final class SearchIndex
{
    private static ?\WeakMap $tablePresence = null;

    public static function available(PDO $db): bool
    {
        self::$tablePresence ??= new \WeakMap();
        if (isset(self::$tablePresence[$db])) {
            return self::$tablePresence[$db];
        }
        $exists = (bool) $db->query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'images_fts'")->fetchColumn();
        return self::$tablePresence[$db] = $exists;
    }

    public static function fold(string $value): string
    {
        if ($value === '') {
            return '';
        }
        if (class_exists(\Normalizer::class)) {
            $normalized = \Normalizer::normalize($value, \Normalizer::FORM_KC);
            if (is_string($normalized)) {
                $value = $normalized;
            }
        }
        return mb_strtolower($value, 'UTF-8');
    }

    public static function canUseFts(string $term): bool
    {
        return mb_strlen(self::fold($term), 'UTF-8') >= 3;
    }

    public static function phrase(string $term): string
    {
        $folded = self::fold($term);
        return '"' . str_replace('"', '""', $folded) . '"';
    }

    public static function syncImage(PDO $db, string $imageId, bool $isNew = false): void
    {
        if (!self::available($db) || !preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            return;
        }
        $stmt = $db->prepare(
            'SELECT rowid, id, title, description, filename, ai_caption, ocr_text, deleted_at FROM images WHERE id = ?'
        );
        $stmt->execute([$imageId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$row || ($row['deleted_at'] ?? null) !== null) {
            self::remove($db, $imageId, $row ? (int) $row['rowid'] : null);
            return;
        }

        $rowid = (int) $row['rowid'];
        $tagStmt = $db->prepare(
            'SELECT t.name FROM image_tags it JOIN tags t ON t.id = it.tag_id WHERE it.image_id = ? ORDER BY t.name_key, t.id'
        );
        $tagStmt->execute([$imageId]);
        $tagsText = implode("\n", $tagStmt->fetchAll(PDO::FETCH_COLUMN));
        $tagStmt->closeCursor();

        if ($isNew) {
            $db->prepare('DELETE FROM images_fts WHERE rowid = ?')->execute([$rowid]);
        } else {
            self::deleteFtsRow($db, $imageId, $rowid);
        }

        $insert = $db->prepare(
            'INSERT INTO images_fts (rowid, image_id, title, description, filename, tags_text, ai_caption, ocr_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $insert->execute([
            $rowid,
            $imageId,
            self::fold((string) ($row['title'] ?? '')),
            self::fold((string) ($row['description'] ?? '')),
            self::fold((string) ($row['filename'] ?? '')),
            self::fold($tagsText),
            self::fold((string) ($row['ai_caption'] ?? '')),
            self::fold((string) ($row['ocr_text'] ?? '')),
        ]);
    }

    /** @param array<int, string> $imageIds */
    public static function syncMany(PDO $db, array $imageIds): void
    {
        if (!self::available($db)) {
            return;
        }
        $ids = self::uniqueIds($imageIds);
        if ($ids === []) {
            return;
        }
        $insert = $db->prepare(
            'INSERT INTO images_fts (rowid, image_id, title, description, filename, tags_text, ai_caption, ocr_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach (array_chunk($ids, 200) as $chunk) {
            self::removeMany($db, $chunk);
            $marks = implode(',', array_fill(0, count($chunk), '?'));
            $stmt = $db->prepare(
                "SELECT rowid, id, title, description, filename, ai_caption, ocr_text FROM images WHERE id IN ($marks) AND deleted_at IS NULL"
            );
            $stmt->execute($chunk);
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
            $stmt->closeCursor();
            if ($rows === []) {
                continue;
            }
            $activeIds = array_column($rows, 'id');
            $tagsByImage = self::tagsForBatch($db, $activeIds);
            foreach ($rows as $row) {
                $id = (string) $row['id'];
                $insert->execute([
                    (int) $row['rowid'],
                    $id,
                    self::fold((string) ($row['title'] ?? '')),
                    self::fold((string) ($row['description'] ?? '')),
                    self::fold((string) ($row['filename'] ?? '')),
                    self::fold(implode("\n", $tagsByImage[$id] ?? [])),
                    self::fold((string) ($row['ai_caption'] ?? '')),
                    self::fold((string) ($row['ocr_text'] ?? '')),
                ]);
            }
        }
    }

    public static function remove(PDO $db, string $imageId, ?int $rowid = null): void
    {
        if (!self::available($db) || !preg_match('/^[a-f0-9]{20}$/D', $imageId)) {
            return;
        }
        if ($rowid === null) {
            $lookup = $db->prepare('SELECT rowid FROM images WHERE id = ?');
            $lookup->execute([$imageId]);
            $found = $lookup->fetchColumn();
            $lookup->closeCursor();
            if ($found !== false) {
                $rowid = (int) $found;
            }
        }
        self::deleteFtsRow($db, $imageId, $rowid);
    }

    /**
     * @param array<int, string> $imageIds
     * @param array<string, int|string> $rowidsById
     */
    public static function removeMany(PDO $db, array $imageIds, array $rowidsById = []): void
    {
        if (!self::available($db)) {
            return;
        }
        $ids = self::uniqueIds($imageIds);
        if ($ids === []) {
            return;
        }
        foreach (array_chunk($ids, 200) as $chunk) {
            $missingRowid = [];
            foreach ($chunk as $id) {
                if (!isset($rowidsById[$id])) {
                    $missingRowid[] = $id;
                }
            }
            if ($missingRowid !== []) {
                $marks = implode(',', array_fill(0, count($missingRowid), '?'));
                $lookup = $db->prepare("SELECT id, rowid FROM images WHERE id IN ($marks)");
                $lookup->execute($missingRowid);
                foreach ($lookup->fetchAll(PDO::FETCH_ASSOC) as $found) {
                    $rowidsById[(string) $found['id']] = (int) $found['rowid'];
                }
                $lookup->closeCursor();
            }

            $unresolved = [];
            foreach ($chunk as $id) {
                $rowid = isset($rowidsById[$id]) ? (int) $rowidsById[$id] : null;
                if ($rowid !== null && self::ftsMatchesRowid($db, $id, $rowid)) {
                    $db->prepare('DELETE FROM images_fts WHERE rowid = ?')->execute([$rowid]);
                } else {
                    $unresolved[] = $id;
                }
            }
            if ($unresolved !== []) {
                $marks = implode(',', array_fill(0, count($unresolved), '?'));
                $db->prepare("DELETE FROM images_fts WHERE image_id IN ($marks)")->execute($unresolved);
            }
        }
    }

    /** @return array<int, string> */
    public static function imageIdsForTag(PDO $db, string $tagId): array
    {
        if (!preg_match('/^[a-f0-9]{20}$/D', $tagId)) {
            return [];
        }
        $stmt = $db->prepare(
            'SELECT DISTINCT it.image_id FROM image_tags it JOIN images i ON i.id = it.image_id WHERE it.tag_id = ? AND i.deleted_at IS NULL'
        );
        $stmt->execute([$tagId]);
        $ids = $stmt->fetchAll(PDO::FETCH_COLUMN);
        $stmt->closeCursor();
        return array_values(array_filter($ids, 'is_string'));
    }

    public static function syncByTagId(PDO $db, string $tagId): void
    {
        if (!self::available($db)) {
            return;
        }
        $ids = self::imageIdsForTag($db, $tagId);
        if ($ids !== []) {
            self::syncMany($db, $ids);
        }
    }

    /**
     * Rebuild images_fts for all active images and backfill captured_at from exif_json.
     *
     * @return array<string, mixed>
     */
    public static function rebuild(PDO $db, bool $execute = true): array
    {
        $schemaVersion = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if (!self::available($db)) {
            throw new \RuntimeException('images_fts table is unavailable; migrate to schema 8 first.');
        }

        $activeImages = (int) $db->query('SELECT COUNT(*) FROM images WHERE deleted_at IS NULL')->fetchColumn();
        $trashedImages = (int) $db->query('SELECT COUNT(*) FROM images WHERE deleted_at IS NOT NULL')->fetchColumn();
        $currentFtsRows = (int) $db->query('SELECT COUNT(*) FROM images_fts')->fetchColumn();

        $backfillCandidates = 0;
        $capturedAtBackfilled = 0;
        $lastRowId = 0;
        $scanExif = $db->prepare(
            "SELECT rowid, id, exif_json FROM images "
            . "WHERE rowid > ? AND captured_at IS NULL AND COALESCE(exif_mode, 'preserve') = 'preserve' "
            . "AND exif_json IS NOT NULL AND exif_json <> '' AND exif_json <> '{}' "
            . 'ORDER BY rowid ASC LIMIT 500'
        );
        $updateCaptured = $execute
            ? $db->prepare('UPDATE images SET captured_at = ? WHERE id = ? AND captured_at IS NULL')
            : null;

        while (true) {
            $scanExif->execute([$lastRowId]);
            $batch = $scanExif->fetchAll(PDO::FETCH_ASSOC);
            $scanExif->closeCursor();
            if ($batch === []) {
                break;
            }
            foreach ($batch as $row) {
                $lastRowId = (int) $row['rowid'];
                $decoded = json_decode((string) $row['exif_json'], true);
                if (!is_array($decoded) || !isset($decoded['captured_at'])) {
                    continue;
                }
                $normalized = ImageMetadata::normalizeCapturedAt($decoded['captured_at']);
                if ($normalized === null) {
                    continue;
                }
                ++$backfillCandidates;
                if ($execute && $updateCaptured !== null) {
                    $updateCaptured->execute([$normalized, $row['id']]);
                    $capturedAtBackfilled += $updateCaptured->rowCount();
                }
            }
        }

        $indexedImages = 0;
        if ($execute) {
            $db->exec('DELETE FROM images_fts');
            $insert = $db->prepare(
                'INSERT INTO images_fts (rowid, image_id, title, description, filename, tags_text, ai_caption, ocr_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            );
            $lastRowId = 0;
            $scanImages = $db->prepare(
                'SELECT rowid, id, title, description, filename, ai_caption, ocr_text '
                . 'FROM images WHERE deleted_at IS NULL AND rowid > ? ORDER BY rowid ASC LIMIT 500'
            );
            while (true) {
                $scanImages->execute([$lastRowId]);
                $batch = $scanImages->fetchAll(PDO::FETCH_ASSOC);
                $scanImages->closeCursor();
                if ($batch === []) {
                    break;
                }
                $ids = [];
                foreach ($batch as $row) {
                    $lastRowId = (int) $row['rowid'];
                    $ids[] = (string) $row['id'];
                }
                $tagsByImage = self::tagsForBatch($db, $ids);
                foreach ($batch as $row) {
                    $id = (string) $row['id'];
                    $insert->execute([
                        (int) $row['rowid'],
                        $id,
                        self::fold((string) ($row['title'] ?? '')),
                        self::fold((string) ($row['description'] ?? '')),
                        self::fold((string) ($row['filename'] ?? '')),
                        self::fold(implode("\n", $tagsByImage[$id] ?? [])),
                        self::fold((string) ($row['ai_caption'] ?? '')),
                        self::fold((string) ($row['ocr_text'] ?? '')),
                    ]);
                    ++$indexedImages;
                }
            }
        }

        return [
            'ok' => true,
            'mode' => $execute ? 'execute' : 'dry-run',
            'dry_run' => !$execute,
            'schema_version' => $schemaVersion,
            'active_images' => $activeImages,
            'trashed_images' => $trashedImages,
            'current_fts_rows' => $currentFtsRows,
            'backfillable_captured_at' => $backfillCandidates,
            'captured_at_backfilled' => $capturedAtBackfilled,
            'indexed_images' => $indexedImages,
            'final_fts_rows' => $execute ? (int) $db->query('SELECT COUNT(*) FROM images_fts')->fetchColumn() : $currentFtsRows,
        ];
    }

    private static function deleteFtsRow(PDO $db, string $imageId, ?int $rowid): void
    {
        if ($rowid !== null) {
            if (self::ftsMatchesRowid($db, $imageId, $rowid)) {
                $db->prepare('DELETE FROM images_fts WHERE rowid = ?')->execute([$rowid]);
                return;
            }
            $checkOther = $db->prepare('SELECT image_id FROM images_fts WHERE rowid = ?');
            $checkOther->execute([$rowid]);
            $other = $checkOther->fetchColumn();
            $checkOther->closeCursor();
            if ($other !== false) {
                $db->prepare('DELETE FROM images_fts WHERE rowid = ?')->execute([$rowid]);
            }
        }
        $db->prepare('DELETE FROM images_fts WHERE image_id = ?')->execute([$imageId]);
    }

    private static function ftsMatchesRowid(PDO $db, string $imageId, int $rowid): bool
    {
        $stmt = $db->prepare('SELECT image_id FROM images_fts WHERE rowid = ?');
        $stmt->execute([$rowid]);
        $found = $stmt->fetchColumn();
        $stmt->closeCursor();
        return $found === $imageId;
    }

    /**
     * @param array<int, string> $imageIds
     * @return array<string, array<int, string>>
     */
    private static function tagsForBatch(PDO $db, array $imageIds): array
    {
        if ($imageIds === []) {
            return [];
        }
        $marks = implode(',', array_fill(0, count($imageIds), '?'));
        $stmt = $db->prepare(
            "SELECT it.image_id, t.name FROM image_tags it JOIN tags t ON t.id = it.tag_id "
            . "WHERE it.image_id IN ($marks) ORDER BY t.name_key, t.id"
        );
        $stmt->execute($imageIds);
        $grouped = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $grouped[(string) $row['image_id']][] = (string) $row['name'];
        }
        $stmt->closeCursor();
        return $grouped;
    }

    /**
     * @param array<int, mixed> $imageIds
     * @return array<int, string>
     */
    private static function uniqueIds(array $imageIds): array
    {
        $valid = [];
        foreach ($imageIds as $id) {
            if (is_string($id) && preg_match('/^[a-f0-9]{20}$/D', $id)) {
                $valid[$id] = true;
            }
        }
        return array_keys($valid);
    }
}
