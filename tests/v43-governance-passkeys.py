#!/usr/bin/env python3
"""Integration tests for PageNest Gallery Post-v3.1.0 Wave M (schema 12, zero DDL):
1. Registration governance (open / invite_only / closed) + SHA-256 invite codes:
   - closed rejects signup (403)
   - invite_only rejects signup without code (422)
   - generate max_uses=2 + default_quota_bytes invite, redeem twice, assert quota_bytes + invite.redeemed webhook
   - 3rd redemption rejected (422), revoked invite rejected (422)
   - OAuth auto-registration blocked under closed/invite_only while linked users still log in
2. Passkeys / WebAuthn API (real ES256 key generated via PHP OpenSSL):
   - register options + verify -> list -> rename -> cross-user PATCH/DELETE 404
   - fresh client passwordless login via /api/auth/passkey/options & verify -> user_sessions row + auth.passkey_added webhook
   - delete credential -> login rejected
3. Generic OIDC SSO:
   - disabled by default (oidc_login=false)
   - when enabled with local loopback mock OIDC server: link -> logout -> login -> unlink
   - auto-registration blocked under closed & invite_only while linked OIDC user logs in cleanly
4. Burn-after-read & download caps on share_links:
   - max_views=1, max_downloads=1 -> 1st GET /api/s/:token 200 & media preview 200
   - 2nd GET /api/s/:token 410
   - 1st original download 200 -> 2nd original download 410 -> share.limit_reached webhooks enqueued
"""
from __future__ import annotations

import contextlib
import http.server
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@contextlib.contextmanager
def mock_oidc_server():
    state = {
        'codes': {},
        'tokens': {},
        'next_user': {'sub': 'oidc-sub-alice', 'email': 'alice.oidc@example.invalid', 'preferred_username': 'alice_oidc', 'name': 'Alice OIDC', 'email_verified': True},
    }

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_POST(self):
            length = int(self.headers.get('Content-Length') or '0')
            body = self.rfile.read(length).decode('utf-8')
            form = urllib.parse.parse_qs(body)
            if self.path == '/token':
                code = (form.get('code') or [''])[0]
                user = state['codes'].pop(code, None)
                if not user:
                    self.send_response(400)
                    self.send_header('Content-Type', 'application/json')
                    self.end_headers()
                    self.wfile.write(b'{"error":"invalid_grant"}')
                    return
                tok = 'mock-tok-' + code
                state['tokens'][tok] = user
                payload = json.dumps({'access_token': tok, 'token_type': 'Bearer'}).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            self.send_response(404)
            self.end_headers()

        def do_GET(self):
            if self.path == '/userinfo':
                auth = self.headers.get('Authorization') or ''
                tok = auth.replace('Bearer ', '', 1).strip()
                user = state['tokens'].get(tok)
                if not user:
                    self.send_response(401)
                    self.end_headers()
                    return
                payload = json.dumps(user).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            self.send_response(404)
            self.end_headers()

    httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{port}', state
    finally:
        httpd.shutdown()
        httpd.server_close()


@contextlib.contextmanager
def run_server(features: dict, extra_env: dict | None = None):
    with tempfile.TemporaryDirectory(prefix='gallery-v43-test-') as temporary:
        root = Path(temporary)
        var_dir = root / 'var'
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        env = dict(os.environ)
        env['APP_VAR_DIR'] = str(var_dir)
        env['APP_BASE_URL'] = base
        env['APP_FEATURES'] = json.dumps(features)
        env['APP_SITE_PRIVATE'] = '0'
        if extra_env:
            env.update(extra_env)
        php_bin = os.environ.get('PHP_BIN', 'php')
        with (root / 'server.log').open('w+') as log:
            proc = subprocess.Popen(
                [php_bin, '-d', 'upload_max_filesize=12M', '-d', 'post_max_size=120M', '-S', f'127.0.0.1:{port}', '-t', 'public', 'public/router.php'],
                cwd=h.ROOT,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            try:
                deadline = time.monotonic() + 12
                while True:
                    if proc.poll() is not None:
                        raise RuntimeError('Server exited during startup')
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=0.25):
                            break
                    except OSError:
                        if time.monotonic() >= deadline:
                            raise RuntimeError('Server did not become ready')
                        time.sleep(0.05)
                yield base, str(var_dir)
            except BaseException:
                log.flush()
                log.seek(0)
                print('\nServer log tail:\n' + log.read()[-4000:])
                raise
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=3)


def make_png() -> bytes:
    php_bin = os.environ.get('PHP_BIN', 'php')
    return subprocess.check_output([
        php_bin, '-r',
        '$im=imagecreatetruecolor(64,48);imagefill($im,0,0,imagecolorallocate($im,47,111,78));imagepng($im);imagedestroy($im);',
    ])


def php_make_passkey_registration(origin: str, challenge: str) -> dict:
    php_bin = os.environ.get('PHP_BIN', 'php')
    script = r'''
$origin = $argv[1];
$challenge = $argv[2];
$rpId = strtolower((string) parse_url($origin, PHP_URL_HOST));
$b64u = fn(string $s): string => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
$cHead = fn(int $m, int $a): string => $a < 24 ? chr(($m<<5)|$a) : ($a <= 255 ? chr(($m<<5)|24).chr($a) : ($a <= 65535 ? chr(($m<<5)|25).pack('n',$a) : chr(($m<<5)|26).pack('N',$a)));
$cInt = fn(int $v) => $v >= 0 ? $cHead(0, $v) : $cHead(1, -1 - $v);
$cBytes = fn(string $b) => $cHead(2, strlen($b)) . $b;
$cText = fn(string $t) => $cHead(3, strlen($t)) . $t;
$cMap = function(array $entries) use ($cHead, $cInt, $cText): string {
    $out = $cHead(5, count($entries));
    foreach ($entries as [$k, $v]) { $out .= (is_int($k) ? $cInt($k) : $cText($k)) . $v; }
    return $out;
};
$key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
openssl_pkey_export($key, $privPem);
$d = openssl_pkey_get_details($key);
$x = str_pad(substr($d['ec']['x'], -32), 32, "\x00", STR_PAD_LEFT);
$y = str_pad(substr($d['ec']['y'], -32), 32, "\x00", STR_PAD_LEFT);
$cose = $cMap([[1, $cInt(2)], [3, $cInt(-7)], [-1, $cInt(1)], [-2, $cBytes($x)], [-3, $cBytes($y)]]);
$credId = random_bytes(32);
$authData = hash('sha256', $rpId, true) . chr(0x45) . pack('N', 1) . str_repeat("\x00", 16) . pack('n', strlen($credId)) . $credId . $cose;
$att = $cMap([['fmt', $cText('none')], ['attStmt', $cMap([])], ['authData', $cBytes($authData)]]);
$clientData = json_encode(['type' => 'webauthn.create', 'challenge' => $challenge, 'origin' => $origin], JSON_UNESCAPED_SLASHES);
echo json_encode([
    'priv_pem' => $privPem,
    'cred_id' => $b64u($credId),
    'clientDataJSON' => $b64u($clientData),
    'attestationObject' => $b64u($att),
]);
'''
    out = subprocess.check_output([php_bin, '-r', script, origin, challenge])
    return json.loads(out)


def php_make_passkey_assertion(origin: str, challenge: str, priv_pem: str, cred_id: str, sign_count: int) -> dict:
    php_bin = os.environ.get('PHP_BIN', 'php')
    script = r'''
$origin = $argv[1];
$challenge = $argv[2];
$privPem = $argv[3];
$credId = $argv[4];
$signCount = (int) $argv[5];
$rpId = strtolower((string) parse_url($origin, PHP_URL_HOST));
$b64u = fn(string $s): string => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
$clientData = json_encode(['type' => 'webauthn.get', 'challenge' => $challenge, 'origin' => $origin], JSON_UNESCAPED_SLASHES);
$authData = hash('sha256', $rpId, true) . chr(0x05) . pack('N', $signCount);
$priv = openssl_pkey_get_private($privPem);
$sig = '';
openssl_sign($authData . hash('sha256', $clientData, true), $sig, $priv, OPENSSL_ALGO_SHA256);
echo json_encode([
    'id' => $credId,
    'rawId' => $credId,
    'response' => [
        'clientDataJSON' => $b64u($clientData),
        'authenticatorData' => $b64u($authData),
        'signature' => $b64u($sig),
    ],
]);
'''
    out = subprocess.check_output([php_bin, '-r', script, origin, challenge, priv_pem, cred_id, str(sign_count)])
    return json.loads(out)


def req(client: h.Client, method: str, path: str, body=None, expected: int = 200):
    status, data, headers = client.mutate(method, path, body)
    assert status == expected, (method, path, status, data, f'expected {expected}')
    return data, headers


def db_rows(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.row_factory = sqlite3.Row
        return [dict(r) for r in db.execute(sql, params).fetchall()]


def db_exec(var_dir: str, sql: str, params=()):
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute(sql, params)
        db.commit()


def main() -> None:
    png_bytes = make_png()

    # 1) Verify OIDC disabled by default
    with run_server({'accounts': True, 'oidc_login': False}) as (base, _var):
        guest = h.Client(base)
        guest.session()
        st, prov, _ = guest.request('GET', '/api/auth/providers')
        assert st == 200 and prov['oidc']['enabled'] is False, prov
        st, _, _ = guest.mutate('POST', '/api/auth/oidc/start', {'mode': 'login'})
        assert st == 403, f'Expected 403 when oidc_login disabled, got {st}'

    # 2) Full governance, invites, passkeys, mock OIDC, burn-after-read shares & webhooks
    with mock_oidc_server() as (oidc_base, oidc_state):
        extra_env = {
            'APP_OIDC_NAME': 'Acme SSO',
            'APP_OIDC_AUTHORIZE_URL': f'{oidc_base}/authorize',
            'APP_OIDC_TOKEN_URL': f'{oidc_base}/token',
            'APP_OIDC_USERINFO_URL': f'{oidc_base}/userinfo',
            'APP_OIDC_CLIENT_ID': 'pagenest-test-client',
            'APP_OIDC_CLIENT_SECRET': 'pagenest-test-secret-xyz',
            'APP_OIDC_ALLOW_HTTP_LOOPBACK': '1',
            'APP_WEBHOOK_ALLOW_LOOPBACK': '1',
        }
        features = {
            'accounts': True,
            'uploads': True,
            'albums': True,
            'management': True,
            'invite_codes': True,
            'passkeys': True,
            'oidc_login': True,
            'share_links': True,
            'webhooks': True,
            'zip_export': True,
        }
        with run_server(features, extra_env) as (base, var_dir):
            admin = h.Client(base)
            h.register(admin, 'admin_w43')
            db_exec(var_dir, "UPDATE users SET role='admin' WHERE username='admin_w43'")
            admin.session()

            # Register webhook subscribing to all 3 new Wave M security events
            wh = req(admin, 'POST', '/api/manage/webhooks', {
                'name': 'Wave M Security Hook',
                'provider': 'custom',
                'url': 'https://hooks.example.com/security',
                'events': ['invite.redeemed', 'auth.passkey_added', 'share.limit_reached'],
                'enabled': True,
            }, expected=201)[0]
            assert wh['webhook']['id']

            # --- A. Registration governance & invite codes ---
            # Verify site & providers default to open
            _, site_data, _ = admin.request('GET', '/api/site')
            assert site_data['site']['registration_mode'] == 'open', site_data
            _, prov_data, _ = admin.request('GET', '/api/auth/providers')
            assert prov_data['registration_mode'] == 'open', prov_data
            assert prov_data['oidc']['enabled'] is True and prov_data['oidc']['configured'] is True and prov_data['oidc']['name'] == 'Acme SSO', prov_data

            # Invalid registration_mode -> 422
            req(admin, 'PATCH', '/api/manage/settings', {'registration_mode': 'yolo'}, expected=422)

            # Switch to closed -> reject signup 403
            res_closed = req(admin, 'PATCH', '/api/manage/settings', {'registration_mode': 'closed'})[0]
            assert res_closed['settings']['registration_mode'] == 'closed'
            u_closed = h.Client(base)
            u_closed.session()
            req(u_closed, 'POST', '/api/auth/register', {
                'username': 'blocked_u', 'email': 'blocked@example.invalid', 'password': 'VeryStrongPassword123!'
            }, expected=403)

            # Switch to invite_only -> reject signup without code
            req(admin, 'PATCH', '/api/manage/settings', {'registration_mode': 'invite_only'})
            u_nocode = h.Client(base)
            u_nocode.session()
            req(u_nocode, 'POST', '/api/auth/register', {
                'username': 'nocode_u', 'email': 'nocode@example.invalid', 'password': 'VeryStrongPassword123!'
            }, expected=422)

            # Issue invite with max_uses=2 and default_quota_bytes=16 MiB
            quota_bytes = 16 * 1024 * 1024
            created_inv = req(admin, 'POST', '/api/manage/invites', {
                'label': 'Team Batch',
                'max_uses': 2,
                'default_quota_bytes': quota_bytes,
                'expires_in': '7d',
            }, expected=201)[0]
            inv_code = created_inv['code']
            inv_id = created_inv['invite']['id']
            assert inv_code.startswith('PN-') and len(inv_code) >= 24, inv_code

            # List omits plaintext code
            inv_list = req(admin, 'GET', '/api/manage/invites')[0]['items']
            assert inv_list[0]['id'] == inv_id and 'code' not in inv_list[0] and inv_list[0]['status'] == 'active'

            # Redeem 1st time (test case-insensitive normalization)
            u1 = h.Client(base)
            u1.session()
            u1_reg = req(u1, 'POST', '/api/auth/register', {
                'username': 'inv_user1', 'email': 'inv1@example.invalid', 'password': 'VeryStrongPassword123!',
                'invite_code': inv_code.lower(),
            }, expected=201)[0]
            u1.csrf = u1_reg['csrf']
            q1 = db_rows(var_dir, "SELECT quota_bytes FROM users WHERE username='inv_user1'")[0]['quota_bytes']
            assert q1 == quota_bytes, f'Expected quota_bytes={quota_bytes}, got {q1}'

            # Redeem 2nd time
            u2 = h.Client(base)
            u2.session()
            u2_reg = req(u2, 'POST', '/api/auth/register', {
                'username': 'inv_user2', 'email': 'inv2@example.invalid', 'password': 'VeryStrongPassword123!',
                'invite_code': inv_code,
            }, expected=201)[0]
            u2.csrf = u2_reg['csrf']

            # 3rd redemption rejected (exhausted)
            u3 = h.Client(base)
            u3.session()
            req(u3, 'POST', '/api/auth/register', {
                'username': 'inv_user3', 'email': 'inv3@example.invalid', 'password': 'VeryStrongPassword123!',
                'invite_code': inv_code,
            }, expected=422)

            # Issue another invite and revoke before use
            inv2 = req(admin, 'POST', '/api/manage/invites', {'label': 'Revoke Me', 'max_uses': 5}, expected=201)[0]
            req(admin, 'DELETE', f"/api/manage/invites/{inv2['invite']['id']}")
            req(u3, 'POST', '/api/auth/register', {
                'username': 'inv_user4', 'email': 'inv4@example.invalid', 'password': 'VeryStrongPassword123!',
                'invite_code': inv2['code'],
            }, expected=422)

            # Verify invite.redeemed webhook queued twice
            inv_hooks = db_rows(var_dir, "SELECT id FROM webhook_deliveries WHERE event='invite.redeemed'")
            assert len(inv_hooks) == 2, f'Expected 2 invite.redeemed webhooks, got {len(inv_hooks)}'

            # --- B. Passkeys / WebAuthn end-to-end ---
            reg_opts = req(u1, 'POST', '/api/account/passkeys/register/options', {})[0]
            assert reg_opts['rp']['id'] == '127.0.0.1' and len(reg_opts['challenge']) >= 32
            pk_bundle = php_make_passkey_registration(base, reg_opts['challenge'])
            added = req(u1, 'POST', '/api/account/passkeys/register/verify', {
                'name': 'Synthetic Key',
                'credential': {
                    'id': pk_bundle['cred_id'],
                    'rawId': pk_bundle['cred_id'],
                    'response': {
                        'clientDataJSON': pk_bundle['clientDataJSON'],
                        'attestationObject': pk_bundle['attestationObject'],
                        'transports': ['internal'],
                    },
                },
            }, expected=201)[0]['passkey']
            pk_id = added['id']
            assert added['alg'] == -7 and added['name'] == 'Synthetic Key'

            # Verify auth.passkey_added webhook queued
            pk_hooks = db_rows(var_dir, "SELECT id FROM webhook_deliveries WHERE event='auth.passkey_added'")
            assert len(pk_hooks) == 1, f'Expected 1 auth.passkey_added webhook, got {len(pk_hooks)}'

            # List & rename
            pk_list = req(u1, 'GET', '/api/account/passkeys')[0]['items']
            assert len(pk_list) == 1 and pk_list[0]['id'] == pk_id
            renamed = req(u1, 'PATCH', f'/api/account/passkeys/{pk_id}', {'name': 'MacBook Touch ID'})[0]['passkey']
            assert renamed['name'] == 'MacBook Touch ID'

            # Cross-user PATCH / DELETE -> 404
            req(u2, 'PATCH', f'/api/account/passkeys/{pk_id}', {'name': 'Hijack'}, expected=404)
            req(u2, 'DELETE', f'/api/account/passkeys/{pk_id}', expected=404)

            # Fresh client passwordless login via Passkey
            login_client = h.Client(base)
            login_client.session()
            login_opts = req(login_client, 'POST', '/api/auth/passkey/options', {'username': 'inv_user1'})[0]
            assert len(login_opts['allowCredentials']) == 1 and login_opts['allowCredentials'][0]['id'] == pk_bundle['cred_id']
            assertion = php_make_passkey_assertion(base, login_opts['challenge'], pk_bundle['priv_pem'], pk_bundle['cred_id'], 2)
            logged_in = req(login_client, 'POST', '/api/auth/passkey/verify', {'credential': assertion})[0]
            assert logged_in['user']['username'] == 'inv_user1'
            assert len(db_rows(var_dir, "SELECT id FROM user_sessions WHERE user_id = ?", (logged_in['user']['id'],))) >= 1

            # Delete passkey -> login rejected
            req(u1, 'DELETE', f'/api/account/passkeys/{pk_id}')
            login_client2 = h.Client(base)
            login_client2.session()
            opts2 = req(login_client2, 'POST', '/api/auth/passkey/options', {})[0]
            assertion2 = php_make_passkey_assertion(base, opts2['challenge'], pk_bundle['priv_pem'], pk_bundle['cred_id'], 3)
            req(login_client2, 'POST', '/api/auth/passkey/verify', {'credential': assertion2}, expected=401)

            # --- C. Generic OIDC link / login / governance / unlink ---
            no_redir_u1 = urllib.request.build_opener(
                urllib.request.ProxyHandler({}),
                urllib.request.HTTPCookieProcessor(u1.cookies),
                NoRedirect(),
            )
            # Link OIDC to u1
            start_link = req(u1, 'POST', '/api/auth/oidc/start', {'mode': 'link', 'next': '/settings/connections'})[0]
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(start_link['url']).query)
            oidc_state['codes']['code-link-1'] = {'sub': 'oidc-u1', 'email': 'inv1@example.invalid', 'preferred_username': 'u1_sso', 'name': 'User One', 'email_verified': True}
            try:
                no_redir_u1.open(f"{base}/auth/oidc/callback?code=code-link-1&state={qs['state'][0]}")
                assert False, 'Expected redirect'
            except urllib.error.HTTPError as err:
                assert err.code == 303 and err.headers.get('Location') == '/settings/connections', (err.code, err.headers.get('Location'))

            conns = req(u1, 'GET', '/api/account/connections')[0]
            assert conns['oidc']['connected'] is True and conns['oidc']['login'] == 'u1_sso', conns

            # Under invite_only: new unlinked OIDC user MUST be rejected with invite_required
            oidc_guest = h.Client(base)
            oidc_guest.session()
            no_redir_g = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(oidc_guest.cookies), NoRedirect())
            start_g = req(oidc_guest, 'POST', '/api/auth/oidc/start', {'mode': 'login'})[0]
            g_state = urllib.parse.parse_qs(urllib.parse.urlparse(start_g['url']).query)['state'][0]
            oidc_state['codes']['code-new-1'] = {'sub': 'oidc-brand-new', 'email': 'brandnew@example.invalid', 'preferred_username': 'brandnew', 'name': 'New', 'email_verified': True}
            try:
                no_redir_g.open(f'{base}/auth/oidc/callback?code=code-new-1&state={g_state}')
                assert False
            except urllib.error.HTTPError as err:
                assert err.code == 303 and 'oauth_error=invite_required' in (err.headers.get('Location') or ''), err.headers.get('Location')

            # Under closed: new unlinked OIDC user gets registration_closed, while linked u1 STILL logs in!
            req(admin, 'PATCH', '/api/manage/settings', {'registration_mode': 'closed'})
            start_g2 = req(oidc_guest, 'POST', '/api/auth/oidc/start', {'mode': 'login'})[0]
            g_state2 = urllib.parse.parse_qs(urllib.parse.urlparse(start_g2['url']).query)['state'][0]
            oidc_state['codes']['code-new-2'] = {'sub': 'oidc-brand-new2', 'email': 'brandnew2@example.invalid', 'preferred_username': 'brandnew2', 'name': 'New2', 'email_verified': True}
            try:
                no_redir_g.open(f'{base}/auth/oidc/callback?code=code-new-2&state={g_state2}')
                assert False
            except urllib.error.HTTPError as err:
                assert err.code == 303 and 'oauth_error=registration_closed' in (err.headers.get('Location') or ''), err.headers.get('Location')

            start_u1_login = req(oidc_guest, 'POST', '/api/auth/oidc/start', {'mode': 'login', 'next': '/mine'})[0]
            u1_state = urllib.parse.parse_qs(urllib.parse.urlparse(start_u1_login['url']).query)['state'][0]
            oidc_state['codes']['code-u1-login'] = {'sub': 'oidc-u1', 'email': 'inv1@example.invalid', 'preferred_username': 'u1_sso', 'name': 'User One', 'email_verified': True}
            try:
                no_redir_g.open(f'{base}/auth/oidc/callback?code=code-u1-login&state={u1_state}')
                assert False
            except urllib.error.HTTPError as err:
                assert err.code == 303 and err.headers.get('Location') == '/mine', err.headers.get('Location')
            assert oidc_guest.session()['user']['username'] == 'inv_user1'

            # Unlink OIDC
            req(u1, 'DELETE', '/api/account/connections/oidc', {'current_password': 'VeryStrongPassword123!'})
            assert req(u1, 'GET', '/api/account/connections')[0]['oidc']['connected'] is False

            # --- D. Burn-after-read share (max_views=1, max_downloads=1) ---
            st, up, _ = u1.upload(png_bytes, {'visibility': 'public', 'title': 'Burn Sample'}, filename='burn.png')
            assert st == 201, (st, up)
            img_id = up['items'][0]['id']

            share = req(u1, 'POST', '/api/shares', {
                'target_type': 'image',
                'target_id': img_id,
                'label': 'Burn Once',
                'allow_download': True,
                'max_views': 1,
                'max_downloads': 1,
            }, expected=201)[0]['share']
            tok = share['token']
            assert share['max_views'] == 1 and share['max_downloads'] == 1 and share['download_count'] == 0

            # Validation rejects invalid caps
            req(u1, 'POST', '/api/shares', {'target_type': 'image', 'target_id': img_id, 'max_views': -1}, expected=422)
            req(u1, 'POST', '/api/shares', {'target_type': 'image', 'target_id': img_id, 'max_downloads': 100001}, expected=422)

            visitor = h.Client(base)
            # 1st view -> 200
            st, payload, _ = visitor.request('GET', f'/api/s/{tok}')
            assert st == 200 and payload['share']['view_count'] == 1, (st, payload)

            # Preview medium & thumb MUST still work after the 1st view consumed view_count=1!
            st_m, _, _ = visitor.request('GET', f'/s/{tok}/media/{img_id}/medium')
            st_t, _, _ = visitor.request('GET', f'/s/{tok}/media/{img_id}/thumb')
            assert st_m == 200 and st_t == 200, (st_m, st_t)

            # 2nd view -> 410
            st2, _, _ = visitor.request('GET', f'/api/s/{tok}')
            assert st2 == 410, f'Expected 410 on 2nd burn-after-read view, got {st2}'

            # 1st original download -> 200
            st_d1, _, _ = visitor.request('GET', f'/s/{tok}/media/{img_id}/original?download=1')
            assert st_d1 == 200, st_d1

            # 2nd original download -> 410
            st_d2, _, _ = visitor.request('GET', f'/s/{tok}/media/{img_id}/original?download=1')
            assert st_d2 == 410, f'Expected 410 on 2nd download, got {st_d2}'

            # Verify share.limit_reached webhooks enqueued (views + downloads = 2)
            limit_hooks = db_rows(var_dir, "SELECT payload_json FROM webhook_deliveries WHERE event='share.limit_reached'")
            assert len(limit_hooks) == 2, f'Expected 2 share.limit_reached webhooks, got {len(limit_hooks)}'

    print('PASS: Wave M governance, invite codes, ES256 passkeys, generic OIDC, burn-after-read shares & webhooks.')


if __name__ == '__main__':
    main()
