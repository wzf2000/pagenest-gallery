#!/usr/bin/env python3
"""Focused taxonomy workflows against synthetic data and a disposable server."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, _ = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data


def ids(data):
    return {item['id'] for item in data['items']}


def main():
    image = h.png()
    with h.server() as (base, var):
        alice = h.Client(base)
        user = h.register(alice, 'metadata_alice')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role = 'admin' WHERE id = ?", (user['id'],))
        alice.session()
        bob = h.Client(base)
        h.register(bob, 'metadata_bob')
        guest = h.Client(base)
        guest.session()

        category = req(alice, 'POST', '/api/categories', {'name': 'Travel', 'description': 'Synthetic category'}, 201)['category']
        req(alice, 'POST', '/api/categories', {'name': 'TRAVEL'}, 409)
        req(bob, 'POST', '/api/categories', {'name': 'Not allowed'}, 403)
        req(guest, 'POST', '/api/categories', {'name': 'Not allowed'}, 401)
        req(alice, 'POST', '/api/categories', {'name': 'Bad CSRF'}, 403, {'X-CSRF-Token': 'wrong'})
        public, _ = h.successful_upload(alice, image, {'title': 'Shared taxonomy', 'tags[0]': 'Landscape', 'tags[1]': 'LANDSCAPE', 'category_id': category['id']})
        private, _ = h.successful_upload(alice, image, {'title': 'Secret taxonomy', 'visibility': 'private'})
        locked_album = req(alice, 'POST', '/api/albums', {'title': 'Private parent', 'visibility': 'private'}, 201)['album']
        parent_private, _ = h.successful_upload(alice, image, {'title': 'Inherited private taxonomy', 'album_id': locked_album['id']})
        req(alice, 'PATCH', '/api/images/' + private['id'], {'tags': ['Landscape', 'Hidden'], 'category_id': category['id']})
        req(alice, 'PATCH', '/api/images/' + parent_private['id'], {'tags': ['Hidden'], 'category_id': category['id']})
        public = req(alice, 'GET', '/api/images/' + public['id'])['image']
        assert len(public['tags']) == 1 and public['category']['id'] == category['id'], public
        landscape = public['tags'][0]
        req(bob, 'PATCH', '/api/images/' + public['id'], {'tags': ['Theft']}, 404)
        SCENARIOS.append('admin category management and owned upload/edit metadata work, with CSRF, role and normalized-tag uniqueness')

        tags = req(guest, 'GET', '/api/tags')['items']
        assert [(tag['name'], tag['image_count']) for tag in tags] == [('Landscape', 1)], tags
        mine = req(alice, 'GET', '/api/tags?scope=mine')['items']
        counts = {tag['name']: tag['image_count'] for tag in mine}
        assert counts == {'Landscape': 2, 'Hidden': 2}, counts
        hidden = next(tag for tag in mine if tag['name'] == 'Hidden')
        req(guest, 'GET', '/api/tags/' + hidden['id'], expected=404)
        assert req(alice, 'GET', '/api/tags/' + hidden['id'] + '?scope=mine')['tag']['image_count'] == 2
        assert req(guest, 'GET', '/api/categories/' + category['id'])['category']['image_count'] == 1
        assert req(alice, 'GET', '/api/categories/' + category['id'] + '?scope=mine')['category']['image_count'] == 3
        assert ids(req(guest, 'GET', '/api/images?tag=' + landscape['id'])) == {public['id']}
        assert ids(req(alice, 'GET', '/api/images?tag=' + hidden['id'] + '&scope=mine')) == {private['id'], parent_private['id']}
        assert ids(req(guest, 'GET', '/api/images?category=' + category['id'])) == {public['id']}
        assert req(guest, 'GET', '/api/tags?q=Land')['items'][0]['id'] == landscape['id']
        assert req(guest, 'GET', '/api/tags?q=%25')['items'] == []
        SCENARIOS.append('tag/category discovery, counts, prefix search and image filters respect private images and private parents')

        for payload in [{'tags': ['bad,tag']}, {'tags': ['\u0000']}, {'tags': ['\u00a0']}, {'tags': ['x' * 51]}, {'tags': ['x'] * 21}, {'tags': 'not an array'}, {'category_id': 'invalid'}]:
            req(alice, 'PATCH', '/api/images/' + public['id'], payload, 422)
        req(alice, 'PATCH', '/api/images/' + public['id'], {'tags': [], 'category_id': None})
        updated = req(alice, 'GET', '/api/images/' + public['id'])['image']
        assert updated['tags'] == [] and updated['category'] is None
        assert req(guest, 'GET', '/api/tags')['items'] == []
        # Deletion unlinks metadata instead of deleting any image.
        req(alice, 'DELETE', '/api/categories/' + category['id'], {})
        req(alice, 'DELETE', '/api/tags/' + hidden['id'], {})
        updated = req(alice, 'GET', '/api/images/' + private['id'])['image']
        assert updated['category'] is None and {tag['name'] for tag in updated['tags']} == {'Landscape'}
        assert req(alice, 'GET', '/api/images/' + parent_private['id'])['image']['tags'] == []
        SCENARIOS.append('invalid metadata fails without mutation; clearing and taxonomy deletion preserve images and remove associations')

    with h.server(features={'tags': False, 'categories': False}) as (base, _):
        user = h.Client(base)
        h.register(user, 'metadata_flags')
        uploaded, _ = h.successful_upload(user, image)
        assert 'tags' not in uploaded and 'category' not in uploaded
        req(user, 'GET', '/api/tags', expected=403)
        req(user, 'GET', '/api/categories', expected=403)
        req(user, 'PATCH', '/api/images/' + uploaded['id'], {'tags': ['disabled']}, 403)
        req(user, 'GET', '/api/images?tag=' + 'a' * 20, expected=403)
    SCENARIOS.append('disabled taxonomy modules reject API mutations/filters and omit disabled response fields')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/metadata5.py', 'scope': 'focused synthetic taxonomy workflows; no production data', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP server and synthetic SQLite/media/session data removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused metadata workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'metadata-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
