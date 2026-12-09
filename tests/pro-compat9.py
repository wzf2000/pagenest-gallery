#!/usr/bin/env python3
"""Viewer presentation, legacy deletion and plugin policy coexist without broad URL exceptions."""
from __future__ import annotations
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import urllib.parse
import xml.etree.ElementTree as ET

import integration as h

GROUPS = []
REQUESTS = 0


def request(client, method, path, data=None, expected=200):
    global REQUESTS
    REQUESTS += 1
    status, body, headers = client.mutate(method, path, data)
    assert status == expected, (method, path, status, body)
    return body, headers


def main():
    original = {k: v for k, v in os.environ.items() if k.startswith('APP_')}
    try:
        for key in original: del os.environ[key]
        with tempfile.TemporaryDirectory(prefix='gallery-pro-compat-') as temp:
            captcha = Path(temp) / 'captcha.json'
            captcha.write_text(json.dumps({'provider': 'turnstile', 'site_key': 'syntheticSiteKey123', 'secret': 'syntheticSecretDontUse'}))
            captcha.chmod(0o600)
            os.environ['APP_CAPTCHA_AUTH_FILE'] = str(captcha)
            with h.server() as (base, var):
                admin, guest = h.Client(base), h.Client(base)
                identity = h.register(admin, 'compat9_admin')
                with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                    db.execute("UPDATE users SET role='admin' WHERE id=?", (identity['id'],))
                admin.session(); guest.session()
                request(admin, 'PATCH', '/api/manage/presentation-routes', {'routes': {'image': 'pictures', 'album': 'collections', 'user': 'members', 'seo': True}})
                status, uploaded, _ = admin.upload(h.png(), {'title': 'Synthetic Blue Sky'})
                assert status == 201
                photo = uploaded['items'][0]
                assert '/pictures/' + photo['id'] + '/synthetic-blue-sky' in photo['url_viewer']
                target = '/oembed?' + urllib.parse.urlencode({'url': photo['url_viewer']})
                body, _ = request(guest, 'GET', target)
                raw, _ = request(guest, 'GET', target + '&format=xml')
                assert body['type'] == 'photo' and ET.fromstring(raw).findtext('url') == body['url']
                status, private, _ = admin.upload(h.png(), {'title': 'Never reveal this title', 'visibility': 'private'})
                assert status == 201
                request(guest, 'GET', '/oembed?' + urllib.parse.urlencode({'url': private['items'][0]['url_viewer']}), expected=404)
                GROUPS.append('Configured SEO viewer URLs resolve through JSON/XML oEmbed without weakening private-image access')

                status, legacy, _ = guest.upload(h.png(), {'action': 'upload', 'title': 'Synthetic guest image'}, path='/json')
                assert status == 200
                image = legacy['image']
                assert '/pictures/' in image['url_viewer']
                delete = urllib.parse.urlsplit(image['delete_url'])
                assert delete.path.startswith('/image/' + image['id'] + '/delete/') and not delete.query and not delete.fragment
                request(guest, 'GET', delete.path)
                request(guest, 'GET', '/api/images/' + image['id'])
                request(guest, 'POST', delete.path, {})
                request(guest, 'GET', '/api/images/' + image['id'], expected=404)
                GROUPS.append('Legacy guest deletion retains a stable capability path under custom viewer prefixes; GET does not delete and CSRF POST does')

                request(admin, 'PATCH', '/api/manage/abuse', {'captcha_enabled': True, 'captcha_actions': ['upload'], 'captcha_bearer_exempt': True})
                page = '/upload-plugin?' + urllib.parse.urlencode({'parent_origin': base, 'channel': 'ab' * 24, 'mode': 'iframe'})
                body, headers = request(guest, 'GET', page)
                policy = dict(part.strip().split(' ', 1) for part in headers['Content-Security-Policy'].split(';'))
                assert policy['frame-ancestors'] == base
                assert 'https://challenges.cloudflare.com' in policy['script-src']
                assert 'https://challenges.cloudflare.com' in policy['frame-src']
                assert "'unsafe-inline'" not in headers['Content-Security-Policy'] and "'unsafe-eval'" not in headers['Content-Security-Policy']
                assert b'syntheticSecretDontUse' not in body and headers['Referrer-Policy'] == 'no-referrer'
                with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                    before = db.execute('SELECT COUNT(*) FROM images').fetchone()[0]
                status, rejected, _ = guest.upload(h.png(), {'title': 'Missing proof'})
                assert status == 422
                with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                    assert db.execute('SELECT COUNT(*) FROM images').fetchone()[0] == before
                GROUPS.append('Plugin framing stays exact while inheriting only the configured CAPTCHA vendor policy; missing proof never commits an upload')
        report = {'format': 'pro-cross-module-compat-v1', 'ok': True, 'groups': GROUPS, 'group_count': len(GROUPS),
                  'targeted_requests': REQUESTS, 'uses_synthetic_accounts_and_media': True, 'contains_private_data': False,
                  'production_changed': False, 'external_provider_requests': 0}
        out = Path('/tmp/evidence/validation/phase9'); out.mkdir(parents=True, exist_ok=True)
        (out / 'cross-module-compat-report.json').write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps(report))
    finally:
        for key in list(os.environ):
            if key.startswith('APP_'): del os.environ[key]
        os.environ.update(original)


if __name__ == '__main__': main()
