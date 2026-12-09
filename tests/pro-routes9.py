#!/usr/bin/env python3
"""Focused viewer-route/language workflows; only disposable synthetic accounts/media."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import urllib.error
import urllib.parse
import urllib.request

import integration as h

OUT = Path('/tmp/evidence/validation/phase9')
GROUPS = []
REQUESTS = 0


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(client, method, path, body=None, expected=200, headers=None):
    global REQUESTS
    REQUESTS += 1
    status, payload, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, payload)
    return payload, returned


def raw(client, path, expected=200, method='GET', headers=None):
    global REQUESTS
    REQUESTS += 1
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(client.cookies), NoRedirect())
    try:
        result = opener.open(urllib.request.Request(client.base + path, headers=headers or {}, method=method), timeout=20)
    except urllib.error.HTTPError as error:
        result = error
    with result:
        data = result.read()
        assert result.status == expected, (method, path, result.status, data[:200])
        return data, result.headers


def configure(admin, **parts):
    return request(admin, 'PATCH', '/api/manage/presentation-routes', parts)[0]['presentation']


def upload(client, data, **fields):
    status, result, _ = client.upload(data, fields)
    assert status == 201, result
    return result['items'][0]


def promote(var, username, role='admin'):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role=? WHERE username=?', (role, username))


def main():
    image_data = h.png()
    with h.server() as (base, var):
        admin, owner, manager, guest = [h.Client(base) for _ in range(4)]
        h.register(admin, 'routes_admin')
        identity = h.register(owner, 'routes_owner')
        h.register(manager, 'routes_manager')
        promote(var, 'routes_admin'); promote(var, 'routes_manager', 'manager')
        admin.session(); manager.session(); owner.session(); guest.session()
        public = upload(owner, image_data, title='Blue Sky')
        other = upload(owner, image_data, title='Other Public')
        private = upload(owner, image_data, title='UNIQUE PRIVATE TITLE', visibility='private')
        expired = upload(owner, image_data, title='UNIQUE EXPIRED TITLE')
        album = request(owner, 'POST', '/api/albums', {'title': '旅行相册'}, 201)[0]['album']
        locked = request(owner, 'POST', '/api/albums', {'title': 'UNIQUE LOCKED TITLE', 'password': 'routes-locked-password'}, 201)[0]['album']
        guarded = upload(owner, image_data, title='UNIQUE LOCKED IMAGE', album_id=locked['id'])
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET expires_at='2000-01-01T00:00:00Z' WHERE id=?", (expired['id'],))

        settings = request(admin, 'GET', '/api/manage/presentation-routes')[0]
        assert settings['configuration_valid'] is True
        default = settings['presentation']
        assert default['routes'] == {'image': 'image', 'album': 'album', 'user': 'user', 'seo': False}
        assert default['languages']['enabled'] is False and default['language'] == 'zh-CN'
        assert public['url_viewer'] == base + '/image/' + public['id']
        _, headers = raw(guest, '/image/' + public['id'])
        assert 'Location' not in headers
        request(guest, 'POST', '/api/language', {'language': 'en'}, 409)
        assert request(guest, 'GET', '/api/site')[1]['Content-Language'] == 'zh-CN'
        GROUPS.append('Disabled defaults retain original viewer URLs and Chinese presentation; language cookies confer no permissions')

        chosen = configure(admin, routes={'image': 'pictures', 'album': 'collections', 'user': 'people', 'seo': True},
            languages={'enabled': True, 'default': 'zh-CN', 'automatic': True})
        assert chosen['routes']['image'] == 'pictures' and chosen['languages']['supported'] == ['zh-CN', 'en']
        expected = '/pictures/' + public['id'] + '/blue-sky'
        _, headers = raw(guest, '/image/' + public['id'] + '?sort=oldest', 301)
        assert headers['Location'] == expected + '?sort=oldest'
        _, headers = raw(guest, '/pictures/' + public['id'] + '/wrong-slug', 301, method='HEAD')
        assert headers['Location'] == expected
        raw(guest, expected)
        result, _ = request(owner, 'GET', '/api/images/' + public['id'])
        assert result['image']['url_viewer'] == base + expected
        assert result['image']['url'] == base + '/media/' + public['id'] + '/original'
        assert owner.request('GET', '/media/' + public['id'] + '/original')[1] == image_data
        album_path = '/collections/' + album['id'] + '/' + urllib.parse.quote('旅行相册')
        _, headers = raw(guest, '/album/' + album['id'], 301)
        assert headers['Location'] == album_path
        raw(guest, album_path)
        _, headers = raw(guest, '/user/routes_owner/albums', 301)
        assert headers['Location'] == '/people/routes_owner/albums'
        configure(admin, routes={'image': 'photos'})
        _, headers = raw(guest, expected, 301)
        assert headers['Location'] == '/photos/' + public['id'] + '/blue-sky'
        assert request(admin, 'GET', '/api/site')[0]['site']['presentation']['aliases']['image'] == ['image', 'pictures', 'photos']
        GROUPS.append('Custom image/album/user prefixes and Unicode SEO slugs persist; canonical and previous prefixes still resolve, queries survive, and real media paths stay stable')

        for item, sentinel in [(private, b'UNIQUE PRIVATE TITLE'), (expired, b'UNIQUE EXPIRED TITLE'), (guarded, b'UNIQUE LOCKED IMAGE')]:
            body, headers = raw(guest, '/photos/' + item['id'] + '/guessed')
            assert 'Location' not in headers and sentinel not in body
            request(guest, 'GET', '/api/images/' + item['id'], expected=404)
        body, headers = raw(guest, '/collections/' + locked['id'] + '/guessed')
        assert 'Location' not in headers and b'UNIQUE LOCKED TITLE' not in body
        _, headers = raw(owner, '/photos/' + private['id'] + '/wrong', 301)
        assert headers['Location'].endswith('/unique-private-title')
        # A historical alias must win over a matching newly configured prefix.
        collision = '/photos/' + public['id']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES(?,?,?,NULL)',
                (collision, 'image', private['id']))
        _, headers = raw(guest, collision, 404)
        assert 'Location' not in headers
        _, headers = raw(owner, collision, 302)
        assert private['id'] in headers['Location'] and public['id'] not in headers['Location']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('DELETE FROM legacy_aliases WHERE path=?', (collision,))
            db.execute('UPDATE users SET content_blocked=1 WHERE id=?', (identity['id'],))
        body, headers = raw(guest, '/photos/' + other['id'] + '/guessed')
        assert 'Location' not in headers and b'Other Public' not in body
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('UPDATE users SET content_blocked=0 WHERE id=?', (identity['id'],))
        GROUPS.append('SEO redirects consult ordinary private/password/expiry/blocked ACLs before revealing titles, and explicit historical aliases retain precedence')

        for value in ['api', 'auth', 'assets', 'media', 'login', 'manage', 'system', 'admin', 'user', 'collections', '/pictures', 'Upper', '../escape', 'bad/slash', 'a%2fb', 'a\\b', 'a' * 33]:
            request(admin, 'PATCH', '/api/manage/presentation-routes', {'routes': {'image': value}}, 422)
        for fields in [{'routes': {'seo': 'true'}}, {'languages': {'default': 'fr'}}, {'languages': {'automatic': 1}},
                {'routes': {'unknown': 'value'}}, {'languages': {'supported': ['fr']}}]:
            request(admin, 'PATCH', '/api/manage/presentation-routes', fields, 422)
        assert request(admin, 'GET', '/api/manage/presentation-routes')[0]['presentation']['routes']['image'] == 'photos'
        request(manager, 'GET', '/api/manage/presentation-routes', expected=403)
        request(guest, 'GET', '/api/manage/presentation-routes', expected=401)
        request(admin, 'PATCH', '/api/manage/presentation-routes', {'routes': {'seo': False}}, 403, {'X-CSRF-Token': 'wrong'})
        key = request(admin, 'POST', '/api/keys', {'name': 'Synthetic routes proof'}, 201)[0]['key']
        request(admin, 'GET', '/api/manage/presentation-routes', expected=400, headers={'Authorization': 'Bearer ' + key})
        request(guest, 'POST', '/api/language', {'language': 'en'}, 403, {'X-CSRF-Token': 'wrong'})
        request(guest, 'POST', '/api/language', {'language': 'fr'}, 422)
        GROUPS.append('Reserved, conflicting, malformed and unknown options are rejected atomically; settings require an administrator browser and CSRF, while ordinary language choices are bounded')

        for accept, expected_language in [('en-US,en;q=0.8,zh-CN;q=0.4', 'en'), ('zh-TW;q=0.9,en;q=0.4', 'zh-CN'),
                ('en;q=0,zh;q=0.4', 'zh-CN'), ('fr;q=1,en;q=0.5', 'en'), ('en;q=9', 'zh-CN')]:
            payload, headers = request(guest, 'GET', '/api/site', headers={'Accept-Language': accept})
            assert payload['site']['presentation']['language'] == expected_language
            assert headers['Content-Language'] == expected_language
        changed, headers = request(guest, 'POST', '/api/language', {'language': 'en'})
        assert changed['presentation']['language'] == 'en'
        assert any('gallery_language=en' in entry and 'HttpOnly' in entry and 'SameSite=Lax' in entry for entry in headers.get_all('Set-Cookie'))
        assert request(guest, 'GET', '/api/site', headers={'Accept-Language': 'zh-CN'})[0]['site']['presentation']['language'] == 'en'
        request(guest, 'POST', '/api/language', {'language': 'auto'})
        assert request(guest, 'GET', '/api/site', headers={'Accept-Language': 'zh-CN'})[0]['site']['presentation']['language'] == 'zh-CN'
        _, headers = request(guest, 'GET', '/api/site', headers={'Cookie': 'gallery_language=%0D%0AX-Evil%3A1', 'Accept-Language': 'en'})
        assert headers['Content-Language'] == 'en' and headers.get('X-Evil') is None
        # This intentionally supplied Cookie header omitted the browser session,
        # so synchronize the newly issued session/CSRF before further mutations.
        guest.session()
        configure(admin, languages={'automatic': False, 'default': 'en'})
        request(guest, 'POST', '/api/language', {'language': 'auto'}, 422)
        assert request(guest, 'GET', '/api/site', headers={'Accept-Language': 'zh-CN'})[0]['site']['presentation']['language'] == 'en'
        # Corrupt optional customization falls back to safe native paths and remains repairable.
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE site_settings SET value='broken-json' WHERE name='pro.presentation.routes'")
        repaired = request(admin, 'GET', '/api/manage/presentation-routes')[0]
        assert repaired['configuration_valid'] is False and repaired['presentation']['routes']['image'] == 'image'
        configure(admin, routes={'image': 'pictures'})
        assert request(admin, 'GET', '/api/manage/presentation-routes')[0]['configuration_valid'] is True

    with h.server(site_private=True) as (base, var):
        admin, guest = h.Client(base), h.Client(base)
        h.register(admin, 'routes_private_admin'); promote(var, 'routes_private_admin'); admin.session(); guest.session()
        item = upload(admin, image_data, title='Private Site Never In Location')
        private_item = upload(admin, image_data, title='Private File Still Protected', visibility='private')
        configure(admin, routes={'image': 'pictures', 'seo': True}, languages={'enabled': True, 'automatic': True})
        _, headers = raw(guest, '/pictures/' + item['id'] + '/guessed', 302)
        assert headers['Location'].startswith('/login?next=') and 'private-site-never' not in headers['Location']
        request(guest, 'POST', '/api/language', {'language': 'en'})
        request(guest, 'GET', '/api/images/' + item['id'], expected=401)
        # The original site's private gate deliberately preserves public file
        # hotlinks; language selection must preserve each file's existing ACL.
        assert guest.request('GET', '/media/' + item['id'] + '/original')[0] == 200
        assert guest.request('GET', '/media/' + private_item['id'] + '/original')[0] == 404
    GROUPS.append('Language negotiation, explicit preference and automatic reset are bounded and private-site safe; damaged optional routing configuration remains recoverable')

    report = {'format': 'pro-routes-language-v1', 'ok': True, 'groups': GROUPS, 'group_count': len(GROUPS),
        'http_requests': REQUESTS, 'contains_private_data': False, 'production_changed': False,
        'uses_synthetic_accounts_and_media': True, 'external_requests': 0, 'setup_http_requests_excluded': True,
        'translation_scope': 'Core developer-marked interface labels; not every server error or user content'}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'routes-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    main()
