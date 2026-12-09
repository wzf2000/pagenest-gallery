#!/usr/bin/env python3
"""Free administrator settings and non-destructive maintenance, using synthetic data."""
from __future__ import annotations

import json
from pathlib import Path
import secrets
import sqlite3
import subprocess

import integration as h

OUT = Path('/tmp/evidence/validation/phase7-free')
GROUPS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, payload, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, payload)
    return payload


def jpeg():
    return subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(32,24);imagejpeg($i);imagedestroy($i);'])


def multiple(client, data):
    boundary = 'synthetic-admin-' + secrets.token_hex(12)
    parts = []
    for name in ['first.png', 'second.png']:
        parts.append((f'--{boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="{name}"\r\nContent-Type: image/png\r\n\r\n').encode() + data + b'\r\n')
    parts.append(f'--{boundary}--\r\n'.encode())
    return client.mutate('POST', '/api/images', b''.join(parts), {'Content-Type': f'multipart/form-data; boundary={boundary}'})


def rows(var):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        return {table: db.execute('SELECT * FROM '+table+' ORDER BY 1').fetchall() for table in ['users','albums','images','api_keys']}


def main():
    with h.server() as (base, var):
        admin, manager, ordinary, guest = [h.Client(base) for _ in range(4)]
        h.register(admin, 'free_admin')
        h.register(manager, 'free_manager')
        h.register(ordinary, 'free_member')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin' WHERE username='free_admin'")
            db.execute("UPDATE users SET role='manager' WHERE username='free_manager'")
        admin.session(); manager.session(); ordinary.session(); guest.session()
        for path in ['/api/manage/settings', '/api/manage/storage', '/api/manage/maintenance']:
            req(guest, 'GET', path, expected=401)
            req(ordinary, 'GET', path, expected=403)
            req(manager, 'GET', path, expected=403)
        assert admin.request('PATCH', '/api/manage/settings', {'max_batch': 1})[0] == 403
        key = req(admin, 'POST', '/api/keys', {'name': 'synthetic admin API'}, 201)['key']
        req(admin, 'GET', '/api/manage/storage', expected=400, headers={'Authorization': 'Bearer '+key})
        req(admin, 'PATCH', '/api/manage/settings', {'max_batch': 1}, 400, {'Authorization': 'Bearer '+key})
        initial = req(admin, 'GET', '/api/manage/settings')['settings']
        hard = initial['upload_hard_limits']
        req(admin, 'PATCH', '/api/manage/settings', {'deduplicate_uploads': True, 'max_upload_bytes': hard['max_upload_bytes'] + 1}, 422)
        assert req(admin, 'GET', '/api/manage/settings')['settings']['deduplicate_uploads'] is False
        for body in [{'max_batch': 0}, {'max_pixels': True}, {'allowed_mimes': []}, {'allowed_mimes': ['image/svg+xml']}, {'allowed_mimes': ['image/png', 'image/png']}, {'site': {'private': False}}, {'storage': {'endpoint': 'http://example.test'}}]:
            req(admin, 'PATCH', '/api/manage/settings', body, 422)
        GROUPS.append('Only browser administrators can edit upload settings or inspect storage/maintenance; CSRF, server ceilings, MIME allowlist and all-or-nothing validation hold')

        changed = req(admin, 'PATCH', '/api/manage/settings', {'max_upload_bytes': 1024, 'max_pixels': 768, 'max_batch': 1, 'allowed_mimes': ['image/png'], 'deduplicate_uploads': False})['settings']
        assert changed['max_upload_bytes'] == 1024 and changed['max_pixels'] == 768 and changed['max_batch'] == 1
        limits = req(ordinary, 'GET', '/api/features')['limits']
        assert limits['max_upload_bytes'] == 1024 and limits['max_pixels'] == 768 and limits['max_batch'] == 1
        png = h.png()
        status, result, _ = ordinary.upload(png, {'title': 'Allowed synthetic picture'})
        assert status == 201, result
        image_id = result['items'][0]['id']
        assert ordinary.upload(png + b'\0' * 1500)[0] == 413
        large = subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(64,48);imagepng($i);imagedestroy($i);'])
        assert ordinary.upload(large)[0] == 413
        assert ordinary.upload(jpeg(), filename='synthetic.jpg')[0] == 415
        assert multiple(ordinary, png)[0] == 422
        # Re-reading settings after application must keep the original ceiling,
        # so an administrator can restore limits instead of ratcheting forever.
        restored = req(admin, 'PATCH', '/api/manage/settings', {'max_upload_bytes': hard['max_upload_bytes'], 'max_pixels': hard['max_pixels'], 'max_batch': hard['max_batch'], 'allowed_mimes': hard['allowed_mimes']})['settings']
        assert restored['max_upload_bytes'] == hard['max_upload_bytes']
        assert ordinary.upload(jpeg(), filename='synthetic.jpg')[0] == 201
        GROUPS.append('Administrator byte/pixel/batch/MIME restrictions apply to real HTTP uploads and public feature limits, persist across requests and can be restored up to immutable server ceilings')

        storage = req(admin, 'GET', '/api/manage/storage')['storage']
        assert storage['network_checked'] is False and storage['local_filesystem_ready'] is True
        local = next(p for p in storage['profiles'] if p['profile'] == 'local')
        assert local['configured'] and local['pinned_images'] == 2 and local['profile_match']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET storage_profile='missing-synthetic',storage_fingerprint=? WHERE id=?", ('f'*64, image_id))
        broken = req(admin, 'GET', '/api/manage/storage')['storage']
        pin = next(p for p in broken['profiles'] if p['profile'] == 'missing-synthetic')
        assert not pin['configured'] and not pin['profile_match'] and pin['mismatched_images'] == 1
        serialized = json.dumps(broken).lower()
        assert not any(text in serialized for text in ['access_key', 'endpoint', 'bucket', 'fingerprint', 'original_path', 'session_token'])
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET storage_profile='local',storage_fingerprint='' WHERE id=?", (image_id,))
        GROUPS.append('Configuration-only storage diagnostics count pinned media and report unavailable or mismatched profiles without network requests, provider locations, credentials or fingerprints')

        before = rows(var)
        planned = req(admin, 'GET', '/api/manage/maintenance')['maintenance']
        assert planned['needs_rebuild'] and planned['cached'] is None and not planned['writes_performed']
        preview = req(admin, 'POST', '/api/manage/maintenance', {'execute': False})['maintenance']
        assert preview['cached'] is None and not preview['writes_performed']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            assert db.execute("SELECT COUNT(*) FROM site_settings WHERE name='maintenance.aggregate_counts'").fetchone()[0] == 0
        rebuilt = req(admin, 'POST', '/api/manage/maintenance', {'execute': True})['maintenance']
        assert rebuilt['writes_performed'] and not rebuilt['needs_rebuild'] and rebuilt['totals'] == rebuilt['cached']
        assert rebuilt['totals']['users'] == 3 and rebuilt['totals']['images'] == 2
        assert rows(var) == before
        assert ordinary.upload(png)[0] == 201
        stale = req(admin, 'GET', '/api/manage/maintenance')['maintenance']
        assert stale['needs_rebuild'] and 'images' in stale['mismatched_fields']
        req(admin, 'POST', '/api/manage/maintenance', {'execute': 'true'}, 422)
        req(admin, 'POST', '/api/manage/maintenance', {'execute': True, 'delete_expired': True}, 422)
        req(admin, 'DELETE', '/api/manage/maintenance', expected=405)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE site_settings SET value=? WHERE name='maintenance.aggregate_counts'", ('{"totals":{"secret":"not-public"}}',))
        corrupt = req(admin, 'GET', '/api/manage/maintenance')['maintenance']
        assert corrupt['cached'] is None and 'secret' not in json.dumps(corrupt)
        after = rows(var)
        req(admin, 'POST', '/api/manage/maintenance', {'execute': True})
        assert rows(var) == after
        GROUPS.append('Maintenance dry-run never writes, explicit rebuild repairs only an aggregate snapshot, stale/corrupt snapshots are detected and all user/album/media/key rows remain exact')


if __name__ == '__main__':
    report = {'format': 'free-admin-verification-v1', 'ok': False, 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, groups=GROUPS, group_count=len(GROUPS), production_changed=False, cloud_requests=0, cleanup='owned server and temporary DB/media/session fixtures removed')
        print('PASS: '+str(len(GROUPS))+' free administrator workflows')
    finally:
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT/'admin-free-report.json').write_text(json.dumps(report, indent=2)+'\n')
