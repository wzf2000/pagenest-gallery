#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.7 — Wave G:
1. Public HTML discovery `<link rel="alternate" type="application/atom+xml" href="/feed.xml">`
   present when public + rss_feeds=true; absent in private-site mode and when rss_feeds=false.
2. Valid Atom 1.0 XML output on GET /feed.xml and GET /user/:username/feed.xml
   (parsed with stdlib xml.etree.ElementTree), proper headers, weak ETag, 304 Not Modified, HEAD 200, POST 405.
3. XML 1.0 escaping & control-character stripping for special chars (& < > " ' and ASCII controls).
4. Strict privacy exclusion: private, unlisted, sensitive=1, soft-deleted, pending moderation,
   private/unlisted/password-locked album items (and children of locked albums) never appear,
   even when requested with the authenticated owner's session. Zero GPS coordinate leaks.
5. Profile visibility gates: profile_private=1, content_blocked=1, and status='disabled' return 404
   on /user/:username/feed.xml (and feed_url=null on /api/users/:username).
6. Cap at latest 50 items, APP_SITE_PRIVATE=1 -> 404, rss_feeds=false -> 403.
"""
from __future__ import annotations

from pathlib import Path
import re
import secrets
import sqlite3
import struct
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h

ATOM_NS = '{http://www.w3.org/2005/Atom}'


def make_gps_jpeg(lat: float = 35.6812, lng: float = 139.7671) -> bytes:
    code = (
        '$im = imagecreatetruecolor(48, 36);'
        'imagefill($im, 0, 0, imagecolorallocate($im, 47, 111, 78));'
        'ob_start(); imagejpeg($im, null, 92); $raw = ob_get_clean(); imagedestroy($im);'
        'echo $raw;'
    )
    base = subprocess.check_output(['php', '-r', code])
    sos = base.find(b'\xff\xda')
    pos = base.find(b'\xff\xfe')
    if pos != -1 and pos < sos:
        length = struct.unpack('>H', base[pos + 2:pos + 4])[0]
        base = base[:pos] + base[pos + 2 + length:]

    pack_s = lambda v: struct.pack('<H', v)
    pack_l = lambda v: struct.pack('<I', v)
    pool = bytearray()
    pool_base = 8 + (2 + 2 * 12 + 4) + (2 + 4 * 12 + 4)

    def add_pool(data: bytes) -> int:
        off = pool_base + len(pool)
        pool.extend(data)
        return off

    def dms(deg_abs: float) -> bytes:
        d = int(deg_abs)
        mf = (deg_abs - d) * 60.0
        m = int(mf)
        s = int(round((mf - m) * 60.0 * 10000))
        return pack_l(d) + pack_l(1) + pack_l(m) + pack_l(1) + pack_l(s) + pack_l(10000)

    def entry(tag: int, typ: int, cnt: int, val: bytes) -> bytes:
        return pack_s(tag) + pack_s(typ) + pack_l(cnt) + val.ljust(4, b'\x00')

    gps_off = 8 + 2 + 2 * 12 + 4
    lat_off = add_pool(dms(abs(lat)))
    lng_off = add_pool(dms(abs(lng)))
    ifd0 = pack_s(2) + entry(0x0112, 3, 1, pack_s(1)) + entry(0x8825, 4, 1, pack_l(gps_off)) + pack_l(0)
    gps_ifd = (
        pack_s(4)
        + entry(0x0001, 2, 2, b'N\x00\x00\x00' if lat >= 0 else b'S\x00\x00\x00')
        + entry(0x0002, 5, 3, pack_l(lat_off))
        + entry(0x0003, 2, 2, b'E\x00\x00\x00' if lng >= 0 else b'W\x00\x00\x00')
        + entry(0x0004, 5, 3, pack_l(lng_off))
        + pack_l(0)
    )
    tiff = b'II' + pack_s(42) + pack_l(8) + ifd0 + gps_ifd + bytes(pool)
    payload = b'Exif\x00\x00' + tiff
    app1 = b'\xff\xe1' + struct.pack('>H', len(payload) + 2) + payload
    return base[:2] + app1 + base[2:]


def upload_jpeg(client: h.Client, data: bytes, fields: dict[str, str], filename: str = 'gps.jpg') -> dict:
    boundary = 'gallery-v37-' + secrets.token_hex(10)
    parts = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="files[]"; filename="{filename}"\r\nContent-Type: image/jpeg\r\n\r\n'.encode()
        + data + b'\r\n'
    )
    parts.append(f'--{boundary}--\r\n'.encode())
    req = urllib.request.Request(
        client.base + '/api/images',
        data=b''.join(parts),
        method='POST',
        headers={'Content-Type': f'multipart/form-data; boundary={boundary}', 'X-CSRF-Token': client.csrf},
    )
    with client.opener.open(req, timeout=20) as resp:
        assert resp.status == 201
        return resp.read()


def db_exec(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute(sql, params)
        db.commit()


def db_one(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchone()


def has_atom_link(html_text: str) -> bool:
    for tag in re.findall(r'<link\b[^>]*>', html_text, flags=re.IGNORECASE):
        if (
            re.search(r'\brel\s*=\s*["\']alternate["\']', tag, flags=re.IGNORECASE)
            and re.search(r'\btype\s*=\s*["\']application/atom\+xml["\']', tag, flags=re.IGNORECASE)
            and re.search(r'\bhref\s*=\s*["\']/feed\.xml["\']', tag, flags=re.IGNORECASE)
        ):
            return True
    return False


def parse_atom(xml_bytes: bytes) -> tuple[ET.Element, list[ET.Element]]:
    text = xml_bytes.decode('utf-8')
    root = ET.fromstring(text)
    assert root.tag == f'{ATOM_NS}feed', f'Unexpected root tag: {root.tag}'
    entries = root.findall(f'{ATOM_NS}entry')
    return root, entries


def entry_ids(entries: list[ET.Element]) -> set[str]:
    result = set()
    for entry in entries:
        node = entry.find(f'{ATOM_NS}id')
        assert node is not None and node.text
        result.add(node.text.rsplit('/', 1)[-1])
    return result


def main() -> None:
    sample_png = h.png()
    gps_jpg = make_gps_jpeg(35.6812, 139.7671)

    # 1. Public site tests with rss_feeds=True
    with tempfile.TemporaryDirectory(prefix='gallery-v37-test-') as temp:
        with h.server(var_dir=Path(temp) / 'var', features={'rss_feeds': True, 'photo_map': True, 'albums': True}) as (base, var_dir):
            alice, bob, carol, dave, guest = h.Client(base), h.Client(base), h.Client(base), h.Client(base), h.Client(base)
            h.register(alice, 'v37_alice')
            h.register(bob, 'v37_bob')
            h.register(carol, 'v37_carol')
            h.register(dave, 'v37_dave')
            guest.session()

            # Discovery link in public HTML shell
            st, html_bytes, _ = guest.request('GET', '/explore/recent')
            assert st == 200
            assert has_atom_link(html_bytes.decode('utf-8')), 'Expected Atom discovery link on public site'

            # Opt-in GPS for alice so we confirm zero GPS leakage in feeds
            st, _, _ = alice.mutate('PATCH', '/api/account/media-preferences', {'store_location': True})
            assert st == 200

            # Upload public image with XML special characters + control chars injected post-insert
            special_title = 'Forest & Light <2026> "Morning" \'Shot\''
            special_desc = 'Summary & <script>alert(1)</script> "quoted" text'
            pub_img, _ = h.successful_upload(alice, sample_png, {
                'title': special_title,
                'description': special_desc,
                'visibility': 'public',
                'deduplicate': 'false',
            })
            db_exec(
                var_dir,
                'UPDATE images SET title = ?, description = ? WHERE id = ?',
                (special_title + '\x07\x0b\x00', special_desc + '\x08\x1f', pub_img['id']),
            )

            # Upload GPS-bearing public image
            import json as _json
            gps_res = _json.loads(upload_jpeg(alice, gps_jpg, {
                'title': 'Tokyo GPS Feed Check',
                'visibility': 'public',
                'exif_mode': 'preserve',
                'deduplicate': 'false',
            }).decode('utf-8'))
            gps_img = gps_res['items'][0]
            assert gps_img.get('has_location') is True

            # Upload items that MUST NEVER appear in any feed
            priv_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_PRIVATE', 'visibility': 'private', 'deduplicate': 'false'})
            unlisted_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_UNLISTED', 'visibility': 'unlisted', 'deduplicate': 'false'})
            sensitive_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_SENSITIVE', 'visibility': 'public', 'sensitive': '1', 'deduplicate': 'false'})
            trashed_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_TRASHED', 'visibility': 'public', 'deduplicate': 'false'})
            st, _, _ = alice.mutate('DELETE', f"/api/images/{trashed_img['id']}", {})
            assert st == 200
            pending_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_PENDING', 'visibility': 'public', 'deduplicate': 'false'})
            db_exec(var_dir, "UPDATE images SET moderation_status = 'pending' WHERE id = ?", (pending_img['id'],))

            st, res, _ = alice.mutate('POST', '/api/albums', {'title': 'Locked Album', 'visibility': 'public', 'password': 'Feed-lock-password-1!'})
            assert st == 201
            locked_album_id = res['album']['id']
            st, res, _ = alice.mutate('POST', '/api/albums', {'title': 'Child Of Locked', 'visibility': 'public', 'parent_id': locked_album_id})
            assert st == 201
            child_locked_id = res['album']['id']
            st, res, _ = alice.mutate('POST', '/api/albums', {'title': 'Private Album', 'visibility': 'private'})
            assert st == 201
            priv_album_id = res['album']['id']
            st, res, _ = alice.mutate('POST', '/api/albums', {'title': 'Unlisted Album', 'visibility': 'unlisted'})
            assert st == 201
            unlisted_album_id = res['album']['id']

            locked_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_LOCKED_ALBUM', 'album_id': locked_album_id, 'visibility': 'public', 'deduplicate': 'false'})
            child_locked_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_CHILD_LOCKED', 'album_id': child_locked_id, 'visibility': 'public', 'deduplicate': 'false'})
            priv_album_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_PRIV_ALBUM', 'album_id': priv_album_id, 'visibility': 'public', 'deduplicate': 'false'})
            unlisted_album_img, _ = h.successful_upload(alice, sample_png, {'title': 'SECRET_UNLISTED_ALBUM', 'album_id': unlisted_album_id, 'visibility': 'public', 'deduplicate': 'false'})

            # Other users: profile_private, content_blocked, disabled
            bob_img, _ = h.successful_upload(bob, sample_png, {'title': 'Bob Public Image', 'visibility': 'public', 'deduplicate': 'false'})
            st, _, _ = bob.mutate('PATCH', '/api/account/media-preferences', {'profile_private': True})
            assert st == 200
            carol_img, _ = h.successful_upload(carol, sample_png, {'title': 'SECRET_BLOCKED_USER', 'visibility': 'public', 'deduplicate': 'false'})
            db_exec(var_dir, "UPDATE users SET content_blocked = 1 WHERE username = 'v37_carol'")
            dave_img, _ = h.successful_upload(dave, sample_png, {'title': 'SECRET_DISABLED_USER', 'visibility': 'public', 'deduplicate': 'false'})
            db_exec(var_dir, "UPDATE users SET status = 'disabled' WHERE username = 'v37_dave'")

            excluded_ids = {
                priv_img['id'], unlisted_img['id'], sensitive_img['id'], trashed_img['id'],
                pending_img['id'], locked_img['id'], child_locked_img['id'],
                priv_album_img['id'], unlisted_album_img['id'],
                carol_img['id'], dave_img['id'],
            }

            # Verify both anonymous guest and authenticated owner receive identical strict public feed
            for label, client in (('guest', guest), ('owner', alice)):
                for feed_path in ('/feed.xml', '/user/v37_alice/feed.xml'):
                    st, xml_bytes, hdrs = client.request('GET', feed_path)
                    assert st == 200, f'{label} {feed_path} expected 200, got {st}'
                    ctype = hdrs.get('Content-Type', '')
                    assert 'application/atom+xml' in ctype.lower() and 'utf-8' in ctype.lower(), ctype
                    assert hdrs.get('Cache-Control') == 'public, max-age=60', hdrs.get('Cache-Control')
                    etag = hdrs.get('ETag', '')
                    assert etag.startswith('W/"') and etag.endswith('"'), etag

                    raw_xml = xml_bytes.decode('utf-8')
                    for needle in ('35.681', '139.767', 'gps_lat', 'gps_lng', '<script>', 'SECRET_'):
                        assert needle not in raw_xml, f'Forbidden content ({needle}) leaked in {label} {feed_path}'
                    assert '\x07' not in raw_xml and '\x0b' not in raw_xml and '\x00' not in raw_xml

                    _, entries = parse_atom(xml_bytes)
                    ids = entry_ids(entries)
                    assert pub_img['id'] in ids and gps_img['id'] in ids, (feed_path, ids)
                    assert not (ids & excluded_ids), f'Excluded items leaked in {label} {feed_path}: {ids & excluded_ids}'

                    # Validate required Atom entry fields and escaped text round-trip
                    target_entry = next(e for e in entries if e.findtext(f'{ATOM_NS}id', '').endswith('/' + pub_img['id']))
                    assert target_entry.findtext(f'{ATOM_NS}title') == special_title
                    assert target_entry.findtext(f'{ATOM_NS}summary') == special_desc
                    assert target_entry.findtext(f'{ATOM_NS}updated')
                    alt = target_entry.find(f"{ATOM_NS}link[@rel='alternate']")
                    enc = target_entry.find(f"{ATOM_NS}link[@rel='enclosure']")
                    assert alt is not None and alt.get('href', '').startswith(base + '/image/')
                    assert enc is not None and enc.get('href', '').endswith(f"/media/{pub_img['id']}/medium")
                    assert enc.get('type', '').startswith('image/') and int(enc.get('length', '0')) > 0

                    # Private-profile user's author block must not leak in site feed
                    if feed_path == '/feed.xml':
                        bob_entry = next((e for e in entries if e.findtext(f'{ATOM_NS}id', '').endswith('/' + bob_img['id'])), None)
                        assert bob_entry is not None
                        assert bob_entry.find(f'{ATOM_NS}author') is None, 'profile_private author leaked in /feed.xml'

            # ETag + If-None-Match -> 304 Not Modified, HEAD -> 200 empty, POST -> 405
            st, _, hdrs = guest.request('GET', '/feed.xml')
            assert st == 200
            etag = hdrs['ETag']
            st, body304, _ = guest.request('GET', '/feed.xml', headers={'If-None-Match': etag})
            assert st == 304 and body304 == b'', (st, body304)
            st, body304_list, _ = guest.request('GET', '/feed.xml', headers={'If-None-Match': f'"other", {etag}'})
            assert st == 304 and body304_list == b''
            st, head_body, head_hdrs = guest.request('HEAD', '/feed.xml')
            assert st == 200 and head_body == b'' and head_hdrs.get('ETag') == etag
            st, _, _ = guest.request('POST', '/feed.xml')
            assert st == 405

            # profile_private, content_blocked, disabled return 404 on user feed
            for hidden_user in ('v37_bob', 'v37_carol', 'v37_dave', 'nonexistent_user'):
                st, _, _ = guest.request('GET', f'/user/{hidden_user}/feed.xml')
                assert st == 404, f'{hidden_user} expected 404, got {st}'
            st, bob_profile, _ = bob.request('GET', '/api/users/v37_bob')
            assert st == 200 and bob_profile['user'].get('feed_url') is None
            st, alice_profile, _ = guest.request('GET', '/api/users/v37_alice')
            assert st == 200 and alice_profile['user'].get('feed_url') == '/user/v37_alice/feed.xml'

            # Verify max 50 items cap
            sample_row = db_one(var_dir, 'SELECT user_id, original_path, thumb_path, medium_path, sha256, width, height, size, mime, extension FROM images WHERE id = ?', (pub_img['id'],))
            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                for idx in range(52):
                    fake_id = secrets.token_hex(10)
                    ts = f'2026-12-20T01:{idx:02d}:00Z'
                    db.execute(
                        'INSERT INTO images(id,user_id,album_id,title,description,filename,mime,extension,width,height,size,sha256,visibility,original_path,thumb_path,medium_path,created_at,updated_at,sensitive,moderation_status) '
                        "VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,'public',?,?,?,?,?,0,'approved')",
                        (
                            fake_id, sample_row['user_id'], f'Cap Test {idx:02d}', '', f'cap-{idx}.png',
                            sample_row['mime'], sample_row['extension'], sample_row['width'], sample_row['height'],
                            sample_row['size'], sample_row['sha256'], sample_row['original_path'],
                            sample_row['thumb_path'], sample_row['medium_path'], ts, ts,
                        ),
                    )
                db.commit()
            st, capped_xml, _ = guest.request('GET', '/feed.xml')
            assert st == 200
            _, capped_entries = parse_atom(capped_xml)
            assert len(capped_entries) == 50, f'Expected max 50 feed entries, got {len(capped_entries)}'

    # 2. Private site mode -> 404 on feeds and NO discovery link in HTML
    with tempfile.TemporaryDirectory(prefix='gallery-v37-private-') as temp:
        with h.server(var_dir=Path(temp) / 'var', features={'rss_feeds': True}, site_private=True) as (base, _):
            alice, guest = h.Client(base), h.Client(base)
            h.register(alice, 'v37_priv_alice')
            guest.session()
            for path in ('/feed.xml', '/user/v37_priv_alice/feed.xml'):
                st, _, _ = guest.request('GET', path)
                assert st == 404, f'private site {path} expected 404, got {st}'
                st, _, _ = alice.request('GET', path)
                assert st == 404, f'private site logged-in {path} expected 404, got {st}'
            st, login_html, _ = guest.request('GET', '/login')
            assert st == 200 and not has_atom_link(login_html.decode('utf-8'))
            st, explore_html, _ = alice.request('GET', '/explore/recent')
            assert st == 200 and not has_atom_link(explore_html.decode('utf-8'))

    # 3. Feature flag rss_feeds=False -> 403 on feeds and NO discovery link in HTML
    with tempfile.TemporaryDirectory(prefix='gallery-v37-off-') as temp:
        with h.server(var_dir=Path(temp) / 'var', features={'rss_feeds': False}, site_private=False) as (base, _):
            alice, guest = h.Client(base), h.Client(base)
            h.register(alice, 'v37_off_alice')
            guest.session()
            for path in ('/feed.xml', '/user/v37_off_alice/feed.xml'):
                st, _, _ = guest.request('GET', path)
                assert st == 403, f'rss_feeds=false {path} expected 403, got {st}'
            st, explore_html, _ = guest.request('GET', '/explore/recent')
            assert st == 200 and not has_atom_link(explore_html.decode('utf-8'))

    print('v37-rss-exporter.py: all checks passed')


if __name__ == '__main__':
    main()
