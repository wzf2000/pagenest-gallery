#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.5 — Wave E:
1. /embed/album/:id strict ACL & framing isolation (public/unlisted passwordless => 200 frame-ancestors *;
   private, password-protected, missing, private child image => 403/404 with zero leakage & DENY)
2. /embed/s/:token strict ACL & allow_download=0 protection (active passwordless => 200 without /original;
   password-locked / revoked / expired / missing => 403/404/410 with zero leakage)
3. All normal routes (/login, /manage/overview, /settings/profile, /api/health) preserve X-Frame-Options: DENY
   and CSP frame-ancestors 'none'
4. embed_widgets=false feature flag returns 403 on /embed/*
5. Brand accent theme customizer (/api/manage/presentation, /api/session, /api/site, shell HTML, /api/theme.css):
   presets, WCAG AA >= 4.5:1 contrast guard rejecting low-contrast/malformed hex with 422, valid custom hex accepted,
   and accent changes do NOT rotate cookie consent version.
"""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def req(client: h.Client, method: str, path: str, body=None, expected=200):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path)
    else:
        st, data, hdrs = client.mutate(method, path, body)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'{method} {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def parse_csp(header_val: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in (header_val or '').split(';'):
        part = part.strip()
        if not part:
            continue
        bits = part.split(' ', 1)
        out[bits[0]] = bits[1] if len(bits) > 1 else ''
    return out


def promote_admin(var_dir: str, user_id: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute("UPDATE users SET role='admin' WHERE id=?", (user_id,))
        db.commit()


def main() -> None:
    with h.server(features={'embed_widgets': True, 'share_links': True, 'albums': True}) as (base, var_dir):
        admin = h.Client(base)
        guest = h.Client(base)
        admin_user = h.register(admin, 'wave_e_admin')
        promote_admin(var_dir, admin_user['id'])
        admin.session()
        guest.session()

        # 1. Normal routes strictly preserve X-Frame-Options: DENY and frame-ancestors 'none'
        for normal_path in ['/login', '/manage/overview', '/settings/profile', '/api/health']:
            _, hdrs = req(admin, 'GET', normal_path, expected=200)
            assert hdrs.get('X-Frame-Options') == 'DENY', f'{normal_path} X-Frame-Options={hdrs.get("X-Frame-Options")}'
            csp = parse_csp(hdrs.get('Content-Security-Policy', ''))
            assert csp.get('frame-ancestors') == "'none'", f'{normal_path} frame-ancestors={csp.get("frame-ancestors")}'

        # Create albums: public, unlisted, private, public+password
        pub_album = req(admin, 'POST', '/api/albums', {'title': 'Wave E Public Album', 'visibility': 'public'}, 201)[0]['album']
        unl_album = req(admin, 'POST', '/api/albums', {'title': 'Wave E Unlisted Album', 'visibility': 'unlisted'}, 201)[0]['album']
        prv_album = req(admin, 'POST', '/api/albums', {'title': 'Secret Private Album Title', 'visibility': 'private'}, 201)[0]['album']
        pwd_album = req(admin, 'POST', '/api/albums', {'title': 'Locked Album Title', 'visibility': 'public', 'password': 'secret-album-pass'}, 201)[0]['album']

        # Upload images
        st, pub_up, _ = admin.upload(h.png(), {'title': 'Public Sunset Shot', 'album_id': pub_album['id'], 'visibility': 'public', 'deduplicate': 'false'})
        assert st == 201
        pub_img = pub_up['items'][0]

        st, hidden_up, _ = admin.upload(h.png(), {'title': 'Hidden Private Inside Public', 'album_id': pub_album['id'], 'visibility': 'private', 'deduplicate': 'false'})
        assert st == 201
        hidden_img = hidden_up['items'][0]

        st, unl_up, _ = admin.upload(h.png(), {'title': 'Unlisted Studio Frame', 'album_id': unl_album['id'], 'visibility': 'unlisted', 'deduplicate': 'false'})
        assert st == 201
        unl_img = unl_up['items'][0]

        st, prv_up, _ = admin.upload(h.png(), {'title': 'Never Leak Private Photo', 'album_id': prv_album['id'], 'visibility': 'private', 'deduplicate': 'false'})
        assert st == 201
        prv_img = prv_up['items'][0]

        st, pwd_up, _ = admin.upload(h.png(), {'title': 'Never Leak Locked Photo', 'album_id': pwd_album['id'], 'visibility': 'public', 'deduplicate': 'false'})
        assert st == 201
        pwd_img = pwd_up['items'][0]

        # 2. /embed/album/:id positive tests
        raw_pub, pub_hdrs = req(guest, 'GET', f"/embed/album/{pub_album['id']}?theme=dark&layout=grid&cols=4&caption=1&limit=10", 200)
        pub_html = raw_pub.decode('utf-8')
        assert pub_hdrs.get('X-Frame-Options') is None, 'Expected X-Frame-Options removed on /embed/album/:id'
        pub_csp = parse_csp(pub_hdrs.get('Content-Security-Policy', ''))
        assert pub_csp.get('frame-ancestors') == '*', pub_csp
        assert "'unsafe-inline'" not in pub_hdrs.get('Content-Security-Policy', '')
        assert "'unsafe-eval'" not in pub_hdrs.get('Content-Security-Policy', '')
        assert 'data-theme="dark"' in pub_html
        assert 'pg-embed-layout-grid' in pub_html and 'pg-embed-cols-4' in pub_html
        assert 'Public Sunset Shot' in pub_html
        assert pub_img['id'] in pub_html
        # Private image inside public album must NEVER leak
        assert hidden_img['id'] not in pub_html and 'Hidden Private Inside Public' not in pub_html

        raw_unl, unl_hdrs = req(guest, 'GET', f"/embed/album/{unl_album['id']}?layout=strip&caption=0", 200)
        unl_html = raw_unl.decode('utf-8')
        assert unl_hdrs.get('X-Frame-Options') is None
        assert parse_csp(unl_hdrs.get('Content-Security-Policy', '')).get('frame-ancestors') == '*'
        assert 'pg-embed-layout-strip' in unl_html
        assert 'pg-embed-caption' not in unl_html
        assert unl_img['id'] in unl_html

        # 3. /embed/album/:id negative tests (zero leakage + DENY framing)
        for bad_path, expected_codes, forbidden in [
            (f"/embed/album/{prv_album['id']}", (403, 404), ['Secret Private Album Title', 'Never Leak Private Photo', prv_img['id']]),
            (f"/embed/album/{pwd_album['id']}", (403, 404), ['Locked Album Title', 'Never Leak Locked Photo', pwd_img['id']]),
            ('/embed/album/' + '0' * 20, (404,), []),
        ]:
            raw_err, err_hdrs = req(guest, 'GET', bad_path, expected=expected_codes)
            err_html = raw_err.decode('utf-8')
            assert err_hdrs.get('X-Frame-Options') == 'DENY', (bad_path, err_hdrs.get('X-Frame-Options'))
            assert parse_csp(err_hdrs.get('Content-Security-Policy', '')).get('frame-ancestors') == "'none'"
            for needle in forbidden:
                assert needle not in err_html, f'Leaked {needle} on {bad_path}'

        # 4. /embed/s/:token tests
        img_share = req(admin, 'POST', '/api/shares', {
            'target_type': 'image', 'target_id': pub_img['id'], 'label': 'Single Embed', 'allow_download': True,
        }, 201)[0]['share']
        alb_share_nodl = req(admin, 'POST', '/api/shares', {
            'target_type': 'album', 'target_id': pub_album['id'], 'label': 'Album NoDL Embed', 'allow_download': False,
        }, 201)[0]['share']
        pwd_share = req(admin, 'POST', '/api/shares', {
            'target_type': 'image', 'target_id': pub_img['id'], 'label': 'Locked Share', 'password': 'share-lock-password',
        }, 201)[0]['share']
        rev_share = req(admin, 'POST', '/api/shares', {
            'target_type': 'image', 'target_id': pub_img['id'], 'label': 'Revoked Share',
        }, 201)[0]['share']
        req(admin, 'PATCH', f"/api/shares/{rev_share['id']}", {'revoked': True}, 200)
        exp_share = req(admin, 'POST', '/api/shares', {
            'target_type': 'image', 'target_id': pub_img['id'], 'label': 'Expired Share',
        }, 201)[0]['share']
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            db.execute("UPDATE share_links SET expires_at = '2020-01-01T00:00:00Z' WHERE id = ?", (exp_share['id'],))
            db.commit()

        raw_si, si_hdrs = req(guest, 'GET', f"/embed/s/{img_share['token']}?theme=light", 200)
        assert si_hdrs.get('X-Frame-Options') is None
        assert parse_csp(si_hdrs.get('Content-Security-Policy', '')).get('frame-ancestors') == '*'
        assert 'Public Sunset Shot' in raw_si.decode('utf-8')

        raw_sa, sa_hdrs = req(guest, 'GET', f"/embed/s/{alb_share_nodl['token']}?theme=dark&layout=grid&cols=3", 200)
        sa_html = raw_sa.decode('utf-8')
        assert sa_hdrs.get('X-Frame-Options') is None
        assert parse_csp(sa_hdrs.get('Content-Security-Policy', '')).get('frame-ancestors') == '*'
        assert f"/s/{alb_share_nodl['token']}/media/{pub_img['id']}/" in sa_html
        assert '/original' not in sa_html and 'download=1' not in sa_html, 'allow_download=0 leaked /original'

        for bad_tok, codes in [
            (pwd_share['token'], (403,)),
            (rev_share['token'], (410,)),
            (exp_share['token'], (410,)),
            ('nonexistenttoken12345', (404,)),
        ]:
            raw_se, se_hdrs = req(guest, 'GET', f'/embed/s/{bad_tok}', expected=codes)
            assert se_hdrs.get('X-Frame-Options') == 'DENY'
            assert parse_csp(se_hdrs.get('Content-Security-Policy', '')).get('frame-ancestors') == "'none'"
            assert pub_img['id'] not in raw_se.decode('utf-8') and 'Public Sunset Shot' not in raw_se.decode('utf-8')

        # 5. Brand accent theme customizer + WCAG AA contrast guard
        init_disp = req(admin, 'GET', '/api/manage/presentation', 200)[0]
        assert init_disp['settings']['theme_accent'] == 'forest'
        init_version = init_disp['display']['cookie_notice']['version']

        sess0 = req(guest, 'GET', '/api/session', 200)[0]
        assert sess0['theme_accent'] == 'forest'
        shell0, _ = req(guest, 'GET', '/', 200)
        assert 'data-accent="forest"' in shell0.decode('utf-8')

        # Save preset 'terracotta' -> persists & does NOT bump cookie consent version
        saved_t = req(admin, 'PATCH', '/api/manage/presentation', {'theme_accent': 'terracotta'}, 200)[0]
        assert saved_t['settings']['theme_accent'] == 'terracotta'
        assert saved_t['display']['cookie_notice']['version'] == init_version
        assert req(guest, 'GET', '/api/session', 200)[0]['theme_accent'] == 'terracotta'
        shell_t, _ = req(guest, 'GET', '/', 200)
        assert 'data-accent="terracotta"' in shell_t.decode('utf-8')

        # Reject invalid / low-contrast accents with 422
        for bad_accent in ['#ffff00', '#cccccc', '#ffffff', '#fff', 'neon-blue', 123, None]:
            req(admin, 'PATCH', '/api/manage/presentation', {'theme_accent': bad_accent}, 422)
        assert req(admin, 'GET', '/api/manage/presentation', 200)[0]['settings']['theme_accent'] == 'terracotta'

        # Accept valid high-contrast custom hex '#8B3A2B' (normalized to lowercase)
        saved_c = req(admin, 'PATCH', '/api/manage/presentation', {'theme_accent': '#8B3A2B'}, 200)[0]
        assert saved_c['settings']['theme_accent'] == '#8b3a2b'
        sess_c = req(guest, 'GET', '/api/session', 200)[0]
        assert sess_c['theme_accent'] == '#8b3a2b'
        shell_c, _ = req(guest, 'GET', '/', 200)
        shell_c_txt = shell_c.decode('utf-8')
        assert 'data-accent="custom"' in shell_c_txt
        assert '/api/theme.css?a=8b3a2b' in shell_c_txt

        css_raw, css_hdrs = req(guest, 'GET', '/api/theme.css?a=8b3a2b', 200)
        assert 'text/css' in css_hdrs.get('Content-Type', '')
        assert '--pg-accent:#8b3a2b' in css_raw.decode('utf-8')
        req(guest, 'GET', '/api/theme.css?a=ffff00', expected=422)
        req(guest, 'GET', '/api/theme.css?a=invalid', expected=400)

        # Restore default forest
        req(admin, 'PATCH', '/api/manage/presentation', {'theme_accent': 'forest'}, 200)

    # 6. Feature gate embed_widgets=false returns 403
    with h.server(features={'embed_widgets': False, 'share_links': True, 'albums': True}) as (base2, _):
        c2 = h.Client(base2)
        c2.session()
        req(c2, 'GET', '/embed/album/' + 'a' * 20, expected=403)
        req(c2, 'GET', '/embed/s/abcdef123456', expected=403)

    print('PASS: tests/v35-embed-theme.py')


if __name__ == '__main__':
    main()
