#!/usr/bin/env php
<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\ContentMetadata;
use Gallery\Database;
use Gallery\SearchIndex;
use Gallery\SearchQuery;
use Gallery\UploadService;
use Gallery\VisualIndex;

umask(0077);

const TAKEOUT_FORMAT = 'pagenest-takeout-v1';
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const VALID_ALBUM_SORTS = ['recent', 'oldest', 'captured', 'title', 'manual'];
const VALID_SMART_SORTS = ['newest', 'oldest', 'title', 'size'];
const VALID_VISIBILITIES = ['public', 'unlisted', 'private'];
const SAFE_EXIF_FIELDS = [
    'make', 'model', 'software', 'captured_at', 'exposure_time', 'f_number',
    'iso', 'focal_length', 'lens_model', 'exposure_bias', 'flash',
    'white_balance', 'focal_length_35mm',
];

function importArchiveUsage(): string
{
    return <<<'TEXT'
Usage: php bin/import-archive.php --in=/abs/dir --user=TARGET_USERNAME [options]

Options:
  --var=PATH         Override APP_VAR_DIR with an existing absolute directory.
  --in=DIR           Absolute path to a PageNest Takeout archive directory (no symlinks).
  --user=USERNAME    Existing active target account username to import into.
  --dry-run          Validate manifest, paths, SHA-256 checksums, and plan counts without writing (default).
  --execute          Idempotently restore categories, tags, nested albums, smart albums, and images.
  --help             Show this help text.
TEXT;
}

/** @return array<string, mixed> */
function importArchiveArgs(array $argv): array
{
    $flags = ['dry-run', 'execute', 'help'];
    $fields = ['var', 'in', 'user'];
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
    if (!isset($values['in'])) {
        throw new InvalidArgumentException('Missing required --in=/abs/dir option.');
    }
    if (!preg_match('/^[A-Za-z0-9_-]{3,32}$/D', $values['user'] ?? '')) {
        throw new InvalidArgumentException('Missing or invalid --user target username.');
    }
    return $values;
}

function assertSafeDir(string $path, string $label): string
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
    $real = realpath($clean);
    if ($real === false || $real !== $clean || !is_dir($real) || !is_readable($real)) {
        throw new RuntimeException($label . ' does not exist or is not readable.');
    }
    return $real;
}

function resolveContainedMediaFile(string $mediaRoot, mixed $relativeFile): string
{
    if (!is_string($relativeFile) || $relativeFile === '' || str_starts_with($relativeFile, '/')
        || preg_match('/[\x00-\x1f\x7f\\\\]/', $relativeFile)
        || !preg_match('/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.[a-z0-9]{2,5}$/D', $relativeFile)) {
        throw new RuntimeException('Unsafe relative_file path in manifest.');
    }
    $cursor = $mediaRoot;
    foreach (explode('/', $relativeFile) as $segment) {
        if ($segment === '' || $segment === '.' || $segment === '..') {
            throw new RuntimeException('Path traversal detected in manifest relative_file.');
        }
        $cursor .= '/' . $segment;
        if (is_link($cursor)) {
            throw new RuntimeException('Symbolic link forbidden in archive media file: ' . $relativeFile);
        }
    }
    $real = realpath($cursor);
    if ($real === false || !str_starts_with($real, $mediaRoot . '/') || !is_file($real)) {
        throw new RuntimeException('Archive media file missing or outside media directory: ' . $relativeFile);
    }
    $stat = lstat($real);
    if ($stat === false || ($stat['mode'] & 0170000) !== 0100000 || $stat['size'] < 1) {
        throw new RuntimeException('Archive media entry is not a valid non-empty regular file: ' . $relativeFile);
    }
    return $real;
}

/**
 * Topologically order albums so parents precede children and reject cycles / depth > MAX_DEPTH.
 *
 * @param array<int, array<string, mixed>> $albums
 * @return array<int, array<string, mixed>>
 */
function orderAlbumsTopologically(array $albums): array
{
    $byId = [];
    foreach ($albums as $album) {
        if (!is_array($album)) {
            throw new RuntimeException('Invalid album entry in manifest.');
        }
        $oldId = (string) ($album['id'] ?? '');
        if ($oldId !== '') {
            $byId[$oldId] = $album;
        }
    }

    $ordered = [];
    $pending = array_values($albums);
    $placed = [];
    $depthById = [];
    while ($pending !== []) {
        $nextPending = [];
        $progress = false;
        foreach ($pending as $album) {
            $oldId = (string) ($album['id'] ?? '');
            $parentId = is_string($album['parent_id'] ?? null) && $album['parent_id'] !== '' ? $album['parent_id'] : null;
            if ($parentId === null || !isset($byId[$parentId])) {
                $depth = 1;
                $ordered[] = $album;
                if ($oldId !== '') {
                    $placed[$oldId] = true;
                    $depthById[$oldId] = $depth;
                }
                $progress = true;
            } elseif (isset($placed[$parentId])) {
                $depth = ($depthById[$parentId] ?? 1) + 1;
                if ($depth > AlbumAccess::MAX_DEPTH) {
                    throw new RuntimeException('Album hierarchy exceeds maximum depth of ' . AlbumAccess::MAX_DEPTH . '.');
                }
                $ordered[] = $album;
                if ($oldId !== '') {
                    $placed[$oldId] = true;
                    $depthById[$oldId] = $depth;
                }
                $progress = true;
            } else {
                $nextPending[] = $album;
            }
        }
        if (!$progress) {
            throw new RuntimeException('Cycle detected in manifest album hierarchy.');
        }
        $pending = $nextPending;
    }
    return $ordered;
}

/** @return array<string, string> */
function sanitizeExifArray(mixed $raw): array
{
    if (!is_array($raw) || array_is_list($raw)) {
        return [];
    }
    $out = [];
    foreach (array_slice($raw, 0, 24, true) as $k => $v) {
        if (is_string($k) && in_array($k, SAFE_EXIF_FIELDS, true)
            && (is_string($v) || is_int($v) || is_float($v))
            && mb_check_encoding((string) $v, 'UTF-8')) {
            $out[$k] = mb_substr((string) $v, 0, 240, 'UTF-8');
        }
    }
    return $out;
}

/** @return array<int, string> */
function decodeManifestPalette(mixed $raw): array
{
    if (is_string($raw) && $raw !== '') {
        $decoded = json_decode($raw, true);
    } elseif (is_array($raw)) {
        $decoded = $raw;
    } else {
        return [];
    }
    if (!is_array($decoded) || !array_is_list($decoded)) {
        return [];
    }
    $palette = [];
    foreach ($decoded as $entry) {
        if (is_string($entry) && preg_match('/^#[a-f0-9]{6}$/iD', $entry)) {
            $palette[] = strtolower($entry);
            if (count($palette) >= 5) {
                break;
            }
        }
    }
    return $palette;
}

function safeTimestampOrNow(mixed $value, string $fallback): string
{
    if (is_string($value) && preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/D', $value)) {
        return $value;
    }
    return $fallback;
}

$lock = null;
try {
    $opts = importArchiveArgs($argv);
    if (isset($opts['help'])) {
        echo importArchiveUsage() . "\n";
        exit(0);
    }
    $execute = isset($opts['execute']);
    $targetUsername = (string) $opts['user'];

    if (isset($opts['var'])) {
        $varDir = assertSafeDir((string) $opts['var'], 'Var directory');
        putenv('APP_VAR_DIR=' . $varDir);
    } else {
        $varDir = assertSafeDir((string) (getenv('APP_VAR_DIR') ?: dirname(__DIR__) . '/var'), 'Var directory');
    }
    $inDir = assertSafeDir((string) $opts['in'], 'Input archive directory');
    $manifestPath = $inDir . '/manifest.json';
    if (!is_file($manifestPath) || is_link($manifestPath)) {
        throw new RuntimeException('manifest.json is missing or unsafe.');
    }
    $manifestSize = filesize($manifestPath);
    if ($manifestSize === false || $manifestSize < 2 || $manifestSize > MAX_MANIFEST_BYTES) {
        throw new RuntimeException('manifest.json is empty or exceeds maximum supported size.');
    }
    $rawManifest = file_get_contents($manifestPath);
    if ($rawManifest === false) {
        throw new RuntimeException('Unable to read manifest.json.');
    }
    $manifest = json_decode($rawManifest, true, 32, JSON_THROW_ON_ERROR);
    if (!is_array($manifest) || ($manifest['format'] ?? null) !== TAKEOUT_FORMAT) {
        throw new RuntimeException('Unsupported archive manifest format; expected ' . TAKEOUT_FORMAT . '.');
    }
    $manifestSchema = $manifest['schema_version'] ?? null;
    if (!is_int($manifestSchema) || $manifestSchema < 1 || $manifestSchema > Database::TARGET_VERSION) {
        throw new RuntimeException('Unsupported archive schema_version.');
    }

    $categories = $manifest['categories'] ?? [];
    $tags = $manifest['tags'] ?? [];
    $albums = $manifest['albums'] ?? [];
    $smartAlbums = $manifest['smart_albums'] ?? [];
    $images = $manifest['images'] ?? [];
    foreach (['categories' => $categories, 'tags' => $tags, 'albums' => $albums, 'smart_albums' => $smartAlbums, 'images' => $images] as $label => $list) {
        if (!is_array($list) || !array_is_list($list)) {
            throw new RuntimeException('Manifest section must be a list: ' . $label);
        }
    }

    $mediaRoot = assertSafeDir($inDir . '/media', 'Archive media directory');
    $orderedAlbums = orderAlbumsTopologically($albums);

    // Pre-validate every smart album query and every image file + SHA-256 before writing a single byte.
    foreach ($smartAlbums as $sa) {
        if (!is_array($sa)) {
            throw new RuntimeException('Invalid smart_album entry in manifest.');
        }
        $saSort = is_string($sa['sort'] ?? null) && in_array($sa['sort'], VALID_SMART_SORTS, true) ? $sa['sort'] : 'newest';
        new SearchQuery([
            'type' => 'images',
            'q' => (string) ($sa['query_text'] ?? ''),
            'sort' => $saSort,
        ]);
    }

    $verifiedImages = [];
    foreach ($images as $img) {
        if (!is_array($img)) {
            throw new RuntimeException('Invalid image entry in manifest.');
        }
        $expectedSha = strtolower((string) ($img['sha256'] ?? ''));
        if (!preg_match('/^[a-f0-9]{64}$/D', $expectedSha)) {
            throw new RuntimeException('Invalid or missing sha256 in manifest image entry.');
        }
        $filePath = resolveContainedMediaFile($mediaRoot, $img['relative_file'] ?? null);
        $actualSha = hash_file('sha256', $filePath);
        if (!is_string($actualSha) || !hash_equals($expectedSha, $actualSha)) {
            throw new RuntimeException('SHA-256 verification failed for archive file: ' . ($img['relative_file'] ?? 'unknown'));
        }
        $verifiedImages[] = [
            'entry' => $img,
            'file_path' => $filePath,
            'sha256' => $expectedSha,
        ];
    }

    $dbPath = $varDir . '/gallery.sqlite';
    if (!is_file($dbPath) || is_link($dbPath)) {
        throw new RuntimeException('SQLite database does not exist or is unsafe.');
    }

    if (!$execute) {
        $ro = new PDO('sqlite:file:' . $dbPath . '?mode=ro', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $ro->exec('PRAGMA busy_timeout = 5000');
        $version = (int) $ro->query('PRAGMA user_version')->fetchColumn();
        if ($version < Database::TARGET_VERSION) {
            throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
        }
        $uStmt = $ro->prepare('SELECT id, username, status FROM users WHERE username = ?');
        $uStmt->execute([$targetUsername]);
        $targetUser = $uStmt->fetch(PDO::FETCH_ASSOC);
        $uStmt->closeCursor();
        if (!$targetUser || ($targetUser['status'] ?? 'active') !== 'active') {
            throw new InvalidArgumentException('Target user does not exist or is disabled: ' . $targetUsername);
        }
        $existingSha = [];
        $sStmt = $ro->prepare('SELECT sha256 FROM images WHERE user_id = ? AND deleted_at IS NULL');
        $sStmt->execute([$targetUser['id']]);
        foreach ($sStmt->fetchAll(PDO::FETCH_COLUMN) as $sha) {
            $existingSha[strtolower((string) $sha)] = true;
        }
        $sStmt->closeCursor();

        $albumsReused = 0;
        $albumsPlanned = 0;
        $simMap = [];
        $findNullAlbum = $ro->prepare('SELECT id FROM albums WHERE user_id = ? AND title = ? AND parent_id IS NULL LIMIT 1');
        $findChildAlbum = $ro->prepare('SELECT id FROM albums WHERE user_id = ? AND title = ? AND parent_id = ? LIMIT 1');
        foreach ($orderedAlbums as $a) {
            $title = trim((string) ($a['title'] ?? ''));
            $oldId = (string) ($a['id'] ?? '');
            $oldParent = is_string($a['parent_id'] ?? null) && $a['parent_id'] !== '' ? $a['parent_id'] : null;
            $mappedParent = $oldParent !== null ? ($simMap[$oldParent] ?? null) : null;
            if ($oldParent !== null && $mappedParent === null) {
                ++$albumsPlanned;
                continue;
            }
            if ($mappedParent === null) {
                $findNullAlbum->execute([$targetUser['id'], $title]);
                $found = $findNullAlbum->fetchColumn();
                $findNullAlbum->closeCursor();
            } else {
                $findChildAlbum->execute([$targetUser['id'], $title, $mappedParent]);
                $found = $findChildAlbum->fetchColumn();
                $findChildAlbum->closeCursor();
            }
            if ($found !== false) {
                ++$albumsReused;
                if ($oldId !== '') {
                    $simMap[$oldId] = (string) $found;
                }
            } else {
                ++$albumsPlanned;
            }
        }

        $smartReused = 0;
        $smartPlanned = 0;
        $findSmart = $ro->prepare('SELECT id FROM smart_albums WHERE user_id = ? AND title = ? AND query_text = ? LIMIT 1');
        foreach ($smartAlbums as $sa) {
            $findSmart->execute([$targetUser['id'], trim((string) ($sa['title'] ?? '')), trim((string) ($sa['query_text'] ?? ''))]);
            if ($findSmart->fetchColumn() !== false) {
                ++$smartReused;
            } else {
                ++$smartPlanned;
            }
            $findSmart->closeCursor();
        }

        $imagesSkipped = 0;
        $imagesPlanned = 0;
        foreach ($verifiedImages as $vi) {
            if (isset($existingSha[$vi['sha256']])) {
                ++$imagesSkipped;
            } else {
                ++$imagesPlanned;
                $existingSha[$vi['sha256']] = true;
            }
        }

        echo json_encode([
            'ok' => true,
            'mode' => 'dry-run',
            'in' => $inDir,
            'user' => $targetUsername,
            'format' => TAKEOUT_FORMAT,
            'schema_version' => $manifestSchema,
            'albums_created' => 0,
            'albums_reused' => $albumsReused,
            'albums_planned' => $albumsPlanned,
            'smart_albums_created' => 0,
            'smart_albums_reused' => $smartReused,
            'smart_albums_planned' => $smartPlanned,
            'images_imported' => 0,
            'images_skipped' => $imagesSkipped,
            'images_planned' => $imagesPlanned,
            'images_failed' => 0,
            'integrity_verified' => true,
            'errors' => [],
            'writes_performed' => false,
        ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
        exit(0);
    }

    $lockPath = $varDir . '/import-archive.lock';
    if (is_link($lockPath)) {
        throw new RuntimeException('Refusing symlinked import lock file.');
    }
    $lock = fopen($lockPath, 'c');
    if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) {
        throw new RuntimeException('Another archive import is currently running.');
    }
    @chmod($lockPath, 0600);

    $app = new App();
    $app->requireFeature('accounts');
    $app->requireFeature('uploads');
    $db = $app->db;
    $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
    if ($version < Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema must be migrated to version ' . Database::TARGET_VERSION . ' first.');
    }
    if ($version > Database::TARGET_VERSION) {
        throw new RuntimeException('Database schema is newer than this application.');
    }

    $uStmt = $db->prepare('SELECT * FROM users WHERE username = ?');
    $uStmt->execute([$targetUsername]);
    $targetUser = $uStmt->fetch(PDO::FETCH_ASSOC);
    $uStmt->closeCursor();
    if (!$targetUser || ($targetUser['status'] ?? 'active') !== 'active') {
        throw new InvalidArgumentException('Target user does not exist or is disabled: ' . $targetUsername);
    }
    $app->user = $targetUser;
    $app->apiAuthenticated = true;
    $app->apiKey = null;

    $uploads = new UploadService($app);
    $now = $app->now();

    $categoriesCreated = 0;
    $categoriesReused = 0;
    $tagsCreated = 0;
    $tagsReused = 0;
    $albumsCreated = 0;
    $albumsReused = 0;
    $smartAlbumsCreated = 0;
    $smartAlbumsReused = 0;
    $imagesImported = 0;
    $imagesSkipped = 0;
    $imagesFailed = 0;
    $errors = [];

    $categoryIdByNameKey = [];
    $tagIdByNameKey = [];
    $albumIdMap = [];
    $imageIdMap = [];

    // 1. Restore categories & tags idempotently.
    $db->exec('BEGIN IMMEDIATE');
    try {
        $findCat = $db->prepare('SELECT id FROM categories WHERE name_key = ?');
        $insCat = $db->prepare('INSERT INTO categories (id, name, name_key, description, created_at) VALUES (?, ?, ?, ?, ?)');
        foreach ($categories as $cat) {
            if (!is_array($cat)) {
                continue;
            }
            $norm = ContentMetadata::name($cat['name'] ?? '', 50, '分类');
            $findCat->execute([$norm['name_key']]);
            $existingId = $findCat->fetchColumn();
            $findCat->closeCursor();
            if ($existingId !== false) {
                $categoryIdByNameKey[$norm['name_key']] = (string) $existingId;
                ++$categoriesReused;
            } else {
                $newCatId = $app->id();
                $insCat->execute([$newCatId, $norm['name'], $norm['name_key'], ContentMetadata::description((string) ($cat['description'] ?? '')), $now]);
                $categoryIdByNameKey[$norm['name_key']] = $newCatId;
                ++$categoriesCreated;
            }
        }

        $findTag = $db->prepare('SELECT id FROM tags WHERE name_key = ?');
        $insTag = $db->prepare('INSERT INTO tags (id, name, name_key, description, created_at) VALUES (?, ?, ?, ?, ?)');
        foreach ($tags as $tag) {
            if (!is_array($tag)) {
                continue;
            }
            $norm = ContentMetadata::name($tag['name'] ?? '', 50, '标签');
            $findTag->execute([$norm['name_key']]);
            $existingId = $findTag->fetchColumn();
            $findTag->closeCursor();
            if ($existingId !== false) {
                $tagIdByNameKey[$norm['name_key']] = (string) $existingId;
                ++$tagsReused;
            } else {
                $newTagId = $app->id();
                $insTag->execute([$newTagId, $norm['name'], $norm['name_key'], ContentMetadata::description((string) ($tag['description'] ?? '')), $now]);
                $tagIdByNameKey[$norm['name_key']] = $newTagId;
                ++$tagsCreated;
            }
        }

        // 2. Restore nested albums in topological parent-first order.
        $findNullAlbum = $db->prepare('SELECT id FROM albums WHERE user_id = ? AND title = ? AND parent_id IS NULL LIMIT 1');
        $findChildAlbum = $db->prepare('SELECT id FROM albums WHERE user_id = ? AND title = ? AND parent_id = ? LIMIT 1');
        $insAlbum = $db->prepare(
            'INSERT INTO albums (id, user_id, title, description, visibility, default_sort, created_at, updated_at, parent_id, password_hash) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)'
        );
        $attachAlbumTag = $db->prepare('INSERT OR IGNORE INTO album_tags (album_id, tag_id) VALUES (?, ?)');
        foreach ($orderedAlbums as $a) {
            $oldId = (string) ($a['id'] ?? '');
            $title = trim((string) ($a['title'] ?? ''));
            if ($title === '' || mb_strlen($title, 'UTF-8') > 200) {
                throw new RuntimeException('Invalid album title in manifest.');
            }
            $description = trim((string) ($a['description'] ?? ''));
            if (mb_strlen($description, 'UTF-8') > 5000) {
                $description = mb_substr($description, 0, 5000, 'UTF-8');
            }
            $visibility = in_array($a['visibility'] ?? '', VALID_VISIBILITIES, true) ? (string) $a['visibility'] : 'private';
            $defaultSort = in_array($a['default_sort'] ?? '', VALID_ALBUM_SORTS, true) ? (string) $a['default_sort'] : 'recent';
            $oldParent = is_string($a['parent_id'] ?? null) && $a['parent_id'] !== '' ? $a['parent_id'] : null;
            $mappedParent = $oldParent !== null ? ($albumIdMap[$oldParent] ?? null) : null;

            if ($mappedParent === null) {
                $findNullAlbum->execute([$targetUser['id'], $title]);
                $existingAlbumId = $findNullAlbum->fetchColumn();
                $findNullAlbum->closeCursor();
            } else {
                $findChildAlbum->execute([$targetUser['id'], $title, $mappedParent]);
                $existingAlbumId = $findChildAlbum->fetchColumn();
                $findChildAlbum->closeCursor();
            }

            if ($existingAlbumId !== false) {
                $newAlbumId = (string) $existingAlbumId;
                ++$albumsReused;
            } else {
                $newAlbumId = $app->id();
                $createdAt = safeTimestampOrNow($a['created_at'] ?? null, $now);
                $updatedAt = safeTimestampOrNow($a['updated_at'] ?? null, $createdAt);
                $insAlbum->execute([
                    $newAlbumId, $targetUser['id'], $title, $description, $visibility,
                    $defaultSort, $createdAt, $updatedAt, $mappedParent,
                ]);
                ++$albumsCreated;
            }
            if ($oldId !== '') {
                $albumIdMap[$oldId] = $newAlbumId;
            }
            if (is_array($a['tags'] ?? null) && ($app->features['tags'] ?? false)) {
                foreach ($a['tags'] as $tName) {
                    if (!is_string($tName) || trim($tName) === '') {
                        continue;
                    }
                    $norm = ContentMetadata::name($tName, 50, '标签');
                    if (!isset($tagIdByNameKey[$norm['name_key']])) {
                        $tid = $app->id();
                        $insTag->execute([$tid, $norm['name'], $norm['name_key'], '', $now]);
                        $tagIdByNameKey[$norm['name_key']] = $tid;
                        ++$tagsCreated;
                    }
                    $attachAlbumTag->execute([$newAlbumId, $tagIdByNameKey[$norm['name_key']]]);
                }
            }
        }

        // 3. Restore smart albums idempotently.
        $findSmart = $db->prepare('SELECT id FROM smart_albums WHERE user_id = ? AND title = ? AND query_text = ? LIMIT 1');
        $insSmart = $db->prepare(
            'INSERT INTO smart_albums (id, user_id, title, description, query_text, sort, visibility, created_at, updated_at) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        foreach ($smartAlbums as $sa) {
            $title = trim((string) ($sa['title'] ?? ''));
            $queryText = trim((string) ($sa['query_text'] ?? ''));
            $description = trim((string) ($sa['description'] ?? ''));
            $sort = in_array($sa['sort'] ?? '', VALID_SMART_SORTS, true) ? (string) $sa['sort'] : 'newest';
            $visibility = in_array($sa['visibility'] ?? '', VALID_VISIBILITIES, true) ? (string) $sa['visibility'] : 'private';
            $findSmart->execute([$targetUser['id'], $title, $queryText]);
            $existingSmart = $findSmart->fetchColumn();
            $findSmart->closeCursor();
            if ($existingSmart !== false) {
                ++$smartAlbumsReused;
            } else {
                $createdAt = safeTimestampOrNow($sa['created_at'] ?? null, $now);
                $updatedAt = safeTimestampOrNow($sa['updated_at'] ?? null, $createdAt);
                $insSmart->execute([$app->id(), $targetUser['id'], $title, $description, $queryText, $sort, $visibility, $createdAt, $updatedAt]);
                ++$smartAlbumsCreated;
            }
        }

        $db->exec('COMMIT');
    } catch (Throwable $error) {
        if ($db->inTransaction()) {
            $db->exec('ROLLBACK');
        }
        throw $error;
    }

    // 4. Import images through UploadService (original + WebP derivatives + active storage profile).
    $incoming = $varDir . '/incoming';
    if (is_link($incoming) || (!is_dir($incoming) && !mkdir($incoming, 0700, true) && !is_dir($incoming))) {
        throw new RuntimeException('Unable to create incoming working directory.');
    }

    $existingBySha = [];
    $sStmt = $db->prepare('SELECT id, sha256 FROM images WHERE user_id = ? AND deleted_at IS NULL');
    $sStmt->execute([$targetUser['id']]);
    foreach ($sStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
        $existingBySha[strtolower((string) $row['sha256'])] = (string) $row['id'];
    }
    $sStmt->closeCursor();

    $findCatEnsure = $db->prepare('SELECT id FROM categories WHERE name_key = ?');
    $insCatEnsure = $db->prepare('INSERT INTO categories (id, name, name_key, description, created_at) VALUES (?, ?, ?, ?, ?)');
    $restoreMetaStmt = $db->prepare(
        'UPDATE images SET captured_at = ?, created_at = ?, updated_at = ?, is_favorite = ?, album_position = ?, '
        . 'ai_caption = ?, ocr_text = ?, exif_mode = ?, exif_json = ?, moderation_status = ? '
        . 'WHERE id = ?'
    );
    $restoreVisualStmt = $db->prepare(
        'UPDATE images SET dhash = ?, dhash_b0 = ?, dhash_b1 = ?, dhash_b2 = ?, dhash_b3 = ?, '
        . 'dominant_color = ?, color_hue = ?, palette_json = ? WHERE id = ?'
    );
    $restoreTrashStmt = $db->prepare(
        'UPDATE images SET deleted_at = ?, deleted_by = ?, purge_after = ? WHERE id = ?'
    );

    foreach ($verifiedImages as $vi) {
        $entry = $vi['entry'];
        $filePath = $vi['file_path'];
        $sha = $vi['sha256'];
        $oldId = (string) ($entry['id'] ?? '');

        if (isset($existingBySha[$sha])) {
            if ($oldId !== '') {
                $imageIdMap[$oldId] = $existingBySha[$sha];
            }
            ++$imagesSkipped;
            continue;
        }

        $tmp = null;
        try {
            $tmp = tempnam($incoming, 'takeout-');
            if ($tmp === false) {
                throw new RuntimeException('Unable to allocate temporary import file.');
            }
            if (!copy($filePath, $tmp)) {
                throw new RuntimeException('Unable to stage archive media file.');
            }
            @chmod($tmp, 0600);

            $visibility = in_array($entry['visibility'] ?? '', VALID_VISIBILITIES, true) ? (string) $entry['visibility'] : 'private';
            $oldAlbumId = is_string($entry['album_id'] ?? null) && $entry['album_id'] !== '' ? $entry['album_id'] : null;
            $mappedAlbumId = $oldAlbumId !== null ? ($albumIdMap[$oldAlbumId] ?? null) : null;
            $title = trim((string) ($entry['title'] ?? ''));
            $description = trim((string) ($entry['description'] ?? ''));
            $filename = trim((string) ($entry['filename'] ?? 'image'));
            if ($filename === '') {
                $filename = 'image';
            }

            $uploadInput = [
                'visibility' => $visibility,
                'exif_mode' => 'preserve', // Keep exact archived bytes and SHA-256 for idempotence.
                'sensitive' => !empty($entry['sensitive']),
                'is_panorama' => !empty($entry['is_panorama']),
            ];
            if ($mappedAlbumId !== null) {
                $uploadInput['album_id'] = $mappedAlbumId;
            }
            if ($title !== '') {
                $uploadInput['title'] = mb_substr($title, 0, 200, 'UTF-8');
            }
            if ($description !== '') {
                $uploadInput['description'] = mb_substr($description, 0, 5000, 'UTF-8');
            }
            if (($app->features['categories'] ?? false) && is_string($entry['category'] ?? null) && trim($entry['category']) !== '') {
                $catNorm = ContentMetadata::name($entry['category'], 50, '分类');
                if (!isset($categoryIdByNameKey[$catNorm['name_key']])) {
                    $findCatEnsure->execute([$catNorm['name_key']]);
                    $foundCat = $findCatEnsure->fetchColumn();
                    $findCatEnsure->closeCursor();
                    if ($foundCat !== false) {
                        $categoryIdByNameKey[$catNorm['name_key']] = (string) $foundCat;
                    } else {
                        $newCatId = $app->id();
                        $insCatEnsure->execute([$newCatId, $catNorm['name'], $catNorm['name_key'], '', $now]);
                        $categoryIdByNameKey[$catNorm['name_key']] = $newCatId;
                        ++$categoriesCreated;
                    }
                }
                $uploadInput['category_id'] = $categoryIdByNameKey[$catNorm['name_key']];
            }
            if (($app->features['tags'] ?? false) && is_array($entry['tags'] ?? null) && $entry['tags'] !== []) {
                $cleanTags = [];
                foreach (array_slice($entry['tags'], 0, 20) as $rawTag) {
                    if (is_string($rawTag) && trim($rawTag) !== '') {
                        $cleanTags[] = ContentMetadata::name($rawTag, 50, '标签')['name'];
                    }
                }
                if ($cleanTags !== []) {
                    $uploadInput['tags'] = array_values(array_unique($cleanTags));
                }
            }

            $result = $uploads->uploadManagedFile($tmp, $uploadInput, $filename);
            $newRow = $result['items'][0];
            $newId = (string) $newRow['id'];

            $capturedAt = is_string($entry['captured_at'] ?? null) && $entry['captured_at'] !== '' ? $entry['captured_at'] : ($newRow['captured_at'] ?? null);
            $createdAt = safeTimestampOrNow($entry['created_at'] ?? null, (string) $newRow['created_at']);
            $updatedAt = safeTimestampOrNow($entry['updated_at'] ?? null, $createdAt);
            $isFavorite = !empty($entry['is_favorite']) ? 1 : 0;
            $albumPosition = is_int($entry['album_position'] ?? null) ? $entry['album_position'] : null;
            $aiCaption = is_string($entry['ai_caption'] ?? null) ? mb_substr($entry['ai_caption'], 0, 4000, 'UTF-8') : '';
            $ocrText = is_string($entry['ocr_text'] ?? null) ? mb_substr($entry['ocr_text'], 0, 20000, 'UTF-8') : '';
            $exifMode = in_array($entry['exif_mode'] ?? 'preserve', ['preserve', 'remove'], true) ? (string) $entry['exif_mode'] : 'preserve';
            $exifObj = $exifMode === 'preserve' ? sanitizeExifArray($entry['exif'] ?? null) : [];
            $exifJson = $exifObj === []
                ? (string) ($newRow['exif_json'] ?? '{}')
                : json_encode((object) $exifObj, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
            if ($exifMode === 'remove') {
                $exifJson = '{}';
                $capturedAt = null;
            }

            $db->exec('BEGIN IMMEDIATE');
            try {
                $restoreMetaStmt->execute([
                    $capturedAt, $createdAt, $updatedAt, $isFavorite, $albumPosition,
                    $aiCaption, $ocrText, $exifMode, $exifJson, 'approved', $newId,
                ]);

                // Restore visual index fields from manifest when valid; otherwise keep freshly computed GD values.
                $dhash = is_string($entry['dhash'] ?? null) && preg_match('/^[a-f0-9]{16}$/iD', $entry['dhash'])
                    ? strtolower($entry['dhash'])
                    : null;
                $dominant = is_string($entry['dominant_color'] ?? null) && preg_match('/^#[a-f0-9]{6}$/iD', $entry['dominant_color'])
                    ? strtolower($entry['dominant_color'])
                    : null;
                $palette = decodeManifestPalette($entry['palette_json'] ?? null);
                if ($dhash !== null || $dominant !== null || $palette !== []) {
                    $finalDhash = $dhash ?? (is_string($newRow['dhash'] ?? null) && preg_match('/^[a-f0-9]{16}$/iD', $newRow['dhash']) ? strtolower($newRow['dhash']) : null);
                    $buckets = $finalDhash !== null ? VisualIndex::dhashBuckets($finalDhash) : [null, null, null, null];
                    $finalDominant = $dominant ?? ($palette[0] ?? ($newRow['dominant_color'] ?? null));
                    $hue = is_int($entry['color_hue'] ?? null) ? $entry['color_hue'] : ($newRow['color_hue'] ?? null);
                    if ($hue === null && is_string($finalDominant) && preg_match('/^#([a-f0-9]{2})([a-f0-9]{2})([a-f0-9]{2})$/iD', $finalDominant, $hm)) {
                        $hue = VisualIndex::rgbToHue((int) hexdec($hm[1]), (int) hexdec($hm[2]), (int) hexdec($hm[3]));
                    }
                    $finalPaletteJson = $palette !== []
                        ? json_encode($palette, JSON_THROW_ON_ERROR)
                        : ($newRow['palette_json'] ?? null);
                    $restoreVisualStmt->execute([
                        $finalDhash, $buckets[0], $buckets[1], $buckets[2], $buckets[3],
                        $finalDominant, $hue, $finalPaletteJson, $newId,
                    ]);
                }

                if (!empty($entry['trashed'])) {
                    $deletedAt = safeTimestampOrNow($entry['deleted_at'] ?? null, $now);
                    $purgeAfter = gmdate('Y-m-d\TH:i:s\Z', time() + 30 * 86400);
                    $restoreTrashStmt->execute([$deletedAt, $targetUser['id'], $purgeAfter, $newId]);
                }

                SearchIndex::syncImage($db, $newId);
                $db->exec('COMMIT');
            } catch (Throwable $error) {
                if ($db->inTransaction()) {
                    $db->exec('ROLLBACK');
                }
                throw $error;
            }

            if (empty($entry['trashed'])) {
                $existingBySha[$sha] = $newId;
            }
            if ($oldId !== '') {
                $imageIdMap[$oldId] = $newId;
            }
            ++$imagesImported;
        } catch (Throwable $error) {
            ++$imagesFailed;
            if (count($errors) < 50) {
                $errors[] = ['file' => (string) ($entry['relative_file'] ?? ''), 'error' => mb_substr($error->getMessage(), 0, 240, 'UTF-8')];
            }
        } finally {
            if (is_string($tmp) && is_file($tmp)) {
                @unlink($tmp);
            }
        }
    }

    // 5. Restore album cover_image_id references for newly mapped images.
    $setCoverStmt = $db->prepare(
        'UPDATE albums SET cover_image_id = ? WHERE id = ? AND user_id = ? AND cover_image_id IS NULL '
        . 'AND EXISTS (SELECT 1 FROM images WHERE id = ? AND album_id = ? AND user_id = ? AND deleted_at IS NULL)'
    );
    foreach ($orderedAlbums as $a) {
        $oldId = (string) ($a['id'] ?? '');
        $oldCover = is_string($a['cover_image_id'] ?? null) && $a['cover_image_id'] !== '' ? $a['cover_image_id'] : null;
        if ($oldId !== '' && $oldCover !== null && isset($albumIdMap[$oldId], $imageIdMap[$oldCover])) {
            $newAlbumId = $albumIdMap[$oldId];
            $newCoverId = $imageIdMap[$oldCover];
            $setCoverStmt->execute([$newCoverId, $newAlbumId, $targetUser['id'], $newCoverId, $newAlbumId, $targetUser['id']]);
        }
    }

    if (session_status() === PHP_SESSION_ACTIVE) {
        session_destroy();
    }

    echo json_encode([
        'ok' => $imagesFailed === 0,
        'mode' => 'execute',
        'in' => $inDir,
        'user' => $targetUsername,
        'format' => TAKEOUT_FORMAT,
        'schema_version' => $manifestSchema,
        'categories_created' => $categoriesCreated,
        'categories_reused' => $categoriesReused,
        'tags_created' => $tagsCreated,
        'tags_reused' => $tagsReused,
        'albums_created' => $albumsCreated,
        'albums_reused' => $albumsReused,
        'smart_albums_created' => $smartAlbumsCreated,
        'smart_albums_reused' => $smartAlbumsReused,
        'images_imported' => $imagesImported,
        'images_skipped' => $imagesSkipped,
        'images_failed' => $imagesFailed,
        'integrity_verified' => true,
        'errors' => $errors,
        'writes_performed' => ($imagesImported + $albumsCreated + $smartAlbumsCreated + $categoriesCreated + $tagsCreated) > 0,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR) . "\n";
    exit($imagesFailed > 0 ? 1 : 0);
} catch (Throwable $error) {
    fwrite(STDERR, json_encode([
        'ok' => false,
        'error' => $error->getMessage() ?: 'Archive import failed.',
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    exit(2);
} finally {
    if (is_resource($lock)) {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}
