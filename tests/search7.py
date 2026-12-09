#!/usr/bin/env python3
"""Focused advanced search and entity taxonomy workflows using disposable synthetic data."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import urllib.parse

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase7'
SCENARIOS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, _ = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data


def search(client, type='images', expected=200, **parameters):
    return req(client, 'GET', '/api/search?' + urllib.parse.urlencode({'type': type, **parameters}), expected=expected)


def ids(data):
    return {item['id'] for item in data['items']}


def album(client, title, **fields):
    return req(client, 'POST', '/api/albums', {'title': title, **fields}, 201)['album']


def image(client, data, **fields):
    result, _ = h.successful_upload(client, data, fields)
    return result


def main():
    data = h.png()
    with h.server() as (base, var):
        alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
        a = h.register(alice, 'search7_alice')
        b = h.register(bob, 'search7_bob')
        guest.session()
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin' WHERE id=?", (a['id'],))
        alice.session()
        cat = req(alice, 'POST', '/api/categories', {'name': 'Travel'}, 201)['category']
        summer = image(alice, data, title='Summer sunset', description='Golden light', **{'tags[0]': 'Beach', 'category_id': cat['id']})
        snow = image(alice, data, title='Winter snow', description='White mountain')
        another = image(bob, data, title='Summer second')
        secret = image(alice, data, title='Summer secret', visibility='private', **{'tags[0]': 'SecretOnly'})
        public_album = album(alice, 'Public travel', description='Summer archive')
        child_parent = album(alice, 'Hidden root', visibility='private')
        child = album(alice, 'Hidden travel child', parent_id=child_parent['id'])
        hidden = image(alice, data, title='Summer under hidden parent', album_id=child['id'])
        locked = album(alice, 'Locked travel', password='album-password-123')
        locked_image = image(alice, data, title='Summer locked', album_id=locked['id'])

        result = search(guest, q='Summer')
        assert ids(result) == {summer['id'], another['id']} and result['total'] == 2
        result = search(guest, q='title:"Summer sunset" description:golden user:SEARCH7_ALICE tag:beach category:Travel min_width:32 max_height:24 min_size:1B max_size:1MB')
        assert ids(result) == {summer['id']}
        assert ids(search(guest, q='after:2000-01-01 before:2099-12-31')) == {summer['id'], snow['id'], another['id']}
        first = search(guest, q='summer', per_page=1, page=1, sort='title')
        second = search(guest, q='summer', per_page=1, page=2, sort='title')
        assert first['total'] == second['total'] == 2 and first['pages'] == 2 and not (ids(first) & ids(second))
        mine = search(alice, scope='mine', q='visibility:private Summer')
        assert secret['id'] in ids(mine)
        for value in ['bogus:Summer', 'title:"unfinished', 'min_width:1.5', 'min_size:-1', 'after:2024-02-30', 'visibility:anything']:
            search(guest, q=value, expected=422)
        for params in [{'sort': 'unexpected'}, {'page': 0}, {'per_page': 101}]:
            search(guest, expected=422, **params)
        search(guest, type='albums', q='min_size:10', expected=422)
        SCENARIOS.append('advanced operators, quotes, normalized matches, deterministic sorting and ACL-first totals/pagination work; malformed syntax is rejected')

        expired = image(alice, data, title='Summer expired')
        pending = image(alice, data, title='Summer pending')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET expires_at='2000-01-01T00:00:00Z' WHERE id=?", (expired['id'],))
            db.execute("UPDATE images SET moderation_status='pending' WHERE id=?", (pending['id'],))
            db.execute("UPDATE users SET content_blocked=1 WHERE id=?", (b['id'],))
        assert ids(search(guest, q='Summer')) == {summer['id']}
        assert not ({expired['id'], hidden['id'], locked_image['id'], pending['id']} & ids(search(alice, q='Summer')))
        assert expired['id'] not in ids(search(alice, scope='mine', q='Summer'))
        assert ids(search(guest, type='albums', q='travel')) == {public_album['id']}
        assert {child['id'], locked['id']} <= ids(search(alice, type='albums', scope='mine', q='travel'))
        SCENARIOS.append('search shares parent/password, moderation, expiry and blocked-owner ACLs; owner-only search still refuses expired content')

        attached = req(alice, 'PATCH', '/api/albums/' + public_album['id'] + '/tags', {'tags': ['Trips', 'TRIPS']})
        assert attached['editable'] is True and len(attached['tags']) == 1
        req(alice, 'PATCH', '/api/albums/' + child['id'] + '/tags', {'tags': ['HiddenAlbumTag']})
        req(alice, 'PATCH', '/api/albums/' + locked['id'] + '/tags', {'tags': ['LockedAlbumTag']})
        req(alice, 'PATCH', '/api/account/tags', {'tags': ['Photographer']})
        req(bob, 'PATCH', '/api/account/tags', {'tags': ['BlockedUserTag']})
        assert ids(search(guest, type='albums', q='tag:Trips')) == {public_album['id']}
        assert search(guest, type='albums', q='tag:HiddenAlbumTag')['total'] == 0
        assert ids(search(guest, type='users', q='tag:Photographer')) == {a['id']}
        names = {tag['name'] for tag in req(guest, 'GET', '/api/tags/popular')['items']}
        assert {'Beach', 'Trips', 'Photographer'} <= names
        assert not {'SecretOnly', 'HiddenAlbumTag', 'LockedAlbumTag', 'BlockedUserTag'} & names
        suggested = req(guest, 'GET', '/api/tags/suggest?q=tr&limit=1')['items']
        assert len(suggested) == 1 and suggested[0]['name'] == 'Trips' and suggested[0]['album_count'] == 1
        assert req(guest, 'GET', '/api/albums/' + public_album['id'] + '/tags')['editable'] is False
        req(guest, 'GET', '/api/albums/' + child['id'] + '/tags', expected=404)
        req(guest, 'GET', '/api/albums/' + locked['id'] + '/tags', expected=404)
        req(bob, 'PATCH', '/api/albums/' + public_album['id'] + '/tags', {'tags': ['Steal']}, 404)
        req(alice, 'PATCH', '/api/albums/' + public_album['id'] + '/tags', {'tags': ['Bad CSRF']}, 403, {'X-CSRF-Token': 'wrong'})
        req(alice, 'PATCH', '/api/account/tags', {'tags': ['bad,tag']}, 422)
        req(alice, 'PATCH', '/api/account/tags', {'tags': 'wrong'}, 422)
        assert [tag['name'] for tag in req(alice, 'GET', '/api/account/tags')['tags']] == ['Photographer']
        SCENARIOS.append('album/profile tags support owned editing and normalized uniqueness; public popularity/autocomplete never includes private or blocked associations')

        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET profile_private=1 WHERE id=?", (a['id'],))
        assert search(guest, type='users', q='search7_alice')['total'] == 0
        assert ids(search(alice, type='users', scope='mine', q='search7_alice')) == {a['id']}
        assert search(guest, q='user:search7_alice')['total'] == 0
        public = search(guest, q='Summer')
        assert ids(public) == {summer['id']} and public['items'][0]['owner'] is None and public['items'][0]['user_id'] is None
        req(guest, 'GET', '/api/users/search7_alice/tags', expected=404)
        raw = json.dumps(public)
        for field in ['password_hash', 'original_path', 'storage_profile', 'storage_fingerprint', 'delete_hash', 'email']:
            assert '"' + field + '"' not in raw
        req(alice, 'PATCH', '/api/albums/' + public_album['id'] + '/tags', {'tags': []})
        assert search(guest, type='albums', q='tag:Trips')['total'] == 0
        SCENARIOS.append('private profiles stay absent and owner associations are anonymized; response whitelists exclude credentials/storage paths and clearing tags removes relations')

    with h.server(features={'tags': False, 'albums': False, 'categories': False}) as (base, _):
        client = h.Client(base); h.register(client, 'search7_flags')
        search(client, q='tag:foo', expected=403)
        search(client, q='category:foo', expected=403)
        search(client, type='albums', expected=403)
        req(client, 'GET', '/api/account/tags', expected=403)
        req(client, 'GET', '/api/tags/suggest', expected=403)
    with h.server(site_private=True) as (base, _):
        guest = h.Client(base); guest.session()
        search(guest, expected=401)
    with h.server(features={'search': False}) as (base, _):
        client = h.Client(base); client.session()
        search(client, expected=403)
    SCENARIOS.append('disabled modules reject search and relationship routes, and private-site guests cannot query search')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/search7.py', 'synthetic_data_only': True, 'contains_private_data': False}
    try:
        main()
        report.update(ok=True, groups=SCENARIOS, group_count=len(SCENARIOS), cleanup='owned servers and disposable data removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' search/entity-tag workflows')
    except BaseException:
        report.update(ok=False, groups=SCENARIOS)
        raise
    finally:
        (OUT / 'search-report.json').write_text(json.dumps(report, indent=2) + '\n')
