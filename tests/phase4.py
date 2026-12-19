#!/usr/bin/env python3
"""Focused account, personal-library and upload organization workflows."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import urllib.request

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase4'
SCENARIOS: list[str] = []
OLD_PASSWORD = 'Example-test-password#42'
NEW_PASSWORD = 'Changed-test-password#43'
FINAL_PASSWORD = 'Final-test-password#44'


def response(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def upload(client, image, **fields):
    status, data, _ = client.upload(image, fields)
    assert status == 201, (status, data)
    return data['items'][0]


def login(client, name, password=OLD_PASSWORD):
    client.session()
    data, _ = response(client, 'POST', '/api/auth/login', {'username': name, 'password': password})
    client.csrf = data['csrf']
    return data


def ids(data):
    return {item['id'] for item in data['items']}


def migration():
    # This is a synthetic schema-v1 fixture, not a production database or media set.
    with tempfile.TemporaryDirectory(prefix='gallery-v1-migration-') as temporary:
        var = Path(temporary) / 'var'
        var.mkdir()
        path = var / 'gallery.sqlite'
        password_hash = subprocess.check_output(['php', '-r', 'echo password_hash($argv[1], PASSWORD_ARGON2ID);', OLD_PASSWORD]).decode()
        with sqlite3.connect(path) as db:
            db.executescript('''
CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
 email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE api_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE albums (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'public'
 CHECK(visibility IN ('public','unlisted','private')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE images (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), album_id TEXT REFERENCES albums(id),
 title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL, mime TEXT NOT NULL,
 extension TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, size INTEGER NOT NULL,
 sha256 TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','unlisted','private')),
 original_path TEXT NOT NULL, thumb_path TEXT NOT NULL, medium_path TEXT NOT NULL, delete_hash TEXT,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE rate_limits (bucket TEXT PRIMARY KEY, attempts INTEGER NOT NULL, window_start INTEGER NOT NULL);
PRAGMA user_version = 1;
''')
            db.execute('INSERT INTO users VALUES (?,?,?,?,?)', ('1' * 20, 'migration_user', 'migration@example.test', password_hash, '2020-01-02T03:04:05Z'))
            db.execute('INSERT INTO albums VALUES (?,?,?,?,?,?,?)', ('2' * 20, '1' * 20, 'Existing album', 'preserve me', 'private', '2020-01-02T03:04:05Z', '2020-01-02T03:04:05Z'))
            db.execute('INSERT INTO images VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (
                '3' * 20, '1' * 20, '2' * 20, 'Existing image', 'metadata only', 'synthetic.png', 'image/png', 'png',
                32, 24, 123, 'a' * 64, 'public', 'synthetic/original.png', 'synthetic/thumb.png', 'synthetic/medium.png',
                None, '2020-01-02T03:04:05Z', '2020-01-02T03:04:05Z'))
        # A real request migrates the fixture, then a second process reopens the current schema.
        with h.server(var_dir=var) as (base, _):
            user = h.Client(base)
            login(user, 'migration_user')
            profile, _ = response(user, 'GET', '/api/account/profile')
            assert profile['profile']['display_name'] == ''
            existing, _ = response(user, 'GET', '/api/images/' + '3' * 20)
            assert existing['image']['title'] == 'Existing image'
            assert existing['image']['effective_visibility'] == 'private'
        with h.server(var_dir=var) as (base, _):
            response(h.Client(base), 'GET', '/api/health')
        with sqlite3.connect(path) as db:
            assert db.execute('PRAGMA user_version').fetchone()[0] == 10
            assert db.execute('SELECT username,email,password_hash,created_at,display_name,bio,website,session_version FROM users').fetchone() == (
                'migration_user', 'migration@example.test', password_hash, '2020-01-02T03:04:05Z', '', '', '', 0)
            assert db.execute('SELECT title,album_id,original_path FROM images').fetchone() == ('Existing image', '2' * 20, 'synthetic/original.png')
            assert db.execute('SELECT email_verified,sensitive_mode,exif_preference FROM users').fetchone() == (1, 'blur', 'preserve')
            assert db.execute('SELECT source_sha256,exif_json,exif_mode,is_panorama,sensitive,expires_at FROM images').fetchone() == (None, '{}', 'preserve', 0, 0, None)
            assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert db.execute('PRAGMA foreign_key_check').fetchall() == []
            db.execute('PRAGMA user_version = 11')
        attempt = subprocess.run(['php', '-r',
            'require $argv[1]."/src/bootstrap.php"; try { Gallery\\Database::open($argv[2]); echo "opened"; } catch (RuntimeException $e) { echo $e->getMessage(); exit(17); }',
            str(h.ROOT), str(var)], capture_output=True, text=True)
        assert attempt.returncode == 17 and 'newer' in attempt.stdout.lower(), attempt
        with sqlite3.connect(path) as db:
            assert db.execute('PRAGMA user_version').fetchone()[0] == 11
            assert db.execute('SELECT COUNT(*) FROM images').fetchone()[0] == 1
    SCENARIOS.append('schema-v1 to v10 migration preserves synthetic accounts/image metadata, reopens idempotently and refuses the immediately newer v11 schema')


def main():
    migration()
    image = h.png()
    with h.server() as (base, _):
        alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
        alice_user = h.register(alice, 'phase4_alice')
        h.register(bob, 'phase4_bob')
        albums = {}
        for visibility in ['public', 'unlisted', 'private']:
            albums[visibility] = response(alice, 'POST', '/api/albums', {'title': visibility + ' album', 'visibility': visibility}, 201)[0]['album']
        public = upload(alice, image, title='Public standalone')
        hidden = upload(alice, image, title='Private standalone', visibility='private')
        unlisted = upload(alice, image, title='Unlisted standalone', visibility='unlisted')
        parent_public = upload(alice, image, title='Public parent image', album_id=albums['public']['id'])
        parent_unlisted = upload(alice, image, title='Unlisted parent image', album_id=albums['unlisted']['id'])
        parent_private = upload(alice, image, title='Private parent image', album_id=albums['private']['id'])
        foreign = upload(bob, image, title='Other owner image', visibility='private')
        own_ids = {x['id'] for x in [public, hidden, unlisted, parent_public, parent_unlisted, parent_private]}
        discoverable = {public['id'], parent_public['id']}
        mine, _ = response(alice, 'GET', '/api/users/PHASE4_ALICE')
        assert mine['user']['owned'] is True and mine['user']['images'] == 6 and mine['user']['albums'] == 3
        for viewer in [bob, guest]:
            profile, _ = response(viewer, 'GET', '/api/users/phase4_alice')
            assert profile['user']['owned'] is False
            assert profile['user']['images'] == 2 and profile['user']['albums'] == 1
            assert not {'email', 'password_hash', 'session_version'} & profile['user'].keys()
            listing, _ = response(viewer, 'GET', '/api/images?user=phase4_alice')
            assert ids(listing) == discoverable
            listing, _ = response(viewer, 'GET', '/api/albums?user=phase4_alice')
            assert ids(listing) == {albums['public']['id']}
        listing, _ = response(alice, 'GET', '/api/images?user=phase4_alice')
        assert ids(listing) == own_ids
        listing, _ = response(alice, 'GET', '/api/albums?user=phase4_alice')
        assert ids(listing) == {album['id'] for album in albums.values()}
        response(alice, 'GET', '/api/images?scope=mine&user=phase4_alice', expected=422)
        response(alice, 'GET', '/api/users/missing_user', expected=404)
        owner, _ = response(bob, 'GET', '/api/images/' + public['id'])
        assert owner['image']['owner']['username'] == 'phase4_alice'
        assert owner['image']['owner']['url'] == '/user/phase4_alice'
        SCENARIOS.append('personal profiles and user-filtered image/album walls obey owner visibility and parent-album privacy without leaking account fields')

        response(guest, 'GET', '/api/account/profile', expected=401)
        before, _ = response(alice, 'GET', '/api/account/profile')
        assert before['profile']['username'] == 'phase4_alice' and before['profile']['email'] == 'phase4_alice@example.test'
        status, _, _ = alice.request('PATCH', '/api/account/profile', {'display_name': 'Missing CSRF'})
        assert status == 403
        edited, _ = response(alice, 'PATCH', '/api/account/profile', {'display_name': '图床主人', 'bio': '第一行\n第二行', 'website': 'https://example.test/profile?from=gallery'})
        assert edited['profile']['display_name'] == '图床主人' and edited['user']['display_name'] == '图床主人'
        assert alice.session()['user']['display_name'] == '图床主人'
        for invalid in [
            {'website': 'javascript:alert(1)'}, {'website': 'https://user:password@example.test/'},
            {'website': 'https://example.test/\nheader'}, {'display_name': 'x' * 81},
            {'bio': 'x' * 1001}, {'display_name': 'bad\x00name'},
            {'username': 'renamed_user'}, {'email': 'changed@example.test'},
            {'display_name': 'partial change', 'username': 'renamed_user'},
        ]:
            response(alice, 'PATCH', '/api/account/profile', invalid, 422)
        after, _ = response(alice, 'GET', '/api/account/profile')
        assert after['profile'] == edited['profile']
        key = response(alice, 'POST', '/api/keys', {'name': 'phase4 browser separation'}, 201)[0]['key']
        bearer = {'Authorization': 'Bearer ' + key}
        response(guest, 'GET', '/api/account/profile', expected=400, headers=bearer)
        response(guest, 'PATCH', '/api/account/profile', {'display_name': 'API attempt'}, 400, bearer)
        SCENARIOS.append('browser profile editing updates the personal header data, enforces CSRF/read-only identity and rejects unsafe URLs, invalid fields and bearer edits')

        # Failed create-and-move must leave neither a new album nor a partial move.
        before_count = response(alice, 'GET', '/api/albums?scope=mine')[0]['items']
        response(alice, 'POST', '/api/albums', {'title': 'Must not exist', 'image_ids': [public['id'], foreign['id']]}, 404)
        assert len(response(alice, 'GET', '/api/albums?scope=mine')[0]['items']) == len(before_count)
        assert response(alice, 'GET', '/api/images/' + public['id'])[0]['image']['album_id'] is None
        organized = response(alice, 'POST', '/api/albums', {'title': 'Uploaded collection', 'image_ids': [public['id'], parent_private['id']]}, 201)[0]['album']
        assert organized['image_count'] == 2
        moved_public = response(alice, 'GET', '/api/images/' + public['id'])[0]['image']
        moved_private = response(alice, 'GET', '/api/images/' + parent_private['id'])[0]['image']
        assert moved_public['album_id'] == organized['id']
        assert moved_private['album_id'] == organized['id'] and moved_private['effective_visibility'] == 'private'
        response(guest, 'GET', '/media/' + parent_private['id'] + '/original', expected=404)
        cover, _ = response(guest, 'GET', '/api/albums/' + organized['id'])
        assert cover['album']['image_count'] == 1 and cover['album']['cover_image_id'] == public['id']
        response(alice, 'POST', '/api/images/bulk', {'action': 'move', 'ids': [public['id']], 'album_id': albums['private']['id']})
        assert response(alice, 'GET', '/api/images/' + public['id'])[0]['image']['effective_visibility'] == 'private'
        SCENARIOS.append('upload-result create-and-move is atomic for all-owned images, retains inherited privacy and supports the existing move-to-album workflow')

        second = h.Client(base)
        login(second, 'phase4_alice')
        response(alice, 'POST', '/api/auth/password', {'current_password': 'wrong-password', 'password': NEW_PASSWORD}, 401)
        assert second.session()['user']['id'] == alice_user['id']
        status, _, _ = alice.request('POST', '/api/auth/password', {'current_password': OLD_PASSWORD, 'password': NEW_PASSWORD})
        assert status == 403
        response(guest, 'POST', '/api/auth/password', {'current_password': OLD_PASSWORD, 'password': NEW_PASSWORD}, 400, bearer)
        old_csrf = alice.csrf
        changed, _ = response(alice, 'POST', '/api/auth/password', {'current_password': OLD_PASSWORD, 'password': NEW_PASSWORD, 'revoke_keys': False})
        assert changed['csrf'] != old_csrf and changed['revoked_keys'] is False
        alice.csrf = changed['csrf']
        assert alice.session()['user']['id'] == alice_user['id']
        assert second.session()['user'] is None
        response(second, 'GET', '/api/images?scope=mine', expected=401)
        response(guest, 'GET', '/api/images?scope=mine', headers=bearer)
        second.session()
        response(second, 'POST', '/api/auth/login', {'username': 'phase4_alice', 'password': OLD_PASSWORD}, 401)
        login(second, 'phase4_alice', NEW_PASSWORD)
        final, _ = response(alice, 'POST', '/api/auth/password', {'current_password': NEW_PASSWORD, 'password': FINAL_PASSWORD, 'revoke_keys': True})
        alice.csrf = final['csrf']
        assert final['revoked_keys'] is True and alice.session()['user']['id'] == alice_user['id']
        assert second.session()['user'] is None
        response(guest, 'GET', '/api/images', expected=401, headers=bearer)
        login(second, 'phase4_alice', FINAL_PASSWORD)
        SCENARIOS.append('password changes require current password/browser CSRF, rotate the current session, expire other browsers, preserve or revoke API keys as selected and replace the accepted password')

    with h.server(features={'accounts': False}) as (base, _):
        guest = h.Client(base)
        guest.session()
        response(guest, 'GET', '/api/users/phase4_alice', expected=403)
        response(guest, 'GET', '/api/account/profile', expected=403)
        response(guest, 'POST', '/api/auth/password', {'current_password': OLD_PASSWORD, 'password': NEW_PASSWORD}, 403)
    with h.server(features={'albums': False}) as (base, _):
        user = h.Client(base)
        h.register(user, 'phase4_noalbums')
        assert response(user, 'GET', '/api/users/phase4_noalbums')[0]['user']['albums'] is None
    with h.server(site_private=True) as (base, _):
        guest = h.Client(base)
        response(guest, 'GET', '/api/users/phase4_alice', expected=401)
        response(guest, 'GET', '/api/account/profile', expected=401)
        guest.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(guest.cookies), NoRedirect())
        for path in ['/user/phase4_alice', '/user/phase4_alice/albums', '/settings/profile', '/settings/password']:
            _, headers = response(guest, 'GET', path, expected=302)
            assert headers['Location'].startswith('/login?next=')
    SCENARIOS.append('new profile/settings entry points honor account/album switches and the private-site login gate')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, newurl):
        return None


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/phase4.py', 'scope': 'focused prototype account and personal-library workflows, additive SQLite migration; not full product parity', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, inherited_harness_checks=h.CHECKS, cleanup='owned PHP servers and temporary SQLite/media/session fixtures removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused phase-four HTTP workflow groups')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'http-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
