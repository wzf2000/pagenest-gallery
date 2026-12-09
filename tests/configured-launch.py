#!/usr/bin/env python3
"""Path-only preset checks and one real isolated loopback launch; no cloud calls."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / 'bin/serve-configured'
OUT = ROOT.parent / 'evidence/validation/oss-ram-20261110/configured-launch-report.json'
CHECKS = []


def main():
    environment = {name: value for name, value in os.environ.items() if not name.startswith('APP_')}
    marker = 'SYNTHETIC_SECRET_MUST_NOT_APPEAR_IN_OUTPUT'
    with tempfile.TemporaryDirectory(prefix='gallery-configured-launch-') as temporary:
        folder = Path(temporary)
        github = folder / 'github.json'
        storage = folder / 'storage.json'
        github.write_text(json.dumps({'client_id': 'fixture_client_123', 'client_secret': 'fixture_secret_123'}))
        storage.write_text(json.dumps({'driver': 'oss', 'endpoint': 'https://oss-cn-test.aliyuncs.com', 'region': 'cn-test',
                                      'bucket': 'fixture-bucket', 'access_key_id': marker, 'access_key_secret': marker, 'prefix': 'gallery'}))
        github.chmod(0o600)
        storage.chmod(0o600)
        preset = folder / 'development.json'
        data = {'APP_GITHUB_AUTH_FILE': str(github), 'APP_STORAGE_AUTH_FILE': str(storage),
                'APP_VAR_DIR': str(folder / 'preset-var'), 'APP_PORT': '18762',
                'APP_BASE_URL': 'http://127.0.0.1:18762', 'APP_STORAGE_PROFILE': 'development-oss'}

        def save(value):
            preset.write_text(json.dumps(value))
            preset.chmod(0o600)

        def run(arguments=(), extra=None):
            result = subprocess.run([str(LAUNCHER), '--config', str(preset), *arguments],
                                    env={**environment, **(extra or {})}, capture_output=True, text=True, timeout=15)
            assert marker not in result.stdout + result.stderr, 'Sensitive input was printed'
            return result

        # --help returns before attempting to locate/read a preset or data.
        result = subprocess.run([str(LAUNCHER), '--help'], env=environment,
                                capture_output=True, text=True, timeout=10)
        assert result.returncode == 0 and not (folder / 'preset-var').exists()
        save(data)
        result = run(['--check'])
        ready = json.loads(result.stdout)
        assert result.returncode == 0 and ready['github_file_readable'] and ready['storage_file_readable']
        assert ready['remote_storage_selected'] and ready['credential_contents_or_network_verified'] is False
        assert not (folder / 'preset-var').exists()
        assert str(github) not in result.stdout and str(storage) not in result.stdout
        CHECKS.append('help and read-only checks inspect protected paths without creating runtime data or printing credential contents')

        preset.chmod(0o644)
        assert run(['--check']).returncode == 2
        preset.chmod(0o600)
        github.chmod(0o644)
        assert run(['--check']).returncode == 2
        github.chmod(0o600)
        link = folder / 'linked-github.json'
        link.symlink_to(github)
        save({**data, 'APP_GITHUB_AUTH_FILE': str(link)})
        assert run(['--check']).returncode == 2
        save({**data, 'APP_STORAGE_ACCESS_KEY_SECRET': marker})
        assert run(['--check']).returncode == 2
        save({**data, 'APP_VAR_DIR': str(ROOT / 'public/private-data')})
        assert run(['--check']).returncode == 2
        save({**data, 'APP_BASE_URL': 'https://name:password@example.invalid'})
        assert run(['--check']).returncode == 2
        CHECKS.append('public modes, symlinks, direct-secret/unknown keys, document-root data and credential-bearing origins are refused without echoing input')

        save(data)
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        runtime = folder / 'override-var'
        env = {**environment, 'APP_PORT': str(port), 'APP_VAR_DIR': str(runtime),
               'APP_STORAGE_DRIVER': 'local', 'APP_STORAGE_PROFILE': 'local', 'APP_SITE_PRIVATE': '0'}
        base = f'http://127.0.0.1:{port}'
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with (folder / 'php.log').open('w+') as log:
            process = subprocess.Popen([str(LAUNCHER), '--config', str(preset)], env=env,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 12
                while time.monotonic() < deadline:
                    assert process.poll() is None, 'Configured server exited during launch'
                    try:
                        with opener.open(base + '/api/health', timeout=1) as response:
                            health = json.load(response)
                        break
                    except OSError:
                        time.sleep(0.05)
                else:
                    raise AssertionError('Configured loopback server was not ready')
                assert health['ok'] is True
                with opener.open(base + '/api/auth/providers', timeout=5) as response:
                    providers = json.load(response)
                assert providers['github']['configured'] is True
                assert (runtime / 'gallery.sqlite').is_file() and not (folder / 'preset-var').exists()
                # Validate APP_PORT alone also updates links from the loopback preset.
                cookie = urllib.request.HTTPCookieProcessor()
                client = urllib.request.build_opener(urllib.request.ProxyHandler({}), cookie)
                with client.open(base + '/api/session', timeout=5) as response:
                    csrf = json.load(response)['csrf']
                payload = json.dumps({'username': 'configured_fixture', 'email': 'configured@example.test',
                                      'password': 'Fixture-password-valid#2026'}).encode()
                request = urllib.request.Request(base + '/api/auth/register', data=payload, method='POST',
                                                 headers={'Content-Type': 'application/json', 'X-CSRF-Token': csrf})
                with client.open(request, timeout=10) as response:
                    csrf = json.load(response)['csrf']
                png = subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(8,8);imagepng($i);imagedestroy($i);'])
                boundary = 'configured-fixture-boundary'
                body = (f'--{boundary}\r\nContent-Disposition: form-data; name="source"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n'.encode()
                        + png + f'\r\n--{boundary}--\r\n'.encode())
                request = urllib.request.Request(base + '/api/images', data=body, method='POST',
                                                 headers={'Content-Type': f'multipart/form-data; boundary={boundary}', 'X-CSRF-Token': csrf})
                with client.open(request, timeout=10) as response:
                    uploaded = json.load(response)['items'][0]
                assert uploaded['url'].startswith(base + '/media/')
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
        CHECKS.append('existing environment overrides preset data/port/storage; real PHP serves health, configured providers and local upload links on loopback')


if __name__ == '__main__':
    OUT.parent.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/configured-launch.py', 'synthetic_data_only': True,
              'real_credentials_read': False, 'cloud_requests_performed': False}
    try:
        main()
        report.update(ok=True, checks=CHECKS, cleanup='owned PHP process and temporary private presets/runtime data removed')
        print('PASS: ' + str(len(CHECKS)) + ' configured launcher workflow groups')
    except BaseException as error:
        report.update(ok=False, checks=CHECKS, error_type=type(error).__name__)
        raise
    finally:
        OUT.write_text(json.dumps(report, indent=2) + '\n')
