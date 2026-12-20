#!/usr/bin/env python3
"""Integration tests for PageNest Gallery Post-v3.1.0 Wave L (schema 12):
1. Owner culling (rating 0..5, cull_flag none|pick|reject) via PATCH & bulk, validation 422,
   strict privacy isolation (other user, guest, share API, RSS feed, search operator).
2. SearchQuery rating:/flag: operators + Smart Album synergy (including non-owner privacy).
3. Creator portfolio showcase: portfolio_layout, social_links (malicious/overflow 422),
   featured_albums visibility/password boundaries, album cover_focal_x/y validation.
4. Image license allowlist CRUD + Atom feed <rights> output.
5. Bulk pattern rename ({n:03}, {date}, {camera}, {title}) + immediate FTS5 indexing.
"""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_png(color: tuple[int, int, int]) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor(48,36);imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200):
    status, data, headers = client.mutate(method, path, body)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, headers


def raw_get(client: h.Client, path: str) -> tuple[int, bytes]:
    r = urllib.request.Request(client.base + path, method='GET')
    try:
        with urllib.request.urlopen(r, timeout=15) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def db_exec(var_dir: str, sql: str, params=()) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute(sql, params)
        db.commit()


def main() -> None:
    png_1 = make_png((30, 80, 60))
    png_2 = make_png((120, 60, 40))
    png_3 = make_png((70, 90, 120))

    with h.server(features={
        'accounts': True,
        'uploads': True,
        'albums': True,
        'search': True,
        'smart_albums': True,
        'share_links': True,
        'rss_feeds': True,
        'trash': True,
    }) as (base, var_dir):
        guest = h.Client(base)
        alice = h.Client(base)
        bob = h.Client(base)

        h.register(alice, 'alice_w42')
        h.register(bob, 'bob_w42')

        # Create albums (public featured, private featured, password featured)
        alb_pub = req(alice, 'POST', '/api/albums', {
            'title': 'Public Featured',
            'visibility': 'public',
            'is_featured': True,
            'cover_focal_x': 25,
            'cover_focal_y': 75,
        }, expected=201)[0]['album']
        assert alb_pub['is_featured'] is True and alb_pub['cover_focal_x'] == 25 and alb_pub['cover_focal_y'] == 75

        req(alice, 'POST', '/api/albums', {
            'title': 'Bad Focal',
            'visibility': 'public',
            'cover_focal_x': 101,
        }, expected=422)
        req(alice, 'POST', '/api/albums', {
            'title': 'Bad Focal Neg',
            'visibility': 'public',
            'cover_focal_y': -1,
        }, expected=422)

        alb_priv = req(alice, 'POST', '/api/albums', {
            'title': 'Private Featured',
            'visibility': 'private',
            'is_featured': True,
        }, expected=201)[0]['album']

        alb_lock = req(alice, 'POST', '/api/albums', {
            'title': 'Locked Featured',
            'visibility': 'public',
            'password': 'Album-Password#123',
            'is_featured': True,
        }, expected=201)[0]['album']

        # Upload 3 images as Alice into alb_pub
        def upload(client: h.Client, name: str, data: bytes, album_id: str | None = None, title: str = ''):
            fields = {'visibility': 'public', 'title': title or name, 'deduplicate': 'false'}
            if album_id:
                fields['album_id'] = album_id
            st, body, _ = client.upload(data, fields, filename=name)
            assert st == 201, (st, body)
            return body['items'][0]

        img1 = upload(alice, 'one.png', png_1, alb_pub['id'], 'Alpine One')
        img2 = upload(alice, 'two.png', png_2, alb_pub['id'], 'Forest Two')
        img3 = upload(alice, 'three.png', png_3, None, 'Coast Three')

        # Inject synthetic EXIF & captured_at on img1/img2 for rename testing
        db_exec(
            var_dir,
            "UPDATE images SET exif_json = ?, captured_at = '2026-08-15T10:00:00Z' WHERE id = ?",
            (json.dumps({'make': 'SONY', 'model': 'ILCE-7M4'}), img1['id']),
        )
        db_exec(
            var_dir,
            "UPDATE images SET exif_json = ?, captured_at = '2026-08-16T10:00:00Z' WHERE id = ?",
            (json.dumps({'make': 'RICOH', 'model': 'GR III'}), img2['id']),
        )

        # 1. Culling PATCH + validation + privacy
        patched = req(alice, 'PATCH', f"/api/images/{img1['id']}", {
            'rating': 5,
            'cull_flag': 'pick',
            'license': 'cc-by-4.0',
        })[0]['image']
        assert patched['rating'] == 5 and patched['cull_flag'] == 'pick' and patched['license'] == 'cc-by-4.0'

        req(alice, 'PATCH', f"/api/images/{img1['id']}", {'rating': 6}, expected=422)
        req(alice, 'PATCH', f"/api/images/{img1['id']}", {'rating': '5'}, expected=422)
        req(alice, 'PATCH', f"/api/images/{img1['id']}", {'cull_flag': 'star'}, expected=422)
        req(alice, 'PATCH', f"/api/images/{img1['id']}", {'license': 'mit-invalid'}, expected=422)

        # Bob cannot edit Alice's rating
        req(bob, 'PATCH', f"/api/images/{img1['id']}", {'rating': 1}, expected=404)

        # Guest and Bob never see rating or cull_flag, while license is public
        for viewer in (guest, bob):
            st, body, _ = viewer.request('GET', f"/api/images/{img1['id']}")
            assert st == 200 and 'rating' not in body['image'] and 'cull_flag' not in body['image'], body
            assert body['image']['license'] == 'cc-by-4.0'

        # Share link payload exposes license but never rating / cull_flag
        share = req(alice, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img1['id'],
            'label': 'W42 share',
        }, expected=201)[0]['share']
        st, share_payload, _ = guest.request('GET', f"/api/s/{share['token']}")
        assert st == 200, share_payload
        shared_img = share_payload['target']
        assert shared_img['license'] == 'cc-by-4.0'
        assert 'rating' not in shared_img and 'cull_flag' not in shared_img, shared_img

        # Atom Feed includes <rights>CC BY 4.0</rights> and never leaks rating/cull_flag
        st_feed, xml_bytes = raw_get(guest, '/user/alice_w42/feed.xml')
        assert st_feed == 200, (st_feed, xml_bytes[:200])
        xml_text = xml_bytes.decode('utf-8')
        assert 'cull_flag' not in xml_text and '<rating>' not in xml_text
        root = ET.fromstring(xml_text)
        ns = {'atom': 'http://www.w3.org/2005/Atom'}
        rights_values = [el.text for el in root.findall('.//atom:rights', ns)]
        assert 'CC BY 4.0' in rights_values, rights_values

        # Bulk rating, cull_flag, license
        req(alice, 'POST', '/api/images/bulk', {'action': 'rating', 'ids': [img2['id'], img3['id']], 'rating': 3})
        req(alice, 'POST', '/api/images/bulk', {'action': 'cull_flag', 'ids': [img2['id']], 'cull_flag': 'reject'})
        req(alice, 'POST', '/api/images/bulk', {'action': 'license', 'ids': [img2['id']], 'license': 'cc0-1.0'})
        req(bob, 'POST', '/api/images/bulk', {'action': 'rating', 'ids': [img1['id']], 'rating': 0}, expected=404)

        # Owner listing filters work for /mine and owned album, denied for non-owner/guest
        res_pick = req(alice, 'GET', '/api/images?scope=mine&cull_flag=pick')[0]
        assert [it['id'] for it in res_pick['items']] == [img1['id']], res_pick
        res_r4 = req(alice, 'GET', '/api/images?scope=mine&rating_min=4')[0]
        assert [it['id'] for it in res_r4['items']] == [img1['id']], res_r4
        res_alb_rej = req(alice, 'GET', f"/api/images?album={alb_pub['id']}&cull_flag=reject")[0]
        assert [it['id'] for it in res_alb_rej['items']] == [img2['id']], res_alb_rej

        req(guest, 'GET', '/api/images?rating_min=4', expected=422)
        req(bob, 'GET', f"/api/images?album={alb_pub['id']}&cull_flag=pick", expected=422)
        req(bob, 'GET', '/api/images?user=alice_w42&rating_min=3', expected=422)

        # 2. SearchQuery rating: / flag: & Smart Album synergy
        res_s = req(alice, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('rating:>=4 flag:pick'))[0]
        assert [it['id'] for it in res_s['items']] == [img1['id']], res_s
        res_s_le = req(alice, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('rating:<=3 flag:reject'))[0]
        assert [it['id'] for it in res_s_le['items']] == [img2['id']], res_s
        res_s_un = req(alice, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('flag:unflagged'))[0]
        assert [it['id'] for it in res_s_un['items']] == [img3['id']], res_s

        # Non-owner & guest get 0 items (zero leakage)
        assert req(bob, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('rating:>=4'))[0]['items'] == []
        assert req(guest, 'GET', '/api/search?type=images&q=' + urllib.parse.quote('flag:pick'))[0]['items'] == []

        # Public smart album with private culling query reveals 0 to Bob/guest, 1 to Alice
        smart = req(alice, 'POST', '/api/smart-albums', {
            'title': 'Top Picks',
            'visibility': 'public',
            'query_text': 'rating:>=4 flag:pick',
            'sort': 'newest',
        }, expected=201)[0]['smart_album']
        alice_sa = req(alice, 'GET', f"/api/smart-albums/{smart['id']}")[0]
        assert [it['id'] for it in alice_sa['items']] == [img1['id']], alice_sa
        bob_sa = req(bob, 'GET', f"/api/smart-albums/{smart['id']}")[0]
        assert bob_sa['items'] == [], bob_sa
        guest_sa = req(guest, 'GET', f"/api/smart-albums/{smart['id']}")[0]
        assert guest_sa['items'] == [], guest_sa

        # 3. Portfolio layout, social links validation & featured albums
        req(alice, 'PATCH', '/api/account/profile', {'portfolio_layout': 'masonry'}, expected=422)
        req(alice, 'PATCH', '/api/account/profile', {
            'social_links': [{'label': 'Evil', 'url': 'javascript:alert(1)'}],
        }, expected=422)
        req(alice, 'PATCH', '/api/account/profile', {
            'social_links': [{'label': f'L{i}', 'url': f'https://example.com/{i}'} for i in range(6)],
        }, expected=422)

        prof = req(alice, 'PATCH', '/api/account/profile', {
            'portfolio_layout': 'editorial',
            'social_links': [
                {'label': 'Portfolio', 'url': 'https://example.com/alice'},
                {'label': 'Mastodon', 'url': 'https://mastodon.example/@alice'},
            ],
        })[0]['profile']
        assert prof['portfolio_layout'] == 'editorial' and len(prof['social_links']) == 2

        pub_profile = req(guest, 'GET', '/api/users/alice_w42')[0]['user']
        assert pub_profile['portfolio_layout'] == 'editorial'
        assert len(pub_profile['social_links']) == 2
        featured_ids = [a['id'] for a in pub_profile['featured_albums']]
        assert featured_ids == [alb_pub['id']], featured_ids
        assert alb_priv['id'] not in featured_ids and alb_lock['id'] not in featured_ids
        assert pub_profile['featured_albums'][0]['cover_focal_x'] == 25
        assert pub_profile['featured_albums'][0]['cover_focal_y'] == 75

        # 4. Bulk pattern rename & FTS5 sync
        rename_res = req(alice, 'POST', '/api/images/bulk', {
            'action': 'rename',
            'ids': [img1['id'], img2['id']],
            'pattern': 'Kyoto_{date}_{n:03}_{camera}',
            'start_index': 7,
        })[0]
        assert rename_res['ok'] is True and rename_res['updated_count'] == 2, rename_res
        assert rename_res['preview'][0]['new_title'] == 'Kyoto_2026-08-15_007_ILCE-7M4', rename_res['preview']
        assert rename_res['preview'][1]['new_title'] == 'Kyoto_2026-08-16_008_GR III', rename_res['preview']

        fts_hit = req(alice, 'GET', '/api/search?type=images&q=Kyoto_2026-08-15_007')[0]
        assert [it['id'] for it in fts_hit['items']] == [img1['id']], fts_hit

        print(json.dumps({
            'ok': True,
            'culling_and_privacy': True,
            'smart_album_synergy': True,
            'portfolio_social_featured': True,
            'license_and_atom_rights': True,
            'bulk_rename_fts5': True,
        }))


if __name__ == '__main__':
    main()
