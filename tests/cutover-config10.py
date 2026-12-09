#!/usr/bin/env python3
"""Synthetic server-limit and actual 50 MiB native-upload cutover checks."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.parse

import integration as h

ROOT = Path(__file__).resolve().parents[1]
OUT = Path('/tmp/evidence/validation/phase10/cutover-config-report.json')
MIB = 1024 * 1024
LIMIT = 50 * MIB
GROUPS = []
ENV = {key: value for key, value in os.environ.items() if not key.startswith('APP_')}
PHP = os.environ.get('PHP_BIN') or shutil.which('php') or 'php'


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data if isinstance(data, dict) else '<bytes>')
    return data, returned


def config(folder, values, expected=True):
    var = folder / ('config-' + str(config.counter))
    config.counter += 1
    program = r'''
require $argv[1].'/src/bootstrap.php';
try {$c=Gallery\Config::load();echo json_encode(['ok'=>true,'upload'=>$c['max_upload_bytes'],'json'=>$c['max_json_bytes'],'pixels'=>$c['max_pixels'],'batch'=>$c['max_batch']]);}
catch(Throwable){echo json_encode(['ok'=>false]);exit(2);}
'''
    result = subprocess.run([PHP, '-r', program, str(ROOT)],
                            env={**ENV, 'APP_VAR_DIR': str(var), **values},
                            capture_output=True, text=True, timeout=10)
    data = json.loads(result.stdout)
    assert (result.returncode == 0) is expected and data['ok'] is expected
    if not expected:
        assert not var.exists(), 'Invalid server limits must fail before runtime creation'
    return data


config.counter = 0


def bytes_ini(value):
    value = value.lower()
    if value[-1:] in ('k', 'm', 'g'):
        return int(value[:-1]) * {'k': 1024, 'm': MIB, 'g': 1024 * MIB}[value[-1]]
    return int(value)


@contextlib.contextmanager
def native_server(folder):
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    base = 'http://127.0.0.1:' + str(port)
    runtime = folder / 'runtime'
    environment = {**ENV, 'APP_VAR_DIR': str(runtime), 'APP_PORT': str(port), 'APP_BASE_URL': base,
                   'APP_SITE_PRIVATE': '0', 'APP_MAX_UPLOAD_BYTES': str(LIMIT),
                   'APP_MAX_PIXELS': '40000000', 'APP_MAX_BATCH': '10',
                   'APP_FEATURES': '{"guest_uploads":false}'}
    with (folder / 'native.log').open('w+') as log:
        process = subprocess.Popen([str(ROOT / 'bin/serve')], cwd=ROOT, env=environment,
                                   stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                assert process.poll() is None, 'Native server exited'
                try:
                    client = h.Client(base)
                    if client.request('GET', '/api/health')[0] == 200:
                        break
                except OSError:
                    pass
                time.sleep(.05)
            else:
                raise AssertionError('Native loopback server not ready')
            argv = (Path('/proc') / str(process.pid) / 'cmdline').read_bytes().split(b'\0')
            ini = {}
            for i, item in enumerate(argv[:-1]):
                if item == b'-d':
                    name, value = argv[i+1].decode().split('=', 1)
                    ini[name] = value
            assert bytes_ini(ini['upload_max_filesize']) == LIMIT
            assert bytes_ini(ini['post_max_size']) >= LIMIT * 10 + MIB
            assert int(ini['max_file_uploads']) == 10
            yield base, runtime
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill(); process.wait(timeout=5)


def main():
    with tempfile.TemporaryDirectory(prefix='gallery-cutover-config10-') as temporary:
        folder = Path(temporary)
        default = config(folder, {})
        assert default == {'ok': True, 'upload': 10*MIB, 'json': 14*MIB, 'pixels': 40000000, 'batch': 10}
        profile = config(folder, {'APP_MAX_UPLOAD_BYTES': str(LIMIT), 'APP_MAX_BATCH': '10'})
        assert profile['upload'] == LIMIT and profile['json'] == ((LIMIT+2)//3)*4 + 2*MIB
        assert profile['json'] >= (LIMIT+2)//3*4 + 65536
        lower = ((LIMIT+2)//3)*4 + 65536
        assert config(folder, {'APP_MAX_UPLOAD_BYTES': str(LIMIT), 'APP_MAX_JSON_BYTES': str(lower)})['json'] == lower
        config(folder, {'APP_MAX_UPLOAD_BYTES': str(256*MIB), 'APP_MAX_BATCH': '50', 'APP_MAX_PIXELS': '100000000'})
        for name, maximum in [('APP_MAX_UPLOAD_BYTES', 256*MIB), ('APP_MAX_PIXELS', 100000000), ('APP_MAX_BATCH', 50)]:
            for invalid in ['0', '-1', '01', '+1', '1e6', ' 1', str(maximum+1)]:
                config(folder, {name: invalid}, expected=False)
        for invalid in ['0', '1', '01', '1e8', str((((256*MIB+2)//3)*4 + 2*MIB)+1)]:
            config(folder, {'APP_MAX_JSON_BYTES': invalid}, expected=False)
        config(folder, {'APP_MAX_UPLOAD_BYTES': str(LIMIT), 'APP_MAX_JSON_BYTES': str(lower-1)}, expected=False)
        GROUPS.append('Server defaults remain compatible; bounded canonical decimal upload/JSON/pixel/batch limits reject malformed, excessive and inconsistent values before runtime creation')

        preset_file = folder/'preset.json'
        data = {'APP_VAR_DIR': str(folder/'uncreated-runtime'), 'APP_STORAGE_DRIVER': 'local',
                'APP_MAX_UPLOAD_BYTES': str(LIMIT), 'APP_MAX_JSON_BYTES': str(lower),
                'APP_MAX_PIXELS': '40000000', 'APP_MAX_BATCH': '10'}
        preset_file.write_text(json.dumps(data)); preset_file.chmod(0o600)
        result = subprocess.run([str(ROOT/'bin/serve-configured'), '--config', str(preset_file), '--check'],
                                env=ENV, capture_output=True, text=True, timeout=10)
        assert result.returncode == 0 and json.loads(result.stdout)['ok']
        assert not (folder/'uncreated-runtime').exists()
        shape = runpy.run_path(str(ROOT/'bin/prelaunch-lib.py'))['preset_shape']
        shape(data)
        for value in ['0', '01', str(256*MIB+1)]:
            invalid = {**data, 'APP_MAX_UPLOAD_BYTES': value}
            preset_file.write_text(json.dumps(invalid)); preset_file.chmod(0o600)
            assert subprocess.run([str(ROOT/'bin/serve-configured'), '--config', str(preset_file), '--check'],
                                  env=ENV, capture_output=True, timeout=10).returncode == 2
            try:
                shape(invalid)
            except Exception:
                pass
            else:
                raise AssertionError('Backup preset shape accepted invalid upload limits')
        assert not (folder/'uncreated-runtime').exists()
        GROUPS.append('Path-only launcher and restored-preset validation accept the 50 MiB profile read-only and reject invalid bounds without initializing data')

        with native_server(folder) as (base, runtime):
            member, admin = h.Client(base), h.Client(base)
            h.register(member, 'cutover_member'); h.register(admin, 'cutover_admin')
            with sqlite3.connect(runtime/'gallery.sqlite') as db:
                db.execute("UPDATE users SET role='admin' WHERE username='cutover_admin'")
            admin.session()
            limits, _ = req(member, 'GET', '/api/features')
            assert limits['limits']['max_upload_bytes'] == LIMIT and limits['limits']['max_batch'] == 10
            original = h.png()
            padded = original + b'\0'*(LIMIT-len(original))
            expected_hash = hashlib.sha256(padded).hexdigest()
            result, _ = req(member, 'GET', '/api/images?scope=mine')
            before = result['total']
            status, result, _ = member.upload(padded, {'title':'Synthetic exact 50 MiB'}, filename='limit.png')
            assert status == 201, (status, result)
            image = result['items'][0]
            assert image['size'] == LIMIT and image['width'] == 32 and image['height'] == 24
            data, _ = req(member, 'GET', urllib.parse.urlsplit(image['url']).path)
            assert len(data) == LIMIT and hashlib.sha256(data).hexdigest() == expected_hash
            del data
            status, result, _ = member.upload(padded+b'\0', filename='over-limit.png')
            assert status == 413, (status, result)
            listed, _ = req(member, 'GET', '/api/images?scope=mine')
            assert listed['total'] == before+1
            del padded
            GROUPS.append('The native PHP server actually accepts a decodable exact 50 MiB multipart image with original SHA intact and rejects one byte over without another record')

            settings, _ = req(admin, 'GET', '/api/manage/settings')
            hard = settings['settings']['upload_hard_limits']
            assert hard['max_upload_bytes'] == LIMIT
            req(admin, 'PATCH', '/api/manage/settings', {'max_upload_bytes': LIMIT+1}, expected=422)
            req(admin, 'PATCH', '/api/manage/settings', {'max_upload_bytes': MIB})
            assert req(member, 'GET', '/api/features')[0]['limits']['max_upload_bytes'] == MIB
            status, result, _ = member.upload(original+b'\0'*(2*MIB), filename='restricted.png')
            assert status == 413, (status, result)
            req(admin, 'PATCH', '/api/manage/settings', {'max_upload_bytes': LIMIT})
            assert req(member, 'GET', '/api/features')[0]['limits']['max_upload_bytes'] == LIMIT
            assert member.upload(original)[0] == 201
            GROUPS.append('Administrator settings narrow the 50 MiB server ceiling, cannot raise it, enforce the narrower bound and can restore it across requests')


if __name__ == '__main__':
    report = {'format':'cutover-upload-limits-v1','ok':False,'synthetic_data_only':True,
              'production_changed':False,'cloud_requests':0,'external_mail_sent':0}
    try:
        main()
        report.update(ok=True, groups=GROUPS, group_count=len(GROUPS),
                      actual_multipart_limit_bytes=LIMIT,
                      cleanup='owned native PHP service and temporary databases/media removed')
        print('PASS: '+str(len(GROUPS))+' cutover server-limit workflow groups')
    finally:
        OUT.parent.mkdir(parents=True, exist_ok=True)
        OUT.write_text(json.dumps(report, indent=2)+'\n')
