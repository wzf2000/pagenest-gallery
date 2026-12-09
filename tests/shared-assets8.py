#!/usr/bin/env python3
"""Managed branding and derivative-only watermark checks, using synthetic local assets."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import tempfile
import time

import integration as h

OUT = Path('/tmp/evidence/validation/phase8')
GROUPS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, payload, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, payload)
    return payload, returned


def picture(width=100, height=80, mark=False, jpeg=False):
    code = '$i=imagecreatetruecolor((int)$argv[1],(int)$argv[2]);'
    if mark:
        code += 'imagealphablending($i,false);imagesavealpha($i,true);imagefill($i,0,0,imagecolorallocatealpha($i,0,0,0,127));imagefilledrectangle($i,2,2,7,7,imagecolorallocatealpha($i,255,0,0,25));'
    else:
        code += 'imagefill($i,0,0,imagecolorallocate($i,32,86,127));'
    code += 'imagejpeg($i,null,90);' if jpeg else 'imagepng($i);'
    code += 'imagedestroy($i);'
    return subprocess.check_output(['php', '-r', code, str(width), str(height)])


def decoded(data):
    code = '$i=imagecreatefromstring(stream_get_contents(STDIN));if(!$i)exit(2);$c=hash_init("sha256");for($y=0;$y<imagesy($i);$y++)for($x=0;$x<imagesx($i);$x++)hash_update($c,pack("N",imagecolorat($i,$x,$y)));echo json_encode(["width"=>imagesx($i),"height"=>imagesy($i),"pixels"=>hash_final($c),"corner_alpha"=>(imagecolorat($i,0,0)>>24)&127]);imagedestroy($i);'
    return json.loads(subprocess.check_output(['php', '-r', code], input=data))


def asset(client, kind, data, expected=200, fields=None, filename='synthetic.png'):
    status, payload, returned = client.upload(data, {'kind': kind, **(fields or {})}, 'file', filename, '/api/manage/brand-assets')
    assert status == expected, (kind, status, payload)
    return payload, returned


def upload(client, data, title):
    status, value, _ = client.upload(data, {'title': title, 'visibility': 'private'})
    assert status == 201, value
    return value['items'][0]


def resource(client, url):
    if url.startswith(client.base + '/'):
        url = url[len(client.base):]
    status, data, headers = client.request('GET', url)
    assert status == 200, (url, status, data)
    return data, headers


def assert_directory(var, expected):
    root = Path(var) / 'brand-assets'
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        names = {json.loads(row[0])['file'] for row in db.execute("SELECT value FROM site_settings WHERE name LIKE 'brand.asset.%'")}
    present = {f.name for f in root.iterdir() if f.is_file()}
    assert len(names) == expected and present == names | {'brand.lock'}, present
    assert all(f.stat().st_mode & 0o077 == 0 for f in root.iterdir())


def lock_order(var, base):
    common = r"""
require $argv[1].'/src/bootstrap.php';
try {
 $app=new Gallery\App();
"""
    first = common + r"""
 $app->db->beginTransaction();$app->db->exec('UPDATE images SET title=title WHERE 0');
 file_put_contents($argv[2], 'ready');$deadline=microtime(true)+2;
 while(!is_file($argv[3])) { if(microtime(true)>$deadline)throw new RuntimeException('Missing peer');usleep(1000); }
 usleep(100000);$mark=(new Gallery\BrandAssets($app))->watermarkImage();
 if(!$mark instanceof GdImage)throw new RuntimeException('Missing mark');imagedestroy($mark);
 $app->db->commit();echo 'OK';
} catch(Throwable $error) { fwrite(STDERR,get_class($error));exit(1); }
finally { if(session_status()===PHP_SESSION_ACTIVE)session_destroy(); }
"""
    second = common + r"""
 $deadline=microtime(true)+2;
 while(!is_file($argv[2])) { if(microtime(true)>$deadline)throw new RuntimeException('Missing writer');usleep(1000); }
 file_put_contents($argv[3], 'ready');(new Gallery\BrandAssets($app))->remove('watermark');echo 'OK';
} catch(Throwable $error) { fwrite(STDERR,get_class($error));exit(1); }
finally { if(session_status()===PHP_SESSION_ACTIVE)session_destroy(); }
"""
    environment = {key: value for key, value in os.environ.items() if not key.startswith('APP_')}
    environment.update(APP_VAR_DIR=var, APP_BASE_URL=base, APP_SITE_PRIVATE='0', APP_FEATURES='{}')
    with tempfile.TemporaryDirectory(prefix='gallery-brand-lock-') as temporary:
        ready_a = str(Path(temporary) / 'writer-ready')
        ready_b = str(Path(temporary) / 'replacement-ready')
        started = time.monotonic()
        workers = [subprocess.Popen(['php', '-r', code, str(h.ROOT), ready_a, ready_b], env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE) for code in (first, second)]
        try:
            replies = [worker.communicate(timeout=3) for worker in workers]
            assert all(worker.returncode == 0 for worker in workers), [(worker.returncode, reply) for worker, reply in zip(workers, replies)]
            assert all(reply[0] == b'OK' for reply in replies), replies
            assert time.monotonic() - started < 2, 'Concurrent brand removal waited on a reversed lock order'
        finally:
            for worker in workers:
                if worker.poll() is None:
                    worker.kill(); worker.wait(timeout=3)


def workflows():
    with h.server() as (base, var):
        admin, manager, member, guest = [h.Client(base) for _ in range(4)]
        for client, name in [(admin, 'brand_admin'), (manager, 'brand_manager'), (member, 'brand_member')]:
            h.register(client, name)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin' WHERE username='brand_admin'")
            db.execute("UPDATE users SET role='manager' WHERE username='brand_manager'")
        admin.session(); manager.session(); member.session(); guest.session()
        for client, status in [(guest, 401), (manager, 403), (member, 403)]:
            req(client, 'GET', '/api/manage/brand-assets', expected=status)
        key = req(admin, 'POST', '/api/keys', {'name': 'Synthetic brand verification'}, expected=201)[0]['key']
        req(guest, 'GET', '/api/manage/brand-assets', expected=400, headers={'Authorization': 'Bearer ' + key})
        assert admin.request('PATCH', '/api/manage/watermark', {'enabled': True})[0] == 403
        req(admin, 'PATCH', '/api/manage/watermark', {'enabled': True}, 422)
        req(admin, 'PATCH', '/api/manage/watermark', {'path': '/etc/passwd'}, 422)
        initial, _ = req(admin, 'GET', '/api/manage/brand-assets')
        assert initial['assets'] == {'watermark': None, 'logo': None, 'favicon': None}
        GROUPS.append('Brand management requires the administrator browser session and CSRF; manager, ordinary, anonymous and bearer access are denied, and server paths are never accepted')

        mark = picture(10, 10, mark=True)
        state, _ = asset(admin, 'watermark', mark)
        assert state['assets']['watermark']['mime'] == 'image/png'
        data, headers = resource(admin, state['assets']['watermark']['url'])
        assert decoded(data)['corner_alpha'] == 127
        assert headers.get('Cache-Control') == 'private, no-store'
        assert guest.request('GET', state['assets']['watermark']['url'])[0] == 401
        assert manager.request('GET', state['assets']['watermark']['url'])[0] == 403
        asset(admin, 'watermark', b'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>', 415, filename='probe.svg')
        asset(admin, 'logo', mark, 422, {'path': '/etc/passwd'})
        asset(admin, 'logo', mark + b'\0' * (2 * 1024 * 1024), 413)
        asset(admin, 'logo', picture(2100, 2000), 413)
        req(admin, 'PATCH', '/api/manage/watermark', {'opacity': 101}, 422)
        req(admin, 'PATCH', '/api/manage/watermark', {'position': '<script>'}, 422)
        req(admin, 'PATCH', '/api/manage/watermark', {'opacity': '40'}, 422)
        assert_directory(var, 1)
        lock_order(var, base)
        asset(admin, 'watermark', mark)
        assert_directory(var, 1)
        GROUPS.append('PNG transparency survives managed re-encoding, watermark previews stay administrator-private, and SVG, arbitrary paths, oversized files/pixel counts and invalid settings fail without orphaning files; concurrent upload-writer/brand-removal lock order completes under two seconds')

        jpeg = picture(600, 180, jpeg=True)
        tiff = b'II' + struct.pack('<HIH', 42, 8, 1) + struct.pack('<HHI', 274, 3, 1) + struct.pack('<H', 6) + b'\0\0' + struct.pack('<I', 0)
        exif = b'Exif\0\0' + tiff
        oriented = jpeg[:2] + b'\xff\xe1' + struct.pack('>H', len(exif) + 2) + exif + jpeg[2:]
        state, _ = asset(admin, 'logo', oriented, filename='logo.jpg')
        logo_url = state['assets']['logo']['url']
        logo, returned = resource(guest, logo_url)
        assert decoded(logo)['width'] == 180 and decoded(logo)['height'] == 600 and returned.get_content_type() == 'image/png'
        assert b'Exif\0\0' not in logo
        assert guest.request('HEAD', logo_url)[0:2] == (200, b'')
        status, empty, _ = guest.request('GET', logo_url, headers={'If-None-Match': returned['ETag']})
        assert status == 304 and empty == b''
        state, _ = asset(admin, 'favicon', picture(180, 100))
        icon, _ = resource(guest, state['assets']['favicon']['url'])
        assert decoded(icon)['width'] == decoded(icon)['height'] == 64
        public_site = req(guest, 'GET', '/api/site')[0]['site']
        assert public_site['logo_url'] == logo_url and public_site['favicon_url'] == state['assets']['favicon']['url']
        serialized = json.dumps(state)
        assert 'secret.key' not in serialized
        assert '/tmp/' not in serialized and 'brand.asset.' not in serialized and '"file"' not in serialized
        assert_directory(var, 3)
        GROUPS.append('Public logo/favicon URLs carry only content versions, HEAD and ETag work, JPEG logos normalize orientation and strip metadata into PNG, icons crop to 64 square and public site configuration exposes no private paths')

        source = picture()
        baseline = upload(member, source, 'Watermark disabled baseline')
        plain = {kind: decoded(resource(member, baseline[kind + '_url'])[0])['pixels'] for kind in ['thumb', 'medium']}
        changed, _ = req(admin, 'PATCH', '/api/manage/watermark', {'enabled': True, 'opacity': 80, 'position': 'center'})
        assert changed['watermark'] == {'enabled': True, 'available': True, 'opacity': 80, 'position': 'center'}
        stamped = upload(member, source, 'Watermark enabled probe')
        original, _ = resource(member, stamped['url'])
        assert hashlib.sha256(original).digest() == hashlib.sha256(source).digest()
        for kind in ['thumb', 'medium']:
            assert decoded(resource(member, stamped[kind + '_url'])[0])['pixels'] != plain[kind]
        assert guest.request('GET', stamped['url'][len(base):])[0] == 404
        req(admin, 'PATCH', '/api/manage/watermark', {'opacity': 0, 'position': 'top-left'})
        transparent = upload(member, source, 'Zero opacity probe')
        for kind in ['thumb', 'medium']:
            assert decoded(resource(member, transparent[kind + '_url'])[0])['pixels'] == plain[kind]
        # Replacing an uploaded asset and deleting it must not retain old files.
        asset(admin, 'watermark', picture(10, 10))
        assert_directory(var, 3)
        removed, _ = req(admin, 'DELETE', '/api/manage/brand-assets', {'kind': 'watermark'})
        assert removed['assets']['watermark'] is None and removed['watermark']['enabled'] is False
        assert_directory(var, 2)
        old_site = req(guest, 'GET', '/api/site')[0]['site']
        req(admin, 'DELETE', '/api/manage/brand-assets', {'kind': 'logo'})
        current_site = req(guest, 'GET', '/api/site')[0]['site']
        assert old_site['logo_url'] and current_site['logo_url'] is None and current_site['favicon_url']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM users').fetchone()[0] == 3
            assert db.execute('SELECT COUNT(*) FROM images').fetchone()[0] == 3
        assert_directory(var, 1)
        GROUPS.append('Watermark opacity/position affect only new derivatives, original byte hashes and private ACL remain unchanged, zero opacity matches baseline, and replacement/removal clears old assets and disables watermark')

    with h.server(features={'watermarks': False}) as (base, var):
        admin = h.Client(base); h.register(admin, 'brand_disabled')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin'")
        admin.session()
        asset(admin, 'watermark', picture(10, 10), 403)
        req(admin, 'PATCH', '/api/manage/watermark', {'enabled': True}, 403)
        logo, _ = asset(admin, 'logo', picture())
        assert logo['assets']['logo'] is not None
        GROUPS.append('Disabling the watermark module blocks its uploads and policy changes without disabling the administrator brand logo workflow')


def main():
    inherited = {key: value for key, value in os.environ.items() if key.startswith('APP_')}
    for key in inherited:
        os.environ.pop(key)
    try:
        workflows()
    finally:
        os.environ.update(inherited)


if __name__ == '__main__':
    report = {'format': 'shared-brand-assets-v1', 'ok': False, 'synthetic_data_only': True,
              'production_changed': False, 'real_cloud_requests': 0}
    try:
        main()
        report.update(ok=True, groups=GROUPS, group_count=len(GROUPS), cleanup='Owned temporary servers, databases and synthetic media removed')
        print('PASS: ' + str(len(GROUPS)) + ' shared brand asset workflows')
    finally:
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / 'shared-assets-report.json').write_text(json.dumps(report, indent=2) + '\n')
