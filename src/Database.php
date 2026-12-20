<?php
declare(strict_types=1);

namespace Gallery;

use PDO;

final class Database
{
    public const TARGET_VERSION = 12;

    public static function openRaw(string $directory): PDO
    {
        $db = new PDO('sqlite:' . $directory . '/gallery.sqlite', null, null, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $db->exec('PRAGMA foreign_keys = ON');
        $db->exec('PRAGMA busy_timeout = 5000');
        $db->exec('PRAGMA journal_mode = WAL');
        return $db;
    }

    public static function open(string $directory): PDO
    {
        $db = self::openRaw($directory);
        $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
        if ($version > self::TARGET_VERSION) {
            throw new \RuntimeException('Database schema is newer than this application.');
        }
        if ($version === self::TARGET_VERSION) {
            return $db;
        }
        self::migrate($db);
        return $db;
    }

    public static function migrate(PDO $db): void
    {
        // Serialize migrations, then read again in case another connection
        // completed the migration while waiting for the write lock.
        $db->exec('BEGIN IMMEDIATE');
        try {
            $version = (int) $db->query('PRAGMA user_version')->fetchColumn();
            if ($version > self::TARGET_VERSION) {
                throw new \RuntimeException('Database schema is newer than this application.');
            }
            if ($version === 0) {
                $db->exec(<<<'SQL'
CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
 email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS albums (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'public'
 CHECK(visibility IN ('public','unlisted','private')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS images (
 id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), album_id TEXT REFERENCES albums(id),
 title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL,
 mime TEXT NOT NULL, extension TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
 size INTEGER NOT NULL, sha256 TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public'
 CHECK(visibility IN ('public','unlisted','private')), original_path TEXT NOT NULL,
 thumb_path TEXT NOT NULL, medium_path TEXT NOT NULL, delete_hash TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS images_gallery ON images(visibility, created_at DESC, id);
CREATE INDEX IF NOT EXISTS images_owner ON images(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS images_album ON images(album_id);
CREATE INDEX IF NOT EXISTS albums_owner ON albums(user_id);
CREATE TABLE IF NOT EXISTS rate_limits (
 bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, window_start INTEGER NOT NULL
);
SQL);
            }
            if ($version < 2) {
                $db->exec(<<<'SQL'
ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN website TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;
PRAGMA user_version = 2;
SQL);
            }
            if ($version < 3) {
                $db->exec(<<<'SQL'
ALTER TABLE users ADD COLUMN password_enabled INTEGER NOT NULL DEFAULT 1 CHECK(password_enabled IN (0,1));
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','manager','admin'));
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled'));
ALTER TABLE users ADD COLUMN avatar_path TEXT;
ALTER TABLE users ADD COLUMN cover_path TEXT;
CREATE TABLE oauth_accounts (
 provider TEXT NOT NULL, provider_user_id TEXT NOT NULL,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 provider_login TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(provider, provider_user_id), UNIQUE(provider, user_id)
);
CREATE INDEX oauth_accounts_user ON oauth_accounts(user_id);
CREATE TABLE user_two_factors (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 secret_cipher TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1, created_at TEXT NOT NULL
);
CREATE TABLE user_two_factor_recovery (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 code_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(user_id, code_hash)
);
ALTER TABLE albums ADD COLUMN parent_id TEXT REFERENCES albums(id);
ALTER TABLE albums ADD COLUMN password_hash TEXT;
ALTER TABLE albums ADD COLUMN access_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE albums ADD COLUMN cover_image_id TEXT;
CREATE INDEX albums_parent ON albums(parent_id);
CREATE TABLE tags (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
 description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
CREATE TABLE categories (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
 description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
);
ALTER TABLE images ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE images ADD COLUMN storage_profile TEXT NOT NULL DEFAULT 'local';
ALTER TABLE images ADD COLUMN storage_fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE images ADD COLUMN moderation_status TEXT NOT NULL DEFAULT 'approved' CHECK(moderation_status IN ('approved','pending','rejected'));
CREATE INDEX images_category ON images(category_id);
CREATE INDEX images_moderation ON images(moderation_status,created_at DESC);
CREATE TABLE image_tags (
 image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
 tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(image_id,tag_id)
);
CREATE INDEX image_tags_tag ON image_tags(tag_id,image_id);
CREATE TABLE storage_cleanup (
 id TEXT PRIMARY KEY, profile TEXT NOT NULL, fingerprint TEXT NOT NULL DEFAULT '',
 object_key TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 last_error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX storage_cleanup_created ON storage_cleanup(created_at,id);
CREATE TABLE site_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pages (
 id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE ip_bans (ip TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', expires_at TEXT, created_at TEXT NOT NULL);
PRAGMA user_version = 3;
SQL);
            }
            if ($version < 4) {
                $db->exec(<<<'SQL'
CREATE TABLE upload_jobs (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 filename TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, fields_json TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','complete')),
 image_id TEXT REFERENCES images(id) ON DELETE SET NULL,
 created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX upload_jobs_owner_pending ON upload_jobs(user_id,state,expires_at);
CREATE INDEX upload_jobs_expiry ON upload_jobs(expires_at);
PRAGMA user_version = 4;
SQL);
            }
            if ($version < 5) {
                $db->exec(<<<'SQL'
ALTER TABLE users ADD COLUMN profile_private INTEGER NOT NULL DEFAULT 0 CHECK(profile_private IN (0,1));
ALTER TABLE users ADD COLUMN content_blocked INTEGER NOT NULL DEFAULT 0 CHECK(content_blocked IN (0,1));
ALTER TABLE images ADD COLUMN expires_at TEXT;
ALTER TABLE images ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0 CHECK(sensitive IN (0,1));
CREATE TABLE legacy_aliases (
 path TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('image','album','user','media')),
 target_id TEXT NOT NULL, variant TEXT
);
CREATE INDEX legacy_aliases_target ON legacy_aliases(kind,target_id);
CREATE TABLE migration_runs (
 id TEXT PRIMARY KEY, source_fingerprint TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL,
 created_at TEXT NOT NULL, summary_json TEXT NOT NULL
);
CREATE TABLE migration_items (
 kind TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
 run_id TEXT NOT NULL REFERENCES migration_runs(id), state TEXT NOT NULL, detail TEXT NOT NULL,
 PRIMARY KEY(kind,source_id)
);
CREATE INDEX migration_items_state ON migration_items(run_id,state);
PRAGMA user_version = 5;
SQL);
            }
            if ($version < 6) {
                Schema6::apply($db);
                $db->exec('PRAGMA user_version = 6');
            }
            if ($version < 7) {
                Schema7::apply($db);
                $db->exec('PRAGMA user_version = 7');
            }
            if ($version < 8) {
                Schema8::ensure($db);
                $db->exec('PRAGMA user_version = 8');
            }
            if ($version < 9) {
                Schema9::ensure($db);
                $db->exec('PRAGMA user_version = 9');
            }
            if ($version < 10) {
                Schema10::ensure($db);
                $db->exec('PRAGMA user_version = 10');
            }
            if ($version < 11) {
                Schema11::ensure($db);
                $db->exec('PRAGMA user_version = 11');
            }
            if ($version < 12) {
                Schema12::ensure($db);
                $db->exec('PRAGMA user_version = 12');
            }
            // New/upgraded databases get read indexes once. Existing deployments
            // use the explicit optimizer, never DDL per HTTP read.
            ListingIndexes::ensure($db);
            $db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            } else {
                try {
                    $db->exec('ROLLBACK');
                } catch (\Throwable) {
                }
            }
            throw $error;
        }
    }
}
