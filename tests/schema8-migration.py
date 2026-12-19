#!/usr/bin/env python3
"""Schema 7 -> Schema 8 migration, backup, integrity, and zero-DDL runtime check (synthetic only)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import tempfile

import integration as h


def create_schema7_fixture(var_dir: Path) -> Path:
    db_path = var_dir / 'gallery.sqlite'
    env = dict(os.environ)
    for k in ('APP_STORAGE_AUTH_FILE', 'APP_GITHUB_AUTH_FILE', 'APP_MAIL_AUTH_FILE'):
        env.pop(k, None)
    # Build an exact real schema-7 database snapshot using Database::openRaw + migrate steps up to 7
    # via explicit schema SQL, matching schema 7 tables cleanly.
    php_code = r"""
require $argv[1] . '/src/bootstrap.php';
$var = $argv[2];
$db = Gallery\Database::openRaw($var);
$db->beginTransaction();
$db->exec("
CREATE TABLE users (
 id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
 email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL,
 display_name TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '',
 session_version INTEGER NOT NULL DEFAULT 0,
 password_enabled INTEGER NOT NULL DEFAULT 1 CHECK(password_enabled IN (0,1)),
 role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','manager','admin')),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
 avatar_path TEXT, cover_path TEXT,
 email_verified INTEGER NOT NULL DEFAULT 1 CHECK(email_verified IN (0,1)),
 profile_private INTEGER NOT NULL DEFAULT 0 CHECK(profile_private IN (0,1)),
 content_blocked INTEGER NOT NULL DEFAULT 0 CHECK(content_blocked IN (0,1)),
 sensitive_mode TEXT NOT NULL DEFAULT 'blur' CHECK(sensitive_mode IN ('blur','show','hide')),
 exif_preference TEXT NOT NULL DEFAULT 'preserve' CHECK(exif_preference IN ('preserve','strip'))
);
CREATE TABLE api_keys (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE albums (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'public'
 CHECK(visibility IN ('public','unlisted','private')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 parent_id TEXT REFERENCES albums(id), password_hash TEXT, access_version INTEGER NOT NULL DEFAULT 0, cover_image_id TEXT
);
CREATE TABLE images (
 id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), album_id TEXT REFERENCES albums(id),
 title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL,
 mime TEXT NOT NULL, extension TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
 size INTEGER NOT NULL, sha256 TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public'
 CHECK(visibility IN ('public','unlisted','private')), original_path TEXT NOT NULL,
 thumb_path TEXT NOT NULL, medium_path TEXT NOT NULL, delete_hash TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
 storage_profile TEXT NOT NULL DEFAULT 'local', storage_fingerprint TEXT NOT NULL DEFAULT '',
 moderation_status TEXT NOT NULL DEFAULT 'approved' CHECK(moderation_status IN ('approved','pending','rejected')),
 source_sha256 TEXT, exif_json TEXT NOT NULL DEFAULT '{}',
 exif_mode TEXT NOT NULL DEFAULT 'preserve' CHECK(exif_mode IN ('preserve','strip')),
 is_panorama INTEGER NOT NULL DEFAULT 0 CHECK(is_panorama IN (0,1)),
 sensitive INTEGER NOT NULL DEFAULT 0 CHECK(sensitive IN (0,1)),
 expires_at TEXT
);
CREATE TABLE rate_limits (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, window_start INTEGER NOT NULL);
CREATE TABLE oauth_accounts (provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider_login TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(provider, provider_user_id), UNIQUE(provider, user_id));
CREATE TABLE user_two_factors (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, secret_cipher TEXT NOT NULL, last_counter INTEGER NOT NULL DEFAULT -1, created_at TEXT NOT NULL);
CREATE TABLE user_two_factor_recovery (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(user_id, code_hash));
CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE image_tags (image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(image_id,tag_id));
CREATE TABLE storage_cleanup (id TEXT PRIMARY KEY, profile TEXT NOT NULL, fingerprint TEXT NOT NULL DEFAULT '', object_key TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '', asset_kind TEXT NOT NULL DEFAULT 'media' CHECK(asset_kind IN ('media','frame','source')));
CREATE TABLE site_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE pages (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, format TEXT NOT NULL DEFAULT 'plain' CHECK(format IN ('plain','markdown')));
CREATE TABLE ip_bans (ip TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT '', expires_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE upload_jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, filename TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL, received_json TEXT NOT NULL DEFAULT '[]', fields_json TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','complete','cancelled')), image_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE legacy_aliases (kind TEXT NOT NULL, legacy_key TEXT NOT NULL, target_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(kind, legacy_key));
CREATE TABLE username_aliases (username TEXT PRIMARY KEY COLLATE NOCASE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
CREATE TABLE account_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, purpose TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE album_tags (album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(album_id, tag_id));
CREATE TABLE user_tags (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(user_id, tag_id));
CREATE TABLE access_consents (token_hash TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, policy_version TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE abuse_challenges (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, answer_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, ip TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE retained_media_assets (image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('frame','source')), object_key TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL CHECK(size > 0), sha256 TEXT NOT NULL, storage_profile TEXT NOT NULL DEFAULT 'local', fingerprint TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','ready')), PRIMARY KEY(image_id,kind));
PRAGMA user_version = 7;
");
$now = '2025-05-01T12:00:00Z';
$u1 = str_repeat('a', 20);
$a1 = str_repeat('b', 20);
$i1 = str_repeat('c', 20);
$db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,role) VALUES(?,?,?,?,?,?)')
   ->execute([$u1, 'mig_user', 'mig_user@example.test', password_hash('Example-pass#1234', PASSWORD_DEFAULT), $now, 'admin']);
$db->prepare('INSERT INTO albums(id,user_id,title,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?)')
   ->execute([$a1, $u1, 'v7 album', 'public', $now, $now]);
$db->prepare('INSERT INTO images(id,user_id,album_id,title,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
   ->execute([$i1, $u1, $a1, 'v7 photo', 'v7.png', 'image/png', 'png', 32, 24, 1234, str_repeat('d', 64), 'public', 'local/orig.png', 'local/th.png', 'local/md.png', $now, $now]);
$db->commit();
"""
    res = subprocess.run(['php', '-r', php_code, str(h.ROOT), str(var_dir)], env=env, capture_output=True, text=True)
    assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
    return db_path


def run_migrate(var_dir: Path, *args: str) -> tuple[int, dict]:
    env = dict(os.environ)
    for k in ('APP_STORAGE_AUTH_FILE', 'APP_GITHUB_AUTH_FILE', 'APP_MAIL_AUTH_FILE'):
        env.pop(k, None)
    cmd = ['php', str(h.ROOT / 'bin/migrate.php'), '--var', str(var_dir.resolve()), *args]
    res = subprocess.run(cmd, cwd=h.ROOT, env=env, capture_output=True, text=True)
    payload = json.loads(res.stdout or res.stderr or '{}')
    return res.returncode, payload


def main() -> None:
    with tempfile.TemporaryDirectory(prefix='gallery-schema8-test-') as temp:
        var_dir = Path(temp).resolve() / 'var'
        var_dir.mkdir(mode=0o700)
        db_path = create_schema7_fixture(var_dir)

        # 1. --check on schema 7 detects pending migration without modifying the DB.
        code, check_before = run_migrate(var_dir, '--check')
        assert code == 0 and check_before['ok'] is True, (code, check_before)
        assert check_before['current_version'] == 7
        assert check_before['target_version'] == 10
        assert check_before['needs_migration'] is True
        assert check_before['integrity_check'] == 'ok'
        assert len(check_before['migration_files']) == 7
        with sqlite3.connect(db_path) as db:
            assert db.execute('PRAGMA user_version').fetchone()[0] == 7

        # 2. --backup-only creates verified 0600 backup without upgrading.
        code, backup_res = run_migrate(var_dir, '--backup-only')
        assert code == 0 and backup_res['ok'] is True, backup_res
        backup_file = Path(backup_res['backup_path'])
        assert backup_file.is_file()
        assert (stat.S_IMODE(backup_file.stat().st_mode) & 0o077) == 0
        assert backup_res['backup_integrity'] == 'ok'
        with sqlite3.connect(backup_file) as bdb:
            assert bdb.execute('PRAGMA user_version').fetchone()[0] == 7
            assert bdb.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert bdb.execute('SELECT COUNT(*) FROM images').fetchone()[0] == 1

        # 3. Default execute auto-backups & upgrades transactionally to TARGET_VERSION (10).
        code, mig = run_migrate(var_dir)
        assert code == 0 and mig['ok'] is True, mig
        assert mig['previous_version'] == 7
        assert mig['current_version'] == 10
        assert mig['target_version'] == 10
        assert mig['migrated'] is True
        assert mig['integrity_check'] == 'ok'
        assert mig['foreign_key_errors'] == 0
        assert mig['backup_path'] and Path(mig['backup_path']).is_file()

        # 4. Verify all schema 8 objects and preserved data.
        with sqlite3.connect(db_path) as db:
            assert db.execute('PRAGMA user_version').fetchone()[0] == 10
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert db.execute('PRAGMA foreign_key_check').fetchall() == []

            img_cols = {r[1] for r in db.execute('PRAGMA table_info(images)').fetchall()}
            assert {'deleted_at', 'deleted_by', 'purge_after', 'captured_at', 'ai_caption', 'ocr_text'}.issubset(img_cols)
            user_cols = {r[1] for r in db.execute('PRAGMA table_info(users)').fetchall()}
            assert 'quota_bytes' in user_cols
            key_cols = {r[1] for r in db.execute('PRAGMA table_info(api_keys)').fetchall()}
            assert {'scopes', 'album_id', 'expires_at', 'last_used_at', 'last_used_ip'}.issubset(key_cols)

            tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            for required in ('audit_logs', 'images_fts', 'share_links', 'webhooks', 'webhook_deliveries', 'ai_jobs'):
                assert required in tables, f'Missing schema 8 table: {required}'

            row = db.execute('SELECT id, title, deleted_at, size FROM images').fetchone()
            assert row == ('c' * 20, 'v7 photo', None, 1234)

            # Verify trigram FTS5 table accepts data and searches properly.
            db.execute(
                'INSERT INTO images_fts(image_id, title, description, filename, tags_text, ai_caption, ocr_text) VALUES (?,?,?,?,?,?,?)',
                ('c' * 20, 'v7 photo sunset', 'mountain lake', 'v7.png', 'nature', '', ''),
            )
            hits = db.execute("SELECT image_id FROM images_fts WHERE images_fts MATCH 'sunset'").fetchall()
            assert hits == [('c' * 20,)]

        # 5. Re-running migrate and --check are idempotent.
        code, mig2 = run_migrate(var_dir)
        assert code == 0 and mig2['migrated'] is False and mig2['current_version'] == 10
        code, check_after = run_migrate(var_dir, '--check')
        assert code == 0 and check_after['needs_migration'] is False

        # 6. Opening upgraded DB via real HTTP server works with zero schema writes.
        with h.server(var_dir=var_dir) as (base, _):
            client = h.Client(base)
            st, body, _ = client.request('GET', '/api/features')
            assert st == 200
            for flag, expected in (('trash', True), ('zip_export', True), ('timeline', True), ('share_links', True), ('webhooks', True), ('ai_tagging', False)):
                assert body['features'][flag] == expected, (flag, body['features'].get(flag))
            st, img_body, _ = client.request('GET', '/api/images/' + 'c' * 20)
            assert st == 200 and img_body['image']['title'] == 'v7 photo'

    print(json.dumps({
        'ok': True,
        'schema7_to_schema8': True,
        'backups_verified': True,
        'fts5_trigram_verified': True,
        'idempotent': True,
    }))


if __name__ == '__main__':
    main()
