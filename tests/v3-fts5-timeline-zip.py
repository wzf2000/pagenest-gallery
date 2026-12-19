#!/usr/bin/env python3
"""Integration tests for Phase 2: SQLite FTS5 search, extended operators, rebuild CLI, timeline & ACL ZIP export."""
from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import urllib.parse
import zipfile

import integration as h


def make_png(color: tuple[int, int, int], width: int = 80, height: int = 60) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def make_jpeg_with_exif(color: tuple[int, int, int], make: str, model: str, date_original: str, width: int = 120, height: int = 80) -> bytes:
    r, g, b = color
    raw_jpg = subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagejpeg($im,null,90);imagedestroy($im);',
    ])
    assert raw_jpg[:2] == b'\xff\xd8'

    make_b = make.encode('ascii') + b'\x00'
    model_b = model.encode('ascii') + b'\x00'
    date_b = date_original.encode('ascii') + b'\x00'
    if len(make_b) <= 4:
        make_b = make_b.ljust(4, b'\x00')
    if len(model_b) <= 4:
        model_b = model_b.ljust(4, b'\x00')

    # TIFF Big-Endian ('MM') layout
    # 0..7: TIFF header -> IFD0 at 8
    # IFD0 has 3 entries (2 + 36 + 4 = 42 bytes -> offset 50)
    ifd0_end = 50
    make_off = ifd0_end
    model_off = make_off + len(make_b)
    if len(make_b) <= 4:
        make_off = ifd0_end
    exif_ifd_off = model_off + len(model_b)
    # Exif IFD has 1 entry (2 + 12 + 4 = 18 bytes)
    date_off = exif_ifd_off + 18

    ifd0 = bytearray()
    ifd0 += struct.pack('>H', 3)
    # 0x010F Make (ASCII = 2)
    ifd0 += struct.pack('>HHII', 0x010F, 2, len(make_b), make_off)
    # 0x0110 Model (ASCII = 2)
    ifd0 += struct.pack('>HHII', 0x0110, 2, len(model_b), model_off)
    # 0x8769 ExifIFDPointer (LONG = 4)
    ifd0 += struct.pack('>HHII', 0x8769, 4, 1, exif_ifd_off)
    ifd0 += struct.pack('>I', 0)

    exif_ifd = bytearray()
    exif_ifd += struct.pack('>H', 1)
    # 0x9003 DateTimeOriginal (ASCII = 2)
    exif_ifd += struct.pack('>HHII', 0x9003, 2, len(date_b), date_off)
    exif_ifd += struct.pack('>I', 0)

    tiff = b'MM\x00*' + struct.pack('>I', 8) + bytes(ifd0) + make_b + model_b + bytes(exif_ifd) + date_b
    payload = b'Exif\x00\x00' + tiff
    app1 = b'\xff\xe1' + struct.pack('>H', 2 + len(payload)) + payload
    return raw_jpg[:2] + app1 + raw_jpg[2:]


def req(client: h.Client, method: str, path: str, body=None, expected: int | tuple[int, ...] = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    valid = expected if isinstance(expected, tuple) else (expected,)
    assert status in valid, (method, path, status, data, f'expected {valid}')
    return data, resp_headers


def search_images(client: h.Client, q: str = '', **extra):
    params = {'type': 'images', 'q': q, **extra}
    return req(client, 'GET', '/api/search?' + urllib.parse.urlencode(params))[0]


def upload_bytes(client: h.Client, data: bytes, fields=None, filename='photo.png', content_type='image/png'):
    import secrets
    boundary = 'gallery-v3-test-' + secrets.token_hex(8)
    parts = []
    for k, v in (fields or {}).items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="{filename}"\r\nContent-Type: {content_type}\r\n\r\n'.encode()
        + data + b'\r\n'
    )
    parts.append(f'--{boundary}--\r\n'.encode())
    st, body, _ = client.mutate('POST', '/api/images', b''.join(parts), {'Content-Type': f'multipart/form-data; boundary={boundary}'})
    assert st == 201, (st, body)
    return body['items'][0]


def main() -> None:
    png_a = make_png((30, 120, 175), 96, 64)
    png_b = make_png((190, 80, 50), 140, 70)
    png_dup = make_png((55, 165, 110), 64, 64)
    jpg_cam = make_jpeg_with_exif((20, 95, 70), 'Fujifilm', 'X-T5 Studio', '2025:06:15 08:30:45')
    jpg_stripped = make_jpeg_with_exif((90, 90, 120), 'Sony', 'Alpha 7IV', '2024:01:10 19:00:00')

    # ------------------------------------------------------------------
    # Part 1: Full FTS5 + Extended Search + Rebuild CLI + Timeline + ZIP
    # ------------------------------------------------------------------
    with h.server() as (base, var_raw):
        var = Path(var_raw)
        alice = h.Client(base)
        bob = h.Client(base)
        guest = h.Client(base)
        h.register(alice, 'p2_alice')
        h.register(bob, 'p2_bob')
        guest.session()

        # Albums (public, private, password-locked)
        pub_alb = req(alice, 'POST', '/api/albums', {'title': '松林晨雾旅拍集', 'visibility': 'public'}, 201)[0]['album']
        priv_alb = req(alice, 'POST', '/api/albums', {'title': '私密胶片归档', 'visibility': 'private'}, 201)[0]['album']
        lock_alb = req(alice, 'POST', '/api/albums', {'title': '加密明信片集', 'visibility': 'public', 'password': 'lock-pass-2026'}, 201)[0]['album']

        # Upload images exercising EXIF DateTimeOriginal, exif_mode=remove, panorama, duplicate filenames, CJK/EN tokens
        img_cam = upload_bytes(
            alice, jpg_cam,
            {'title': 'Morning Pine Lighthouse', 'description': '海风吹过灯塔与松林', 'visibility': 'public', 'album_id': pub_alb['id'], 'exif_mode': 'preserve', 'is_panorama': '1'},
            filename='lighthouse_fujifilm.jpg', content_type='image/jpeg',
        )
        assert img_cam.get('captured_at') == '2025-06-15T08:30:45Z', img_cam
        assert img_cam.get('is_panorama') is True

        img_stripped = upload_bytes(
            alice, jpg_stripped,
            {'title': '无痕夜景', 'description': 'Cleared EXIF photo', 'visibility': 'public', 'exif_mode': 'remove'},
            filename='night_strip.jpg', content_type='image/jpeg',
        )
        assert img_stripped.get('captured_at') is None

        img_pub_dup1 = upload_bytes(
            alice, png_a,
            {'title': '海鸥与礁石', 'description': 'Seaside reef note', 'visibility': 'public', 'album_id': pub_alb['id'], 'tags[0]': '海岸风'},
            filename='same-name.png',
        )
        img_pub_dup2 = upload_bytes(
            alice, png_b,
            {'title': '日落百分比 100%', 'description': 'Second archive frame', 'visibility': 'public', 'album_id': pub_alb['id'], 'tags[0]': '胶片'},
            filename='same-name.png',
        )
        img_priv = upload_bytes(
            alice, png_dup,
            {'title': 'Alice Secret Lighthouse', 'visibility': 'private', 'album_id': priv_alb['id']},
            filename='secret-frame.png',
        )
        img_locked = upload_bytes(
            alice, png_dup,
            {'title': 'Locked Card Frame', 'visibility': 'public', 'album_id': lock_alb['id']},
            filename='locked-card.png',
        )
        img_bob_priv = upload_bytes(
            bob, png_b,
            {'title': 'Bob Hidden Lighthouse', 'visibility': 'private'},
            filename='bob-secret.png',
        )

        # Populate ai_caption & ocr_text via SearchIndex test + simulate video mime row on an extra owned upload
        img_ai = upload_bytes(
            alice, png_a,
            {'title': 'Plain Title Frame', 'description': '', 'visibility': 'public'},
            filename='ai_ocr_target.png',
        )
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            db.execute(
                'UPDATE images SET ai_caption = ?, ocr_text = ? WHERE id = ?',
                ('Misty cedar valley in autumn sunlight', 'BOARDWALK NO 42 咖啡馆', img_ai['id']),
            )
            db.commit()
        subprocess.run(['php', str(h.ROOT / 'bin/rebuild-search-index.php'), '--var=' + str(var)], check=True, stdout=subprocess.PIPE)

        # 1) FTS5 >= 3 char English, Chinese, ai_caption & ocr_text search
        res_en = search_images(guest, 'Lighthouse')
        assert {i['id'] for i in res_en['items']} == {img_cam['id']}, res_en
        res_cjk = search_images(guest, '海风吹')
        assert [i['id'] for i in res_cjk['items']] == [img_cam['id']], res_cjk
        res_ai = search_images(guest, 'cedar valley')
        assert [i['id'] for i in res_ai['items']] == [img_ai['id']], res_ai
        res_ocr = search_images(guest, '咖啡馆')
        assert [i['id'] for i in res_ocr['items']] == [img_ai['id']], res_ocr

        # Mine scope includes alice's private/locked images, excludes bob's private image
        res_mine = search_images(alice, 'Lighthouse', scope='mine')
        assert {i['id'] for i in res_mine['items']} == {img_cam['id'], img_priv['id']}, res_mine

        # 2) 1–2 char CJK/ASCII LIKE fallback + ESCAPE '\' wildcard safety
        res_1 = search_images(guest, '海')
        assert {img_cam['id'], img_pub_dup1['id']}.issubset({i['id'] for i in res_1['items']}), res_1
        res_2 = search_images(guest, '松林')
        assert img_cam['id'] in {i['id'] for i in res_2['items']}, res_2
        res_pct = search_images(guest, '100%')
        assert [i['id'] for i in res_pct['items']] == [img_pub_dup2['id']], res_pct

        # 3) Extended SearchQuery operators: camera, mime, panorama, album
        res_cam = search_images(guest, 'camera:Fujifilm')
        assert [i['id'] for i in res_cam['items']] == [img_cam['id']], res_cam
        # Exif-removed Sony camera must not match camera:Sony
        res_cam_removed = search_images(alice, 'camera:Sony', scope='mine')
        assert res_cam_removed['items'] == [], res_cam_removed

        res_jpeg = search_images(guest, 'mime:image/jpeg')
        assert {i['id'] for i in res_jpeg['items']} == {img_cam['id'], img_stripped['id']}, res_jpeg
        res_vid = search_images(guest, 'mime:video')
        assert res_vid['items'] == [], res_vid

        res_pano1 = search_images(guest, 'panorama:1')
        assert [i['id'] for i in res_pano1['items']] == [img_cam['id']], res_pano1
        res_pano0 = search_images(guest, 'panorama:0')
        assert img_cam['id'] not in {i['id'] for i in res_pano0['items']} and len(res_pano0['items']) >= 3

        res_alb_id = search_images(guest, f'album:{pub_alb["id"]}')
        assert {i['id'] for i in res_alb_id['items']} == {img_cam['id'], img_pub_dup1['id'], img_pub_dup2['id']}
        res_alb_title = search_images(guest, 'album:晨雾旅拍')
        assert {i['id'] for i in res_alb_title['items']} == {img_cam['id'], img_pub_dup1['id'], img_pub_dup2['id']}
        # Private album cannot leak to guest via album: operator
        res_alb_priv = search_images(guest, 'album:私密胶片')
        assert res_alb_priv['items'] == [], res_alb_priv

        # 4) FTS5 real-time lifecycle: edit title/tags, soft delete -> removed, restore -> reindexed, permanent delete -> removed
        req(alice, 'PATCH', f'/api/images/{img_pub_dup2["id"]}', {'title': '焕新银河档案', 'tags': ['天文台']})
        assert [i['id'] for i in search_images(guest, '银河档案')['items']] == [img_pub_dup2['id']]
        assert [i['id'] for i in search_images(guest, '天文台')['items']] == [img_pub_dup2['id']]
        assert search_images(guest, '日落百分比')['items'] == []

        # Soft delete img_cam
        del_res, _ = req(alice, 'DELETE', f'/api/images/{img_cam["id"]}')
        assert del_res['trashed'] is True
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            fts_count = db.execute('SELECT COUNT(*) FROM images_fts WHERE image_id = ?', (img_cam['id'],)).fetchone()[0]
        assert fts_count == 0, 'Soft-deleted image must be removed from images_fts immediately'
        assert img_cam['id'] not in {i['id'] for i in search_images(alice, 'Lighthouse', scope='mine')['items']}
        assert img_priv['id'] in {i['id'] for i in search_images(alice, 'Lighthouse', scope='mine')['items']}
        assert img_cam['id'] not in {i['id'] for i in search_images(guest, 'camera:Fujifilm')['items']}

        # Restore from trash -> immediately back in images_fts
        req(alice, 'POST', '/api/trash/restore', {'ids': [img_cam['id']]})
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            fts_count_after = db.execute('SELECT COUNT(*) FROM images_fts WHERE image_id = ?', (img_cam['id'],)).fetchone()[0]
        assert fts_count_after == 1, 'Restored image must be reindexed in images_fts'
        assert img_cam['id'] in {i['id'] for i in search_images(guest, 'Lighthouse')['items']}

        # Soft delete + permanently purge one disposable image -> stays out of images_fts
        img_disp = upload_bytes(alice, png_dup, {'title': 'Disposable Nebula Trace', 'visibility': 'public'}, filename='disp.png')
        req(alice, 'DELETE', f'/api/images/{img_disp["id"]}')
        req(alice, 'DELETE', f'/api/trash/{img_disp["id"]}')
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM images_fts WHERE image_id = ?', (img_disp['id'],)).fetchone()[0] == 0

        # 5) bin/rebuild-search-index.php --dry-run and execute + EXIF captured_at backfill
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            db.execute('DELETE FROM images_fts')
            db.execute('UPDATE images SET captured_at = NULL WHERE id = ?', (img_cam['id'],))
            # Put img_stripped back into trash briefly or verify exif_mode='remove' never gets captured_at backfilled
            db.execute('UPDATE images SET exif_json = ? WHERE id = ?', (json.dumps({'captured_at': '2022:11:02 04:05:06'}), img_stripped['id']))
            db.commit()

        dry = json.loads(subprocess.check_output(['php', str(h.ROOT / 'bin/rebuild-search-index.php'), '--var=' + str(var), '--dry-run'], text=True))
        assert dry['ok'] is True and dry['mode'] == 'dry-run' and dry['dry_run'] is True
        assert dry['backfillable_captured_at'] >= 1 and dry['captured_at_backfilled'] == 0
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM images_fts').fetchone()[0] == 0
            assert db.execute('SELECT captured_at FROM images WHERE id = ?', (img_cam['id'],)).fetchone()[0] is None

        rebuilt = json.loads(subprocess.check_output(['php', str(h.ROOT / 'bin/rebuild-search-index.php'), '--var=' + str(var)], text=True))
        assert rebuilt['ok'] is True and rebuilt['mode'] == 'execute' and rebuilt['dry_run'] is False
        assert rebuilt['captured_at_backfilled'] >= 1
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT captured_at FROM images WHERE id = ?', (img_cam['id'],)).fetchone()[0] == '2025-06-15T08:30:45Z'
            assert db.execute('SELECT captured_at FROM images WHERE id = ?', (img_stripped['id'],)).fetchone()[0] is None

        # 6) /api/timeline chronological sorting (COALESCE(captured_at, created_at) DESC), month stats & media filters
        req(guest, 'GET', '/api/timeline?scope=mine', expected=401)
        tl_pub, _ = req(guest, 'GET', '/api/timeline')
        tl_ids = [i['id'] for i in tl_pub['items']]
        # img_cam has captured_at 2025-06-15 whereas newer uploads are 2026+ -> img_cam must sort LAST!
        assert tl_ids[-1] == img_cam['id'], tl_ids
        assert img_priv['id'] not in tl_ids and img_locked['id'] not in tl_ids and img_bob_priv['id'] not in tl_ids
        assert any(m['month'] == '2025-06' and m['count'] == 1 for m in tl_pub['months']), tl_pub['months']

        tl_month, _ = req(guest, 'GET', '/api/timeline?month=2025-06')
        assert [i['id'] for i in tl_month['items']] == [img_cam['id']], tl_month

        tl_pano, _ = req(guest, 'GET', '/api/timeline?media=panorama')
        assert [i['id'] for i in tl_pano['items']] == [img_cam['id']], tl_pano

        # Soft-deleted item excluded from timeline
        req(alice, 'DELETE', f'/api/images/{img_pub_dup1["id"]}')
        tl_mine_after_del, _ = req(alice, 'GET', '/api/timeline?scope=mine')
        assert img_pub_dup1['id'] not in {i['id'] for i in tl_mine_after_del['items']}
        req(alice, 'POST', '/api/trash/restore', {'ids': [img_pub_dup1['id']]})

        # 7) POST /api/export/zip streaming archive + integrity + deduplication + strict ACLs
        # Export public album -> 3 images (img_cam, img_pub_dup1, img_pub_dup2), two share 'same-name.png'
        st_zip, zip_bytes, zip_hdrs = guest.mutate('POST', '/api/export/zip', {'album_id': pub_alb['id']})
        assert st_zip == 200, (st_zip, zip_bytes)
        assert zip_hdrs.get('Content-Type') == 'application/zip'
        assert 'attachment' in (zip_hdrs.get('Content-Disposition') or '')
        assert 'no-store' in (zip_hdrs.get('Cache-Control') or '')

        with zipfile.ZipFile(io.BytesIO(zip_bytes), 'r') as zf:
            assert zf.testzip() is None, 'ZIP CRC integrity check failed'
            names = sorted(zf.namelist())
            assert len(names) == 3 and len(set(names)) == 3, names
            assert 'same-name.png' in names and 'same-name-2.png' in names, names
            assert 'lighthouse_fujifilm.jpg' in names, names
            assert hashlib.sha256(zf.read('lighthouse_fujifilm.jpg')).hexdigest() == hashlib.sha256(jpg_cam).hexdigest()

        # CSRF check on export
        st_no_csrf, _, _ = guest.request('POST', '/api/export/zip', {'album_id': pub_alb['id']})
        assert st_no_csrf == 403, st_no_csrf

        # Private / cross-user / locked / deleted fail-closed ACL enforcement (404, 0 leak)
        req(guest, 'POST', '/api/export/zip', {'album_id': priv_alb['id']}, expected=404)
        req(guest, 'POST', '/api/export/zip', {'album_id': lock_alb['id']}, expected=404)
        req(alice, 'POST', '/api/export/zip', {'image_ids': [img_cam['id'], img_bob_priv['id']]}, expected=404)
        req(guest, 'POST', '/api/export/zip', {'image_ids': [img_cam['id'], img_priv['id']]}, expected=404)

        # Trashed image cannot be exported even by owner
        req(alice, 'DELETE', f'/api/images/{img_pub_dup1["id"]}')
        req(alice, 'POST', '/api/export/zip', {'image_ids': [img_pub_dup1['id']]}, expected=404)
        req(alice, 'POST', '/api/trash/restore', {'ids': [img_pub_dup1['id']]})

        # Unlock password album -> guest export succeeds
        req(guest, 'POST', f'/api/albums/{lock_alb["id"]}/unlock', {'password': 'lock-pass-2026'})
        st_lock_zip, lock_zip_bytes, _ = guest.mutate('POST', '/api/export/zip', {'album_id': lock_alb['id']})
        assert st_lock_zip == 200
        with zipfile.ZipFile(io.BytesIO(lock_zip_bytes), 'r') as zf:
            assert zf.testzip() is None and zf.namelist() == ['locked-card.png']

        # Batch image_ids export by owner including private image
        st_sel_zip, sel_zip_bytes, _ = alice.mutate('POST', '/api/export/zip', {'image_ids': [img_priv['id'], img_ai['id']]})
        assert st_sel_zip == 200
        with zipfile.ZipFile(io.BytesIO(sel_zip_bytes), 'r') as zf:
            assert zf.testzip() is None and sorted(zf.namelist()) == ['ai_ocr_target.png', 'secret-frame.png']

    # ------------------------------------------------------------------
    # Part 2: Configurable ZIP export file count & byte limits (422 / 413)
    # ------------------------------------------------------------------
    prev_files = os.environ.get('APP_ZIP_MAX_FILES')
    prev_bytes = os.environ.get('APP_ZIP_MAX_BYTES')
    os.environ['APP_ZIP_MAX_FILES'] = '2'
    os.environ['APP_ZIP_MAX_BYTES'] = '600'
    try:
        with h.server() as (base2, _):
            u = h.Client(base2)
            h.register(u, 'p2_limit_user')
            ids3 = [
                upload_bytes(u, make_png((10 + i * 20, 40, 80), 48, 48), {'title': f'L{i}', 'visibility': 'public'}, f'l{i}.png')['id']
                for i in range(3)
            ]
            # 3 files > APP_ZIP_MAX_FILES=2 -> 422
            req(u, 'POST', '/api/export/zip', {'image_ids': ids3}, expected=422)
            # 2 valid files exceeding APP_ZIP_MAX_BYTES=600 -> 413
            big1 = upload_bytes(u, make_jpeg_with_exif((80, 30, 120), 'Canon', 'EOS R5 Mark', '2026:01:02 03:04:05', 240, 180), {'title': 'Big1'}, 'big1.jpg', 'image/jpeg')
            req(u, 'POST', '/api/export/zip', {'image_ids': [big1['id']]}, expected=413)
    finally:
        if prev_files is None:
            os.environ.pop('APP_ZIP_MAX_FILES', None)
        else:
            os.environ['APP_ZIP_MAX_FILES'] = prev_files
        if prev_bytes is None:
            os.environ.pop('APP_ZIP_MAX_BYTES', None)
        else:
            os.environ['APP_ZIP_MAX_BYTES'] = prev_bytes

    # ------------------------------------------------------------------
    # Part 3: Feature flag gates (features.timeline=false, zip_export=false)
    # ------------------------------------------------------------------
    with h.server(features={'timeline': False, 'zip_export': False}) as (base3, _):
        c3 = h.Client(base3)
        c3.session()
        req(c3, 'GET', '/api/timeline', expected=403)
        req(c3, 'POST', '/api/export/zip', {'album_id': '0' * 20}, expected=403)

    print('V3 Phase 2 FTS5 + Timeline + ZIP tests passed!')


if __name__ == '__main__':
    main()
