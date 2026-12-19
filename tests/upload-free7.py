#!/usr/bin/env python3
"""Owned duplicate reuse, media choices and durable expiry; synthetic data only."""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import tempfile
import threading
import urllib.parse

import integration as h

ROOT = Path(__file__).resolve().parents[1]
GROUPS = []


def req(client, method, path, data=None, expected=200):
    status, body, headers = client.mutate(method, path, data)
    assert status == expected, (method, path, status, body)
    return body, headers


def upload(client, data, fields=None, expected=201, filename='synthetic.png'):
    status, body, _ = client.upload(data, fields, filename=filename)
    assert status == expected, (status, body)
    return body['items'][0] if status == 201 else body


def sql(var, statement, values=(), one=False):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        rows = db.execute(statement, values)
        return rows.fetchone() if one else rows.fetchall()


def expire(var, execute=False, cleanup=0, env=None, expected=0):
    args = ['php', str(ROOT / 'bin/media-expiry.php'), '--limit', '100', '--cleanup-limit', str(cleanup)]
    args += ['--execute'] if execute else ['--dry-run']
    result = subprocess.run(args, env={**os.environ, **(env or {}), 'APP_VAR_DIR': str(var), 'APP_SITE_PRIVATE': '0'}, capture_output=True, text=True)
    assert result.returncode == expected, ('expiry status', result.returncode, result.stdout)
    return json.loads(result.stdout)


@contextlib.contextmanager
def environment(values):
    before = {key: os.environ.get(key) for key in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for key, value in before.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value


def tagged_jpeg():
    jpeg = subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(32,24);imagefill($i,0,0,imagecolorallocate($i,180,100,40));imagejpeg($i,null,95);imagedestroy($i);'])
    name = b'Synthetic Camera\0'
    tiff = b'II' + struct.pack('<HIH', 42, 8, 2)
    tiff += struct.pack('<HHI', 0x0112, 3, 1) + struct.pack('<H', 6) + b'\0\0'
    tiff += struct.pack('<HHII', 0x010F, 2, len(name), 8 + 2 + 24 + 4)
    tiff += b'\0\0\0\0' + name
    exif = b'Exif\0\0' + tiff
    xmp = b'http://ns.adobe.com/xap/1.0/\0<synthetic GPS="secret-location"/>'
    return jpeg[:2] + b'\xff\xe1' + struct.pack('>H', len(exif) + 2) + exif + b'\xff\xe1' + struct.pack('>H', len(xmp) + 2) + xmp + jpeg[2:]


def main():
    image = h.png()
    with tempfile.TemporaryDirectory(prefix='gallery-free-media7-') as temporary:
        var = Path(temporary) / 'var'
        with h.server(var_dir=var) as (base, _):
            alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
            alice_user = h.register(alice, 'free_media_alice')
            h.register(bob, 'free_media_bob')
            guest.session()
            private = upload(alice, image, {'visibility': 'private', 'title': 'Owned original', 'deduplicate': 'true'})
            reused = upload(alice, image, {'visibility': 'private', 'title': 'Owned original', 'deduplicate': 'true'})
            assert private['id'] == reused['id'] and reused['duplicate_reused'] is True
            assert sql(var, 'SELECT COUNT(*) FROM images WHERE user_id=?', (alice_user['id'],), True)[0] == 1
            assert len([p for p in (var / 'media').rglob('*') if p.is_file() and p.suffix in ('.png', '.webp')]) == 3
            upload(alice, image, {'visibility': 'public', 'deduplicate': 'true'}, expected=409)
            upload(alice, image, {'visibility': 'private', 'title': 'Must not overwrite', 'deduplicate': 'true'}, expected=409)
            original = sql(var, 'SELECT visibility,title FROM images WHERE id=?', (private['id'],), True)
            assert original == ('private', 'Owned original')
            another = upload(bob, image, {'visibility': 'private', 'deduplicate': 'true'})
            assert another['id'] != private['id']
            upload(guest, image, {'deduplicate': 'true'}, expected=422)
            first = upload(alice, image)
            second = upload(alice, image)
            assert first['id'] != second['id']
            upload(alice, image, {'deduplicate': 'invalid'}, expected=422)
            GROUPS.append('duplicate reuse is opt-in, owner-only, stable and never changes existing metadata or privacy')

            sensitive = upload(bob, image, {'sensitive': 'true', 'expires_in': '1h', 'is_panorama': 'true'})
            assert sensitive['sensitive'] is True and sensitive['sensitive_blurred'] is True and sensitive['is_panorama'] is True
            assert sensitive['expires_at'].endswith('Z')
            preferences, _ = req(alice, 'PATCH', '/api/account/media-preferences', {'sensitive_mode': 'hide', 'exif_preference': 'preserve'})
            assert preferences['preferences']['sensitive_mode'] == 'hide'
            listing, _ = req(alice, 'GET', '/api/images')
            assert sensitive['id'] not in {item['id'] for item in listing['items']}
            assert req(alice, 'GET', '/api/images/' + sensitive['id'])[0]['image']['id'] == sensitive['id']
            req(alice, 'PATCH', '/api/account/media-preferences', {'sensitive_mode': 'show'})
            assert req(alice, 'GET', '/api/images/' + sensitive['id'])[0]['image']['sensitive_blurred'] is False
            req(guest, 'GET', '/api/account/media-preferences', expected=401)
            req(alice, 'PATCH', '/api/account/media-preferences', {'sensitive_mode': 'unsafe'}, expected=422)
            upload(alice, image, {'expires_at': '2020-01-01T00:00:00Z'}, expected=422)
            upload(alice, image, {'expires_at': '2026-02-30T12:00:00Z'}, expected=422)
            upload(alice, image, {'expires_at': None, 'expires_in': 'none'}, expected=422)
            upload(alice, image, {'sensitive': 'anything'}, expected=422)
            GROUPS.append('sensitive preferences only filter discovery and preserve explicit URL ACL; expiry choices validate strictly')

            jpeg = tagged_jpeg()
            kept = upload(alice, jpeg, {'exif_mode': 'preserve'}, filename='synthetic.jpg')
            assert kept['width'] == 24 and kept['height'] == 32 and kept['exif']['make'] == 'Synthetic Camera'
            original_path = urllib.parse.urlsplit(kept['url']).path
            assert req(alice, 'GET', original_path)[0] == jpeg
            sql(var, "UPDATE images SET exif_json='{}' WHERE id=?", (kept['id'],))
            refreshed, _ = req(alice, 'POST', '/api/images/' + kept['id'] + '/capture-info', {})
            assert refreshed['image']['exif']['make'] == 'Synthetic Camera'
            req(bob, 'POST', '/api/images/' + kept['id'] + '/capture-info', {}, expected=404)
            req(alice, 'POST', '/api/images/' + kept['id'] + '/capture-info', {'url': 'http://127.0.0.1/'}, expected=422)
            removed = upload(alice, jpeg, {'exif_mode': 'remove'}, filename='synthetic.jpg')
            body, _ = req(alice, 'GET', urllib.parse.urlsplit(removed['url']).path)
            assert b'Synthetic Camera' not in body and b'secret-location' not in body and b'Exif\0\0' in body
            assert removed['width'] == 24 and removed['height'] == 32 and removed['exif'] == {}
            row = sql(var, 'SELECT sha256,source_sha256,size,exif_json FROM images WHERE id=?', (removed['id'],), True)
            assert row[0] == hashlib.sha256(body).hexdigest() and row[1] == hashlib.sha256(jpeg).hexdigest() and row[2] == len(body) and json.loads(row[3]) == {}
            upload(alice, jpeg, {'exif_mode': 'remove', 'deduplicate': 'true'}, expected=201, filename='synthetic.jpg')
            GROUPS.append('JPEG capture information is readable or explicitly stripped without changing orientation or stored hash integrity')

            album, _ = req(bob, 'POST', '/api/albums', {'title': 'Expiry parent', 'visibility': 'public'}, expected=201)
            req(bob, 'PATCH', '/api/images/' + sensitive['id'], {'album_id': album['album']['id']})
            sql(var, 'UPDATE albums SET cover_image_id=? WHERE id=?', (sensitive['id'], album['album']['id']))
            sql(var, 'INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES(?,?,?,?)', ('/old-synthetic-expiry.png', 'media', sensitive['id'], 'original'))
            sql(var, 'UPDATE images SET expires_at=? WHERE id=?', ('2020-01-01T00:00:00Z', sensitive['id']))
            req(bob, 'GET', '/api/images/' + sensitive['id'], expected=404)
            req(guest, 'GET', '/media/' + sensitive['id'] + '/original', expected=404)
            before = sql(var, 'SELECT COUNT(*) FROM images', one=True)[0]
            dry = expire(var)
            assert dry['expired'] == 1 and dry['deleted_images'] == 0 and not dry['business_writes_performed']
            assert sql(var, 'SELECT COUNT(*) FROM images', one=True)[0] == before
            actual = expire(var, execute=True)
            assert actual['deleted_images'] == 1 and actual['queued_objects'] == 3
            assert sql(var, 'SELECT COUNT(*) FROM storage_cleanup', one=True)[0] == 3
            assert sql(var, 'SELECT COUNT(*) FROM legacy_aliases WHERE target_id=?', (sensitive['id'],), True)[0] == 0
            assert sql(var, 'SELECT cover_image_id FROM albums WHERE id=?', (album['album']['id'],), True)[0] is None
            assert expire(var, execute=True, cleanup=300)['cleanup']['pending'] == 0
            assert sql(var, 'PRAGMA foreign_key_check') == []
            GROUPS.append('expiry is dry-run by default and atomically queues objects, removes records/aliases and clears album covers')

    spec = importlib.util.spec_from_file_location('expiry_fixture', ROOT / 'tests/storage-lifecycle.py')
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    fixture.OBJECTS.clear(); fixture.REQUESTS.clear(); fixture.FAIL_PUT = 0; fixture.FAIL_DELETE = 0
    server = fixture.ThreadingHTTPServer(('127.0.0.1', 0), fixture.Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
    profile = {'driver': 'oss', 'endpoint': f'http://127.0.0.1:{server.server_port}', 'region': 'cn-fixture-1', 'bucket': 'fixture-bucket', 'access_key_id': 'fixture-id', 'access_key_secret': 'fixture-secret', 'prefix': 'private-media', 'allow_http_loopback': True, 'path_style': True}
    env = {'APP_STORAGE_DRIVER': 'oss', 'APP_STORAGE_PROFILE': 'expiry-fixture', 'APP_STORAGE_PROFILES': json.dumps({'expiry-fixture': profile})}
    try:
        with tempfile.TemporaryDirectory(prefix='gallery-expiry-cloud7-') as temporary, environment(env):
            var = Path(temporary) / 'var'
            with h.server(var_dir=var) as (base, _):
                owner = h.Client(base); h.register(owner, 'expiry_fixture_owner')
                item = upload(owner, image, {'expires_in': '1h'})
                assert len(fixture.OBJECTS) == 3
                sql(var, 'UPDATE images SET expires_at=? WHERE id=?', ('2020-01-01T00:00:00Z', item['id']))
                fixture.FAIL_DELETE = 1
                failed = expire(var, True, 300, env=env, expected=1)
                assert not failed['ok'] and failed['deleted_images'] == 1 and failed['cleanup']['failed'] == 1 and failed['cleanup']['pending'] == 1
                assert len(fixture.OBJECTS) == 1 and sql(var, 'SELECT attempts FROM storage_cleanup', one=True)[0] == 1
                retried = expire(var, True, 300, env=env)
                assert retried['cleanup']['pending'] == 0 and retried['business_writes_performed'] is True and not fixture.OBJECTS
                req(owner, 'GET', '/media/' + item['id'] + '/original', expected=404)
                GROUPS.append('failed private object deletion stays in the pinned durable queue and a later expiry run retries it')
    finally:
        server.shutdown(); server.server_close(); worker.join(timeout=3)
    out = ROOT.parent / 'evidence/validation/phase7'
    out.mkdir(parents=True, exist_ok=True)
    (out / 'upload-free-report.json').write_text(json.dumps({'ok': True, 'group_count': len(GROUPS), 'groups': GROUPS, 'synthetic_data_only': True, 'production_data_accessed': False, 'real_cloud_tested': False, 'cleanup': 'Owned temporary PHP/HTTP services, databases, fixtures and media removed'}, indent=2) + '\n')
    print('PASS:', len(GROUPS), 'free media upload, metadata and expiry groups')


if __name__ == '__main__':
    main()
