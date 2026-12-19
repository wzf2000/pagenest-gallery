#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.6 — Wave F:
1. Pure PHP TIFF GPS IFD (0x8825) parsing (Little-Endian 'II' and Big-Endian 'MM')
2. Strict privacy defaults: store_location=false stores NULL gps_lat/gps_lng; exif_json NEVER contains GPS
3. Opt-in store_location=true stores accurate coordinates (< 0.001 deg error);
   public imageView, guest, other user, share links, /embed/*, and /oembed NEVER expose gps_lat/gps_lng
4. Owner-only GET /api/map/points clustering, year/camera/grid filtering, cross-user empty, guest 401
5. POST /api/images/:id/strip-exif & bulk strip_exif: strips binary APP1/GPS/IPTC/COM/trailing bytes,
   clears DB exif_json/gps_lat/gps_lng/captured_at, updates sha256, protects shared original_path siblings,
   logs AuditLog image.strip_exif without coordinates
6. GET /api/account/photo-stats: accurate camera, focal length, aperture, ISO, monthly, and format breakdowns.
"""
from __future__ import annotations

import datetime
import json
from pathlib import Path
import secrets
import sqlite3
import struct
import subprocess
import sys
import tempfile
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_base_jpeg() -> bytes:
    code = (
        '$im = imagecreatetruecolor(64, 48);'
        'imagefill($im, 0, 0, imagecolorallocate($im, 47, 111, 78));'
        'imagefilledrectangle($im, 12, 10, 52, 38, imagecolorallocate($im, 212, 198, 174));'
        'ob_start(); imagejpeg($im, null, 92); $raw = ob_get_clean(); imagedestroy($im);'
        'echo $raw;'
    )
    raw = subprocess.check_output(['php', '-r', code])
    assert raw.startswith(b'\xff\xd8') and raw.endswith(b'\xff\xd9')
    # Strip any GD-generated COM marker before SOS so tests control metadata strictly.
    sos = raw.find(b'\xff\xda')
    pos = raw.find(b'\xff\xfe')
    if pos != -1 and pos < sos:
        length = struct.unpack('>H', raw[pos + 2:pos + 4])[0]
        raw = raw[:pos] + raw[pos + 2 + length:]
    return raw


def seg(marker: int, payload: bytes) -> bytes:
    return b'\xff' + bytes([marker]) + struct.pack('>H', len(payload) + 2) + payload


def dms_rationals(deg_abs: float, pack_l) -> bytes:
    d = int(deg_abs)
    m_float = (deg_abs - d) * 60.0
    m = int(m_float)
    s_num = int(round((m_float - m) * 60.0 * 10000))
    return pack_l(d) + pack_l(1) + pack_l(m) + pack_l(1) + pack_l(s_num) + pack_l(10000)


def build_exif_jpeg(
    base_jpeg: bytes,
    lat: float,
    lng: float,
    *,
    little: bool = True,
    make: str = 'Fujifilm',
    model: str = 'X-T5',
    focal_mm: int = 35,
    f_num: tuple[int, int] = (20, 10),
    iso: int = 400,
    captured: str = '2026:12:01 10:20:30',
) -> bytes:
    endian = '<' if little else '>'
    pack_s = lambda v: struct.pack(endian + 'H', v)
    pack_l = lambda v: struct.pack(endian + 'I', v)

    # Header(8) + IFD0(6 entries => 78) + ExifIFD(4 entries => 54) + GpsIFD(4 entries => 54) = 194
    exif_ifd_off = 86
    gps_ifd_off = 140
    pool = bytearray()
    pool_base = 194

    def add_pool(data: bytes) -> int:
        off = pool_base + len(pool)
        pool.extend(data)
        return off

    def entry(tag: int, typ: int, count: int, raw_val: bytes) -> bytes:
        assert len(raw_val) <= 4
        return pack_s(tag) + pack_s(typ) + pack_l(count) + raw_val.ljust(4, b'\x00')

    make_b = make.encode('ascii') + b'\x00'
    model_b = model.encode('ascii') + b'\x00'
    artist_b = b'PRIVATE-ARTIST\x00'
    date_b = captured.encode('ascii') + b'\x00'

    make_val = make_b if len(make_b) <= 4 else pack_l(add_pool(make_b))
    model_val = model_b if len(model_b) <= 4 else pack_l(add_pool(model_b))
    artist_val = pack_l(add_pool(artist_b))
    date_val = pack_l(add_pool(date_b))
    f_off = add_pool(pack_l(f_num[0]) + pack_l(f_num[1]))
    focal_off = add_pool(pack_l(focal_mm) + pack_l(1))

    lat_ref = b'N\x00\x00\x00' if lat >= 0 else b'S\x00\x00\x00'
    lng_ref = b'E\x00\x00\x00' if lng >= 0 else b'W\x00\x00\x00'
    lat_off = add_pool(dms_rationals(abs(lat), pack_l))
    lng_off = add_pool(dms_rationals(abs(lng), pack_l))

    ifd0 = (
        pack_s(6)
        + entry(0x010F, 2, len(make_b), make_val)
        + entry(0x0110, 2, len(model_b), model_val)
        + entry(0x0112, 3, 1, pack_s(1))
        + entry(0x013B, 2, len(artist_b), artist_val)
        + entry(0x8769, 4, 1, pack_l(exif_ifd_off))
        + entry(0x8825, 4, 1, pack_l(gps_ifd_off))
        + pack_l(0)
    )
    exif_ifd = (
        pack_s(4)
        + entry(0x9003, 2, len(date_b), date_val)
        + entry(0x829D, 5, 1, pack_l(f_off))
        + entry(0x8827, 3, 1, pack_s(iso))
        + entry(0x920A, 5, 1, pack_l(focal_off))
        + pack_l(0)
    )
    gps_ifd = (
        pack_s(4)
        + entry(0x0001, 2, 2, lat_ref)
        + entry(0x0002, 5, 3, pack_l(lat_off))
        + entry(0x0003, 2, 2, lng_ref)
        + entry(0x0004, 5, 3, pack_l(lng_off))
        + pack_l(0)
    )
    tiff = (b'II' if little else b'MM') + pack_s(42) + pack_l(8) + ifd0 + exif_ifd + gps_ifd + bytes(pool)
    app1 = seg(0xE1, b'Exif\x00\x00' + tiff)
    app13 = seg(0xED, b'PRIVATE-IPTC')
    com = seg(0xFE, b'PRIVATE-COMMENT')
    return base_jpeg[:2] + app1 + app13 + com + base_jpeg[2:] + b'PRIVATE-AFTER-EOI'


def upload_jpeg(client: h.Client, jpeg_bytes: bytes, fields: dict[str, str], filename: str) -> tuple[int, dict]:
    boundary = 'gallery-v36-' + secrets.token_hex(10)
    parts = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="{filename}"\r\nContent-Type: image/jpeg\r\n\r\n'.encode()
        + jpeg_bytes + b'\r\n'
    )
    parts.append(f'--{boundary}--\r\n'.encode())
    body = b''.join(parts)
    req = urllib.request.Request(
        client.base + '/api/images',
        data=body,
        method='POST',
        headers={
            'Content-Type': f'multipart/form-data; boundary={boundary}',
            'X-CSRF-Token': client.csrf,
        },
    )
    try:
        with client.opener.open(req, timeout=20) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read().decode())


def req(client: h.Client, method: str, path: str, body=None, expected=200, headers=None):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path, headers=headers)
    else:
        st, data, hdrs = client.mutate(method, path, body, headers=headers)
    assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def db_fetch(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchall()


def assert_no_gps_leak(blob: str, label: str) -> None:
    for needle in ('gps_lat', 'gps_lng', '35.681', '139.767', '31.230', '121.473', '37.774', '-122.419', '122.419'):
        assert needle not in blob, f'GPS leak ({needle}) detected in {label}'


def main() -> None:
    base_jpeg = make_base_jpeg()
    now_utc = datetime.datetime.now(datetime.timezone.utc)
    recent_date = now_utc.strftime('%Y:%m:%d 10:20:30')
    prev_month_year = now_utc.year if now_utc.month > 1 else now_utc.year - 1
    prev_month = now_utc.month - 1 if now_utc.month > 1 else 12
    prev_date = f'{prev_month_year:04d}:{prev_month:02d}:15 08:00:00'

    tokyo_jpg = build_exif_jpeg(
        base_jpeg, 35.6812, 139.7671,
        little=True, make='Fujifilm', model='X-T5', focal_mm=35, f_num=(20, 10), iso=400, captured=recent_date,
    )
    shanghai_jpg = build_exif_jpeg(
        base_jpeg, 31.2304, 121.4737,
        little=False, make='Canon', model='EOS R5', focal_mm=85, f_num=(18, 10), iso=100, captured=prev_date,
    )
    sf_jpg = build_exif_jpeg(
        base_jpeg, 37.7749, -122.4194,
        little=True, make='Sony', model='A7IV', focal_mm=24, f_num=(40, 10), iso=1600, captured='2025:06:20 18:30:00',
    )

    with tempfile.TemporaryDirectory(prefix='gallery-v36-test-') as temp:
        var_path = Path(temp) / 'var'
        with h.server(var_dir=var_path, features={'photo_map': True, 'share_links': True, 'embed_widgets': True, 'oembed': True}) as (base, var_dir):
            alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
            alice_user = h.register(alice, 'v36_alice')
            h.register(bob, 'v36_bob')
            guest.session()

            # 1. Default store_location is strictly False; GPS is NOT persisted.
            prefs, _ = req(alice, 'GET', '/api/account/media-preferences')
            assert prefs['preferences']['store_location'] is False, prefs

            st, up0 = upload_jpeg(alice, tokyo_jpg, {'title': 'No GPS Default', 'visibility': 'public', 'deduplicate': 'false'}, 'default.jpg')
            assert st == 201, up0
            default_img = up0['items'][0]
            assert default_img.get('has_location') is False
            row0 = db_fetch(var_dir, 'SELECT gps_lat, gps_lng, exif_json FROM images WHERE id=?', (default_img['id'],))[0]
            assert row0['gps_lat'] is None and row0['gps_lng'] is None, dict(row0)
            assert_no_gps_leak(row0['exif_json'], 'default exif_json')

            # Preference validation guards
            req(guest, 'PATCH', '/api/account/media-preferences', {'store_location': True}, expected=401)
            req(alice, 'PATCH', '/api/account/media-preferences', {'store_location': True}, expected=403, headers={'X-CSRF-Token': 'bad'})
            req(alice, 'PATCH', '/api/account/media-preferences', {'store_location': 'true'}, expected=422)

            # 2. Opt in store_location=true and upload Tokyo (II), Shanghai (MM), SF (II West)
            saved_prefs, _ = req(alice, 'PATCH', '/api/account/media-preferences', {'store_location': True})
            assert saved_prefs['preferences']['store_location'] is True

            pub_album = req(alice, 'POST', '/api/albums', {'title': 'Wave F Travel', 'visibility': 'public'}, 201)[0]['album']

            st, up1 = upload_jpeg(alice, tokyo_jpg, {'title': 'Tokyo Tower', 'album_id': pub_album['id'], 'visibility': 'public', 'deduplicate': 'false'}, 'tokyo.jpg')
            assert st == 201, up1
            tokyo = up1['items'][0]

            st, up2 = upload_jpeg(alice, shanghai_jpg, {'title': 'Shanghai Bund', 'album_id': pub_album['id'], 'visibility': 'public', 'deduplicate': 'false'}, 'shanghai.jpg')
            assert st == 201, up2
            shanghai = up2['items'][0]

            st, up3 = upload_jpeg(alice, sf_jpg, {'title': 'Golden Gate', 'album_id': pub_album['id'], 'visibility': 'public', 'deduplicate': 'false'}, 'sf.jpg')
            assert st == 201, up3
            sf = up3['items'][0]

            # Verify accurate coordinates in DB and zero GPS in exif_json
            for img_id, exp_lat, exp_lng in [
                (tokyo['id'], 35.6812, 139.7671),
                (shanghai['id'], 31.2304, 121.4737),
                (sf['id'], 37.7749, -122.4194),
            ]:
                r = db_fetch(var_dir, 'SELECT gps_lat, gps_lng, exif_json FROM images WHERE id=?', (img_id,))[0]
                assert r['gps_lat'] is not None and r['gps_lng'] is not None, (img_id, dict(r))
                assert abs(r['gps_lat'] - exp_lat) < 0.001, (img_id, r['gps_lat'], exp_lat)
                assert abs(r['gps_lng'] - exp_lng) < 0.001, (img_id, r['gps_lng'], exp_lng)
                assert_no_gps_leak(r['exif_json'], f'exif_json:{img_id}')

            # 3. Strict privacy boundary across every non-map API/surface
            owner_view, _ = req(alice, 'GET', f"/api/images/{tokyo['id']}")
            assert owner_view['image']['has_location'] is True
            assert_no_gps_leak(json.dumps(owner_view), 'owner imageView')

            for label, viewer in [('bob', bob), ('guest', guest)]:
                other_view, _ = req(viewer, 'GET', f"/api/images/{tokyo['id']}")
                assert 'has_location' not in other_view['image'], (label, other_view['image'])
                assert_no_gps_leak(json.dumps(other_view), f'{label} imageView')

            share = req(alice, 'POST', '/api/shares', {'target_type': 'image', 'target_id': tokyo['id'], 'label': 'Tokyo Share'}, 201)[0]['share']
            share_data, _ = req(guest, 'GET', f"/api/s/{share['token']}")
            assert_no_gps_leak(json.dumps(share_data), 'share API')

            embed_share, _ = req(guest, 'GET', f"/embed/s/{share['token']}")
            assert_no_gps_leak(embed_share.decode('utf-8'), 'embed share')

            embed_album, _ = req(guest, 'GET', f"/embed/album/{pub_album['id']}")
            assert_no_gps_leak(embed_album.decode('utf-8'), 'embed album')

            oembed, _ = req(guest, 'GET', f"/oembed?url={base}/image/{tokyo['id']}&format=json")
            assert_no_gps_leak(json.dumps(oembed), 'oembed')

            # 4. GET /api/map/points owner-only clustering and filters
            req(guest, 'GET', '/api/map/points', expected=401)
            bob_map, _ = req(bob, 'GET', '/api/map/points')
            assert bob_map['total_geotagged'] == 0 and bob_map['clusters'] == [], bob_map

            alice_map, _ = req(alice, 'GET', '/api/map/points')
            assert alice_map['total_geotagged'] == 3 and alice_map['matched_count'] == 3, alice_map
            assert len(alice_map['clusters']) == 3, alice_map['clusters']

            sf_only, _ = req(alice, 'GET', '/api/map/points?year=2025')
            assert sf_only['total_geotagged'] == 3 and sf_only['matched_count'] == 1, sf_only
            assert abs(sf_only['clusters'][0]['lat'] - 37.7749) < 0.01

            canon_only, _ = req(alice, 'GET', '/api/map/points?camera=Canon')
            assert canon_only['matched_count'] == 1
            assert abs(canon_only['clusters'][0]['lat'] - 31.2304) < 0.01

            wide_grid, _ = req(alice, 'GET', '/api/map/points?grid=30')
            assert len(wide_grid['clusters']) == 2, wide_grid['clusters']
            assert wide_grid['clusters'][0]['count'] == 2

            # 5. GET /api/account/photo-stats accuracy
            req(guest, 'GET', '/api/account/photo-stats', expected=401)
            stats, _ = req(alice, 'GET', '/api/account/photo-stats')
            assert stats['totals']['images'] == 4, stats['totals']
            assert stats['totals']['videos'] == 0
            assert stats['totals']['with_exif'] == 4
            assert stats['totals']['with_location'] == 3
            assert len(stats['monthly']) == 12
            cam_map = {c['name']: c['count'] for c in stats['cameras']}
            assert cam_map == {'Fujifilm X-T5': 2, 'Canon EOS R5': 1, 'Sony A7IV': 1}, cam_map
            focal_map = {b['label']: b['count'] for b in stats['focal_lengths']}
            assert focal_map['24-35mm'] == 3 and focal_map['56-85mm'] == 1, focal_map
            ap_map = {b['label']: b['count'] for b in stats['apertures']}
            assert ap_map['≤f/1.8'] == 1 and ap_map['f/2–f/2.8'] == 2 and ap_map['f/3.2–f/5.6'] == 1, ap_map
            iso_map = {b['label']: b['count'] for b in stats['isos']}
            assert iso_map['≤200'] == 1 and iso_map['201–800'] == 2 and iso_map['801–3200'] == 1, iso_map
            assert stats['formats'][0]['label'] == 'JPEG' and stats['formats'][0]['count'] == 4

            # 6. POST /api/images/:id/strip-exif protects shared siblings, strips bytes, clears DB, writes AuditLog
            req(guest, 'POST', f"/api/images/{tokyo['id']}/strip-exif", {}, expected=401)
            req(alice, 'POST', f"/api/images/{tokyo['id']}/strip-exif", {}, expected=403, headers={'X-CSRF-Token': 'bad'})
            req(bob, 'POST', f"/api/images/{tokyo['id']}/strip-exif", {}, expected=404)

            before_tokyo = db_fetch(var_dir, 'SELECT * FROM images WHERE id=?', (tokyo['id'],))[0]
            old_orig_path = Path(var_dir) / 'media' / before_tokyo['original_path']
            assert old_orig_path.is_file()
            old_sha = before_tokyo['sha256']

            # Insert a sibling row sharing the EXACT same physical original_path
            sibling_id = secrets.token_hex(10)
            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                db.execute(
                    'INSERT INTO images (id,user_id,title,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at) '
                    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                    (
                        sibling_id, alice_user['id'], 'Shared Physical Sibling', 'sib.jpg',
                        before_tokyo['mime'], before_tokyo['extension'], before_tokyo['width'], before_tokyo['height'],
                        before_tokyo['size'], before_tokyo['sha256'], 'private',
                        before_tokyo['original_path'], before_tokyo['thumb_path'], before_tokyo['medium_path'],
                        before_tokyo['created_at'], before_tokyo['updated_at'],
                    ),
                )
                db.commit()

            stripped_res, _ = req(alice, 'POST', f"/api/images/{tokyo['id']}/strip-exif", {})
            assert stripped_res['ok'] is True
            assert stripped_res['image']['has_location'] is False
            assert stripped_res['image']['exif_mode'] == 'remove'
            assert stripped_res['image']['exif'] == {}

            after_tokyo = db_fetch(var_dir, 'SELECT original_path, sha256, source_sha256, exif_mode, exif_json, gps_lat, gps_lng, captured_at FROM images WHERE id=?', (tokyo['id'],))[0]
            assert after_tokyo['original_path'] != before_tokyo['original_path']
            assert after_tokyo['sha256'] != old_sha
            assert after_tokyo['source_sha256'] == after_tokyo['sha256']
            assert after_tokyo['exif_mode'] == 'remove'
            assert after_tokyo['exif_json'] == '{}'
            assert after_tokyo['gps_lat'] is None and after_tokyo['gps_lng'] is None
            assert after_tokyo['captured_at'] is None

            # Verify sibling row's physical original file was NOT deleted!
            assert old_orig_path.is_file(), 'Shared sibling original file must remain intact!'

            # Verify binary original has zero APP1/GPS/PRIVATE/COM/IPTC/trailing payload & still decodes
            raw_stripped, _ = req(alice, 'GET', f"/media/{tokyo['id']}/original")
            assert b'PRIVATE' not in raw_stripped and b'Fujifilm' not in raw_stripped and b'Exif' not in raw_stripped
            decode_check = subprocess.run(
                ['php', '-r', '$im=@imagecreatefromstring(file_get_contents("php://stdin")); if(!$im) exit(1); echo imagesx($im)."x".imagesy($im);'],
                input=raw_stripped, capture_output=True,
            )
            assert decode_check.returncode == 0 and decode_check.stdout == b'64x48', decode_check

            # Verify AuditLog recorded image.strip_exif without leaking coordinates
            audits = db_fetch(var_dir, "SELECT action, target_id, detail_json FROM audit_logs WHERE action='image.strip_exif' AND target_id=?", (tokyo['id'],))
            assert len(audits) == 1, audits
            assert_no_gps_leak(audits[0]['detail_json'], 'audit_logs image.strip_exif')
            audit_detail = json.loads(audits[0]['detail_json'])
            assert audit_detail['had_location'] is True

            # Verify /api/map/points updated immediately
            after_map, _ = req(alice, 'GET', '/api/map/points')
            assert after_map['total_geotagged'] == 2

            # 7. Bulk strip_exif on Shanghai image
            bulk_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'strip_exif', 'ids': [shanghai['id']]})
            assert bulk_res['ok'] is True and bulk_res['stripped'] == 1 and bulk_res['skipped'] == 0, bulk_res
            after_sh = db_fetch(var_dir, 'SELECT exif_mode, gps_lat, gps_lng, exif_json FROM images WHERE id=?', (shanghai['id'],))[0]
            assert after_sh['exif_mode'] == 'remove' and after_sh['gps_lat'] is None and after_sh['gps_lng'] is None and after_sh['exif_json'] == '{}'

            final_map, _ = req(alice, 'GET', '/api/map/points')
            assert final_map['total_geotagged'] == 1

    print(json.dumps({
        'ok': True,
        'gps_default_off': True,
        'gps_ii_and_mm_parsed': True,
        'strict_privacy_isolation': True,
        'map_clustering_and_filters': True,
        'strip_exif_single_and_bulk': True,
        'shared_sibling_protected': True,
        'photo_stats_verified': True,
    }))


if __name__ == '__main__':
    main()
