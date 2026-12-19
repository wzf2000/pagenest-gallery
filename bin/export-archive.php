#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\App;
use Gallery\Database;
use Gallery\Storage\StorageManager;

umask(0077);

const TAKEOUT_FORMAT = 'pagenest-takeout-v1';
const SAFE_EXIF_FIELDS = [
    'make', 'model', 'software', 'captured_at', 'exposure_time', 'f_number',
    'iso', 'focal_length', 'lens_model', 'exposure_bias', 'flash',
    'white_balance', 'focal_length_35mm',
];

function exportArchiveUsage(): string
{
    return <<<'TEXT'
Usage: php bin/export-archive.php --out=/abs/dir [options]

Options:
  --var=PATH         Override APP_VAR_DIR with an existing absolute directory.
  --out=DIR          Absolute destination directory (must be empty or not yet exist; no symlinks).
  --user=USERNAME    Export only records owned by the specified username.
  --include-trash    Include soft-deleted images in the archive.
  --dry-run          Validate options and print export summary without writing files (default).
  --execute          Write manifest.json (0600) and copy originals under <out>/media/ (0700/0600).
  --help             Show this help text.
TEXT;
}

/** @return array<string, mixed> */
function exportArchiveArgs(array $argv): array
{
    $flags = ['include-trash', 'dry-run', 'execute', 'help'];
    $fields = ['var', 'out', 'user'];
    $values = [];
    for ($i = 1; $i < count($argv); $i++) {
        $arg = $argv[$i];
        if ($arg === '-h') {
            $values['help'] = true;
            continue;
        }
        if (!str_starts_with($arg, '--')) {
            throw new InvalidArgumentException('Only named CLI options are accepted.');
        }
        $parts = explode('=', substr($arg, 2), 2);
        $name = $parts[0];
        if (array_key_exists($name, $values)) {
            throw new InvalidArgumentException('Duplicate option: --' . $name);
        }
        if (in_array($name, $flags, true)) {
            if (count($parts) !== 1) {
                throw new InvalidArgumentException('Flag option does not take a value: --' . $name);
            }
            $values[$name] = true;
        } elseif (in_array($name, $fields, true)) {
            $val = $parts[1] ?? ($argv[++$i] ?? null);
            if (!is_string($val) || $val === '' || str_starts_with($val, '--')) {
                throw new InvalidArgumentException('Missing value for option: --' . $name);
            }
            $values[$name] = $val;
        } else {
            throw new InvalidArgumentException('Unknown option: --' . $name);
        }
    }
    if (isset($values['help'])) {
        return $values;
    }
    if (isset($values['dry-run'], $values['execute'])) {
        throw new InvalidArgumentException('Conflicting mode flags: choose --dry-run or --execute.');
    }
    if (!isset($values['out'])) {
        throw new InvalidArgumentException('Missing required --out=/abs/dir option.');
    }
    if (isset($values['user']) && !preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $values['user'])) {
        throw new InvalidArgumentException('Invalid --user value.');
    }
    return $values;
}

function assertSafeAbsolutePath(string $path, string $label, bool $mustExistDir = false): string
{
    if (!str_starts_with($path, '/') || preg_match('/[\x00-\x1f\x7f\\\\]/', $path)) {
        throw new InvalidArgumentException($label . ' must be a safe absolute path.');
    }
    $clean = rtrim($path, '/');
    if ($clean === '') {
        throw new InvalidArgumentException($label . ' cannot be the filesystem root.');
    }
    $cursor = '';
    foreach (explode('/', $clean) as $part) {
        if ($part === '') {
            continue;
        }
        if ($part === '.' || $part === '..') {
            throw new InvalidArgumentException($label . ' must not contain relative path segments.');
        }
        $cursor .= '/' . $part;
        if (is_link($cursor)) {
            throw new InvalidArgumentException($label . ' must not traverse symbolic links.');
        }
    }
    if ($mustExistDir) {
        $real = realpath($clean);
        if ($real === false || $real !== $clean || !is_dir($real) || !is_readable($real)) {
            throw new RuntimeException($label . ' does not exist or is not readable.');
        }
        return $real;
    }
    return $clean;
}

/** @return array<string, string> */
function sanitizeExifObject(mixed $exifMode, mixed $rawJson): array
{
    if (($exifMode ?? 'preserve') !== 'preserve' || !is_string($rawJson) || $rawJson === '') {
        return [];
    }
    $decoded = json_decode($rawJson, true);
    if (!is_array($decoded) || array_is_list($decoded)) {
        return [];
    }
    $out = [];
    foreach (array_slice($decoded, 0, 24, true) as $k => $v) {
        if (is_string($k) && in_array($k, SAFE_EXIF_FIELDS, true)
            && (is_string($v) || is_int($v) || is_float($v))
            && mb_check_encoding((string) $v, 'UTF-8')) {
            $out[$k] = mb_substr((string) $v, 0, 240, 'UTF-8');
        }
    }
    return $out;
}

function copyFileVerified(string $src, string $dest, string $expectedSha256): int
{
    $dir = dirname($dest);
    if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
        throw new RuntimeException('Unable to create export media subdirectory.');
    }
    @chmod($dir, 0700);
    $srcSize = filesize($src);
    if ($srcSize === false || $srcSize < 1) {
        throw new RuntimeException('Source media file is missing or empty.');
    }
    $tmp = tempnam($dir, '.exp-');
    if ($tmp === false) {
        throw new RuntimeException('Unable to allocate temporary export file.');
    }
    try {
        $in = fopen($src, 'rb');
        $out = fopen($tmp, 'wb');
        if ($in === false || $out === false) {
            if (is_resource($in)) {
                fclose($in);
            }
            if (is_resource($out)) {
                fclose($out);
            }
            throw new RuntimeException('Unable to open files for export copy.');
        }
        try {
            $copied = stream_copy_to_stream($in, $out);
            if ($copied === false || $copied !== $srcSize || !fflush($out)) {
                throw new RuntimeException('Incomplete export media copy.');
            }
        } finally {
            fclose($in);
            fclose($out);
        }
        @chmod($tmp, 0600);
        $actualHash = hash_file('sha256', $tmp);
        if (!is_string($actualHash)) {
            throw new RuntimeException('Unable to hash exported media file.');
        }
        if (preg_match('/^[a-f0-9]{64}$/D', $expectedSha256) && !hash_equals($expectedSha256, $actualHash)) {
            throw new RuntimeException('Exported media SHA-256 mismatch.');
        }
        if (!rename($tmp, $dest)) {
            throw new RuntimeException('Unable to finalize exported media file.');
        }
        $tmp = null;
        return (int) $srcSize;
    } finally {
        if (is_string($tmp) && is_file($tmp)) {
            @unlink($tmp);
        }
    }
}

try {
    $opts = exportArchiveArgs($argv);
    if (isset($opts['help'])) {
        echo exportArchiveUsage() . "\n";
        exit(0);
    }
    $execute = isset($opts['execute']);
    $includeTrash = isset($opts['include-trash']);
    $userFilter = $opts['user'] ?? null;

    if (isset($opts['var'])) {
        $varDir = assertSafeAbsolutePath((string) $opts['var'], 'Var directory', true);
        putenv('APP_VAR_DIR=' . $varDir);
    } else {
        $varDir = assertSafeAbsolutePath((string) (getenv('APP_VAR_DIR') ?: dirname(__DIR__) . '/var'), 'Var directory', true);
    }
    $outDir = assertSafeAbsolutePath((string) $opts['out'], 'Output directory', false);

    $publicReal = realpath(dirname(__DIR__) . '/public');
    if ($publicReal !== false && ($outDir === $publicReal || str_starts_with($outDir . '/', $publicReal . '/'))) {
        throw new InvalidArgumentException('Output directory must be outside public/.');
    }
    if ($outDir === $varDir || str_starts_with($outDir . '/', $varDir . '/')) {
        throw new InvalidArgumentException('Output directory must be outside APP_VAR_DIR.');
    }
    if (file_exists($outDir)) {
        if (!is_dir($outDir) || is_link($outDir)) {
            throw new InvalidArgumentException('Output path exists and is not a regular directory.');
        }
        $entries = scandir($outDir);
        if ($entries === false || count(array_diff($entries, ['.', '..'])) > 0) {
            throw new InvalidArgumentException('Output directory must be empty.');
        }
    }

    $dbPath = $varDir . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

    $app = null;
    if ($execute) {
        $app = new App();
        $db = $app->db;
    } else {
        $db = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $db->exec('PRAGMA busy_timeout = 5000');
    }

    $schemaVersion = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($schemaVersion < Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
    }
    if ($schemaVersion > Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema is newer than this application.');
    }

    // Load safe user projections (never password_hash, email, session_version, TOTP, API keys, or avatar paths).
    $targetUserId = null;
    if ($userFilter !== null) {
        $uStmt = $db->prepare(
            'SELECT id, username, display_name, bio, website, role, status, created_at FROM users WHERE username = ?'
        );
        $uStmt->execute([$userFilter]);
        $userRows = $uStmt->fetchAll(PDO::FETCH_ASSOC);
        $uStmt->closeCursor();
        if ($userRows === []) {
            throw new InvalidArgumentException('Specified user does not exist: ' . $userFilter);
        }
        $targetUserId = (string) $userRows[0]['id'];
    } else {
        $userRows = $db->query(
            'SELECT id, username, display_name, bio, website, role, status, created_at FROM users ORDER BY created_at ASC, id ASC'
        )->fetchAll(PDO::FETCH_ASSOC);
    }

    $usernameById = [];
    $exportedUsers = [];
    foreach ($userRows as $u) {
        $usernameById[(string) $u['id']] = (string) $u['username'];
        $exportedUsers[] = [
            'username' => (string) $u['username'],
            'display_name' => (string) ($u['display_name'] ?? ''),
            'bio' => (string) ($u['bio'] ?? ''),
            'website' => (string) ($u['website'] ?? ''),
            'role' => (string) ($u['role'] ?? 'user'),
            'status' => (string) ($u['status'] ?? 'active'),
            'created_at' => (string) $u['created_at'],
        ];
    }

    // Albums (explicit safe columns; never password_hash or access_version).
    if ($targetUserId !== null) {
        $aStmt = $db->prepare(
            'SELECT id, user_id, title, description, visibility, parent_id, default_sort, cover_image_id, created_at, updated_at '
            . 'FROM albums WHERE user_id = ? ORDER BY created_at ASC, id ASC'
        );
        $aStmt->execute([$targetUserId]);
        $albumRows = $aStmt->fetchAll(PDO::FETCH_ASSOC);
        $aStmt->closeCursor();
    } else {
        $albumRows = $db->query(
            'SELECT id, user_id, title, description, visibility, parent_id, default_sort, cover_image_id, created_at, updated_at '
            . 'FROM albums ORDER BY created_at ASC, id ASC'
        )->fetchAll(PDO::FETCH_ASSOC);
    }

    $albumTagsById = [];
    $usedTagNames = [];
    if ($albumRows !== []) {
        $albumIds = array_column($albumRows, 'id');
        foreach (array_chunk($albumIds, 200) as $chunk) {
            $marks = implode(',', array_fill(0, count($chunk), '?'));
            $atStmt = $db->prepare(
                "SELECT at.album_id, t.name FROM album_tags at JOIN tags t ON t.id = at.tag_id "
                . "WHERE at.album_id IN ($marks) ORDER BY t.name_key, t.id"
            );
            $atStmt->execute($chunk);
            foreach ($atStmt->fetchAll(PDO::FETCH_ASSOC) as $tr) {
                $tName = (string) $tr['name'];
                $albumTagsById[(string) $tr['album_id']][] = $tName;
                $usedTagNames[$tName] = true;
            }
            $atStmt->closeCursor();
        }
    }

    $exportedAlbums = [];
    foreach ($albumRows as $a) {
        $aid = (string) $a['id'];
        $exportedAlbums[] = [
            'id' => $aid,
            'owner_username' => $usernameById[(string) $a['user_id']] ?? null,
            'title' => (string) $a['title'],
            'description' => (string) ($a['description'] ?? ''),
            'visibility' => (string) $a['visibility'],
            'parent_id' => $a['parent_id'] !== null && $a['parent_id'] !== '' ? (string) $a['parent_id'] : null,
            'default_sort' => (string) ($a['default_sort'] ?? 'recent'),
            'cover_image_id' => $a['cover_image_id'] !== null && $a['cover_image_id'] !== '' ? (string) $a['cover_image_id'] : null,
            'tags' => $albumTagsById[$aid] ?? [],
            'created_at' => (string) $a['created_at'],
            'updated_at' => (string) $a['updated_at'],
        ];
    }

    // Smart Albums.
    if ($targetUserId !== null) {
        $saStmt = $db->prepare(
            'SELECT id, user_id, title, description, query_text, sort, visibility, created_at, updated_at '
            . 'FROM smart_albums WHERE user_id = ? ORDER BY created_at ASC, id ASC'
        );
        $saStmt->execute([$targetUserId]);
        $smartAlbumRows = $saStmt->fetchAll(PDO::FETCH_ASSOC);
        $saStmt->closeCursor();
    } else {
        $smartAlbumRows = $db->query(
            'SELECT id, user_id, title, description, query_text, sort, visibility, created_at, updated_at '
            . 'FROM smart_albums ORDER BY created_at ASC, id ASC'
        )->fetchAll(PDO::FETCH_ASSOC);
    }

    $exportedSmartAlbums = [];
    foreach ($smartAlbumRows as $sa) {
        $exportedSmartAlbums[] = [
            'id' => (string) $sa['id'],
            'owner_username' => $usernameById[(string) $sa['user_id']] ?? null,
            'title' => (string) $sa['title'],
            'description' => (string) ($sa['description'] ?? ''),
            'query_text' => (string) $sa['query_text'],
            'sort' => (string) ($sa['sort'] ?? 'newest'),
            'visibility' => (string) ($sa['visibility'] ?? 'private'),
            'created_at' => (string) $sa['created_at'],
            'updated_at' => (string) $sa['updated_at'],
        ];
    }

    // Images (internal storage_* columns are fetched strictly to read original bytes, NEVER exported).
    $imgSql = 'SELECT id, user_id, album_id, category_id, title, description, filename, mime, extension, '
        . 'width, height, size, sha256, visibility, captured_at, created_at, updated_at, '
        . 'is_favorite, album_position, is_panorama, sensitive, ai_caption, ocr_text, '
        . 'dhash, dominant_color, color_hue, palette_json, exif_mode, exif_json, expires_at, deleted_at, '
        . 'storage_profile, storage_fingerprint, original_path, thumb_path, medium_path '
        . 'FROM images';
    $imgWhere = [];
    $imgParams = [];
    if ($targetUserId !== null) {
        $imgWhere[] = 'user_id = ?';
        $imgParams[] = $targetUserId;
    }
    if (!$includeTrash) {
        $imgWhere[] = 'deleted_at IS NULL';
    }
    if ($imgWhere !== []) {
        $imgSql .= ' WHERE ' . implode(' AND ', $imgWhere);
    }
    $imgSql .= ' ORDER BY created_at ASC, id ASC';
    $iStmt = $db->prepare($imgSql);
    $iStmt->execute($imgParams);
    $imageRows = $iStmt->fetchAll(PDO::FETCH_ASSOC);
    $iStmt->closeCursor();

    $categoryNameById = [];
    $allCategories = $db->query('SELECT id, name, description FROM categories ORDER BY name_key, id')->fetchAll(PDO::FETCH_ASSOC);
    foreach ($allCategories as $cat) {
        $categoryNameById[(string) $cat['id']] = (string) $cat['name'];
    }

    $imageTagsById = [];
    $usedCategoryIds = [];
    if ($imageRows !== []) {
        $imgIds = array_column($imageRows, 'id');
        foreach (array_chunk($imgIds, 200) as $chunk) {
            $marks = implode(',', array_fill(0, count($chunk), '?'));
            $itStmt = $db->prepare(
                "SELECT it.image_id, t.name FROM image_tags it JOIN tags t ON t.id = it.tag_id "
                . "WHERE it.image_id IN ($marks) ORDER BY t.name_key, t.id"
            );
            $itStmt->execute($chunk);
            foreach ($itStmt->fetchAll(PDO::FETCH_ASSOC) as $tr) {
                $tName = (string) $tr['name'];
                $imageTagsById[(string) $tr['image_id']][] = $tName;
                $usedTagNames[$tName] = true;
            }
            $itStmt->closeCursor();
        }
        foreach ($imageRows as $ir) {
            if (!empty($ir['category_id'])) {
                $usedCategoryIds[(string) $ir['category_id']] = true;
            }
        }
    }

    $exportedCategories = [];
    foreach ($allCategories as $cat) {
        if ($targetUserId !== null && !isset($usedCategoryIds[(string) $cat['id']])) {
            continue;
        }
        $exportedCategories[] = [
            'name' => (string) $cat['name'],
            'description' => (string) ($cat['description'] ?? ''),
        ];
    }

    $allTags = $db->query('SELECT id, name, description FROM tags ORDER BY name_key, id')->fetchAll(PDO::FETCH_ASSOC);
    $exportedTags = [];
    foreach ($allTags as $tag) {
        if ($targetUserId !== null && !isset($usedTagNames[(string) $tag['name']])) {
            continue;
        }
        $exportedTags[] = [
            'name' => (string) $tag['name'],
            'description' => (string) ($tag['description'] ?? ''),
        ];
    }

    $totalMediaBytes = 0;
    $exportedImages = [];
    $storage = $execute && $app !== null ? new StorageManager($app) : null;

    if ($execute) {
        if (!is_dir($outDir) && !mkdir($outDir, 0700, true) && !is_dir($outDir)) {
            throw new RuntimeException('Unable to create output archive directory.');
        }
        @chmod($outDir, 0700);
        $mediaRoot = $outDir . '/media';
        if (is_link($mediaRoot) || (!is_dir($mediaRoot) && !mkdir($mediaRoot, 0700, true) && !is_dir($mediaRoot))) {
            throw new RuntimeException('Unable to create archive media directory.');
        }
        @chmod($mediaRoot, 0700);
    }

    foreach ($imageRows as $row) {
        $id = (string) $row['id'];
        $ext = strtolower((string) ($row['extension'] ?? ''));
        if (!preg_match('/^[a-z0-9]{2,5}$/D', $ext)) {
            $ext = strtolower(pathinfo((string) $row['original_path'], PATHINFO_EXTENSION));
        }
        if (!preg_match('/^[a-z0-9]{2,5}$/D', $ext)) {
            throw new RuntimeException('Invalid media file extension for image: ' . $id);
        }
        $createdAt = (string) $row['created_at'];
        $subdir = preg_match('/^(\d{4})-(\d{2})/', $createdAt, $m) ? ($m[1] . '/' . $m[2]) : 'misc';
        $relativeFile = $subdir . '/' . $id . '.' . $ext;
        $sha256 = strtolower((string) ($row['sha256'] ?? ''));

        if ($execute && $storage !== null) {
            if (($row['storage_profile'] ?? '') === '') {
                $row['storage_profile'] = 'local';
            }
            $asset = null;
            try {
                $asset = $storage->materialize($row, 'original');
                $destPath = $outDir . '/media/' . $relativeFile;
                $totalMediaBytes += copyFileVerified($asset['path'], $destPath, $sha256);
            } finally {
                if ($asset !== null && $asset['temporary'] && is_file($asset['path'])) {
                    @unlink($asset['path']);
                }
            }
        } else {
            $totalMediaBytes += max(0, (int) ($row['size'] ?? 0));
        }

        $exifObj = sanitizeExifObject($row['exif_mode'] ?? 'preserve', $row['exif_json'] ?? null);
        $entry = [
            'id' => $id,
            'owner_username' => $row['user_id'] !== null ? ($usernameById[(string) $row['user_id']] ?? null) : null,
            'album_id' => $row['album_id'] !== null && $row['album_id'] !== '' ? (string) $row['album_id'] : null,
            'title' => (string) $row['title'],
            'description' => (string) ($row['description'] ?? ''),
            'filename' => (string) $row['filename'],
            'mime' => (string) $row['mime'],
            'extension' => $ext,
            'width' => (int) $row['width'],
            'height' => (int) $row['height'],
            'size' => (int) $row['size'],
            'sha256' => $sha256,
            'visibility' => (string) $row['visibility'],
            'captured_at' => ($row['exif_mode'] ?? 'preserve') === 'preserve' ? ($row['captured_at'] ?? null) : null,
            'created_at' => $createdAt,
            'updated_at' => (string) $row['updated_at'],
            'is_favorite' => ((int) ($row['is_favorite'] ?? 0)) === 1,
            'album_position' => $row['album_position'] !== null ? (int) $row['album_position'] : null,
            'is_panorama' => ((int) ($row['is_panorama'] ?? 0)) === 1,
            'sensitive' => ((int) ($row['sensitive'] ?? 0)) === 1,
            'ai_caption' => (string) ($row['ai_caption'] ?? ''),
            'ocr_text' => (string) ($row['ocr_text'] ?? ''),
            'dhash' => is_string($row['dhash'] ?? null) && $row['dhash'] !== '' ? strtolower($row['dhash']) : null,
            'dominant_color' => is_string($row['dominant_color'] ?? null) && $row['dominant_color'] !== '' ? strtolower($row['dominant_color']) : null,
            'color_hue' => $row['color_hue'] !== null ? (int) $row['color_hue'] : null,
            'palette_json' => is_string($row['palette_json'] ?? null) && $row['palette_json'] !== '' ? $row['palette_json'] : null,
            'exif_mode' => (string) ($row['exif_mode'] ?? 'preserve'),
            'exif' => (object) $exifObj,
            'expires_at' => is_string($row['expires_at'] ?? null) && $row['expires_at'] !== '' ? $row['expires_at'] : null,
            'tags' => $imageTagsById[$id] ?? [],
            'category' => $row['category_id'] !== null && $row['category_id'] !== '' ? ($categoryNameById[(string) $row['category_id']] ?? null) : null,
            'relative_file' => $relativeFile,
        ];
        if (($row['deleted_at'] ?? null) !== null) {
            $entry['trashed'] = true;
            $entry['deleted_at'] = (string) $row['deleted_at'];
        }
        $exportedImages[] = $entry;
    }

    if ($execute) {
        $manifest = [
            'format' => TAKEOUT_FORMAT,
            'schema_version' => $schemaVersion,
            'exported_at' => gmdate('Y-m-d\TH:i:s\Z'),
            'user_filter' => $userFilter,
            'include_trash' => $includeTrash,
            'users' => $exportedUsers,
            'categories' => $exportedCategories,
            'tags' => $exportedTags,
            'albums' => $exportedAlbums,
            'smart_albums' => $exportedSmartAlbums,
            'images' => $exportedImages,
        ];
        $encoded = json_encode($manifest, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        $manifestTmp = tempnam($outDir, '.manifest-');
        if ($manifestTmp === false) {
            throw new RuntimeException('Unable to allocate temporary manifest file.');
        }
        try {
            if (file_put_contents($manifestTmp, $encoded) !== strlen($encoded)) {
                throw new RuntimeException('Unable to write manifest.json.');
            }
            @chmod($manifestTmp, 0600);
            if (!rename($manifestTmp, $outDir . '/manifest.json')) {
                throw new RuntimeException('Unable to finalize manifest.json.');
            }
            $manifestTmp = null;
        } finally {
            if (is_string($manifestTmp) && is_file($manifestTmp)) {
                @unlink($manifestTmp);
            }
        }
    }

    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }

    echo json_encode([
        'ok' => true,
        'mode' => $execute ? 'execute' : 'dry-run',
        'format' => TAKEOUT_FORMAT,
        'schema_version' => $schemaVersion,
        'out' => $outDir,
        'user_filter' => $userFilter,
        'include_trash' => $includeTrash,
        'users' => count($exportedUsers),
        'categories' => count($exportedCategories),
        'tags' => count($exportedTags),
        'albums' => count($exportedAlbums),
        'smart_albums' => count($exportedSmartAlbums),
        'images' => count($exportedImages),
        'media_bytes' => $totalMediaBytes,
        'integrity_verified' => $execute,
        'writes_performed' => $execute,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit(0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Archive export failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
}
