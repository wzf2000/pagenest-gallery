#!/usr/bin/env python3
"""Schema 7/8/9/10/11 -> 12 migration, backup, integrity, idempotency, and optimizer tests (synthetic only)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def clean_env() -> dict[str, str]:
    env = dict(os.environ)
    for k in ('APP_STORAGE_AUTH_FILE', 'APP_GITHUB_AUTH_FILE', 'APP_MAIL_AUTH_FILE'):
        env.pop(k, None)
    return env


def run_migrate(var_dir: Path, *args: str) -> tuple[int, dict]:
    cmd = ['php', str(h.ROOT / 'bin/migrate.php'), '--var', str(var_dir.resolve()), *args]
    res = subprocess.run(cmd, cwd=h.ROOT, env=clean_env(), capture_output=True, text=True)
    payload = json.loads(res.stdout or res.stderr or '{}')
    return res.returncode, payload


def create_schema7_fixture(var_dir: Path) -> Path:
    db_path = var_dir / 'gallery.sqlite'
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
$now = '2025-07-01T12:00:00Z';
$u1 = str_repeat('a', 20);
$a1 = str_repeat('b', 20);
$i1 = str_repeat('c', 20);
$db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,role) VALUES(?,?,?,?,?,?)')
   ->execute([$u1, 'mig12_user', 'mig12_user@example.test', password_hash('Example-pass#1234', PASSWORD_DEFAULT), $now, 'admin']);
$db->prepare('INSERT INTO albums(id,user_id,title,visibility,created_at,updated_at) VALUES(?,?,?,?,?,?)')
   ->execute([$a1, $u1, 'v7 album', 'public', $now, $now]);
$db->prepare('INSERT INTO images(id,user_id,album_id,title,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
   ->execute([$i1, $u1, $a1, 'v7 photo', 'v7.png', 'image/png', 'png', 32, 24, 1234, str_repeat('d', 64), 'public', 'local/orig.png', 'local/th.png', 'local/md.png', $now, $now]);
$db->commit();
"""
    res = subprocess.run(['php', '-r', php_code, str(h.ROOT), str(var_dir)], env=clean_env(), capture_output=True, text=True)
    assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
    return db_path


def upgrade_fixture(var_dir: Path, target_step: int) -> Path:
    db_path = create_schema7_fixture(var_dir)
    steps = []
    if target_step >= 8:
        steps.append('Gallery\\Schema8::ensure($db); $db->exec("PRAGMA user_version = 8");')
    if target_step >= 9:
        steps.append('Gallery\\Schema9::ensure($db); $db->exec("PRAGMA user_version = 9");')
    if target_step >= 10:
        steps.append('Gallery\\Schema10::ensure($db); $db->exec("PRAGMA user_version = 10");')
    if target_step >= 11:
        steps.append('Gallery\\Schema11::ensure($db); $db->exec("PRAGMA user_version = 11");')
    php_code = (
        'require $argv[1] . "/src/bootstrap.php";'
        '$db = Gallery\\Database::openRaw($argv[2]);'
        '$db->exec("BEGIN IMMEDIATE");'
        + ' '.join(steps)
        + '$db->exec("COMMIT");'
    )
    res = subprocess.run(['php', '-r', php_code, str(h.ROOT), str(var_dir)], env=clean_env(), capture_output=True, text=True)
    assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
    return db_path


def assert_schema12_objects(db_path: Path) -> None:
    with sqlite3.connect(db_path) as db:
        assert db.execute('PRAGMA user_version').fetchone()[0] == 12
        assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert db.execute('PRAGMA foreign_key_check').fetchall() == []

        img_cols = {r[1] for r in db.execute('PRAGMA table_info(images)').fetchall()}
        assert {'rating', 'cull_flag', 'license'}.issubset(img_cols), img_cols

        alb_cols = {r[1] for r in db.execute('PRAGMA table_info(albums)').fetchall()}
        assert {'is_featured', 'cover_focal_x', 'cover_focal_y'}.issubset(alb_cols), alb_cols

        user_cols = {r[1] for r in db.execute('PRAGMA table_info(users)').fetchall()}
        assert {'portfolio_layout', 'social_links_json'}.issubset(user_cols), user_cols

        share_cols = {r[1] for r in db.execute('PRAGMA table_info(share_links)').fetchall()}
        assert {'max_views', 'max_downloads', 'download_count'}.issubset(share_cols), share_cols

        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        for required in ('invite_codes', 'user_passkeys'):
            assert required in tables, f'Missing schema 12 table: {required}'

        invite_cols = {r[1] for r in db.execute('PRAGMA table_info(invite_codes)').fetchall()}
        assert {
            'id', 'code_hash', 'code_prefix', 'label', 'created_by', 'max_uses',
            'uses_count', 'default_quota_bytes', 'expires_at', 'revoked_at', 'created_at', 'updated_at',
        }.issubset(invite_cols), invite_cols

        passkey_cols = {r[1] for r in db.execute('PRAGMA table_info(user_passkeys)').fetchall()}
        assert {
            'id', 'user_id', 'credential_id_b64', 'public_key_pem', 'alg',
            'sign_count', 'transports_json', 'name', 'last_used_at', 'created_at',
        }.issubset(passkey_cols), passkey_cols

        indexes = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
        for idx in ('idx_images_owner_cull', 'idx_invite_codes_created', 'idx_user_passkeys_user'):
            assert idx in indexes, f'Missing schema 12 index: {idx}'

        row = db.execute('SELECT id, title, rating, cull_flag, license FROM images').fetchone()
        assert row == ('c' * 20, 'v7 photo', 0, 'none', ''), row
        alb = db.execute('SELECT id, is_featured, cover_focal_x, cover_focal_y FROM albums').fetchone()
        assert alb == ('b' * 20, 0, 50, 50), alb
        usr = db.execute('SELECT username, portfolio_layout, social_links_json FROM users').fetchone()
        assert usr == ('mig12_user', 'justified', '[]'), usr


def verify_path(label: str, builder, expected_start: int, expected_files: int) -> None:
    with tempfile.TemporaryDirectory(prefix=f'gallery-schema12-{label}-') as temp:
        var_dir = Path(temp).resolve() / 'var'
        var_dir.mkdir(mode=0o700)
        db_path = builder(var_dir)

        code, check_before = run_migrate(var_dir, '--check')
        assert code == 0 and check_before['ok'] is True, check_before
        assert check_before['current_version'] == expected_start
        assert check_before['target_version'] == 12
        assert check_before['needs_migration'] is True
        assert len(check_before['migration_files']) == expected_files, check_before

        code, backup_res = run_migrate(var_dir, '--backup-only')
        assert code == 0 and backup_res['ok'] is True, backup_res
        backup_file = Path(backup_res['backup_path'])
        assert backup_file.is_file()
        assert (stat.S_IMODE(backup_file.stat().st_mode) & 0o077) == 0
        with sqlite3.connect(backup_file) as bdb:
            assert bdb.execute('PRAGMA user_version').fetchone()[0] == expected_start
            assert bdb.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'

        code, mig = run_migrate(var_dir, '--execute')
        assert code == 0 and mig['ok'] is True, mig
        assert mig['previous_version'] == expected_start
        assert mig['current_version'] == 12
        assert mig['target_version'] == 12
        assert mig['migrated'] is True
        assert mig['integrity_check'] == 'ok'
        assert mig['foreign_key_errors'] == 0
        assert mig['backup_path'] and Path(mig['backup_path']).is_file()

        assert_schema12_objects(db_path)

        # Idempotent re-run of migrate and Schema12::ensure()
        code, mig2 = run_migrate(var_dir, '--execute')
        assert code == 0 and mig2['migrated'] is False and mig2['current_version'] == 12
        php_idemp = subprocess.run([
            'php', '-r',
            'require $argv[1]."/src/bootstrap.php"; $db=Gallery\\Database::openRaw($argv[2]); Gallery\\Schema12::ensure($db);',
            str(h.ROOT), str(var_dir),
        ], env=clean_env(), capture_output=True, text=True)
        assert php_idemp.returncode == 0, php_idemp.stderr

        # bin/optimize-listings.php accepts schema 12 cleanly
        os.chmod(db_path, 0o600)
        opt_res = subprocess.run(
            ['php', str(h.ROOT / 'bin/optimize-listings.php'), '--var', str(var_dir)],
            cwd=h.ROOT, env=clean_env(), capture_output=True, text=True,
        )
        assert opt_res.returncode == 0, (opt_res.stdout, opt_res.stderr)
        opt_payload = json.loads(opt_res.stdout)
        assert opt_payload['ok'] is True and opt_payload['schema_version'] == 12, opt_payload

        # Server opens cleanly and preserves privacy boundary on unowned read
        with h.server(var_dir=var_dir) as (base, _):
            client = h.Client(base)
            st, img_body, _ = client.request('GET', '/api/images/' + 'c' * 20)
            assert st == 200 and img_body['image']['title'] == 'v7 photo', img_body
            assert 'rating' not in img_body['image'] and 'cull_flag' not in img_body['image']
            assert img_body['image']['license'] == ''


def main() -> None:
    verify_path('v11', lambda d: upgrade_fixture(d, 11), 11, 1)
    verify_path('v10', lambda d: upgrade_fixture(d, 10), 10, 2)
    verify_path('v9', lambda d: upgrade_fixture(d, 9), 9, 3)
    verify_path('v8', lambda d: upgrade_fixture(d, 8), 8, 5)
    verify_path('v7', create_schema7_fixture, 7, 9)
    print(json.dumps({
        'ok': True,
        'schema11_to_schema12': True,
        'schema10_to_schema12': True,
        'schema9_to_schema12': True,
        'schema8_to_schema12': True,
        'schema7_to_schema12': True,
        'backups_verified': True,
        'optimizer_verified': True,
        'idempotent': True,
    }))


if __name__ == '__main__':
    main()
