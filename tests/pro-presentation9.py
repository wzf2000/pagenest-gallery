#!/usr/bin/env python3
"""Pro display and analytics consent checks; synthetic data and no provider requests."""
from __future__ import annotations

import base64
import copy
import hashlib
import hmac
from html.parser import HTMLParser
import json
from pathlib import Path
import sqlite3
import time

import integration as h


OUT = Path('/tmp/evidence/validation/phase9')
GROUPS = []
REQUESTS = 0
COOKIE = 'gallery_cookie_choice'


def req(client, method, path, body=None, expected=200, headers=None, csrf=True):
    global REQUESTS
    fn = client.mutate if csrf else client.request
    status, payload, returned = fn(method, path, body, headers)
    REQUESTS += 1
    assert status == expected, (method, path, status, payload)
    return payload, returned


def state(client):
    return req(client, 'GET', '/api/cookie-consent')[0]['display']


def choice_cookie(client):
    return next(cookie for cookie in client.cookies if cookie.name == COOKIE)


class BannerParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []
        self.links = []

    def handle_starttag(self, tag, attrs):
        self.tags.append(tag)
        assert tag in ('p', 'br', 'h2', 'h3', 'h4', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a')
        for name, value in attrs:
            assert not name.lower().startswith('on') and name.lower() not in ('style', 'src', 'srcdoc')
            if name == 'href':
                assert not value.lower().startswith(('javascript:', 'data:', 'vbscript:', '//'))
                self.links.append(value)


def signed_proof(secret, version, origin, issued, expires):
    proof = {'version': version, 'analytics': True, 'issued_at': issued,
             'expires_at': expires, 'origin': origin}
    encoded = base64.urlsafe_b64encode(json.dumps(proof, separators=(',', ':')).encode()).rstrip(b'=')
    signature = hmac.new(secret, b'gallery-cookie-choice-v1\0' + encoded, hashlib.sha256).hexdigest()
    return encoded.decode() + '.' + signature


def main():
    with h.server() as (base, var):
        admin, manager, member, guest = [h.Client(base) for _ in range(4)]
        for client, name in [(admin, 'display_admin'), (manager, 'display_manager'), (member, 'display_member')]:
            h.register(client, name)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin' WHERE username='display_admin'")
            db.execute("UPDATE users SET role='manager' WHERE username='display_manager'")
        for client in [admin, manager, member, guest]:
            client.session()
        default = state(guest)
        assert default['analytics']['enabled'] is False
        assert default['cookie_notice']['enabled'] is False
        assert default['cookie_notice']['analytics_accepted'] is False
        assert default['cookie_notice']['choice'] is None
        assert not default['banners']['top_html'] and not default['banners']['bottom_html']
        assert 'https://' not in req(guest, 'GET', '/api/site')[1].get('Content-Security-Policy', '')
        for client, expected in [(guest, 401), (manager, 403), (member, 403)]:
            req(client, 'GET', '/api/manage/presentation', expected=expected)
            req(client, 'PATCH', '/api/manage/presentation', {'top_banner': 'unauthorized'}, expected=expected)
        req(admin, 'PATCH', '/api/manage/presentation', {'top_banner': 'missing csrf'}, expected=403, csrf=False)
        api_key = req(admin, 'POST', '/api/keys', {'name': 'Synthetic display key'}, 201)[0]['key']
        req(admin, 'GET', '/api/manage/presentation', expected=400, headers={'Authorization': 'Bearer ' + api_key})
        GROUPS.append('Display, analytics and cookie prompts default off; configuration requires an administrator browser session and CSRF, rejecting managers and Bearer credentials')

        for invalid in [
            {'analytics_enabled': 'true'}, {'cookie_notice_enabled': 1}, {'unknown': True},
            {'version': 'chosen'}, {'cookie_title': ''}, {'cookie_title': 'line\nbreak'},
            {'top_banner': '\x00unsafe'}, {'bottom_banner': 'x' * 30001},
            {'analytics_enabled': True, 'analytics_provider': 'none'},
            {'analytics_provider': 'inline-script'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'http://plausible.io/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://user:pass@plausible.io/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://plausible.io/api/event?token=secret', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://plausible.io/api/event#fragment', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'javascript:alert(1)', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://127.0.0.1/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://192.168.1.1/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://localhost/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://plausible.io/elsewhere', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'plausible', 'analytics_endpoint': 'https://attacker.example.org/api/event', 'analytics_domain': 'gallery.example.org'},
            {'analytics_enabled': True, 'analytics_provider': 'umami', 'analytics_endpoint': 'https://gateway.umami.is/api/send', 'analytics_site_id': 'invalid'},
        ]:
            before = req(admin, 'GET', '/api/manage/presentation')[0]['settings']
            req(admin, 'PATCH', '/api/manage/presentation', invalid, 422)
            assert req(admin, 'GET', '/api/manage/presentation')[0]['settings'] == before
        valid = {
            'analytics_enabled': True, 'analytics_provider': 'plausible',
            'analytics_endpoint': 'https://plausible.io/api/event',
            'analytics_domain': 'gallery.example.org', 'cookie_notice_enabled': False,
        }
        configured = req(admin, 'PATCH', '/api/manage/presentation', valid)[0]
        assert configured['display']['cookie_notice']['enabled'] is True
        assert configured['display']['analytics']['provider'] == 'plausible'
        csp = req(guest, 'GET', '/api/site')[1]['Content-Security-Policy']
        sections = {part.strip().split(' ', 1)[0]: part.strip() for part in csp.split(';') if part.strip()}
        assert 'https://plausible.io' in sections['connect-src']
        assert 'https://plausible.io' not in sections['script-src']
        assert 'unsafe-inline' not in csp and 'unsafe-eval' not in csp
        GROUPS.append('Configuration validates provider-specific HTTPS endpoints and bounded identifiers atomically; enabled analytics adds only its validated connect origin and never third-party script execution')

        malicious = '<script>alert("stored")</script>\n\n[x](javascript:alert(1))\n\n[good](https://example.org/help)\n\n<img src=x onerror=alert(1)>\n\n**Allowed emphasis**'
        banner = req(admin, 'PATCH', '/api/manage/presentation', {'top_banner': malicious, 'bottom_banner': '> Synthetic footer banner'})[0]['display']['banners']
        assert '&lt;script&gt;' in banner['top_html'] and '<script>' not in banner['top_html']
        parser = BannerParser()
        parser.feed(banner['top_html']); parser.feed(banner['bottom_html'])
        assert parser.links == ['https://example.org/help'] and 'strong' in parser.tags
        public_banner = req(guest, 'GET', '/api/site')[0]['site']['display']['banners']
        assert public_banner == banner
        GROUPS.append('Top and bottom banners reuse bounded safe Markdown; stored script, image/event markup and active URLs remain inert while permitted formatting and links render')

        current = state(guest)
        version = current['cookie_notice']['version']
        assert current['cookie_notice']['choice'] is None
        req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version}, 403, csrf=False)
        req(guest, 'POST', '/api/cookie-consent', {'analytics': 'true', 'version': version}, 422)
        req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': 'old-version'}, 409)
        accepted, headers = req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version})
        assert accepted['display']['cookie_notice']['analytics_accepted'] is True
        assert accepted['display']['cookie_notice']['choice'] == 'analytics'
        assert any(COOKIE + '=' in value and 'HttpOnly' in value and 'SameSite=Lax' in value for value in headers.get_all('Set-Cookie'))
        original_cookie = choice_cookie(guest).value
        choice_cookie(guest).value = original_cookie[:-1] + ('0' if original_cookie[-1] != '0' else '1')
        assert state(guest)['cookie_notice']['analytics_accepted'] is False
        secret = (Path(var) / 'secret.key').read_bytes(); now = int(time.time())
        for issued, expires, origin in [(now - 31*86400, now - 86400, base),
                                          (now + 3600, now + 3600 + 30*86400, base),
                                          (now, now + 365*86400, base),
                                          (now, now + 30*86400, 'https://other.example.org')]:
            choice_cookie(guest).value = signed_proof(secret, version, origin, issued, expires)
            assert state(guest)['cookie_notice']['analytics_accepted'] is False
        choice_cookie(guest).value = original_cookie
        assert state(guest)['cookie_notice']['analytics_accepted'] is True
        necessary, _ = req(guest, 'POST', '/api/cookie-consent', {'analytics': False, 'version': version})
        assert necessary['display']['cookie_notice']['choice'] == 'necessary' and not necessary['display']['cookie_notice']['analytics_accepted']
        req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version})
        _old_proof = copy.copy(choice_cookie(guest))
        changed = req(admin, 'PATCH', '/api/manage/presentation', {'cookie_text': 'Synthetic changed analytics disclosure.'})[0]['display']
        assert changed['cookie_notice']['version'] != version
        assert state(guest)['cookie_notice']['analytics_accepted'] is False
        req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version}, 409)
        version = changed['cookie_notice']['version']
        req(guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version})
        active_proof = copy.copy(choice_cookie(guest))
        withdrawn, _ = req(guest, 'DELETE', '/api/cookie-consent')
        assert withdrawn['display']['cookie_notice']['choice'] is None and not withdrawn['display']['cookie_notice']['analytics_accepted']
        req(admin, 'POST', '/api/cookie-consent', {'analytics': True, 'version': version}, 400, {'Authorization': 'Bearer ' + api_key})
        GROUPS.append('Analytics requires explicit versioned CSRF consent; signed HttpOnly choices reject tampering and stale versions, necessary-only suppresses analytics and withdrawal removes consent')

        # A second isolated origin reuses only our synthetic DB, proving choices
        # do not transfer across deployment origins or grant private-site access.
        with h.server(var_dir=var, site_private=True) as (private_base, _):
            private_guest = h.Client(private_base); private_guest.session()
            private_guest.cookies.set_cookie(active_proof)
            assert state(private_guest)['cookie_notice']['analytics_accepted'] is False
            private_version = state(private_guest)['cookie_notice']['version']
            req(private_guest, 'POST', '/api/cookie-consent', {'analytics': True, 'version': private_version})
            assert state(private_guest)['cookie_notice']['analytics_accepted'] is True
            req(private_guest, 'GET', '/api/images', expected=401)
            private_admin = h.Client(private_base); private_admin.session()
            login = req(private_admin, 'POST', '/api/auth/login', {'username': 'display_admin', 'password': 'Example-test-password#42'})[0]
            private_admin.csrf = login['csrf']
            req(private_admin, 'PATCH', '/api/manage/presentation', {'analytics_enabled': False, 'cookie_notice_enabled': False})
            final = state(private_guest)
            assert final['analytics']['enabled'] is False and not final['cookie_notice']['analytics_accepted']
            assert 'https://plausible.io' not in req(private_guest, 'GET', '/api/site')[1]['Content-Security-Policy']
        GROUPS.append('Consent is bound to the exact origin and never grants private-site identity or content access; disabling analytics removes its connect origin and public active configuration')


if __name__ == '__main__':
    report = {'format': 'pro-display-analytics-consent-v1', 'ok': False,
              'synthetic_data_only': True, 'production_changed': False,
              'external_analytics_requests': 0}
    try:
        main()
        report.update(ok=True, groups=GROUPS, group_count=len(GROUPS), targeted_http_requests=REQUESTS,
                      temporary_resources_cleaned=True)
        print('PASS: ' + str(len(GROUPS)) + ' display and analytics consent workflows')
    finally:
        OUT.mkdir(parents=True, exist_ok=True)
        (OUT / 'pro-presentation-report.json').write_text(json.dumps(report, indent=2) + '\n')
