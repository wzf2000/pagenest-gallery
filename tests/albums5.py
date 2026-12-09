#!/usr/bin/env python3
"""Focused hierarchy, album-password and explicit-cover workflows with synthetic data."""
from __future__ import annotations

import json

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS: list[str] = []


def response(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    accepted = expected if isinstance(expected, tuple) else (expected,)
    assert status in accepted, (method, path, status, data)
    return data, returned


def album(client, title, **fields):
    data, _ = response(client, 'POST', '/api/albums', {'title': title, **fields}, 201)
    return data['album']


def edit(client, item, **fields):
    data, _ = response(client, 'PATCH', '/api/albums/' + item['id'], fields)
    return data['album']


def upload(client, image, **fields):
    status, data, _ = client.upload(image, fields)
    assert status == 201, (status, data)
    return data['items'][0]


def ids(data):
    return {item['id'] for item in data['items']}


def media(client, image, expected=200, private_cache=False):
    for variant in ['original', 'thumb', 'medium']:
        data, headers = response(client, 'GET', '/media/' + image['id'] + '/' + variant, expected=expected)
        if expected == 200:
            assert isinstance(data, bytes) and data, (variant, data)
            if private_cache:
                assert 'private' in headers['Cache-Control'] and 'no-store' in headers['Cache-Control'], headers


def main():
    image = h.png()
    with h.server() as (base, _):
        alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
        h.register(alice, 'album5_alice')
        h.register(bob, 'album5_bob')
        guest.session()

        # Known URLs, profile discovery and every media variant respect ancestors.
        private = album(alice, 'Private root', visibility='private')
        private_child = album(alice, 'Private descendant', parent_id=private['id'])
        hidden = upload(alice, image, album_id=private_child['id'], title='Hidden below parent')
        media(guest, hidden, 404)
        response(guest, 'GET', '/api/albums/' + private_child['id'], expected=404)
        listing, _ = response(guest, 'GET', '/api/albums')
        assert not ({private['id'], private_child['id']} & ids(listing))
        listing, _ = response(guest, 'GET', '/api/images')
        assert hidden['id'] not in ids(listing)
        listing, _ = response(bob, 'GET', '/api/images?user=album5_alice')
        assert hidden['id'] not in ids(listing)
        owned, _ = response(alice, 'GET', '/api/albums/' + private_child['id'])
        assert owned['album']['parent_id'] == private['id']
        assert owned['album']['breadcrumbs'][0]['id'] == private['id']
        foreign = album(bob, 'Foreign parent')
        response(alice, 'POST', '/api/albums', {'title': 'Invalid foreign child', 'parent_id': foreign['id']}, expected=(404, 422))
        response(alice, 'PATCH', '/api/albums/' + private['id'], {'parent_id': private_child['id']}, expected=422)
        response(alice, 'DELETE', '/api/albums/' + private['id'], {}, 409)
        chain = album(alice, 'Depth 1')
        for depth in range(2, 9):
            chain = album(alice, 'Depth ' + str(depth), parent_id=chain['id'])
        response(alice, 'POST', '/api/albums', {'title': 'Depth 9', 'parent_id': chain['id']}, expected=422)
        SCENARIOS.append('nested albums enforce owner, cycle/depth limits, protected ancestry, discovery filtering and nonempty-parent deletion')

        password = 'album-password-123'
        protected = album(alice, 'Password root', password=password)
        descendant = album(alice, 'Protected descendant', parent_id=protected['id'])
        locked_image = upload(alice, image, album_id=descendant['id'], title='Password protected image')
        locked, _ = response(guest, 'GET', '/api/albums/' + protected['id'])
        assert locked['album']['locked'] is True and locked['album']['owned'] is False
        assert locked['album']['unlock_album_id'] == protected['id']
        assert set(locked['album']) <= {'id', 'title', 'locked', 'owned', 'unlock_album_id', 'password_protected'}
        response(guest, 'GET', '/api/albums/' + descendant['id'], expected=404)
        media(guest, locked_image, 404)
        response(guest, 'POST', '/api/albums/' + protected['id'] + '/unlock', {'password': password}, expected=403, headers={'X-CSRF-Token': 'invalid'})
        response(guest, 'POST', '/api/albums/' + protected['id'] + '/unlock', {'password': 'wrong-password'}, expected=403)
        response(guest, 'POST', '/api/albums/' + protected['id'] + '/unlock', {'password': password})
        unlocked, _ = response(guest, 'GET', '/api/albums/' + protected['id'])
        assert unlocked['album'].get('locked') is False
        assert any(item['id'] == descendant['id'] for item in unlocked['album']['children'])
        response(guest, 'GET', '/api/albums/' + descendant['id'])
        contents, _ = response(guest, 'GET', '/api/images?album=' + descendant['id'])
        assert locked_image['id'] in ids(contents)
        media(guest, locked_image, private_cache=True)
        # Unlock grants access by known album/media URL, not public discovery.
        listing, _ = response(guest, 'GET', '/api/albums')
        assert not ({protected['id'], descendant['id']} & ids(listing))
        listing, _ = response(guest, 'GET', '/api/images')
        assert locked_image['id'] not in ids(listing)
        changed_password = 'changed-album-password-456'
        changed = edit(alice, protected, password=changed_password)
        assert changed['password_protected'] is True and 'password_hash' not in changed
        media(guest, locked_image, 404)
        response(guest, 'POST', '/api/albums/' + protected['id'] + '/unlock', {'password': password}, expected=403)
        response(guest, 'POST', '/api/albums/' + protected['id'] + '/unlock', {'password': changed_password})
        media(guest, locked_image, private_cache=True)
        SCENARIOS.append('album-password unlock uses CSRF and session proof, hides children before unlock, keeps discovery closed and revokes proof on password changes')

        covers = album(alice, 'Explicit covers')
        first = upload(alice, image, album_id=covers['id'], title='First public cover')
        second = upload(alice, image, album_id=covers['id'], title='Second public cover')
        private_cover = upload(alice, image, album_id=covers['id'], title='Private selected cover', visibility='private')
        selected = edit(alice, covers, cover_image_id=first['id'])
        assert selected['cover_image_id'] == first['id']
        visible, _ = response(guest, 'GET', '/api/albums/' + covers['id'])
        assert visible['album']['cover_image_id'] == first['id']
        edit(alice, covers, cover_image_id=private_cover['id'])
        own, _ = response(alice, 'GET', '/api/albums/' + covers['id'])
        assert own['album']['cover_image_id'] == private_cover['id']
        visible, _ = response(guest, 'GET', '/api/albums/' + covers['id'])
        assert visible['album']['cover_image_id'] in {first['id'], second['id']}
        assert visible['album']['image_count'] == 2
        elsewhere = upload(alice, image, title='Not in album')
        response(alice, 'PATCH', '/api/albums/' + covers['id'], {'cover_image_id': elsewhere['id']}, expected=(404, 422))
        response(bob, 'PATCH', '/api/albums/' + covers['id'], {'cover_image_id': second['id']}, expected=404)
        reset = edit(alice, covers, cover_image_id=None)
        assert reset['cover_image_id'] in {first['id'], second['id'], private_cover['id']}
        SCENARIOS.append('explicit covers require same-album ownership and never expose private selected covers to other viewers')

        moved_private = edit(alice, private_child, parent_id=None)
        assert moved_private['visibility'] == 'private'
        media(guest, hidden, 404)
        unlisted_root = album(alice, 'Unlisted root', visibility='unlisted')
        unlisted_child = album(alice, 'Unlisted child', parent_id=unlisted_root['id'])
        moved_unlisted = edit(alice, unlisted_child, parent_id=None)
        assert moved_unlisted['visibility'] == 'unlisted'
        # Leaving password protection cannot silently publish previously guarded files.
        moved_password = edit(alice, descendant, parent_id=None)
        assert moved_password['visibility'] == 'private'
        media(guest, locked_image, 404)
        protected_again = album(alice, 'Another password root', password=password)
        password_image = upload(alice, image, album_id=protected_again['id'], title='Image moved from password album')
        fresh = album(alice, 'Created from protected result', image_ids=[password_image['id']])
        detail, _ = response(alice, 'GET', '/api/images/' + password_image['id'])
        assert detail['image']['album_id'] == fresh['id'] and detail['image']['visibility'] == 'private'
        media(guest, password_image, 404)
        SCENARIOS.append('moving albums or images out of restricted ancestors preserves the stricter effective privacy')

        # Exercise a real brute-force boundary without expanding a full ACL matrix.
        rate_album = album(alice, 'Unlock rate limit', password=password)
        attacker = h.Client(base)
        attacker.session()
        for attempt in range(10):
            response(attacker, 'POST', '/api/albums/' + rate_album['id'] + '/unlock', {'password': 'bad-password'}, expected=403)
        response(attacker, 'POST', '/api/albums/' + rate_album['id'] + '/unlock', {'password': password}, expected=429)
        SCENARIOS.append('repeated bad album passwords hit the bounded per-album/IP rate limit')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/albums5.py', 'scope': 'focused hierarchy/password/cover workflows using isolated SQLite and synthetic PNG only', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP server and temporary SQLite/media/session data removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused album workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'albums-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
