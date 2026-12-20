#!/usr/bin/env python3
"""Integration tests for PageNest Gallery Post-v3.1.0 Wave K (schema 11, Zero DDL):
1. lens: search operator (exact/substring match, empty result, exif_mode='remove' excluded, SQL safety).
2. Dead-letter queue retries:
   - POST /api/manage/webhooks/deliveries/:id/retry (non-admin 401/403, CSRF 403, missing 404, success resets pending/attempts=0 + AuditLog).
   - POST /api/manage/diagnostics/retry-queue (non-admin 401/403, CSRF 403, invalid queue 422, webhook_deliveries/ai_jobs/storage_cleanup reset + AuditLog).
3. Audit log streaming export:
   - GET /api/manage/audit/export?format=csv|json (non-admin 403, invalid format 422, formula injection '=CMD|calc' neutralized with leading single quote, filter honored).
4. Online hot backup:
   - bin/backup.php --dry-run (zero writes) and --execute --keep=2 (3 runs retain only 2 .sqlite + .sha256 matching SHA-256; rejects --out inside public/).
   - POST /api/manage/diagnostics/backup streams valid SQLite DB with PRAGMA quick_check=ok, zero leftover files in var_dir/tmp/, and writes AuditLog.
5. POST /api/uploads/preflight Bearer API Token auth:
   - upload-scoped token allowed (200), read-only token rejected (403), cookie session without CSRF rejected (403).
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_png(color: tuple[int, int, int]) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor(48,36);imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def db_exec(var_dir: str, sql: str, params=()) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute(sql, params)
        db.commit()


def db_one(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchone()


def promote(var_dir: str, username: str, role: str) -> None:
    db_exec(var_dir, 'UPDATE users SET role = ? WHERE username = ?', (role, username))


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, resp_headers


def raw_request(client: h.Client, method: str, path: str, *, include_csrf: bool = True):
    headers: dict[str, str] = {}
    cookie_parts = [f'{c.name}={c.value}' for c in client.cookies]
    if cookie_parts:
        headers['Cookie'] = '; '.join(cookie_parts)
    if method != 'GET' and include_csrf and client.csrf:
        headers['X-CSRF-Token'] = client.csrf
    r = urllib.request.Request(client.base + path, method=method, headers=headers)
    try:
        with urllib.request.urlopen(r, timeout=15) as resp:
            return resp.status, resp.read(), dict(resp.headers.items())
    except urllib.error.HTTPError as err:
        return err.code, err.read(), dict(err.headers.items())


def main() -> None:
    png_a = make_png((34, 98, 72))
    png_b = make_png((180, 92, 54))
    sha_a = hashlib.sha256(png_a).hexdigest()

    with h.server(features={
        'accounts': True,
        'uploads': True,
        'albums': True,
        'search': True,
        'api_keys': True,
        'management': True,
        'webhooks': True,
        'smart_albums': True,
    }) as (base, var_dir):
        var_path = Path(var_dir)

        guest = h.Client(base)
        guest.session()

        admin = h.Client(base)
        admin.session()
        status, reg_admin, _ = admin.mutate('POST', '/api/auth/register', {
            'username': 'v41_admin',
            'email': 'v41_admin@example.test',
            'password': 'WaveK-AdminPassword-123!',
        })
        assert status == 201, (status, reg_admin)
        admin.csrf = reg_admin['csrf']
        promote(var_dir, 'v41_admin', 'admin')

        member = h.Client(base)
        member.session()
        status, reg_member, _ = member.mutate('POST', '/api/auth/register', {
            'username': 'v41_member',
            'email': 'v41_member@example.test',
            'password': 'WaveK-MemberPassword-123!',
        })
        assert status == 201, (status, reg_member)
        member.csrf = reg_member['csrf']

        # Upload two images and attach EXIF metadata directly for lens: operator checks
        st, up_a, _ = admin.upload(png_a, {'title': 'Kyoto Prime 35', 'visibility': 'public'})
        assert st == 201, (st, up_a)
        img_a = up_a['items'][0]
        st, up_b, _ = admin.upload(png_b, {'title': 'Stripped Lens Sample', 'visibility': 'public'})
        assert st == 201, (st, up_b)
        img_b = up_b['items'][0]

        db_exec(
            var_dir,
            "UPDATE images SET exif_mode = 'preserve', exif_json = ? WHERE id = ?",
            (json.dumps({'make': 'SONY', 'model': 'ILCE-7M4', 'lens_model': 'FE 35mm F1.4 GM', 'focal_length': '35 mm'}), img_a['id']),
        )
        db_exec(
            var_dir,
            "UPDATE images SET exif_mode = 'remove', exif_json = ? WHERE id = ?",
            (json.dumps({'lens_model': 'FE 35mm F1.4 GM'}), img_b['id']),
        )

        # 1. lens: search operator
        data, _ = req(guest, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('lens:35mm'))
        ids = [it['id'] for it in data['items']]
        assert img_a['id'] in ids and img_b['id'] not in ids, ids

        data, _ = req(guest, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('lens:"FE 35mm F1.4 GM"'))
        assert [it['id'] for it in data['items']] == [img_a['id']], data

        data, _ = req(guest, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('lens:NonExistent999'))
        assert data['items'] == [], data

        # Ensure SQL injection payload is safely parameterized
        data, _ = req(guest, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('lens:"\' OR 1=1 --"'))
        assert data['items'] == [], data

        # Confirm schema remains strictly 12
        with sqlite3.connect(var_path / 'gallery.sqlite') as db:
            assert db.execute('PRAGMA user_version').fetchone()[0] == 12

        # 2. Dead-letter queue retries
        hook_data, _ = req(admin, 'POST', '/api/manage/webhooks', {
            'name': 'Wave K Test Hook',
            'provider': 'custom',
            'url': 'https://hooks.example.com/wavek',
            'events': ['image.uploaded'],
            'enabled': True,
        }, expected=201)
        hook_id = hook_data['webhook']['id']
        now = '2026-12-20T00:00:00Z'
        del_id_1 = '1' * 20
        del_id_2 = '2' * 20
        ai_job_id = '3' * 20
        cleanup_id = '4' * 20

        db_exec(
            var_dir,
            "INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at, sent_at) VALUES (?, ?, 'image.uploaded', '{}', 'failed', 5, ?, 'timeout', ?, NULL)",
            (del_id_1, hook_id, now, now),
        )
        db_exec(
            var_dir,
            "INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, state, attempts, next_attempt_at, last_error, created_at, sent_at) VALUES (?, ?, 'image.uploaded', '{}', 'failed', 5, ?, 'http 500', ?, NULL)",
            (del_id_2, hook_id, now, now),
        )
        db_exec(
            var_dir,
            "INSERT INTO ai_jobs (id, image_id, user_id, tasks_json, state, attempts, next_attempt_at, last_error, created_at, finished_at) VALUES (?, ?, ?, '[\"caption\"]', 'failed', 3, ?, 'upstream error', ?, ?)",
            (ai_job_id, img_a['id'], reg_admin['user']['id'], now, now, now),
        )
        db_exec(
            var_dir,
            "INSERT INTO storage_cleanup (id, profile, fingerprint, object_key, created_at, attempts, last_error, asset_kind) VALUES (?, 'local', 'fp', 'missing/obj.png', ?, 4, 'enoent', 'media')",
            (cleanup_id, now),
        )

        # Auth, CSRF & validation guards
        req(guest, 'POST', f'/api/manage/webhooks/deliveries/{del_id_1}/retry', {}, expected=401)
        req(member, 'POST', f'/api/manage/webhooks/deliveries/{del_id_1}/retry', {}, expected=403)
        req(guest, 'POST', '/api/manage/diagnostics/retry-queue', {'queue': 'ai_jobs'}, expected=401)
        req(member, 'POST', '/api/manage/diagnostics/retry-queue', {'queue': 'ai_jobs'}, expected=403)
        st_no_csrf, _, _ = raw_request(admin, 'POST', f'/api/manage/webhooks/deliveries/{del_id_1}/retry', include_csrf=False)
        assert st_no_csrf == 403, st_no_csrf
        st_no_csrf2, _, _ = raw_request(admin, 'POST', '/api/manage/diagnostics/retry-queue', include_csrf=False)
        assert st_no_csrf2 == 403, st_no_csrf2
        req(admin, 'POST', f'/api/manage/webhooks/deliveries/{"f" * 20}/retry', {}, expected=404)
        req(admin, 'POST', '/api/manage/diagnostics/retry-queue', {'queue': 'invalid_queue'}, expected=422)

        # Single webhook delivery retry
        retried, _ = req(admin, 'POST', f'/api/manage/webhooks/deliveries/{del_id_1}/retry', {})
        assert retried['ok'] is True and retried['delivery']['state'] == 'pending' and retried['delivery']['attempts'] == 0, retried
        row = db_one(var_dir, 'SELECT state, attempts, last_error FROM webhook_deliveries WHERE id = ?', (del_id_1,))
        assert row['state'] == 'pending' and row['attempts'] == 0 and row['last_error'] == '', dict(row)
        assert db_one(var_dir, "SELECT 1 FROM audit_logs WHERE action = 'webhook.retry' AND target_id = ?", (del_id_1,)) is not None

        # Diagnostics retry-queue for all 3 queues
        for queue_name, expected_count in [('webhook_deliveries', 1), ('ai_jobs', 1), ('storage_cleanup', 1)]:
            res, _ = req(admin, 'POST', '/api/manage/diagnostics/retry-queue', {'queue': queue_name})
            assert res == {'ok': True, 'queue': queue_name, 'requeued_count': expected_count}, res

        row_wh2 = db_one(var_dir, 'SELECT state, attempts, last_error FROM webhook_deliveries WHERE id = ?', (del_id_2,))
        assert row_wh2['state'] == 'pending' and row_wh2['attempts'] == 0 and row_wh2['last_error'] == ''
        row_ai = db_one(var_dir, 'SELECT state, attempts, last_error, finished_at FROM ai_jobs WHERE id = ?', (ai_job_id,))
        assert row_ai['state'] == 'pending' and row_ai['attempts'] == 0 and row_ai['last_error'] == '' and row_ai['finished_at'] is None
        row_sc = db_one(var_dir, 'SELECT attempts, last_error FROM storage_cleanup WHERE id = ?', (cleanup_id,))
        assert row_sc['attempts'] == 0 and row_sc['last_error'] == ''
        assert db_one(var_dir, "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'diagnostics.retry_queue'")['c'] == 3

        # 3. Audit log export + formula injection neutralization
        poison_id = '5' * 20
        db_exec(
            var_dir,
            "INSERT INTO audit_logs (id, actor_id, actor_label, action, target_type, target_id, ip, detail_json, created_at) VALUES (?, NULL, '=CMD|calc', 'wavek.formula_test', 'system', '+danger', '127.0.0.1', ?, ?)",
            (poison_id, json.dumps({'note': '@SUM(1,2)'}), now),
        )
        req(member, 'GET', '/api/manage/audit/export?format=csv', expected=403)
        req(admin, 'GET', '/api/manage/audit/export?format=xml', expected=422)

        st_csv, body_csv, headers_csv = raw_request(admin, 'GET', '/api/manage/audit/export?format=csv&action=wavek.formula_test')
        assert st_csv == 200, (st_csv, body_csv)
        h_lower = {k.lower(): v for k, v in headers_csv.items()}
        assert 'attachment' in h_lower.get('content-disposition', '') and '.csv' in h_lower.get('content-disposition', ''), h_lower
        assert h_lower.get('x-content-type-options') == 'nosniff', h_lower
        assert 'no-store' in h_lower.get('cache-control', ''), h_lower
        rows_csv = list(csv.DictReader(io.StringIO(body_csv.decode('utf-8'))))
        assert len(rows_csv) == 1, rows_csv
        assert rows_csv[0]['actor_label'] == "'=CMD|calc", rows_csv[0]
        assert rows_csv[0]['target_id'] == "'+danger", rows_csv[0]

        st_json, body_json, _ = raw_request(admin, 'GET', '/api/manage/audit/export?format=json&action=wavek.formula_test')
        assert st_json == 200, st_json
        parsed_json = json.loads(body_json.decode('utf-8'))
        assert len(parsed_json['items']) == 1 and parsed_json['items'][0]['actor_label'] == '=CMD|calc', parsed_json

        # 4. Online hot backup CLI + Diagnostics download
        with tempfile.TemporaryDirectory(prefix='pg-backup-out-') as backup_dir:
            # Reject --out inside public/
            bad_out = subprocess.run(
                ['php', str(h.ROOT / 'bin/backup.php'), f'--var={var_dir}', f'--out={h.ROOT / "public/illegal-backups"}', '--dry-run'],
                capture_output=True, text=True,
            )
            assert bad_out.returncode != 0, bad_out.stderr

            # Dry-run writes nothing
            dry = subprocess.run(
                ['php', str(h.ROOT / 'bin/backup.php'), f'--var={var_dir}', f'--out={backup_dir}', '--dry-run'],
                capture_output=True, text=True, check=True,
            )
            dry_json = json.loads(dry.stdout)
            assert dry_json['ok'] is True and dry_json['dry_run'] is True and dry_json['schema_version'] == 12, dry_json
            assert list(Path(backup_dir).glob('*')) == []

            # Run execute 3 times with --keep=2 -> exactly 2 snapshots & 2 .sha256 files remain
            outputs = []
            for _ in range(3):
                proc = subprocess.run(
                    ['php', str(h.ROOT / 'bin/backup.php'), f'--var={var_dir}', f'--out={backup_dir}', '--keep=2', '--execute'],
                    capture_output=True, text=True, check=True,
                )
                out = json.loads(proc.stdout)
                assert out['ok'] is True and out['dry_run'] is False and out['quick_check'] == 'ok' and out['schema_version'] == 12, out
                bp = Path(out['backup_file'])
                sp = Path(out['checksum_file'])
                assert bp.is_file() and sp.is_file()
                assert sp.read_text(encoding='utf-8').split()[0] == hashlib.sha256(bp.read_bytes()).hexdigest()
                outputs.append(out)
            remaining_sqlite = sorted(Path(backup_dir).glob('pagenest-db-*.sqlite'))
            remaining_sha = sorted(Path(backup_dir).glob('pagenest-db-*.sqlite.sha256'))
            assert len(remaining_sqlite) == 2 and len(remaining_sha) == 2, (remaining_sqlite, remaining_sha)
            assert len(outputs[-1]['pruned_files']) == 1, outputs[-1]

        # Download hot backup via admin diagnostics endpoint
        req(member, 'POST', '/api/manage/diagnostics/backup', {}, expected=403)
        st_bk, body_bk, headers_bk = raw_request(admin, 'POST', '/api/manage/diagnostics/backup', include_csrf=True)
        assert st_bk == 200, (st_bk, body_bk[:200])
        assert body_bk.startswith(b'SQLite format 3\x00'), body_bk[:32]
        hb = {k.lower(): v for k, v in headers_bk.items()}
        assert 'attachment' in hb.get('content-disposition', '') and '.sqlite' in hb.get('content-disposition', ''), hb
        with tempfile.NamedTemporaryFile(suffix='.sqlite') as tmp_db:
            tmp_db.write(body_bk)
            tmp_db.flush()
            with sqlite3.connect(tmp_db.name) as check_db:
                assert check_db.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
                assert check_db.execute('PRAGMA user_version').fetchone()[0] == 12
        tmp_dir = var_path / 'tmp'
        leftovers = list(tmp_dir.glob('*')) if tmp_dir.is_dir() else []
        assert leftovers == [], f'Leftover temp backup files: {leftovers}'
        assert db_one(var_dir, "SELECT 1 FROM audit_logs WHERE action = 'diagnostics.backup'") is not None

        # 5. POST /api/uploads/preflight Bearer Token auth compatibility
        upload_key_res, _ = req(admin, 'POST', '/api/keys', {'name': 'sync-upload-only', 'scopes': ['upload']}, expected=201)
        read_key_res, _ = req(admin, 'POST', '/api/keys', {'name': 'sync-read-only', 'scopes': ['read']}, expected=201)
        upload_token = upload_key_res['key']
        read_token = read_key_res['key']
        assert isinstance(upload_token, str) and upload_token.startswith('gw_'), upload_key_res
        assert isinstance(read_token, str) and read_token.startswith('gw_'), read_key_res

        # Upload-scoped Bearer token succeeds without CSRF
        anon_bearer = h.Client(base)
        pf_ok, _ = req(
            anon_bearer,
            'POST',
            '/api/uploads/preflight',
            {'hashes': [{'sha256': sha_a, 'size': len(png_a)}]},
            expected=200,
            headers={'Authorization': f'Bearer {upload_token}'},
        )
        assert sha_a in pf_ok['matches'] and pf_ok['matches'][sha_a]['id'] == img_a['id'], pf_ok

        # Read-only Bearer token is denied (403)
        req(
            anon_bearer,
            'POST',
            '/api/uploads/preflight',
            {'hashes': [{'sha256': sha_a, 'size': len(png_a)}]},
            expected=403,
            headers={'Authorization': f'Bearer {read_token}'},
        )

        # Cookie session without CSRF is still denied (403)
        st_pf_csrf, _, _ = raw_request(admin, 'POST', '/api/uploads/preflight', include_csrf=False)
        assert st_pf_csrf == 403, st_pf_csrf

    print('PASS: tests/v41-ux-ops-sync.py')


if __name__ == '__main__':
    main()
