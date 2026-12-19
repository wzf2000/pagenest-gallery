#!/usr/bin/env python3
"""Integration test for PageNest Gallery v3 Phase 3:
1) Revocable multi-link share links (/s/:token, /api/shares*, passwords, allow_download=0, expiry/revocation, target isolation)
2) Scoped API tokens (upload/read/manage scopes, album_id pinning, expires_at 401, last_used_at/ip, legacy compatibility)
3) Encrypted async Webhooks + strict SSRF guard + APP_WEBHOOK_ALLOW_LOOPBACK=1 CLI delivery worker & HMAC/Feishu/Telegram/Discord
4) Feature flag gates (share_links=false, webhooks=false).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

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


def raw_http(method: str, url: str, body: bytes | None = None, headers: dict[str, str] | None = None):
    request = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=15) as resp:
            raw = resp.read()
            ctype = resp.headers.get('Content-Type', '')
            parsed = json.loads(raw.decode('utf-8')) if 'application/json' in ctype else raw
            return resp.status, parsed, dict(resp.headers.items())
    except urllib.error.HTTPError as err:
        raw = err.read()
        ctype = err.headers.get('Content-Type', '')
        try:
            parsed = json.loads(raw.decode('utf-8')) if 'application/json' in ctype else raw
        except Exception:
            parsed = raw
        return err.code, parsed, dict(err.headers.items())


def bearer_json(base: str, method: str, path: str, token: str, payload=None, expected=200, use_x_api_key: bool = False):
    headers = {'Accept': 'application/json'}
    if use_x_api_key:
        headers['X-API-Key'] = token
    else:
        headers['Authorization'] = f'Bearer {token}'
    body = None
    if payload is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(payload).encode('utf-8')
    st, data, hdrs = raw_http(method, base + path, body=body, headers=headers)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'{method} {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def bearer_upload(base: str, path: str, token: str, image_bytes: bytes, fields: dict[str, str] | None = None,
                  file_field: str = 'files[]', expected=201, use_x_api_key: bool = False):
    boundary = '----PageNestPhase3Boundary7e12a'
    chunks: list[bytes] = []
    for k, v in (fields or {}).items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode('utf-8')
        )
    chunks.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="sample.png"\r\n'
        f'Content-Type: image/png\r\n\r\n'.encode('utf-8') + image_bytes + b'\r\n'
    )
    chunks.append(f'--{boundary}--\r\n'.encode('utf-8'))
    headers = {
        'Content-Type': f'multipart/form-data; boundary={boundary}',
        'Accept': 'application/json',
    }
    if use_x_api_key:
        headers['X-API-Key'] = token
    else:
        headers['Authorization'] = f'Bearer {token}'
    st, data, hdrs = raw_http('POST', base + path, body=b''.join(chunks), headers=headers)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'UPLOAD {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'UPLOAD {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def make_png(color: tuple[int, int, int], width: int = 64, height: int = 48) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def promote_user(var_dir: Path, user_id: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE id = ?', (role, user_id))
        db.commit()


def test_shares_and_scoped_keys_and_ssrf() -> None:
    os.environ.pop('APP_WEBHOOK_ALLOW_LOOPBACK', None)
    png_a = make_png((40, 120, 90))
    png_b = make_png((180, 90, 60))

    with h.server() as (base, var_dir):
        alice = h.Client(base)
        bob = h.Client(base)
        admin = h.Client(base)
        guest1 = h.Client(base)
        guest2 = h.Client(base)

        alice_user = h.register(alice, 'p3_alice')
        bob_user = h.register(bob, 'p3_bob')
        admin_user = h.register(admin, 'p3_admin')
        promote_user(var_dir, admin_user['id'], 'admin')
        admin.session()
        guest1.session()
        guest2.session()

        # Upload Alice private & album media, plus Bob private media
        st, up1, _ = alice.upload(png_a, {'title': 'Client Master Frame', 'visibility': 'private'}, filename='master.png')
        assert st == 201, (st, up1)
        priv_img = up1['items'][0]

        alb_res, _ = req(alice, 'POST', '/api/albums', {'title': 'Private Delivery Set', 'visibility': 'private'}, expected=201)
        priv_alb = alb_res['album']
        st, up2, _ = alice.upload(png_a, {'title': 'Album Shot One', 'visibility': 'private', 'album_id': priv_alb['id']}, filename='shot1.png')
        assert st == 201, (st, up2)
        shot1 = up2['items'][0]
        st, up3, _ = alice.upload(png_b, {'title': 'Album Shot Two', 'visibility': 'public', 'album_id': priv_alb['id']}, filename='shot2.png')
        assert st == 201, (st, up3)
        shot2 = up3['items'][0]
        st, up_other, _ = alice.upload(png_b, {'title': 'Unrelated Private', 'visibility': 'private'}, filename='other.png')
        assert st == 201, (st, up_other)
        unrelated_img = up_other['items'][0]

        st, bob_up, _ = bob.upload(png_b, {'title': 'Bob Secret', 'visibility': 'private'}, filename='bob.png')
        assert st == 201, (st, bob_up)
        bob_img = bob_up['items'][0]

        # ------------------------------------------------------------------
        # 1. Revocable Multi-Link Share Links
        # ------------------------------------------------------------------
        req(bob, 'POST', '/api/shares', {'target_type': 'image', 'target_id': priv_img['id']}, expected=404)

        s_a_res, _ = req(alice, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': priv_img['id'],
            'label': 'Client Preview Pass',
            'password': 'secret-preview-2026',
            'allow_download': False,
        }, expected=201)
        share_a = s_a_res['share']

        s_b_res, _ = req(alice, 'POST', '/api/shares', {
            'target_type': 'image',
            'target_id': priv_img['id'],
            'label': 'Print Raw Download',
            'allow_download': True,
            'expires_at': 14,
        }, expected=201)
        share_b = s_b_res['share']
        assert share_a['token'] != share_b['token']
        assert share_a['has_password'] is True and share_a['allow_download'] is False
        assert share_b['has_password'] is False and share_b['allow_download'] is True and share_b['expires_at'] is not None

        listed, _ = req(alice, 'GET', f"/api/shares?target_type=image&target_id={priv_img['id']}")
        assert {item['id'] for item in listed['items']} == {share_a['id'], share_b['id']}

        # Locked share returns zero target/image/owner leaks
        locked_payload, locked_hdrs = req(guest1, 'GET', f"/api/s/{share_a['token']}")
        assert locked_payload['locked'] is True
        assert locked_payload['items'] == [] and locked_payload['target'] is None
        dumped_locked = json.dumps(locked_payload)
        assert priv_img['id'] not in dumped_locked and 'p3_alice' not in dumped_locked
        assert 'noindex' in locked_hdrs.get('X-Robots-Tag', '')

        # Media stream blocked until unlocked
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/original", expected=403)
        # Wrong password rejected
        req(guest1, 'POST', f"/api/s/{share_a['token']}/unlock", {'password': 'wrong'}, expected=403)
        # Correct password unlocks session & increments view_count on fetch
        unlock_res, _ = req(guest1, 'POST', f"/api/s/{share_a['token']}/unlock", {'password': 'secret-preview-2026'})
        assert unlock_res['ok'] is True and unlock_res['locked'] is False

        unlocked_payload, _ = req(guest1, 'GET', f"/api/s/{share_a['token']}")
        assert unlocked_payload['locked'] is False
        assert unlocked_payload['share']['view_count'] == 1
        assert unlocked_payload['share']['last_viewed_at'] is not None
        assert unlocked_payload['items'][0]['download_url'] is None
        assert unlocked_payload['items'][0]['url'].startswith(base + f"/s/{share_a['token']}/media/{priv_img['id']}/medium")

        # allow_download=0 blocks /original (403) and ?download=1 (403), allows /medium & /thumb (200)
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/original", expected=403)
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/original?download=1", expected=403)
        raw_img_bytes, stream_hdrs = req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/medium")
        assert len(raw_img_bytes) > 0 and 'no-store' in stream_hdrs.get('Cache-Control', '')
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/thumb", expected=200)

        # Cross-image / unrelated-image confinement within token
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{unrelated_img['id']}/original", expected=404)
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{bob_img['id']}/original", expected=404)

        # Link B works independently for guest2 without password and allows download=1
        b_payload, _ = req(guest2, 'GET', f"/api/s/{share_b['token']}")
        assert b_payload['locked'] is False and b_payload['share']['allow_download'] is True
        dl_bytes, dl_hdrs = req(guest2, 'GET', f"/s/{share_b['token']}/media/{priv_img['id']}/original?download=1")
        assert len(dl_bytes) > 0 and 'attachment;' in dl_hdrs.get('Content-Disposition', '')
        assert 'no-store' in dl_hdrs.get('Cache-Control', '')

        # Revoke Link A -> immediately 410 for guest1; Link B remains active!
        req(bob, 'PATCH', f"/api/shares/{share_a['id']}", {'revoked': True}, expected=404)
        revoked_a, _ = req(alice, 'PATCH', f"/api/shares/{share_a['id']}", {'revoked': True})
        assert revoked_a['share']['revoked'] is True
        req(guest1, 'GET', f"/api/s/{share_a['token']}", expected=(404, 410))
        req(guest1, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/original", expected=(404, 410))
        req(guest2, 'GET', f"/api/s/{share_b['token']}", expected=200)

        # Restore Link A + clear password + allow download -> works for fresh guest
        restored_a, _ = req(alice, 'PATCH', f"/api/shares/{share_a['id']}", {
            'revoked': False,
            'clear_password': True,
            'allow_download': True,
            'label': 'Updated Public Pass',
        })
        assert restored_a['share']['revoked'] is False and restored_a['share']['has_password'] is False
        req(alice, 'PATCH', f"/api/shares/{share_b['id']}", {'label': 'Open Download Renamed'})
        req(guest2, 'GET', f"/api/s/{share_a['token']}", expected=200)

        # Soft-delete target image -> share fails immediately; restore -> works again
        req(alice, 'DELETE', f"/api/images/{priv_img['id']}")
        req(guest2, 'GET', f"/api/s/{share_b['token']}", expected=(404, 410))
        req(guest2, 'GET', f"/s/{share_b['token']}/media/{priv_img['id']}/original", expected=(404, 410))
        req(alice, 'POST', '/api/trash/restore', {'ids': [priv_img['id']]})
        req(guest2, 'GET', f"/api/s/{share_b['token']}", expected=200)

        # Expired share returns 410 immediately
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            db.execute("UPDATE share_links SET expires_at = '2020-01-01T00:00:00Z' WHERE id = ?", (share_a['id'],))
            db.commit()
        req(guest2, 'GET', f"/api/s/{share_a['token']}", expected=(404, 410))
        req(guest2, 'GET', f"/s/{share_a['token']}/media/{priv_img['id']}/original", expected=(404, 410))

        # Album multi-image share & containment + SPA /s/:token route
        alb_share_res, _ = req(alice, 'POST', '/api/shares', {
            'target_type': 'album',
            'target_id': priv_alb['id'],
            'label': 'Wedding Album Share',
        }, expected=201)
        alb_share = alb_share_res['share']
        st_spa, html_spa, _ = raw_http('GET', f"{base}/s/{alb_share['token']}")
        assert st_spa == 200 and b'id="view"' in html_spa, (st_spa, html_spa[:200])

        alb_payload, _ = req(guest2, 'GET', f"/api/s/{alb_share['token']}")
        assert alb_payload['locked'] is False and alb_payload['album']['title'] == 'Private Delivery Set'
        alb_item_ids = {row['id'] for row in alb_payload['items']}
        assert alb_item_ids == {shot1['id'], shot2['id']}, alb_item_ids
        assert unrelated_img['id'] not in alb_item_ids
        req(guest2, 'GET', f"/s/{alb_share['token']}/media/{shot1['id']}/thumb", expected=200)
        req(guest2, 'GET', f"/s/{alb_share['token']}/media/{unrelated_img['id']}/original", expected=404)

        # Delete Link A cleanly
        req(alice, 'DELETE', f"/api/shares/{share_a['id']}")
        listed_after_del, _ = req(alice, 'GET', f"/api/shares?target_type=image&target_id={priv_img['id']}")
        assert [row['id'] for row in listed_after_del['items']] == [share_b['id']]

        # ------------------------------------------------------------------
        # 2. Scoped API Tokens
        # ------------------------------------------------------------------
        dest_alb = req(alice, 'POST', '/api/albums', {'title': 'Scoped Upload Target', 'visibility': 'private'}, expected=201)[0]['album']
        other_alb = req(alice, 'POST', '/api/albums', {'title': 'Other Album', 'visibility': 'private'}, expected=201)[0]['album']

        # Invalid album_id belonging to Bob or invalid scope rejected
        bob_alb = req(bob, 'POST', '/api/albums', {'title': 'Bob Alb', 'visibility': 'private'}, expected=201)[0]['album']
        req(alice, 'POST', '/api/keys', {'name': 'bad-album', 'album_id': bob_alb['id']}, expected=404)
        req(alice, 'POST', '/api/keys', {'name': 'bad-scope', 'scopes': ['admin']}, expected=422)
        req(alice, 'POST', '/api/keys', {'name': 'empty-scope', 'scopes': []}, expected=422)

        # Legacy key -> defaults to ['upload', 'read', 'manage'], unbound, permanent
        legacy_key = req(alice, 'POST', '/api/keys', {'name': 'legacy-default'}, expected=201)[0]
        assert legacy_key['scopes'] == ['upload', 'read', 'manage']
        assert legacy_key['album_id'] is None and legacy_key['expires_at'] is None

        # Upload-only + album pinned key
        up_key = req(alice, 'POST', '/api/keys', {
            'name': 'upload-only-pinned',
            'scopes': ['upload'],
            'album_id': dest_alb['id'],
            'expires_days': 7,
        }, expected=201)[0]
        assert up_key['scopes'] == ['upload'] and up_key['album_id'] == dest_alb['id'] and up_key['expires_at'] is not None

        # Read-only key
        read_key = req(alice, 'POST', '/api/keys', {'name': 'read-only', 'scopes': ['read']}, expected=201)[0]
        # Manage-only key
        manage_key = req(alice, 'POST', '/api/keys', {'name': 'manage-only', 'scopes': ['manage']}, expected=201)[0]

        # Upload-only key enforces upload + album_id pinning, blocks read/manage
        up_auto, _ = bearer_upload(base, '/api/images', up_key['key'], png_a, {'title': 'Auto Pinned', 'visibility': 'private'})
        pinned_img = up_auto['items'][0]
        assert pinned_img['album_id'] == dest_alb['id']

        bearer_upload(base, '/api/images', up_key['key'], png_b, {'title': 'Cross Album', 'album_id': other_alb['id']}, expected=403)
        bearer_upload(base, '/api/1/upload', up_key['key'], png_a, {'format': 'json'}, file_field='source', expected=200, use_x_api_key=True)
        bearer_upload(base, '/api/1/upload', up_key['key'], png_a, {'format': 'json', 'album_id': other_alb['id']}, file_field='source', expected=403, use_x_api_key=True)

        # Chunked upload respects album_id pinning too
        chunk_sha = hashlib.sha256(png_a).hexdigest()
        bearer_json(base, 'POST', '/api/uploads', up_key['key'], {
            'filename': 'chunk_bad.png', 'size': len(png_a), 'sha256': chunk_sha,
            'fields': {'album_id': other_alb['id']},
        }, expected=403)
        chunk_init, _ = bearer_json(base, 'POST', '/api/uploads', up_key['key'], {
            'filename': 'chunk_ok.png', 'size': len(png_a), 'sha256': chunk_sha,
            'fields': {'visibility': 'private'},
        }, expected=201)
        st_put, _, _ = raw_http(
            'PUT',
            f"{base}/api/uploads/{chunk_init['upload']['id']}/chunks/1",
            body=png_a,
            headers={'Authorization': f"Bearer {up_key['key']}", 'Content-Type': 'application/octet-stream'},
        )
        assert st_put == 200
        chunk_done, _ = bearer_json(base, 'POST', f"/api/uploads/{chunk_init['upload']['id']}/complete", up_key['key'], {}, expected=201)
        assert chunk_done['items'][0]['album_id'] == dest_alb['id']

        bearer_json(base, 'GET', '/api/images?scope=mine', up_key['key'], expected=403)
        bearer_json(base, 'GET', '/api/albums?scope=mine', up_key['key'], expected=403)
        bearer_json(base, 'GET', '/api/search?q=Auto', up_key['key'], expected=403)
        bearer_json(base, 'GET', '/api/timeline?scope=mine', up_key['key'], expected=403)
        bearer_json(base, 'POST', '/api/albums', up_key['key'], {'title': 'Nope'}, expected=403)
        bearer_json(base, 'PATCH', f"/api/images/{pinned_img['id']}", up_key['key'], {'title': 'Nope'}, expected=403)
        bearer_json(base, 'DELETE', f"/api/images/{pinned_img['id']}", up_key['key'], {}, expected=403)
        bearer_json(base, 'POST', '/api/shares', up_key['key'], {'target_type': 'image', 'target_id': pinned_img['id']}, expected=403)
        bearer_json(base, 'POST', '/api/keys', up_key['key'], {'name': 'escalate'}, expected=403)

        # Read-only key enforces read, blocks upload/manage
        read_imgs, _ = bearer_json(base, 'GET', '/api/images?scope=mine', read_key['key'], expected=200)
        assert pinned_img['id'] in {r['id'] for r in read_imgs['items']}
        bearer_json(base, 'GET', '/api/albums?scope=mine', read_key['key'], expected=200)
        bearer_json(base, 'GET', '/api/shares', read_key['key'], expected=200)
        bearer_upload(base, '/api/images', read_key['key'], png_a, {}, expected=403)
        bearer_upload(base, '/api/1/upload', read_key['key'], png_a, {'format': 'json'}, file_field='source', expected=403, use_x_api_key=True)
        bearer_json(base, 'POST', '/api/albums', read_key['key'], {'title': 'Nope'}, expected=403)
        bearer_json(base, 'POST', '/api/shares', read_key['key'], {'target_type': 'image', 'target_id': pinned_img['id']}, expected=403)

        # Manage-only key allows manage writes & shares, blocks read/upload & key privilege escalation
        bearer_upload(base, '/api/images', manage_key['key'], png_a, {}, expected=403)
        bearer_json(base, 'GET', '/api/images?scope=mine', manage_key['key'], expected=403)
        created_via_manage, _ = bearer_json(base, 'POST', '/api/shares', manage_key['key'], {
            'target_type': 'image',
            'target_id': pinned_img['id'],
            'label': 'Created via Manage Key',
        }, expected=201)
        assert created_via_manage['share']['target_id'] == pinned_img['id']
        # Anti-escalation: manage-only cannot mint upload/read scopes
        bearer_json(base, 'POST', '/api/keys', {'name': 'escalate', 'scopes': ['upload', 'manage']}, manage_key['key'], expected=403) if False else None
        st_esc, _, _ = raw_http(
            'POST',
            base + '/api/keys',
            body=json.dumps({'name': 'escalate', 'scopes': ['upload', 'manage']}).encode('utf-8'),
            headers={'Authorization': f"Bearer {manage_key['key']}", 'Content-Type': 'application/json'},
        )
        assert st_esc == 403, st_esc

        # Legacy key still has full permissions
        bearer_json(base, 'GET', '/api/images?scope=mine', legacy_key['key'], expected=200)
        bearer_upload(base, '/api/images', legacy_key['key'], png_b, {'title': 'Legacy Upload', 'visibility': 'private'}, expected=201)
        bearer_json(base, 'POST', '/api/albums', legacy_key['key'], {'title': 'Legacy Album'}, expected=201)

        # GET /api/keys shows metadata, last_used_at, last_used_ip
        keys_list, _ = req(alice, 'GET', '/api/keys')
        by_id = {k['id']: k for k in keys_list['items']}
        assert by_id[up_key['id']]['album_title'] == 'Scoped Upload Target'
        assert by_id[up_key['id']]['last_used_at'] is not None and by_id[up_key['id']]['last_used_ip'] == '127.0.0.1'
        assert by_id[up_key['id']]['expired'] is False

        # Expired key returns 401
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            db.execute("UPDATE api_keys SET expires_at = '2020-01-01T00:00:00Z' WHERE id = ?", (read_key['id'],))
            db.commit()
        bearer_json(base, 'GET', '/api/images?scope=mine', read_key['key'], expected=401)
        keys_list_after, _ = req(alice, 'GET', '/api/keys')
        assert next(k for k in keys_list_after['items'] if k['id'] == read_key['id'])['expired'] is True

        # ------------------------------------------------------------------
        # 3A. Webhook ACL, Encryption, & Strict Default SSRF Rejection
        # ------------------------------------------------------------------
        req(alice, 'GET', '/api/manage/webhooks', expected=403)
        req(bob, 'POST', '/api/manage/webhooks', {'name': 'x', 'provider': 'custom', 'url': 'https://example.org/h', 'events': ['image.uploaded']}, expected=403)

        # SSRF blocked by default (APP_WEBHOOK_ALLOW_LOOPBACK unset)
        for bad_url in (
            'http://127.0.0.1:9999/hook',
            'http://localhost/hook',
            'http://169.254.169.254/latest/meta-data',
            'http://10.0.0.5/hook',
            'http://192.168.1.10/hook',
            'http://[::1]/hook',
            'file:///etc/passwd',
            'https://user:pass@example.org/hook',
        ):
            req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Blocked SSRF',
                'provider': 'custom',
                'url': bad_url,
                'events': ['image.uploaded'],
            }, expected=422)

        # Valid public HTTPS URL -> stored encrypted & masked on read
        wh_created, _ = req(admin, 'POST', '/api/manage/webhooks', {
            'name': 'Encrypted Public Hook',
            'provider': 'custom',
            'url': 'https://hooks.example.org/ingest/super-secret-path-1234',
            'secret': 'webhook-hmac-secret-999',
            'events': ['image.uploaded', 'share.created'],
            'enabled': True,
        }, expected=201)
        hook_view = wh_created['webhook']
        assert hook_view['has_secret'] is True
        assert 'secret' not in hook_view
        assert 'super-secret-path-1234' not in json.dumps(hook_view)
        assert 'webhook-hmac-secret-999' not in json.dumps(hook_view)

        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            cipher_row = db.execute('SELECT url_cipher, secret_cipher FROM webhooks WHERE id = ?', (hook_view['id'],)).fetchone()
            assert cipher_row is not None
            assert 'hooks.example.org' not in cipher_row[0]
            assert 'webhook-hmac-secret-999' not in cipher_row[1]

        # Check AuditLog recorded share & webhook actions
        audit_rows, _ = req(admin, 'GET', '/api/manage/audit?per_page=50')
        actions = {row['action'] for row in audit_rows['items']}
        for required_action in ('share.create', 'share.revoke', 'share.restore', 'share.update', 'share.delete', 'webhook.create'):
            assert required_action in actions, (required_action, actions)


def test_webhook_loopback_delivery() -> None:
    received: list[dict] = []
    lock = threading.Lock()

    class MockHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(length)
            with lock:
                received.append({
                    'path': self.path,
                    'headers': {k.lower(): v for k, v in self.headers.items()},
                    'raw': raw,
                })
            if self.path.startswith('/fail'):
                self.send_response(500)
                self.end_headers()
                self.wfile.write(b'error')
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'ok')

        def log_message(self, format, *args):
            return

    mock_srv = ThreadingHTTPServer(('127.0.0.1', 0), MockHandler)
    mock_port = mock_srv.server_address[1]
    mock_thread = threading.Thread(target=mock_srv.serve_forever, daemon=True)
    mock_thread.start()

    prev_loopback = os.environ.get('APP_WEBHOOK_ALLOW_LOOPBACK')
    os.environ['APP_WEBHOOK_ALLOW_LOOPBACK'] = '1'
    png_sample = make_png((60, 140, 100))

    try:
        with h.server() as (base, var_dir):
            admin = h.Client(base)
            alice = h.Client(base)
            admin_user = h.register(admin, 'wh_admin')
            alice_user = h.register(alice, 'wh_alice')
            promote_user(var_dir, admin_user['id'], 'admin')
            admin.session()

            mock_base = f'http://127.0.0.1:{mock_port}'
            custom_secret = 'hmac-test-secret-phase3'
            feishu_secret = 'feishu-bot-secret-phase3'

            wh_custom = req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Custom Signed',
                'provider': 'custom',
                'url': f'{mock_base}/ok/custom',
                'secret': custom_secret,
                'events': ['image.uploaded', 'image.deleted', 'image.moderated', 'share.created', 'quota.warning'],
            }, expected=201)[0]['webhook']
            req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Feishu Bot',
                'provider': 'feishu',
                'url': f'{mock_base}/ok/feishu',
                'secret': feishu_secret,
                'events': ['image.uploaded'],
            }, expected=201)
            req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Telegram Bot',
                'provider': 'telegram',
                'url': f'{mock_base}/ok/telegram?chat_id=-100999',
                'events': ['image.uploaded'],
            }, expected=201)
            req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Discord Hook',
                'provider': 'discord',
                'url': f'{mock_base}/ok/discord',
                'events': ['image.uploaded'],
            }, expected=201)
            wh_fail = req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Failing Hook',
                'provider': 'custom',
                'url': f'{mock_base}/fail',
                'events': ['share.created'],
            }, expected=201)[0]['webhook']

            # Set tight quota on Alice so upload emits both image.uploaded & quota.warning!
            req(admin, 'PATCH', f"/api/manage/users/{alice_user['id']}/quota", {'quota_bytes': len(png_sample) + 5})

            # Trigger events (must queue asynchronously, mock server stays empty before CLI worker!)
            req(admin, 'POST', f"/api/manage/webhooks/{wh_custom['id']}/test", {}, expected=201)
            st, up, _ = alice.upload(png_sample, {'title': 'Webhook Subject', 'visibility': 'public'}, filename='wh.png')
            assert st == 201, (st, up)
            img_id = up['items'][0]['id']

            req(alice, 'POST', '/api/shares', {'target_type': 'image', 'target_id': img_id, 'label': 'WH Share'}, expected=201)
            req(admin, 'POST', '/api/manage/images/moderate', {'ids': [img_id], 'action': 'reject'})
            req(alice, 'DELETE', f'/api/images/{img_id}')
            req(alice, 'DELETE', f'/api/trash/{img_id}')

            assert len(received) == 0, f'Expected async outbox before CLI worker, got {received}'

            deliv_list, _ = req(admin, 'GET', '/api/manage/webhooks/deliveries?state=pending&per_page=50')
            assert deliv_list['total'] >= 10

            # Dry-run CLI worker writes nothing & hits nothing
            cli_env = dict(os.environ)
            cli_env['APP_WEBHOOK_ALLOW_LOOPBACK'] = '1'
            dry = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/webhook-deliver.php'), f'--var={var_dir}', '--dry-run'],
                text=True,
                env=cli_env,
            ))
            assert dry['ok'] is True and dry['mode'] == 'dry-run' and dry['writes_performed'] is False and dry['due'] >= 10
            assert len(received) == 0

            # Execute CLI worker
            exec_res = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/webhook-deliver.php'), f'--var={var_dir}', '--limit=50'],
                text=True,
                env=cli_env,
            ))
            assert exec_res['ok'] is True and exec_res['sent'] >= 9 and exec_res['retried'] == 1, exec_res

            with lock:
                by_path = {}
                for item in received:
                    by_path.setdefault(item['path'], []).append(item)

            # Verify Custom HMAC-SHA256 & events
            custom_msgs = by_path.get('/ok/custom', [])
            events_seen = {m['headers'].get('x-pagenest-event') for m in custom_msgs}
            for ev in ('webhook.test', 'image.uploaded', 'quota.warning', 'share.created', 'image.moderated', 'image.deleted'):
                assert ev in events_seen, (ev, events_seen)
            for m in custom_msgs:
                ts = m['headers']['x-pagenest-timestamp']
                sig_hdr = m['headers']['x-pagenest-signature-256']
                expected_sig = 'sha256=' + hmac.new(
                    custom_secret.encode('utf-8'),
                    (ts + '.').encode('utf-8') + m['raw'],
                    hashlib.sha256,
                ).hexdigest()
                assert hmac.compare_digest(sig_hdr, expected_sig), (sig_hdr, expected_sig)

            # Verify Feishu card & signature
            feishu_msgs = by_path.get('/ok/feishu', [])
            assert len(feishu_msgs) == 1
            f_json = json.loads(feishu_msgs[0]['raw'].decode('utf-8'))
            assert f_json['msg_type'] == 'interactive' and 'card' in f_json
            expected_f_sign = base64.b64encode(
                hmac.new((f_json['timestamp'] + '\n' + feishu_secret).encode('utf-8'), b'', hashlib.sha256).digest()
            ).decode('ascii')
            assert hmac.compare_digest(f_json['sign'], expected_f_sign)

            # Verify Telegram & Discord
            tg_json = json.loads(by_path['/ok/telegram?chat_id=-100999'][0]['raw'].decode('utf-8'))
            assert tg_json['parse_mode'] == 'HTML' and tg_json['chat_id'] == '-100999'
            dc_json = json.loads(by_path['/ok/discord'][0]['raw'].decode('utf-8'))
            assert 'embeds' in dc_json and len(dc_json['embeds']) == 1

            # Verify failing webhook retry backoff -> terminal failed at attempt 5
            fail_delivs, _ = req(admin, 'GET', f"/api/manage/webhooks/deliveries?webhook_id={wh_fail['id']}")
            fail_id = fail_delivs['items'][0]['id']
            assert fail_delivs['items'][0]['state'] == 'pending' and fail_delivs['items'][0]['attempts'] == 1
            for expected_attempt in (2, 3, 4, 5):
                with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                    db.execute("UPDATE webhook_deliveries SET next_attempt_at = '2020-01-01T00:00:00Z' WHERE id = ?", (fail_id,))
                    db.commit()
                subprocess.check_output(
                    ['php', str(h.ROOT / 'bin/webhook-deliver.php'), f'--var={var_dir}', '--limit=10'],
                    text=True,
                    env=cli_env,
                )
                row_check = req(admin, 'GET', f"/api/manage/webhooks/deliveries?webhook_id={wh_fail['id']}")[0]['items'][0]
                assert row_check['attempts'] == expected_attempt
                if expected_attempt < 5:
                    assert row_check['state'] == 'pending'
                else:
                    assert row_check['state'] == 'failed'
    finally:
        mock_srv.shutdown()
        mock_srv.server_close()
        if prev_loopback is None:
            os.environ.pop('APP_WEBHOOK_ALLOW_LOOPBACK', None)
        else:
            os.environ['APP_WEBHOOK_ALLOW_LOOPBACK'] = prev_loopback


def test_feature_gates() -> None:
    with h.server(features={'share_links': False, 'webhooks': False}) as (base, var_dir):
        admin = h.Client(base)
        u = h.register(admin, 'gate_admin')
        promote_user(var_dir, u['id'], 'admin')
        admin.session()
        req(admin, 'GET', '/api/shares', expected=403)
        req(admin, 'GET', '/api/s/anytoken1234', expected=403)
        req(admin, 'POST', '/api/s/anytoken1234/unlock', {'password': 'x'}, expected=403)
        req(admin, 'GET', '/s/anytoken1234/media/' + 'a' * 20 + '/original', expected=403)
        req(admin, 'GET', '/api/manage/webhooks', expected=403)
        req(admin, 'GET', '/api/manage/webhooks/deliveries', expected=403)

        worker_off = json.loads(subprocess.check_output(
            ['php', str(h.ROOT / 'bin/webhook-deliver.php'), f'--var={var_dir}'],
            text=True,
            env={**os.environ, 'APP_FEATURES': json.dumps({'share_links': False, 'webhooks': False})},
        ))
        assert worker_off['ok'] is True and worker_off['enabled'] is False


def main() -> None:
    test_shares_and_scoped_keys_and_ssrf()
    test_webhook_loopback_delivery()
    test_feature_gates()
    print(json.dumps({
        'ok': True,
        'share_links_verified': True,
        'scoped_api_keys_verified': True,
        'webhooks_ssrf_hmac_providers_verified': True,
        'feature_gates_verified': True,
    }))


if __name__ == '__main__':
    main()
