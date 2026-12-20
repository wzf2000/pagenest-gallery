#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.9 — Wave I:
1. Opt-in Client Proofing (/s/:token + POST /api/s/:token/proofing + owner review/save-album/zip + webhook).
2. Collaborative Write-Only Drop Links (/drop/:token + /api/drops* + /api/drop/:token*).
3. Zero-Tracker Daily Share Insights (share_daily_stats + GET /api/shares/:id/insights?days=30).
4. Feature flag gating (client_proofing=false, drop_links=false) and SiteRoutes RESERVED 'drop'.
"""
from __future__ import annotations

import io
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_png(color: tuple[int, int, int], width: int = 32, height: int = 24) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def promote_admin(var_dir: str, username: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute("UPDATE users SET role = 'admin' WHERE username = ?", (username,))
        db.commit()


def db_one(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return db.execute(sql, params).fetchone()


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, resp_headers


def main() -> None:
    png_1 = make_png((47, 111, 78))
    png_2 = make_png((168, 92, 54))
    png_3 = make_png((88, 108, 148))
    png_outside = make_png((180, 150, 70))
    png_drop1 = make_png((70, 120, 95))
    png_drop2 = make_png((120, 70, 95))
    png_drop3 = make_png((95, 120, 70))

    with h.server(features={'albums': True, 'share_links': True, 'client_proofing': True, 'drop_links': True, 'webhooks': True, 'zip_export': True, 'smart_albums': True, 'tags': True, 'search': True, 'uploads': True}) as (base, var_dir):
        owner = h.Client(base)
        other = h.Client(base)
        visitor = h.Client(base)
        drop_guest = h.Client(base)

        owner_user = h.register(owner, 'v39_owner')
        h.register(other, 'v39_other')
        promote_admin(var_dir, 'v39_owner')
        owner.session()
        visitor.session()
        drop_guest.session()

        # Register webhook subscribed to share.proofing_updated
        req(owner, 'POST', '/api/manage/webhooks', {
            'name': 'Proofing Hook',
            'provider': 'custom',
            'url': 'https://example.com/webhooks/proofing',
            'events': ['share.proofing_updated'],
            'enabled': True,
        }, expected=201)

        # Verify 'drop' is reserved in SiteRoutes
        req(owner, 'PATCH', '/api/manage/presentation-routes', {'routes': {'album': 'drop'}}, expected=422)

        # Create albums & upload photos
        alb_res, _ = req(owner, 'POST', '/api/albums', {'title': 'Wedding Proofing', 'visibility': 'private'}, expected=201)
        album_id = alb_res['album']['id']
        img1, _ = h.successful_upload(owner, png_1, {'title': 'Proof Frame 1', 'album_id': album_id, 'visibility': 'private', 'deduplicate': 'false'})
        img2, _ = h.successful_upload(owner, png_2, {'title': 'Proof Frame 2', 'album_id': album_id, 'visibility': 'private', 'deduplicate': 'false'})
        img3, _ = h.successful_upload(owner, png_3, {'title': 'Proof Frame 3', 'album_id': album_id, 'visibility': 'private', 'deduplicate': 'false'})
        outside_img, _ = h.successful_upload(owner, png_outside, {'title': 'Outside Secret', 'visibility': 'private', 'deduplicate': 'false'})

        # ------------------------------------------------------------------
        # 1. Client Proofing lifecycle
        # ------------------------------------------------------------------
        share_res, _ = req(owner, 'POST', '/api/shares', {
            'target_type': 'album',
            'target_id': album_id,
            'label': 'Client Set A',
            'allow_download': True,
            'allow_proofing': True,
            'proofing_max_picks': 2,
        }, expected=201)
        share = share_res['share']
        share_id = share['id']
        share_token = share['token']
        assert share['allow_proofing'] is True and share['proofing_max_picks'] == 2

        # Visitor opens /api/s/:token -> counts view in share_daily_stats
        st, sv, _ = visitor.request('GET', f'/api/s/{share_token}')
        assert st == 200 and sv['share']['allow_proofing'] is True and sv['proofing']['max_picks'] == 2
        assert sv['proofing']['picked_count'] == 0

        # Pick 1 (issues signed HttpOnly pn_proof_client cookie)
        p1, p1_headers = req(visitor, 'POST', f'/api/s/{share_token}/proofing', {
            'image_id': img1['id'],
            'picked': True,
            'rating': 5,
            'comment': 'Warm skin tone',
            'client_label': 'Alice Client',
        })
        assert p1['ok'] is True and p1['picked_count'] == 1
        set_cookie = str(p1_headers.get('Set-Cookie', ''))
        assert 'pn_proof_client=' in set_cookie and 'HttpOnly' in set_cookie, set_cookie

        # Pick 2
        p2, _ = req(visitor, 'POST', f'/api/s/{share_token}/proofing', {
            'image_id': img2['id'],
            'picked': True,
            'rating': 4,
            'comment': 'Crop left edge',
        })
        assert p2['ok'] is True and p2['picked_count'] == 2

        # Pick 3 rejected with 422 because proofing_max_picks = 2
        req(visitor, 'POST', f'/api/s/{share_token}/proofing', {
            'image_id': img3['id'],
            'picked': True,
        }, expected=422)

        # Cross-album unauthorized image rejected with 404
        req(visitor, 'POST', f'/api/s/{share_token}/proofing', {
            'image_id': outside_img['id'],
            'picked': True,
        }, expected=404)

        # Forged pn_proof_client cookie must not impersonate the client's picks
        forged = h.Client(base)
        forged.session()
        st, forged_sv, _ = forged.request('GET', f'/api/s/{share_token}', headers={'Cookie': 'pn_proof_client=' + '0' * 24 + '.' + 'f' * 64})
        assert st == 200 and forged_sv['proofing']['picked_count'] == 0

        # Visitor GET reflects persisted picks
        st, sv2, _ = visitor.request('GET', f'/api/s/{share_token}')
        assert st == 200 and sv2['proofing']['picked_count'] == 2 and sv2['proofing']['client_label'] == 'Alice Client'

        # Webhook delivery enqueued for share.proofing_updated
        wh_row = db_one(var_dir, "SELECT event, state FROM webhook_deliveries WHERE event = 'share.proofing_updated' LIMIT 1")
        assert wh_row is not None and wh_row['state'] == 'pending', wh_row

        # Owner proofing summary & non-owner rejected
        req(other, 'GET', f'/api/shares/{share_id}/proofing', expected=404)
        summary, _ = req(owner, 'GET', f'/api/shares/{share_id}/proofing?picked=1&min_rating=5')
        assert summary['summary']['total_picks'] == 2 and summary['summary']['unique_clients'] == 1
        assert len(summary['items']) == 1 and summary['items'][0]['image_id'] == img1['id']
        assert summary['items'][0]['entries'][0]['client_label'] == 'Alice Client'
        assert summary['items'][0]['entries'][0]['comment'] == 'Warm skin tone'

        # Export picked ZIP
        st, zip_bytes, z_headers = owner.mutate('POST', f'/api/shares/{share_id}/proofing/zip', {'picked_only': True})
        assert st == 200 and 'application/zip' in z_headers.get('Content-Type', '')
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            assert len(zf.namelist()) == 2, zf.namelist()

        # Save picks as non-destructive smart album (original album_id untouched)
        saved_smart, _ = req(owner, 'POST', f'/api/shares/{share_id}/proofing/save-album', {
            'title': 'Client Picks Smart',
            'mode': 'smart_album',
            'picked_only': True,
        }, expected=201)
        assert saved_smart['mode'] == 'smart_album' and saved_smart['smart_album']['image_count'] == 2
        assert db_one(var_dir, 'SELECT album_id FROM images WHERE id = ?', (img1['id'],))['album_id'] == album_id

        # Save picks as child sub-album (move mode)
        saved_move, _ = req(owner, 'POST', f'/api/shares/{share_id}/proofing/save-album', {
            'title': 'Client Picks Subalbum',
            'mode': 'move',
            'picked_only': True,
            'min_rating': 5,
        }, expected=201)
        assert saved_move['mode'] == 'move' and saved_move['album']['parent_id'] == album_id
        assert db_one(var_dir, 'SELECT album_id FROM images WHERE id = ?', (img1['id'],))['album_id'] == saved_move['album']['id']

        # ------------------------------------------------------------------
        # 2. Zero-Tracker Daily Share Insights
        # ------------------------------------------------------------------
        # Trigger download via original?download=1 and via share ZIP
        st, _, _ = visitor.request('GET', f'/s/{share_token}/media/{img2["id"]}/original?download=1')
        assert st == 200
        st, _, _ = visitor.mutate('POST', f'/api/s/{share_token}/zip', {})
        assert st == 200

        req(other, 'GET', f'/api/shares/{share_id}/insights?days=30', expected=404)
        insights, _ = req(owner, 'GET', f'/api/shares/{share_id}/insights?days=30')
        assert insights['days'] == 30 and len(insights['series']) == 30
        assert insights['total_views_period'] >= 3 and insights['total_downloads_period'] == 2, insights
        assert insights['series'][-1]['downloads'] == 2

        # Ensure share_daily_stats stores zero IP/UA columns
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            cols = {r[1] for r in db.execute('PRAGMA table_info(share_daily_stats)').fetchall()}
            assert cols == {'share_id', 'day_utc', 'views', 'downloads'}, cols

        # ------------------------------------------------------------------
        # 3. Collaborative Write-Only Drop Links (/drop/:token)
        # ------------------------------------------------------------------
        drop_alb_res, _ = req(owner, 'POST', '/api/albums', {'title': 'Drop Target Secret', 'visibility': 'private'}, expected=201)
        drop_album_id = drop_alb_res['album']['id']
        existing_secret, _ = h.successful_upload(owner, png_outside, {'title': 'Existing Secret Photo', 'album_id': drop_album_id, 'visibility': 'private', 'deduplicate': 'false'})

        drop_res, _ = req(owner, 'POST', '/api/drops', {
            'album_id': drop_album_id,
            'title': 'Guest Event Drop',
            'description': 'Send your best photos',
            'password': 'drop-secret-pass',
            'max_files': 2,
            'max_bytes_total': 10 * 1024 * 1024,
            'require_moderation': True,
        }, expected=201)
        drop = drop_res['drop']
        drop_id = drop['id']
        drop_token = drop['token']
        assert f'/drop/{drop_token}' in drop['url']
        assert db_one(var_dir, 'SELECT token_ciphertext FROM drop_links WHERE id = ?', (drop_id,))['token_ciphertext'].startswith('v1:')

        # GET /drop/:token SPA returns noindex + no-referrer
        st, html, d_headers = drop_guest.request('GET', f'/drop/{drop_token}')
        assert st == 200 and 'noindex' in str(d_headers.get('X-Robots-Tag', '')).lower()
        assert str(d_headers.get('Referrer-Policy', '')).lower() == 'no-referrer'

        # GET /api/drop/:token strictly leaks ZERO album contents or album_id
        st, info, api_headers = drop_guest.request('GET', f'/api/drop/{drop_token}')
        assert st == 200 and info['requires_password'] is True and info['unlocked'] is False
        serialized = json.dumps(info)
        for forbidden in (drop_album_id, existing_secret['id'], 'Existing Secret Photo', 'Drop Target Secret', drop_token):
            assert forbidden not in serialized, f'Drop endpoint leaked {forbidden}: {serialized}'

        # Upload before unlock fails with 403
        st, _, _ = drop_guest.upload(png_drop1, fields={'submitter_name': 'Bob'}, file_field='file', filename='d1.png', path=f'/api/drop/{drop_token}/upload')
        assert st == 403

        # Wrong password -> 403; correct -> 200
        req(drop_guest, 'POST', f'/api/drop/{drop_token}/unlock', {'password': 'wrong-password'}, expected=403)
        req(drop_guest, 'POST', f'/api/drop/{drop_token}/unlock', {'password': 'drop-secret-pass'}, expected=200)

        # Upload 2 files (max_files = 2)
        st, u1, _ = drop_guest.upload(png_drop1, fields={'submitter_name': 'Guest Bob', 'note': 'Main hall'}, file_field='file', filename='d1.png', path=f'/api/drop/{drop_token}/upload')
        assert st == 201 and u1['ok'] is True and u1['upload']['status'] == 'pending' and u1['remaining_files'] == 1, u1
        assert 'album_id' not in json.dumps(u1) and existing_secret['id'] not in json.dumps(u1)

        st, u2, _ = drop_guest.upload(png_drop2, fields={'submitter_name': 'Guest Carol'}, file_field='file', filename='d2.png', path=f'/api/drop/{drop_token}/upload')
        assert st == 201 and u2['remaining_files'] == 0, u2

        # Verify uploaded rows belong to owner, target album, and are pending moderation
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            rows = db.execute("SELECT user_id, album_id, moderation_status, description FROM images WHERE album_id = ? AND id != ?", (drop_album_id, existing_secret['id'])).fetchall()
            assert len(rows) == 2
            for r in rows:
                assert r[0] == owner_user['id'] and r[1] == drop_album_id and r[2] == 'pending', r
            assert any('Guest Bob' in r[3] for r in rows)

        # 3rd file hits max_files = 2 -> 429
        st, _, _ = drop_guest.upload(png_drop3, file_field='file', filename='d3.png', path=f'/api/drop/{drop_token}/upload')
        assert st == 429, st

        # Test owner StorageQuota enforcement (413)
        drop_q_res, _ = req(owner, 'POST', '/api/drops', {
            'album_id': drop_album_id,
            'title': 'Quota Test Drop',
            'max_files': 5,
            'require_moderation': True,
        }, expected=201)
        drop_q_token = drop_q_res['drop']['token']
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            db.execute('UPDATE users SET quota_bytes = 100 WHERE id = ?', (owner_user['id'],))
            db.commit()
        st, _, _ = drop_guest.upload(png_drop3, file_field='file', filename='overquota.png', path=f'/api/drop/{drop_q_token}/upload')
        assert st == 413, st

        # Revoke drop link -> 410
        req(owner, 'DELETE', f'/api/drops/{drop_id}', expected=200)
        st, _, _ = drop_guest.request('GET', f'/api/drop/{drop_token}')
        assert st == 410, st
        st, _, _ = drop_guest.upload(png_drop3, file_field='file', filename='revoked.png', path=f'/api/drop/{drop_token}/upload')
        assert st == 410, st

    # ------------------------------------------------------------------
    # 4. Feature flag gating: client_proofing=false & drop_links=false
    # ------------------------------------------------------------------
    with h.server(features={'albums': True, 'share_links': True, 'client_proofing': False, 'drop_links': False, 'uploads': True}) as (base, _):
        c = h.Client(base)
        h.register(c, 'v39_gate')
        alb, _ = req(c, 'POST', '/api/albums', {'title': 'Gate Album', 'visibility': 'public'}, expected=201)
        req(c, 'POST', '/api/shares', {
            'target_type': 'album',
            'target_id': alb['album']['id'],
            'allow_proofing': True,
        }, expected=403)
        req(c, 'GET', '/api/drops', expected=403)
        req(c, 'POST', '/api/drops', {'album_id': alb['album']['id'], 'title': 'Blocked'}, expected=403)
        st, _, _ = c.request('GET', '/api/drop/abcdef123456')
        assert st == 403, st

    print('v39-proofing-drops.py: all checks passed')


if __name__ == '__main__':
    main()
