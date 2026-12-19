#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.2 — Wave B:
1) Video custom poster frame extraction (POST /api/images/:id/video-poster)
   - 2s synthetic red->blue MP4 via /usr/bin/ffmpeg
   - Initial thumb is red; poster_at=1.4 updates thumb/medium to blue
   - Conditional If-None-Match with old ETag returns 200 (not stale 304)
   - Admin can update another user's video poster (poster_at=0.2 -> red)
   - Auth/ACL checks: guest 401, non-owner 404/403, soft-deleted 404, video_uploads=false 403
   - Validation checks: negative/over-duration/non-numeric/bool poster_at & static PNG -> 422
   - AuditLog records image.video_poster and superseded derivatives are cleaned up.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import urllib.parse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


FFMPEG = Path('/usr/bin/ffmpeg')
FFPROBE = Path('/usr/bin/ffprobe')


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


def make_png(color: tuple[int, int, int], width: int = 320, height: int = 180) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def sample_center_rgb(img_bytes: bytes, tmp_dir: Path, name: str) -> tuple[int, int, int]:
    path = tmp_dir / name
    path.write_bytes(img_bytes)
    out = subprocess.check_output([
        'php', '-r',
        '$im=@imagecreatefromstring(file_get_contents($argv[1]));'
        'if(!$im){fwrite(STDERR,"decode failed\n");exit(2);}'
        '$c=imagecolorat($im,intdiv(imagesx($im),2),intdiv(imagesy($im),2));'
        'echo json_encode([($c>>16)&255,($c>>8)&255,$c&255]);',
        str(path),
    ], text=True).strip()
    r, g, b = json.loads(out)
    return int(r), int(g), int(b)


def make_red_blue_mp4(dest: Path) -> None:
    subprocess.run([
        str(FFMPEG), '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=1',
        '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10:d=1',
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
        '-map', '[v]', '-an', '-c:v', 'libx264', '-threads', '1',
        '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-y', str(dest),
    ], check=True, timeout=25, capture_output=True)


def promote_user(var_dir: Path, user_id: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE id = ?', (role, user_id))
        db.commit()


def test_video_poster() -> None:
    if not (FFMPEG.exists() and os.access(FFMPEG, os.X_OK) and FFPROBE.exists() and os.access(FFPROBE, os.X_OK)):
        print(json.dumps({'ok': True, 'skipped': True, 'reason': '/usr/bin/ffmpeg or /usr/bin/ffprobe not present'}))
        return

    with tempfile.TemporaryDirectory(prefix='gallery-v32-video-') as tmp:
        tmp_dir = Path(tmp)
        mp4_path = tmp_dir / 'red-blue.mp4'
        make_red_blue_mp4(mp4_path)
        mp4_bytes = mp4_path.read_bytes()
        png_bytes = make_png((30, 140, 90))

        with h.server(features={'trash': True, 'video_uploads': True}) as (base, var_dir):
            alice = h.Client(base)
            bob = h.Client(base)
            admin = h.Client(base)
            guest = h.Client(base)

            h.register(alice, 'wb_alice')
            h.register(bob, 'wb_bob')
            admin_user = h.register(admin, 'wb_admin')
            promote_user(var_dir, admin_user['id'], 'admin')
            admin.session()
            guest.session()

            st, up_vid, _ = alice.upload(mp4_bytes, {'title': 'Red Blue Video', 'visibility': 'public'}, filename='red-blue.mp4')
            assert st == 201, (st, up_vid)
            video = up_vid['items'][0]
            vid_id = video['id']

            st, up_png, _ = alice.upload(png_bytes, {'title': 'Static Image', 'visibility': 'public'}, filename='still.png')
            assert st == 201, (st, up_png)
            png_id = up_png['items'][0]['id']

            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                old_thumb_path, old_medium_path = db.execute(
                    'SELECT thumb_path, medium_path FROM images WHERE id = ?', (vid_id,)
                ).fetchone()

            # Initial poster frame (t=0) must be red.
            thumb_before, hdrs_before = req(guest, 'GET', f'/media/{vid_id}/thumb')
            old_etag = hdrs_before.get('ETag', '')
            assert old_etag.startswith('W/"') and old_etag.endswith('-thumb"'), old_etag
            r0, g0, b0 = sample_center_rgb(thumb_before, tmp_dir, 'before.img')
            assert r0 > b0 + 80, f'Expected initial frame to be red, got RGB=({r0},{g0},{b0})'

            # Auth / ACL checks.
            req(guest, 'POST', f'/api/images/{vid_id}/video-poster', {'poster_at': 1.4}, expected=401)
            req(bob, 'POST', f'/api/images/{vid_id}/video-poster', {'poster_at': 1.4}, expected=(403, 404))

            # Validation checks.
            for bad_payload in [
                {},
                {'poster_at': -0.5},
                {'poster_at': 99.0},
                {'poster_at': '1.4'},
                {'poster_at': True},
                {'poster_at': None},
            ]:
                req(alice, 'POST', f'/api/images/{vid_id}/video-poster', bad_payload, expected=422)
            req(alice, 'POST', f'/api/images/{png_id}/video-poster', {'poster_at': 0}, expected=422)

            # Owner extracts blue frame at 1.4s.
            updated, _ = req(alice, 'POST', f'/api/images/{vid_id}/video-poster', {'poster_at': 1.4}, expected=200)
            assert updated['ok'] is True
            thumb_url = updated['image']['thumb_url']
            medium_url = updated['image']['medium_url']
            assert '?v=' in thumb_url and '?v=' in medium_url, (thumb_url, medium_url)

            # Conditional request using old ETag must return fresh 200 with blue pixels.
            thumb_after, hdrs_after = req(guest, 'GET', f'/media/{vid_id}/thumb', expected=200, headers={'If-None-Match': old_etag})
            new_etag = hdrs_after.get('ETag', '')
            assert new_etag != old_etag, (old_etag, new_etag)
            r1, g1, b1 = sample_center_rgb(thumb_after, tmp_dir, 'after.img')
            assert b1 > r1 + 80, f'Expected updated frame at 1.4s to be blue, got RGB=({r1},{g1},{b1})'

            parsed_thumb = urllib.parse.urlsplit(thumb_url)
            busted_bytes, _ = req(guest, 'GET', parsed_thumb.path + '?' + parsed_thumb.query, expected=200)
            rb, gb, bb = sample_center_rgb(busted_bytes, tmp_dir, 'after-busted.img')
            assert bb > rb + 80, f'Expected busted thumb_url frame to be blue, got RGB=({rb},{gb},{bb})'

            # Superseded derivative files should be removed from local disk.
            assert not (Path(var_dir) / 'media' / old_thumb_path).exists(), f'Old thumb still exists: {old_thumb_path}'
            assert not (Path(var_dir) / 'media' / old_medium_path).exists(), f'Old medium still exists: {old_medium_path}'

            # Admin can extract red frame at 0.2s on alice's video.
            admin_upd, _ = req(admin, 'POST', f'/api/images/{vid_id}/video-poster', {'poster_at': 0.2}, expected=200)
            assert '?v=' in admin_upd['image']['thumb_url']
            thumb_red, _ = req(guest, 'GET', f'/media/{vid_id}/thumb', expected=200)
            r2, g2, b2 = sample_center_rgb(thumb_red, tmp_dir, 'after-admin.img')
            assert r2 > b2 + 80, f'Expected admin frame at 0.2s to be red, got RGB=({r2},{g2},{b2})'

            # AuditLog must record image.video_poster.
            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                rows = db.execute(
                    "SELECT action, target_type, target_id, detail_json FROM audit_logs WHERE action = 'image.video_poster' AND target_id = ?",
                    (vid_id,),
                ).fetchall()
                assert len(rows) == 2, f'Expected 2 image.video_poster audit entries, got {rows}'

            # Soft-deleted video must return 404.
            req(alice, 'DELETE', f'/api/images/{vid_id}', expected=200)
            req(alice, 'POST', f'/api/images/{vid_id}/video-poster', {'poster_at': 1.0}, expected=404)

        # Disabled video_uploads feature rejects endpoint with 403.
        with h.server(features={'video_uploads': False}) as (base, _):
            alice = h.Client(base)
            h.register(alice, 'wb_off')
            st, up_png, _ = alice.upload(png_bytes, {'title': 'Still', 'visibility': 'public'}, filename='still.png')
            assert st == 201
            req(alice, 'POST', f"/api/images/{up_png['items'][0]['id']}/video-poster", {'poster_at': 0}, expected=403)

    print(json.dumps({'ok': True, 'video_poster_verified': True}))


if __name__ == '__main__':
    test_video_poster()
