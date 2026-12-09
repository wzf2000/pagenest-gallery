#!/usr/bin/env python3
"""Owner-controlled profile privacy preserves media ACL and unrelated preferences."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import tempfile
import urllib.parse

import integration as h
import profilemedia5 as profile_media

GROUPS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def scalar(var, statement, values=()):
    with sqlite3.connect(var / 'gallery.sqlite') as db:
        row = db.execute(statement, values).fetchone()
        return None if row is None else row[0]


def main():
    with tempfile.TemporaryDirectory(prefix='gallery-profile-privacy9-') as temporary:
        var = Path(temporary) / 'var'
        with h.server(var_dir=var) as (base, _):
            alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
            a = h.register(alice, 'privacy_alice')
            b = h.register(bob, 'privacy_bob')
            guest.session()
            initial_schema = scalar(var, 'PRAGMA user_version')
            prefs = '/api/account/media-preferences'
            with sqlite3.connect(var / 'gallery.sqlite') as db:
                # Mimic a retained private profile: reading/saving a different
                # media preference must never silently make it public.
                db.execute('UPDATE users SET profile_private=1 WHERE id=?', (b['id'],))
            existing, _ = req(bob, 'GET', prefs)
            assert existing['preferences']['profile_private'] is True
            retained, _ = req(bob, 'PATCH', prefs, {'sensitive_mode': 'hide'})
            assert retained['preferences']['profile_private'] is True
            assert scalar(var, 'SELECT profile_private FROM users WHERE id=?', (b['id'],)) == 1
            req(guest, 'PATCH', prefs, {'profile_private': True}, expected=401)
            req(alice, 'PATCH', prefs, {'profile_private': True}, expected=403, headers={'X-CSRF-Token': 'invalid'})
            req(bob, 'PATCH', prefs, {'profile_private': True, 'user_id': a['id']}, expected=422)
            req(alice, 'PATCH', prefs, {'content_blocked': True}, expected=422)
            req(alice, 'PATCH', prefs, {'profile_private': 'false'}, expected=422)
            key, _ = req(alice, 'POST', '/api/keys', {'name': 'Privacy negative'}, expected=201)
            req(alice, 'PATCH', prefs, {'profile_private': True}, expected=400, headers={'Authorization': 'Bearer ' + key['key']})
            assert scalar(var, 'SELECT profile_private FROM users WHERE id=?', (a['id'],)) == 0
            assert scalar(var, 'SELECT content_blocked FROM users WHERE id=?', (a['id'],)) == 0
            GROUPS.append('private-profile state is read as a JSON boolean and retained; guest, CSRF, bearer, foreign IDs and moderation fields cannot alter it')

            response = profile_media.upload(alice, profile_media.picture())
            avatar = urllib.parse.urlsplit(response['profile']['avatar_url']).path
            profile = '/api/users/' + a['username']
            search = '/api/search?type=users&q=' + a['username']
            req(guest, 'GET', profile)
            req(guest, 'GET', avatar)
            assert req(guest, 'GET', search)[0]['total'] == 1
            album, _ = req(alice, 'POST', '/api/albums', {'title': 'Public media remains public', 'visibility': 'public'}, expected=201)
            image, _ = h.successful_upload(alice, h.png(), {'visibility': 'public', 'album_id': album['album']['id']})
            before, _ = req(alice, 'GET', prefs)
            hidden, _ = req(alice, 'PATCH', prefs, {'profile_private': True})
            assert hidden['preferences']['profile_private'] is True
            assert hidden['preferences']['sensitive_mode'] == before['preferences']['sensitive_mode']
            assert hidden['preferences']['exif_preference'] == before['preferences']['exif_preference']
            req(guest, 'GET', profile, expected=404)
            req(bob, 'GET', profile, expected=404)
            req(guest, 'GET', avatar, expected=404)
            assert req(guest, 'GET', search)[0]['items'] == []
            assert req(alice, 'GET', profile)[0]['user']['owned'] is True
            req(alice, 'GET', avatar)
            own_search = req(alice, 'GET', search + '&scope=mine')[0]
            assert own_search['total'] == 1
            with sqlite3.connect(var / 'gallery.sqlite') as db:
                db.execute("UPDATE users SET role='manager' WHERE id=?", (b['id'],))
            req(bob, 'GET', profile)
            req(bob, 'GET', avatar)
            # Existing public image/album URLs retain their own ACL, while
            # public responses suppress the now-hidden profile identity.
            viewed = req(guest, 'GET', '/api/images/' + image['id'])[0]['image']
            assert viewed['owner'] is None and viewed['user_id'] is None
            req(guest, 'GET', '/media/' + image['id'] + '/original')
            req(guest, 'GET', '/api/albums/' + album['album']['id'])
            assert scalar(var, 'SELECT visibility FROM images WHERE id=?', (image['id'],)) == 'public'
            assert scalar(var, 'SELECT visibility FROM albums WHERE id=?', (album['album']['id'],)) == 'public'
            GROUPS.append('hiding a profile closes public profile/avatar/discovery while owner and manager retain access and existing media permissions remain unchanged')

            restored, _ = req(alice, 'PATCH', prefs, {'profile_private': False})
            assert restored['preferences']['profile_private'] is False
            assert restored['preferences']['sensitive_mode'] == before['preferences']['sensitive_mode']
            assert restored['preferences']['exif_preference'] == before['preferences']['exif_preference']
            req(guest, 'GET', profile)
            req(guest, 'GET', avatar)
            assert req(guest, 'GET', search)[0]['total'] == 1
            assert scalar(var, 'PRAGMA user_version') == initial_schema
            GROUPS.append('turning profile privacy off restores public profile assets and search without changing sensitive/EXIF choices or requiring another schema migration')

    out = h.ROOT.parent / 'evidence/validation/phase9'
    out.mkdir(parents=True, exist_ok=True)
    (out / 'profile-privacy-report.json').write_text(json.dumps({'ok': True, 'group_count': len(GROUPS), 'groups': GROUPS,
        'synthetic_data_only': True, 'production_data_accessed': False,
        'cleanup': 'Owned HTTP process and temporary SQLite/profile/media assets removed'}, indent=2) + '\n')
    print('PASS:', len(GROUPS), 'profile privacy workflow groups')


if __name__ == '__main__':
    main()
