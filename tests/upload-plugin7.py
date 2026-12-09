#!/usr/bin/env python3
"""Focused upload plugin boundary checks with synthetic local fixtures only."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import secrets
import urllib.parse

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase7'
GROUPS = []


@contextlib.contextmanager
def environment(**extra):
    previous = {k: v for k, v in os.environ.items() if k.startswith('APP_')}
    for key in previous:
        del os.environ[key]
    os.environ.update(extra)
    try:
        yield
    finally:
        for key in list(os.environ):
            if key.startswith('APP_'):
                del os.environ[key]
        os.environ.update(previous)


def entry(origin, **extra):
    return '/upload-plugin?' + urllib.parse.urlencode({'parent_origin': origin, 'channel': 'ab' * 24, **extra})


def main():
    with environment():
        with h.server() as (base, _):
            guest = h.Client(base)
            status, config, _ = guest.request('GET', '/api/upload-plugin')
            assert status == 200 and config['enabled'] is True
            assert config['external_origins_configured'] is False and config['default_mode'] == 'popup'
            assert not {'allowed_origins', 'csrf', 'user', 'api_key'} & config.keys()
            status, body, headers = guest.request('GET', entry(base))
            assert status == 200 and b'plugin-upload.js' in body
            assert "frame-ancestors " + base in headers['Content-Security-Policy']
            assert not headers.get('X-Frame-Options') and "'unsafe-inline'" not in headers['Content-Security-Policy']
            assert b'{{PLUGIN_CONFIG}}' not in body
            status, body, _ = guest.request('HEAD', entry(base))
            assert status == 200 and body == b''
            assert guest.request('GET', entry('https://other.invalid'))[0] == 403
            for origin in ['https://good.invalid@evil.invalid', 'https://editor.invalid/path', 'javascript:alert(1)', 'https://editor.invalid; script-src *', 'https://editor.invalid/?query=1']:
                assert guest.request('GET', entry(origin))[0] == 422
            assert guest.request('GET', entry(base, channel='wrong'))[0] == 422
            assert guest.request('GET', entry(base, mode='unknown'))[0] == 422
            assert guest.request('POST', entry(base), {})[0] == 405
            GROUPS.append('same-origin plugin works by default; unknown origins, invalid origin syntax, channel/mode and mutation methods fail closed')

    with environment(APP_UPLOAD_PLUGIN_ORIGINS=json.dumps(['https://editor.example.test'])):
        with h.server() as (base, _):
            guest = h.Client(base)
            status, body, headers = guest.request('GET', entry('https://editor.example.test', mode='iframe'))
            assert status == 200 and b'https:\/\/editor.example.test' in body
            assert headers['Content-Security-Policy'].endswith('frame-ancestors https://editor.example.test')
            assert '*' not in headers['Content-Security-Policy']
            assert guest.request('GET', entry('https://editor.example.test.evil.invalid'))[0] == 403
            assert guest.request('GET', '/api/upload-plugin')[1]['external_origins_configured'] is True
            guest.session()
            # The plugin uses the ordinary, cookie-bound CSRF upload route.
            original = guest.csrf
            guest.csrf = 'incorrect'
            assert guest.upload(h.png())[0] == 403
            guest.csrf = original
            status, uploaded, _ = guest.upload(h.png())
            assert status == 201 and len(uploaded['items']) == 1
            assert uploaded['delete_tokens']
            # These tokens belong only to the iframe uploader response, never
            # the explicitly projected parent-site result in the page script.
            script = (h.ROOT/'public/assets/plugin-upload.js').read_text()
            assert 'viewer_url: safeUrl(item.url_viewer)' in script
            assert "post('gallery:plugin:result', { items })" in script
            assert 'data.delete_tokens' not in script
            GROUPS.append('one explicit external origin receives a narrowly framed page and ordinary guest uploads still require the existing CSRF session')

    with environment(APP_UPLOAD_PLUGIN_ORIGINS='["https://editor.example.test"]'):
        with h.server(site_private=True) as (base, _):
            guest, owner = h.Client(base), h.Client(base)
            assert guest.request('GET', entry('https://editor.example.test'))[0] == 403
            assert guest.request('GET', '/api/upload-plugin')[0] == 403
            h.register(owner, 'plugin7_owner_' + secrets.token_hex(3))
            assert owner.request('GET', entry('https://editor.example.test'))[0] == 200
            assert owner.request('GET', '/api/upload-plugin')[1]['requires_login'] is True
        with h.server(features={'uploads': False}) as (base, _):
            guest = h.Client(base)
            assert guest.request('GET', entry(base))[0] == 403
            assert guest.request('GET', '/api/upload-plugin')[0] == 403
    GROUPS.append('private-site plugin requires a real login and disabling uploads closes both the page and metadata endpoint')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/upload-plugin7.py', 'synthetic_data_only': True,
              'scope': 'exact-origin plugin document, persisted private-site gate and ordinary upload CSRF; browser message flow is separately checked'}
    try:
        main()
        report.update(ok=True, groups=GROUPS, group_count=len(GROUPS), cleanup='owned PHP processes and synthetic data removed')
        print('PASS: ' + str(len(GROUPS)) + ' plugin HTTP boundary groups')
    except BaseException:
        report.update(ok=False, groups=GROUPS)
        raise
    finally:
        (OUT/'upload-plugin-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n')
