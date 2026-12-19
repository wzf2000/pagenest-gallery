#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v4.0 — Wave J:
1. Active Sessions & Device Control (/api/account/sessions*, /api/account/api-keys/revoke-all,
   HMAC storage, UA parsing, password-change revocation, CSRF 403, cross-user 404, media-expiry purge).
2. Non-Destructive Per-Share Dynamic Watermarks (tiled/corner/none, GD rendering, var_dir/cache/wm/,
   ETag/If-None-Match 304, allow_download=0 -> 403 on original, byte-for-byte original & medium immutability,
   validation 422, watermarks=false feature flag 403).
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def make_png(color: tuple[int, int, int], width: int = 360, height: int = 240) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def cookie_value(client: h.Client, name: str) -> str:
    for c in client.cookies:
        if c.name == name:
            return c.value
    return ''


def login_as(base: str, username: str, password: str, user_agent: str) -> h.Client:
    client = h.Client(base)
    client.session()
    status, data, _ = client.mutate('POST', '/api/auth/login', {
        'username': username,
        'password': password,
    }, headers={'User-Agent': user_agent})
    assert status == 200 and data.get('user'), (status, data)
    client.csrf = data['csrf']
    return client


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, resp_headers


def upload_image(client: h.Client, image: bytes, fields=None):
    status, body, _ = client.upload(image, fields)
    assert status == 201, (status, body)
    assert len(body['items']) == 1, body
    uploaded = body['items'][0]
    assert uploaded['width'] == 360 and uploaded['height'] == 240, uploaded
    return uploaded, body


def main() -> None:
    png_bytes = make_png((47, 111, 78), 360, 240)

    # ------------------------------------------------------------------
    # Part 1 & 2: Full features enabled
    # ------------------------------------------------------------------
    with h.server(features={
        'accounts': True,
        'albums': True,
        'uploads': True,
        'api_keys': True,
        'share_links': True,
        'watermarks': True,
    }) as (base, var_dir):
        var_path = Path(var_dir)
        db_path = var_path / 'gallery.sqlite'

        ua_mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        ua_win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0'
        ua_ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
        ua_linux = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'

        password = 'WaveJ-TestPassword-123!'
        client_a = h.Client(base)
        client_a.session()
        status, reg_a, _ = client_a.mutate('POST', '/api/auth/register', {
            'username': 'v40_owner',
            'email': 'v40_owner@example.test',
            'password': password,
        }, headers={'User-Agent': ua_mac})
        assert status == 201, (status, reg_a)
        client_a.csrf = reg_a['csrf']

        other = h.Client(base)
        other.session()
        status, reg_other, _ = other.mutate('POST', '/api/auth/register', {
            'username': 'v40_other',
            'email': 'v40_other@example.test',
            'password': password,
        }, headers={'User-Agent': ua_linux})
        assert status == 201, (status, reg_other)
        other.csrf = reg_other['csrf']

        # Dual login on same account
        client_b = login_as(base, 'v40_owner', password, ua_win)

        # Session ID must be hashed via HMAC, never stored plaintext
        raw_sid_a = cookie_value(client_a, 'gallery_session')
        raw_sid_b = cookie_value(client_b, 'gallery_session')
        assert raw_sid_a and raw_sid_b and raw_sid_a != raw_sid_b
        with sqlite3.connect(db_path) as db:
            hashes = [r[0] for r in db.execute('SELECT session_hash FROM user_sessions').fetchall()]
            assert raw_sid_a not in hashes and raw_sid_b not in hashes
            assert all(len(x) == 64 for x in hashes)

        sess_a, _ = req(client_a, 'GET', '/api/account/sessions')
        assert len(sess_a['items']) == 2, sess_a
        assert sess_a['items'][0]['is_current'] is True
        assert sum(1 for s in sess_a['items'] if s['is_current']) == 1
        assert all('session_hash' not in s for s in sess_a['items'])
        by_os = {s['os']: s for s in sess_a['items']}
        assert by_os['macOS']['browser'] == 'Chrome'
        assert by_os['Windows']['browser'] == 'Firefox'

        sid_a = sess_a['items'][0]['id']
        sid_b = sess_a['items'][1]['id']

        # Cross-user revoke -> 404
        req(other, 'DELETE', f'/api/account/sessions/{sid_a}', expected=404)

        # CSRF check -> 403
        bad_csrf = {'X-CSRF-Token': 'invalid-csrf-token'}
        req(client_a, 'DELETE', f'/api/account/sessions/{sid_b}', expected=403, headers=bad_csrf)
        req(client_a, 'POST', '/api/account/sessions/revoke-others', {}, expected=403, headers=bad_csrf)
        req(client_a, 'POST', '/api/account/api-keys/revoke-all', {}, expected=403, headers=bad_csrf)

        # Client A revokes Client B -> Client B immediately gets 401, Client A stays 200
        rev_one, _ = req(client_a, 'DELETE', f'/api/account/sessions/{sid_b}')
        assert rev_one['ok'] is True and rev_one['signed_out'] is False
        req(client_b, 'GET', '/api/account/sessions', expected=401)
        sess_after, _ = req(client_a, 'GET', '/api/account/sessions')
        assert len(sess_after['items']) == 1 and sess_after['items'][0]['id'] == sid_a

        # Multiple sessions -> revoke-others keeps only current device
        client_c = login_as(base, 'v40_owner', password, ua_ios)
        client_d = login_as(base, 'v40_owner', password, ua_linux)
        sess_multi, _ = req(client_a, 'GET', '/api/account/sessions')
        assert len(sess_multi['items']) == 3
        os_set = {s['os'] for s in sess_multi['items']}
        assert {'macOS', 'iOS', 'Linux'} <= os_set
        browsers = {s['os']: s['browser'] for s in sess_multi['items']}
        assert browsers['iOS'] == 'Safari' and browsers['Linux'] == 'Edge'

        rev_others, _ = req(client_a, 'POST', '/api/account/sessions/revoke-others', {})
        assert rev_others['ok'] is True and rev_others['revoked_count'] == 2, rev_others
        req(client_c, 'GET', '/api/account/sessions', expected=401)
        req(client_d, 'GET', '/api/account/sessions', expected=401)
        sess_solo, _ = req(client_a, 'GET', '/api/account/sessions')
        assert len(sess_solo['items']) == 1 and sess_solo['items'][0]['is_current'] is True

        # Revoke all API keys invalidates bearer token immediately
        k1, _ = req(client_a, 'POST', '/api/keys', {'name': 'Key 1'}, expected=201)
        k2, _ = req(client_a, 'POST', '/api/keys', {'name': 'Key 2'}, expected=201)
        sess_keys, _ = req(client_a, 'GET', '/api/account/sessions')
        assert sess_keys['active_api_keys_count'] == 2

        bearer_client = h.Client(base)
        st, _, _ = bearer_client.request('GET', '/api/keys', headers={'Authorization': f"Bearer {k1['key']}"})
        assert st == 200
        # Bearer tokens must NOT access browser-only session management endpoint
        st, _, _ = bearer_client.request('GET', '/api/account/sessions', headers={'Authorization': f"Bearer {k1['key']}"})
        assert st == 400

        rev_keys, _ = req(client_a, 'POST', '/api/account/api-keys/revoke-all', {})
        assert rev_keys['ok'] is True and rev_keys['revoked_count'] == 2, rev_keys
        st, _, _ = bearer_client.request('GET', '/api/keys', headers={'Authorization': f"Bearer {k1['key']}"})
        assert st == 401
        st, _, _ = bearer_client.request('GET', '/api/keys', headers={'Authorization': f"Bearer {k2['key']}"})
        assert st == 401
        sess_keys_after, _ = req(client_a, 'GET', '/api/account/sessions')
        assert sess_keys_after['active_api_keys_count'] == 0

        # Password change revokes other devices and keeps current device active
        client_e = login_as(base, 'v40_owner', password, ua_win)
        new_password = 'WaveJ-NewPassword-456!'
        pw_res, _ = req(client_a, 'POST', '/api/auth/password', {
            'current_password': password,
            'password': new_password,
            'revoke_keys': False,
        })
        client_a.csrf = pw_res['csrf']
        req(client_e, 'GET', '/api/account/sessions', expected=401)
        sess_after_pw, _ = req(client_a, 'GET', '/api/account/sessions')
        assert len(sess_after_pw['items']) == 1 and sess_after_pw['items'][0]['is_current'] is True

        # ------------------------------------------------------------------
        # Non-destructive per-share watermarks
        # ------------------------------------------------------------------
        img, _ = upload_image(client_a, png_bytes, {
            'title': 'Proof Target',
            'visibility': 'private',
            'deduplicate': 'false',
        })
        img_id = img['id']
        with sqlite3.connect(db_path) as db:
            db.row_factory = sqlite3.Row
            img_row = db.execute('SELECT original_path, medium_path FROM images WHERE id = ?', (img_id,)).fetchone()
        orig_file = var_path / 'media' / img_row['original_path']
        med_file = var_path / 'media' / img_row['medium_path']
        orig_sha_before = sha256_file(orig_file)
        med_sha_before = sha256_file(med_file)
        med_bytes_before = med_file.read_bytes()

        # Validation 422 checks
        req(client_a, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img_id,
            'watermark_mode': 'diagonal',
        }, expected=422)
        req(client_a, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img_id,
            'watermark_mode': 'tiled',
            'watermark_text': 'X' * 49,
        }, expected=422)

        # Create tiled watermark share with allow_download=False
        share_res, _ = req(client_a, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img_id,
            'label': 'Tiled Proof',
            'allow_download': False,
            'watermark_mode': 'tiled',
            'watermark_text': 'CLIENT PROOF',
        }, expected=201)
        share = share_res['share']
        share_id = share['id']
        token = share['token']
        assert share['watermark_mode'] == 'tiled' and share['watermark_text'] == 'CLIENT PROOF'

        listed, _ = req(client_a, 'GET', '/api/shares')
        found = next(s for s in listed['items'] if s['id'] == share_id)
        assert found['watermark_mode'] == 'tiled' and found['watermark_text'] == 'CLIENT PROOF'

        visitor = h.Client(base)
        visitor.session()
        st, v_payload, _ = visitor.request('GET', f'/api/s/{token}')
        assert st == 200 and v_payload['share']['watermark_mode'] == 'tiled'
        serialized = json.dumps(v_payload)
        assert str(var_path) not in serialized and img_row['original_path'] not in serialized and img_row['medium_path'] not in serialized

        # Fetch watermarked medium
        st, tiled_bytes, wm_headers = visitor.request('GET', f'/s/{token}/media/{img_id}/medium')
        assert st == 200, (st, tiled_bytes[:120])
        assert tiled_bytes != med_bytes_before, 'Watermarked medium must differ from raw medium'
        ctype = wm_headers.get('Content-Type', '')
        assert ctype in ('image/webp', 'image/png'), ctype
        assert wm_headers.get('X-Content-Type-Options') == 'nosniff'
        etag = wm_headers.get('ETag', '')
        assert etag, 'ETag header must be present on watermarked medium'
        cache_dir = var_path / 'cache' / 'wm'
        cached_files = [p for p in cache_dir.iterdir() if p.is_file() and not p.name.startswith('.')]
        assert len(cached_files) >= 1, 'Expected bounded cache file in var_dir/cache/wm/'

        # Conditional 304 check
        st304, body304, _ = visitor.request('GET', f'/s/{token}/media/{img_id}/medium', headers={'If-None-Match': etag})
        assert st304 == 304 and body304 == b'', (st304, len(body304))

        # allow_download=0 blocks /original -> 403
        st_orig, _, _ = visitor.request('GET', f'/s/{token}/media/{img_id}/original')
        assert st_orig == 403, st_orig

        # Original & medium bytes on disk must remain 100% immutable!
        assert sha256_file(orig_file) == orig_sha_before, 'Original file SHA-256 mutated!'
        assert sha256_file(med_file) == med_sha_before, 'Medium file SHA-256 mutated!'

        # Corner watermark mode
        upd_corner, _ = req(client_a, 'PATCH', f'/api/shares/{share_id}', {
            'watermark_mode': 'corner',
            'watermark_text': 'CORNER MARK',
        })
        assert upd_corner['share']['watermark_mode'] == 'corner'
        st_c, corner_bytes, _ = visitor.request('GET', f'/s/{token}/media/{img_id}/medium')
        assert st_c == 200 and corner_bytes != med_bytes_before and corner_bytes != tiled_bytes
        assert sha256_file(orig_file) == orig_sha_before
        assert sha256_file(med_file) == med_sha_before

        # None mode returns untouched medium bytes
        req(client_a, 'PATCH', f'/api/shares/{share_id}', {'watermark_mode': 'none'})
        st_n, none_bytes, _ = visitor.request('GET', f'/s/{token}/media/{img_id}/medium')
        assert st_n == 200 and none_bytes == med_bytes_before

        # ------------------------------------------------------------------
        # MediaExpiry cleanup of expired sessions & stale watermark cache
        # ------------------------------------------------------------------
        with sqlite3.connect(db_path) as db:
            db.execute(
                'INSERT INTO user_sessions (id, user_id, session_hash, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
                ('a' * 20, reg_a['user']['id'], '1' * 64, '127.0.0.1', 'OldBrowser', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z'),
            )
            db.execute(
                'INSERT INTO user_sessions (id, user_id, session_hash, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at) '
                'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                ('b' * 20, reg_a['user']['id'], '2' * 64, '127.0.0.1', 'RevokedBrowser', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z', '2020-01-05T00:00:00Z'),
            )
            db.commit()

        stale_wm = cache_dir / ('f' * 64 + '.png')
        stale_wm.write_bytes(b'stale-cache-placeholder')
        old_ts = time.time() - (20 * 86400)
        os.utime(stale_wm, (old_ts, old_ts))

        exp_env = dict(os.environ, APP_VAR_DIR=str(var_path), APP_STORAGE_DRIVER='local')
        for k in ('APP_STORAGE_PROFILES', 'APP_STORAGE_PROFILE'):
            exp_env.pop(k, None)

        dry = subprocess.run(['php', 'bin/media-expiry.php', '--dry-run'], cwd=h.ROOT, env=exp_env, capture_output=True, text=True, check=True)
        dry_json = json.loads(dry.stdout)
        assert dry_json['ok'] is True and dry_json['purged_sessions'] == 2 and dry_json['purged_watermark_cache'] == 1, dry_json
        assert stale_wm.exists()

        exe = subprocess.run(['php', 'bin/media-expiry.php', '--execute'], cwd=h.ROOT, env=exp_env, capture_output=True, text=True, check=True)
        exe_json = json.loads(exe.stdout)
        assert exe_json['ok'] is True and exe_json['purged_sessions'] == 2 and exe_json['purged_watermark_cache'] == 1, exe_json
        assert not stale_wm.exists()
        with sqlite3.connect(db_path) as db:
            remaining = db.execute("SELECT COUNT(*) FROM user_sessions WHERE id IN (?, ?)", ('a' * 20, 'b' * 20)).fetchone()[0]
            assert remaining == 0

    # ------------------------------------------------------------------
    # Part 3: Feature flag gating (watermarks=false -> 403 for non-none)
    # ------------------------------------------------------------------
    with h.server(features={
        'accounts': True,
        'uploads': True,
        'share_links': True,
        'watermarks': False,
    }) as (base2, _):
        owner2 = h.Client(base2)
        h.register(owner2, 'v40_wm_off')
        img2, _ = upload_image(owner2, png_bytes, {'title': 'No WM', 'visibility': 'private', 'deduplicate': 'false'})
        req(owner2, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img2['id'],
            'watermark_mode': 'tiled',
        }, expected=403)
        req(owner2, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img2['id'],
            'watermark_mode': 'corner',
        }, expected=403)
        ok_none, _ = req(owner2, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': img2['id'],
            'watermark_mode': 'none',
        }, expected=201)
        assert ok_none['share']['watermark_mode'] == 'none'

    print(json.dumps({'ok': True, 'suite': 'v40-sessions-watermarks'}))


if __name__ == '__main__':
    main()
