#!/usr/bin/env python3
"""Focused TOTP lifecycle with synthetic local/GitHub identities only."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import struct
import subprocess
import time
from unittest.mock import patch

import identity as oauth
import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
CHECKS = []
PASSWORD = oauth.PASSWORD


def code(secret, counter):
    digest = hmac.new(base64.b32decode(secret), struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = digest[-1] & 15
    value = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7fffffff
    return f'{value % 1_000_000:06d}'


def req(c, method, path, body=None, status=200, headers=None):
    return oauth.req(c, method, path, body, status, headers)


def password_login(c):
    c.session()
    result, _ = req(c, 'POST', '/api/auth/login', {'username': 'totp_user', 'password': PASSWORD, 'next': '/mine'})
    c.csrf = result['csrf']
    return result


def complete(c, value, status=200):
    result, _ = req(c, 'POST', '/api/auth/two-factor', {'code': value}, status=status)
    if status == 200:
        c.csrf = result['csrf']
    return result


def logout(c):
    result, _ = req(c, 'POST', '/api/auth/logout', {})
    c.csrf = result['csrf']


def main():
    subprocess.run(['php', 'tests/totp.php'], cwd=h.ROOT, check=True)
    with oauth.server() as (base, root):
        alice = oauth.client(base)
        h.register(alice, 'totp_user')
        second = oauth.client(base)
        assert password_login(second)['user']['username'] == 'totp_user'
        req(alice, 'POST', '/api/account/two-factor/setup', {'current_password': 'incorrect'}, status=401)
        setup, _ = req(alice, 'POST', '/api/account/two-factor/setup', {'current_password': PASSWORD})
        assert len(setup['secret']) == 32 and setup['otpauth_uri'].startswith('otpauth://totp/')
        req(alice, 'POST', '/api/account/two-factor/enable', {'code': 'invalid'}, status=403, headers={'X-CSRF-Token': 'invalid'})
        req(alice, 'POST', '/api/account/two-factor/enable', {'code': 'invalid'}, status=401)
        counter = int(time.time()) // 30
        enabled, _ = req(alice, 'POST', '/api/account/two-factor/enable', {'code': code(setup['secret'], counter)})
        alice.csrf = enabled['csrf']
        recovery = enabled['recovery_codes']
        assert enabled['enabled'] and len(recovery) == len(set(recovery)) == 8
        assert second.session()['user'] is None
        with sqlite3.connect(root / 'var/gallery.sqlite') as db:
            cipher, last_counter = db.execute('SELECT secret_cipher,last_counter FROM user_two_factors').fetchone()
            hashes = [row[0] for row in db.execute('SELECT code_hash FROM user_two_factor_recovery')]
            assert cipher.startswith('v1:') and setup['secret'] not in cipher and last_counter == counter
            assert len(hashes) == 8 and recovery[0] not in hashes
        status, _ = req(alice, 'GET', '/api/account/two-factor')
        assert status['enabled'] and status['recovery_codes_remaining'] == 8 and 'secret' not in status
        CHECKS.append('RFC vectors plus browser setup: current password and CSRF, encrypted secret, hashed one-use recovery codes and other-browser session revocation')

        logout(alice)
        challenge = password_login(alice)
        assert challenge['two_factor_required'] and challenge['user'] is None
        assert alice.session()['user'] is None
        req(alice, 'GET', '/api/keys', status=401)
        req(alice, 'GET', '/api/account/profile', status=401)
        # The one-step allowed clock window avoids sleeping while checking a real TOTP.
        future_code = code(setup['secret'], counter + 1)
        req(alice, 'POST', '/api/auth/two-factor', {'code': future_code}, status=403, headers={'X-CSRF-Token': 'invalid'})
        assert complete(alice, future_code)['user']['username'] == 'totp_user'
        logout(alice)
        assert password_login(alice)['two_factor_required']
        complete(alice, future_code, status=401)
        assert complete(alice, recovery[0])['user']['username'] == 'totp_user'
        status, _ = req(alice, 'GET', '/api/account/two-factor')
        assert status['recovery_codes_remaining'] == 7
        logout(alice)
        password_login(alice)
        complete(alice, recovery[0], status=401)
        complete(alice, recovery[1])
        CHECKS.append('password login remains unauthenticated until second factor; replayed TOTP/recovery codes and invalid CSRF are rejected')

        state = oauth.start(alice, 'link', '/settings/connections')
        oauth.callback(alice, state)
        logout(alice)
        state = oauth.start(alice, 'login', '/mine')
        _, headers = oauth.callback(alice, state)
        assert headers['Location'] == '/account/two-factor', dict(headers)
        assert alice.session()['user'] is None
        req(alice, 'GET', '/api/keys', status=401)
        with sqlite3.connect(root / 'var/gallery.sqlite') as db:
            db.execute("UPDATE users SET status='disabled' WHERE username='totp_user'")
        complete(alice, recovery[2], status=401)
        with sqlite3.connect(root / 'var/gallery.sqlite') as db:
            db.execute("UPDATE users SET status='active' WHERE username='totp_user'")
        state = oauth.start(alice, 'login', '/mine')
        oauth.callback(alice, state)
        alice.session()
        result = complete(alice, recovery[2])
        assert result['user']['username'] == 'totp_user' and result['next'] == '/mine'
        CHECKS.append('GitHub login requires the same second factor and safe return path; disabling a user rejects an already-pending login')

        req(alice, 'POST', '/api/account/two-factor/disable', {'current_password': 'incorrect', 'code': recovery[3]}, status=401)
        disabled, _ = req(alice, 'POST', '/api/account/two-factor/disable', {'current_password': PASSWORD, 'code': recovery[3]})
        alice.csrf = disabled['csrf']
        assert not disabled['enabled']
        status, _ = req(alice, 'GET', '/api/account/two-factor')
        assert not status['enabled'] and status['recovery_codes_remaining'] == 0
        logout(alice)
        assert password_login(alice)['user']['username'] == 'totp_user'
        CHECKS.append('disabling requires current password plus a valid second factor, removes recovery material, and restores ordinary password login')

    # Security enforcement survives disabling the setup feature for an enrolled account.
    with patch.dict(os.environ, {'APP_SECRET_KEY': '11' * 32}), h.server({'two_factor': False}) as (base, directory):
        alice = h.Client(base)
        h.register(alice, 'totp_user')
        req(alice, 'POST', '/api/account/two-factor/setup', {'current_password': PASSWORD}, status=403)
        factor = 'JBSWY3DPEHPK3PXP'
        cipher = subprocess.check_output(['php', '-r', "require 'src/bootstrap.php'; echo Gallery\\Totp::encrypt($argv[1], hex2bin($argv[2]));", factor, '11' * 32], cwd=h.ROOT).decode()
        with sqlite3.connect(str(directory) + '/gallery.sqlite') as db:
            user_id = db.execute("SELECT id FROM users WHERE username='totp_user'").fetchone()[0]
            db.execute('INSERT INTO user_two_factors(user_id,secret_cipher,last_counter,created_at) VALUES(?,?,?,?)', (user_id, cipher, -1, '2026-11-10T00:00:00Z'))
        logout(alice)
        assert password_login(alice)['two_factor_required']
        assert alice.session()['user'] is None
        assert complete(alice, code(factor, int(time.time()) // 30))['user']['username'] == 'totp_user'
        CHECKS.append('turning off the setup module never bypasses an already enrolled second factor')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/two-factor.py', 'scope': 'RFC vectors and isolated browser/GitHub-fixture identity lifecycle; no external credentials', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, checks=CHECKS, cleanup='owned PHP processes and temporary SQLite/session fixtures removed')
        print('PASS:', len(CHECKS), 'focused two-factor workflows')
    except BaseException as error:
        report.update(ok=False, checks=CHECKS, error=repr(error))
        raise
    finally:
        (OUT / 'two-factor-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
