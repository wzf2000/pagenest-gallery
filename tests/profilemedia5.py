#!/usr/bin/env python3
"""Profile image upload/replace/delete with isolated accounts and synthetic PNGs."""
from __future__ import annotations

import json
from pathlib import Path
import secrets
import sqlite3
import struct
import subprocess
import tempfile
import urllib.parse

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def request(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def picture(width=512, height=300):
    return subprocess.check_output(['php', '-r',
        '$im=imagecreatetruecolor((int)$argv[1],(int)$argv[2]);imagefill($im,0,0,imagecolorallocate($im,80,140,200));imagepng($im);imagedestroy($im);',
        str(width), str(height)])


def upload(client, image, kind='avatar', expected=200, filename='synthetic.png', headers=None):
    boundary = 'profile-media-' + secrets.token_hex(12)
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\n{kind}\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\nContent-Type: image/png\r\n\r\n').encode()
    body += image + f'\r\n--{boundary}--\r\n'.encode()
    return request(client, 'POST', '/api/account/media', body, expected,
                   {'Content-Type': 'multipart/form-data; boundary=' + boundary, **(headers or {})})[0]


def url_path(value):
    parsed = urllib.parse.urlparse(value)
    return parsed.path + ('?' + parsed.query if parsed.query else '')


def dimensions(data):
    assert data.startswith(b'\x89PNG\r\n\x1a\n')
    return struct.unpack('>II', data[16:24])


def main():
    with tempfile.TemporaryDirectory(prefix='profile-media5-') as temporary:
        var = Path(temporary) / 'var'
        with h.server(var_dir=var) as (base, _):
            alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
            alice_user = h.register(alice, 'profile_media_alice')
            h.register(bob, 'profile_media_bob')
            guest.session()
            response = upload(alice, picture())
            avatar_url = response['profile']['avatar_url']
            assert response['user']['avatar_url'] == avatar_url
            if 'role' in alice_user:
                assert response['user']['role'] == alice_user['role']
            assert 'avatar_path' not in json.dumps(response) and 'cover_path' not in json.dumps(response)
            avatar, headers = request(guest, 'GET', url_path(avatar_url))
            assert dimensions(avatar) == (256, 256)
            assert headers.get_content_type() == 'image/png' and headers['Cache-Control'] == 'private, no-store'
            empty, headers = request(alice, 'HEAD', url_path(avatar_url))
            assert empty == b'' and int(headers['Content-Length']) == len(avatar)
            profile, _ = request(guest, 'GET', '/api/users/' + alice_user['username'])
            assert profile['user']['avatar_url'] == avatar_url
            assert 'avatar_path' not in json.dumps(profile)
            SCENARIOS.append('avatar upload is re-encoded to 256px PNG and served without internal paths; HEAD agrees')

            cover_response = upload(alice, picture(2000, 1000), kind='cover')
            cover_url = cover_response['profile']['cover_url']
            cover, _ = request(guest, 'GET', url_path(cover_url))
            assert dimensions(cover) == (1600, 800)
            before = sorted((var / 'profile-media').glob('*.png'))
            assert len(before) == 2
            upload(alice, picture(200, 400))
            after = sorted((var / 'profile-media').glob('*.png'))
            assert len(after) == 2 and len(set(before) & set(after)) == 1
            assert not list((var / 'profile-media').glob('.incoming-*'))
            SCENARIOS.append('cover keeps aspect ratio within1600x900 and replacing an avatar removes the retired file')

            stable = [p.name for p in (var / 'profile-media').glob('*.png')]
            upload(alice, b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', expected=415)
            upload(alice, picture() + b'0' * (5 * 1024 * 1024), expected=413)
            upload(alice, picture(), kind='../../bad', expected=422)
            upload(alice, picture(), expected=403, headers={'X-CSRF-Token': 'invalid'})
            upload(guest, picture(), expected=401)
            assert sorted(p.name for p in (var / 'profile-media').glob('*.png')) == sorted(stable)
            key, _ = request(alice, 'POST', '/api/keys', {'name': 'profile-negative'}, 201)
            upload(alice, picture(), expected=400, headers={'Authorization': 'Bearer ' + key['key']})
            # The endpoint targets only the current user, never a posted user ID.
            upload(bob, picture())
            with sqlite3.connect(var / 'gallery.sqlite') as db:
                rows = db.execute('SELECT id,avatar_path,cover_path FROM users').fetchall()
                assert len({row[1] for row in rows}) == 2
                alice_row = next(row for row in rows if row[0] == alice_user['id'])
                assert alice_row[1].startswith(alice_user['id'] + '-avatar-')
            SCENARIOS.append('invalid types/size/kind, anonymous requests, bad CSRF and bearer writes preserve existing assets')

        # Same independent prototype data, different presentation/privacy feature settings.
        with h.server(var_dir=var, site_private=True) as (base, _):
            guest = h.Client(base)
            request(guest, 'GET', url_path(avatar_url), expected=404)
            alice = h.Client(base)
            alice.session()
            login, _ = request(alice, 'POST', '/api/auth/login', {'username': alice_user['username'], 'password': 'Example-test-password#42'})
            alice.csrf = login['csrf']
            request(alice, 'GET', url_path(avatar_url))
            response, _ = request(alice, 'DELETE', '/api/account/media', {'kind': 'avatar'})
            assert response['profile']['avatar_url'] is None
            request(alice, 'GET', url_path(avatar_url), expected=404)
            request(alice, 'DELETE', '/api/account/media', {'kind': 'cover'})
            request(alice, 'GET', url_path(cover_url), expected=404)
            # Bob's asset survives Alice's removals.
            assert len(list((var / 'profile-media').glob('*.png'))) == 1
            SCENARIOS.append('private-site profile assets require a session, and deletion clears only the current account asset')

        with h.server(var_dir=var, features={'profile_media': False}) as (base, _):
            guest = h.Client(base)
            profile, _ = request(guest, 'GET', '/api/users/' + alice_user['username'])
            assert profile['user']['avatar_url'] is None and profile['user']['cover_url'] is None
            request(guest, 'GET', url_path(avatar_url), expected=403)
            SCENARIOS.append('disabling profile media closes the media route and removes media URLs from profiles')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/profilemedia5.py', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP server and temporary profile assets/database removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' profile media workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'profile-media-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
