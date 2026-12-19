#!/usr/bin/env python3
"""Explicit old paths retain owner/ancestor ACL; fixtures contain no real data."""
from __future__ import annotations

import http.cookiejar
import json
from pathlib import Path
import sqlite3
import urllib.error
import urllib.parse
import urllib.request

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5-migration'
SCENARIOS = []


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def redirect(client, path, location, method='GET', expected=302):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
        urllib.request.HTTPCookieProcessor(client.cookies), NoRedirect())
    req = urllib.request.Request(client.base + path, method=method)
    try:
        response = opener.open(req, timeout=20)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        assert response.status == expected, (path, response.status, response.read())
        assert response.headers['Location'] == location, (path, response.headers['Location'])
        assert response.read() == b''
        assert 'no-store' in response.headers['Cache-Control']


def aliases(var, rows):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        # The compatibility module is optional with the pre-migration schema.
        # Fresh schema versions may create this table themselves.
        db.execute('''CREATE TABLE IF NOT EXISTS legacy_aliases (
            path TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id TEXT NOT NULL, variant TEXT)''')
        db.executemany('INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES (?,?,?,?)', rows)


def upload(owner, data, **fields):
    status, result, _ = owner.upload(data, fields)
    assert status == 201, result
    return result['items'][0]


def main():
    data = h.png()
    with h.server() as (base, var):
        owner, guest = h.Client(base), h.Client(base)
        h.register(owner, 'legacy_owner')
        guest.session()
        public = upload(owner, data)
        private = upload(owner, data, visibility='private')
        unlisted = upload(owner, data, visibility='unlisted')
        parent, _ = request(owner, 'POST', '/api/albums', {'title': 'Locked legacy album', 'password': 'legacy-password'}, 201)
        parent = parent['album']
        child, _ = request(owner, 'POST', '/api/albums', {'title': 'Hidden descendant', 'parent_id': parent['id']}, 201)
        child = child['album']
        guarded = upload(owner, data, album_id=child['id'])
        owner_id = request(owner, 'GET', '/api/session')[0]['user']['id']
        old_media = '/images/2020/01/01/legacy file.png'
        aliases(var, [
            ('/image/旧图.oldA', 'image', public['id'], None),
            ('/image/oldA', 'image', public['id'], None),
            ('/image/secret.oldB', 'image', private['id'], None),
            ('/image/oldB', 'image', private['id'], None),
            ('/album/old-parent', 'album', parent['id'], None),
            ('/album/oldParent', 'album', parent['id'], None),
            ('/album/old-child', 'album', child['id'], None),
            ('/album/oldChild', 'album', child['id'], None),
            ('/legacy_owner', 'user', owner_id, None),
            ('/legacy_owner/albums', 'user', owner_id, 'albums'),
            (old_media, 'media', public['id'], 'original'),
            ('/images/private.png', 'media', private['id'], 'original'),
            ('/images/unlisted.png', 'media', unlisted['id'], 'original'),
            ('/images/guarded.png', 'media', guarded['id'], 'original'),
            ('/images/preview.th.png', 'media', public['id'], 'thumb'),
            ('/images/bad-variant.png', 'media', public['id'], '../../original'),
            ('/image/missing-old-id', 'image', 'f' * 20, None),
            # Current API/page routes cannot be replaced by imported records.
            ('/api/auth/login', 'media', public['id'], 'original'),
            ('/login', 'image', public['id'], None),
        ])
        encoded_viewer = '/image/' + urllib.parse.quote('旧图.oldA')
        redirect(guest, encoded_viewer, '/image/' + public['id'])
        redirect(guest, '/image/any.historical.title.oldA', '/image/' + public['id'])
        redirect(guest, encoded_viewer + '/?sort=oldest&delete_token=ignored', '/image/' + public['id'], 'HEAD')
        redirect(guest, '/legacy_owner', '/user/legacy_owner')
        redirect(guest, '/legacy_owner/albums', '/user/legacy_owner/albums')
        redirect(guest, '/album/old-parent', '/album/' + parent['id'])
        redirect(guest, '/album/an-old-title.oldParent', '/album/' + parent['id'])
        request(guest, 'GET', '/image/secret.oldB', expected=404)
        request(guest, 'GET', '/image/any.oldB', expected=404)
        request(guest, 'GET', '/album/old-child', expected=404)
        request(guest, 'GET', '/album/any.oldChild', expected=404)
        request(guest, 'GET', '/image/any.unknownLegacyId', expected=404)
        redirect(owner, '/image/secret.oldB', '/image/' + private['id'])
        redirect(owner, '/album/old-child', '/album/' + child['id'])
        request(guest, 'GET', '/image/missing-old-id', expected=404)
        for flag in ['profile_private', 'content_blocked']:
            with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                db.execute('UPDATE users SET ' + flag + ' = 1 WHERE id = ?', (owner_id,))
            for path in ['/legacy_owner', '/legacy_owner/albums']:
                _, headers = request(guest, 'GET', path, expected=404)
                assert 'Location' not in headers
            redirect(owner, '/legacy_owner', '/user/legacy_owner')
            with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                db.execute('UPDATE users SET ' + flag + ' = 0 WHERE id = ?', (owner_id,))
        SCENARIOS.append('explicit public IDs resolve historical title slugs under the same ACL; hidden/blocked profiles and private/ancestor/stale aliases disclose no redirect target')

        encoded_media = urllib.parse.quote(old_media, safe='/')
        body, headers = request(guest, 'GET', encoded_media)
        assert body == data and headers.get_content_type() == 'image/png'
        assert 'Location' not in headers and '/tmp/' not in str(headers)
        body, headers = request(guest, 'HEAD', encoded_media)
        assert body == b'' and int(headers['Content-Length']) == len(data)
        body, headers = request(guest, 'GET', encoded_media, headers={'Range': 'bytes=2-9'}, expected=206)
        assert body == data[2:10] and headers['Content-Range'] == f'bytes 2-9/{len(data)}'
        body, headers = request(guest, 'GET', '/images/preview.th.png')
        ct = headers.get_content_type()
        assert (ct == 'image/webp' and body[:4] == b'RIFF' and body[8:12] == b'WEBP') or (ct == 'image/png' and body[:8] == b'\x89PNG\r\n\x1a\n'), (ct, body[:16])
        body, _ = request(guest, 'GET', '/images/unlisted.png')
        assert body == data
        request(guest, 'POST', encoded_media, {}, expected=405)
        request(guest, 'GET', '/images/bad-variant.png', expected=404)
        SCENARIOS.append('old media paths stream exact bytes through native original/PNG variant handlers, preserving MIME/HEAD/Range and rejecting mutation or malformed mappings')

        request(guest, 'GET', '/images/private.png', expected=404)
        request(guest, 'GET', '/images/guarded.png', expected=404, headers={'Range': 'bytes=999999-'})
        request(owner, 'GET', '/images/private.png')
        request(guest, 'POST', '/api/albums/' + parent['id'] + '/unlock', {'password': 'legacy-password'})
        body, headers = request(guest, 'GET', '/images/guarded.png')
        assert body == data and headers['Cache-Control'] == 'private, no-store'
        request(owner, 'PATCH', '/api/albums/' + parent['id'], {'password': 'rotated-legacy-password'})
        request(guest, 'GET', '/images/guarded.png', expected=404)
        key, _ = request(owner, 'POST', '/api/keys', {'name': 'Synthetic legacy media reader'}, 201)
        api = h.Client(base)
        body, _ = request(api, 'GET', '/images/private.png', headers={'Authorization': 'Bearer ' + key['key']})
        assert body == data
        SCENARIOS.append('legacy media keeps owner/bearer access, inherited password proof and invalidation; denied ranges disclose no media')

        for bad in ['/images%2F2020/01/01/legacy%20file.png', '/images/../images/private.png',
                    '/images/%2e%2e/images/private.png', '/images//private.png',
                    '/images/%252e%252e/private.png']:
            request(guest, 'GET', bad, expected=404)
        request(guest, 'POST', '/api/auth/login', {'username': 'legacy_owner', 'password': 'wrong'}, expected=401)
        body, headers = request(guest, 'GET', '/login')
        assert headers.get_content_type() == 'text/html' and b'<!doctype html>' in body.lower()
        request(owner, 'DELETE', '/api/images/' + public['id'])
        request(guest, 'GET', encoded_media, expected=404)
        request(guest, 'GET', encoded_viewer, expected=404)
        SCENARIOS.append('ambiguous paths never resolve aliases; native auth/pages retain priority and logical deletion invalidates every old path')

    with h.server(site_private=True) as (base, var):
        owner, guest = h.Client(base), h.Client(base)
        h.register(owner, 'legacy_private')
        image = upload(owner, data, visibility='private')
        aliases(var, [('/image/private.old', 'image', image['id'], None),
                      ('/images/private-site.png', 'media', image['id'], 'original')])
        redirect(guest, '/image/private.old?keep=old', '/login?next=%2Fimage%2Fprivate.old%3Fkeep%3Dold')
        request(guest, 'GET', '/images/private-site.png', expected=404)
        redirect(owner, '/image/private.old', '/image/' + image['id'])
        request(owner, 'GET', '/images/private-site.png')
    SCENARIOS.append('a private site gates old pages with their original next URL while private old media still requires normal owner ACL')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/legacy-routes.py', 'scope': 'explicit old path aliases with synthetic independent data only', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='temporary independent databases, files and owned services removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' legacy URL workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'legacy-routes-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
