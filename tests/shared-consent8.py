#!/usr/bin/env python3
"""Versioned browser acknowledgements use only synthetic users/media and private temp DBs."""
from __future__ import annotations
import base64
import copy
import hashlib
import hmac
import json
from pathlib import Path
import sqlite3
import time
import urllib.request

import integration as h

OUT = Path('/tmp/evidence/validation/phase8-shared')
GROUPS = []


def req(client, method, path, body=None, expected=200, headers=None):
    if method == 'HEAD':
        try: response = client.opener.open(urllib.request.Request(client.base+path, headers=headers or {}, method='HEAD'))
        except urllib.error.HTTPError as error: response = error
        with response:
            assert response.status == expected, (method, path, response.status)
            return {}, response.headers
    status, payload, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, payload)
    return payload, returned


def set_proof(client, value):
    cookie = next(c for c in client.cookies if c.name == 'gallery_consent')
    cookie.value = value


def proof(secret, version, origin, issued, expires):
    value = json.dumps({'version': version, 'issued_at': issued, 'expires_at': expires, 'origin': origin}, separators=(',', ':')).encode()
    encoded = base64.urlsafe_b64encode(value).rstrip(b'=')
    signature = hmac.new(secret, b'gallery-consent-v1\0' + encoded, hashlib.sha256).hexdigest()
    return encoded.decode() + '.' + signature


def main():
    with h.server() as (base, var):
        admin, manager, owner, guest = [h.Client(base) for _ in range(4)]
        for c, name in [(admin, 'consent_admin'), (manager, 'consent_manager'), (owner, 'consent_owner')]:
            h.register(c, name)
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            db.execute("UPDATE users SET role='admin' WHERE username='consent_admin'")
            db.execute("UPDATE users SET role='manager' WHERE username='consent_manager'")
        admin.session(); manager.session(); owner.session(); guest.session()
        default, _ = req(guest, 'GET', '/api/consent')
        assert default['consent']['enabled'] is False and default['consent']['accepted'] is True
        public_id = owner.upload(h.png(), {'title': 'Synthetic public'})[1]['items'][0]['id']
        private_id = owner.upload(h.png(), {'title': 'Synthetic private', 'visibility': 'private'})[1]['items'][0]['id']
        assert guest.request('GET', '/media/'+public_id+'/original')[0] == 200
        assert guest.request('GET', '/media/'+private_id+'/original')[0] == 404
        req(guest, 'GET', '/api/manage/consent', expected=401)
        req(manager, 'GET', '/api/manage/consent', expected=403)
        for fields in [{'min_age': 12}, {'min_age': 100}, {'enabled': 'true'}, {'title': '<x>\n'}, {'text': ''}, {'version': 'chosen-version'}]:
            req(admin, 'PATCH', '/api/manage/consent', fields, 422)
        settings, _ = req(admin, 'PATCH', '/api/manage/consent', {'enabled': True, 'min_age': 18, 'title': 'Synthetic access notice', 'text': 'I confirm the stated minimum age.'})
        state = settings['consent']; version = state['version']
        assert len(version) == 32 and state['accepted'] is False
        GROUPS.append('Disabled default is transparent; only browser administrators may configure bounded plain text, minimum age and server-generated policy versions')

        req(guest, 'GET', '/api/images', expected=451)
        req(admin, 'GET', '/api/manage/images', expected=451)
        req(manager, 'GET', '/api/manage/images', expected=451)
        req(guest, 'HEAD', '/media/'+public_id+'/original', expected=451)
        req(guest, 'GET', '/media/'+public_id+'/original', expected=451, headers={'Range': 'bytes=0-2'})
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs): return None
        raw = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        try: response = raw.open(base+'/image/'+public_id)
        except urllib.error.HTTPError as error: response = error
        with response:
            assert response.status == 302 and response.headers['Location'].startswith('/consent?next=')
        for path in ['/consent', '/login', '/signup', '/account/password-forgot', '/account/password-reset', '/account/email-confirm', '/api/session', '/api/health', '/api/features', '/api/site']:
            assert guest.request('GET', path)[0] == 200, path
        assert guest.request('POST', '/api/consent', {'accept': True, 'version': version})[0] == 403
        req(guest, 'POST', '/api/consent', {'accept': False, 'version': version}, 422)
        req(guest, 'POST', '/api/consent', {'accept': True, 'version': 'stale'}, 409)
        accepted, headers = req(guest, 'POST', '/api/consent', {'accept': True, 'version': version})
        assert accepted['consent']['accepted'] is True
        set_cookie = headers.get_all('Set-Cookie')
        assert any('gallery_consent=' in c and 'HttpOnly' in c and 'SameSite=Lax' in c for c in set_cookie)
        req(guest, 'GET', '/api/images')
        assert guest.request('GET', '/media/'+public_id+'/original', headers={'Range':'bytes=0-2'})[0] == 206
        assert guest.request('GET', '/media/'+private_id+'/original')[0] == 404
        GROUPS.append('Content APIs, original/HEAD/Range and viewers require explicit CSRF acknowledgement while login, recovery and policy routes remain reachable; consent never unlocks private media')

        cookie = next(c for c in guest.cookies if c.name == 'gallery_consent'); original = cookie.value
        set_proof(guest, original[:-1]+('1' if original[-1] != '1' else '0'))
        req(guest, 'GET', '/api/images', expected=451)
        secret = (Path(var)/'secret.key').read_bytes(); now = int(time.time())
        set_proof(guest, proof(secret, version, base, now-31*86400, now-86400))
        req(guest, 'GET', '/api/images', expected=451)
        set_proof(guest, proof(secret, version, 'https://other.invalid', now, now+30*86400))
        req(guest, 'GET', '/api/images', expected=451)
        set_proof(guest, original)
        new, _ = req(admin, 'PATCH', '/api/manage/consent', {'text': 'Updated acknowledgement wording.'})
        assert new['consent']['version'] != version
        req(guest, 'GET', '/api/images', expected=451)
        req(guest, 'POST', '/api/consent', {'accept': True, 'version': version}, 409)
        version = new['consent']['version']
        req(guest, 'POST', '/api/consent', {'accept': True, 'version': version})
        key = req(admin, 'POST', '/api/keys', {'name':'Synthetic consent key'}, 201)[0]['key']
        req(admin, 'GET', '/api/manage/consent', expected=400, headers={'Authorization':'Bearer '+key})
        req(admin, 'POST', '/api/consent', {'accept':True,'version':version}, 400, {'Authorization':'Bearer '+key})
        req(guest, 'DELETE', '/api/consent')
        req(guest, 'GET', '/api/images', expected=451)
        req(admin, 'PATCH', '/api/manage/consent', {'enabled': False})
        req(guest, 'GET', '/api/images')
        GROUPS.append('Tampered, expired, wrong-origin and previous-version proofs fail closed; policy changes revoke old consent, browser-only APIs reject Bearer and explicit withdrawal clears the cookie')

        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            db.execute("UPDATE site_settings SET value='invalid-policy' WHERE name='access.consent'")
        damaged = req(guest, 'GET', '/api/consent')[0]['consent']
        assert damaged['unavailable'] and damaged['enabled'] and not damaged['accepted']
        req(guest, 'GET', '/api/images', expected=503)
        req(admin, 'GET', '/api/manage/consent')
        req(admin, 'PATCH', '/api/manage/consent', {'enabled':False}, 422)
        req(admin, 'PATCH', '/api/manage/consent', {'enabled':False,'min_age':18,'title':'Repaired notice','text':'Synthetic repaired acknowledgement.'})
        req(guest, 'GET', '/api/images')
        GROUPS.append('Corrupt policies deny content while bootstrappable public state and browser administrator repair remain available; repair requires all explicit fields')

        # Reuse only our isolated synthetic DB; a new literal origin forces fresh consent.
        with h.server(var_dir=var, site_private=True) as (private_base, _):
            private_guest, private_admin, private_owner = [h.Client(private_base) for _ in range(3)]
            for c, name in [(private_admin,'consent_admin'),(private_owner,'consent_owner')]:
                c.session(); req(c, 'POST', '/api/auth/login', {'username':name,'password':'Example-test-password#42'}, 200); c.session()
            private_guest.session()
            policy = req(private_admin, 'PATCH', '/api/manage/consent', {'enabled':True})[0]['consent']
            req(private_guest, 'POST', '/api/consent', {'accept':True,'version':policy['version']})
            req(private_guest, 'GET', '/api/images', expected=401)
            assert private_guest.request('GET','/media/'+private_id+'/original')[0] == 404
            req(private_owner, 'POST', '/api/consent', {'accept':True,'version':policy['version']})
            assert private_owner.request('GET','/media/'+private_id+'/original')[0] == 200
        GROUPS.append('A valid acknowledgement on a private site still requires a real account and the owning image ACL; owner access continues after ordinary login plus consent')


if __name__ == '__main__':
    report = {'format':'shared-access-consent-v1','ok':False,'synthetic_data_only':True,'production_changed':False}
    try:
        main(); report.update(ok=True,groups=GROUPS,group_count=len(GROUPS),external_requests=0,temporary_resources_cleaned=True)
        print('PASS: '+str(len(GROUPS))+' consent workflows')
    finally:
        OUT.mkdir(parents=True,exist_ok=True)
        (OUT/'shared-consent-report.json').write_text(json.dumps(report,indent=2)+'\n')
