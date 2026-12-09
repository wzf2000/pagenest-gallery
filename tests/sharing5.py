#!/usr/bin/env python3
"""Focused oEmbed privacy and a working, credential-free ShareX configuration."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import subprocess
import urllib.parse
import xml.etree.ElementTree as ET

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def request(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    allowed = expected if isinstance(expected, tuple) else (expected,)
    assert status in allowed, (method, path, status, data)
    return data, returned


def embed(image, base, **parameters):
    return '/oembed?' + urllib.parse.urlencode({'url': base + '/image/' + image['id'], **parameters})


def upload(client, image, **fields):
    status, body, _ = client.upload(image, fields)
    assert status == 201, (status, body)
    return body['items'][0]


def main():
    png = subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(1600,900);imagefill($i,0,0,imagecolorallocate($i,60,140,190));imagepng($i);imagedestroy($i);'])
    with h.server() as (base, var):
        owner, guest = h.Client(base), h.Client(base)
        h.register(owner, 'sharing5_owner')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('INSERT INTO site_settings(name,value) VALUES (?,?)', ('site.name', json.dumps('Synthetic branded gallery')))
        public = upload(owner, png, title='Synthetic public photograph')
        data, headers = request(guest, 'GET', embed(public, base))
        assert data['type'] == 'photo' and data['version'] == '1.0'
        assert data['provider_name'] == 'Synthetic branded gallery'
        assert (data['width'], data['height']) == (1280, 720)
        assert data['url'] == base + '/media/' + public['id'] + '/medium'
        assert data['author_url'] == base + '/user/sharing5_owner'
        assert data['thumbnail_url'] == base + '/media/' + public['id'] + '/thumb'
        assert (data['thumbnail_width'], data['thumbnail_height']) == (320, 180)
        assert 'private' not in data and not {'original_path', 'password_hash', 'storage_profile'} & data.keys()
        assert 'no-store' in headers['Cache-Control']
        smaller, _ = request(guest, 'GET', embed(public, base, maxwidth=400, maxheight=200))
        assert (smaller['width'], smaller['height']) == (320, 180)
        assert smaller['url'].endswith('/thumb')
        request(guest, 'GET', embed(public, base, maxwidth=100), expected=422)
        request(guest, 'GET', embed(public, base, maxwidth=0), expected=422)
        xml_body, xml_headers = request(guest, 'GET', embed(public, base, format='xml'))
        assert xml_headers.get_content_type() in ('text/xml', 'application/xml')
        parsed = ET.fromstring(xml_body)
        assert parsed.tag == 'oembed'
        assert {field.tag: field.text or '' for field in parsed} == {name: str(value) for name, value in data.items()}
        request(guest, 'GET', '/oembed?' + urllib.parse.urlencode({'url': 'https://other.invalid/image/' + public['id']}), expected=422)
        request(guest, 'GET', '/oembed?' + urllib.parse.urlencode({'url': base + '/media/' + public['id'] + '/original'}), expected=422)
        request(guest, 'POST', embed(public, base), {}, expected=405)
        SCENARIOS.append('JSON and XML photo oEmbed agree, accept only local viewer URLs, report real bounded preview dimensions and reject unsupported sizes/paths')

        private = upload(owner, png, visibility='private')
        unlisted = upload(owner, png, visibility='unlisted')
        request(guest, 'GET', embed(private, base), expected=404)
        request(owner, 'GET', embed(private, base), expected=401)
        request(guest, 'GET', embed(unlisted, base), expected=401)
        request(owner, 'GET', embed(unlisted, base))
        # Owners may preview moderated files locally, but that privilege is
        # deliberately insufficient to publish oEmbed metadata externally.
        for state in ['pending', 'rejected']:
            with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                db.execute('UPDATE images SET moderation_status = ? WHERE id = ?', (state, public['id']))
            request(owner, 'GET', embed(public, base), expected=404)
            request(guest, 'GET', embed(public, base), expected=404)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET moderation_status = 'approved' WHERE id = ?", (public['id'],))
        protected, _ = request(owner, 'POST', '/api/albums', {'title': 'Password album', 'password': 'album-password-123'}, 201)
        parent = protected['album']
        guarded = upload(owner, png, album_id=parent['id'])
        request(owner, 'GET', embed(guarded, base), expected=401)
        request(guest, 'GET', embed(guarded, base), expected=404)
        guest.session()
        request(guest, 'POST', '/api/albums/' + parent['id'] + '/unlock', {'password': 'album-password-123'})
        request(guest, 'GET', embed(guarded, base), expected=401)
        # A real uploader template leaves keys out of downloads and still works
        # after the owner explicitly inserts a separately created API key.
        request(guest, 'GET', '/api/sharex-config', expected=401)
        config, headers = request(owner, 'GET', '/api/sharex-config')
        assert config['Name'] == 'Synthetic branded gallery'
        assert '.sxcu' in headers['Content-Disposition']
        assert config['Headers'] == {'X-API-Key': 'API_KEY'}
        assert config['RequestURL'] == base + '/api/1/upload'
        assert config['FileFormName'] == 'source' and config['Body'] == 'MultipartFormData'
        assert config['URL'] == '{json:image.url}' and 'DeletionURL' not in config
        key, _ = request(owner, 'POST', '/api/keys', {'name': 'ShareX synthetic test'}, 201)
        assert key['key'] not in json.dumps(config)
        api = h.Client(base)
        status, result, _ = api.upload(png, config['Arguments'], file_field=config['FileFormName'], path='/api/1/upload', headers={'X-API-Key': key['key']})
        assert status == 200 and result['image']['url'].startswith(base + '/media/')
        request(api, 'GET', '/api/sharex-config', expected=400, headers={'Authorization': 'Bearer ' + key['key']})
        SCENARIOS.append('private/password content never becomes publicly embeddable; ShareX download has a placeholder and a separately supplied key performs a real upload')

    with h.server(site_private=True) as (base, _):
        owner, guest = h.Client(base), h.Client(base)
        h.register(owner, 'sharing5_private')
        image = upload(owner, h.png())
        request(guest, 'GET', embed(image, base), expected=401)
        request(owner, 'GET', embed(image, base))
    with h.server(features={'oembed': False, 'api_v1': False}) as (base, _):
        user = h.Client(base)
        h.register(user, 'sharing5_disabled')
        request(user, 'GET', '/oembed?' + urllib.parse.urlencode({'url': base + '/image/' + 'a' * 20}), expected=403)
        request(user, 'GET', '/api/sharex-config', expected=403)
    with h.server(features={'accounts': False}) as (base, _):
        guest = h.Client(base)
        guest.session()
        image = upload(guest, h.png())
        body, _ = request(guest, 'GET', embed(image, base))
        assert body['type'] == 'photo' and 'author_name' not in body
        request(guest, 'GET', '/api/sharex-config', expected=403)
    SCENARIOS.append('private-site gates and disabled sharing/upload API modules remain enforced while public guest oEmbed works with accounts disabled')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/sharing5.py', 'scope': 'JSON oEmbed, privacy and a placeholder-only ShareX uploader template; no external website or production data', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned temporary PHP services, SQLite/media/session fixtures removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused sharing workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'sharing-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
