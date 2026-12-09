#!/usr/bin/env python3
"""Focused phase-two workflows; reuses the existing isolated HTTP harness."""
from __future__ import annotations

import base64
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import urllib.request

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase2'
SCENARIOS: list[str] = []


def response(client, method, path, body=None, expected=200, headers=None):
    status, data, returned_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned_headers


def upload(client, image, **fields):
    status, data, _ = client.upload(image, fields)
    assert status == 201, (status, data)
    return data['items'][0]


def detail(client, image):
    return response(client, 'GET', '/api/images/' + image['id'])[0]['image']


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, newurl):
        return None


def main():
    image = h.png()
    with h.server() as (base, var_dir):
        alice, bob, guest = h.Client(base), h.Client(base), h.Client(base)
        h.register(alice, 'phase2_alice')
        h.register(bob, 'phase2_bob')
        public_album = response(alice, 'POST', '/api/albums', {'title': 'Shared collection', 'visibility': 'public'}, 201)[0]['album']
        private_album = response(alice, 'POST', '/api/albums', {'title': 'Private collection', 'visibility': 'private'}, 201)[0]['album']
        assert public_album['cover_url'] is None
        a = upload(alice, image, title='Alpine', album_id=public_album['id'])
        z = upload(alice, image, title='Zenith', album_id=private_album['id'])
        hidden = upload(alice, image, title='Hidden cover', visibility='private', album_id=public_album['id'])
        foreign = upload(bob, image, title='Other owner', visibility='private')

        mine = response(alice, 'GET', '/api/library')[0]['mine']
        public = response(guest, 'GET', '/api/library')[0]
        assert mine == {'images': 3, 'albums': 2, 'bytes': 3 * len(image)}
        assert public == {'public': {'images': 1}, 'mine': None}
        assert response(bob, 'GET', '/api/library')[0]['mine']['images'] == 1
        assert detail(alice, z)['effective_visibility'] == 'private'
        assert detail(alice, z)['visibility'] == 'public'
        cover = response(guest, 'GET', '/api/albums/' + public_album['id'])[0]['album']
        assert cover['cover_image_id'] == a['id'] and cover['image_count'] == 1
        assert hidden['id'] not in cover['cover_url']
        SCENARIOS.append('library totals, inherited privacy and public album cover do not leak private content')

        rows = response(alice, 'GET', '/api/images?scope=mine&sort=name')[0]['items']
        assert [x['title'] for x in rows] == ['Alpine', 'Hidden cover', 'Zenith']
        recent = response(alice, 'GET', '/api/images?scope=mine&sort=recent')[0]['items']
        oldest = response(alice, 'GET', '/api/images?scope=mine&sort=oldest')[0]['items']
        assert [x['id'] for x in recent] == list(reversed([x['id'] for x in oldest]))
        response(alice, 'GET', '/api/images?sort=arbitrary-sql', expected=422)
        SCENARIOS.append('gallery name/time sorting and unknown-sort rejection')

        response(alice, 'POST', '/api/images/bulk', {'action': 'visibility', 'ids': [a['id'], foreign['id']], 'visibility': 'unlisted'}, 404)
        assert detail(alice, a)['visibility'] == 'public'
        response(alice, 'POST', '/api/images/bulk', {'action': 'move', 'ids': [z['id']], 'album_id': None})
        moved = detail(alice, z)
        assert moved['album_id'] is None and moved['visibility'] == 'private'
        response(guest, 'GET', '/media/' + z['id'] + '/original', expected=404)
        response(alice, 'POST', '/api/images/bulk', {'action': 'move', 'ids': [a['id']], 'album_id': private_album['id']})
        assert detail(alice, a)['effective_visibility'] == 'private'
        response(alice, 'POST', '/api/images/bulk', {'action': 'visibility', 'ids': [a['id'], z['id']], 'visibility': 'unlisted'})
        assert detail(alice, z)['effective_visibility'] == 'unlisted'
        assert detail(alice, a)['effective_visibility'] == 'private'
        response(alice, 'POST', '/api/images/bulk', {'action': 'delete', 'ids': [hidden['id'], foreign['id']]}, 404)
        assert detail(alice, hidden)['id'] == hidden['id']
        response(alice, 'POST', '/api/images/bulk', {'action': 'delete', 'ids': [hidden['id'], z['id']]})
        response(alice, 'GET', '/api/images/' + hidden['id'], expected=404)
        response(alice, 'GET', '/media/' + z['id'] + '/thumb', expected=404)
        SCENARIOS.append('bulk owner isolation, atomic rejection, safe moves, visibility and deletion')

        key = response(alice, 'POST', '/api/keys', {'name': 'Phase two API'}, 201)[0]['key']
        credentials = {'X-API-Key': key}
        encoded = base64.b64encode(image).decode()
        body, _ = response(alice, 'POST', '/api/1/upload', {'source': encoded, 'title': 'Base64 plain'}, headers=credentials)
        assert body['image']['width'] == 32 and body['image']['height'] == 24
        data_uri = 'data:image/png;base64,' + encoded
        text, headers = response(alice, 'POST', '/api/1/upload', {'source': data_uri, 'format': 'txt'}, headers=credentials)
        assert headers.get_content_type() == 'text/plain' and text.decode().startswith(base + '/media/')
        original_opener = alice.opener
        alice.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(alice.cookies), NoRedirect())
        try:
            _, headers = response(alice, 'POST', '/api/1/upload', {'source': encoded, 'format': 'redirect'}, 303, credentials)
            assert headers['Location'].startswith(base + '/image/')
        finally:
            alice.opener = original_opener
        before = response(alice, 'GET', '/api/library')[0]['mine']['images']
        before_files = sorted(str(p) for p in (Path(var_dir) / 'media').rglob('*') if p.is_file())
        for invalid in [{'source': '%%%invalid'}, {'source': 'http://127.0.0.1/private'}, {'source': encoded, 'format': 'unknown'}]:
            response(alice, 'POST', '/api/1/upload', invalid, 422, credentials)
        assert response(alice, 'GET', '/api/library')[0]['mine']['images'] == before
        assert sorted(str(p) for p in (Path(var_dir) / 'media').rglob('*') if p.is_file()) == before_files
        SCENARIOS.append('Base64/data URI uploads, text/redirect outputs and failed-input cleanup')

        jpeg = subprocess.check_output(['php', '-r', '$im=imagecreatetruecolor(100,60);imagefill($im,0,0,imagecolorallocate($im,230,120,40));imagejpeg($im);imagedestroy($im);'])
        exif = b'Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00\x06\x00\x00\x00\x00\x00\x00\x00'
        oriented = jpeg[:2] + b'\xff\xe1' + struct.pack('>H', len(exif) + 2) + exif + jpeg[2:]
        status, body, _ = alice.upload(oriented, filename='phone-portrait.jpg')
        assert status == 201, (status, body)
        portrait = body['items'][0]
        assert (portrait['width'], portrait['height']) == (60, 100)
        original, _ = response(alice, 'GET', '/media/' + portrait['id'] + '/original')
        assert original == oriented
        thumb, _ = response(alice, 'GET', '/media/' + portrait['id'] + '/thumb')
        with tempfile.NamedTemporaryFile(suffix='.png') as fixture:
            fixture.write(thumb)
            fixture.flush()
            dimensions = json.loads(subprocess.check_output(['php', '-r', '$x=getimagesize($argv[1]);echo json_encode([$x[0],$x[1]]);', fixture.name]))
        assert dimensions == [60, 100]
        sizes = [x['size'] for x in response(alice, 'GET', '/api/images?scope=mine&sort=largest')[0]['items']]
        assert sizes == sorted(sizes, reverse=True)
        SCENARIOS.append('phone JPEG EXIF orientation affects previews without rewriting the original')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/phase2.py', 'scope': 'focused independent prototype workflows; not full product parity', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, inherited_harness_checks=h.CHECKS, cleanup='temporary database/media and owned PHP server removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused HTTP workflow groups')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'http-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
