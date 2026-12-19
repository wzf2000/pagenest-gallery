#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.8 — Wave H:
1. System Health & Queue Diagnostics:
   - GET /api/manage/diagnostics is admin browser-only (guest 401, member 403, manager 403, API Bearer 400, non-GET 405).
   - Returns runtime (PHP/SAPI/limits/extensions), capabilities (WebP/AVIF/HEIC/video/SQLite/schema 10/FTS5),
     storage (db/wal/shm/disk bytes & percent, zero physical paths leaked), and all 5 background queues.
   - POST /api/manage/diagnostics/check runs PRAGMA quick_check + StatsRepair::inspect() with CSRF and writes AuditLog.
2. Tag Merge & Bulk Orphan Pruning:
   - POST /api/tags/merge moves image_tags, album_tags, user_tags atomically with INSERT OR IGNORE deduplication,
     deletes source tags, re-syncs FTS5 (new tag hits, old tag misses), and records AuditLog (tag.merge).
   - POST /api/tags/prune-unused supports dry_run=true/false, preserves tags referenced by albums/users/images,
     and records AuditLog (tag.prune_unused).
3. Zero-Byte Pre-Flight Dedupe & ChunkUploads > 10 MiB Cap Lift:
   - POST /api/uploads/preflight matches only the authenticated user's active images (zero cross-user leakage),
     validates format/size/CSRF/auth, and excludes trashed images.
   - ChunkUploads::create() respects configured max_upload_bytes up to 256 MiB instead of truncating at 10 MiB,
     while still enforcing small max_upload_bytes limits strictly.
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_png(color: tuple[int, int, int]) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor(32,24);imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def promote(var_dir: str, username: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE username = ?', (role, username))
        db.commit()


def db_exec(var_dir: str, sql: str, params=()) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute(sql, params)
        db.commit()


def db_one(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchone()


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, resp_headers


@contextlib.contextmanager
def custom_server(extra_env: dict[str, str], features: dict[str, bool] | None = None):
    with tempfile.TemporaryDirectory(prefix='gallery-v38-srv-') as temporary:
        root = Path(temporary)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        env = dict(os.environ)
        env['APP_VAR_DIR'] = str(root / 'var')
        env['APP_BASE_URL'] = base
        env['APP_FEATURES'] = json.dumps(features or {})
        env['APP_SITE_PRIVATE'] = '0'
        env.update(extra_env)
        with (root / 'server.log').open('w+') as log:
            proc = subprocess.Popen(
                ['php', '-d', 'upload_max_filesize=40M', '-d', 'post_max_size=120M', '-S', f'127.0.0.1:{port}', '-t', 'public', 'public/router.php'],
                cwd=h.ROOT,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            try:
                deadline = time.monotonic() + 12
                while True:
                    if proc.poll() is not None:
                        raise RuntimeError('Server exited during startup')
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=0.25):
                            break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise RuntimeError('Server did not become ready')
                        time.sleep(0.05)
                yield base, env['APP_VAR_DIR']
            except BaseException:
                log.flush()
                log.seek(0)
                print('\nCustom server log:\n' + log.read()[-4000:])
                raise
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=3)


def main() -> None:
    png_a = make_png((47, 111, 78))
    png_b = make_png((168, 92, 54))
    png_c = make_png((92, 112, 152))
    png_unused = make_png((190, 175, 110))

    with h.server(features={'albums': True, 'tags': True, 'webhooks': True, 'ai_tagging': True, 'chunked_uploads': True}) as (base, var_dir):
        admin = h.Client(base)
        manager = h.Client(base)
        alice = h.Client(base)
        bob = h.Client(base)
        guest = h.Client(base)

        admin_user = h.register(admin, 'v38_admin')
        h.register(manager, 'v38_manager')
        alice_user = h.register(alice, 'v38_alice')
        h.register(bob, 'v38_bob')
        promote(var_dir, 'v38_admin', 'admin')
        promote(var_dir, 'v38_manager', 'manager')
        admin.session()
        manager.session()
        guest.session()

        # ------------------------------------------------------------------
        # 1. System Health & Queue Diagnostics (/api/manage/diagnostics)
        # ------------------------------------------------------------------
        admin_key, _ = req(admin, 'POST', '/api/keys', {'name': 'diag-bearer'}, expected=201)
        bearer_headers = {'Authorization': 'Bearer ' + admin_key['key']}

        for path in ('/api/manage/diagnostics', '/api/manage/diagnostics/check'):
            method = 'GET' if path.endswith('/diagnostics') else 'POST'
            req(guest, method, path, {} if method == 'POST' else None, expected=401)
            req(alice, method, path, {} if method == 'POST' else None, expected=403)
            req(manager, method, path, {} if method == 'POST' else None, expected=403)
            req(admin, method, path, {} if method == 'POST' else None, expected=400, headers=bearer_headers)

        req(admin, 'POST', '/api/manage/diagnostics', {}, expected=405)
        req(admin, 'GET', '/api/manage/diagnostics/check', expected=405)
        req(admin, 'POST', '/api/manage/diagnostics/check', {}, expected=403, headers={'X-CSRF-Token': 'invalid'})

        # Seed deterministic queue records across all 5 monitored queues
        db_exec(
            var_dir,
            'INSERT INTO storage_cleanup (id, profile, fingerprint, object_key, created_at, attempts, last_error) VALUES (?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), 'local', '', '2026/01/01/stale1.jpg', '2026-01-01T00:00:00Z', 0, ''),
        )
        db_exec(
            var_dir,
            'INSERT INTO storage_cleanup (id, profile, fingerprint, object_key, created_at, attempts, last_error) VALUES (?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), 'local', '', '2026/01/02/stale2.jpg', '2026-01-02T00:00:00Z', 2, 'Storage cleanup failed'),
        )
        wh_id = secrets.token_hex(10)
        db_exec(
            var_dir,
            'INSERT INTO webhooks (id, name, provider, url_cipher, secret_cipher, events_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (wh_id, 'diag-wh', 'custom', 'v1:cipher', '', '[]', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), wh_id, 'image.uploaded', '{}', 'pending', 0, '2026-01-03T00:00:00Z', '', '2026-01-03T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), wh_id, 'image.uploaded', '{}', 'failed', 3, '2026-01-04T00:00:00Z', 'timeout', '2026-01-04T00:00:00Z'),
        )
        seed_img, _ = h.successful_upload(alice, png_a, {'title': 'Seed Diag Image', 'visibility': 'public', 'deduplicate': 'false'})
        db_exec(
            var_dir,
            'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), seed_img['id'], alice_user['id'], '["caption"]', 'pending', 0, '2026-01-05T00:00:00Z', '', '2026-01-05T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), seed_img['id'], alice_user['id'], '["tags"]', 'processing', 1, '2026-01-06T00:00:00Z', '', '2026-01-06T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), seed_img['id'], alice_user['id'], '["ocr"]', 'failed', 3, '2026-01-07T00:00:00Z', 'err', '2026-01-07T00:00:00Z'),
        )
        tok_hash = hashlib.sha256(b'diag-mail-token-1').hexdigest()
        db_exec(
            var_dir,
            'INSERT INTO account_tokens (token_hash, user_id, purpose, email, original_email, session_version, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            (tok_hash, alice_user['id'], 'email-verify', 'v38_alice@example.test', 'v38_alice@example.test', 0, '2026-01-08T00:00:00Z', '2099-01-01T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO account_mail_outbox (id, token_hash, ciphertext, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), tok_hash, 'v1:synthetic', 5, '2026-01-08T00:00:00Z', '2026-01-08T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO upload_jobs (id, user_id, filename, size, sha256, fields_json, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), alice_user['id'], 'active.bin', 2048, 'a' * 64, '{}', 'pending', '2026-01-09T00:00:00Z', '2099-01-01T00:00:00Z'),
        )
        db_exec(
            var_dir,
            'INSERT INTO upload_jobs (id, user_id, filename, size, sha256, fields_json, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            (secrets.token_hex(10), alice_user['id'], 'expired.bin', 2048, 'b' * 64, '{}', 'pending', '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z'),
        )

        diag, _ = req(admin, 'GET', '/api/manage/diagnostics')
        serialized = json.dumps(diag)
        assert str(var_dir) not in serialized, 'Absolute var_dir leaked in diagnostics!'
        assert str(h.ROOT) not in serialized, 'Absolute root_dir leaked in diagnostics!'

        rt = diag['runtime']
        assert rt['php_version'] and rt['sapi'] and 'memory_limit' in rt and rt['max_upload_bytes'] > 0
        for ext in ('pdo_sqlite', 'gd', 'curl', 'openssl', 'fileinfo', 'intl', 'exif'):
            assert ext in rt['extensions']['required'], f'Missing required ext key {ext}'
        for ext in ('zip', 'imagick'):
            assert ext in rt['extensions']['optional'], f'Missing optional ext key {ext}'

        caps = diag['capabilities']
        assert isinstance(caps['webp'], bool) and isinstance(caps['avif'], bool)
        assert isinstance(caps['heic_server_transcode'], bool) and isinstance(caps['video_available'], bool)
        assert caps['schema_version'] == 10 and caps['fts5_ready'] is True and caps['sqlite_version']

        st = diag['storage']
        assert st['db_bytes'] > 0 and st['sqlite_total_bytes'] >= st['db_bytes']
        assert isinstance(st['wal_bytes'], int) and isinstance(st['shm_bytes'], int)
        assert st['disk_total_bytes'] is None or st['disk_total_bytes'] > 0

        queues = diag['queues']
        assert set(queues.keys()) == {'storage_cleanup', 'webhook_deliveries', 'ai_jobs', 'account_mail_outbox', 'upload_jobs'}
        assert queues['storage_cleanup']['pending'] == 2 and queues['storage_cleanup']['failed'] == 1
        assert queues['storage_cleanup']['oldest_created_at'] == '2026-01-01T00:00:00Z'
        assert queues['webhook_deliveries']['pending'] == 1 and queues['webhook_deliveries']['failed'] == 1
        assert queues['webhook_deliveries']['oldest_created_at'] == '2026-01-03T00:00:00Z'
        assert queues['ai_jobs']['pending'] == 1 and queues['ai_jobs']['processing'] == 1 and queues['ai_jobs']['failed'] == 1
        assert queues['ai_jobs']['oldest_created_at'] == '2026-01-05T00:00:00Z'
        assert queues['account_mail_outbox']['pending'] == 1 and queues['account_mail_outbox']['failed'] == 1
        assert queues['upload_jobs']['pending'] == 1 and queues['upload_jobs']['expired_pending'] == 1
        assert queues['upload_jobs']['oldest_created_at'] == '2026-01-09T00:00:00Z'

        check_res, _ = req(admin, 'POST', '/api/manage/diagnostics/check', {})
        assert check_res['ok'] is True and check_res['quick_check'] == 'ok' and check_res['integrity_ok'] is True
        assert check_res['duration_ms'] >= 0 and check_res['stats']['totals']['images'] == 1
        audit_diag = db_one(var_dir, "SELECT action FROM audit_logs WHERE action = 'diagnostics.check' ORDER BY created_at DESC LIMIT 1")
        assert audit_diag is not None and audit_diag['action'] == 'diagnostics.check'

        # ------------------------------------------------------------------
        # 2. Tag Merge & Orphan Pruning (/api/tags/merge, /api/tags/prune-unused)
        # ------------------------------------------------------------------
        req(guest, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20], 'target_id': 'b' * 20}, expected=401)
        req(alice, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20], 'target_id': 'b' * 20}, expected=403)
        req(manager, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20], 'target_id': 'b' * 20}, expected=403)
        req(admin, 'GET', '/api/tags/merge', expected=405)
        req(admin, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20], 'target_id': 'b' * 20}, expected=403, headers={'X-CSRF-Token': 'bad'})
        req(admin, 'POST', '/api/tags/merge', {'source_ids': [], 'target_id': 'b' * 20}, expected=422)
        req(admin, 'POST', '/api/tags/merge', {'source_ids': ['b' * 20], 'target_id': 'b' * 20}, expected=422)
        req(admin, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20, 'a' * 20], 'target_id': 'b' * 20}, expected=422)
        req(admin, 'POST', '/api/tags/merge', {'source_ids': ['nothex'], 'target_id': 'b' * 20}, expected=422)
        req(admin, 'POST', '/api/tags/merge', {'source_ids': ['a' * 20], 'target_id': 'b' * 20}, expected=404)

        def create_tag(name: str) -> str:
            res, _ = req(admin, 'POST', '/api/tags', {'name': name}, expected=201)
            return res['tag']['id']

        t_alpha = create_tag('wavehalpha')
        t_beta = create_tag('wavehbeta')
        t_keep = create_tag('wavehkeep')
        t_orphan_1 = create_tag('wavehorphan1')
        t_orphan_2 = create_tag('wavehorphan2')
        t_album_only = create_tag('wavehalbumonly')
        t_user_only = create_tag('wavehuseronly')

        img1, _ = h.successful_upload(alice, png_b, {'title': 'Merge Target One', 'visibility': 'public', 'deduplicate': 'false'})
        img2, _ = h.successful_upload(alice, png_c, {'title': 'Merge Target Two', 'visibility': 'public', 'deduplicate': 'false'})
        alb_res, _ = req(alice, 'POST', '/api/albums', {'title': 'Tag Merge Album', 'visibility': 'public'}, expected=201)
        alb_id = alb_res['album']['id']

        req(alice, 'PATCH', f"/api/images/{img1['id']}", {'tags': ['wavehalpha', 'wavehkeep']})
        req(alice, 'PATCH', f"/api/images/{img2['id']}", {'tags': ['wavehbeta']})
        req(alice, 'PATCH', f"/api/albums/{alb_id}/tags", {'tags': ['wavehalpha', 'wavehkeep', 'wavehalbumonly']})
        req(alice, 'PATCH', '/api/account/tags', {'tags': ['wavehalpha', 'wavehuseronly']})

        merged, _ = req(admin, 'POST', '/api/tags/merge', {
            'source_ids': [t_alpha, t_beta],
            'target_id': t_keep,
        })
        assert merged['ok'] is True and merged['merged_count'] == 2 and merged['affected_images'] == 2
        assert merged['target']['id'] == t_keep and merged['target']['name'] == 'wavehkeep'

        # Verify source tags deleted and target relations deduplicated
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM tags WHERE id IN (?, ?)', (t_alpha, t_beta)).fetchone()[0] == 0
            assert db.execute('SELECT COUNT(*) FROM image_tags WHERE image_id = ? AND tag_id = ?', (img1['id'], t_keep)).fetchone()[0] == 1
            assert db.execute('SELECT COUNT(*) FROM image_tags WHERE image_id = ? AND tag_id = ?', (img2['id'], t_keep)).fetchone()[0] == 1
            assert db.execute('SELECT COUNT(*) FROM album_tags WHERE album_id = ? AND tag_id = ?', (alb_id, t_keep)).fetchone()[0] == 1
            assert db.execute('SELECT COUNT(*) FROM user_tags WHERE user_id = ? AND tag_id = ?', (alice_user['id'], t_keep)).fetchone()[0] == 1

        # Verify FTS5 reflects merged tag name and no longer matches removed source tag names
        fts_keep, _ = req(guest, 'GET', '/api/search?type=images&q=wavehkeep')
        found_ids = {item['id'] for item in fts_keep['items']}
        assert img1['id'] in found_ids and img2['id'] in found_ids, found_ids
        for stale in ('wavehalpha', 'wavehbeta'):
            fts_stale, _ = req(guest, 'GET', f'/api/search?type=images&q={stale}')
            assert fts_stale['items'] == [], f'FTS5 still matched deleted tag {stale}: {fts_stale}'

        assert db_one(var_dir, "SELECT 1 FROM audit_logs WHERE action = 'tag.merge' AND target_id = ?", (t_keep,)) is not None

        # Orphan pruning dry_run + execute
        req(admin, 'POST', '/api/tags/prune-unused', {'dry_run': 'nope'}, expected=422)
        dry, _ = req(admin, 'POST', '/api/tags/prune-unused', {'dry_run': True})
        assert dry['ok'] is True and dry['dry_run'] is True and dry['count'] == 2
        assert set(dry['names']) == {'wavehorphan1', 'wavehorphan2'}
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM tags WHERE id IN (?, ?)', (t_orphan_1, t_orphan_2)).fetchone()[0] == 2

        pruned, _ = req(admin, 'POST', '/api/tags/prune-unused', {'dry_run': False})
        assert pruned['ok'] is True and pruned['dry_run'] is False and pruned['count'] == 2
        assert set(pruned['names']) == {'wavehorphan1', 'wavehorphan2'}
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            remaining = {r[0] for r in db.execute('SELECT id FROM tags').fetchall()}
        assert t_orphan_1 not in remaining and t_orphan_2 not in remaining
        assert {t_keep, t_album_only, t_user_only}.issubset(remaining)
        assert db_one(var_dir, "SELECT 1 FROM audit_logs WHERE action = 'tag.prune_unused'") is not None

        # ------------------------------------------------------------------
        # 3. Zero-Byte Pre-Flight Dedupe (/api/uploads/preflight)
        # ------------------------------------------------------------------
        req(guest, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': '0' * 64, 'size': 10}]}, expected=401)
        req(alice, 'GET', '/api/uploads/preflight', expected=405)
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': '0' * 64, 'size': 10}]}, expected=403, headers={'X-CSRF-Token': 'wrong'})
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': []}, expected=422)
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': 'A' * 64, 'size': 10}]}, expected=422)
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': 'not-hex', 'size': 10}]}, expected=422)
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': '0' * 64, 'size': 0}]}, expected=422)
        req(alice, 'POST', '/api/uploads/preflight', {'hashes': [{'sha256': f'{i:064x}', 'size': 10} for i in range(51)]}, expected=422)

        bob_png = make_png((200, 30, 120))
        alice_priv, _ = h.successful_upload(alice, png_unused, {'title': 'Alice Private Hash', 'visibility': 'private', 'deduplicate': 'false'})
        bob_pub, _ = h.successful_upload(bob, bob_png, {'title': 'Bob Secret Hash', 'visibility': 'public', 'deduplicate': 'false'})
        bob_hash = hashlib.sha256(bob_png).hexdigest()
        h_a = hashlib.sha256(png_a).hexdigest()
        h_priv = hashlib.sha256(png_unused).hexdigest()
        h_none = hashlib.sha256(b'never-uploaded-bytes-v38').hexdigest()

        pf_alice, _ = req(alice, 'POST', '/api/uploads/preflight', {
            'hashes': [
                {'sha256': h_a, 'size': len(png_a)},
                {'sha256': h_priv, 'size': len(png_unused)},
                {'sha256': bob_hash, 'size': 123},
                {'sha256': h_none, 'size': 24},
            ]
        })
        matches = pf_alice['matches']
        assert h_a in matches and matches[h_a]['id'] == seed_img['id']
        assert h_priv in matches and matches[h_priv]['id'] == alice_priv['id'] and matches[h_priv]['visibility'] == 'private'
        assert bob_hash not in matches, 'Cross-user hash existence leaked!'
        assert h_none not in matches
        for key in ('id', 'title', 'url_viewer', 'thumb_url', 'visibility', 'album_id'):
            assert key in matches[h_a]

        pf_bob, _ = req(bob, 'POST', '/api/uploads/preflight', {
            'hashes': [{'sha256': h_a, 'size': len(png_a)}, {'sha256': h_priv, 'size': len(png_unused)}]
        })
        assert pf_bob['matches'] == {}, f'Bob saw Alice hashes: {pf_bob}'

        # Trashed image must not match preflight
        req(alice, 'DELETE', f"/api/images/{alice_priv['id']}", {})
        pf_after_trash, _ = req(alice, 'POST', '/api/uploads/preflight', {
            'hashes': [{'sha256': h_priv, 'size': len(png_unused)}]
        })
        assert h_priv not in pf_after_trash['matches']

    # ------------------------------------------------------------------
    # 4. ChunkUploads::create() 10 MiB cap lifted to min(max_upload_bytes, 256 MiB)
    # ------------------------------------------------------------------
    with custom_server({'APP_MAX_UPLOAD_BYTES': str(32 * 1024 * 1024)}, {'chunked_uploads': True}) as (base, _):
        user = h.Client(base)
        h.register(user, 'v38_chunk_big')
        large_size = 15 * 1024 * 1024
        created, _ = req(user, 'POST', '/api/uploads', {
            'filename': 'clip.mp4',
            'size': large_size,
            'sha256': 'c' * 64,
            'fields': {'visibility': 'private'},
        }, expected=201)
        assert created['upload']['size'] == large_size and created['upload']['chunk_count'] == 15
        req(user, 'DELETE', f"/api/uploads/{created['upload']['id']}")
        req(user, 'POST', '/api/uploads', {
            'filename': 'too-big.mp4',
            'size': 32 * 1024 * 1024 + 1,
            'sha256': 'd' * 64,
            'fields': {'visibility': 'private'},
        }, expected=413)

    with custom_server({'APP_MAX_UPLOAD_BYTES': str(2 * 1024 * 1024)}, {'chunked_uploads': True}) as (base, _):
        user = h.Client(base)
        h.register(user, 'v38_chunk_small')
        req(user, 'POST', '/api/uploads', {
            'filename': 'over-small.png',
            'size': 3 * 1024 * 1024,
            'sha256': 'e' * 64,
            'fields': {'visibility': 'private'},
        }, expected=413)

    print('v38-ops-upload.py: all checks passed')


if __name__ == '__main__':
    main()
