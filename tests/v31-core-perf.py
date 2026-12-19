#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.1 — Wave A:
1) WebP derivative generation (.th.webp / .md.webp) & bin/rebuild-derivatives.php (--dry-run / --execute)
2) Proxy ETag + If-None-Match (304 Not Modified, Range bypass, private Cache-Control boundary)
3) Share link allow_download=0 blocks /original (403) while allowing /medium (200), and POST /api/s/:token/zip
4) Extended POST /api/images/bulk (add_tags, remove_tags, replace_tags, category, sensitive, ai_analyze)
5) Unified GET /api/images?q=... (FTS5 trigram + 1-2 char LIKE fallback) & sort=captured
6) Owner self-service duplicate merge POST /api/account/storage/dedupe & cross-user isolation.
"""
from __future__ import annotations

import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def req(client: h.Client, method: str, path: str, body=None, expected=200, headers=None):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path, None, headers)
    else:
        st, data, hdrs = client.mutate(method, path, body, headers)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'{method} {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def make_png(color: tuple[int, int, int], width: int = 400, height: int = 240) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def php_supports_webp() -> bool:
    out = subprocess.check_output([
        'php', '-r',
        'echo (function_exists("imagewebp") && !empty(gd_info()["WebP Support"])) ? "1" : "0";',
    ], text=True).strip()
    return out == '1'


def is_webp_bytes(data: bytes) -> bool:
    return len(data) >= 12 and data[:4] == b'RIFF' and data[8:12] == b'WEBP'


def promote_user(var_dir: Path, user_id: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE id = ?', (role, user_id))
        db.commit()


def test_wave_a_core() -> None:
    webp_ok = php_supports_webp()
    png_a = make_png((42, 110, 78), 640, 360)
    png_b = make_png((170, 92, 62), 520, 320)
    png_c = make_png((66, 98, 130), 480, 300)

    with h.server(features={'ai_tagging': True}) as (base, var_dir):
        alice = h.Client(base)
        bob = h.Client(base)
        admin = h.Client(base)
        guest = h.Client(base)

        alice_user = h.register(alice, 'wa_alice')
        bob_user = h.register(bob, 'wa_bob')
        admin_user = h.register(admin, 'wa_admin')
        promote_user(var_dir, admin_user['id'], 'admin')
        admin.session()
        guest.session()

        # ------------------------------------------------------------------
        # 1. WebP derivatives & bin/rebuild-derivatives.php
        # ------------------------------------------------------------------
        st, up1, _ = alice.upload(png_a, {'title': 'Pine Meadow Panorama', 'visibility': 'public'}, filename='pine.png')
        assert st == 201, (st, up1)
        img1 = up1['items'][0]

        thumb_bytes, thumb_hdrs = req(guest, 'GET', f"/media/{img1['id']}/thumb")
        med_bytes, med_hdrs = req(guest, 'GET', f"/media/{img1['id']}/medium")
        if webp_ok:
            assert thumb_hdrs.get_content_type() == 'image/webp', thumb_hdrs
            assert med_hdrs.get_content_type() == 'image/webp', med_hdrs
            assert is_webp_bytes(thumb_bytes), 'Expected real WebP RIFF/WEBP header for thumb'
            assert is_webp_bytes(med_bytes), 'Expected real WebP RIFF/WEBP header for medium'
        else:
            assert thumb_hdrs.get_content_type() == 'image/png', thumb_hdrs

        # Seed legacy .th.png / .md.png derivative files on disk + DB to verify rebuild CLI
        if webp_ok:
            legacy_row_bytes = make_png((88, 130, 100), 420, 260)
            st, up_leg, _ = alice.upload(legacy_row_bytes, {'title': 'Legacy PNG Deriv', 'visibility': 'public'}, filename='legacy.png')
            assert st == 201
            leg = up_leg['items'][0]
            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                row = db.execute('SELECT thumb_path, medium_path FROM images WHERE id = ?', (leg['id'],)).fetchone()
                old_th = row[0].replace('.th.webp', '.th.png')
                old_md = row[1].replace('.md.webp', '.md.png')
                old_th_abs = Path(var_dir) / 'media' / old_th
                old_md_abs = Path(var_dir) / 'media' / old_md
                new_th_abs = Path(var_dir) / 'media' / row[0]
                new_md_abs = Path(var_dir) / 'media' / row[1]
                old_th_abs.write_bytes(legacy_row_bytes)
                old_md_abs.write_bytes(legacy_row_bytes)
                new_th_abs.unlink(missing_ok=True)
                new_md_abs.unlink(missing_ok=True)
                db.execute('UPDATE images SET thumb_path = ?, medium_path = ? WHERE id = ?', (old_th, old_md, leg['id']))
                db.commit()

            env = {**os.environ, 'APP_VAR_DIR': str(var_dir)}
            dry_out = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/rebuild-derivatives.php'), f'--var={var_dir}', '--dry-run', '--limit=10'],
                text=True, env=env,
            ))
            assert dry_out['ok'] is True and dry_out['dry_run'] is True and dry_out['total_candidates'] == 1
            assert old_th_abs.is_file() and old_md_abs.is_file()

            exec_out = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/rebuild-derivatives.php'), f'--var={var_dir}', '--execute', '--limit=10'],
                text=True, env=env,
            ))
            assert exec_out['ok'] is True and exec_out['converted'] == 1 and exec_out['failed'] == 0, exec_out
            assert not old_th_abs.exists() and not old_md_abs.exists()
            assert new_th_abs.is_file() and is_webp_bytes(new_th_abs.read_bytes())
            assert new_md_abs.is_file() and is_webp_bytes(new_md_abs.read_bytes())

            leg_th_bytes, leg_th_hdrs = req(guest, 'GET', f"/media/{leg['id']}/thumb")
            assert leg_th_hdrs.get_content_type() == 'image/webp' and is_webp_bytes(leg_th_bytes)

            dry_after = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/rebuild-derivatives.php'), f'--var={var_dir}', '--dry-run'],
                text=True, env=env,
            ))
            assert dry_after['total_candidates'] == 0

        # ------------------------------------------------------------------
        # 2. Proxy ETag & If-None-Match 304 + Private Cache-Control Boundary
        # ------------------------------------------------------------------
        body_pub, hdrs_pub = req(guest, 'GET', f"/media/{img1['id']}/medium")
        etag_pub = hdrs_pub.get('ETag', '')
        assert etag_pub.startswith('W/"') and etag_pub.endswith('-medium"'), etag_pub
        assert 'public' in (hdrs_pub.get('Cache-Control') or '')

        body_304, hdrs_304 = req(guest, 'GET', f"/media/{img1['id']}/medium", expected=304, headers={'If-None-Match': etag_pub})
        assert body_304 == b'' and hdrs_304.get('ETag') == etag_pub

        # Strong token matching weak ETag & comma list & wildcard
        strong_form = etag_pub[2:]
        req(guest, 'GET', f"/media/{img1['id']}/medium", expected=304, headers={'If-None-Match': f'"other", {strong_form}'})
        req(guest, 'GET', f"/media/{img1['id']}/medium", expected=304, headers={'If-None-Match': '*'})

        # Range request with If-None-Match returns 206, NOT 304
        body_206, hdrs_206 = req(guest, 'GET', f"/media/{img1['id']}/medium", expected=206, headers={'If-None-Match': etag_pub, 'Range': 'bytes=0-15'})
        assert len(body_206) == 16 and hdrs_206.get('ETag') == etag_pub

        # Private media retains private, no-store while supporting ETag/304
        st, up_priv, _ = alice.upload(png_b, {'title': 'Private Contract Scan', 'visibility': 'private'}, filename='contract.png')
        assert st == 201
        priv_img = up_priv['items'][0]
        _, priv_hdrs = req(alice, 'GET', f"/media/{priv_img['id']}/original")
        assert 'private' in (priv_hdrs.get('Cache-Control') or '') and 'no-store' in (priv_hdrs.get('Cache-Control') or '')
        priv_etag = priv_hdrs.get('ETag', '')
        assert priv_etag.startswith('W/"') and priv_etag.endswith('-original"')
        _, priv_304 = req(alice, 'GET', f"/media/{priv_img['id']}/original", expected=304, headers={'If-None-Match': priv_etag})
        assert 'private' in (priv_304.get('Cache-Control') or '') and 'no-store' in (priv_304.get('Cache-Control') or '')
        req(guest, 'GET', f"/media/{priv_img['id']}/original", expected=404, headers={'If-None-Match': priv_etag})

        # ------------------------------------------------------------------
        # 3. Share link allow_download=0 hardening & album ZIP POST /api/s/:token/zip
        # ------------------------------------------------------------------
        alb = req(alice, 'POST', '/api/albums', {'title': 'Wave A Delivery', 'visibility': 'private'}, expected=201)[0]['album']
        st, a1, _ = alice.upload(png_a, {'title': 'Frame Alpha', 'visibility': 'private', 'album_id': alb['id'], 'deduplicate': '0'}, filename='alpha.png')
        assert st == 201
        st, a2, _ = alice.upload(png_b, {'title': 'Frame Beta', 'visibility': 'private', 'album_id': alb['id'], 'deduplicate': '0'}, filename='beta.png')
        assert st == 201
        f1, f2 = a1['items'][0], a2['items'][0]

        locked_share = req(alice, 'POST', '/api/shares', {
            'target_type': 'album', 'target_id': alb['id'], 'label': 'No DL Locked', 'password': 'wave-a-password', 'allow_download': False,
        }, expected=201)[0]['share']
        req(guest, 'POST', f"/api/s/{locked_share['token']}/zip", {}, expected=403)
        req(guest, 'POST', f"/api/s/{locked_share['token']}/unlock", {'password': 'wave-a-password'})
        req(guest, 'GET', f"/s/{locked_share['token']}/media/{f1['id']}/original", expected=403)
        req(guest, 'GET', f"/s/{locked_share['token']}/media/{f1['id']}/medium", expected=200)
        req(guest, 'POST', f"/api/s/{locked_share['token']}/zip", {}, expected=403)

        open_share = req(alice, 'POST', '/api/shares', {
            'target_type': 'album', 'target_id': alb['id'], 'label': 'Open Zip Set', 'allow_download': True,
        }, expected=201)[0]['share']
        zip_bytes, zip_hdrs = req(guest, 'POST', f"/api/s/{open_share['token']}/zip", {})
        assert zip_hdrs.get_content_type() == 'application/zip'
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            names = sorted(zf.namelist())
            assert names == ['alpha.png', 'beta.png'], names
            assert zf.testzip() is None

        # Single-image share rejects /zip with 422
        img_share = req(alice, 'POST', '/api/shares', {'target_type': 'image', 'target_id': f1['id'], 'allow_download': True}, expected=201)[0]['share']
        req(guest, 'POST', f"/api/s/{img_share['token']}/zip", {}, expected=422)

        # ------------------------------------------------------------------
        # 4. Extended POST /api/images/bulk
        # ------------------------------------------------------------------
        cat = req(admin, 'POST', '/api/categories', {'name': 'WaveA Category'}, expected=201)[0]['category']

        add_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'add_tags', 'ids': [f1['id'], f2['id']], 'tags': ['wavea', 'pinecone']})
        assert add_res['ok'] is True and add_res['count'] == 2
        assert {t['name'] for t in add_res['items'][0]['tags']} == {'wavea', 'pinecone'}

        rem_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'remove_tags', 'ids': [f1['id']], 'tags': ['pinecone']})
        assert {t['name'] for t in rem_res['items'][0]['tags']} == {'wavea'}

        rep_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'replace_tags', 'ids': [f1['id'], f2['id']], 'tags': ['sentineltag']})
        assert {t['name'] for t in rep_res['items'][0]['tags']} == {'sentineltag'}

        cat_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'category', 'ids': [f1['id'], f2['id']], 'category_id': cat['id']})
        assert all(item['category']['id'] == cat['id'] for item in cat_res['items'])

        sens_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'sensitive', 'ids': [f1['id']], 'sensitive': True})
        assert sens_res['items'][0]['sensitive'] is True

        ai_res, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'ai_analyze', 'ids': [f1['id'], f2['id']]})
        assert ai_res['queued'] == 2 and ai_res['skipped'] == 0
        ai_res2, _ = req(alice, 'POST', '/api/images/bulk', {'action': 'ai_analyze', 'ids': [f1['id'], f2['id']]})
        assert ai_res2['queued'] == 0 and ai_res2['skipped'] == 2

        # Cross-user bulk denied
        req(bob, 'POST', '/api/images/bulk', {'action': 'sensitive', 'ids': [f1['id']], 'sensitive': False}, expected=404)

        # ------------------------------------------------------------------
        # 5. Unified GET /api/images?q=... (FTS5 + LIKE fallback) & sort=captured
        # ------------------------------------------------------------------
        st, c_up, _ = alice.upload(png_c, {'title': '星河晚霞', 'visibility': 'public'}, filename='galaxy.png')
        assert st == 201
        gal = c_up['items'][0]
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET captured_at = '2024-01-15T10:00:00Z', created_at = '2026-01-01T00:00:00Z' WHERE id = ?", (img1['id'],))
            db.execute("UPDATE images SET captured_at = '2025-12-20T08:00:00Z', created_at = '2025-01-01T00:00:00Z' WHERE id = ?", (gal['id'],))
            db.commit()

        # FTS5 hit via tag added in bulk action (owner sees private album images)
        q_fts, _ = req(alice, 'GET', '/api/images?scope=mine&q=sentineltag')
        assert {r['id'] for r in q_fts['items']} == {f1['id'], f2['id']}
        # Guest does NOT see private images via FTS5
        q_guest, _ = req(guest, 'GET', '/api/images?q=sentineltag')
        assert q_guest['total'] == 0
        # 2-char CJK LIKE fallback
        q_short, _ = req(guest, 'GET', '/api/images?q=%E6%98%9F%E6%B2%B3')
        assert gal['id'] in {r['id'] for r in q_short['items']}

        # sort=captured puts newer captured_at first even though created_at is older
        sorted_cap, _ = req(guest, 'GET', '/api/images?sort=captured')
        cap_ids = [r['id'] for r in sorted_cap['items']]
        assert cap_ids.index(gal['id']) < cap_ids.index(img1['id']), cap_ids

        # ------------------------------------------------------------------
        # 6. Owner self-service dedupe POST /api/account/storage/dedupe
        # ------------------------------------------------------------------
        dup_sha_bytes = make_png((20, 160, 120), 300, 200)
        d1 = alice.upload(dup_sha_bytes, {'title': 'Dup Copy 1', 'visibility': 'private', 'deduplicate': '0'}, filename='dup1.png')[1]['items'][0]
        d2 = alice.upload(dup_sha_bytes, {'title': 'Dup Copy 2', 'visibility': 'private', 'deduplicate': '0', 'tags[0]': 'preserved'}, filename='dup2.png')[1]['items'][0]
        req(alice, 'PATCH', f"/api/albums/{alb['id']}", {'cover_image_id': None})
        req(alice, 'PATCH', f"/api/images/{d2['id']}", {'album_id': alb['id']})
        req(alice, 'PATCH', f"/api/albums/{alb['id']}", {'cover_image_id': d2['id']})
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            sha = db.execute('SELECT sha256 FROM images WHERE id = ?', (d1['id'],)).fetchone()[0]

        # Reject passing user_id
        req(alice, 'POST', '/api/account/storage/dedupe', {'user_id': bob_user['id'], 'sha256': sha}, expected=422)
        # Bob cannot dedupe Alice's hash
        req(bob, 'POST', '/api/account/storage/dedupe', {'sha256': sha}, expected=409)

        dedupe_res, _ = req(alice, 'POST', '/api/account/storage/dedupe', {'sha256': sha, 'keep_id': d1['id']})
        assert dedupe_res['ok'] is True and dedupe_res['dedupe']['kept_id'] == d1['id']
        assert dedupe_res['dedupe']['removed_count'] == 1
        kept_view, _ = req(alice, 'GET', f"/api/images/{d1['id']}")
        assert 'preserved' in {t['name'] for t in kept_view['image']['tags']}
        req(alice, 'GET', f"/api/images/{d2['id']}", expected=404)

        # Verify audit log recorded account.storage.dedupe and bulk actions
        audits, _ = req(admin, 'GET', '/api/manage/audit?per_page=50')
        audit_actions = {row['action'] for row in audits['items']}
        for expected_action in ('image.bulk_tags', 'image.bulk_category', 'image.bulk_sensitive', 'image.bulk_ai_analyze', 'account.storage.dedupe'):
            assert expected_action in audit_actions, (expected_action, audit_actions)

    print(json.dumps({
        'ok': True,
        'webp_tested': webp_ok,
        'etag_304_verified': True,
        'share_hardening_and_zip_verified': True,
        'bulk_metadata_verified': True,
        'unified_fts5_and_captured_sort_verified': True,
        'self_dedupe_verified': True,
    }))


if __name__ == '__main__':
    test_wave_a_core()
