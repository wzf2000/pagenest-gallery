#!/usr/bin/env python3
"""Synthetic immutable-release and HTTP cache checks; no app DB, cookies or cloud."""
from pathlib import Path
import contextlib
import hashlib
import http.client
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PHP = os.environ.get('PHP_BIN') or shutil.which('php') or 'php'


def php(code, *args, expected=0):
    result = subprocess.run([PHP, '-r', code, str(ROOT / 'src/bootstrap.php'), *map(str, args)],
                            capture_output=True, text=True)
    assert result.returncode == expected, 'Synthetic PHP helper failed'
    return result.stdout


def build(directory):
    return json.loads(php('require $argv[1]; echo json_encode(Gallery\\AssetDelivery::buildManifest($argv[2]));', directory))


def html(directory):
    return php('require $argv[1]; echo Gallery\\AssetDelivery::html(file_get_contents($argv[2]."/shell.html"),$argv[2]);', directory)


def request(port, path, method='GET', headers=None):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request(method, path, headers=headers or {})
        response = connection.getresponse()
        return response.status, dict((k.lower(), v) for k, v in response.getheaders()), response.read()
    finally:
        connection.close()


def main():
    groups = []
    with tempfile.TemporaryDirectory(prefix='gallery-assets-ux12-') as temp:
        directory = Path(temp)
        assets = directory / 'public/assets'
        (assets / 'nested').mkdir(parents=True)
        (directory / 'config').mkdir()
        (directory / 'config/private.json').write_text('{"synthetic_private":"must_not_be_served"}')
        first = "import {value} from './nested/module.js'; export const lazy=()=>import('./nested/lazy.js'); document.body.dataset.ready=value;\n"
        (assets / 'app.js').write_text(first)
        (assets / 'nested/module.js').write_text("export const value='first';\n")
        (assets / 'nested/lazy.js').write_text("export const loaded=true;\n")
        (assets / 'style.css').write_text(".hero{background:url('/assets/picture.svg')} .remote{background:url('https://example.test/a.svg')}\n")
        (assets / 'picture.svg').write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><path d="M0 0h2v2H0z"/></svg>')
        (directory / 'shell.html').write_text('<link href="/assets/style.css" rel="stylesheet"><script type="module" src="/assets/app.js"></script>')

        # Safe fallback needs no runtime disk scan, app session or writable cache.
        assert '/assets/releases/' not in html(directory)
        original_files = sorted(p.relative_to(assets).as_posix() for p in assets.rglob('*') if p.is_file())
        one = build(directory)
        assert build(directory) == one
        assert len(one['files']) == len(original_files) == 5
        assert all('releases/' not in name for name in one['files'])
        assert one['prefix'] + 'app.js' in html(directory)
        assert (assets / 'releases' / one['version'] / 'app.js').read_text() == first
        css = (assets / 'releases' / one['version'] / 'style.css').read_text()
        assert one['prefix'] + 'picture.svg' in css and 'https://example.test/a.svg' in css
        assert all((assets / 'releases' / one['version'] / name).stat().st_mode & 0o444 for name in original_files)
        groups.append('Content-derived release copies keep the complete relative module graph and version CSS background URLs; rebuilding is idempotent')

        # Changing the current source creates a new release while old tabs keep
        # working, including imports fetched lazily after deployment.
        (assets / 'app.js').write_text(first.replace("dataset.ready=value", "dataset.ready='second'"))
        two = build(directory)
        assert two['version'] != one['version'] and two['prefix'] + 'app.js' in html(directory)
        assert (assets / 'releases' / one['version'] / 'app.js').read_text() == first
        assert (assets / 'releases' / one['version'] / 'nested/lazy.js').is_file()
        groups.append('A new deployment switches HTML atomically and retains previous immutable entrypoints and lazy imports')

        router = directory / 'router.php'
        router.write_text('<?php require ' + json.dumps(str(ROOT / 'src/bootstrap.php')) + '; '
                          'Gallery\\AssetDelivery::serve(parse_url($_SERVER["REQUEST_URI"],PHP_URL_PATH),$_SERVER["REQUEST_METHOD"],'
                          + json.dumps(str(directory)) + ');')
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        log = directory / 'server.log'
        with log.open('wb') as logs:
            server = subprocess.Popen([PHP, '-S', f'127.0.0.1:{port}', str(router)], stdout=logs, stderr=logs)
            try:
                for _ in range(100):
                    try:
                        if request(port, '/assets/app.js')[0] == 200:
                            break
                    except OSError:
                        time.sleep(.02)
                else:
                    raise AssertionError('Synthetic asset server did not start')

                status, headers, body = request(port, two['prefix'] + 'app.js')
                assert status == 200 and 'immutable' in headers['cache-control'] and 'max-age=31536000' in headers['cache-control']
                assert 'set-cookie' not in headers and 'session' not in headers
                assert headers['etag'] == '"' + hashlib.sha256(body).hexdigest() + '"'
                assert request(port, two['prefix'] + 'app.js', headers={'If-None-Match': headers['etag']})[0] == 304
                assert request(port, two['prefix'] + 'app.js', headers={'If-None-Match': 'W/' + headers['etag']})[0] == 304
                status, head, data = request(port, two['prefix'] + 'app.js', 'HEAD')
                assert status == 200 and data == b'' and int(head['content-length']) == len(body)
                assert request(port, two['prefix'] + 'app.js', 'HEAD', {'If-None-Match': headers['etag']})[0] == 304
                old = request(port, one['prefix'] + 'app.js')
                assert old[0] == 200 and old[2].decode() == first
                groups.append('Versioned GET and HEAD have public immutable caching, stable content ETags and body-free conditional 304 without opening a session')

                status, unversioned, data = request(port, '/assets/app.js?v=pretend-version')
                assert status == 200 and 'no-cache' in unversioned['cache-control'] and 'immutable' not in unversioned['cache-control']
                assert request(port, '/assets/app.js', headers={'If-None-Match': unversioned['etag']})[0] == 304
                assert request(port, '/assets/app.js', headers={'If-Modified-Since': unversioned['last-modified']})[0] == 304
                assert request(port, '/assets/app.js', headers={'If-None-Match': '"wrong"', 'If-Modified-Since': 'Wed, 01 Jan 2098 00:00:00 GMT'})[0] == 200
                groups.append('Unversioned or query-only resources always revalidate; ETag takes precedence over date validators')

                (assets / 'link.json').symlink_to(directory / 'config/private.json')
                for path in ['/assets/%2e%2e/config/private.json', '/assets/nested/%2e%2e/%2e%2e/config/private.json',
                             '/assets/link.json', '/assets/releases/' + 'a' * 64 + '/app.js', '/assets/.hidden.php',
                             '/assets/app.js%00', '/assets/nested//module.js', '/config/private.json']:
                    status, denied, body = request(port, path)
                    assert status == 404 and 'no-store' in denied['cache-control'] and b'must_not_be_served' not in body
                assert request(port, '/assets/app.js', 'POST')[0] == 405
                try:
                    build(directory)
                except AssertionError:
                    pass
                else:
                    raise AssertionError('Symlinked public source accepted by release builder')
                (assets / 'link.json').unlink()
                current_file = assets / 'releases' / two['version'] / 'app.js'
                current_file.write_text('modified immutable data')
                try:
                    build(directory)
                except AssertionError:
                    pass
                else:
                    raise AssertionError('Altered immutable release overwritten')
                groups.append('Traversal, symlinks, unknown releases, forbidden methods and overwriting immutable releases are refused')
            finally:
                server.terminate()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    server.wait(timeout=5)
                if server.poll() is None:
                    server.kill()
                    server.wait()
    report = {'format': 'gallery-static-assets-ux12-v1', 'ok': True, 'groups': groups, 'group_count': len(groups),
              'production_or_provider_requests': False, 'test_servers_removed': True, 'real_credentials_or_user_media': False}
    output = Path(os.environ.get('QA_OUTPUT_DIR', '/tmp/evidence/validation/ux12'))
    output.mkdir(parents=True, exist_ok=True)
    (output / 'static-assets-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    main()
