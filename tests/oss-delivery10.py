#!/usr/bin/env python3
"""Private OSS redirect workflow fixtures; no provider request or real credentials."""
from __future__ import annotations

import contextlib
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import urllib.request
import urllib.parse
import urllib.error

import integration as h

GROUPS = []
REQUESTS = 0
PROFILE = {'driver': 'oss', 'endpoint': 'https://objects.example.test', 'region': 'cn-test',
           'bucket': 'fixturebucket', 'access_key_id': 'fixture-key',
           'access_key_secret': 'synthetic-secret-not-production', 'prefix': 'gallery'}
ORIGIN = 'https://fixturebucket.objects.example.test'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, newurl):
        return None


class Client(h.Client):
    def __init__(self, base):
        super().__init__(base)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                                 urllib.request.HTTPCookieProcessor(self.cookies), NoRedirect())

    def request(self, method, path, body=None, headers=None):
        if method != 'HEAD': return super().request(method, path, body, headers)
        req = urllib.request.Request(self.base + path, headers=dict(headers or {}), method='HEAD')
        try: response = self.opener.open(req, timeout=20)
        except urllib.error.HTTPError as error: response = error
        with response:
            return response.status, response.read(), response.headers


@contextlib.contextmanager
def environment(values):
    saved = {key: value for key, value in os.environ.items() if key.startswith('APP_')}
    for key in list(os.environ):
        if key.startswith('APP_'): del os.environ[key]
    os.environ.update(values)
    try: yield
    finally:
        for key in list(os.environ):
            if key.startswith('APP_'): del os.environ[key]
        os.environ.update(saved)


def request(client, method, path, status, body=None, headers=None):
    global REQUESTS
    actual, data, returned = client.mutate(method, path, body, headers)
    REQUESTS += 1
    assert actual == status, 'Unexpected response for synthetic redirect workflow'
    return data, returned


def fingerprint():
    value = {'driver': PROFILE['driver'], 'endpoint': PROFILE['endpoint'].rstrip('/').lower(),
             'region': PROFILE['region'], 'bucket': PROFILE['bucket'], 'prefix': PROFILE['prefix'], 'path_style': False}
    return hashlib.sha256(json.dumps(value, separators=(',', ':')).encode()).hexdigest()


def redirect(client, path, method='GET', extra=None):
    body, headers = request(client, method, path, 302, headers=extra)
    location = headers.get('Location', '')
    value = urllib.parse.urlsplit(location)
    assert value.scheme == 'https' and value.netloc == 'fixturebucket.objects.example.test'
    query = urllib.parse.parse_qs(value.query, strict_parsing=True)
    assert query['x-oss-signature-version'] == ['OSS4-HMAC-SHA256']
    assert query['x-oss-expires'] == ['60']
    assert query['x-oss-additional-headers'] == ['host']
    assert len(query['x-oss-signature'][0]) == 64
    assert 'synthetic-secret-not-production' not in location
    assert 'no-store' in headers.get('Cache-Control', '')
    assert 'private' in headers.get('Cache-Control', '')
    assert headers.get('Referrer-Policy') == 'no-referrer'
    assert 'Cookie' in headers.get('Vary', '') and 'Authorization' in headers.get('Vary', '')
    assert body == b''
    return value.path, query['x-oss-signature'][0]


def pin(database, ids):
    with sqlite3.connect(database) as db:
        for image_id in ids:
            db.execute('UPDATE images SET storage_profile=?,storage_fingerprint=? WHERE id=?',
                       ('fixture-oss', fingerprint(), image_id))


def main():
    image = h.png()
    values = {'APP_MEDIA_DELIVERY': 'oss-redirect', 'APP_MEDIA_URL_TTL': '60',
              'APP_STORAGE_DRIVER': 'local', 'APP_STORAGE_PROFILE': 'local',
              'APP_STORAGE_PROFILES': json.dumps({'fixture-oss': PROFILE})}
    with tempfile.TemporaryDirectory(prefix='oss-delivery10-') as temporary, environment(values):
        var = Path(temporary) / 'var'
        with h.server(var_dir=var) as (base, _):
            alice, bob, manager, guest = (Client(base) for _ in range(4))
            owner = h.register(alice, 'delivery_owner')
            h.register(bob, 'delivery_other')
            staff = h.register(manager, 'delivery_staff')
            guest.session()
            database = var / 'gallery.sqlite'
            with sqlite3.connect(database) as db:
                db.execute("UPDATE users SET role='manager' WHERE id=?", (staff['id'],))
            local, _ = h.successful_upload(alice, image, {'title': 'local fallback'})
            public, _ = h.successful_upload(alice, image, {'title': 'remote public'})
            private, _ = h.successful_upload(alice, image, {'title': 'remote private', 'visibility': 'private'})
            expired, _ = h.successful_upload(alice, image, {'title': 'remote expired'})
            pending, _ = h.successful_upload(alice, image, {'title': 'remote pending'})
            album, _ = request(alice, 'POST', '/api/albums', 201,
                               {'title': 'password ancestor', 'password': 'synthetic-album-proof'})
            protected, _ = h.successful_upload(alice, image, {'album_id': album['album']['id']})
            pin(database, [public['id'], private['id'], expired['id'], pending['id'], protected['id']])
            with sqlite3.connect(database) as db:
                db.execute("UPDATE images SET expires_at='2020-01-01T00:00:00Z' WHERE id=?", (expired['id'],))
                db.execute("UPDATE images SET moderation_status='pending' WHERE id=?", (pending['id'],))
                db.execute("INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES(?, 'media', ?, 'original')",
                           ('/image/2026/synthetic-old-link.png', public['id']))
                db.execute("INSERT INTO retained_media_assets(image_id,kind,object_key,mime,size,sha256,storage_profile,fingerprint,state) VALUES(?, 'frame', ?, 'image/png', ?, ?, 'fixture-oss', ?, 'ready')",
                           (private['id'], 'retained-media/' + private['id'] + '.frame.png', len(image), hashlib.sha256(image).hexdigest(), fingerprint()))
                db.execute("INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES(?, 'media', ?, 'frame')",
                           ('/image/2026/synthetic-old-frame.fr.png', private['id']))
            # Pinning does not touch local fixture bytes. Redirect success must not
            # depend on them or on a reachable object endpoint.
            before_temp = list((var / 'remote-read').glob('*')) if (var / 'remote-read').exists() else []
            data, _ = request(guest, 'GET', '/media/' + local['id'] + '/original', 200)
            assert data == image
            path, get_signature = redirect(guest, '/media/' + public['id'] + '/original')
            assert path.startswith('/gallery/')
            _, head_signature = redirect(guest, '/media/' + public['id'] + '/original', 'HEAD')
            assert get_signature != head_signature
            redirect(guest, '/media/' + public['id'] + '/thumb')
            redirect(guest, '/media/' + public['id'] + '/medium')
            redirect(guest, '/media/' + public['id'] + '/original', extra={'Range': 'bytes=1-8'})
            redirect(guest, '/image/2026/synthetic-old-link.png')
            GROUPS.append('Authorized ordinary and legacy media GET/HEAD produce method-bound short OSS4 URLs; local storage remains ordinary streaming')

            for who in [guest, bob]:
                _, denied = request(who, 'GET', '/media/' + private['id'] + '/original', 404)
                assert 'Location' not in denied
                _, denied = request(who, 'HEAD', '/media/' + private['id'] + '/original', 404)
                assert 'Location' not in denied
            redirect(alice, '/media/' + private['id'] + '/original')
            redirect(manager, '/media/' + private['id'] + '/original')
            for who in [guest, alice, manager]:
                _, denied = request(who, 'GET', '/media/' + expired['id'] + '/original', 404)
                assert 'Location' not in denied
            request(guest, 'GET', '/media/' + pending['id'] + '/original', 404)
            redirect(alice, '/media/' + pending['id'] + '/original')
            request(guest, 'GET', '/media/' + protected['id'] + '/original', 404)
            request(guest, 'POST', '/api/albums/' + album['album']['id'] + '/unlock', 200,
                    {'password': 'synthetic-album-proof'})
            redirect(guest, '/media/' + protected['id'] + '/original')
            GROUPS.append('Private, password-parent, moderation and expiry restrictions run before any signed URL is disclosed')

            with sqlite3.connect(database) as db:
                db.execute('UPDATE users SET content_blocked=1 WHERE id=?', (owner['id'],))
            request(guest, 'GET', '/media/' + public['id'] + '/original', 404)
            request(alice, 'GET', '/media/' + public['id'] + '/original', 404)
            redirect(manager, '/media/' + public['id'] + '/original')
            with sqlite3.connect(database) as db:
                db.execute('UPDATE users SET content_blocked=0 WHERE id=?', (owner['id'],))
                db.execute('UPDATE images SET storage_fingerprint=? WHERE id=?', ('0' * 64, public['id']))
            _, denied = request(guest, 'GET', '/media/' + public['id'] + '/original', 503)
            assert 'Location' not in denied
            with sqlite3.connect(database) as db:
                db.execute('UPDATE images SET storage_fingerprint=? WHERE id=?', (fingerprint(), public['id']))
            GROUPS.append('Blocked content preserves staff preview semantics, and a changed pinned storage identity fails without leaking a URL')

            redirect(alice, '/media/' + private['id'] + '/frame')
            redirect(alice, '/media/' + private['id'] + '/frame', 'HEAD')
            redirect(alice, '/image/2026/synthetic-old-frame.fr.png', extra={'Range': 'bytes=0-3'})
            request(guest, 'GET', '/media/' + private['id'] + '/frame', 404)
            request(bob, 'GET', '/media/' + private['id'] + '/frame', 404)
            _, _, headers = guest.request('GET', '/login')
            csp = headers.get('Content-Security-Policy', '')
            assert ORIGIN in csp and 'media-src' in csp and 'img-src' in csp
            assert "script-src 'self'" in csp and 'objects.example.test *' not in csp
            after_temp = list((var / 'remote-read').glob('*')) if (var / 'remote-read').exists() else []
            assert before_temp == after_temp == []
            GROUPS.append('Typed frame aliases inherit ACL and exact storage validation; CSP allows only the configured object origin and no materialization is created')

        with h.server(var_dir=var, site_private=True) as (base, _):
            anonymous, signed_in = Client(base), Client(base)
            anonymous.session(); signed_in.session()
            login, _ = request(signed_in, 'POST', '/api/auth/login', 200,
                               {'username': 'delivery_owner', 'password': 'Example-test-password#42'})
            signed_in.csrf = login['csrf']
            request(anonymous, 'GET', '/media/' + private['id'] + '/frame', 404)
            redirect(signed_in, '/media/' + private['id'] + '/frame')
            # Private-site pages remain behind login. Public ordinary media can
            # remain embeddable, consistent with the previous image host contract.
            _, gate = request(anonymous, 'GET', '/image/' + public['id'], 302)
            assert gate.get('Location', '').startswith('/login')
            GROUPS.append('Private-site viewer and retained-frame gates remain distinct from ordinary public hotlink access')
    report = {'format': 'oss-direct-delivery-verification-v1', 'ok': True, 'group_count': len(GROUPS),
              'groups': GROUPS, 'http_requests': REQUESTS, 'uses_synthetic_data_only': True,
              'real_provider_requests': 0, 'signed_urls_in_report': False,
              'local_remote_read_files_created': 0, 'production_changed': False}
    out = Path('/tmp/evidence/validation/cutover10/oss-delivery-report.json')
    out.parent.mkdir(parents=True, exist_ok=True);out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    main()
