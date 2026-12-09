#!/usr/bin/env python3
"""Private-site entry, email login and image-hosting link semantics."""
from __future__ import annotations

import json
from pathlib import Path
import urllib.parse
import urllib.request

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase3'
SCENARIOS = []


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, newurl):
        return None


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def main():
    image = h.png()
    with h.server(site_private=True) as (base, _):
        guest = h.Client(base)
        guest.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(guest.cookies), NoRedirect())
        for path in ['/', '/explore/recent', '/upload', '/api-v1', '/plugin', '/image/' + 'a' * 20]:
            _, headers = req(guest, 'GET', path, expected=302)
            target = urllib.parse.urlparse(headers['Location'])
            assert target.path == '/login'
            assert not target.netloc
        for path in ['/login', '/signup', '/account/password-forgot']:
            html, _ = req(guest, 'GET', path)
            assert b'<html' in html.lower()
        for path in ['/api/images', '/api/albums', '/api/library']:
            req(guest, 'GET', path, expected=401)
        site, _ = req(guest, 'GET', '/api/site')
        assert site['site']['private'] is True
        assert site['site']['name'] == 'PageNest Gallery'
        guest.session()
        assert guest.csrf
        SCENARIOS.append('private pages redirect to login; content APIs are gated; public auth/site/session remain available')

        alice = h.Client(base)
        h.register(alice, 'phase3_alice')
        public, _ = h.successful_upload(alice, image, {'title': 'Public external link'})
        private, _ = h.successful_upload(alice, image, {'title': 'Private external link', 'visibility': 'private'})
        unlisted, _ = h.successful_upload(alice, image, {'title': 'Unlisted external link', 'visibility': 'unlisted'})
        for asset in [public, unlisted]:
            payload, headers = req(guest, 'GET', '/media/' + asset['id'] + '/original')
            assert payload == image and headers.get_content_type() == 'image/png'
        req(guest, 'GET', '/media/' + private['id'] + '/original', expected=404)
        req(guest, 'GET', '/image/' + public['id'], expected=302)
        SCENARIOS.append('private viewer gates preserve public/unlisted external image URLs while private media stays hidden')

        req(alice, 'POST', '/api/auth/logout', {})
        alice.session()
        login, _ = req(alice, 'POST', '/api/auth/login', {'username': 'PHASE3_ALICE@example.test', 'password': 'Example-test-password#42'})
        alice.csrf = login['csrf']
        assert login['user']['username'] == 'phase3_alice'
        req(alice, 'GET', '/api/images')
        req(alice, 'POST', '/api/auth/logout', {})
        req(alice, 'GET', '/api/images', expected=401)
        SCENARIOS.append('email login restores session access and logout restores the private-site gate')

        alice.session()
        login, _ = req(alice, 'POST', '/api/auth/login', {'username': 'phase3_alice', 'password': 'Example-test-password#42'})
        alice.csrf = login['csrf']
        key, _ = req(alice, 'POST', '/api/keys', {'name': 'private-site upload'}, 201)
        api = h.Client(base)
        req(api, 'GET', '/api/images', headers={'Authorization': 'Bearer ' + key['key']})
        status, result, _ = api.upload(image, {'key': key['key']}, file_field='source', path='/api/1/upload')
        assert status == 200 and result['status_code'] == 200
        status, _, _ = guest.upload(image)
        assert status == 401
        SCENARIOS.append('issued API keys continue to work on private sites while anonymous browser uploads are denied')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/phase3.py', 'scope': 'private-site entry, authentication and external-link semantics; no production account or database', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP server and temporary SQLite/media/session data removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused private-site HTTP workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'http-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
