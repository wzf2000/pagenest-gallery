#!/usr/bin/env python3
"""HTTP policy tests reject SSRF without any external network fixture."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


def main():
    result = subprocess.run(['php', 'tests/remote-fetch.php'], cwd=h.ROOT, text=True, capture_output=True)
    assert result.returncode == 0, result.stdout + result.stderr
    unit = json.loads(result.stdout)
    assert unit['ok'] and len(unit['groups']) == 4
    SCENARIOS.extend(unit['groups'])

    with h.server() as (base, var):
        guest = h.Client(base)
        guest.session()
        req(guest, 'GET', '/api/images/from-url', expected=405)
        req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/private.png'}, 403, {'X-CSRF-Token': 'bad'})
        for url in ['http://127.0.0.1/private.png', 'http://169.254.169.254/latest/meta-data', 'http://[::ffff:127.0.0.1]/a.png', 'https://secret:password@example.test/a.png']:
            data, _ = req(guest, 'POST', '/api/images/from-url', {'url': url}, 422)
            assert url not in str(data) and 'password' not in str(data)
        req(guest, 'POST', '/api/images/from-url', {'url': []}, 422)
        req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png', 'source': '/etc/passwd'}, 422)
        images, _ = req(guest, 'GET', '/api/images')
        assert images['total'] == 0
        assert list((Path(var) / 'incoming').glob('remote-*')) == []
    SCENARIOS.append('HTTP URL uploads enforce method/CSRF, reject internal targets and credentials without leaking URLs or creating rows/files')

    for features in [{'remote_uploads': False}, {'uploads': False}, {'guest_uploads': False}]:
        with h.server(features=features) as (base, _):
            guest = h.Client(base)
            guest.session()
            req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png'}, 403)
    with h.server(site_private=True) as (base, _):
        owner = h.Client(base)
        h.register(owner, 'remote_upload_owner')
        key, _ = req(owner, 'POST', '/api/keys', {'name': 'remote upload fixture'}, 201)
        guest = h.Client(base)
        req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png'}, 401)
        req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png'}, 422, {'Authorization': 'Bearer ' + key['key']})
    SCENARIOS.append('module, guest-upload and private-site gates remain enforced; valid Bearer authentication still cannot bypass destination checks')

    with h.server() as (base, _):
        guest = h.Client(base)
        guest.session()
        for _ in range(10):
            req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png'}, 422)
        _, headers = req(guest, 'POST', '/api/images/from-url', {'url': 'http://127.0.0.1/a.png'}, 429)
        assert int(headers['Retry-After']) > 0
    SCENARIOS.append('a separate IP fetch-work quota limits repeated failures before any network request')
    return unit['checks']


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/remote-upload5.py', 'synthetic_data_only': True,
              'scope': 'internal transport/DNS fixtures and HTTP rejection paths; no live public-image or cloud request',
              'references': ['https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html',
                             'https://curl.se/libcurl/c/CURLOPT_RESOLVE.html', 'https://curl.se/libcurl/c/CURLOPT_PROTOCOLS_STR.html']}
    try:
        checks = main()
        report.update(ok=True, checks=checks, scenarios=SCENARIOS, cleanup='owned PHP servers, resolver fixtures and temporary SQLite/media/session data removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused remote-upload groups; ' + str(checks) + ' fetcher assertions')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'remote-upload-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
